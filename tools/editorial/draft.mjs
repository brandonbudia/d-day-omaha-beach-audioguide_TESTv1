export const LANGUAGES = ['fr', 'en', 'de', 'it', 'pl', 'nl', 'es'];
export const MAX_DRAFT_BYTES = 1024 * 1024;
export const STATION_FIELDS = { title: 180, subtitle: 400, description: 4000, sector: 140 };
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

export function draftMedia(draft) {
  return [...draft.stations.flatMap((station) => station.media), ...Object.values(draft.museum?.media ?? {})];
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
    return { id: station.id, ...fields, archived: station.archived, media: validateMediaList(station.media),
      ...(translations ? { translations } : {}), ...(transcripts ? { transcripts } : {}),
      ...(approvedTranscripts ? { approvedTranscripts } : {}) };
  });
  if (catalog.stations.some(({ id }) => !ids.has(id))) {
    throw new Error('Une station d’origine manque. Utilisez l’archivage pour conserver son identifiant.');
  }
  const museum = validateMuseum(input.museum);
  return { version: 1, base: input.base, stations, ...(museum ? { museum } : {}) };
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
  if (copyMedia) {
    copy.media = structuredClone(source.media);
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
      (station.media.length || station.translations || station.transcripts || station.approvedTranscripts ||
        Object.keys(STATION_FIELDS).some((key) => station[key] !== original.get(id)[key]))).map(({ id }) => id),
    archived: draft.stations.filter((station) => station.archived).map(({ id }) => id),
    reordered: retainedOrder.some((id, index) => id !== originalOrder[index]),
    mediaCount: draftMedia(draft).length,
  };
}
