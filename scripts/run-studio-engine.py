"""Prepare pinned models and run TESTv1 studio jobs using only local inference."""

import argparse
from collections import Counter
import hashlib
import importlib.util
import json
import math
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import time
import unicodedata
import urllib.request
import wave


LANGUAGES = ("fr", "en", "de", "it", "pl", "nl", "es")
VOICES = ("F1", "M1")
FIELD_LIMITS = {"title": 180, "subtitle": 400, "description": 4000, "sector": 140, "narration": 12_000}
MAX_PREVIEW_CHARS = 100
MAX_PREVIEW_SECONDS = 15
MAX_PREVIEW_BYTES = 180_000
MAX_TRACK_SECONDS = 600
MAX_TRACK_BYTES = 12 * 1024**2
TRANSLATION_MODEL = "facebook/m2m100_418M"
TRANSLATION_REVISION = "ae6407352f7f86e328c0f0678d466fc4246e78b3"
TRANSLATION_ASSETS = (
    "config.json", "generation_config.json", "tokenizer_config.json", "special_tokens_map.json",
    "sentencepiece.bpe.model", "vocab.json", "model.safetensors",
)
MARIAN_EN_MODEL = "Helsinki-NLP/opus-mt-fr-en"
MARIAN_EN_REVISION = "c4aed37b318c763fd177aa449b44e3b783cc6c02"
MARIAN_EN_ASSETS = (
    "config.json", "generation_config.json", "tokenizer_config.json", "vocab.json",
    "source.spm", "target.spm", "model.safetensors",
)
VOICE_MODEL = "supertone-oss-archive/supertonic-3"
VOICE_REVISION = "aafc6e32416a594460b32413efc49d7fe4ce6d46"
VOICE_ASSETS = (
    "onnx/duration_predictor.onnx", "onnx/text_encoder.onnx", "onnx/vector_estimator.onnx",
    "onnx/vocoder.onnx", "onnx/tts.json", "onnx/unicode_indexer.json", "LICENSE",
    *(f"voice_styles/{voice}.json" for voice in VOICES),
)
VOICE_HELPER_URL = (
    "https://raw.githubusercontent.com/supertone-oss-archive/supertonic/"
    "1e9799e964ea4c0dad7cde993b65c3c813a7b373/py/helper.py"
)
VOICE_HELPER_SHA256 = "b14b1da8a018aa4db6ca8cbb927c32590bfc889b49116ea344c56e8351d94279"
CPU_THREADS = 4
NUMBERS = re.compile(r"\d+(?:[.,]\d+)?")

normalization_spec = importlib.util.spec_from_file_location("studio_pronunciation", Path(__file__).with_name("studio_pronunciation.py"))
normalization = importlib.util.module_from_spec(normalization_spec)
normalization_spec.loader.exec_module(normalization)


class JobError(ValueError):
    """A stable error code safe for the private job result."""


def glossary_replacements(glossary, language, pronunciation):
    replacements = {}
    for entry in glossary:
        term = entry["term"]
        preferred = entry.get("pronunciations" if pronunciation else "translations", {}).get(language)
        if preferred or (not pronunciation and entry["preserve"]):
            replacements[term.lower()] = preferred
    return replacements


def term_pattern(terms):
    alternatives = "|".join(re.escape(term) for term in sorted(terms, key=len, reverse=True))
    return re.compile(rf"(?<!\w)(?:{alternatives})(?!\w)", re.IGNORECASE)


def protected_spans(text, glossary, language, pronunciation=False):
    replacements = glossary_replacements(glossary, language, pronunciation)
    if not replacements:
        yield text, False
        return
    pattern = term_pattern(replacements)
    start = 0
    for match in pattern.finditer(text):
        if match.start() > start:
            yield text[start:match.start()], False
        yield replacements.get(match.group().lower()) or match.group(), True
        start = match.end()
    if start < len(text):
        yield text[start:], False


def text_chunks(text, limit):
    rest = text.strip()
    while len(rest) > limit:
        prefix = rest[:limit + 1]
        sentence = list(re.finditer(r"[.!?…](?=\s)", prefix))
        cut = sentence[-1].end() if sentence else 0
        if cut < limit // 2:
            breaks = list(re.finditer(r"\s", prefix))
            cut = breaks[-1].start() if breaks else limit
        yield rest[:cut].rstrip()
        rest = rest[cut:].lstrip()
    if rest:
        yield rest


def translate_text(text, language, infer):
    translated = []
    for passage in re.split(r"(\r?\n(?:[ \t]*\r?\n)*)", text.strip()):
        if "\n" in passage:
            translated.append(passage)
            continue
        chunks = [correct_agreement(piece, infer(piece, language).strip(), language)
                  for piece in text_chunks(passage, 380)]
        if not chunks or any(not item for item in chunks):
            raise JobError("empty-result")
        translated.append(" ".join(chunks))
    return "".join(translated)


def correct_agreement(source, text, language):
    # Narrow corrections for demonstrated mistakes in visitor-facing narration.
    # German cases require sentence context; Dutch neuter nouns have no case
    # distinction here. Avoid broad substitutions of articles or adjectives.
    has_beach = bool(re.search(r"\b(?:la|cette) plage\b", source, re.IGNORECASE))
    has_visit = bool(re.search(r"\b(?:une|excellente|bonne) visite\b", source, re.IGNORECASE))
    if language == "de":
        if has_beach:
            text = re.sub(r"\bdiese Strand(?=\s+(?:ist|war|wurde|wird)\b)", "dieser Strand", text)
            text = re.sub(r"\b(ist|war|wurde|wird) diese Strand(?![-\w])", r"\1 dieser Strand", text)
            text = re.sub(r"\bDiese Strand(?=\s+(?:ist|war|wurde|wird)\b)", "Dieser Strand", text)
        if has_visit:
            text = re.sub(r"\b(wünschen\s+(?:Ihnen|dir|euch)\s+)eine tolle Besuch(?![-\w])", r"\1einen tollen Besuch", text)
    elif language == "nl":
        if has_beach:
            text = re.sub(r"\bdeze strand(?![-\w])", "dit strand", text)
            text = re.sub(r"\bDeze strand(?![-\w])", "Dit strand", text)
        if has_visit:
            text = re.sub(r"\been uitstekende bezoek(?![-\w])", "een uitstekend bezoek", text)
            text = re.sub(r"\bEen uitstekende bezoek(?![-\w])", "Een uitstekend bezoek", text)
        if re.search(r"\bvous entoure\b", source, re.IGNORECASE):
            text = re.sub(r"\bom je heen\b", "om u heen", text)
    elif language == "it":
        # Keep the plural address used by the museum greeting for the verified
        # visitor instructions; these forms must correspond to the French source.
        if re.search(r"\bPrenez\b", source):
            text = re.sub(r"(?m)(^|(?<=[.!?])\s+)Prendi\b", r"\1Prendete", text)
        if re.search(r"\bvous entoure\b", source, re.IGNORECASE):
            text = re.sub(r"\bti circonda\b", "vi circonda", text)
    elif language == "pl":
        # In a remembrance narrative, transmettre conveys passing on memory,
        # not radio/television transmission. Keep the specific source meaning.
        if re.search(r"\blieu de mémoire et de transmission pour les générations futures\b", source, re.IGNORECASE):
            text = re.sub(r"\bmiejscem pamięci i transmisji dla przyszłych pokoleń\b",
                          "miejscem pamięci i jej przekazywania przyszłym pokoleniom", text)
    return text


def translate_field(text, glossary, language, infer):
    if not any(char.isalpha() for char in text):
        return text.strip()
    translated = translate_text(text, language, infer)
    # Preferred vocabulary may require an inflected form. Preserve the engine's
    # full sentence and flag unrecognized forms for review instead of substituting
    # vocabulary inside a sentence or translating the surrounding fragments.
    protection = [entry for entry in glossary if entry["preserve"] and not entry.get("translations", {}).get(language)]
    replacements = glossary_replacements(protection, language, pronunciation=False)
    if not replacements:
        return translated

    required = {}
    for match in term_pattern(replacements).finditer(text):
        source = match.group()
        required[source] = replacements[source.lower()] or source
    for source, target in required.items():
        translated = term_pattern([source]).sub(lambda _: target, translated)
    if all(term_pattern([target]).search(translated) for target in required.values()):
        return translated

    # Keep full-sentence context whenever the engine already preserves the glossary.
    # A missing term can be protected by translating only the text around it.
    output = []
    for part, frozen in protected_spans(text, protection, language):
        if not frozen and any(char.isalpha() for char in part):
            left = re.match(r"[\s,.:;!?…]*", part).group()
            remaining = part[len(left):]
            right = re.search(r"[\s,.:;!?…]*$", remaining).group()
            sentence = remaining[:len(remaining) - len(right)]
            part = left + translate_text(sentence, language, infer) + right
        if output and output[-1] and part and output[-1][-1].isalnum() and part[0].isalnum():
            output.append(" ")
        output.append(part)
    return "".join(output).strip()


def matching_terms(text, terms):
    return list(term_pattern(terms).finditer(text)) if terms else []


def glossary_mismatches(source, target, glossary, language):
    entries = {entry["term"].lower(): entry for entry in glossary}
    occurrences = Counter(match.group().lower() for match in matching_terms(source, entries))
    for term, count in occurrences.items():
        entry = entries[term]
        preferred = entry.get("translations", {}).get(language)
        variants = entry.get("variants", {}).get(language, [])
        if entry["preserve"] and not preferred:
            allowed = [entry["term"]]
        else:
            allowed = ([preferred] if preferred else []) + variants
        if allowed and len(matching_terms(target, allowed)) < count:
            yield entry


LANGUAGE_MARKERS = {
    "fr": "vous nous cette ces dans avec pour sont leur leurs aujourd'hui quelques souhaitez devenu depuis histoire bienvenue veuillez plage",
    "en": "the this those these with from were your our became through today should welcome wish soldiers",
    "de": "der die das den dem dieser diesem einen einer wurde durch heute ihnen ihre sind dass wünschen",
    "it": "della delle degli questo questa queste oggi nella nello concludere luogo vostro vostra sono prendete",
    "pl": "się dla oraz jest tego tej tych przez dziś który która które zostało stało proszę Państwa",
    "nl": "het een deze dit dat van naar voor vandaag werd zijn wordt hier neem jullie wensen",
    "es": "una unos unas este esta estas hoy lugar desde fueron vuestra nuestro nosotros tome convertido deseamos",
}
LANGUAGE_MARKERS = {language: set(words.casefold().split()) for language, words in LANGUAGE_MARKERS.items()}
PROPER_NAMES = re.compile(
    r"\b(?:Omaha Beach|[A-ZÀ-ÖØ-Þ][^\W\d_]*(?:-[^\W\d_]+)+|[A-Z]{2,8})\b"
    r"|\b(?:capitaine|général|lieutenant|colonel|commandant|soldat|sergent|major|amiral|président|docteur|monsieur|madame)"
    r"\s+([A-ZÀ-ÖØ-Þ][^\W\d_]+(?:\s+[A-ZÀ-ÖØ-Þ][^\W\d_]+){0,2})"
)


def normalized_words(text):
    return re.findall(r"[^\W\d_]+(?:['’][^\W\d_]+)?", text.casefold())


def normalized_numbers(text):
    return Counter(number.replace(",", ".") for number in NUMBERS.findall(text))


def translation_warnings(source, target, glossary, language):
    warnings = set()
    if normalized_numbers(source) != normalized_numbers(target):
        warnings.add("numbers-review")
    def paragraph_breaks(text):
        return [break_.count("\n") for break_ in re.findall(r"\n(?:[ \t\r]*\n)*", text.strip())]

    if paragraph_breaks(source) != paragraph_breaks(target):
        warnings.add("paragraphs-review")
    if any(glossary_mismatches(source, target, glossary, language)):
        warnings.add("glossary-review")
    for match in PROPER_NAMES.finditer(source):
        name = match.group(1) or match.group()
        # A reviewed glossary may explicitly translate an acronym or name.
        named_entries = [entry for entry in glossary if entry["term"].casefold() == name.casefold()]
        if not named_entries and not term_pattern([name]).search(target):
            warnings.add("proper-names-review")

    source_words = normalized_words(source)
    target_words = normalized_words(target)
    if len(source_words) >= 10 and (len(target_words) < len(source_words) * 0.5 or
                                   len(target_words) > len(source_words) * 2.3):
        warnings.add("length-review")

    target_phrase = " " + " ".join(target_words) + " "
    for passage in re.split(r"(?<=[.!?…])\s+|\n+", source):
        words = normalized_words(passage)
        substantial = len(words) >= 5 or (len(words) >= 3 and bool(set(words) & LANGUAGE_MARKERS["fr"]))
        if substantial and " " + " ".join(words) + " " in target_phrase:
            warnings.add("source-copy-review")
            break

    # Conservative heuristic only: sufficiently distinctive vocabulary from a
    # competing language warrants human review, never automatic replacement.
    if len(target_words) >= 8:
        vocabulary = set(target_words)
        scores = {key: len(vocabulary & markers) for key, markers in LANGUAGE_MARKERS.items()}
        if any(score >= 4 and score >= scores[language] + 3 for key, score in scores.items() if key != language):
            warnings.add("language-review")

    def repeated_phrases(words):
        return Counter(tuple(words[index:index + 4]) for index in range(len(words) - 3))

    source_phrases = repeated_phrases(source_words)
    if any(count >= 3 and count > source_phrases[phrase]
           for phrase, count in repeated_phrases(target_words).items()):
        warnings.add("repetition-review")
    def sentences(text):
        return Counter(tuple(words) for part in re.split(r"(?<=[.!?…])\s+|\n+", text)
                       if len(words := normalized_words(part)) >= 5)

    if max(sentences(target).values(), default=0) > max(1, max(sentences(source).values(), default=0)):
        warnings.add("repetition-review")
    return warnings


def validate_request(raw, operation):
    if not isinstance(raw, dict) or set(raw) - {"entries", "glossary"}:
        raise JobError("invalid-input")
    glossary = raw.get("glossary", [])
    entries = raw.get("entries")
    if not isinstance(entries, list) or not 1 <= len(entries) <= len(LANGUAGES):
        raise JobError("invalid-input")
    if not isinstance(glossary, list) or len(glossary) > 60:
        raise JobError("invalid-input")
    seen = set()
    for item in glossary:
        if (not isinstance(item, dict) or set(item) - {"term", "preserve", "translations", "pronunciations", "variants"} or
                not check_text(item.get("term"), 120) or not isinstance(item.get("preserve"), bool) or
                item["term"].lower() in seen):
            raise JobError("invalid-input")
        seen.add(item["term"].lower())
        for kind in ("translations", "pronunciations"):
            choices = item.get(kind, {})
            if not isinstance(choices, dict) or any(
                language not in LANGUAGES or not check_text(value, 200) for language, value in choices.items()
            ):
                raise JobError("invalid-input")
        variants = item.get("variants", {})
        if not isinstance(variants, dict) or any(
            language not in LANGUAGES or not isinstance(values, list) or len(values) > 5 or
            any(not check_text(value, 100) for value in values) or
            len({value.strip().lower() for value in values}) != len(values)
            for language, values in variants.items()
        ):
            raise JobError("invalid-input")
    seen.clear()
    for entry in entries:
        if not isinstance(entry, dict):
            raise JobError("invalid-input")
        language = entry.get("language")
        if language not in LANGUAGES or language in seen:
            raise JobError("invalid-input")
        seen.add(language)
        if operation == "translate":
            fields = entry.get("fields")
            if (set(entry) != {"language", "fields"} or language == "fr" or
                    not isinstance(fields, dict) or not fields or any(
                        field not in FIELD_LIMITS or not isinstance(value, str) or
                        len(value) > FIELD_LIMITS[field] or "\x00" in value
                        for field, value in fields.items())):
                raise JobError("invalid-input")
            if not any(value.strip() for value in fields.values()):
                raise JobError("invalid-input")
        else:
            limit = MAX_PREVIEW_CHARS if operation == "preview" else FIELD_LIMITS["narration"]
            speed = entry.get("speed")
            pause = entry.get("pauseMs", 180)
            gain = entry.get("gainDb", 0)
            if (set(entry) - {"language", "text", "voice", "speed", "pauseMs", "gainDb", "pronunciations"} or
                    not check_text(entry.get("text"), limit) or entry.get("voice") not in VOICES or
                    type(speed) not in (int, float) or not 0.8 <= speed <= 1.3 or
                    type(pause) not in (int, float) or not 80 <= pause <= 600 or
                    type(gain) not in (int, float) or not -4 <= gain <= 4):
                raise JobError("invalid-input")
            pronunciations = entry.get("pronunciations", [])
            if not isinstance(pronunciations, list) or len(pronunciations) > 60:
                raise JobError("invalid-input")
            terms = set()
            for item in pronunciations:
                if (not isinstance(item, dict) or set(item) != {"term", "spoken"} or
                        not check_text(item["term"], 120) or not check_text(item["spoken"], 160) or
                        any("\n" in item[field] or "\r" in item[field] for field in ("term", "spoken"))):
                    raise JobError("invalid-input")
                term = unicodedata.normalize("NFC", item["term"]).casefold()
                if term in terms:
                    raise JobError("invalid-input")
                terms.add(term)
    return entries, glossary


def check_text(value, limit):
    return isinstance(value, str) and len(value) <= limit and bool(value.strip()) and "\x00" not in value


def prepare_models(operation, models, languages=None):
    from huggingface_hub import snapshot_download

    if operation == "translate":
        selected = set(languages or LANGUAGES[1:])
        if "en" in selected:
            snapshot_download(MARIAN_EN_MODEL, revision=MARIAN_EN_REVISION, local_dir=models / "marian-en",
                              allow_patterns=list(MARIAN_EN_ASSETS))
        if selected - {"en"}:
            snapshot_download(TRANSLATION_MODEL, revision=TRANSLATION_REVISION, local_dir=models / "m2m100",
                              allow_patterns=list(TRANSLATION_ASSETS))
        return
    directory = models / "supertonic"
    snapshot_download(VOICE_MODEL, revision=VOICE_REVISION, local_dir=directory, allow_patterns=list(VOICE_ASSETS))
    helper = directory / "source" / "helper.py"
    if not helper.is_file():
        with urllib.request.urlopen(VOICE_HELPER_URL, timeout=30) as response:
            source = response.read(64 * 1024)
        if hashlib.sha256(source).hexdigest() != VOICE_HELPER_SHA256:
            raise JobError("model-integrity")
        helper.parent.mkdir(parents=True, exist_ok=True)
        with helper.open("xb") as target:
            target.write(source)
    if hashlib.sha256(helper.read_bytes()).hexdigest() != VOICE_HELPER_SHA256:
        raise JobError("model-integrity")


def translation_engine(models):
    import torch
    from transformers import M2M100ForConditionalGeneration, M2M100Tokenizer, MarianMTModel, MarianTokenizer

    torch.set_num_threads(CPU_THREADS)
    engines = {}

    def load_engine(language):
        key = "marian-en" if language == "en" else "m2m100"
        if key in engines:
            return engines[key]
        directory = models / key
        if key == "marian-en":
            tokenizer = MarianTokenizer.from_pretrained(directory, local_files_only=True)
            model = MarianMTModel.from_pretrained(directory, use_safetensors=True, local_files_only=True).eval()
        else:
            tokenizer = M2M100Tokenizer.from_pretrained(directory, src_lang="fr", local_files_only=True)
            model = M2M100ForConditionalGeneration.from_pretrained(directory, use_safetensors=True,
                                                                  local_files_only=True).eval()
        if any(tensor.is_meta for tensor in (*model.parameters(), *model.buffers())):
            raise JobError("model-not-materialized")
        engines[key] = (tokenizer, model)
        return engines[key]

    def infer(text, language):
        tokenizer, model = load_engine(language)
        generation = {"max_new_tokens": 256, "num_beams": 3, "do_sample": False}
        if language != "en":
            generation["forced_bos_token_id"] = tokenizer.get_lang_id(language)
        with torch.inference_mode():
            tokens = model.generate(**tokenizer(text, return_tensors="pt"), **generation)
        return tokenizer.batch_decode(tokens, skip_special_tokens=True)[0]

    return infer


def voice_engine(models):
    import numpy as np
    import onnxruntime as ort

    directory = models / "supertonic"
    path = directory / "source" / "helper.py"
    if hashlib.sha256(path.read_bytes()).hexdigest() != VOICE_HELPER_SHA256:
        raise JobError("model-integrity")
    official = importlib.util.spec_from_file_location("dday_supertonic_helper", path)
    helper = importlib.util.module_from_spec(official)
    official.loader.exec_module(helper)
    options = ort.SessionOptions()
    options.intra_op_num_threads = CPU_THREADS
    options.inter_op_num_threads = 1
    onnx = str(directory / "onnx")
    tts = helper.TextToSpeech(helper.load_cfgs(onnx), helper.load_text_processor(onnx),
                              *helper.load_onnx_all(onnx, options, ["CPUExecutionProvider"]))
    styles = {}

    def infer(text, language, voice, speed):
        if voice not in styles:
            styles[voice] = helper.load_voice_style([str(directory / "voice_styles" / (voice + ".json"))])
        waveform, duration = tts(text, language, styles[voice], 8, speed=speed)
        samples = np.asarray(waveform[0, :int(float(duration[0]) * tts.sample_rate)], dtype="float32")
        if not samples.size or not np.isfinite(samples).all() or np.max(np.abs(samples)) < 0.005:
            raise JobError("invalid-output")
        # A short fade joins neutral pauses without a discontinuity at a chunk edge.
        fade = min(round(tts.sample_rate * 0.012), samples.size // 2)
        if fade:
            ramp = np.linspace(0, 1, num=fade, dtype="float32")
            samples[:fade] *= ramp
            samples[-fade:] *= ramp[::-1]
        return samples

    return infer, tts.sample_rate


def duration_and_gain(frames, samples, squared, peak, rate, limit, adjustment=0):
    if frames < rate // 2 or frames > limit * rate or not samples or not squared or not peak:
        raise JobError("invalid-output")
    rms_db = 10 * math.log10(squared / samples)
    peak_db = 20 * math.log10(peak)
    gain = min(min(max(-20 - rms_db, -4), 4) + adjustment, -2 - peak_db)
    return frames / rate, gain


def render_audio(entry, glossary, operation, output, infer, rate, ffmpeg):
    import numpy as np

    language = entry["language"]
    speech = normalization.normalize_speech(entry["text"], language, glossary, entry.get("pronunciations", []))
    spoken = speech["spokenText"]
    if not check_text(spoken, 2 * FIELD_LIMITS["narration"]) or any(len(word) > 260 for word in re.findall(r"\S+", spoken)):
        raise JobError("invalid-input")
    limit = MAX_PREVIEW_SECONDS if operation == "preview" else MAX_TRACK_SECONDS
    final = output.parent / f"studio-{language}.mp3"
    with tempfile.TemporaryDirectory(prefix="studio-audio-", dir=output.parent) as temp:
        raw = Path(temp) / "input.wav"
        encoded = Path(temp) / "encoded.mp3"
        frames = samples = 0
        squared = peak = 0.0
        pause = bytes(2 * round(rate * entry.get("pauseMs", 180) / 1000))
        passages = spoken.splitlines() if "pauseMs" in entry else [spoken]
        with wave.open(str(raw), "wb") as target:
            target.setparams((1, 2, rate, 0, "NONE", "not compressed"))
            for part in (chunk for passage in passages for chunk in text_chunks(passage, 260)):
                chunk = infer(part, language, entry["voice"], entry["speed"])
                if frames:
                    frames += len(pause) // 2
                    target.writeframes(pause)
                frames += chunk.size
                if frames > limit * rate:
                    raise JobError("invalid-output")
                samples += chunk.size
                squared += float(np.sum(np.square(chunk, dtype="float64")))
                peak = max(peak, float(np.max(np.abs(chunk))))
                target.writeframes((np.clip(chunk, -1, 1) * 32767).astype("<i2").tobytes())
        seconds, gain = duration_and_gain(frames, samples, squared, peak, rate, limit, entry.get("gainDb", 0))
        options = {"check": True, "stdout": subprocess.DEVNULL, "stderr": subprocess.DEVNULL, "timeout": 90}
        stream_options = [ffmpeg, "-nostdin", "-v", "error", "-protocol_whitelist", "file,pipe"]
        preview = operation == "preview"
        subprocess.run([*stream_options, "-i", str(raw), "-map_metadata", "-1", "-af", f"volume={gain:.2f}dB",
                        "-ac", "1", "-c:a", "libmp3lame", "-b:a", "48k" if preview else "96k", str(encoded)], **options)
        if not 0 < encoded.stat().st_size <= (MAX_PREVIEW_BYTES if preview else MAX_TRACK_BYTES):
            raise JobError("invalid-output")
        subprocess.run([*stream_options, "-xerror", "-i", str(encoded), "-f", "null", "-"], **options)
        with final.open("xb") as target:
            target.write(encoded.read_bytes())
    return {"file": final.name, "durationSeconds": round(seconds, 3),
            **{key: speech[key] for key in ("spokenText", "mapping", "warnings") if key in speech}}


def process_entries(operation, entries, glossary, models, output, ffmpeg, deadline):
    if operation == "translate":
        infer = translation_engine(models)
    else:
        infer, rate = voice_engine(models)

    def bounded_infer(*arguments):
        if time.monotonic() >= deadline:
            raise JobError("budget-exceeded")
        return infer(*arguments)

    results = []
    for entry in entries:
        language = entry["language"]
        result = {"language": language}
        try:
            if operation == "translate":
                fields = {field: translate_field(text, glossary, language, bounded_infer)
                          for field, text in entry["fields"].items()}
                if any(len(text) > FIELD_LIMITS[field] or "\x00" in text or
                       bool(text.strip()) != bool(entry["fields"][field].strip()) for field, text in fields.items()):
                    raise JobError("invalid-output")
                result["fields"] = fields
                warnings = set()
                for field, text in fields.items():
                    warnings.update(translation_warnings(entry["fields"][field], text, glossary, language))
                if warnings:
                    result["warnings"] = sorted(warnings)
            else:
                result.update(render_audio(entry, glossary, operation, output, bounded_infer, rate, ffmpeg))
        except JobError as error:
            result["error"] = str(error)
        except Exception as error:
            # An engine can fail for a specific language while the other entries still finish.
            result["error"] = "engine-failed"
            kind = type(error).__name__
            result["diagnostic"] = kind if kind in {
                "AttributeError", "ImportError", "KeyError", "ModuleNotFoundError", "OSError",
                "RuntimeError", "TypeError", "ValueError",
            } else "Other"
        results.append(result)
    return results


def run():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--prepare", action="store_true")
    parser.add_argument("--operation", required=True, choices=["translate", "synthesize", "preview"])
    parser.add_argument("--models", required=True, type=Path)
    parser.add_argument("--languages", help="comma-separated target languages for translation preparation")
    parser.add_argument("--input", type=Path)
    parser.add_argument("--output", type=Path)
    parser.add_argument("--ffmpeg", default="ffmpeg")
    parser.add_argument("--budget-seconds", type=int, default=240)
    args = parser.parse_args()
    root = Path(__file__).resolve().parents[1]
    if any(path and path.resolve().is_relative_to(root) for path in (args.models, args.input, args.output)):
        raise JobError("private-workspace-required")
    os.environ["HF_HUB_DISABLE_TELEMETRY"] = "1"
    os.environ["HF_HUB_DISABLE_PROGRESS_BARS"] = "1"
    if args.prepare:
        if args.input or args.output:
            raise JobError("invalid-input")
        languages = args.languages.split(",") if args.languages is not None else None
        if languages is not None and (args.operation != "translate" or
                                      len(set(languages)) != len(languages) or
                                      set(languages) - set(LANGUAGES[1:])):
            raise JobError("invalid-input")
        prepare_models(args.operation, args.models, languages)
        return
    if (args.languages is not None or not args.input or not args.output or args.output.exists() or args.input.stat().st_size > 512 * 1024
            or not 1 <= args.budget_seconds <= 300):
        raise JobError("invalid-input")
    os.environ["HF_HUB_OFFLINE"] = "1"
    os.environ["TRANSFORMERS_OFFLINE"] = "1"
    entries, glossary = validate_request(json.loads(args.input.read_text(encoding="utf-8")), args.operation)
    deadline = time.monotonic() + args.budget_seconds
    results = process_entries(args.operation, entries, glossary, args.models, args.output, args.ffmpeg, deadline)
    with args.output.open("x", encoding="utf-8") as target:
        json.dump({"results": results}, target, ensure_ascii=False, allow_nan=False)


if __name__ == "__main__":
    try:
        run()
    except Exception:
        print("TESTv1 studio engine stopped.", file=sys.stderr)
        sys.exit(1)
