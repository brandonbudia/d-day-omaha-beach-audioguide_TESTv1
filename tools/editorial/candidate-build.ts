import { createHash } from 'node:crypto';
import { copyFile, cp, mkdir, readFile, realpath, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build, type Plugin } from 'vite';
import inventory from '../../src/data/media-catalog.json';
import { STOPS, type StopData } from '../../src/data/stops';
import { editorialCatalog } from './catalogue';
import { validateDraft } from './draft.mjs';
import { inspectMedia } from './media.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const publicRoot = resolve(root, 'public');
const draftModule = 'virtual:editorial-candidate-stations';
const imageLimit = 5 * 1024 * 1024; // The existing Workbox precache limit.
const coverExtensions = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' };

interface MediaProposal {
  kind: string;
  language: string | null;
  name: string;
  mime: string;
  bytes: number;
  sha256: string;
  credit: string;
}

interface StationProposal {
  id: string;
  title: string;
  subtitle: string;
  description: string;
  sector: string;
  archived: boolean;
  media: MediaProposal[];
}

interface CandidateOptions {
  outputDirectory: string;
  draft: unknown;
  mediaPath: (sha256: string) => Promise<string>;
  /** Tests only. Omitted audio is marked unavailable in the build. */
  fixtureAudio?: readonly string[];
}

async function candidateCover(proposal: MediaProposal, mediaPath: CandidateOptions['mediaPath']) {
  if (proposal.kind !== 'image') throw new Error('Le remplacement audio exige une durée indépendante et la validation de ses transcriptions.');
  if (proposal.bytes > imageLimit) throw new Error('Une couverture destinée au mode hors connexion ne peut pas dépasser 5 Mio.');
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

function stationRecord(proposal: StationProposal, original: StopData | undefined, cover?: Awaited<ReturnType<typeof candidateCover>>): StopData {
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
    imageUrl: cover?.resource.url ?? initial.imageUrl, photos,
  };
}

function replace(source: string, needle: string, replacement: string) {
  if (!source.includes(needle)) throw new Error(`Le contrat de compilation de la version candidate a changé (${needle}).`);
  return source.replace(needle, replacement);
}

function candidateSourcePlugin(records: StopData[], activeIds: string[], catalogue: typeof inventory): Plugin {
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

export async function buildEditorialCandidate({ outputDirectory, draft, mediaPath, fixtureAudio }: CandidateOptions) {
  const validated = validateDraft(draft, editorialCatalog);
  const proposals: StationProposal[] = validated.stations;
  const activeIds = proposals.filter(({ archived }) => !archived).map(({ id }) => id);
  if (!activeIds.length) throw new Error('Conservez au moins une station active dans le parcours.');

  const originals = new Map(STOPS.map((stop) => [stop.id, stop]));
  const covers = new Map<string, Awaited<ReturnType<typeof candidateCover>>>();
  const records: StopData[] = [];
  for (const proposal of proposals) {
    let cover: Awaited<ReturnType<typeof candidateCover>> | undefined;
    for (const media of proposal.media) {
      cover = await candidateCover(media, mediaPath);
      covers.set(cover.resource.url, cover);
    }
    records.push(stationRecord(proposal, originals.get(proposal.id), cover));
  }
  const catalogue = structuredClone(inventory);
  catalogue.shared.push(...Array.from(covers.values(), ({ resource }) => resource));
  const fixtures = fixtureAudio && new Set(fixtureAudio);
  if (fixtures) {
    for (const track of fixtures) {
      const [language, station] = track.split('/');
      if (!/^([a-z]{2})\/\d{2}$/.test(track) || !Object.hasOwn(catalogue.audio, language) ||
          !Object.hasOwn(catalogue.audio[language as keyof typeof catalogue.audio], station)) throw new Error('Piste de fixture inconnue.');
    }
    for (const [language, stops] of Object.entries(catalogue.audio)) {
      for (const [id, audio] of Object.entries(stops)) {
        if (!fixtures.has(`${language}/${id}`)) audio.status = 'unavailable';
      }
    }
  }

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
  if (covers.size) await mkdir(resolve(output, 'images/editorial'), { recursive: true });
  for (const { resource, bytes } of covers.values()) await writeFile(resolve(output, resource.url.slice(1)), bytes, { flag: 'wx' });
  await build({
    root, configLoader: 'runner', logLevel: 'warn',
    build: { outDir: output, emptyOutDir: false, copyPublicDir: false },
    plugins: [candidateSourcePlugin(records, activeIds, catalogue)],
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
  };
}
