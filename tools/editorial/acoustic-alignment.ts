import { createHash } from 'node:crypto';
import { tokenizeTranscript } from '../../src/audio/transcriptTiming';
import type { SupportedLanguage } from '../../src/i18n/translations';
import { compareAlignment, type AlignmentInput, type AlignmentObservation } from './alignment';
import type { StudioSpeech } from './releases';

const languages = new Set(['fr', 'en', 'de', 'it', 'pl', 'nl', 'es']);
export const acousticDigest = /^[a-f0-9]{64}$/;
export const maxAcousticBytes = 12 * 1024 ** 2;
export const maxAcousticResultBytes = 256 * 1024;
export type AcousticSelection = { stationId: string; language: SupportedLanguage; audioSha256: string };
type SpeechPassage = { spoken: string; edits: StudioSpeech['edits'] };
export type AcousticRequest = AcousticSelection & { reference: string[]; referenceSha256: string; bytes: number;
  speechPassages?: SpeechPassage[]; speechReview?: boolean };

export function acousticSelection(value: Record<string, unknown> | null): AcousticSelection | null {
  if (!value || typeof value.stationId !== 'string' || !/^\d{2}$/.test(value.stationId) || typeof value.language !== 'string' ||
      !languages.has(value.language) || typeof value.audioSha256 !== 'string' || !acousticDigest.test(value.audioSha256)) return null;
  return { stationId: value.stationId, language: value.language as SupportedLanguage, audioSha256: value.audioSha256 };
}

export function acousticReference(value: unknown): Pick<AcousticRequest, 'reference' | 'referenceSha256'> | null {
  if (!Array.isArray(value) || !value.length || value.length > 100 || value.some(text => typeof text !== 'string' || !text.trim() || text.length > 500)) return null;
  const encoded = JSON.stringify(value);
  if (Buffer.byteLength(encoded) > 3600 || value.reduce((size, text) => size + tokenizeTranscript(text).length, 0) > 900) return null;
  return { reference: value, referenceSha256: createHash('sha256').update(encoded).digest('hex') };
}

// A mapping is usable only for the precise saved narration, with the same passage boundaries.
export function speechForAlignment(reference: string[], narration: string, speech: StudioSpeech): SpeechPassage[] | undefined {
  let offset = 0;
  let reconstructed = '';
  for (const edit of speech.edits) {
    if (edit.start < offset || edit.end <= edit.start || edit.end > narration.length) return undefined;
    reconstructed += narration.slice(offset, edit.start) + edit.spoken;
    offset = edit.end;
  }
  if (reconstructed + narration.slice(offset) !== speech.spokenText) return undefined;
  const passages: SpeechPassage[] = [];
  offset = 0;
  for (const line of narration.split('\n')) {
    const display = line.trim();
    const start = offset + line.length - line.trimStart().length;
    const end = start + display.length;
    offset += line.length + 1;
    if (!display) continue;
    if (reference[passages.length] !== display) return undefined;
    const edits = speech.edits.filter(edit => edit.start < end && edit.end > start);
    if (edits.some(edit => edit.start < start || edit.end > end || edit.spoken.includes('\n'))) return undefined;
    const local = edits.map(edit => ({ ...edit, start: edit.start - start, end: edit.end - start }));
    let cursor = 0;
    let spoken = '';
    for (const edit of local) {
      spoken += display.slice(cursor, edit.start) + edit.spoken;
      cursor = edit.end;
    }
    passages.push({ spoken: spoken + display.slice(cursor), edits: local });
  }
  const spoken = passages.map(passage => passage.spoken);
  if (passages.length !== reference.length || !acousticReference(spoken)) return undefined;
  return passages;
}

type Comparison = ReturnType<typeof compareAlignment>;

function projectSpeech(comparison: Comparison, reference: string[], passages: SpeechPassage[]): Comparison {
  const units = reference.flatMap((display, phraseIndex) => {
    const { spoken, edits } = passages[phraseIndex];
    const visibleTokens = tokenizeTranscript(display);
    const spokenTokens = tokenizeTranscript(spoken);
    const observedUnits = comparison.units.filter(unit => unit.phraseIndex === phraseIndex);
    return visibleTokens.map(([text], tokenIndex) => {
      const start = visibleTokens[tokenIndex].index!;
      const end = start + text.length;
      const overlaps = edits.filter(edit => edit.start < end && edit.end > start);
      let spokenStart = start;
      let spokenEnd = end;
      if (overlaps.length) {
        const edit = overlaps[0];
        const singleToken = visibleTokens.filter(token => token.index! < edit.end && token.index! + token[0].length > edit.start).length === 1;
        if (overlaps.length !== 1 || !singleToken || edit.start > start || edit.end < end) {
          return { text, phraseIndex, tokenIndex, observedIndex: null, timing: null, status: 'ambiguous' as const };
        }
        spokenStart = edit.start;
        spokenEnd = edit.start + edit.spoken.length;
      }
      const shift = edits.filter(edit => edit.end <= spokenStart).reduce((sum, edit) => sum + edit.spoken.length - (edit.end - edit.start), 0);
      spokenStart += shift;
      spokenEnd += shift;
      const matches = spokenTokens.flatMap((token, index) => token.index! < spokenEnd && token.index! + token[0].length > spokenStart
        ? [{ token, unit: observedUnits[index] }] : []);
      const first = matches[0]?.unit;
      const last = matches.at(-1)?.unit;
      if (!first?.timing || !last?.timing || first.observedIndex === null || matches.some(({ token, unit }, index) =>
        token.index! < spokenStart || token.index! + token[0].length > spokenEnd || !unit?.timing || unit.observedIndex !== first.observedIndex! + index)) {
        return { text, phraseIndex, tokenIndex, observedIndex: null, timing: null, status: 'ambiguous' as const };
      }
      return { text, phraseIndex, tokenIndex, observedIndex: first.observedIndex,
        timing: { startSeconds: first.timing.startSeconds, endSeconds: last.timing.endSeconds }, status: 'timed' as const };
    });
  });
  const timed = units.filter(unit => unit.timing).length;
  return { ...comparison, reference, units,
    segments: comparison.segments.map(segment => ({ ...segment, text: reference[segment.phraseIndex] })),
    wordTimings: comparison.language === 'fr' || comparison.language === 'en'
      ? units.flatMap(({ text, phraseIndex, tokenIndex, timing }) => timing ? [{ text, phraseIndex, tokenIndex, ...timing }] : []) : [],
    warnings: [...comparison.warnings, 'Les nombres et prononciations transformés ne reçoivent que les bornes acoustiques confirmées. Les correspondances ambiguës restent sans repère.'],
    metrics: { ...comparison.metrics, referenceUnits: units.length, timed, unaligned: units.length - timed,
      omissions: 0, ambiguous: units.length - timed, coverage: units.length ? timed / units.length : null },
  };
}

export function reviewAcousticEvidence(request: AcousticRequest, value: {
  durationSeconds: number; observations: AlignmentInput['observations']; metrics: { seconds: number; peakRssKiB?: number };
}) {
  if (!Number.isFinite(value.durationSeconds) || value.durationSeconds <= 0 || value.durationSeconds > 180 ||
      value.observations.mode !== 'words' || !Number.isFinite(value.metrics.seconds) || value.metrics.seconds < 0 ||
      (value.metrics.peakRssKiB !== undefined && (!Number.isSafeInteger(value.metrics.peakRssKiB) || value.metrics.peakRssKiB <= 0))) {
    throw new Error('Résultat acoustique invalide.');
  }
  const items = value.observations.items.flatMap<AlignmentObservation>((item) => {
    const tokens = tokenizeTranscript(item.text);
    if (tokens.length === 1) return [item];
    // The engine supplies one interval. Splitting it would invent boundaries.
    return tokens.map(([text]) => ({ text, uncertain: true }));
  });
  const comparison = compareAlignment({ language: request.language, reference: request.speechPassages?.map(passage => passage.spoken) ?? request.reference,
    audio: { sha256: request.audioSha256, durationSeconds: value.durationSeconds },
    observations: { ...value.observations, items } }, { derivePhraseBounds: true });
  if (request.speechReview && !request.speechPassages) comparison.warnings.push('Le texte prononcé diffère du texte de référence. Vérifiez manuellement les transformations sans repères confirmés.');
  return { referenceSha256: request.referenceSha256,
    comparison: request.speechPassages ? projectSpeech(comparison, request.reference, request.speechPassages) : comparison,
    resources: value.metrics };
}
