"""Isolated real-model recipe: no credentials, production drafts, or remote writes."""
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import time


LANGUAGES = {
    "fr": "Le 6 juin 1944, bienvenue à Omaha Beach. La Seconde Guerre mondiale.",
    "en": "On 6 June 1944, welcome to Omaha Beach. The Second World War.",
    "de": "Am 6. Juni 1944. Willkommen am Omaha Beach.",
    "it": "Il 6 giugno 1944. Benvenuti a Omaha Beach.",
    "es": "El 6 de junio de 1944. Bienvenidos a Omaha Beach.",
    "nl": "Op 6 juni 1944. Welkom op Omaha Beach.",
    "pl": "6 czerwca 1944 roku. Witamy na Omaha Beach.",
}


def main():
    operation, directory = sys.argv[1:]
    root = Path(directory)
    root.mkdir()
    model = root / "models"
    script = Path(__file__).resolve().parents[1] / "scripts" / "run-studio-engine.py"
    source = "Bienvenue à Omaha Beach.\n\nLe 6 juin 1944, prenez quelques instants pour observer le paysage."
    glossary = [{"term": "Omaha Beach", "preserve": True}]
    if operation == "translate":
        entries = [{"language": language, "fields": {"narration": source}} for language in LANGUAGES if language != "fr"]
    else:
        entries = [{"language": language, "text": text, "voice": "F1", "speed": 1.0, "pauseMs": 180, "gainDb": 0}
                   for language, text in LANGUAGES.items()]
        entries[0]["pronunciations"] = [{"term": "Omaha", "spoken": "O-ma-ha"}]
    request = root / "request.json"
    response = root / "result.json"
    request.write_text(json.dumps({"entries": entries, "glossary": glossary}, ensure_ascii=False), encoding="utf-8")
    command = [sys.executable, str(script), "--operation", operation, "--models", str(model)]
    started = time.monotonic()
    subprocess.run([*command, "--prepare", *(["--languages", ",".join(entry["language"] for entry in entries)]
                                               if operation == "translate" else [])], check=True, timeout=390)
    prepared = time.monotonic()
    subprocess.run([*command, "--input", str(request), "--output", str(response), "--budget-seconds", "300"],
                   env={**os.environ, "HF_HUB_OFFLINE": "1", "TRANSFORMERS_OFFLINE": "1"}, check=True, timeout=330)
    results = json.loads(response.read_text(encoding="utf-8"))["results"]
    assert len(results) == len(entries), "Number of results"
    for entry, result in zip(entries, results):
        language = entry["language"]
        assert result["language"] == language and not result.get("error"), f"Failed language: {language} {result.get('error')}"
        if operation == "translate":
            translated = result["fields"]["narration"]
            assert translated.strip() and "1944" in translated and "Omaha Beach" in translated, f"Fidelity: {language}"
        else:
            path = root / result["file"]
            assert 0 < result["durationSeconds"] <= 600 and 0 < path.stat().st_size <= 12 * 1024**2
            assert "1944" not in result["spokenText"], f"Normalization: {language}"
            subprocess.run(["ffmpeg", "-nostdin", "-v", "error", "-xerror", "-i", str(path), "-f", "null", "-"], check=True)
            print(f"{language}: {result['durationSeconds']:.3f}s, {path.stat().st_size} bytes, sha256={hashlib.sha256(path.read_bytes()).hexdigest()}")
    print(f"{operation}: {len(results)}/{len(entries)}; preparation={prepared-started:.1f}s; inference={time.monotonic()-prepared:.1f}s")


if __name__ == "__main__":
    main()
