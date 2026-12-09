import { resolve } from 'node:path';
import { normalizePath, type Plugin } from 'vite';
import type { SupportedLanguage } from '../../src/i18n/translations';
import type { TranscriptAudioResource, TranscriptRecord } from '../../src/data/transcriptResolution';
import { describeEditorialTranslation, validateTranscriptDraft, type TranscriptDraft, type TranslationDraft } from './language-content';

export interface EditorialLanguageDraft {
  base: string;
  stations: {
    id: string;
    title: string;
    subtitle: string;
    description: string;
    sector: string;
    translations?: Partial<Record<SupportedLanguage, TranslationDraft>>;
    transcripts?: Partial<Record<SupportedLanguage, TranscriptDraft & { review: 'draft' | 'review' | 'validated' }>>;
    approvedTranscripts?: Partial<Record<SupportedLanguage, TranscriptDraft & { review: 'validated' }>>;
  }[];
}

type ResolveAudio = (id: string, language: SupportedLanguage) => TranscriptAudioResource | undefined;

export function reviewCandidateLanguages(draft: EditorialLanguageDraft, resolveAudio: ResolveAudio) {
  const translations: Partial<Record<SupportedLanguage, Record<string, TranslationDraft['fields']>>> = {};
  const transcripts: Partial<Record<SupportedLanguage, Record<string, TranscriptRecord>>> = {};
  const errors: string[] = [];
  const warnings: string[] = [];
  for (const station of draft.stations) {
    for (const value of Object.values(station.translations ?? {})) {
      const label = `Station ${station.id} · ${value.language.toUpperCase()}`;
      const { complete } = describeEditorialTranslation({ id: station.id, language: value.language, reference: station, unofficial: true }, value);
      if (value.status !== 'validated') warnings.push(`${label} : traduction en attente de validation, absente de la version.`);
      else if (!complete) errors.push(`${label} : la traduction validée présente des champs manquants.`);
      else (translations[value.language] ??= {})[station.id] = value.fields;
    }
    for (const proposal of Object.values(station.transcripts ?? {})) {
      const { language } = proposal;
      const label = `Station ${station.id} · ${language.toUpperCase()}`;
      const audio = resolveAudio(station.id, language);
      const prior = station.approvedTranscripts?.[language];
      const value = proposal.review === 'validated' ? proposal : prior?.audioSha256 === audio?.sha256 ? prior : undefined;
      if (proposal.review !== 'validated') {
        warnings.push(`${label} : la proposition attend une relecture${value ? ', transcription validée conservée' : ''}.`);
      }
      if (!value) continue;
      const checked = audio && validateTranscriptDraft(value, { audio, corpusRevision: draft.base });
      if (!audio || !checked?.preview || checked.issues.length) {
        errors.push(`${label} : transcription incompatible avec le corpus, le MP3 ou ses limites temporelles.`);
        continue;
      }
      const { segments, untimedPhrases, referenceOnlyParagraphs } = value;
      (transcripts[value.language] ??= {})[station.id] = {
        id: station.id, language: value.language, audioSha256: value.audioSha256, durationSeconds: audio.durationSeconds,
        status: segments.length ? 'aligned' : 'reference-only',
        provenance: { source: 'Atelier éditorial', verification: 'editorial-review', humanListeningReviewed: true, issues: [] },
        segments, untimedPhrases: segments.length ? untimedPhrases : undefined,
        referenceOnlyParagraphs: segments.length ? referenceOnlyParagraphs : [...(untimedPhrases ?? []).map(({ text }) => text), ...referenceOnlyParagraphs],
      };
    }
  }
  return { translations, transcripts, errors, warnings };
}

export function candidateLanguagePlugin(root: string, draft: EditorialLanguageDraft, resolveAudio: ResolveAudio): Plugin {
  const { translations, transcripts, errors } = reviewCandidateLanguages(draft, resolveAudio);
  if (errors.length) throw new Error(errors.join(' '));
  const target = normalizePath(resolve(root, 'src/data/editorialContent.ts'));
  return {
    name: 'audioguide-candidate-languages',
    enforce: 'pre',
    transform(source, id) {
      if (normalizePath(id) !== target) return;
      const emptyTranslations = 'editorialTranslations: EditorialTranslations = {};';
      const emptyTranscripts = 'editorialTranscripts: TranscriptRegistry = {};';
      if (!source.includes(emptyTranslations) || !source.includes(emptyTranscripts)) throw new Error('Le contrat de compilation des contenus éditoriaux a changé.');
      return source.replace(emptyTranslations, () => `editorialTranslations: EditorialTranslations = ${JSON.stringify(translations)};`)
        .replace(emptyTranscripts, () => `editorialTranscripts: TranscriptRegistry = ${JSON.stringify(transcripts)};`);
    },
  };
}
