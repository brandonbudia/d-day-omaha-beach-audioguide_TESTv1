import importlib.util
from pathlib import Path
import sys
from types import SimpleNamespace
import unittest
from unittest.mock import patch


script = Path(__file__).resolve().parents[1] / "scripts" / "run-studio-engine.py"
spec = importlib.util.spec_from_file_location("studio_translation_engine", script)
engine = importlib.util.module_from_spec(spec)
spec.loader.exec_module(engine)


class TranslationQualityTest(unittest.TestCase):
    def test_selective_model_preparation_and_safetensors(self):
        calls = []
        hub = SimpleNamespace(snapshot_download=lambda *args, **kwargs: calls.append((args, kwargs)))
        with patch.dict(sys.modules, {"huggingface_hub": hub}):
            engine.prepare_models("translate", Path("models"), ["en"])
            self.assertEqual(len(calls), 1)
            self.assertEqual(calls[0][0], (engine.MARIAN_EN_MODEL,))
            self.assertIn("model.safetensors", calls[0][1]["allow_patterns"])
            calls.clear()
            engine.prepare_models("translate", Path("models"), ["nl", "de"])
            self.assertEqual([call[0] for call in calls], [(engine.TRANSLATION_MODEL,)])

    def test_glossary_variants_preserve_inflected_forms(self):
        glossary = [{"term": "plage", "preserve": False,
                     "translations": {"de": "Strand"}, "variants": {"de": ["Strandes"]}}]
        source = "Nous admirons le paysage de la plage."
        target = "Wir bewundern die Landschaft des Strandes."
        self.assertEqual(engine.translate_field(source, glossary, "de", lambda *_: target), target)
        self.assertNotIn("glossary-review", engine.translation_warnings(source, target, glossary, "de"))

    def test_preferred_term_missing_flags_review_without_fragmenting_sentence(self):
        glossary = [{"term": "guerre", "preserve": False, "translations": {"en": "war"}}]
        source = "Le musée raconte la guerre."
        for target in ("The museum recounts the conflict.", "The museum tells the story of warships."):
            calls = []
            def infer(text, _):
                calls.append(text)
                return target
            self.assertEqual(engine.translate_field(source, glossary, "en", infer), target)
            self.assertEqual(calls, [source])
            self.assertIn("glossary-review", engine.translation_warnings(source, target, glossary, "en"))

    def test_glossary_terms_must_cover_repeated_source_occurrences(self):
        glossary = [{"term": "D-Day", "preserve": True}]
        self.assertIn("glossary-review", engine.translation_warnings("D-Day, D-Day", "D-Day", glossary, "en"))

    def test_variants_inputs_are_bounded_and_unique(self):
        value = {"entries": [{"language": "en", "fields": {"title": "Le musée"}}],
                 "glossary": [{"term": "plage", "preserve": False, "variants": {"de": ["Strandes"]}}]}
        parsed, glossary = engine.validate_request(value, "translate")
        self.assertEqual(glossary, value["glossary"])
        for invalid in ({"en": "beach"}, {"de": ["s"] * 6}, {"xx": ["s"]},
                        {"en": ["x" * 101]}, {"en": ["beach", " BEACH "]}, {"en": [42]}):
            value["glossary"][0]["variants"] = invalid
            with self.assertRaises(engine.JobError):
                engine.validate_request(value, "translate")

    def test_numbers_and_proper_names_are_checked_and_locale_decimal_is_valid(self):
        source = "Le capitaine René Martin a parcouru 2,5 km jusqu'à Colleville-sur-Mer en 1944."
        correct = "Captain René Martin travelled 2.5 km to Colleville-sur-Mer in 1944."
        self.assertNotIn("numbers-review", engine.translation_warnings(source, correct, [], "en"))
        damaged = "Captain Paul Martin travelled 3.5 km to a town in 1945."
        self.assertTrue({"numbers-review", "proper-names-review"} <=
                        engine.translation_warnings(source, damaged, [], "en"))

    def test_review_flags_copy_wrong_language_dropped_paragraph_and_repetition(self):
        source = "Aujourd'hui vous pouvez observer cette plage avec nous.\n\nPrenez quelques instants dans ce musée."
        self.assertTrue({"source-copy-review", "language-review", "paragraphs-review"} <=
                        engine.translation_warnings(source, source.split("\n\n")[0], [], "en"))
        repeated = "Visitors can see this beach today. Visitors can see this beach today."
        self.assertIn("repetition-review", engine.translation_warnings(source, repeated, [], "en"))
        self.assertIn("length-review", engine.translation_warnings(source, "Beach.", [], "en"))

    def test_agreement_repairs_are_narrow_and_require_source_context(self):
        source = "Cette plage a changé. Nous vous souhaitons une excellente visite."
        self.assertEqual(engine.correct_agreement(source, "Diese Strand wurde bekannt. Wir wünschen Ihnen eine tolle Besuch.", "de"),
                         "Dieser Strand wurde bekannt. Wir wünschen Ihnen einen tollen Besuch.")
        self.assertEqual(engine.correct_agreement(source, "Deze strand. Een uitstekende bezoek.", "nl"),
                         "Dit strand. Een uitstekend bezoek.")
        self.assertEqual(engine.correct_agreement("Observez le paysage qui vous entoure.",
                         "Bekijk het landschap om je heen.", "nl"), "Bekijk het landschap om u heen.")
        self.assertEqual(engine.correct_agreement(source, "Wir besuchen diese Strand.", "de"), "Wir besuchen diese Strand.")
        self.assertEqual(engine.correct_agreement("Un nom propre", "Deze strand", "nl"), "Deze strand")
        self.assertEqual(engine.correct_agreement("Prenez le temps de voir le paysage qui vous entoure.",
                         "Prendi tempo per vedere il paesaggio che ti circonda.", "it"),
                         "Prendete tempo per vedere il paesaggio che vi circonda.")
        source = "Aujourd'hui, elle constitue un lieu de mémoire et de transmission pour les générations futures."
        self.assertEqual(engine.correct_agreement(source,
                         "Dziś jest miejscem pamięci i transmisji dla przyszłych pokoleń.", "pl"),
                         "Dziś jest miejscem pamięci i jej przekazywania przyszłym pokoleniom.")

    def test_result_exposes_codes_without_leaking_text(self):
        entries = [{"language": "en", "fields": {"narration": "En 1944, le musée existe."}}]
        with patch.object(engine, "translation_engine", return_value=lambda *_: "In 1945, the museum exists."):
            result = engine.process_entries("translate", entries, [], None, None, None, float("inf"))
        self.assertEqual(result[0]["warnings"], ["numbers-review"])


if __name__ == "__main__":
    unittest.main()
