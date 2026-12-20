import importlib.util
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from scripts.studio_pronunciation import normalize_speech


spec = importlib.util.spec_from_file_location("studio_engine", Path(__file__).resolve().parents[1] / "scripts" / "run-studio-engine.py")
engine = importlib.util.module_from_spec(spec)
spec.loader.exec_module(engine)


class StudioPronunciationTest(unittest.TestCase):
    def assert_mapping(self, source, result):
        # JS source offsets are UTF-16, not Python code point offsets.
        encoded = source.encode("utf-16-le")
        reconstructed = []
        previous = 0
        for edit in result["mapping"]:
            start, end = 2 * edit["start"], 2 * edit["end"]
            self.assertGreaterEqual(start, previous)
            self.assertEqual(encoded[start:end].decode("utf-16-le"), edit["display"])
            reconstructed.extend((encoded[previous:start].decode("utf-16-le"), edit["spoken"]))
            previous = end
        reconstructed.append(encoded[previous:].decode("utf-16-le"))
        self.assertEqual("".join(reconstructed), result["spokenText"])

    def test_examples_french(self):
        source = "Le 6 juin 1944. 150 soldats, 2,5 kilomètres, 75 %, 8 h 30 et 2e division. Seconde Guerre mondiale."
        result = normalize_speech(source, "fr")
        self.assertEqual(result["spokenText"], "Le six juin mille neuf cent quarante-quatre. cent cinquante soldats, deux virgule cinq kilomètres, soixante-quinze pour cent, huit heures trente et deuxième division. Segonde Guerre mondiale.")
        self.assert_mapping(source, result)

    def test_natural_forms_for_each_language(self):
        examples = {
            "fr": ("Le 1er mai 1944. 2,5 km, 75 %, 08:30, 2e division.",
                   ("premier mai mille neuf cent quarante-quatre", "deux virgule cinq kilomètres", "soixante-quinze pour cent", "huit heures trente", "deuxième division")),
            "en": ("On 6 June 1944. 2.5 km, 75%, 08:30, 2nd Division.",
                   ("the sixth of June, nineteen forty-four", "two point five kilometres", "seventy-five percent", "eight thirty", "second Division")),
            "de": ("Am 6. Juni 1944. 2,5 km, 75 %, 08:30 Uhr, 2. Division.",
                   ("sechsten Juni neunzehnhundertvierundvierzig", "zwei Komma fünf Kilometer", "fünfundsiebzig Prozent", "acht Uhr dreißig", "zweite Division")),
            "it": ("Il 6 giugno 1944. 2,5 km, 75 %, 08:30, 2ª divisione.",
                   ("sei giugno millenovecentoquarantaquattro", "due virgola cinque chilometri", "settantacinque per cento", "otto e trenta", "seconda divisione")),
            "pl": ("2 czerwca 1944 r. 2,5 km, 75 %, o 08:30, 2. dywizja.",
                   ("drugiego czerwca tysiąc dziewięćset czterdziestego czwartego roku.", "dwa przecinek pięć kilometra", "siedemdziesiąt pięć procent", "o ósmej trzydzieści", "druga dywizja")),
            "nl": ("Op 6 juni 1944. 2,5 km, 75 %, 08:30 uur, 2de divisie.",
                   ("zes juni negentien honderd vierenveertig", "twee komma vijf kilometer", "vijfenzeventig procent", "acht uur dertig", "tweede divisie")),
            "es": ("El 6 de junio de 1944. 2,5 km, 75 %, 08:30, 2.ª división.",
                   ("seis de junio de mil novecientos cuarenta y cuatro", "dos coma cinco kilómetros", "setenta y cinco por ciento", "ocho y treinta", "segunda división")),
        }
        for language, (source, expected) in examples.items():
            with self.subTest(language=language):
                result = normalize_speech(source, language)
                for phrase in expected:
                    self.assertIn(phrase, result["spokenText"])
                self.assertNotIn("warnings", result)
                self.assert_mapping(source, result)

    def test_ambiguous_numbers_and_identifiers_are_preserved(self):
        source = "I saw FR10, M4A1, station 23, 3/4, 123-456-789, 03/04/1944 and 07."
        result = normalize_speech(source, "en")
        self.assertEqual(result["spokenText"], source)
        self.assertIn("numeric-review", result["warnings"])
        self.assertEqual(result["mapping"], [])
        invalid = normalize_speech("31/02/1944. 25:61.", "fr")
        self.assertEqual(invalid["spokenText"], "31/02/1944. 25:61.")
        self.assertIn("numeric-review", invalid["warnings"])

    def test_dates_without_year_and_number_ranges(self):
        source = "The 6 June. June 6. 12/25/1944. 1944–1945. 3–4 km. World War II."
        result = normalize_speech(source, "en")
        self.assertEqual(result["spokenText"], "The sixth of June. June sixth. the twenty-fifth of December, nineteen forty-four. nineteen forty-four to nineteen forty-five. three to four kilometres. World War Two.")
        self.assert_mapping(source, result)
        result = normalize_speech("M. Dupont, p. ex. XXe siècle et 1 500 soldats.", "fr")
        self.assertEqual(result["spokenText"], "Monsieur Dupont, par exemple Vingtième siècle et mille cinq cents soldats.")

    def test_textual_dates_keep_acoustic_correspondence_for_each_number(self):
        source = "📍 Le 6 juin 1944."
        french = normalize_speech(source, "fr")
        self.assertEqual(french["spokenText"], "📍 Le six juin mille neuf cent quarante-quatre.")
        self.assertEqual([(edit["display"], edit["spoken"]) for edit in french["mapping"]],
                         [("6", "six"), ("1944", "mille neuf cent quarante-quatre")])
        self.assert_mapping(source, french)
        for source in ("On 6 June 1944.", "On June 6, 1944.", "On the 6th June 1944."):
            with self.subTest(source=source):
                english = normalize_speech(source, "en")
                self.assertEqual(len(english["mapping"]), 2)
                self.assertEqual(english["mapping"][0]["display"], "6th" if "6th" in source else "6")
                self.assertIn("sixth", english["mapping"][0]["spoken"])
                self.assertIn("1944", english["mapping"][1]["display"])
                self.assertIn("nineteen forty-four", english["mapping"][1]["spoken"])
                self.assert_mapping(source, english)
        numeric = normalize_speech("06/06/1944.", "fr")
        self.assertEqual(len(numeric["mapping"]), 1)
        self.assert_mapping("06/06/1944.", numeric)

    def test_custom_pronunciation_priority_language_scope_and_offsets(self):
        text = "📍 Colleville. Seconde.\nColleville-sur-Mer, 1944."
        global_terms = [{"term": "Colleville", "pronunciations": {"fr": "col-ville", "en": "callville"}},
                        {"term": "Seconde", "pronunciations": {"fr": "s'gon-de"}}]
        station = [{"term": "colleville", "spoken": "collevil"}, {"term": "seconde", "spoken": "segond'"}]
        result = normalize_speech(text, "fr", global_terms, station)
        self.assertEqual(result["spokenText"], "📍 collevil. segond'.\nColleville-sur-Mer, mille neuf cent quarante-quatre.")
        self.assertEqual(result["mapping"][0]["start"], 3)
        self.assertEqual("\n".join(part["display"] for part in result["spokenPassages"]), text)
        self.assert_mapping(text, result)
        self.assertEqual(normalize_speech("Colleville. Seconde.", "en", global_terms)["spokenText"], "callville. Seconde.")

    def test_large_mapping_is_omitted_instead_of_truncated(self):
        result = normalize_speech("150. " * 201, "fr")
        self.assertNotIn("mapping", result)
        self.assertIn("mapping-limited", result["warnings"])
        self.assertEqual(result["spokenText"], "cent cinquante. " * 201)

    def test_station_pronunciation_validation(self):
        entry = {"language": "fr", "voice": "M1", "text": "Le musée.", "speed": 1}
        valid = [{"term": "Musée", "spoken": "muzé"}]
        self.assertEqual(engine.validate_request({"entries": [entry | {"pronunciations": valid}]}, "preview")[0][0]["pronunciations"], valid)
        for invalid in ([{"term": "Musée", "spoken": ""}], valid + [{"term": "musée", "spoken": "musé"}],
                        [{"term": "Musée", "spoken": "mu\nzé"}], [{"term": "a", "spoken": "x" * 161}],
                        [{"term": str(n), "spoken": "x"} for n in range(61)]):
            with self.subTest(invalid=invalid), self.assertRaises(engine.JobError):
                engine.validate_request({"entries": [entry | {"pronunciations": invalid}]}, "synthesize")

    def test_render_passes_normalized_text_and_returns_exact_mapping(self):
        import numpy as np

        seen = []
        text = "Le 6 juin 1944.\nSeconde Guerre mondiale."
        entry = {"language": "fr", "voice": "M1", "text": text, "speed": 1, "pauseMs": 180}

        def infer(part, *_):
            seen.append(part)
            return np.sin(np.linspace(0, 100, 1000)) * 0.1

        # FFmpeg is mocked: this test is for the exact text given to inference
        # and the associated result metadata, separately from real audio tests.
        def ffmpeg(arguments, **_):
            destination = arguments[-1]
            if destination.endswith(".mp3"):
                Path(destination).write_bytes(b"mock-encoded-file")

        with tempfile.TemporaryDirectory() as directory, patch.object(engine.subprocess, "run", side_effect=ffmpeg):
            result = engine.render_audio(entry, [], "synthesize", Path(directory) / "result.json", infer, 1000, "ffmpeg")
        self.assertEqual(seen, ["Le six juin mille neuf cent quarante-quatre.", "Segonde Guerre mondiale."])
        self.assertEqual(result["spokenText"], "\n".join(seen))
        self.assert_mapping(text, result)


if __name__ == "__main__":
    unittest.main()
