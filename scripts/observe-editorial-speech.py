"""Produce private acoustic observations for the TESTv1 editorial runner."""

import argparse
import hashlib
import importlib.metadata
import json
import math
import subprocess
import time
from pathlib import Path

MODEL = "Systran/faster-whisper-small"
MODEL_REVISION = "536b0662742c02347bc0e980a01041f333bce120"
MAX_BYTES = 12 * 1024**2
MAX_SECONDS = 180
RATE = 16000
LANGUAGES = ("fr", "en", "de", "it", "pl", "nl", "es")


def speech(args):
    import numpy as np
    from faster_whisper import WhisperModel

    if not 0 < args.audio.stat().st_size <= MAX_BYTES or args.audio.suffix.lower() != ".mp3":
        raise ValueError("unsupported media")
    if hashlib.sha256(args.audio.read_bytes()).hexdigest() != args.sha256:
        raise ValueError("media identity mismatch")
    pcm = subprocess.run(
        [args.ffmpeg, "-nostdin", "-loglevel", "error", "-protocol_whitelist", "file,pipe", "-i", str(args.audio),
         "-vn", "-ac", "1", "-ar", str(RATE), "-t", str(MAX_SECONDS + 1), "-f", "s16le", "-"],
        check=True, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=30,
    ).stdout
    duration = len(pcm) / (2 * RATE)
    if not 0 < duration <= MAX_SECONDS:
        raise ValueError("unsupported duration")
    waveform = np.frombuffer(pcm, dtype="<i2").astype(np.float32) / 32768
    started = time.monotonic()
    model = WhisperModel(str(args.model), device="cpu", compute_type="int8", cpu_threads=2, local_files_only=True)
    segments, _ = model.transcribe(waveform, language=args.language, word_timestamps=True, beam_size=5,
                                  condition_on_previous_text=False, temperature=0, vad_filter=False)
    words = []
    previous_end = 0
    for segment in segments:
        for word in segment.words or ():
            text = word.word.strip()
            if not text:
                continue
            start, end = word.start, word.end
            trustworthy = (math.isfinite(word.probability) and word.probability >= 0.65 and
                           math.isfinite(start) and math.isfinite(end) and previous_end <= start < end <= duration)
            result = {"text": text, "uncertain": not trustworthy}
            if trustworthy:
                result["timing"] = {"startSeconds": start, "endSeconds": end}
                previous_end = end
            words.append(result)
            if len(words) > 1300:
                raise ValueError("too many observations")
    metrics = {"seconds": round(time.monotonic() - started, 3)}
    try:
        import resource
        metrics["peakRssKiB"] = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
    except ImportError:
        pass  # Only the Linux runner reports peak RSS in KiB.
    return {"durationSeconds": duration, "observations": {
        "audioSha256": args.sha256, "language": args.language, "mode": "words", "items": words,
        "engine": {"id": "faster-whisper-small", "version": importlib.metadata.version("faster-whisper"),
                   "modelRevision": MODEL_REVISION},
    }, "metrics": metrics}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--download", action="store_true")
    parser.add_argument("--model", type=Path, required=True)
    parser.add_argument("--audio", type=Path)
    parser.add_argument("--sha256")
    parser.add_argument("--language", choices=LANGUAGES)
    parser.add_argument("--output", type=Path)
    parser.add_argument("--ffmpeg", default="ffmpeg")
    args = parser.parse_args()
    if args.download:
        from huggingface_hub import snapshot_download
        snapshot_download(MODEL, revision=MODEL_REVISION, local_dir=args.model,
                          allow_patterns=["config.json", "model.bin", "tokenizer.json", "vocabulary.txt"])
        return
    if not all((args.audio, args.sha256, args.language, args.output)):
        parser.error("the audio, language, SHA-256 and output are required")
    result = speech(args)
    with args.output.open("x", encoding="utf-8") as output:
        json.dump(result, output, ensure_ascii=False, allow_nan=False, separators=(",", ":"))


if __name__ == "__main__":
    main()
