import { createHash } from 'node:crypto';
import { constants, createReadStream } from 'node:fs';
import { copyFile, cp, lstat, mkdir, readFile, readdir, realpath, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build, type Plugin } from 'vite';
import inventory from '../../src/data/media-catalog.json';
import { STOPS, type StopData } from '../../src/data/stops';
import type { MediaResource } from '../../src/data/mediaCatalog';
import type { MuseumImageSlot, PublishedMuseumSettings } from '../../src/data/museumContent';
import type { SupportedLanguage } from '../../src/i18n/translations';
import { formatTime } from '../../src/audio/formatTime';
import { editorialCatalog } from './catalogue';
import { MUSEUM_IMAGE_LIMIT, validateDraft } from './draft.mjs';
import { inspectMedia } from './media.mjs';
import { inspectEditorialMp3 } from './audio-duration';
import { candidateLanguagePlugin } from './candidate-language-plugin';
import type { EditorialDraft, EditorialMedia } from './releases';

const root = fileURLToPath(new URL('../../', import.meta.url));
const publicRoot = resolve(root, 'public');
const draftModule = 'virtual:editorial-candidate-stations';
const audioLimit = 30 * 1024 * 1024;
const coverExtensions = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' };
const languages = Object.keys(inventory.audio) as SupportedLanguage[];

type CandidateTrack = Omit<MediaResource, 'id' | 'language' | 'url'> & { editorialPath?: string; credit?: string };
type CandidateCatalogue = Omit<typeof inventory, 'audio'> & { audio: Record<SupportedLanguage, Record<string, CandidateTrack>> };

type StationProposal = EditorialDraft['stations'][number];

interface CandidateOptions {
  outputDirectory: string;
  draft: unknown;
  mediaPath: (sha256: string) => Promise<string>;
  /** The owned, previously active artifact. Only its content-addressed MP3 paths are carried forward. */
  previousOutputDirectory?: string;
  /** Tests only. Omitted audio is marked unavailable in the build. */
  fixtureAudio?: readonly string[];
}

async function candidateCover(proposal: EditorialMedia, mediaPath: CandidateOptions['mediaPath']) {
  if (proposal.bytes > MUSEUM_IMAGE_LIMIT) throw new Error('Une image destinée au mode hors connexion ne peut pas dépasser 5 Mio.');
  const file = await mediaPath(proposal.sha256);
  const size = await stat(file);
  if (!size.isFile() || size.size !== proposal.bytes) throw new Error('La couverture de la version candidate est absente ou de taille incorrecte.');
  const bytes = await readFile(file);
  const verified = await inspectMedia(new File([new Uint8Array(bytes)], proposal.name), 'image');
  if (verified.sha256 !== proposal.sha256 || verified.mime !== proposal.mime || verified.bytes !== proposal.bytes) {
    throw new Error('La couverture ne correspond pas aux métadonnées du brouillon.');
  }
  const extension = coverExtensions[verified.mime as keyof typeof coverExtensions];
  if (!extension) throw new Error('Format de couverture non pris en charge.');
  const url = `/images/editorial/${verified.sha256}.${extension}`;
  return { bytes, resource: { url, sha256: verified.sha256, bytes: verified.bytes }, credit: proposal.credit };
}

async function candidateAudio(id: string, language: SupportedLanguage, proposal: EditorialMedia, mediaPath: CandidateOptions['mediaPath'],
  old: CandidateTrack | undefined, generated: boolean) {
  if (proposal.bytes > audioLimit || proposal.mime !== 'audio/mpeg') throw new Error('Le fichier de narration doit être un MP3 de 30 Mio au maximum.');
  const source = await mediaPath(proposal.sha256);
  const file = await lstat(source);
  if (!file.isFile() || file.size !== proposal.bytes) throw new Error('Le MP3 de la version candidate est absent ou de taille incorrecte.');
  const verified = await inspectEditorialMp3(await readFile(source));
  if (verified.sha256 !== proposal.sha256 || verified.bytes !== proposal.bytes) throw new Error('Le MP3 ne correspond pas aux métadonnées du brouillon.');
  const url = `/audio/${language}/${verified.sha256}/stop-${id}.mp3`;
  const track: CandidateTrack = {
    ...verified, status: 'ready', editorialPath: url, credit: proposal.credit,
    reason: generated ? 'editorial-synthetic-narration'
      : old?.reason === 'synthetic-narration' ? old.reason : 'editorial-media-verified',
  };
  return { id, language, source, url, track, previousSha256: old?.sha256 || undefined };
}

function stationRecord(proposal: StationProposal, original: StopData | undefined, cover?: Awaited<ReturnType<typeof candidateCover>>, frenchAudio?: CandidateTrack): StopData {
  const initial: StopData = original ?? {
    id: proposal.id, number: proposal.id, title: '', shortTitle: '', playerTitle: '', subtitle: '', detailDescription: '',
    duration: '', durationSeconds: 0, status: 'upcoming', sector: '', locationName: '', coordinates: '', altitude: '', spotTag: '',
    witnessBadge: '', speakers: '', imageUrl: '/icons/audioguide.svg', photos: [], operationalContext: '', quotes: [],
    facts: { time: '', timeLabel: '', stat: '', statLabel: '' }, transcript: [],
  };
  const titleChanged = initial.title !== proposal.title;
  const photos = cover
    ? [{ url: cover.resource.url, caption: proposal.title, source: cover.credit }, ...initial.photos]
    : initial.photos;
  return {
    ...initial, title: proposal.title, subtitle: proposal.subtitle, detailDescription: proposal.description, sector: proposal.sector,
    playerTitle: titleChanged ? proposal.title : initial.playerTitle,
    shortTitle: titleChanged ? proposal.title.replace(/^\d{2}[.·]\s*/, '') : initial.shortTitle,
    ...(frenchAudio ? { duration: formatTime(frenchAudio.durationSeconds), durationSeconds: frenchAudio.durationSeconds } : {}),
    imageUrl: cover?.resource.url ?? initial.imageUrl, photos,
  };
}

function replace(source: string, needle: string, replacement: string) {
  if (!source.includes(needle)) throw new Error(`Le contrat de compilation de la version candidate a changé (${needle}).`);
  return source.replace(needle, () => replacement);
}

function candidateSourcePlugin(records: StopData[], activeIds: string[], catalogue: CandidateCatalogue, museum: PublishedMuseumSettings): Plugin {
  const allWithActive = '{ STOPS, ACTIVE_STOPS }';
  return {
    name: 'audioguide-editorial-candidate',
    enforce: 'pre',
    resolveId(id) { if (id === draftModule) return `\0${draftModule}`; },
    load(id) {
      if (id !== `\0${draftModule}`) return;
      return `export const STOPS = ${JSON.stringify(records)};\nconst activeIds = new Set(${JSON.stringify(activeIds)});\nexport const ACTIVE_STOPS = STOPS.filter(({ id }) => activeIds.has(id));`;
    },
    transform(source, id) {
      const file = relative(root, id).split(sep).join('/');
      if (file === 'src/data/stops.ts') return `export { STOPS, ACTIVE_STOPS } from '${draftModule}';`;
      if (file === 'src/data/media-catalog.json') return JSON.stringify(catalogue);
      if (file === 'src/data/museumContent.ts') {
        return replace(source, 'museumSettings: PublishedMuseumSettings = {};',
          `museumSettings: PublishedMuseumSettings = ${JSON.stringify(museum)};`);
      }
      if (file === 'src/data/mediaCatalog.ts') {
        const legacyUrl = 'url: `/audio/${language}/stop-${id}.mp3?v=${record.sha256}`';
        return replace(source, legacyUrl, legacyUrl.replace('url: ', 'url: record.editorialPath ?? '));
      }

      // Keep the full identity index for deep links, saved listening and favorites.
      // Only the itinerary, its counters and sequential navigation use active stops.
      if (file === 'src/pages/ParcoursPage.tsx') {
        let result = replace(source, '{ STOPS, type StopData }', '{ STOPS, ACTIVE_STOPS, type StopData }');
        result = replace(result, 'const total = STOPS.length;', 'const total = ACTIVE_STOPS.length;');
        result = replace(result, 'const count = STOPS.filter', 'const count = ACTIVE_STOPS.filter');
        result = replace(result, 'new Set(STOPS.map', 'new Set(ACTIVE_STOPS.map');
        return replace(result, 'const filteredStops = STOPS.filter', "const filteredStops = (filter === 'favorites' ? STOPS : ACTIVE_STOPS).filter");
      }
      if (file === 'src/audio/audioStore.ts') {
        let result = replace(source, '{ STOPS, StopData }', '{ STOPS, ACTIVE_STOPS, StopData }');
        result = replace(result, '?? STOPS[0];', '?? ACTIVE_STOPS[0];');
        const ordered = 'const currentIndex = STOPS.findIndex((s) => s.id === this.state.currentStopId);';
        result = replace(result, ordered, ordered.replace('STOPS', 'ACTIVE_STOPS'));
        result = replace(result, ordered, ordered.replace('STOPS', 'ACTIVE_STOPS'));
        result = replace(result, 'currentIndex >= 0 && currentIndex < STOPS.length - 1', 'currentIndex < ACTIVE_STOPS.length - 1');
        result = replace(result, 'this.setStop(STOPS[currentIndex + 1].id, true);', 'this.setStop(ACTIVE_STOPS[currentIndex + 1].id, true);');
        result = replace(result, 'this.setStop(STOPS[0].id, true);', 'this.setStop(ACTIVE_STOPS[0].id, true);');
        return replace(result, 'this.setStop(STOPS[currentIndex - 1].id, true);', 'this.setStop(ACTIVE_STOPS[currentIndex - 1].id, true);');
      }
      if (file === 'src/pages/StopDetailPage.tsx' || file === 'src/pages/PlayerPage.tsx') {
        let result = replace(source, '{ STOPS }', allWithActive);
        result = replace(result, 'const currentIndex = STOPS.findIndex', 'const currentIndex = ACTIVE_STOPS.findIndex');
        result = replace(result, 'STOPS[currentIndex + 1]', 'ACTIVE_STOPS[currentIndex + 1]');
        result = replace(result, 'total: STOPS.length', 'total: ACTIVE_STOPS.length');
        if (file.endsWith('StopDetailPage.tsx')) return replace(result, 'STOPS[currentIndex - 1]', 'ACTIVE_STOPS[currentIndex - 1]');
        return replace(result, 'disabled={currentIndex === 0}', 'disabled={currentIndex <= 0}');
      }
      if (file === 'src/components/PersistentPlayerBar.tsx') {
        const result = replace(source, '{ STOPS }', allWithActive);
        return replace(result, 'currentStop.id === STOPS[0].id', '!ACTIVE_STOPS.slice(1).some((stop) => stop.id === currentStop.id)');
      }
      if (file === 'src/pages/WelcomePage.tsx') {
        const result = replace(source, "t('stations_count', currentLang)", "t('stations_count', currentLang).replace(/^\\d+/, String(ACTIVE_STOPS.length))");
        return `import { ACTIVE_STOPS } from '../data/stops';\n${result}`;
      }
    },
  };
}

function contains(directory: string, file: string) {
  const path = relative(directory, file);
  return path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path);
}

async function hashFile(path: string) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

interface CandidateAudioFile { source: string; url: string; sha256: string; bytes: number }

async function historicalAudio(previous: string | undefined): Promise<CandidateAudioFile[]> {
  if (!previous) return [];
  const directory = await realpath(previous);
  if (contains(await realpath(root), directory)) throw new Error('L’artefact audio précédent doit être hors du dépôt.');
  const history: CandidateAudioFile[] = [];
  for (const language of languages) {
    const languageDirectory = resolve(directory, 'audio', language);
    const digests = await readdir(languageDirectory, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    for (const digest of digests) {
      if (!/^[a-f0-9]{64}$/.test(digest.name)) continue;
      if (!digest.isDirectory()) throw new Error('Historique audio invalide.');
      const digestDirectory = resolve(languageDirectory, digest.name);
      if (!contains(directory, await realpath(digestDirectory))) throw new Error('Chemin d’historique audio invalide.');
      for (const track of await readdir(digestDirectory, { withFileTypes: true })) {
        if (!/^stop-\d{2}\.mp3$/.test(track.name) || !track.isFile()) throw new Error('Fichier d’historique audio invalide.');
        const source = resolve(digestDirectory, track.name);
        const { size } = await stat(source);
        if (!size || size > audioLimit) throw new Error('Taille d’un ancien MP3 invalide.');
        history.push({ source, url: `/audio/${language}/${digest.name}/${track.name}`, sha256: digest.name, bytes: size });
      }
    }
  }
  return history;
}

async function stageAudio(output: string, audio: CandidateAudioFile) {
  const target = resolve(output, audio.url.slice(1));
  await mkdir(dirname(target), { recursive: true });
  await copyFile(audio.source, target, constants.COPYFILE_EXCL);
  if ((await stat(target)).size !== audio.bytes || await hashFile(target) !== audio.sha256) {
    throw new Error('Un fichier audio candidat ou historique ne correspond pas à son identité.');
  }
}

export async function buildEditorialCandidate({ outputDirectory, draft, mediaPath, previousOutputDirectory, fixtureAudio }: CandidateOptions) {
  const validated = validateDraft(draft, editorialCatalog);
  const proposals: StationProposal[] = validated.stations;
  const activeIds = proposals.filter(({ archived }) => !archived).map(({ id }) => id);
  if (!activeIds.length) throw new Error('Conservez au moins une station active dans le parcours.');

  const originals = new Map(STOPS.map((stop) => [stop.id, stop]));
  const covers = new Map<string, Awaited<ReturnType<typeof candidateCover>>>();
  const proposedAudio: Awaited<ReturnType<typeof candidateAudio>>[] = [];
  const catalogue: CandidateCatalogue = structuredClone(inventory) as CandidateCatalogue;
  const records: StopData[] = [];
  for (const proposal of proposals) {
    for (const language of languages) catalogue.audio[language][proposal.id] ??= {
      sha256: '', bytes: 0, durationSeconds: 0, status: 'unavailable', reason: 'missing',
    };
    let cover: Awaited<ReturnType<typeof candidateCover>> | undefined;
    let frenchAudio: CandidateTrack | undefined;
    for (const media of proposal.media) {
      if (media.kind === 'image') {
        cover = await candidateCover(media, mediaPath);
        covers.set(cover.resource.url, cover);
      } else {
        const language = media.language as SupportedLanguage;
        const provenance = proposal.studio?.audio?.[language];
        const generated = provenance?.origin === 'generated' && provenance.sha256 === media.sha256;
        const audio = await candidateAudio(proposal.id, language, media, mediaPath, catalogue.audio[language][proposal.id], generated);
        proposedAudio.push(audio);
        catalogue.audio[language][proposal.id] = audio.track;
        if (language === 'fr') frenchAudio = audio.track;
      }
    }
    records.push(stationRecord(proposal, originals.get(proposal.id), cover, frenchAudio));
  }
  const { media: museumMedia, ...museum } = (validated as EditorialDraft).museum ?? {};
  const publishedMedia: PublishedMuseumSettings['media'] = {};
  for (const [slot, proposal] of Object.entries(museumMedia ?? {})) {
    const image = await candidateCover(proposal, mediaPath);
    covers.set(image.resource.url, image);
    publishedMedia[slot as MuseumImageSlot] = { url: image.resource.url, credit: image.credit };
  }
  const publishedMuseum = { ...museum, ...(museumMedia ? { media: publishedMedia } : {}) };
  catalogue.shared.push(...Array.from(covers.values(), ({ resource }) => resource));
  const fixtures = fixtureAudio && new Set(fixtureAudio);
  if (fixtures) {
    for (const track of fixtures) {
      const [language, station] = track.split('/');
      if (!/^([a-z]{2})\/\d{2}$/.test(track) || !Object.hasOwn(inventory.audio, language) ||
          !Object.hasOwn(inventory.audio[language as SupportedLanguage], station)) throw new Error('Piste de fixture inconnue.');
    }
    for (const [language, stops] of Object.entries(catalogue.audio)) {
      for (const [id, audio] of Object.entries(stops)) {
        if (!fixtures.has(`${language}/${id}`) && !audio.editorialPath) audio.status = 'unavailable';
      }
    }
  }
  const languagePlugin = candidateLanguagePlugin(root, validated, (id, language) => {
    const record = catalogue.audio[language][id];
    return record === undefined ? undefined : { id, language, ...record };
  });
  const audioFiles = new Map((await historicalAudio(previousOutputDirectory)).map((file) => [file.url, file]));
  for (const { source, url, track } of proposedAudio) audioFiles.set(url, { source, url, sha256: track.sha256, bytes: track.bytes });

  const requested = resolve(outputDirectory);
  const output = resolve(await realpath(dirname(requested)), basename(requested));
  if (contains(await realpath(root), output)) throw new Error('La sortie de la version candidate doit être hors du dépôt.');
  await mkdir(output);
  await cp(publicRoot, output, {
    recursive: true,
    filter: (source) => !fixtures || source !== resolve(publicRoot, 'audio'),
  });
  for (const track of fixtures ?? []) {
    const [language, station] = track.split('/');
    await mkdir(resolve(output, 'audio', language), { recursive: true });
    const name = `audio/${language}/stop-${station}.mp3`;
    await copyFile(resolve(publicRoot, name), resolve(output, name));
  }
  for (const file of audioFiles.values()) await stageAudio(output, file);
  if (covers.size) await mkdir(resolve(output, 'images/editorial'), { recursive: true });
  for (const { resource, bytes } of covers.values()) await writeFile(resolve(output, resource.url.slice(1)), bytes, { flag: 'wx' });
  await build({
    root, configLoader: 'runner', logLevel: 'warn',
    build: { outDir: output, emptyOutDir: false, copyPublicDir: false },
    plugins: [candidateSourcePlugin(records, activeIds, catalogue, publishedMuseum), languagePlugin],
  });
  const [html, worker, webManifest] = await Promise.all(['index.html', 'sw.js', 'manifest.json'].map((name) => readFile(resolve(output, name), 'utf8')));
  if (!html.includes('dday-offline-shell-revision') || JSON.parse(webManifest).scope !== '/') throw new Error('Le socle hors connexion généré est incomplet.');
  for (const url of covers.keys()) {
    if (!worker.includes(JSON.stringify(url.slice(1)))) throw new Error('Une couverture manque au précache généré.');
  }
  return {
    activeIds,
    archivedIds: proposals.filter(({ archived }) => archived).map(({ id }) => id),
    addedIds: proposals.filter(({ id }) => !originals.has(id)).map(({ id }) => id),
    covers: Array.from(covers.values(), ({ resource }) => resource),
    audio: proposedAudio.map(({ id, language, url, track, previousSha256 }) => ({ id, language, url, ...track, previousSha256 })),
  };
}
