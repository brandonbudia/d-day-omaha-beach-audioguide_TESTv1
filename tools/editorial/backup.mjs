import { MAX_DRAFT_BYTES, validateDraft } from './draft.mjs';

const format = 'dday-editorial-backup';
const version = 1;
const partLimit = 32 * 1024 ** 2;
const manifestLimit = MAX_DRAFT_BYTES + 1024;
const revisionPattern = /^[a-f0-9]{64}$/;
const encoder = new TextEncoder();

export async function checksum(bytes) {
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)),
    (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function manifestName(key) { return `${key}.dday.json`; }
function partName(key, index) { return `${key}-${index + 1}.dday-media`; }

function mediaParts(draft) {
  const media = new Map();
  for (const station of draft.stations) {
    for (const proposal of station.media) {
      const previous = media.get(proposal.sha256);
      if (previous && (previous.bytes !== proposal.bytes || previous.mime !== proposal.mime)) {
        throw new Error('Un même média a des métadonnées contradictoires.');
      }
      if (!previous) media.set(proposal.sha256, proposal);
    }
  }
  const parts = [];
  for (const item of media.values()) {
    if (!parts.length || parts.at(-1).bytes + item.bytes > partLimit) parts.push({ bytes: 0, items: [] });
    const part = parts.at(-1);
    part.items.push(item);
    part.bytes += item.bytes;
  }
  return parts;
}

function describe(payload) {
  const key = `d-day-${payload.createdAt.replace(/[:.]/g, '-')}-${payload.id.slice(0, 8)}`;
  return {
    ...payload, manifestName: manifestName(key),
    parts: mediaParts(payload.draft).map((part, index) => ({ ...part, name: partName(key, index) })),
  };
}

export async function createBackup(draft, catalog, revision, createdAt = new Date()) {
  if (!revisionPattern.test(revision)) throw new Error('Enregistrez le brouillon avant de le sauvegarder.');
  const payload = { format, version, id: crypto.randomUUID(), createdAt: createdAt.toISOString(), revision,
    draft: validateDraft(draft, catalog) };
  const bytes = encoder.encode(JSON.stringify(payload));
  if (bytes.length > manifestLimit - 100) throw new Error('Le brouillon est trop volumineux pour la sauvegarde.');
  const manifest = JSON.stringify({ payload, sha256: await checksum(bytes) });
  return { ...describe(payload), manifest };
}

export async function assertMedia(blob, item) {
  if (blob.size !== item.bytes || await checksum(await blob.arrayBuffer()) !== item.sha256) {
    throw new Error(`Le fichier « ${item.name} » est incomplet ou altéré.`);
  }
}

export async function openBackup(files, catalog) {
  const selected = new Map();
  for (const file of files) {
    if (selected.has(file.name)) throw new Error('Un fichier a été sélectionné deux fois.');
    selected.set(file.name, file);
  }
  const manifests = [...selected.values()].filter((file) => file.name.endsWith('.dday.json'));
  if (manifests.length !== 1 || manifests[0].size > manifestLimit) {
    throw new Error('Sélectionnez le manifeste et tous les fichiers médias du même lot.');
  }
  const { payload, sha256 } = JSON.parse(await manifests[0].text());
  if (payload?.format !== format || payload.version !== version || !revisionPattern.test(payload.revision) ||
      typeof payload.id !== 'string' || !/^[a-f0-9-]{36}$/.test(payload.id) ||
      typeof payload.createdAt !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(payload.createdAt) ||
      !Number.isFinite(Date.parse(payload.createdAt))) throw new Error('Format de sauvegarde incompatible.');
  if (await checksum(encoder.encode(JSON.stringify(payload))) !== sha256) throw new Error('Le manifeste de sauvegarde est altéré.');
  const backup = describe({ ...payload, draft: validateDraft(payload.draft, catalog) });
  if (manifests[0].name !== backup.manifestName || selected.size !== backup.parts.length + 1) {
    throw new Error('Le jeu de fichiers est incomplet ou ne correspond pas au manifeste.');
  }
  const media = [];
  for (const part of backup.parts) {
    const file = selected.get(part.name);
    if (!file || file.size !== part.bytes) throw new Error(`Le lot « ${part.name} » est manquant ou incomplet.`);
    let offset = 0;
    for (const item of part.items) {
      const blob = file.slice(offset, offset + item.bytes, item.mime);
      await assertMedia(blob, item);
      media.push({ item, blob });
      offset += item.bytes;
    }
  }
  return { ...backup, media };
}
