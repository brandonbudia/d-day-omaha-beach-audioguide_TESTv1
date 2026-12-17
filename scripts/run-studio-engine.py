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
        chunks = [infer(piece, language).strip() for piece in text_chunks(passage, 380)]
        if not chunks or any(not item for item in chunks):
            raise JobError("empty-result")
        translated.append(" ".join(chunks))
    return "".join(translated)


def translate_field(text, glossary, language, infer):
    if not any(char.isalpha() for char in text):
        return text.strip()
    translated = translate_text(text, language, infer)
    replacements = glossary_replacements(glossary, language, pronunciation=False)
    if not replacements:
        return translated

    required = {}
    for match in term_pattern(replacements).finditer(text):
        source = match.group()
        required[source] = replacements[source.lower()] or source
    for source, target in required.items():
        translated = term_pattern([source]).sub(lambda _: target, translated)
    if all(target in translated for target in required.values()):
        return translated

    # Keep full-sentence context whenever the engine already preserves the glossary.
    # A missing term can be protected by translating only the text around it.
    output = []
    for part, frozen in protected_spans(text, glossary, language):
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
        if (not isinstance(item, dict) or set(item) - {"term", "preserve", "translations", "pronunciations"} or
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
            if (set(entry) - {"language", "text", "voice", "speed", "pauseMs", "gainDb"} or
                    not check_text(entry.get("text"), limit) or entry.get("voice") not in VOICES or
                    type(speed) not in (int, float) or not 0.8 <= speed <= 1.3 or
                    type(pause) not in (int, float) or not 80 <= pause <= 600 or
                    type(gain) not in (int, float) or not -4 <= gain <= 4):
                raise JobError("invalid-input")
    return entries, glossary


def check_text(value, limit):
    return isinstance(value, str) and len(value) <= limit and bool(value.strip()) and "\x00" not in value


def prepare_models(operation, models):
    from huggingface_hub import snapshot_download

    if operation == "translate":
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
    from transformers import M2M100ForConditionalGeneration, M2M100Tokenizer

    torch.set_num_threads(CPU_THREADS)
    directory = models / "m2m100"
    tokenizer = M2M100Tokenizer.from_pretrained(directory, src_lang="fr", local_files_only=True)
    model = M2M100ForConditionalGeneration.from_pretrained(directory, use_safetensors=True,
                                                          local_files_only=True).eval()
    if any(tensor.is_meta for tensor in (*model.parameters(), *model.buffers())):
        raise JobError("model-not-materialized")

    def infer(text, language):
        with torch.inference_mode():
            tokens = model.generate(**tokenizer(text, return_tensors="pt"),
                                    forced_bos_token_id=tokenizer.get_lang_id(language),
                                    max_new_tokens=256, num_beams=3, do_sample=False)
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
    spoken = "".join(part for part, _ in protected_spans(entry["text"], glossary, language, pronunciation=True))
    if not check_text(spoken, 2 * FIELD_LIMITS["narration"]):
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
    return {"file": final.name, "durationSeconds": round(seconds, 3)}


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
                if any(Counter(NUMBERS.findall(entry["fields"][field])) != Counter(NUMBERS.findall(text))
                       for field, text in fields.items()):
                    result["warnings"] = ["numbers-review"]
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
        prepare_models(args.operation, args.models)
        return
    if (not args.input or not args.output or args.output.exists() or args.input.stat().st_size > 512 * 1024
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
