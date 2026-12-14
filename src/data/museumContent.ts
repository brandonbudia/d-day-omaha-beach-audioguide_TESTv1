import type { SupportedLanguage } from '../i18n/translations';

export type MuseumText = Partial<Record<
  'name' | 'welcomeTitle' | 'welcomeText' | 'startLabel' | 'resumeLabel' | 'heroAlt' | 'presentationAlt' | 'footerAlt' |
  'hours' | 'address' | 'contact' | 'practical' | 'instructions' | 'announcement' |
  'closure' | 'legal' | 'privacy' | 'footer', string
>>;
export type MuseumImageSlot = 'logo' | 'hero' | 'presentation' | 'footer';

export interface PublishedMuseumSettings {
  locales?: Partial<Record<SupportedLanguage, MuseumText>>;
  colors?: Partial<Record<'primary' | 'secondary', string>>;
  links?: Partial<Record<'website' | 'facebook' | 'instagram' | 'other', string>>;
  media?: Partial<Record<MuseumImageSlot, { url: string; credit: string }>>;
}

export const museumSettings: PublishedMuseumSettings = {};

export function museumText(language: SupportedLanguage): MuseumText {
  return museumSettings.locales?.[language] ?? {};
}

export function museumInk(background: string): '#000000' | '#FFFFFF' {
  const channels = [1, 3, 5].map((start) => {
    const channel = parseInt(background.slice(start, start + 2), 16) / 255;
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  const luminance = 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
  return (luminance + 0.05) / 0.05 >= 1.05 / (luminance + 0.05) ? '#000000' : '#FFFFFF';
}
