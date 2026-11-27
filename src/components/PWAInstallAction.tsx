import { Download } from 'lucide-react';
import type { PWAInstallation } from '../hooks/usePWAInstall';
import { t, type SupportedLanguage } from '../i18n/translations';

interface PWAInstallActionProps {
  installation: PWAInstallation;
  language: SupportedLanguage;
  onOpenGuide: () => void;
}

export function PWAInstallAction({ installation, language, onOpenGuide }: PWAInstallActionProps) {
  const { isInstallable, isInstalled, isIOS, install } = installation;
  if (isInstalled || (!isInstallable && !isIOS)) return null;

  return <button type="button" className="museum-button-secondary museum-install-action w-full"
    aria-haspopup={isInstallable ? undefined : 'dialog'}
    onClick={isInstallable ? () => { void install(); } : onOpenGuide}>
    <Download size={21} aria-hidden="true" />{t('pwa_install_btn', language)}
  </button>;
}
