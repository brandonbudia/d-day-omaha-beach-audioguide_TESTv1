"""Conservative, language-specific speech normalization for TESTv1.

The editorial text is never rewritten. Each substitution records the exact
source range in UTF-16 code units (as used by JavaScript). It supplies lexical
correspondence only, never inferred acoustic timings.
"""

from datetime import date
import re
import unicodedata


LANGUAGES = ("fr", "en", "de", "it", "pl", "nl", "es")
MAX_MAPPING = 200
DECIMAL = {"fr": "virgule", "en": "point", "de": "Komma", "it": "virgola",
           "pl": "przecinek", "nl": "komma", "es": "coma"}
PERCENT = {"fr": "pour cent", "en": "percent", "de": "Prozent", "it": "per cento",
           "pl": "procent", "nl": "procent", "es": "por ciento"}
RANGE = {"fr": "à", "en": "to", "de": "bis", "it": "a", "pl": "do", "nl": "tot", "es": "a"}
MONTHS = {
    "fr": "janvier février mars avril mai juin juillet août septembre octobre novembre décembre".split(),
    "en": "January February March April May June July August September October November December".split(),
    "de": "Januar Februar März April Mai Juni Juli August September Oktober November Dezember".split(),
    "it": "gennaio febbraio marzo aprile maggio giugno luglio agosto settembre ottobre novembre dicembre".split(),
    "pl": "stycznia lutego marca kwietnia maja czerwca lipca sierpnia września października listopada grudnia".split(),
    "nl": "januari februari maart april mei juni juli augustus september oktober november december".split(),
    "es": "enero febrero marzo abril mayo junio julio agosto septiembre octubre noviembre diciembre".split(),
}
ORDINAL_SUFFIX = {
    "fr": r"(?:er|re|ère|ème|eme|ième|ieme|e)",
    "en": r"(?:st|nd|rd|th)",
    "de": r"\.(?=\s+)",
    "it": r"(?:\.[ºª]|[ºª°])",
    "pl": r"\.(?=\s+)",
    "nl": r"(?:de|ste|e)",
    "es": r"(?:\.?[ºª]|\.(?:er|ro|ra))",
}
ORDINAL_CONTEXT = {
    "de": r"(?:division|bataillon|kompanie|regiment|armee|korps|weltkrieg|jahrhundert|tag|etage)\b",
    "pl": r"(?:dywizj\w*|batalion\w*|kompani\w*|pułk\w*|armi\w*|korpus\w*|wojn\w*|wiek\w*|dzień)\b",
}
ROMAN_CONTEXT = {
    "fr": r"(?:division|bataillon|compagnie|régiment|armée|corps|guerre|siècle|chapitre)\b",
    "en": r"(?:division|battalion|company|regiment|army|corps|century|chapter)\b",
    "de": ORDINAL_CONTEXT["de"],
    "it": r"(?:divisione|battaglione|compagnia|reggimento|armata|corpo|guerra|secolo|capitolo)\b",
    "pl": ORDINAL_CONTEXT["pl"],
    "nl": r"(?:divisie|bataljon|compagnie|regiment|leger|korps|wereldoorlog|eeuw|hoofdstuk)\b",
    "es": r"(?:división|batallón|compañía|regimiento|ejército|cuerpo|guerra|siglo|capítulo)\b",
}
ABBREVIATIONS = {
    "fr": {"M.": "monsieur", "Mme": "madame", "Mlle": "mademoiselle", "Dr": "docteur",
           "p. ex.": "par exemple", "c.-à-d.": "c'est-à-dire", "etc.": "et cetera",
           "av. J.-C.": "avant Jésus-Christ", "apr. J.-C.": "après Jésus-Christ"},
    "en": {"Mr.": "mister", "Mrs.": "missus", "Dr.": "doctor", "e.g.": "for example",
           "i.e.": "that is", "etc.": "et cetera", "a.m.": "a m", "p.m.": "p m"},
    "de": {"Dr.": "Doktor", "z. B.": "zum Beispiel", "d. h.": "das heißt",
           "bzw.": "beziehungsweise", "usw.": "und so weiter"},
    "it": {"dott.": "dottore", "sig.": "signor", "p. es.": "per esempio", "ecc.": "eccetera"},
    "pl": {"np.": "na przykład", "tj.": "to jest", "itd.": "i tak dalej", "dr": "doktor"},
    "nl": {"bijv.": "bijvoorbeeld", "d.w.z.": "dat wil zeggen", "enz.": "enzovoort"},
    "es": {"Dr.": "doctor", "Dra.": "doctora", "p. ej.": "por ejemplo", "etc.": "etcétera"},
}
# The three Polish forms are singular, plural (2–4 except 12–14), genitive
# plural. A decimal in Polish normally takes the genitive singular.
UNITS = {
    "fr": {
        "km": ("kilomètre", "kilomètres"), "m": ("mètre", "mètres"), "cm": ("centimètre", "centimètres"),
        "mm": ("millimètre", "millimètres"), "kg": ("kilogramme", "kilogrammes"), "g": ("gramme", "grammes"),
        "t": ("tonne", "tonnes"), "l": ("litre", "litres"), "ml": ("millilitre", "millilitres"),
        "h": ("heure", "heures"), "min": ("minute", "minutes"), "s": ("segonde", "segondes"),
        "m²": ("mètre carré", "mètres carrés"), "km²": ("kilomètre carré", "kilomètres carrés"),
        "km/h": ("kilomètre par heure", "kilomètres par heure"), "m/s": ("mètre par segonde", "mètres par segonde"),
        "°C": ("degré Celsius", "degrés Celsius"),
    },
    "en": {
        "km": ("kilometre", "kilometres"), "m": ("metre", "metres"), "cm": ("centimetre", "centimetres"),
        "mm": ("millimetre", "millimetres"), "kg": ("kilogram", "kilograms"), "g": ("gram", "grams"),
        "t": ("tonne", "tonnes"), "l": ("litre", "litres"), "ml": ("millilitre", "millilitres"),
        "h": ("hour", "hours"), "min": ("minute", "minutes"), "s": ("second", "seconds"),
        "m²": ("square metre", "square metres"), "km²": ("square kilometre", "square kilometres"),
        "km/h": ("kilometre per hour", "kilometres per hour"), "m/s": ("metre per second", "metres per second"),
        "°C": ("degree Celsius", "degrees Celsius"),
    },
    "de": {
        "km": ("Kilometer",) * 2, "m": ("Meter",) * 2, "cm": ("Zentimeter",) * 2,
        "mm": ("Millimeter",) * 2, "kg": ("Kilogramm",) * 2, "g": ("Gramm",) * 2,
        "t": ("Tonne", "Tonnen"), "l": ("Liter",) * 2, "ml": ("Milliliter",) * 2,
        "h": ("Stunde", "Stunden"), "min": ("Minute", "Minuten"), "s": ("Sekunde", "Sekunden"),
        "m²": ("Quadratmeter",) * 2, "km²": ("Quadratkilometer",) * 2,
        "km/h": ("Kilometer pro Stunde",) * 2, "m/s": ("Meter pro Sekunde",) * 2,
        "°C": ("Grad Celsius",) * 2,
    },
    "it": {
        "km": ("chilometro", "chilometri"), "m": ("metro", "metri"), "cm": ("centimetro", "centimetri"),
        "mm": ("millimetro", "millimetri"), "kg": ("chilogrammo", "chilogrammi"), "g": ("grammo", "grammi"),
        "t": ("tonnellata", "tonnellate"), "l": ("litro", "litri"), "ml": ("millilitro", "millilitri"),
        "h": ("ora", "ore"), "min": ("minuto", "minuti"), "s": ("secondo", "secondi"),
        "m²": ("metro quadrato", "metri quadrati"), "km²": ("chilometro quadrato", "chilometri quadrati"),
        "km/h": ("chilometro orario", "chilometri orari"), "m/s": ("metro al secondo", "metri al secondo"),
        "°C": ("grado Celsius", "gradi Celsius"),
    },
    "pl": {
        "km": ("kilometr", "kilometry", "kilometrów", "kilometra"), "m": ("metr", "metry", "metrów", "metra"),
        "cm": ("centymetr", "centymetry", "centymetrów", "centymetra"),
        "mm": ("milimetr", "milimetry", "milimetrów", "milimetra"),
        "kg": ("kilogram", "kilogramy", "kilogramów", "kilograma"), "g": ("gram", "gramy", "gramów", "grama"),
        "t": ("tona", "tony", "ton", "tony"), "l": ("litr", "litry", "litrów", "litra"),
        "ml": ("mililitr", "mililitry", "mililitrów", "mililitra"),
        "h": ("godzina", "godziny", "godzin", "godziny"), "min": ("minuta", "minuty", "minut", "minuty"),
        "s": ("sekunda", "sekundy", "sekund", "sekundy"),
        "m²": ("metr kwadratowy", "metry kwadratowe", "metrów kwadratowych", "metra kwadratowego"),
        "km²": ("kilometr kwadratowy", "kilometry kwadratowe", "kilometrów kwadratowych", "kilometra kwadratowego"),
        "km/h": ("kilometr na godzinę", "kilometry na godzinę", "kilometrów na godzinę", "kilometra na godzinę"),
        "m/s": ("metr na sekundę", "metry na sekundę", "metrów na sekundę", "metra na sekundę"),
        "°C": ("stopień Celsjusza", "stopnie Celsjusza", "stopni Celsjusza", "stopnia Celsjusza"),
    },
    "nl": {
        "km": ("kilometer",) * 2, "m": ("meter",) * 2, "cm": ("centimeter",) * 2, "mm": ("millimeter",) * 2,
        "kg": ("kilogram",) * 2, "g": ("gram",) * 2, "t": ("ton",) * 2, "l": ("liter",) * 2,
        "ml": ("milliliter",) * 2, "h": ("uur",) * 2, "min": ("minuut", "minuten"), "s": ("seconde", "seconden"),
        "m²": ("vierkante meter",) * 2, "km²": ("vierkante kilometer",) * 2,
        "km/h": ("kilometer per uur",) * 2, "m/s": ("meter per seconde",) * 2, "°C": ("graad Celsius", "graden Celsius"),
    },
    "es": {
        "km": ("kilómetro", "kilómetros"), "m": ("metro", "metros"), "cm": ("centímetro", "centímetros"),
        "mm": ("milímetro", "milímetros"), "kg": ("kilogramo", "kilogramos"), "g": ("gramo", "gramos"),
        "t": ("tonelada", "toneladas"), "l": ("litro", "litros"), "ml": ("mililitro", "mililitros"),
        "h": ("hora", "horas"), "min": ("minuto", "minutos"), "s": ("segundo", "segundos"),
        "m²": ("metro cuadrado", "metros cuadrados"), "km²": ("kilómetro cuadrado", "kilómetros cuadrados"),
        "km/h": ("kilómetro por hora", "kilómetros por hora"), "m/s": ("metro por segundo", "metros por segundo"),
        "°C": ("grado Celsius", "grados Celsius"),
    },
}

# Boundaries keep an embedded digit in names and equipment codes untouched.
NUMBER = r"[+-]?[0-9]+(?:[.,][0-9]+|[ \u00a0\u202f][0-9]{3})*"
ROMAN = re.compile(r"(?=[MDCLXVI]+$)M{0,3}(?:CM|CD|D?C{0,3})(?:XC|XL|L?X{0,3})(?:IX|IV|V?I{0,3})$")
IDENTIFIER_CONTEXT = re.compile(r"(?:\b(?:station|pièce|stop|stazione|stacja|halte|parada|pieza|"
                                r"type|typ|tipo|mark|model|modèle|ref|référence|nr|n°|nr\.)\s+|"
                                r"\b[A-Z]{1,6}[ -]+)$", re.IGNORECASE)
IDENTIFIER_TOKEN = r"(?:[A-Za-z]{1,8}(?:-)?[0-9]+(?:[A-Za-z0-9-]*))"


def cardinal(number, language, mode="cardinal"):
    # Kept lazy so translation jobs do not install the voice-only dependency.
    from num2words import num2words
    return num2words(number, lang=language, to=mode)


def ordinal(number, language, feminine=False, context=""):
    words = cardinal(number, language, "ordinal")
    prefix = context.casefold().rstrip()
    if language == "fr" and number == 1:
        return "première" if feminine else "premier"
    if language == "de":
        if re.search(r"\b(?:am|vom|zum|im|den|mit|der|zur|dem)$", prefix):
            return words + "n"
        return words
    if language == "it" and feminine and words.endswith("o"):
        return words[:-1] + "a"
    if language == "es":
        if feminine:
            return re.sub(r"o\b", "a", words)
        if number in (1, 3) and context == "before-noun":
            return "primer" if number == 1 else "tercer"
    if language == "pl" and feminine:
        return " ".join(polish_adjective(part, "f") for part in words.split())
    return words


def polish_adjective(word, mode):
    if word.endswith("ki") or word.endswith("gi"):
        return word[:-1] + "a" if mode == "f" else word + "ego"
    if word.endswith("i"):
        return word + ("a" if mode == "f" else "ego")
    if word.endswith("y"):
        return word[:-1] + ("a" if mode == "f" else "ego")
    return word


def year(number, language, polish_case=False):
    if language == "pl" and polish_case:
        return " ".join(polish_adjective(word, "g")
                        for word in cardinal(number, language, "ordinal").split())
    return cardinal(number, language, "year")


def number_parts(value, language):
    negative = value.startswith("-")
    explicit_plus = value.startswith("+")
    rest = value.lstrip("+-").replace("\u00a0", " ").replace("\u202f", " ")
    decimal = "." if language == "en" else ","
    grouping_mark = "," if language == "en" else "." if language in {"de", "it", "es", "nl"} else None
    if rest.count(decimal) > 1:
        return None
    integer, sep, fraction = rest.partition(decimal)
    if sep and (not fraction.isascii() or not fraction.isdigit() or len(fraction) > 12):
        return None
    marks = [c for c in (" ", ".", ",") if c in integer]
    if marks:
        if len(marks) != 1 or marks[0] not in (" ", grouping_mark):
            return None
        groups = integer.split(marks[0])
        if not 1 <= len(groups[0]) <= 3 or any(len(group) != 3 for group in groups[1:]):
            return None
        integer = "".join(groups)
    if not integer.isascii() or not integer.isdigit() or len(integer) > 12:
        return None
    # A leading zero outside a contextual date and time can indicate a code.
    if len(integer) > 1 and integer.startswith("0"):
        return None
    return (-1 if negative else 1) * int(integer), fraction if sep else None, explicit_plus, negative


def say_number(parts, language, as_year=False, unit=None):
    number, fraction, explicit_plus, negative = parts
    value = abs(number)
    if as_year and not fraction and not negative and not explicit_plus:
        words = year(value, language)
    else:
        words = cardinal(value, language)
    if fraction is not None:
        words += " " + DECIMAL[language] + " " + " ".join(cardinal(int(digit), language) for digit in fraction)
    elif unit:
        # Gender for the common feminine duration and mass units.
        if language == "fr" and unit in {"t", "h", "min", "s"} and value % 10 == 1 and value % 100 != 11:
            words = re.sub(r"\bun\b$", "une", words)
        if language == "de" and value == 1:
            words = "eine" if unit in {"t", "h", "min", "s"} else "ein"
        if language == "it" and value == 1:
            words = "una" if unit in {"t", "h"} else "un"
        if language == "es":
            feminine = unit in {"t", "h"}
            words = re.sub(r"veintiuno$", "veintiuna" if feminine else "veintiún", words)
            words = re.sub(r"\buno$", "una" if feminine else "un", words)
        if language == "pl" and unit in {"t", "h", "min", "s"}:
            words = re.sub(r"\bjeden$", "jedna", words)
            words = re.sub(r"\bdwa$", "dwie", words)
    if negative:
        minus = {"fr": "moins", "en": "minus", "de": "minus", "it": "meno",
                 "pl": "minus", "nl": "min", "es": "menos"}[language]
        words = f"{minus} {words}"
    elif explicit_plus:
        plus = {"fr": "plus", "en": "plus", "de": "plus", "it": "più",
                "pl": "plus", "nl": "plus", "es": "más"}[language]
        words = f"{plus} {words}"
    return words


def unit_label(unit, parts, language):
    number, fraction, _, _ = parts
    value = abs(number)
    choices = UNITS[language][unit]
    if language == "pl":
        index = 3 if fraction is not None else 0 if value == 1 else 1 if value % 10 in (2, 3, 4) and value % 100 not in (12, 13, 14) else 2
    elif language == "fr":
        index = int(value >= 2)
    else:
        index = int(value != 1 or fraction is not None)
    return choices[index]


def say_date(day, month, number, language, context, month_first=False):
    try:
        date(number if number is not None else 2000, month, day)
    except ValueError:
        return None
    name = MONTHS[language][month - 1]
    if language == "fr":
        prefix = "premier" if day == 1 else cardinal(day, language)
    elif language == "en":
        prefix = ordinal(day, language)
        suffix = f", {year(number, language)}" if number is not None else ""
        if month_first:
            return f"{name} {prefix}{suffix}"
        article = "" if re.search(r"\bthe\s+$", context, re.I) else "the "
        return f"{article}{prefix} of {name}{suffix}"
    elif language == "de":
        prefix = ordinal(day, language, context=context.strip())
        if not re.search(r"\b(?:am|vom|zum|im|den|mit|der|zur|dem)\s*$", context, re.I):
            prefix += "r"
    elif language == "it":
        prefix = "primo" if day == 1 else cardinal(day, language)
    elif language == "pl":
        prefix = " ".join(polish_adjective(word, "g") for word in ordinal(day, language).split())
        suffix = f" {year(number, language, polish_case=True)} roku" if number is not None else ""
        return f"{prefix} {name}{suffix}"
    elif language == "es":
        prefix = "primero" if day == 1 else cardinal(day, language)
        suffix = f" de {year(number, language)}" if number is not None else ""
        return f"{prefix} de {name}{suffix}"
    else:
        prefix = cardinal(day, language)
    suffix = f" {year(number, language)}" if number is not None else ""
    return f"{prefix} {name}{suffix}"


def say_time(hour, minute, language, context):
    if hour > 23 or minute > 59:
        return None
    hours = cardinal(hour, language)
    minutes = cardinal(minute, language)
    if language == "fr":
        head = "minuit" if hour == 0 else "midi" if hour == 12 else ("une heure" if hour == 1 else f"{hours} heures")
    elif language == "en":
        if not minute:
            return f"{hours} o'clock"
        minutes = ("oh " if minute < 10 else "") + minutes
        head = hours
    elif language == "de":
        head = f"{'ein' if hour == 1 else hours} Uhr"
    elif language == "it":
        head = "una" if hour == 1 else hours
        return head + (f" e {minutes}" if minute else " in punto")
    elif language == "es":
        head = "una" if hour == 1 else hours
        return head + (f" y {minutes}" if minute else " en punto")
    elif language == "pl":
        if hour == 0:
            head = "północ"
        else:
            head = ordinal(hour, language, feminine=True)
            if re.search(r"\bo\s+$", context, re.I):
                head = " ".join(word[:-1] + "ej" if word.endswith("a") else word
                                for word in head.split())
    else:
        head = f"{hours} uur"
    return head + (f" {minutes}" if minute else "")


def roman_number(value):
    if not ROMAN.fullmatch(value):
        return None
    values = {"I": 1, "V": 5, "X": 10, "L": 50, "C": 100, "D": 500, "M": 1000}
    total = 0
    for index, character in enumerate(value):
        current = values[character]
        if index + 1 < len(value) and current < values[value[index + 1]]:
            total -= current
        else:
            total += current
    return total if 0 < total <= 100 else None


def alternatives(values):
    return "|".join(re.escape(value) for value in sorted(values, key=len, reverse=True))


def glossary_terms(glossary, language, pronunciations):
    replacements = {}
    for entry in glossary:
        spoken = entry.get("pronunciations", {}).get(language)
        if spoken:
            replacements[unicodedata.normalize("NFC", entry["term"]).casefold()] = spoken
    # Exact station-specific correction takes precedence for identical terms.
    for entry in pronunciations:
        replacements[unicodedata.normalize("NFC", entry["term"]).casefold()] = entry["spoken"]
    return replacements


def speech_matcher(language, custom):
    month = alternatives(MONTHS[language])
    suffix = ORDINAL_SUFFIX[language]
    ordinal_day = {"fr": r"(?:er|re)?", "en": r"(?:st|nd|rd|th)?", "de": r"\.?",
                   "it": r"[º°]?", "pl": r"\.?", "nl": r"(?:de|ste|e)?", "es": r"(?:\.?[ºª])?"}[language]
    year_tail = r"(?:\s*[,]?\s*(?:de\s+)?(?P<year>[0-9]{4})(?:\s+r\.|\s+roku)?)?"
    local_date = rf"(?P<day>[0-9]{{1,2}}){ordinal_day}\s+(?:de\s+)?(?P<month>{month}){year_tail}"
    month_first = rf"(?P<month_first>{month})\s+(?P<day_first>[0-9]{{1,2}}){ordinal_day}(?:\s*,?\s*(?P<year_first>[0-9]{{4}}))?"
    unit = alternatives(UNITS[language])
    time_marker = {"fr": "h", "en": "h", "de": "Uhr", "it": "ore", "pl": r"godz\.?", "nl": "uur", "es": "h"}[language]
    parts = []
    if custom:
        parts.append(f"(?P<custom>{alternatives(custom)})")
    parts.extend((
        rf"(?P<iso_date>[0-9]{{4}}-[0-9]{{1,2}}-[0-9]{{1,2}})",
        rf"(?P<numeric_date>[0-9]{{1,2}}[./-][0-9]{{1,2}}[./-][0-9]{{4}})",
        f"(?P<local_date>{local_date})",
    ))
    if language == "en":
        parts.append(f"(?P<month_date>{month_first})")
    parts.extend((
        rf"(?P<time>[0-9]{{1,2}}(?::[0-9]{{1,2}}(?:\s*{time_marker})?|\s*{time_marker}\s*[0-9]{{1,2}}))",
        r"(?P<number_identifier>[0-9]+(?:[/:][0-9]+)+|[0-9]+(?:-[0-9]+){2,})",
        rf"(?P<ordinal>[0-9]+{suffix})",
        rf"(?P<range>{NUMBER}\s*[-–—]\s*[0-9]+(?:[.,][0-9]+|[ \u00a0\u202f][0-9]{{3}})*(?:\s*(?:{unit}))?)",
        rf"(?P<percent>{NUMBER}\s*%)",
        rf"(?P<unit>{NUMBER}\s*(?:{unit}))",
        rf"(?P<abbr>{alternatives(ABBREVIATIONS[language])})",
        rf"(?P<roman>(?-i:[IVXLCDM]{{1,8}})(?:{suffix})?)",
        rf"(?P<identifier>(?-i:{IDENTIFIER_TOKEN}))",
        rf"(?P<number>{NUMBER})",
    ))
    if language == "fr":
        parts.insert(1 if custom else 0, r"(?P<second>seconde(?:s)?)")
    return re.compile(r"(?<![\w-])(?:" + "|".join(parts) + r")(?![\w%-])", re.IGNORECASE)


def textual_date_changes(match, spoken, language, kind):
    """Keep the explicit month as an anchor when the date retains its order.

    A day and a year may expand to several spoken words each. Keeping the two
    edits separate allows their acoustic intervals to be associated with the
    corresponding displayed numbers. Numeric dates without an explicit month
    word retain their whole-date correspondence.
    """
    source = match.group()
    offset = match.start()
    month_group = "month_first" if kind == "month_date" else "month"
    year_group = "year_first" if kind == "month_date" else "year"
    month_start, month_end = (index - offset for index in match.span(month_group))
    month = match.group(month_group)
    target_month = re.search(rf"(?<!\w){re.escape(month)}(?!\w)", spoken, re.I)
    if not target_month:
        return [(offset, match.end(), source, spoken)]

    boundaries = [(0, 0), (month_start, target_month.start()), (month_end, target_month.end())]
    if kind == "month_date" and match.group(year_group):
        expanded_year = year(int(match.group(year_group)), language)
        if not spoken.endswith(expanded_year):
            return [(offset, match.end(), source, spoken)]
        boundaries.append((match.start(year_group) - offset, len(spoken) - len(expanded_year)))
    boundaries.append((len(source), len(spoken)))

    edits = []
    for (start, target_start), (end, target_end) in zip(boundaries, boundaries[1:]):
        display, replacement = source[start:end], spoken[target_start:target_end]
        if display == replacement:
            continue
        if not display:
            return [(offset, match.end(), source, spoken)]
        # Keep equal separators outside the edit, while never cutting a word
        # just because it has common letters with the alternate pronunciation.
        while len(display) > 1 and len(replacement) > 1 and display[0] == replacement[0] and display[0] in " ,\t":
            display, replacement = display[1:], replacement[1:]
            start += 1
        while len(display) > 1 and len(replacement) > 1 and display[-1] == replacement[-1] and display[-1] in " ,\t":
            display, replacement = display[:-1], replacement[:-1]
            end -= 1
        edits.append((offset + start, offset + end, display, replacement))
    return edits


def speak_line(line, language, custom, warnings, changed):
    matcher = speech_matcher(language, custom)
    result = []
    start = 0
    for match in matcher.finditer(line):
        display = match.group()
        context = line[max(0, match.start() - 50):match.start()]
        following = line[match.end():].lstrip()
        spoken = display
        # Named children of date groups do not change the outer category name.
        kind = next(name for name in ("custom", "second", "iso_date", "numeric_date", "local_date", "month_date",
                    "time", "ordinal", "range", "percent", "unit", "roman", "number_identifier", "identifier", "abbr", "number")
                    if name in match.re.groupindex and match.group(name) is not None)
        numeric_kinds = {"number", "unit", "range", "percent", "ordinal", "time"}
        if kind in numeric_kinds and IDENTIFIER_CONTEXT.search(context) and (
                re.search(r"\b(?:station|pièce|stop|stazione|stacja|halte|parada|pieza|type|typ|tipo|mark|model|modèle|ref|référence|nr|n°|nr\.)\s+$", context, re.I)
                or re.search(r"\b[A-Z]{1,6}[ -]+$", context)):
            warnings.add("numeric-review")
        elif kind == "custom":
            spoken = custom.get(unicodedata.normalize("NFC", display).casefold(), display)
        elif kind == "second":
            # Graphemic approximation to the French hard-g pronunciation.
            # This is a reviewable correction, not a guarantee of TTS phonetics.
            spoken = "segonde" + ("s" if display.casefold().endswith("s") else "")
            if display[0].isupper():
                spoken = spoken.capitalize()
        elif kind in {"iso_date", "numeric_date"}:
            numbers = [int(value) for value in re.findall(r"[0-9]+", display)]
            number, month, day = numbers if kind == "iso_date" else (numbers[2], numbers[1], numbers[0])
            if kind == "numeric_date" and language == "en" and "/" in display and numbers[1] > 12:
                day, month = month, day
            if kind == "numeric_date" and language == "en" and "/" in display and numbers[0] <= 12 and numbers[1] <= 12 and numbers[0] != numbers[1]:
                warnings.add("numeric-review")
            elif (expanded := say_date(day, month, number, language, context)):
                spoken = expanded
            else:
                warnings.add("numeric-review")
        elif kind in {"local_date", "month_date"}:
            first = kind == "month_date"
            number = match.group("year_first" if first else "year")
            day = int(match.group("day_first" if first else "day"))
            month_name = match.group("month_first" if first else "month")
            month = next(i + 1 for i, value in enumerate(MONTHS[language]) if value.casefold() == month_name.casefold())
            if expanded := say_date(day, month, int(number) if number else None, language, context, first):
                spoken = expanded
                if language == "pl" and display.endswith("r.") and (not following or following[0].isupper() or following[0].isdigit()):
                    spoken += "."
            else:
                warnings.add("numeric-review")
        elif kind == "time":
            hour, minute = map(int, re.findall(r"[0-9]+", display))
            if expanded := say_time(hour, minute, language, context):
                spoken = expanded
            else:
                warnings.add("numeric-review")
        elif kind == "ordinal":
            # German and Polish full stops only indicate ordinals before a
            # recognizable noun. At sentence end they remain punctuation.
            if language in ORDINAL_CONTEXT and not re.match(ORDINAL_CONTEXT[language], following, re.I):
                if parts := number_parts(display[:-1], language):
                    spoken = say_number(parts, language, as_year=bool(re.fullmatch(r"[12][0-9]{3}", display[:-1]))) + "."
            else:
                number = int(re.match(r"[0-9]+", display)[0])
                if number > 0 and number <= 9999:
                    feminine = display.casefold().endswith(("re", "ère", "ª", ".ra")) or (
                        language == "pl" and re.match(r"(?:dywizj|kompani|armi|wojn)", following, re.I))
                    spoken = ordinal(number, language, feminine, "before-noun" if language == "es" and following else context.rstrip())
                else:
                    warnings.add("numeric-review")
        elif kind == "roman":
            # A bare I in English is a pronoun, not a number. Only recognize
            # a valid Roman numeral next to an explicit ordinal context.
            prefix = re.match(r"[IVXLCDM]+", display)
            value = roman_number(prefix[0]) if prefix else None
            if language == "en" and value and re.search(r"\bWorld War\s+$", context, re.I):
                spoken = cardinal(value, language)
            elif value and re.match(ROMAN_CONTEXT[language], following, re.I):
                feminine = bool(re.match(r"(?:guerra|dywizj|kompani|armi|wojn)", following, re.I))
                spoken = ordinal(value, language, feminine, context.rstrip())
            elif prefix and display != "I" and len(prefix[0]) > 1:
                warnings.add("numeric-review")
        elif kind in {"identifier", "number_identifier"}:
            warnings.add("numeric-review")
        elif kind == "abbr":
            spoken = {key.casefold(): value for key, value in ABBREVIATIONS[language].items()}.get(display.casefold(), display)
            if display.casefold() in {"etc.", "usw.", "ecc.", "itd.", "enz."} and (
                    not following or following[0].isupper() or following[0].isdigit()):
                spoken += "."
        elif kind in {"unit", "percent", "range", "number"}:
            unit_key = None
            number_text = display
            if kind == "unit" or kind == "range":
                for key in sorted(UNITS[language], key=len, reverse=True):
                    if display.casefold().endswith(key.casefold()):
                        unit_key = key
                        number_text = display[:-len(key)].rstrip()
                        break
            if kind == "percent":
                number_text = display[:-1].rstrip()
            if kind == "range":
                divider = re.search(r"[-–—]", number_text[1:] if number_text.startswith("-") else number_text)
                offset = 1 if number_text.startswith("-") else 0
                first = number_parts(number_text[:divider.start() + offset].strip(), language) if divider else None
                last = number_parts(number_text[divider.end() + offset:].strip(), language) if divider else None
                if first and last:
                    as_year = not unit_key and 1000 <= first[0] <= 2099 and 1000 <= last[0] <= 2099 and (
                        not following or following[0] in ".,;:!?…" or
                        bool(re.search(r"\b(?:en|in|im Jahr|nel|w roku|in het jaar|el año|roku|année|year)\s+$", context, re.I)))
                    spoken = f"{say_number(first, language, as_year)} {RANGE[language]} {say_number(last, language, as_year, unit_key)}"
                    if unit_key:
                        spoken += " " + unit_label(unit_key, last, language)
                else:
                    warnings.add("numeric-review")
            elif parts := number_parts(number_text, language):
                as_year = kind == "number" and 1000 <= parts[0] <= 2099 and (
                    not following or following[0] in ".,;:!?…" or
                    bool(re.search(r"\b(?:en|in|im Jahr|nel|w roku|in het jaar|el año|roku|année|year)\s+$", context, re.I)))
                spoken = say_number(parts, language, as_year=as_year, unit=unit_key)
                if kind == "percent":
                    spoken += " " + PERCENT[language]
                elif unit_key:
                    spoken += " " + unit_label(unit_key, parts, language)
            else:
                warnings.add("numeric-review")
        if spoken != display:
            if kind != "custom" and display[0].isupper():
                spoken = spoken[0].upper() + spoken[1:]
            if language in {"fr", "en"} and kind in {"local_date", "month_date"}:
                for edit in textual_date_changes(match, spoken, language, kind):
                    changed(*edit)
            else:
                changed(match.start(), match.end(), display, spoken)
        result.append(line[start:match.start()])
        result.append(spoken)
        start = match.end()
    result.append(line[start:])
    return "".join(result)


def normalize_speech(text, language, glossary=(), pronunciations=()):
    """Return exact display/spoken pairs and optional offset mapping.

    Large mappings are omitted rather than truncated, so the caller cannot
    mistake an incomplete correspondence for an exact one.
    """
    if language not in LANGUAGES:
        raise ValueError("Unsupported language")
    custom = glossary_terms(glossary, language, pronunciations)
    passages = []
    mapping = []
    warnings = set()
    offset = 0
    for line in text.split("\n"):
        def changed(start, end, display, spoken):
            if len(mapping) <= MAX_MAPPING:
                # Offsets refer to the displayed text, matching JS String.slice.
                mapping.append({"display": display, "spoken": spoken,
                                "start": offset + len(line[:start].encode("utf-16-le")) // 2,
                                "end": offset + len(line[:end].encode("utf-16-le")) // 2})
        spoken = speak_line(line, language, custom, warnings, changed)
        passages.append({"display": line, "spoken": spoken})
        offset += len(line.encode("utf-16-le")) // 2 + 1
    output = {"spokenText": "\n".join(part["spoken"] for part in passages), "spokenPassages": passages}
    if len(mapping) <= MAX_MAPPING:
        output["mapping"] = mapping
    else:
        warnings.add("mapping-limited")
    if warnings:
        output["warnings"] = sorted(warnings)
    return output
