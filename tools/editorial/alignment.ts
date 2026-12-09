import { tokenizeTranscript } from '../../src/audio/transcriptTiming';
import type { SupportedLanguage } from '../../src/i18n/translations';

type Interval = { startSeconds: number; endSeconds: number };
export type AlignmentObservation = { text: string; timing?: Interval; uncertain?: boolean };
export interface AlignmentInput {
  language: SupportedLanguage;
  audio: { sha256: string; durationSeconds: number };
  reference: readonly string[];
  observations: {
    audioSha256: string;
    language: SupportedLanguage;
    mode: 'words' | 'phrases';
    engine: { id: string; version: string; modelRevision?: string };
    items: readonly AlignmentObservation[];
  };
}

type ComparisonStatus = 'timed' | 'untimed' | 'omitted' | 'ambiguous';
type ReferenceUnit = { text: string; key: string; phraseIndex: number; tokenIndex: number | null };
const matrixLimit = 2_000_000;
const languages = new Set<string>(['fr', 'en', 'de', 'it', 'pl', 'nl', 'es']);

function key(text: string, language: SupportedLanguage) {
  return text.normalize('NFC').toLocaleLowerCase(language).replace(/’/gu, "'").replace(/\u2011/gu, '-');
}

function validateObservations(input: AlignmentInput) {
  const { audio, language, observations } = input;
  if (!languages.has(language) || observations.language !== language || !/^[a-f0-9]{64}$/.test(audio.sha256) ||
      observations.audioSha256 !== audio.sha256 || !Number.isFinite(audio.durationSeconds) || audio.durationSeconds <= 0) {
    throw new Error('La langue ou l’identité de l’audio diffère de celle des observations.');
  }
  if (!observations.engine.id.trim() || !observations.engine.version.trim() ||
      (observations.mode !== 'words' && observations.mode !== 'phrases')) {
    throw new Error('La provenance ou la granularité des observations est invalide.');
  }
  let previousEnd = 0;
  return observations.items.map((item) => {
    const tokens = tokenizeTranscript(item.text);
    if (tokens.length === 0 || (observations.mode === 'words' && tokens.length !== 1)) {
      throw new Error('Les unités importées doivent respecter la granularité annoncée.');
    }
    const timing = item.timing;
    if (timing) {
      const { startSeconds, endSeconds } = timing;
      if (!Number.isFinite(startSeconds) || !Number.isFinite(endSeconds) || startSeconds < previousEnd ||
          endSeconds <= startSeconds || endSeconds > audio.durationSeconds) {
        throw new Error('Les bornes importées se chevauchent, sont inversées ou sortent de l’audio.');
      }
      previousEnd = endSeconds;
    }
    return { ...item, key: tokens.map(([token]) => key(token, language)).join('\u001f') };
  });
}

function exactMatches(reference: readonly ReferenceUnit[], observed: readonly { key: string }[]) {
  const rows = reference.length + 1;
  const columns = observed.length + 1;
  const cells = rows * columns;
  if (cells > matrixLimit || Math.min(rows, columns) > 65_536) {
    throw new Error('Découpez ce document en unités plus courtes avant comparaison.');
  }
  const prefix = new Uint16Array(cells);
  const suffix = new Uint16Array(cells);
  for (let i = 0; i < reference.length; i++) {
    for (let j = 0; j < observed.length; j++) {
      const cell = i * columns + j;
      prefix[cell + columns + 1] = reference[i].key === observed[j].key
        ? prefix[cell] + 1 : Math.max(prefix[cell + columns], prefix[cell + 1]);
    }
  }
  for (let i = reference.length - 1; i >= 0; i--) {
    for (let j = observed.length - 1; j >= 0; j--) {
      const cell = i * columns + j;
      suffix[cell] = reference[i].key === observed[j].key
        ? suffix[cell + columns + 1] + 1 : Math.max(suffix[cell + columns], suffix[cell + 1]);
    }
  }
  const possibleObservations = new Uint8Array(observed.length);
  const matches = reference.map((unit, i) => {
    let found: number | null = null;
    let ambiguous = false;
    const row = i * columns;
    // Test all optimal alignments so a repeated word never acquires an arbitrary time.
    for (let j = 0; j < columns; j++) {
      const cell = row + j;
      if (prefix[cell] + suffix[cell + columns] === suffix[0]) ambiguous = true;
      if (j >= observed.length || unit.key !== observed[j].key || prefix[cell] + 1 + suffix[cell + columns + 1] !== suffix[0]) continue;
      possibleObservations[j] = 1;
      if (found !== null) ambiguous = true;
      found = j;
    }
    return { observedIndex: ambiguous ? null : found, possible: found !== null };
  });
  return { matches, possibleObservations, tableBytes: prefix.byteLength + suffix.byteLength };
}

/** Reviews imported evidence. It neither recognizes speech nor publishes a transcript. */
export function compareAlignment(input: AlignmentInput, { derivePhraseBounds = false } = {}) {
  const started = performance.now();
  const observed = validateObservations(input);
  const mode = input.observations.mode;
  const wholePhrases = mode === 'phrases';
  const wordTimesAllowed = input.language === 'fr' || input.language === 'en';
  const reference = input.reference.flatMap<ReferenceUnit>((text, phraseIndex) => {
    const tokens = tokenizeTranscript(text);
    if (wholePhrases) return tokens.length > 0 ? [{ text, phraseIndex, tokenIndex: null,
      key: tokens.map(([token]) => key(token, input.language)).join('\u001f') }] : [];
    return tokens.map(([token], tokenIndex) => ({ text: token, phraseIndex, tokenIndex, key: key(token, input.language) }));
  });
  const { matches, possibleObservations, tableBytes } = exactMatches(reference, observed);
  const units = reference.map(({ text, phraseIndex, tokenIndex }, index) => {
    const { observedIndex, possible } = matches[index];
    const evidence = observedIndex === null ? undefined : observed[observedIndex];
    const timing = evidence?.timing && !evidence.uncertain && (wholePhrases || wordTimesAllowed || derivePhraseBounds) ? { ...evidence.timing } : null;
    const status: ComparisonStatus = observedIndex === null ? possible ? 'ambiguous' : 'omitted' : timing ? 'timed' : 'untimed';
    return { text, phraseIndex, tokenIndex, observedIndex, timing, status };
  });
  const insertions = observed.flatMap((entry, index) => possibleObservations[index] ? [] : [{ index, text: entry.text, timing: entry.timing ?? null }]);
  const segments = wholePhrases ? units.flatMap(({ text, phraseIndex, timing }) => timing ? [{ text, phraseIndex, ...timing }] : []) : [];
  if (!wholePhrases && derivePhraseBounds) {
    const phrases = new Map<number, typeof units>();
    for (const unit of units) {
      const phrase = phrases.get(unit.phraseIndex) ?? [];
      phrase.push(unit);
      phrases.set(unit.phraseIndex, phrase);
    }
    for (const [phraseIndex, phrase] of phrases) {
      const first = phrase[0];
      const last = phrase.at(-1);
      const observedStart = first.observedIndex;
      if (first.timing && last?.timing && observedStart !== null &&
          phrase.every((unit, index) => unit.timing && unit.observedIndex === observedStart + index)) {
        segments.push({ text: input.reference[phraseIndex], phraseIndex, startSeconds: first.timing.startSeconds, endSeconds: last.timing.endSeconds });
      }
    }
  }
  const wordTimings = !wholePhrases && wordTimesAllowed ? units.flatMap(({ text, phraseIndex, tokenIndex, timing }) =>
    timing && tokenIndex !== null ? [{ text, phraseIndex, tokenIndex, ...timing }] : []) : [];
  const timed = units.filter(({ status }) => status === 'timed').length;
  const warnings = ['Les divergences et les temps importés doivent être vérifiés à l’écoute.'];
  if (!wholePhrases && !wordTimesAllowed && !derivePhraseBounds) warnings.push('Pour cette langue, importer des bornes par phrase.');
  return {
    version: 1 as const,
    status: 'review-required' as const,
    language: input.language,
    audio: { ...input.audio },
    provenance: { importMode: mode, engine: { ...input.observations.engine } },
    reference: [...input.reference],
    observations: input.observations.items.map((item) => ({ ...item, timing: item.timing && { ...item.timing } })),
    units,
    insertions,
    segments,
    wordTimings,
    warnings,
    metrics: {
      referenceUnits: units.length,
      observedUnits: observed.length,
      timed,
      unaligned: units.length - timed,
      omissions: units.filter(({ status }) => status === 'omitted').length,
      ambiguous: units.filter(({ status }) => status === 'ambiguous').length,
      insertions: insertions.length,
      coverage: units.length > 0 ? timed / units.length : null,
      tableBytes,
      elapsedMs: performance.now() - started,
    },
  };
}
