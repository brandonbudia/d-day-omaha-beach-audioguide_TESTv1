export const LANGUAGES = ['fr', 'en', 'de', 'it', 'pl', 'nl', 'es'];
export const MAX_DRAFT_BYTES = 1024 * 1024;
export const STATION_FIELDS = { title: 180, subtitle: 400, description: 4000, sector: 140 };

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
    return { id: station.id, ...fields, archived: station.archived, media: validateMediaList(station.media) };
  });
  if (catalog.stations.some(({ id }) => !ids.has(id))) {
    throw new Error('Une station d’origine manque. Utilisez l’archivage pour conserver son identifiant.');
  }
  return { version: 1, base: input.base, stations };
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
      Object.keys(STATION_FIELDS).some((key) => station[key] !== original.get(id)[key])).map(({ id }) => id),
    archived: draft.stations.filter((station) => station.archived).map(({ id }) => id),
    reordered: retainedOrder.some((id, index) => id !== originalOrder[index]),
    mediaCount: draft.stations.reduce((count, station) => count + station.media.length, 0),
  };
}
