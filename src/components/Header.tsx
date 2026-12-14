import React from 'react';
import { Contrast, Moon, Sun, Type } from 'lucide-react';
import { t } from '../i18n/translations';
import { visualLabel } from '../i18n/visualLabels';
import { audioPlayer } from '../audio/audioStore';
import { useInterfacePreferences } from '../hooks/useInterfacePreferences';
import { BrandLogo } from './BrandLogo';
import { EditorialSignIn } from './EditorialSignIn';
import { museumSettings } from '../data/museumContent';

interface HeaderProps {
  title: string;
  onGoHome?: () => void;
}

export const Header: React.FC<HeaderProps> = ({ title, onGoHome }) => {
  const { preferences, toggle } = useInterfacePreferences();
  const isHighContrast = preferences.highContrast;
  const isLargeText = preferences.largeText;
  const [isLightMode, setIsLightMode] = React.useState(() => {
    try {
      const savedTheme = window.localStorage.getItem('dday-theme');
      if (savedTheme === 'light' || savedTheme === 'dark') return savedTheme === 'light';
    } catch {
      // Keep the document theme when storage is unavailable.
    }
    return document.documentElement.classList.contains('light-mode');
  });
  const currentLang = audioPlayer.getState().language;

  React.useEffect(() => {
    document.documentElement.classList.toggle('high-contrast', isHighContrast);
    document.documentElement.classList.toggle('sun-mode', isHighContrast);
    document.documentElement.classList.toggle('large-text', isLargeText);
  }, [isHighContrast, isLargeText]);

  React.useEffect(() => {
    document.documentElement.classList.toggle('light-mode', isLightMode);
    document.body.classList.toggle('light-mode', isLightMode);
    document.documentElement.dataset.theme = isLightMode ? 'light' : 'dark';
    document.body.dataset.theme = isLightMode ? 'light' : 'dark';
  }, [isLightMode]);

  const toggleTheme = () => {
    const next = !isLightMode;
    setIsLightMode(next);
    try { window.localStorage.setItem('dday-theme', next ? 'light' : 'dark'); } catch {
      // Theme changes remain available for this session.
    }
  };

  return (
    <header className="museum-header fixed top-0 inset-x-0 z-50 pt-safe">
      <div className="museum-header-inner">
        <a
          className="museum-home-link"
          href="/"
          aria-label={visualLabel(currentLang, 'home')}
          onClick={(event) => {
            if (onGoHome && !event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey) {
              event.preventDefault();
              onGoHome();
            }
          }}
        >
          {museumSettings.media?.logo ? (
            <img className="museum-custom-logo" src={museumSettings.media.logo.url} alt="" width="44" height="44" />
          ) : <BrandLogo wordmark />}
        </a>
        <h1 className="museum-header-title">{title}</h1>
        <div className="museum-header-controls">
          <button type="button" onClick={toggleTheme} className="museum-icon-button" aria-label={t(isLightMode ? 'theme_switch_to_dark' : 'theme_switch_to_light', currentLang)} title={t(isLightMode ? 'theme_switch_to_dark' : 'theme_switch_to_light', currentLang)} aria-pressed={isLightMode}>
            {isLightMode ? <Sun size={21} aria-hidden="true" /> : <Moon size={21} aria-hidden="true" />}
          </button>
          <button type="button" onClick={() => toggle('highContrast')} className="museum-icon-button" aria-label={t('contrast_mode', currentLang)} title={t('contrast_mode', currentLang)} aria-pressed={isHighContrast}>
            <Contrast size={21} aria-hidden="true" />
          </button>
          <button type="button" onClick={() => toggle('largeText')} className="museum-icon-button" aria-label={t('font_size', currentLang)} title={t('font_size', currentLang)} aria-pressed={isLargeText}>
            <Type size={21} aria-hidden="true" />
          </button>
          <EditorialSignIn language={currentLang} />
        </div>
      </div>
    </header>
  );
};
