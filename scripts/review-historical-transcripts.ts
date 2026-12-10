import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, realpath, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { getTimedTokens, tokenizeTranscript } from '../src/audio/transcriptTiming';
import englishSources from '../src/data/english-transcripts.en.json';
import { ENGLISH_TRANSCRIPTS } from '../src/data/englishTranscripts';
import { FRENCH_TRANSCRIPT_RECORDS } from '../src/data/frenchTranscriptRecords';
import { MEDIA_CATALOG, type MediaResource } from '../src/data/mediaCatalog';
import type { TimedTranscriptWord } from '../src/data/stops';
import type { TranscriptRecord } from '../src/data/transcriptResolution';
import { compareAlignment, type AlignmentObservation } from '../tools/editorial/alignment';

type Language = 'fr' | 'en';
type Interval = { startSeconds: number; endSeconds: number };
type NativeWord = { word: string; start: number; end: number; probability?: number; score?: number };
type Recognition = { source?: { sha256?: string; bytes?: number; durationSeconds?: number }; audioSha256?: string;
  durationSeconds?: number; cacheKey?: string; segments: { words?: NativeWord[] }[] };
type Evidence = { timing: Interval; source: string };
type Corroboration = { recognition?: Evidence; alignment: Evidence };
type Slot = { text: string; phraseIndex: number; tokenIndex: number; existing?: TimedTranscriptWord; bounds: Interval };
type Addition = Interval & { phraseIndex: number; tokenIndex: number; text: string; recognition: Evidence; alignment: Evidence;
  divergentRecognition?: Evidence };
type WindowObservation = { audioSha256: string; firstSample: number; lastSampleExclusive: number; sampleRate: number;
  modelRevision: string; engine: string; words: NativeWord[] };
const root = fileURLToPath(new URL('../', import.meta.url));
const fingerprint = /^[a-f0-9]{64}$/;
const maxMotorDuration = 180;
const maxMotorBytes = 12 * 1024 ** 2;
const maxAgreement = .15;
const comparedModel = '536b0662742c02347bc0e980a01041f333bce120';
const normalize = (word: string) => {
  const tokens = tokenizeTranscript(word);
  return tokens.length === 1 ? tokens[0][0].normalize('NFC').toLowerCase().replace(/’/g, "'").replace(/‑/g, '-') : '';
};
const distance = (a: Interval, b: Interval) => Math.max(Math.abs(a.startSeconds - b.startSeconds), Math.abs(a.endSeconds - b.endSeconds));
const sha = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');
const digest = (data: unknown) => sha(JSON.stringify(data));
const putKey = (phraseIndex: number, tokenIndex: number) => `${phraseIndex}:${tokenIndex}`;

function under(parent: string, file: string) {
  const path = relative(parent, file);
  return path !== '' && !isAbsolute(path) && !/^\.\.(?:[\\/]|$)/.test(path);
}

function interval(startSeconds: number, endSeconds: number, maximum: number): Interval | undefined {
  if ([startSeconds, endSeconds].every(Number.isFinite) && 0 <= startSeconds && startSeconds < endSeconds && endSeconds <= maximum) {
    return { startSeconds, endSeconds };
  }
}

// Archive formats predate the online adapter. The comparison below uses the same lexical matcher and confidence gate.
function observations(record: Recognition, duration: number) {
  let trustedEnd = 0;
  return record.segments.flatMap(segment => segment.words ?? []).flatMap<AlignmentObservation>(word => {
    const text = word.word?.trim();
    if (!text) return [];
    const tokens = tokenizeTranscript(text);
    if (tokens.length !== 1) return tokens.map(([token]) => ({ text: token, uncertain: true }));
    const timing = interval(word.start, word.end, duration);
    if (!timing || timing.startSeconds < trustedEnd || !Number.isFinite(word.probability) || word.probability! < .65) return [{ text, uncertain: true }];
    trustedEnd = timing.endSeconds;
    return [{ text, timing }];
  });
}

function catalogSlots(audio: MediaResource, transcript: TranscriptRecord): Slot[] {
  return transcript.segments.flatMap((segment, phraseIndex) => {
    const end = segment.endSeconds ?? transcript.segments[phraseIndex + 1]?.startSeconds ?? audio.durationSeconds;
    const validated = getTimedTokens(segment.text, segment.wordTimings ?? [], segment.startSeconds, end);
    if (validated.length !== (segment.wordTimings?.length ?? 0)) throw new Error('Repères historiques invalides');
    const existing = new Map(validated.map(word => [word.tokenIndex, word]));
    return tokenizeTranscript(segment.text).map(([text], tokenIndex) => ({ text, tokenIndex, phraseIndex,
      existing: existing.get(tokenIndex), bounds: { startSeconds: segment.startSeconds, endSeconds: end } }));
  });
}

function agree(a: Interval, b: Interval) {
  const overlap = Math.min(a.endSeconds, b.endSeconds) - Math.max(a.startSeconds, b.startSeconds);
  const shorter = Math.min(a.endSeconds - a.startSeconds, b.endSeconds - b.startSeconds);
  return distance(a, b) <= maxAgreement && overlap >= Math.max(.02, .25 * shorter);
}

function propose(slots: Slot[], index: number, alternative: Corroboration, recognition: Evidence | undefined,
  targeted: { value: WindowObservation; hash: string }[]): Addition | undefined {
  const slot = slots[index];
  const candidate = alternative.alignment.timing;
  const before = slots.slice(Math.max(0, index - 3), index).reverse().find(item => item.existing)?.existing;
  const after = slots.slice(index + 1, index + 4).find(item => item.existing)?.existing;
  if (!before || !after || candidate.startSeconds < Math.max(before.endSeconds, slot.bounds.startSeconds) ||
      candidate.endSeconds > Math.min(after.startSeconds, slot.bounds.endSeconds) ||
      candidate.endSeconds - candidate.startSeconds > 1.5 || candidate.startSeconds - before.endSeconds > 1.25 ||
      after.startSeconds - candidate.endSeconds > 1.25) return;
  const regular = alternative.recognition ?? recognition;
  const close = [];
  for (const { value, hash } of targeted) {
    const matches = value.words.filter(word => normalize(word.word) === normalize(slot.text) &&
      word.start >= before.endSeconds && word.end <= after.startSeconds);
    if (matches.length !== 1 || (matches[0].probability ?? 0) < .9) continue;
    const timing = interval(matches[0].start, matches[0].end, slot.bounds.endSeconds);
    if (timing && agree(candidate, timing)) close.push({ timing, source: `targeted-asr:${hash}` });
  }
  const corroboration = close[0] ?? (regular && agree(candidate, regular.timing) ? regular : undefined);
  if (!corroboration) return;
  return { ...candidate, phraseIndex: slot.phraseIndex, tokenIndex: slot.tokenIndex, text: slot.text,
    recognition: corroboration, alignment: alternative.alignment,
    ...(regular && !agree(candidate, regular.timing) ? { divergentRecognition: regular } : {}) };
}

const args = parseArgs({ options: { cache: { type: 'string' }, output: { type: 'string' }, tracks: { type: 'string' }, all: { type: 'boolean' } }, strict: true });
const { cache, output, tracks, all } = args.values;
if (!cache || !output || !isAbsolute(cache) || !isAbsolute(output) || Boolean(tracks) === Boolean(all)) {
  throw new Error('Indiquer --cache et --output absolus, puis --tracks fr10,en02 ou --all.');
}
const cacheRoot = await realpath(cache);
const projectRoot = await realpath(root);
const parent = await realpath(dirname(resolve(output)));
const destination = join(parent, resolve(output).split(/[\\/]/).at(-1)!);
if ([cacheRoot, projectRoot].some(path => !relative(path, destination) || under(path, destination) || under(destination, path))) {
  throw new Error('Le dossier de résultats doit être distinct du dépôt et des caches historiques.');
}
await mkdir(destination, { recursive: true });
const outputRoot = await realpath(destination);
if (relative(destination, outputRoot)) throw new Error('Le dossier de résultats ne doit pas être un lien.');

async function archive<T>(file: string, expected?: string) {
  const location = await realpath(resolve(cacheRoot, file));
  if (!under(cacheRoot, location)) throw new Error('Cache hors périmètre');
  const bytes = await readFile(location);
  const hash = sha(bytes);
  if (expected !== undefined && (!fingerprint.test(expected) || hash !== expected)) throw new Error(`Empreinte de cache différente : ${file}`);
  return { value: JSON.parse(bytes.toString('utf8').replace(/^\ufeff/, '')) as T, hash };
}

async function existing<T>(path: string, key: string): Promise<T | undefined> {
  try {
    const record = JSON.parse(await readFile(path, 'utf8')) as { key: string; sha256: string; value: T };
    if (record.key !== key || digest(record.value) !== record.sha256) throw new Error(`Point de reprise invalide : ${path}`);
    return record.value;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
}

async function checkpoint<T>(path: string, key: string, value: T) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  await writeFile(temporary, JSON.stringify({ key, sha256: digest(value), value }, null, 2) + '\n', { flag: 'wx' });
  try { await rename(temporary, path); }
  catch (error) { await unlink(temporary).catch(() => undefined); throw error; }
}

type FrenchCtc = { audioSha256: string; durationSeconds?: number; tokens?: { segmentIndex: number; tokenIndex: number; text: string }[];
  words?: Record<string, Interval & { text: string; score: number; source: string }>;
  segments?: { segmentIndex: number; text: string; words: (Interval & { tokenIndex: number; text: string; score: number })[] }[] };
type CacheReference = { path: string; sha256: string; cacheKey: string };
type EnglishGroup = { station: string; primaryCache: CacheReference; assignments: { segmentIndex: number; tokenIndex: number; text: string;
  medium: NativeWord & { nativeIndex: number }; ctc: { cache: CacheReference; word: NativeWord; nativeIndex: number } }[] };
type EnglishCtc = { inputIdentity: { audioSha256: string }; mediumCacheKey: string; cacheKey: string;
  words: { segmentIndex: number; tokenIndex: number; text: string; nativeIndex: number; fullAlphanumericCharacterEvidence: boolean; raw: NativeWord }[] };
type EnglishMedium = Recognition & { inputIdentity: { audioSha256: string } };
const frAsr = await archive<Record<string, Recognition>>('audio-audit-20261105/french-asr-comparison.json');
const frCtc = await archive<Record<string, FrenchCtc>>('audio-audit-20261105/french-alignment-full.json');
const enCtc = await archive<{ groups: EnglishGroup[] }>('en-ctc-targeted-20261110/proposed-corrections-v1.json');
const code = sha(await readFile(fileURLToPath(import.meta.url)));
const windowFiles = (await readdir(outputRoot)).filter(file => /^(?:fr|en)\d{2}-acoustic-window-\d+-\d+\.json$/.test(file)).sort();

async function windowObservations(id: string, audio: MediaResource) {
  const results: { value: WindowObservation; hash: string }[] = [];
  for (const file of windowFiles.filter(file => file.startsWith(`${id}-`))) {
    const path = await realpath(join(outputRoot, file));
    if (!under(outputRoot, path)) throw new Error('Fenêtre acoustique hors périmètre');
    const bytes = await readFile(path);
    if (bytes.length > 64 * 1024) throw new Error('Fenêtre acoustique trop volumineuse');
    const value = JSON.parse(bytes.toString('utf8')) as WindowObservation;
    const start = value.firstSample / 16000, end = value.lastSampleExclusive / 16000;
    if (value.audioSha256 !== audio.sha256 || value.engine !== 'faster-whisper-small' || value.modelRevision !== comparedModel ||
        value.sampleRate !== 16000 || ![value.firstSample, value.lastSampleExclusive].every(Number.isSafeInteger) ||
        !interval(start, end, audio.durationSeconds) || end - start > 30 ||
        !Array.isArray(value.words) || value.words.some(word => !Number.isFinite(word.probability) ||
          ![word.start, word.end].every(Number.isFinite) || word.start < start || word.end < word.start || word.end > end)) {
      throw new Error('Identité ou bornes absolues de fenêtre acoustique incorrectes');
    }
    results.push({ value, hash: sha(bytes) });
  }
  return results;
}

function frenchCorroboration(data: FrenchCtc | undefined, audio: MediaResource, slots: Slot[], hash: string) {
  const result = new Map<string, Corroboration>();
  if (data?.audioSha256 !== audio.sha256) return result;
  const words = new Map(slots.map(slot => [putKey(slot.phraseIndex, slot.tokenIndex), slot]));
  function add(text: string, phraseIndex: number, tokenIndex: number, evidence: Interval & { score: number }) {
    const key = putKey(phraseIndex, tokenIndex);
    const word = words.get(key);
    const timing = interval(evidence.startSeconds, evidence.endSeconds, audio.durationSeconds);
    if (!word || word.existing || !normalize(text) || normalize(text) !== normalize(word.text) || !timing || !Number.isFinite(evidence.score) || evidence.score < .8) return;
    result.set(key, { alignment: { timing, source: `fr-phonetic-ctc:${hash}` } });
  }
  data.tokens?.forEach((word, index) => {
    const evidence = data.words?.[index];
    if (evidence?.source === 'whisperx-ctc' && normalize(word.text) === normalize(evidence.text)) add(word.text, word.segmentIndex, word.tokenIndex, evidence);
  });
  for (const segment of data.segments ?? []) for (const word of segment.words) add(word.text, segment.segmentIndex, word.tokenIndex, word);
  return result;
}

async function englishCorroboration(audio: MediaResource, slots: Slot[]) {
  const missing = new Map(slots.filter(slot => !slot.existing).map(slot => [putKey(slot.phraseIndex, slot.tokenIndex), slot.text]));
  const result = new Map<string, Corroboration>();
  for (const group of enCtc.value.groups.filter(item => item.station === audio.id)) {
    const primary = await archive<EnglishMedium>(group.primaryCache.path, group.primaryCache.sha256);
    if (primary.value.inputIdentity.audioSha256 !== audio.sha256 || primary.value.cacheKey !== group.primaryCache.cacheKey) continue;
    const recognized = primary.value.segments.flatMap(segment => segment.words ?? []);
    for (const item of group.assignments) {
      const key = putKey(item.segmentIndex, item.tokenIndex);
      if (!missing.has(key) || normalize(missing.get(key)!) !== normalize(item.text)) continue;
      const forced = await archive<EnglishCtc>(item.ctc.cache.path, item.ctc.cache.sha256);
      if (forced.value.inputIdentity.audioSha256 !== audio.sha256 || forced.value.cacheKey !== item.ctc.cache.cacheKey ||
          forced.value.mediumCacheKey !== primary.value.cacheKey) continue;
      const word = forced.value.words.find(word => word.nativeIndex === item.ctc.nativeIndex &&
        word.segmentIndex === item.segmentIndex && word.tokenIndex === item.tokenIndex);
      const lexical = recognized[item.medium.nativeIndex];
      if (!word?.fullAlphanumericCharacterEvidence || !lexical || (word.raw.score ?? 0) < .8 || (lexical.probability ?? 0) < .9 ||
          !normalize(item.text) || normalize(item.text) !== normalize(word.text) || normalize(item.text) !== normalize(lexical.word)) continue;
      const recognition = interval(lexical.start, lexical.end, audio.durationSeconds);
      const alignment = interval(word.raw.start, word.raw.end, audio.durationSeconds);
      if (recognition && alignment) result.set(key, { recognition: { timing: recognition, source: `en-medium:${primary.hash}` },
        alignment: { timing: alignment, source: `en-phonetic-ctc:${forced.hash}` } });
    }
  }
  return result;
}

const selections = (['fr', 'en'] as const).flatMap(language => Object.values(MEDIA_CATALOG[language])
  .sort((a, b) => a.id.localeCompare(b.id)).map(audio => ({ language, id: `${language}${audio.id}`, audio,
    record: (language === 'fr' ? FRENCH_TRANSCRIPT_RECORDS : ENGLISH_TRANSCRIPTS)[audio.id] })));
const asked = tracks?.split(',') ?? selections.map(({ id }) => id);
if (selections.length !== 44 || new Set(asked).size !== asked.length || asked.some(id => !selections.some(item => item.id === id))) {
  throw new Error('Le lot doit contenir des identifiants historiques distincts du catalogue FR/EN.');
}

async function review({ language, id, audio, record }: typeof selections[number]) {
  if (!record || record.audioSha256 !== audio.sha256 || record.language !== language || audio.status !== 'ready') throw new Error('Identité de transcription incorrecte');
  const file = await realpath(join(projectRoot, 'public', audio.url.split('?')[0]));
  if (!under(join(projectRoot, 'public', 'audio'), file)) throw new Error('Audio hors périmètre');
  const bytes = await readFile(file);
  if (bytes.length !== audio.bytes || sha(bytes) !== audio.sha256) throw new Error('Le MP3 diffère du catalogue');
  const en = (englishSources.stations as Record<string, { recognitionCacheKey: string; recognitionCacheSha256: string }>)[audio.id];
  const raw = language === 'en'
    ? await archive<Recognition>(`audio-language-audit-20261107/en-${audio.id}-${en.recognitionCacheKey}.json`, en.recognitionCacheSha256)
    : id === 'fr22' ? await archive<Recognition>('fr22-restoration-20261107/fr22-asr-small.json')
      : { value: frAsr.value[audio.id], hash: frAsr.hash };
  const french = id === 'fr22' ? await archive<FrenchCtc>('fr22-restoration-20261107/fr22-ctc-full.json')
    : { value: frCtc.value[audio.id], hash: frCtc.hash };
  // The legacy FR01 recognition has no duration entry. Its paired CTC record has the same MP3 SHA-256 and a decoded duration.
  const pairedDuration = language === 'fr' && french.value?.audioSha256 === audio.sha256 ? french.value.durationSeconds : undefined;
  const actualDuration = raw.value?.source?.durationSeconds ?? raw.value?.durationSeconds ?? pairedDuration;
  if ((raw.value?.source?.sha256 ?? raw.value?.audioSha256) !== audio.sha256 ||
      (raw.value.source?.bytes !== undefined && raw.value.source.bytes !== audio.bytes) ||
      !Number.isFinite(actualDuration) || Math.abs(actualDuration! - audio.durationSeconds) > .15) throw new Error('Identité du cache acoustique incorrecte');
  const targeted = await windowObservations(id, audio);
  const key = digest({ code, audio, record, raw: raw.hash, frCtc: french.hash, enCtc: enCtc.hash, windows: targeted.map(item => item.hash) });
  const path = join(outputRoot, `${id}-${key.slice(0, 20)}.json`);
  const cached = await existing<ReturnType<typeof report>>(path, key);
  if (cached) return { result: cached, reprise: true, path };
  const slots = catalogSlots(audio, record);
  const independent = language === 'fr' ? frenchCorroboration(french.value, audio, slots, french.hash) : await englishCorroboration(audio, slots);
  const result = report(audio, record, language, slots, raw, independent, targeted);
  await checkpoint(path, key, result);
  return { result, reprise: false, path };
}

function report(audio: MediaResource, record: TranscriptRecord, language: Language, slots: Slot[],
  raw: { value: Recognition; hash: string }, independent: Map<string, Corroboration>, targeted: { value: WindowObservation; hash: string }[]) {
  const reference = record.segments.map(segment => segment.text);
  const comparison = compareAlignment({ language, audio: { sha256: audio.sha256, durationSeconds: audio.durationSeconds }, reference,
    observations: { language, audioSha256: audio.sha256, mode: 'words', engine: { id: 'faster-whisper-cached', version: '1.2.1' },
      items: observations(raw.value, audio.durationSeconds) } });
  const additions: Addition[] = [];
  const review = [];
  let compared = 0, near = 0;
  for (const [index, slot] of slots.entries()) {
    const unit = comparison.units[index];
    if (slot.phraseIndex !== unit.phraseIndex || slot.tokenIndex !== unit.tokenIndex) throw new Error('Correspondance d’index différente');
    const evidence = unit.timing ? { timing: unit.timing, source: `full-acoustic-cache:${raw.hash}` } : undefined;
    const alternative = independent.get(putKey(slot.phraseIndex, slot.tokenIndex));
    if (!slot.existing) {
      const addition = alternative && propose(slots, index, alternative, evidence, targeted);
      if (addition) additions.push(addition);
      else review.push({ type: 'missing-timing', ...slot, acoustic: unit.status, observation: evidence ?? null });
    } else if (evidence) {
      compared++;
      const delta = distance(slot.existing, evidence.timing);
      if (delta <= .2) near++;
      if (delta > .35) review.push({ type: 'timing-difference', ...slot, maximumDifferenceSeconds: delta, observation: evidence });
    }
  }
  const assembly: Addition[] = [];
  for (const addition of additions) {
    const segment = record.segments[addition.phraseIndex];
    const ends = slots.find(slot => slot.phraseIndex === addition.phraseIndex)?.bounds.endSeconds;
    const words = [...segment.wordTimings ?? [], ...assembly.filter(item => item.phraseIndex === addition.phraseIndex), addition]
      .sort((a, b) => a.tokenIndex! - b.tokenIndex!);
    if (getTimedTokens(segment.text, words, segment.startSeconds, ends).length === words.length) assembly.push(addition);
    else review.push({ type: 'proposed-overlap', ...addition });
  }
  const existing = slots.filter(slot => slot.existing).length;
  return { id: `${language}${audio.id}`, audio, referenceSha256: digest(reference), historicalRecordSha256: digest(record),
    recognitionSha256: raw.hash, exceedsEngineLimits: audio.durationSeconds > maxMotorDuration || audio.bytes > maxMotorBytes,
    humanListeningReviewed: false, status: 'review-required', summary: { words: slots.length, existing, missing: slots.length - existing,
      compared, within200ms: near, differenceOver350ms: review.filter(item => item.type === 'timing-difference').length,
      omissions: comparison.metrics.omissions, additionsInAudio: comparison.metrics.insertions, ambiguous: comparison.metrics.ambiguous,
      proposals: assembly.length }, proposals: assembly, review, observedAdditions: comparison.insertions,
    unresolvedWords: comparison.units.filter(unit => unit.status !== 'timed') };
}

const finished = [];
let failures = 0;
for (const selection of selections.filter(item => asked.includes(item.id))) {
  try {
    const { result, reprise, path } = await review(selection);
    finished.push({ id: selection.id, path, ...result.summary });
    console.log(JSON.stringify({ id: selection.id, reprise, ...result.summary }));
  } catch (error) {
    failures++;
    console.error(JSON.stringify({ id: selection.id, error: (error as Error).message }));
  }
}
const batch = digest(finished);
const reportPath = join(outputRoot, `lot-${batch.slice(0, 20)}.json`);
if (!await existing(reportPath, batch)) await checkpoint(reportPath, batch, finished);
console.log(JSON.stringify({ completed: finished.length, expected: asked.length, failures, report: reportPath }));
if (failures) process.exitCode = 1;
