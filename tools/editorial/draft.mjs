export const LANGUAGES = ['fr', 'en', 'de', 'it', 'pl', 'nl', 'es'];
export const MAX_DRAFT_BYTES = 1024 * 1024;
export const STATION_FIELDS = { title: 180, subtitle: 400, description: 4000, sector: 140 };
export const STUDIO_NARRATION_LIMIT = 12_000;
export const STUDIO_GLOSSARY_LIMIT = 60;
export const STUDIO_AUDIO_HISTORY_LIMIT = 3;
export const STUDIO_SPOKEN_LIMIT = 24_000;
export const STUDIO_TRANSLATION_FIELDS = [...Object.keys(STATION_FIELDS), 'narration'];
export const MUSEUM_IMAGE_LIMIT = 5 * 1024 ** 2;
export const MUSEUM_FIELDS = {
  name: 140, welcomeTitle: 180, welcomeText: 1200, startLabel: 48, resumeLabel: 48, heroAlt: 180, presentationAlt: 180, footerAlt: 180,
  hours: 1200, address: 500, contact: 500, practical: 2500, instructions: 2500,
  announcement: 1200, closure: 1200, legal: 4000, privacy: 4000, footer: 800,
};
export const MUSEUM_TONES = ['primary', 'secondary'];
export const MUSEUM_LINKS = ['website', 'facebook', 'instagram', 'other'];
export const MUSEUM_IMAGES = ['logo', 'hero', 'presentation', 'footer'];
const reviewStates = ['draft', 'review', 'validated'];
const isRecord = (value) => value && typeof value === 'object' && !Array.isArray(value);

function text(value, limit, label, required = false) {
  if (typeof value !== 'string' || value.length > limit || (required && !value.trim())) {
    throw new Error(`${label} invalide ou trop long (${limit} caractères maximum).`);
  }
  return value;
}

function validateMediaList(proposals) {
  if (!Array.isArray(proposals) || proposals.length > LANGUAGES.length + 1) throw new Error('La liste des médias proposés est invalide.');
  const slots = new Set();
  return proposals.map((proposal) => {
    if (!proposal || typeof proposal !== 'object') throw new Error('Les métadonnées d’un média proposé sont invalides.');
    const { kind, language, name, mime, bytes, sha256, credit } = proposal;
    const image = kind === 'image' && language === null && ['image/jpeg', 'image/png', 'image/webp'].includes(mime);
    const audio = kind === 'audio' && LANGUAGES.includes(language) && mime === 'audio/mpeg';
    const slot = `${kind}:${language}`;
    if (!(image || audio) || slots.has(slot) || !Number.isSafeInteger(bytes) || bytes <= 0 ||
        bytes > (image ? 10 : 30) * 1024 * 1024 || typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(sha256)) {
      throw new Error('Les métadonnées d’un média proposé sont invalides.');
    }
    slots.add(slot);
    return { kind, language, name: text(name, 255, 'Nom de fichier', true), mime, bytes, sha256, credit: text(credit, 400, 'Crédit', image) };
  });
}

function optionalFields(input, keys, validate) {
  if (input === undefined) return undefined;
  if (!isRecord(input)) throw new Error('Les paramètres du musée sont invalides.');
  const checked = Object.fromEntries(Object.entries(input).flatMap(([key, value]) => {
    if (!keys.includes(key)) throw new Error(`Champ de personnalisation inconnu : ${key}.`);
    const result = validate(value, key);
    return result ? [[key, result]] : [];
  }));
  return Object.keys(checked).length ? checked : undefined;
}

export function validateMuseum(input) {
  return optionalFields(input, ['locales', 'colors', 'links', 'media'], (value, group) => {
    switch (group) {
      case 'locales':
        return optionalFields(value, LANGUAGES, (locale) =>
          optionalFields(locale, Object.keys(MUSEUM_FIELDS), (entry, field) => text(entry, MUSEUM_FIELDS[field], field).trim()));
      case 'colors':
        return optionalFields(value, MUSEUM_TONES, (entry) => {
          if (typeof entry !== 'string' || (entry !== '' && !/^#[a-f0-9]{6}$/i.test(entry))) {
            throw new Error('Saisissez une couleur au format #RRGGBB ou laissez le champ vide.');
          }
          return entry.toUpperCase();
        });
      case 'links':
        return optionalFields(value, MUSEUM_LINKS, (entry) => {
          const href = text(entry, 500, 'Adresse du lien').trim();
          if (!href) return '';
          const url = URL.canParse(href) ? new URL(href) : null;
          if (url?.protocol !== 'https:' || url.username || url.password) throw new Error('Utilisez une adresse https:// sans identifiants.');
          return url.href;
        });
      case 'media':
        return optionalFields(value, MUSEUM_IMAGES, (entry) => {
          const [image] = validateMediaList([entry]);
          if (image.kind !== 'image' || image.bytes > MUSEUM_IMAGE_LIMIT) {
            throw new Error('Une image du musée doit peser au plus 5 Mio pour rester disponible hors connexion.');
          }
          return image;
        });
    }
  });
}

export function draftMedia(draft, { includeHistory = false } = {}) {
  const active = [...draft.stations.flatMap((station) => station.media), ...Object.values(draft.museum?.media ?? {})];
  if (!includeHistory) return active;
  return [...active, ...draft.stations.flatMap((station) =>
    Object.values(station.studio?.audioHistory ?? {}).flatMap((history) => history.map(({ media }) => media)))];
}

const studioOrigins = ['manual', 'generated', 'edited'];
const sha256Pattern = /^[a-f0-9]{64}$/;

function studioError(field) {
  throw new Error(`Champ du studio invalide · ${field}.`);
}

function studioRecord(value, allowed, parse) {
  if (value === undefined) return undefined;
  if (!isRecord(value)) studioError('format');
  const result = {};
  for (const [key, entry] of Object.entries(value)) {
    if (!allowed.includes(key)) studioError(key);
    const checked = parse(entry, key);
    if (checked !== undefined) result[key] = checked;
  }
  return Object.keys(result).length ? result : undefined;
}

function studioSha256(value, label) {
  if (typeof value !== 'string' || !sha256Pattern.test(value)) studioError(label);
  return value;
}

function studioNumber(value, minimum, maximum, label) {
  if (!Number.isFinite(value) || value < minimum || value > maximum) studioError(label);
  return value;
}

function studioAudioAdjustments(value) {
  return {
    ...(value.pauseMs === undefined ? {} : { pauseMs: studioNumber(value.pauseMs, 80, 600, 'pause entre passages') }),
    ...(value.gainDb === undefined ? {} : { gainDb: studioNumber(value.gainDb, -4, 4, 'niveau audio') }),
  };
}

function voiceProfile(value) {
  if (!isRecord(value)) studioError('profil vocal');
  return { id: text(value.id, 120, 'Voix', true), speed: studioNumber(value.speed, 0.5, 2, 'vitesse de narration'), ...studioAudioAdjustments(value) };
}

function validateStudioSettings(input) {
  return studioRecord(input, ['glossary', 'voices'], (value, key) => {
    if (key === 'voices') return studioRecord(value, LANGUAGES, voiceProfile);
    if (!Array.isArray(value) || value.length > STUDIO_GLOSSARY_LIMIT) studioError('glossaire');
    const terms = new Set();
    const entries = value.map((entry) => {
      if (!isRecord(entry) || typeof entry.preserve !== 'boolean') studioError('entrée du glossaire');
      const term = text(entry.term, 120, 'Terme du glossaire', true).trim().normalize('NFC');
      const name = term.toLocaleLowerCase('fr');
      if (terms.has(name)) studioError('terme du glossaire en double');
      terms.add(name);
      const languageText = (values) => studioRecord(values, LANGUAGES, (value) => text(value, 160, 'Terme ou prononciation', true).trim());
      const translations = languageText(entry.translations);
      const pronunciations = languageText(entry.pronunciations);
      const variants = studioRecord(entry.variants, LANGUAGES, (items) => {
        if (!Array.isArray(items) || items.length > 5) studioError('variantes du glossaire');
        const values = items.map(item => text(item, 100, 'Variante du glossaire', true).trim());
        if (new Set(values.map(value => value.toLocaleLowerCase('fr'))).size !== values.length) studioError('variante du glossaire en double');
        return values.length ? values : undefined;
      });
      return { term, preserve: entry.preserve,
        ...(translations ? { translations } : {}), ...(pronunciations ? { pronunciations } : {}), ...(variants ? { variants } : {}) };
    });
    return entries.length ? entries : undefined;
  });
}

function validateStudioNarration(value, language) {
  if (!isRecord(value) || !reviewStates.includes(value.status) || !studioOrigins.includes(value.origin)) studioError('narration');
  const script = text(value.text, STUDIO_NARRATION_LIMIT, 'Narration', true);
  if (language === 'fr' && (value.sourceSha256 !== undefined || value.origin === 'generated')) studioError('narration originale');
  if (value.origin === 'generated' && value.sourceSha256 === undefined) studioError('source de traduction de la narration');
  return { text: script, status: value.status, origin: value.origin,
    ...(value.sourceSha256 === undefined ? {} : { sourceSha256: studioSha256(value.sourceSha256, 'source de la narration') }),
    ...(value.glossarySha256 === undefined ? {} : { glossarySha256: studioSha256(value.glossarySha256, 'glossaire de traduction') }) };
}

function validateStudioAudio(value, expectedSha256) {
  if (!isRecord(value) || !['generated', 'edited', 'imported'].includes(value.origin) || value.sha256 !== expectedSha256) studioError('identité audio');
  const checked = { sha256: studioSha256(value.sha256, 'identité audio'), origin: value.origin, ...studioAudioAdjustments(value) };
  if (value.textSha256 !== undefined) checked.textSha256 = studioSha256(value.textSha256, 'texte audio');
  if (value.fromAudioSha256 !== undefined) checked.fromAudioSha256 = studioSha256(value.fromAudioSha256, 'audio de départ');
  if (value.engine !== undefined) checked.engine = text(value.engine, 120, 'Moteur de narration', true);
  if (value.voice !== undefined) checked.voice = text(value.voice, 120, 'Voix', true);
  if (value.speed !== undefined) checked.speed = studioNumber(value.speed, 0.5, 2, 'vitesse de narration');
  if (value.durationSeconds !== undefined) checked.durationSeconds = studioNumber(value.durationSeconds, 0.01, 3600, 'durée audio');
  if (value.preferencesSha256 !== undefined) checked.preferencesSha256 = studioSha256(value.preferencesSha256, 'réglages audio');
  if (value.speech !== undefined) {
    const speech = value.speech;
    if (!isRecord(speech) || !Array.isArray(speech.edits) || speech.edits.length > 600) studioError('texte prononcé');
    let end = 0;
    const edits = speech.edits.map(edit => {
      if (!isRecord(edit) || !Number.isSafeInteger(edit.start) || !Number.isSafeInteger(edit.end) || edit.start < end ||
        edit.end < edit.start || edit.end > STUDIO_NARRATION_LIMIT) studioError('correspondance texte prononcé');
      end = edit.end;
      return { start: edit.start, end: edit.end, spoken: text(edit.spoken, 1000, 'Mot prononcé') };
    });
    checked.speech = { spokenText: text(speech.spokenText, STUDIO_SPOKEN_LIMIT, 'Texte prononcé', true), edits };
  }
  if (value.origin === 'generated' && !(checked.textSha256 && checked.engine && checked.voice && checked.durationSeconds)) studioError('provenance de la synthèse');
  return checked;
}

function validateStationStudio(station, media) {
  const audioFor = (language) => media.find((item) => item.kind === 'audio' && item.language === language);
  return studioRecord(station.studio, ['narrations', 'translationSources', 'audio', 'audioHistory', 'pronunciations', 'voices'], (value, key) => {
    if (key === 'narrations') return studioRecord(value, LANGUAGES, validateStudioNarration);
    if (key === 'voices') return studioRecord(value, LANGUAGES, voiceProfile);
    if (key === 'pronunciations') return studioRecord(value, LANGUAGES, (items) => {
      if (!Array.isArray(items) || items.length > STUDIO_GLOSSARY_LIMIT) studioError('prononciations de la station');
      const terms = new Set();
      const entries = items.map(item => {
        if (!isRecord(item)) studioError('prononciation de la station');
        const term = text(item.term, 120, 'Terme prononcé', true).trim().normalize('NFC');
        const key = term.toLocaleLowerCase('fr');
        if (terms.has(key)) studioError('prononciation en double');
        terms.add(key);
        return { term, spoken: text(item.spoken, 160, 'Prononciation', true).trim() };
      });
      return entries.length ? entries : undefined;
    });
    if (key === 'translationSources') {
      return studioRecord(value, LANGUAGES.filter((language) => language !== 'fr'), (entry, language) =>
        studioRecord(entry, Object.keys(STATION_FIELDS), (source, field) => {
          if (!isRecord(source) || !studioOrigins.includes(source.origin) || typeof station.translations?.[language]?.fields?.[field] !== 'string') {
            studioError('source de la traduction');
          }
          return { sourceSha256: studioSha256(source.sourceSha256, 'source de la traduction'), origin: source.origin,
            ...(source.glossarySha256 === undefined ? {} : { glossarySha256: studioSha256(source.glossarySha256, 'glossaire de traduction') }) };
        }));
    }
    if (key === 'audio') return studioRecord(value, LANGUAGES, (entry, language) => validateStudioAudio(entry, audioFor(language)?.sha256));
    return studioRecord(value, LANGUAGES, (items, language) => {
      if (!Array.isArray(items) || items.length > STUDIO_AUDIO_HISTORY_LIMIT) studioError('historique audio');
      const hashes = new Set([audioFor(language)?.sha256]);
      return items.length ? items.map((item) => {
        const [media] = validateMediaList([item?.media]);
        if (media.kind !== 'audio' || media.language !== language || hashes.has(media.sha256)) studioError('version audio');
        hashes.add(media.sha256);
        const provenance = item.provenance === undefined ? undefined : validateStudioAudio(item.provenance, media.sha256);
        return { media, ...(provenance ? { provenance } : {}) };
      }) : undefined;
    });
  });
}

export async function studioTextSha256(value) {
  const data = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(data), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export function studioSourceText(station, field) {
  return field === 'narration' ? station.studio?.narrations?.fr?.text ?? '' : station[field] ?? '';
}

export function studioTranslationSha256(station, fields) {
  return studioTextSha256(JSON.stringify(STUDIO_TRANSLATION_FIELDS.filter((field) => fields.includes(field))
    .map((field) => [field, studioSourceText(station, field)])));
}

export function studioTargetSha256(station, language, fields) {
  return studioTextSha256(JSON.stringify(STUDIO_TRANSLATION_FIELDS.filter((field) => fields.includes(field)).map((field) =>
    [field, field === 'narration' ? station.studio?.narrations?.[language] ?? null : [
      station.translations?.[language]?.fields?.[field] ?? null, station.translations?.[language]?.status ?? null,
    ]])));
}

export function studioVoiceProfile(draft, station, language) {
  const profile = station.studio?.voices?.[language] ?? draft.studio?.voices?.[language];
  return { id: profile?.id ?? 'F1', speed: profile?.speed ?? 1, pauseMs: profile?.pauseMs ?? 180, gainDb: profile?.gainDb ?? 0 };
}

export function studioAudioPreferencesSha256(draft, station, language) {
  const dictionary = (draft.studio?.glossary ?? []).flatMap(entry => entry.pronunciations?.[language] ? [[entry.term, entry.pronunciations[language]]] : []);
  const stationRules = (station.studio?.pronunciations?.[language] ?? []).map(({ term, spoken }) => [term, spoken]);
  return studioTextSha256(JSON.stringify([studioVoiceProfile(draft, station, language), dictionary, stationRules]));
}

export function studioGlossarySha256(draft, language) {
  return studioTextSha256(JSON.stringify((draft.studio?.glossary ?? []).map(entry =>
    [entry.term, entry.preserve, entry.translations?.[language] ?? null, entry.variants?.[language] ?? []])));
}

export function replaceStudioAudio(station, language, proposal, provenance) {
  const previous = station.media.find((item) => item.kind === 'audio' && item.language === language);
  if (!previous && !proposal) return;
  if (proposal && (proposal.kind !== 'audio' || proposal.language !== language)) studioError('langue de la piste');
  const studio = station.studio ??= {};
  const history = (studio.audioHistory?.[language] ?? []).filter(({ media }) => media.sha256 !== proposal?.sha256);
  if (previous && previous.sha256 !== proposal?.sha256) {
    history.unshift({ media: previous, ...(studio.audio?.[language] ? { provenance: studio.audio[language] } : {}) });
  }
  (studio.audioHistory ??= {})[language] = history.slice(0, STUDIO_AUDIO_HISTORY_LIMIT);
  const current = studio.audio ??= {};
  if (provenance) current[language] = provenance;
  else if (previous?.sha256 !== proposal?.sha256) delete current[language];
  station.media = station.media.filter((item) => item !== previous);
  if (proposal) station.media.push(proposal);
}

export function restoreStudioAudio(station, language, sha256) {
  if (!sha256) {
    replaceStudioAudio(station, language, undefined, undefined);
    return;
  }
  const previous = station.studio?.audioHistory?.[language]?.find(({ media }) => media.sha256 === sha256);
  if (!previous) studioError('version audio introuvable');
  replaceStudioAudio(station, language, previous.media, previous.provenance);
}

function languageEntries(proposals, parse) {
  if (proposals === undefined) return undefined;
  if (!isRecord(proposals)) throw new Error('Les contenus par langue sont invalides.');
  const entries = Object.entries(proposals).map(([language, value]) => {
    if (!LANGUAGES.includes(language) || !isRecord(value) || value.language !== language) throw new Error('Langue éditoriale invalide.');
    return [language, parse(value, language)];
  });
  return entries.length ? Object.fromEntries(entries) : undefined;
}

function validateTranslation(value, language, id) {
  if (language === 'fr' || value.id !== id || !reviewStates.includes(value.status) || !isRecord(value.fields)) {
    throw new Error('La traduction ne correspond pas à la station ou à sa langue.');
  }
  const fields = Object.fromEntries(Object.entries(STATION_FIELDS).filter(([key]) => key in value.fields).map(([key, limit]) =>
    [key, text(value.fields[key], limit, `Traduction ${id} · ${key}`)]));
  return { id, language, status: value.status, fields };
}

const timing = (value) => {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) throw new Error('Position de transcription invalide.');
  return value;
};

function entries(value, maximum, parse) {
  if (!Array.isArray(value) || value.length > maximum) throw new Error('Liste de transcription invalide.');
  return value.map((item) => parse(item));
}

function validateTranscript(value, language, id) {
  if (value.id !== id || typeof value.audioSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(value.audioSha256) || !reviewStates.includes(value.review)) {
    throw new Error('La transcription doit identifier la station, la langue et les octets audio.');
  }
  const segments = entries(value.segments, 2000, (segment) => {
    const { startSeconds, endSeconds, wordTimings } = segment ?? {};
    return {
      text: text(segment?.text, 4000, 'Segment', true), startSeconds: timing(startSeconds),
      ...(endSeconds === undefined ? {} : { endSeconds: timing(endSeconds) }),
      ...(wordTimings === undefined ? {} : { wordTimings: entries(wordTimings, 1000, (word) => {
        const tokenIndex = word?.tokenIndex;
        if (tokenIndex !== undefined && (!Number.isSafeInteger(tokenIndex) || tokenIndex < 0)) throw new Error('Indice de mot invalide.');
        return { text: text(word?.text, 200, 'Mot', true), startSeconds: timing(word?.startSeconds), endSeconds: timing(word?.endSeconds),
          ...(tokenIndex === undefined ? {} : { tokenIndex }) };
      }) }),
    };
  });
  const untimedPhrases = value.untimedPhrases === undefined ? undefined : entries(value.untimedPhrases, 500, (phrase) => {
    if (!Number.isSafeInteger(phrase?.beforeSegment) || phrase.beforeSegment < 0 || phrase.beforeSegment > segments.length) {
      throw new Error('Position de paragraphe sans minutage invalide.');
    }
    return { beforeSegment: phrase.beforeSegment, text: text(phrase.text, 4000, 'Paragraphe sans minutage', true) };
  });
  const referenceOnlyParagraphs = entries(value.referenceOnlyParagraphs, 500, (item) => text(item, 4000, 'Paragraphe de référence', true));
  if (!segments.length && !untimedPhrases?.length && !referenceOnlyParagraphs.length) throw new Error('La transcription est vide.');
  return { id, language, review: value.review, audioSha256: value.audioSha256,
    corpusRevision: text(value.corpusRevision, 128, 'Révision du corpus', true), segments,
    ...(untimedPhrases === undefined ? {} : { untimedPhrases }), referenceOnlyParagraphs };
}

export function createDraft(catalog) {
  return {
    version: 1,
    base: catalog.revision,
    stations: catalog.stations.map(({ id, title, subtitle, description, sector }) => ({
      id, title, subtitle, description, sector, archived: false, media: [],
    })),
  };
}

export function validateDraft(input, catalog) {
  if (input?.version !== 1 || !Array.isArray(input.stations) || input.stations.length > 99) {
    throw new Error('Format de brouillon non reconnu.');
  }
  if (input.base !== catalog.revision) {
    throw new Error('Ce brouillon part d’une autre version du catalogue. Conservez son fichier pour une reprise manuelle.');
  }
  const ids = new Set();
  const stations = input.stations.map((station) => {
    if (typeof station?.id !== 'string' || !/^(0[1-9]|[1-9][0-9])$/.test(station.id) ||
        ids.has(station.id) || typeof station.archived !== 'boolean') {
      throw new Error('Les identifiants des stations doivent être uniques et compris entre 01 et 99.');
    }
    ids.add(station.id);
    const fields = Object.fromEntries(Object.entries(STATION_FIELDS).map(([key, limit]) =>
      [key, text(station[key], limit, `Station ${station.id} — ${key}`, key === 'title')]));
    const translations = languageEntries(station.translations, (value, language) => validateTranslation(value, language, station.id));
    const transcripts = languageEntries(station.transcripts, (value, language) => validateTranscript(value, language, station.id));
    const approvedTranscripts = languageEntries(station.approvedTranscripts, (value, language) => {
      if (value.review !== 'validated') throw new Error('La transcription conservée doit avoir été validée.');
      return validateTranscript(value, language, station.id);
    });
    const media = validateMediaList(station.media);
    const studio = validateStationStudio(station, media);
    return { id: station.id, ...fields, archived: station.archived, media,
      ...(translations ? { translations } : {}), ...(transcripts ? { transcripts } : {}),
      ...(approvedTranscripts ? { approvedTranscripts } : {}), ...(studio ? { studio } : {}) };
  });
  if (catalog.stations.some(({ id }) => !ids.has(id))) {
    throw new Error('Une station d’origine manque. Utilisez l’archivage pour conserver son identifiant.');
  }
  const museum = validateMuseum(input.museum);
  const studio = validateStudioSettings(input.studio);
  return { version: 1, base: input.base, stations, ...(museum ? { museum } : {}), ...(studio ? { studio } : {}) };
}

export function addStation(draft) {
  const ids = new Set(draft.stations.map(({ id }) => id));
  for (let number = 1; number <= 99; number++) {
    const id = String(number).padStart(2, '0');
    if (ids.has(id)) continue;
    draft.stations.push({ id, title: 'Nouvelle station', subtitle: '', description: '', sector: '', archived: false, media: [] });
    return id;
  }
  throw new Error('Tous les identifiants de 01 à 99 sont utilisés.');
}

export function duplicateStation(draft, sourceId, { copyMedia = true } = {}) {
  const source = draft.stations.find(({ id, archived }) => id === sourceId && !archived);
  if (!source) throw new Error('Choisissez une station active à dupliquer.');
  const id = addStation(draft);
  const copy = draft.stations.at(-1);
  for (const field of Object.keys(STATION_FIELDS)) copy[field] = source[field];
  const suffix = ' (copie)';
  copy.title = source.title.slice(0, STATION_FIELDS.title - suffix.length) + suffix;
  if (source.translations) copy.translations = Object.fromEntries(Object.entries(source.translations).map(([lang, entry]) =>
    [lang, { ...structuredClone(entry), id, status: 'draft' }]));
  if (source.studio?.narrations) (copy.studio ??= {}).narrations = Object.fromEntries(
    Object.entries(source.studio.narrations).map(([language, narration]) => [language, { ...narration, status: 'draft' }]));
  if (source.studio?.translationSources) (copy.studio ??= {}).translationSources = structuredClone(source.studio.translationSources);
  if (source.studio?.voices) (copy.studio ??= {}).voices = structuredClone(source.studio.voices);
  if (source.studio?.pronunciations) (copy.studio ??= {}).pronunciations = structuredClone(source.studio.pronunciations);
  if (copyMedia) {
    copy.media = structuredClone(source.media);
    if (source.studio?.audio) (copy.studio ??= {}).audio = structuredClone(source.studio.audio);
    const scripts = Object.entries(source.transcripts ?? {}).filter(([language, entry]) =>
      copy.media.some((item) => item.kind === 'audio' && item.language === language && item.sha256 === entry.audioSha256));
    if (scripts.length) copy.transcripts = Object.fromEntries(scripts.map(([language, entry]) => [language, { ...structuredClone(entry), id, review: 'review' }]));
  }
  return id;
}

export function moveStation(draft, id, offset) {
  const position = draft.stations.findIndex((station) => station.id === id && !station.archived);
  if (position === -1 || ![-1, 1].includes(offset)) return false;
  let next = position + offset;
  while (draft.stations[next]?.archived) next += offset;
  if (!draft.stations[next]) return false;
  [draft.stations[position], draft.stations[next]] = [draft.stations[next], draft.stations[position]];
  return true;
}

export function summarizeDraft(draft, catalog) {
  const original = new Map(catalog.stations.map((station) => [station.id, station]));
  const originalOrder = catalog.stations.map(({ id }) => id);
  const retainedOrder = draft.stations.filter(({ id }) => original.has(id)).map(({ id }) => id);
  return {
    created: draft.stations.filter(({ id }) => !original.has(id)).map(({ id }) => id),
    edited: draft.stations.filter(({ id, ...station }) => original.has(id) &&
      (station.media.length || station.translations || station.transcripts || station.approvedTranscripts || station.studio ||
        Object.keys(STATION_FIELDS).some((key) => station[key] !== original.get(id)[key]))).map(({ id }) => id),
    archived: draft.stations.filter((station) => station.archived).map(({ id }) => id),
    reordered: retainedOrder.some((id, index) => id !== originalOrder[index]),
    mediaCount: draftMedia(draft).length,
  };
}
