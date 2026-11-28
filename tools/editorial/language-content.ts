import { tokenizeTranscript } from '../../src/audio/transcriptTiming';
import { resolveTranscriptFromRegistry, type TranscriptAudioResource, type TranscriptRecord } from '../../src/data/transcriptResolution';
import type { TimedTranscriptSegment } from '../../src/data/stops';
import type { SupportedLanguage } from '../../src/i18n/translations';
import { LANGUAGES, STATION_FIELDS } from './draft.mjs';

export interface TranscriptDraft extends Pick<TranscriptRecord, 'id' | 'language' | 'segments' | 'untimedPhrases' | 'referenceOnlyParagraphs'> {
  /** The SHA-256 is the audio version identity used by the public player. */
  audioSha256: string;
  corpusRevision: string;
}

type TranscriptIssue = 'invalid-draft' | 'audio-identity-mismatch' | 'corpus-revision-mismatch' | 'audio-not-ready' | 'invalid-timings';

const record = (value: unknown): value is Record<string, unknown> => Boolean(value && typeof value === 'object' && !Array.isArray(value));
const realNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
const nonempty = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;
const sha256 = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/i.test(value);
const knownLanguage = (value: unknown): value is SupportedLanguage => typeof value === 'string' && LANGUAGES.includes(value);
const wordLanguage = (language: SupportedLanguage) => language === 'fr' || language === 'en';

function isSegment(value: unknown): value is TimedTranscriptSegment {
  return record(value) && nonempty(value.text) && realNumber(value.startSeconds)
    && (value.endSeconds === undefined || realNumber(value.endSeconds))
    && (value.wordTimings === undefined || (Array.isArray(value.wordTimings) && value.wordTimings.every((word: unknown) =>
      record(word) && nonempty(word.text) && realNumber(word.startSeconds) && realNumber(word.endSeconds)
        && (word.tokenIndex === undefined || Number.isInteger(word.tokenIndex)))));
}

function isTranscriptDraft(value: unknown): value is TranscriptDraft {
  return record(value) && nonempty(value.id) && knownLanguage(value.language) && sha256(value.audioSha256) && nonempty(value.corpusRevision)
    && Array.isArray(value.segments) && value.segments.every(isSegment)
    && Array.isArray(value.referenceOnlyParagraphs) && value.referenceOnlyParagraphs.every(nonempty)
    && (value.untimedPhrases === undefined || (Array.isArray(value.untimedPhrases)
      && value.untimedPhrases.every((phrase: unknown) => record(phrase) && nonempty(phrase.text) && Number.isInteger(phrase.beforeSegment))));
}

function explicitWordBoundsAreValid(draft: TranscriptDraft, duration: number): boolean {
  if (!wordLanguage(draft.language)) return true;
  // Word synchronization in the reader derives its window from the next segment; a shorter
  // manually supplied end is a stricter authoring boundary, rather than a new reader behavior.
  return !draft.untimedPhrases?.length && draft.segments.every((segment, index) => {
    const end = segment.endSeconds;
    const limit = draft.segments[index + 1]?.startSeconds ?? duration;
    return end === undefined || (end > segment.startSeconds && end <= limit
      && !segment.wordTimings?.some(({ endSeconds }) => endSeconds > end));
  });
}

function untimedParagraphOrderIsValid(draft: TranscriptDraft) {
  return (draft.untimedPhrases ?? []).every(({ beforeSegment }, index, paragraphs) =>
    beforeSegment >= (paragraphs[index - 1]?.beforeSegment ?? 0) && beforeSegment <= draft.segments.length);
}

/** Validate for editing and preview only. Neither a human review nor publication is implied. */
export function validateTranscriptDraft(input: unknown, target: { audio: TranscriptAudioResource; corpusRevision: string }) {
  if (!isTranscriptDraft(input)) return { issues: ['invalid-draft'] as TranscriptIssue[], preview: null };
  const { audio, corpusRevision } = target;
  const issues: TranscriptIssue[] = [];
  if (input.id !== audio.id || input.language !== audio.language || !sha256(audio.sha256)
    || input.audioSha256.toLowerCase() !== audio.sha256.toLowerCase()) issues.push('audio-identity-mismatch');
  if (!nonempty(corpusRevision) || input.corpusRevision !== corpusRevision) issues.push('corpus-revision-mismatch');
  const duration = audio.durationSeconds;
  if (audio.status !== 'ready' || !realNumber(duration) || duration <= 0) issues.push('audio-not-ready');

  if (!untimedParagraphOrderIsValid(input) || (!issues.length && !explicitWordBoundsAreValid(input, duration))) issues.push('invalid-timings');
  const onlyUntimed = !input.segments.length && (input.untimedPhrases ?? []).length > 0;
  const previewRecord: TranscriptRecord = {
    id: input.id,
    language: input.language,
    audioSha256: input.audioSha256,
    durationSeconds: duration,
    status: issues.length || !input.segments.length ? 'reference-only' : 'aligned',
    provenance: { source: 'Brouillon de l’atelier', verification: 'editorial-draft', humanListeningReviewed: false, issues: [] },
    segments: input.segments,
    untimedPhrases: onlyUntimed ? undefined : input.untimedPhrases,
    referenceOnlyParagraphs: onlyUntimed
      ? [...(input.untimedPhrases ?? []).map(({ text }) => text), ...input.referenceOnlyParagraphs]
      : input.referenceOnlyParagraphs,
  };
  const preview = resolveTranscriptFromRegistry(input.id, input.language, audio, { [input.language]: { [input.id]: previewRecord } });
  if (preview.reason === 'invalid-timings') issues.push('invalid-timings');
  return { issues, preview };
}

/** Any edit to a timed segment needs review, including changes that preserve the same tokens. */
export function compareTranscriptText(original: string, next: string) {
  const changed = original !== next;
  const originalTokens = tokenizeTranscript(original).map(([token]) => token);
  const nextTokens = tokenizeTranscript(next).map(([token]) => token);
  return {
    changed,
    tokenSequenceChanged: originalTokens.length !== nextTokens.length || originalTokens.some((token, index) => token !== nextTokens[index]),
    requiresTimingReview: changed,
  };
}

type TranslationField = keyof typeof STATION_FIELDS;
type TranslationFields = Partial<Record<TranslationField, string>>;
type TranslationReview = 'draft' | 'review' | 'validated';

export interface TranslationDraft {
  id: string;
  language: SupportedLanguage;
  status: TranslationReview;
  fields: TranslationFields;
}

export interface TranslationTarget {
  id: string;
  language: SupportedLanguage;
  reference: TranslationFields;
  /** Supplied by the source's provenance, separately from editing or technical availability. */
  unofficial: boolean;
  audioStatus?: TranscriptAudioResource['status'];
}

/** Give the editor a line-by-line comparison without creating or approving missing text. */
export function describeEditorialTranslation(target: TranslationTarget, input: unknown = null) {
  const fields = Object.keys(STATION_FIELDS) as TranslationField[];
  const candidate = input === null ? undefined : input;
  if (candidate !== undefined && (!record(candidate) || candidate.id !== target.id || candidate.language !== target.language
    || !['draft', 'review', 'validated'].includes(candidate.status as string) || !record(candidate.fields))) {
    throw new Error('Brouillon de traduction incompatible avec cette station ou cette langue.');
  }
  const draft = candidate as TranslationDraft | undefined;
  const comparison = fields.map((field) => {
    const original = target.reference[field];
    const translation = draft?.fields[field];
    if (translation !== undefined && (typeof translation !== 'string' || translation.length > STATION_FIELDS[field])) {
      throw new Error(`Le champ ${field} de la traduction est invalide ou trop long.`);
    }
    return { field, original, translation, missing: (field === 'title' || nonempty(original)) && !nonempty(translation) };
  });
  const complete = comparison.every(({ missing }) => !missing);
  const hasText = comparison.some(({ translation }) => nonempty(translation));
  const status: TranslationReview | 'missing' = !hasText ? 'missing'
    : draft?.status === 'validated' && !complete ? 'review' : draft?.status ?? 'draft';
  return {
    status,
    complete,
    comparison,
    unofficial: target.unofficial,
    audioStatus: target.audioStatus ?? 'unknown',
  };
}
