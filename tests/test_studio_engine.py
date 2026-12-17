import importlib.util
from pathlib import Path
import unittest
from unittest.mock import patch


script = Path(__file__).resolve().parents[1] / "scripts" / "run-studio-engine.py"
spec = importlib.util.spec_from_file_location("studio_engine", script)
engine = importlib.util.module_from_spec(spec)
spec.loader.exec_module(engine)


class StudioEngineTest(unittest.TestCase):
    def test_explicit_passages_are_independently_translated_and_keep_their_breaks(self):
        result = engine.translate_text("Première ligne.\nDeuxième ligne.\n\nDernier passage.", "en", lambda text, _: text.upper())
        self.assertEqual(result, "PREMIÈRE LIGNE.\nDEUXIÈME LIGNE.\n\nDERNIER PASSAGE.")

    def test_partial_translation_preserves_blank_source_fields(self):
        entries, glossary = engine.validate_request({
            "entries": [{"language": "en", "fields": {"title": "Le musée.", "subtitle": ""}}],
        }, "translate")
        with patch.object(engine, "translation_engine", return_value=lambda text, _: "The museum."):
            result = engine.process_entries("translate", entries, glossary, None, None, None, float("inf"))
        self.assertEqual(result, [{"language": "en", "fields": {"title": "The museum.", "subtitle": ""}}])

    def test_deadline_preserves_earlier_language_results(self):
        entries = [
            {"language": language, "fields": {"title": "Le musée."}}
            for language in ("en", "it")
        ]
        with (
            patch.object(engine, "translation_engine", return_value=lambda text, _: "The museum."),
            patch.object(engine.time, "monotonic", side_effect=[0, 2]),
        ):
            result = engine.process_entries("translate", entries, [], None, None, None, 1)
        self.assertEqual(result, [
            {"language": "en", "fields": {"title": "The museum."}},
            {"language": "it", "error": "budget-exceeded"},
        ])

    def test_audio_engine_supports_the_advertised_speed_range(self):
        for speed in (0.8, 1.3):
            entries, _ = engine.validate_request({"entries": [
                {"language": "fr", "voice": "M1", "text": "Le musée.", "speed": speed},
            ]}, "preview")
            self.assertEqual(entries[0]["speed"], speed)
        with self.assertRaises(engine.JobError):
            engine.validate_request({"entries": [
                {"language": "fr", "voice": "M1", "text": "Le musée.", "speed": 1.35},
            ]}, "preview")

    def test_audio_adjustments_have_bounded_values_and_preserve_headroom(self):
        entry = {"language": "en", "voice": "M1", "text": "The museum.", "speed": 1,
                 "pauseMs": 600, "gainDb": 4}
        parsed, _ = engine.validate_request({"entries": [entry]}, "synthesize")
        self.assertEqual(parsed[0], entry)
        for edits in ({"pauseMs": 601}, {"gainDb": -4.1}, {"gainDb": True}):
            with self.assertRaises(engine.JobError):
                engine.validate_request({"entries": [entry | edits]}, "synthesize")
        _, gain = engine.duration_and_gain(1000, 1000, 10, 0.9, 1000, 2, 4)
        self.assertLess(gain, 0)
        _, gain = engine.duration_and_gain(1000, 1000, 10, 0.25, 1000, 2, -3)
        self.assertAlmostEqual(gain, -3)

    def test_existing_glossary_terms_preserve_full_sentence_translation(self):
        source = "En 1944, une carte repère Colleville-sur-Mer."
        glossary = [{"term": term, "preserve": True} for term in ("1944", "Colleville-sur-Mer")]
        expected = "In 1944, a map identifies Colleville-sur-Mer."
        with patch.object(engine, "translate_text", return_value=expected) as translator:
            self.assertEqual(engine.translate_field(source, glossary, "en", None), expected)
        translator.assert_called_once_with(source, "en", None)

    def test_a_missing_glossary_term_preserves_punctuation_and_boundary(self):
        glossary = [{"term": term, "preserve": True} for term in ("1944", "Colleville-sur-Mer")]
        outputs = iter(["A map identifies the village.", "In", "a map identifies"])
        self.assertEqual(engine.translate_field(
            "En 1944, une carte repère Colleville-sur-Mer.", glossary, "en", lambda *_: next(outputs),
        ), "In 1944, a map identifies Colleville-sur-Mer.")


if __name__ == "__main__":
    unittest.main()
