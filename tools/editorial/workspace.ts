import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { link, lstat, mkdir, open, readFile, realpath, rename, unlink } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { MAX_DRAFT_BYTES } from './draft.mjs';
import { inspectMedia } from './media.mjs';

const sourceDirectory = fileURLToPath(new URL('../../', import.meta.url));
const revisionPattern = /^[a-f0-9]{64}$/;
const maxDraftRecordBytes = MAX_DRAFT_BYTES + 128;
const mediaFormats = new Map([
  ['image/png', { extension: 'png', limit: 10 * 1024 ** 2 }],
  ['image/jpeg', { extension: 'jpg', limit: 10 * 1024 ** 2 }],
  ['image/webp', { extension: 'webp', limit: 10 * 1024 ** 2 }],
  ['audio/mpeg', { extension: 'mp3', limit: 30 * 1024 ** 2 }],
]);

export class EditorialDraftConflict extends Error {
  constructor(public readonly currentRevision: string | null) {
    super('Le brouillon a été modifié. Conservez votre copie avant de recharger la dernière version.');
    this.name = 'EditorialDraftConflict';
  }
}

export class EditorialWorkspaceBusy extends Error {
  constructor() {
    super('Le brouillon est temporairement occupé. Votre copie n’a pas été enregistrée. Réessayez dans un instant.');
    this.name = 'EditorialWorkspaceBusy';
  }
}

type DraftSnapshot = { revision: string | null; draft: unknown | null };
type NamedMedia = Pick<File, 'name' | 'size' | 'arrayBuffer'>;
type StoredMedia = { path: string; mime: string; bytes: number; sha256: string };

function hasCode(error: unknown, expected: string) {
  return error instanceof Error && 'code' in error && error.code === expected;
}

function contains(parent: string, child: string) {
  const path = relative(parent, child);
  return path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path);
}

async function resolveDestination(path: string): Promise<string> {
  try { return await realpath(path); }
  catch (error) {
    const parent = dirname(path);
    if (!hasCode(error, 'ENOENT') || parent === path) throw error;
    return join(await resolveDestination(parent), basename(path));
  }
}

async function assertDirectory(path: string) {
  if (!(await lstat(path)).isDirectory() || relative(path, await realpath(path))) {
    throw new Error('Dossier éditorial invalide ou redirigé.');
  }
}

async function optionalFile(path: string) {
  try {
    const info = await lstat(path);
    if (!info.isFile()) throw new Error('Le stockage éditorial contient un fichier non ordinaire.');
    return info;
  } catch (error) {
    if (hasCode(error, 'ENOENT')) return null;
    throw error;
  }
}

function revisionOf(data: string | Buffer) {
  return createHash('sha256').update(data).digest('hex');
}

function validRevision(value: unknown): value is string | null {
  return value === null || (typeof value === 'string' && revisionPattern.test(value));
}

async function writeTemporary(directory: string, data: string | Buffer, install: (path: string) => Promise<void>) {
  const path = join(directory, `.pending-${randomUUID()}`);
  const handle = await open(path, 'wx', 0o600);
  try {
    try {
      await handle.writeFile(data);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await install(path);
  } finally {
    await unlink(path).catch((error) => { if (!hasCode(error, 'ENOENT')) throw error; });
  }
}

async function lockDraft(path: string) {
  const deadline = performance.now() + 2_000;
  while (true) {
    try { return await open(path, 'wx', 0o600); }
    catch (error) {
      if (!hasCode(error, 'EEXIST')) throw error;
      if (performance.now() >= deadline) throw new EditorialWorkspaceBusy();
      await delay(20);
    }
  }
}

async function replaceDraft(path: string, destination: string) {
  const deadline = performance.now() + 1_000;
  for (;;) {
    try { await rename(path, destination); return; }
    catch (error) {
      // On Windows a reader can temporarily prevent replacement of the destination.
      if (process.platform !== 'win32' || !['EPERM', 'EACCES', 'EBUSY'].some((code) => hasCode(error, code))) throw error;
      if (performance.now() >= deadline) throw new EditorialWorkspaceBusy();
      await delay(20);
    }
  }
}

async function matchesMedia(path: string, sha256: string, bytes: number) {
  if ((await optionalFile(path))?.size !== bytes) return false;
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex') === sha256;
}

export async function createEditorialWorkspace(directory: string) {
  if (typeof directory !== 'string' || !directory.trim()) throw new Error('Indiquez le dossier de travail éditorial.');
  const source = await realpath(sourceDirectory);
  const location = await resolveDestination(resolve(directory));
  if (contains(source, location) || contains(location, source)) {
    throw new Error('Choisissez un dossier de travail dédié, en dehors du dépôt.');
  }
  await mkdir(location, { recursive: true, mode: 0o700 });
  await assertDirectory(location);
  const mediaDirectory = join(location, 'media');
  await mkdir(mediaDirectory, { mode: 0o700 }).catch((error) => { if (!hasCode(error, 'EEXIST')) throw error; });
  await assertDirectory(mediaDirectory);

  const draftFile = join(location, 'draft.json');
  const lockFile = join(location, '.draft.lock');

  const readDraft = async (): Promise<DraftSnapshot> => {
    await assertDirectory(location);
    const info = await optionalFile(draftFile);
    if (!info) return { revision: null, draft: null };
    if (info.size > maxDraftRecordBytes) throw new Error('Le brouillon enregistré dépasse la taille maximale.');
    const raw = await readFile(draftFile);
    let saved;
    try { saved = JSON.parse(raw.toString('utf8')); }
    catch { throw new Error('Le fichier de travail ne contient pas un brouillon reconnu.'); }
    if (saved?.version !== 1 || !validRevision(saved.previousRevision) ||
        !saved.draft || typeof saved.draft !== 'object' || Array.isArray(saved.draft)) {
      throw new Error('Le fichier de travail ne contient pas un brouillon reconnu.');
    }
    return { revision: revisionOf(raw), draft: saved.draft };
  };

  return {
    readDraft,
    async saveDraft(draft: unknown, expectedRevision: string | null) {
      if (!validRevision(expectedRevision)) throw new Error('Révision du brouillon invalide.');
      if (!draft || typeof draft !== 'object' || Array.isArray(draft)) throw new Error('Format de brouillon invalide.');
      const body = JSON.stringify(draft);
      if (!body?.startsWith('{') || Buffer.byteLength(body) > MAX_DRAFT_BYTES) {
        throw new Error('Le brouillon n’est pas un objet JSON de 1 Mio maximum.');
      }
      await assertDirectory(location);
      const lock = await lockDraft(lockFile);
      try {
        const current = await readDraft();
        if (current.revision !== expectedRevision) throw new EditorialDraftConflict(current.revision);
        // Include the previous revision so a return to older content still has a new revision.
        const raw = `{"version":1,"previousRevision":${JSON.stringify(expectedRevision)},"draft":${body}}`;
        await writeTemporary(location, raw, (path) => replaceDraft(path, draftFile));
        return { revision: revisionOf(raw) };
      } finally {
        try { await lock.close(); }
        finally { await unlink(lockFile); }
      }
    },

    async saveMedia(file: NamedMedia, kind: 'image' | 'audio') {
      if (typeof file?.name === 'string' && file.name.length > 255) throw new Error('Le nom du fichier dépasse 255 caractères.');
      let payload: ArrayBuffer | undefined;
      const metadata = await inspectMedia({ name: file?.name, size: file?.size, async arrayBuffer() {
        payload = await file.arrayBuffer();
        return payload;
      } }, kind);
      const format = mediaFormats.get(metadata.mime);
      if (!format || !payload) throw new Error('Impossible d’enregistrer ce média.');
      await assertDirectory(mediaDirectory);
      const destination = join(mediaDirectory, `${metadata.sha256}.${format.extension}`);
      await writeTemporary(mediaDirectory, Buffer.from(payload), async (temporary) => {
        try { await link(temporary, destination); }
        catch (error) {
          if (!hasCode(error, 'EEXIST')) throw error;
          if (!(await matchesMedia(destination, metadata.sha256, metadata.bytes))) {
            throw new Error('Le média enregistré ne correspond pas à son identité.');
          }
        }
      });
      return metadata;
    },

    async getMediaPath(sha256: string): Promise<StoredMedia | null> {
      if (typeof sha256 !== 'string' || !revisionPattern.test(sha256)) return null;
      await assertDirectory(mediaDirectory);
      for (const [mime, { extension, limit }] of mediaFormats) {
        const path = join(mediaDirectory, `${sha256}.${extension}`);
        const info = await optionalFile(path);
        if (!info) continue;
        if (info.size <= 0 || info.size > limit) throw new Error('Taille du média enregistré invalide.');
        return { path, mime, bytes: info.size, sha256 };
      }
      return null;
    },
  };
}
