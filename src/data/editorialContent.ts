import type { SupportedLanguage } from '../i18n/translations';
import type { TranscriptRegistry } from './transcriptResolution';

export type EditorialStationField = 'title' | 'subtitle' | 'description' | 'sector';
type LocalizedFields = Partial<Record<EditorialStationField, string>>;
type EditorialTranslations = Partial<Record<SupportedLanguage, Record<string, LocalizedFields>>>;

// Only the isolated editorial builder supplies approved publishable content.
export const editorialTranslations: EditorialTranslations = {};
export const editorialTranscripts: TranscriptRegistry = {};

export function editorialStationField(id: string, language: SupportedLanguage, field: EditorialStationField) {
  return editorialTranslations[language]?.[id]?.[field];
}
