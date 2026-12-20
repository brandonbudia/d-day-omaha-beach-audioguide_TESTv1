import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, rmdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import type { SupportedLanguage } from '../../src/i18n/translations';
import { getMediaResource } from '../../src/data/mediaCatalog';
import type { MuseumImageSlot, PublishedMuseumSettings } from '../../src/data/museumContent';
import { inspectEditorialMp3 } from './audio-duration';
import { reviewCandidateLanguages, type EditorialLanguageDraft } from './candidate-language-plugin';
type ByLanguage<T> = Partial<Record<SupportedLanguage, T>>;
type StudioOrigin = 'manual' | 'generated' | 'edited';
export type EditorialMedia = {
  kind: 'image' | 'audio';
  language: string | null;
  name: string;
  mime: string;
  bytes: number;
  sha256: string;
  credit: string;
};
export type StudioVoice = { id: string; speed: number; pauseMs?: number; gainDb?: number };
export type StudioPronunciation = { term: string; spoken: string };
export type StudioSpeech = { spokenText: string; edits: { start: number; end: number; spoken: string }[] };
export type StudioAudio = {
  sha256: string;
  origin: 'generated' | 'edited' | 'imported';
  textSha256?: string;
  fromAudioSha256?: string;
  engine?: string;
  voice?: string;
  speed?: number;
  pauseMs?: number;
  gainDb?: number;
  durationSeconds?: number;
  preferencesSha256?: string;
  speech?: StudioSpeech;
};
export type StudioGlossary = {
  term: string;
  preserve: boolean;
  translations?: ByLanguage<string>;
  pronunciations?: ByLanguage<string>;
  variants?: ByLanguage<string[]>;
};
type StudioNarration = { text: string; status: 'draft' | 'review' | 'validated'; origin: StudioOrigin; sourceSha256?: string; glossarySha256?: string };
type StudioStation = {
  narrations?: ByLanguage<StudioNarration>;
  translationSources?: ByLanguage<Partial<Record<'title' | 'subtitle' | 'description' | 'sector', { sourceSha256: string; origin: StudioOrigin; glossarySha256?: string }>>>;
  audio?: ByLanguage<StudioAudio>;
  audioHistory?: ByLanguage<{ media: EditorialMedia; provenance?: StudioAudio }[]>;
  pronunciations?: ByLanguage<StudioPronunciation[]>;
  voices?: ByLanguage<StudioVoice>;
};
export interface EditorialDraft {
  version: number;
  base: string;
  stations: (EditorialLanguageDraft['stations'][number] & {
    id: string;
    title: string;
    subtitle: string;
    description: string;
    sector: string;
    archived: boolean;
    media: EditorialMedia[];
    studio?: StudioStation;
  })[];
  museum?: Omit<PublishedMuseumSettings, 'media'> & {
    media?: Partial<Record<MuseumImageSlot, EditorialDraft['stations'][number]['media'][number]>>;
  };
  studio?: { glossary?: StudioGlossary[]; voices?: ByLanguage<StudioVoice> };
}
export type MediaPath = (sha256: string) => Promise<string>;
export type CandidateBuilder = (input: { outputDirectory: string; draft: EditorialDraft; mediaPath: MediaPath; previousOutputDirectory?: string }) => Promise<unknown>;

interface CheckedFile {
  path: string;
  bytes: number;
  sha256: string;
}

interface Release {
  version: 1;
  id: string;
  createdAt: string;
  codeRevision: string;
  draft: EditorialDraft;
  files: CheckedFile[];
}

const sha = /^[a-f0-9]{64}$/;
const invalidSegment = /[\\:\x00-\x1f\x7f]/;
const toHash = (value: string) => createHash('sha256').update(value).digest('hex');
const errorCode = (error: unknown) => (error as NodeJS.ErrnoException | undefined)?.code;

export class ReleaseConflict extends Error {}
export class ReleaseInvalid extends Error {}

async function hashFile(path: string) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

async function scanFiles(directory: string, prefix = ''): Promise<CheckedFile[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  const files: CheckedFile[] = [];
  for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name, 'en'))) {
    const path = `${prefix}${entry.name}`;
    if (invalidSegment.test(entry.name) || entry.name === '.' || entry.name === '..') {
      throw new ReleaseInvalid('Un fichier généré porte un nom inattendu.');
    }
    const fullPath = join(directory, entry.name);
    if (entry.isDirectory()) files.push(...await scanFiles(fullPath, path + '/'));
    else if (entry.isFile()) files.push({ path, bytes: (await lstat(fullPath)).size, sha256: await hashFile(fullPath) });
    else throw new ReleaseInvalid('Un fichier généré n’est pas une ressource ordinaire.');
  }
  return files;
}

export async function createEditorialReleases(directory: string, {
  build, lookupMedia, getCodeRevision, exclusiveHostedWorkspace = false,
}: {
  build: CandidateBuilder;
  lookupMedia: (sha256: string) => Promise<{ path: string; mime: string; bytes: number } | null>;
  getCodeRevision: () => Promise<string>;
  exclusiveHostedWorkspace?: boolean;
}) {
  const parent = await realpath(directory);
  const root = resolve(parent, 'versions');
  await mkdir(root, { recursive: true });
  if (await realpath(root) !== root) throw new Error('Le dossier des versions doit rester dans l’espace de travail.');
  const pointer = join(root, 'active.json');
  const lock = join(root, '.operation');
  let busy = false;

  async function readActive(): Promise<string | null> {
    try {
      const id: unknown = JSON.parse(await readFile(pointer, 'utf8'));
      if (typeof id !== 'string' || !sha.test(id)) throw new ReleaseInvalid('La référence de la version active est invalide.');
      return id;
    } catch (error) {
      if (errorCode(error) === 'ENOENT') return null;
      throw error;
    }
  }

  async function readRelease(id: string): Promise<Release> {
    if (typeof id !== 'string' || !sha.test(id)) throw new ReleaseInvalid('Version inconnue.');
    const directory = join(root, id);
    let release: Release;
    try {
      if (await realpath(directory) !== directory) throw new ReleaseInvalid('Chemin de version invalide.');
      release = JSON.parse(await readFile(join(directory, 'release.json'), 'utf8'));
    } catch (error) {
      if (errorCode(error) === 'ENOENT') throw new ReleaseInvalid('Version inconnue.');
      throw error;
    }
    if (release.version !== 1 || release.id !== id || !Array.isArray(release.files)) throw new ReleaseInvalid('Métadonnées de version invalides.');
    return release;
  }

  async function verifyRelease(id: string) {
    const release = await readRelease(id);
    const outputDirectory = join(root, id, 'site');
    if (await realpath(outputDirectory) !== outputDirectory) throw new ReleaseInvalid('Chemin du site généré invalide.');
    const actual = await scanFiles(outputDirectory);
    if (JSON.stringify(actual) !== JSON.stringify(release.files)) {
      throw new ReleaseInvalid('Des fichiers de la version sont manquants ou différents. La version active est conservée.');
    }
    return { release, outputDirectory };
  }

  async function exclusive<T>(work: () => Promise<T>): Promise<T> {
    if (exclusiveHostedWorkspace) {
      // The hosted entrypoint holds an OS lock for the entire workspace lifetime.
      if (busy) throw new ReleaseConflict('Une opération est déjà en cours pour les versions.');
      busy = true;
      try { return await work(); }
      finally { busy = false; }
    }
    try { await mkdir(lock); }
    catch (error) {
      if (errorCode(error) === 'EEXIST') throw new ReleaseConflict('Une opération est déjà en cours pour les versions.');
      throw error;
    }
    try { return await work(); }
    finally { await rmdir(lock); }
  }

  async function validate(draft: EditorialDraft) {
    const errors: string[] = [];
    const warnings: string[] = [];
    const audio = new Map<string, ReturnType<typeof getMediaResource>>();
    if (!draft.stations.some((station) => !station.archived)) errors.push('Le parcours doit garder au moins une station active.');
    for (const station of draft.stations) {
      for (const proposal of station.media) {
        if (proposal.kind === 'image' && proposal.bytes > 5 * 1024 * 1024) {
          errors.push(`Station ${station.id} · la couverture dépasse la limite de 5 Mio du précache public.`);
        }
        try {
          const stored = await lookupMedia(proposal.sha256);
          if (!stored || stored.mime !== proposal.mime || stored.bytes !== proposal.bytes ||
              await hashFile(stored.path) !== proposal.sha256) throw new Error();
          if (proposal.kind === 'audio') {
            const language = proposal.language as SupportedLanguage;
            try {
              const inspected = await inspectEditorialMp3(await readFile(stored.path));
              if (inspected.sha256 !== proposal.sha256 || inspected.bytes !== proposal.bytes) throw new Error();
              const previous = getMediaResource(station.id, language);
              audio.set(`${station.id}:${language}`, { ...previous, ...inspected, status: 'ready' });
              if (previous.sha256 && previous.sha256 !== inspected.sha256) warnings.push(`Station ${station.id} · ${language.toUpperCase()} : remplace les octets audio. L’ancien minutage ne sera plus utilisé.`);
            } catch { errors.push(`Station ${station.id} · ${language.toUpperCase()} : le décodage indépendant du MP3 a échoué ou est indisponible.`); }
          }
        } catch {
          errors.push(`Station ${station.id} · joignez de nouveau le fichier « ${proposal.name} ». Ses octets vérifiés sont absents ou différents.`);
        }
      }
    }
    for (const proposal of Object.values(draft.museum?.media ?? {})) {
      try {
        const stored = await lookupMedia(proposal.sha256);
        if (!stored || stored.mime !== proposal.mime || stored.bytes !== proposal.bytes ||
            await hashFile(stored.path) !== proposal.sha256) throw new Error();
      } catch {
        errors.push(`Paramètres du musée · les octets vérifiés de « ${proposal.name} » sont absents ou différents.`);
      }
    }
    const languages = reviewCandidateLanguages(draft, (id, language) => audio.get(`${id}:${language}`) ?? getMediaResource(id, language));
    errors.push(...languages.errors);
    warnings.push(...languages.warnings);
    if (draft.stations.some((station) => station.archived)) warnings.push('Les stations archivées restent accessibles par leurs liens historiques.');
    if (draft.stations.some((station) => Number(station.id) > 22)) warnings.push('Les nouvelles stations sans narration disponible restent lisibles.');
    warnings.push('Les contrôles techniques ne valident pas le contenu historique.');
    return { errors, warnings };
  }

  return {
    validate,
    async list() {
      const active = await readActive();
      const entries = await readdir(root, { withFileTypes: true });
      const versions = [];
      const unreadable = [];
      for (const { name } of entries.filter((entry) => entry.isDirectory() && sha.test(entry.name))) {
        try {
          const { id, createdAt, codeRevision, draft, files } = await readRelease(name);
          versions.push({ id, createdAt, codeRevision, stations: draft.stations.length, files: files.length });
        } catch { unreadable.push(name); }
      }
      versions.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
      return { active, versions, unreadable };
    },
    async prepare(draft: EditorialDraft, publicPredecessor?: string | null) {
      return exclusive(async () => {
        const report = await validate(draft);
        if (report.errors.length) throw new ReleaseInvalid(report.errors.join(' '));
        const codeRevision = await getCodeRevision();
        const active = publicPredecessor === undefined ? await readActive() : publicPredecessor;
        const previousOutputDirectory = active ? (await verifyRelease(active)).outputDirectory : undefined;
        const id = toHash(JSON.stringify({ draft, codeRevision, ...(previousOutputDirectory ? { previous: active } : {}) }));
        if (await lstat(join(root, id)).catch((error) => { if (errorCode(error) !== 'ENOENT') throw error; })) {
          const existing = await verifyRelease(id);
          return existing.release.id;
        }
        const stage = await mkdtemp(join(root, '.candidate-'));
        try {
          const outputDirectory = join(stage, 'site');
          await build({ outputDirectory, draft, previousOutputDirectory, mediaPath: async (sha256) => {
            const stored = await lookupMedia(sha256);
            if (!stored) throw new ReleaseInvalid('Le fichier vérifié est manquant.');
            return stored.path;
          } });
          if (await getCodeRevision() !== codeRevision) throw new ReleaseConflict('Les sources ont changé pendant la construction.');
          const files = await scanFiles(outputDirectory);
          for (const required of ['index.html', 'manifest.json', 'sw.js']) {
            if (!files.some(({ path, bytes }) => path === required && bytes > 0)) throw new ReleaseInvalid('Le site généré est incomplet.');
          }
          const release: Release = { version: 1, id, createdAt: new Date().toISOString(), codeRevision, draft, files };
          await writeFile(join(stage, 'release.json'), JSON.stringify(release), { flag: 'wx' });
          await rename(stage, join(root, id));
          return id;
        } finally {
          const owned = await realpath(stage).catch(() => null);
          if (owned && dirname(owned) === root && owned === stage) await rm(owned, { recursive: true });
        }
      });
    },
    async activate(id: string, expected: string | null) {
      if (exclusiveHostedWorkspace) throw new ReleaseConflict('L’atelier hébergé active ses versions par le processus de publication distante.');
      return exclusive(async () => {
        const active = await readActive();
        if (active !== id && active !== expected) throw new ReleaseConflict('La version active a changé. Actualisez la liste avant de continuer.');
        await verifyRelease(id);
        if (active !== id) {
          const file = join(lock, 'next.json');
          try {
            await writeFile(file, JSON.stringify(id), { flag: 'wx', flush: true });
            await rename(file, pointer);
          } finally {
            await rm(file, { force: true });
          }
        }
        return { active: id };
      });
    },
    verifyRelease,
  };
}
