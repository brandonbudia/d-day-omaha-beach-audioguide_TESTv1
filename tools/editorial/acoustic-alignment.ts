import { createHash } from 'node:crypto';
import { tokenizeTranscript } from '../../src/audio/transcriptTiming';
import type { SupportedLanguage } from '../../src/i18n/translations';
import { compareAlignment, type AlignmentInput, type AlignmentObservation } from './alignment';

const languages = new Set(['fr', 'en', 'de', 'it', 'pl', 'nl', 'es']);
export const acousticDigest = /^[a-f0-9]{64}$/;
export const maxAcousticBytes = 12 * 1024 ** 2;
export const maxAcousticResultBytes = 256 * 1024;
export type AcousticSelection = { stationId: string; language: SupportedLanguage; audioSha256: string };
export type AcousticRequest = AcousticSelection & { reference: string[]; referenceSha256: string; bytes: number };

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
  const comparison = compareAlignment({ language: request.language, reference: request.reference,
    audio: { sha256: request.audioSha256, durationSeconds: value.durationSeconds },
    observations: { ...value.observations, items } }, { derivePhraseBounds: true });
  return { referenceSha256: request.referenceSha256, comparison, resources: value.metrics };
}
