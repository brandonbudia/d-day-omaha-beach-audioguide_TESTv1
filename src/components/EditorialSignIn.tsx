import React from 'react';
import { experienceText } from '../i18n/experienceLabels';
import type { SupportedLanguage } from '../i18n/translations';

export function editorialSignInDestination(enabled: unknown, configured: unknown) {
  if (enabled !== 'true' || typeof configured !== 'string') return;
  try {
    const url = new URL(configured);
    if (url.protocol === 'https:' && url.hostname && !url.username && !url.password && !url.search && !url.hash) return url.href;
  } catch { /* An invalid or incomplete configuration leaves the entry hidden. */ }
}

export function EditorialSignIn({ language }: { language: SupportedLanguage }) {
  const url = editorialSignInDestination(import.meta.env?.VITE_EDITORIAL_AUTH_READY, import.meta.env?.VITE_EDITORIAL_SIGN_IN_URL);
  if (!url) return null;
  return <a className="museum-editorial-sign-in" href={url} rel="noreferrer">{experienceText('editorialSignIn', language)}</a>;
}
