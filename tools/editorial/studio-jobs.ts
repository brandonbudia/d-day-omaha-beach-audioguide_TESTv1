import { getMediaResource } from '../../src/data/mediaCatalog';
import type { SupportedLanguage } from '../../src/i18n/translations';
import { LANGUAGES, STUDIO_TRANSLATION_FIELDS, STUDIO_SPOKEN_LIMIT, studioAudioPreferencesSha256, studioGlossarySha256, studioVoiceProfile, studioSourceText, studioTargetSha256, studioTextSha256, studioTranslationSha256 } from './draft.mjs';
import type { EditorialDraft, EditorialMedia, StudioAudio, StudioPronunciation, StudioSpeech, StudioVoice } from './releases';

type Field = 'title' | 'subtitle' | 'description' | 'sector' | 'narration';
type Fields = Partial<Record<Field, string>>;
type Operation = 'translate' | 'synthesize' | 'preview';
export type StudioSelection = {
  studio: 1;
  station: string;
  operation: Operation;
  languages: SupportedLanguage[];
  fields?: Field[];
  voice?: StudioVoice;
  previewText?: string;
};
export type TranslationEntry = { language: SupportedLanguage; fields: Fields; sourceSha256: string; targetSha256: string; glossarySha256?: string };
export type AudioEntry = { language: SupportedLanguage; text: string; voice: string; speed: number;
  textSha256: string; baseAudioSha256?: string; pauseMs?: number; gainDb?: number; preferencesSha256?: string; pronunciations?: StudioPronunciation[] };
export type StudioPlan = {
  station: string;
  operation: Operation;
  glossary?: NonNullable<EditorialDraft['studio']>['glossary'];
  entries: (TranslationEntry | AudioEntry)[];
};
export type StudioResult = {
  language: SupportedLanguage;
  error?: string;
  translation?: { fields: Fields; sourceSha256: string; targetSha256: string; glossarySha256?: string; reviewNotes?: string[] };
  audio?: { media: EditorialMedia; provenance: StudioAudio; baseAudioSha256?: string; preview?: boolean; privateUrl?: string; reviewNotes?: string[] };
};
export const narrationEngine = 'Supertonic 3';
const languages = new Set<string>(LANGUAGES);
const voiceIds = ['F1', 'M1'];
const fields = new Set<string>(STUDIO_TRANSLATION_FIELDS);
const failures: Record<string, string> = {
  'engine-failed': 'Le moteur n’a pas produit de résultat pour cette langue.',
  'glossary-mismatch': 'Des termes ou nombres à conserver demandent une vérification.',
  'empty-result': 'Le moteur a renvoyé un résultat vide.',
  'invalid-output': 'Le fichier produit est incomplet ou hors limites.',
  'storage-failed': 'Le média n’a pas été accepté par le stockage privé.',
  'budget-exceeded': 'La limite de durée a été atteinte. Relancez uniquement cette langue.',
};
const fieldLimits: Record<Field, number> = { title: 180, subtitle: 400, description: 4000, sector: 140, narration: 12000 };

export function studioCapabilities() {
  return {
    translate: true,
    voices: Object.fromEntries(LANGUAGES.map((language) => [language, voiceIds.map((id) => ({
      id, label: id === 'F1' ? 'Supertonic F1 · Féminine' : 'Supertonic M1 · Masculine',
      minSpeed: 0.8, maxSpeed: 1.3, step: 0.05,
    }))])),
  };
}

export function studioSelection(value: Record<string, unknown> | null): StudioSelection | null {
  const { station, operation, languages: requested, fields: requestedFields, voice, previewText } = value ?? {};
  if (typeof station !== 'string' || !/^(?:0[1-9]|[1-9]\d)$/.test(station) ||
      (operation !== 'translate' && operation !== 'synthesize' && operation !== 'preview') ||
      !Array.isArray(requested) || !requested.length || requested.length > 7 || new Set(requested).size !== requested.length ||
      requested.some((item) => typeof item !== 'string' || !languages.has(item))) return null;
  if (previewText !== undefined && (operation !== 'preview' || typeof previewText !== 'string' ||
      !previewText.trim() || Array.from(previewText).length > 100)) return null;
  if (operation === 'translate') {
    if (requested.includes('fr') || !Array.isArray(requestedFields) || !requestedFields.length ||
        requestedFields.length > fields.size || new Set(requestedFields).size !== requestedFields.length ||
        requestedFields.some((field) => typeof field !== 'string' || !fields.has(field)) || voice !== undefined) return null;
    return { studio: 1, station, operation, languages: requested, fields: requestedFields };
  }
  if (requestedFields !== undefined || (operation === 'preview' && requested.length !== 1)) return null;
  const selection: StudioSelection = { studio: 1, station, operation, languages: requested, ...(typeof previewText === 'string' ? { previewText: previewText.trim() } : {}) };
  if (voice === undefined) return selection;
  const chosen = voice as StudioVoice | null;
  if (requested.length !== 1 || !chosen || !voiceIds.includes(chosen.id) || !Number.isFinite(chosen.speed) ||
      chosen.speed < 0.8 || chosen.speed > 1.3 ||
      (chosen.pauseMs !== undefined && (!Number.isFinite(chosen.pauseMs) || chosen.pauseMs < 80 || chosen.pauseMs > 600)) ||
      (chosen.gainDb !== undefined && (!Number.isFinite(chosen.gainDb) || chosen.gainDb < -4 || chosen.gainDb > 4))) return null;
  const { id, speed, pauseMs, gainDb } = chosen;
  return { ...selection, voice: { id, speed, pauseMs, gainDb } };
}

function defaultExcerpt(text: string) {
  const chars = Array.from(text.trim());
  if (chars.length <= 100) return chars.join('');
  const prefix = chars.slice(0, 100).join('');
  return prefix.replace(/\s+\S*$/u, '').trim() || prefix;
}

export async function planStudioJob(request: StudioSelection, draft: EditorialDraft): Promise<StudioPlan | null> {
  const station = draft.stations.find((item) => item.id === request.station && !item.archived);
  if (!station) return null;
  if (request.operation === 'translate') {
    const selected = request.fields!;
    if (selected.some((field) => !studioSourceText(station, field).trim())) return null;
    const source = Object.fromEntries(selected.map((field) => [field, studioSourceText(station, field)]));
    const sourceSha256 = await studioTranslationSha256(station, selected);
    const entries = await Promise.all(request.languages.map(async (language) => ({
      language, fields: source, sourceSha256, targetSha256: await studioTargetSha256(station, language, selected),
      glossarySha256: await studioGlossarySha256(draft, language),
    })));
    return { station: station.id, operation: request.operation, entries, glossary: draft.studio?.glossary };
  }
  const entries = [];
  for (const language of request.languages) {
    const text = station.studio?.narrations?.[language]?.text;
    if (!text?.trim()) return null;
    const profile = request.voice ?? studioVoiceProfile(draft, station, language);
    if (profile && (!voiceIds.includes(profile.id) || profile.speed < 0.8 || profile.speed > 1.3)) return null;
    if (request.previewText && !text.includes(request.previewText)) return null;
    const original = getMediaResource(station.id, language);
    const active = station.media.find((item) => item.kind === 'audio' && item.language === language);
    const baseAudioSha256 = active?.sha256 ?? (original?.status !== 'unavailable' ? original?.sha256 : undefined);
    entries.push({ language, text: request.operation === 'preview' ? request.previewText ?? defaultExcerpt(text) : text,
      voice: profile?.id ?? 'F1', speed: profile?.speed ?? 1, pauseMs: profile?.pauseMs, gainDb: profile?.gainDb,
      textSha256: await studioTextSha256(text), baseAudioSha256,
      preferencesSha256: await studioAudioPreferencesSha256(draft, station, language),
      pronunciations: station.studio?.pronunciations?.[language] });
  }
  return entries.length ? { station: station.id, operation: request.operation, entries, glossary: draft.studio?.glossary } : null;
}

export function studioFailure(value: unknown) {
  return typeof value === 'string' && Object.hasOwn(failures, value) ? failures[value] : failures['engine-failed'];
}

const reviewMessages: Record<string, string> = {
  'numbers-review': 'Vérifier la fidélité des dates et nombres.',
  'paragraphs-review': 'Vérifier la structure des passages.',
  'glossary-review': 'Vérifier les termes du glossaire.',
  'source-copy-review': 'Vérifier les passages restés proches du français.',
  'language-review': 'Vérifier la langue du résultat.',
  'repetition-review': 'Vérifier les répétitions.',
  'length-review': 'Vérifier les éventuels ajouts ou omissions.',
  'proper-names-review': 'Vérifier les noms propres.',
  'pronunciation-review': 'Vérifier les prononciations signalées avant association.',
  'numeric-review': 'Vérifier les nombres ou expressions ambigus.',
  'mapping-limited': 'Correspondance temporelle partielle : les repères devront être vérifiés.',
};
export function studioReviewNotes(warnings: unknown): string[] {
  return Array.isArray(warnings) ? [...new Set(warnings.filter((code): code is string =>
    typeof code === 'string' && Object.hasOwn(reviewMessages, code)).map(code => reviewMessages[code]))] : [];
}

export function checkedTranslation(value: unknown, entry: TranslationEntry, warnings?: unknown) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const source = Object.entries(entry.fields);
  const result = value as Fields;
  if (Object.keys(result).length !== source.length) return null;
  const reviewNotes = studioReviewNotes(warnings);
  for (const [field, original] of source as [Field, string][]) {
    const translated = result[field];
    if (typeof translated !== 'string' || translated.length > fieldLimits[field] || Boolean(original.trim()) !== Boolean(translated.trim())) return null;
    const numericTokens = (text: string) => text.match(/\p{Nd}+/gu)?.sort().join(',') ?? '';
    if (numericTokens(original) !== numericTokens(translated)) reviewNotes.push(`Relecture requise pour les nombres du champ « ${field} ».`);
  }
  return { fields: result, sourceSha256: entry.sourceSha256, targetSha256: entry.targetSha256, glossarySha256: entry.glossarySha256,
    ...(reviewNotes.length ? { reviewNotes } : {}) };
}

// Only retain mappings that reconstruct the actual spoken text exactly.
export function checkedSpeech(entry: AudioEntry, spokenText: unknown, mapping: unknown): StudioSpeech | null {
  if (typeof spokenText !== 'string' || !spokenText.trim() || spokenText.length > STUDIO_SPOKEN_LIMIT) return null;
  if (!Array.isArray(mapping) || mapping.length > 200) return { spokenText, edits: [] };
  let end = 0;
  let reconstructed = '';
  const edits: StudioSpeech['edits'] = [];
  for (const edit of mapping) {
    if (!edit || !Number.isSafeInteger(edit.start) || !Number.isSafeInteger(edit.end) || edit.start < end ||
      edit.end <= edit.start || edit.end > entry.text.length || edit.display !== entry.text.slice(edit.start, edit.end) ||
      typeof edit.spoken !== 'string' || edit.spoken.length > 1000) return { spokenText, edits: [] };
    reconstructed += entry.text.slice(end, edit.start) + edit.spoken;
    end = edit.end;
    edits.push({ start: edit.start, end: edit.end, spoken: edit.spoken });
  }
  return { spokenText, edits: reconstructed + entry.text.slice(end) === spokenText ? edits : [] };
}
