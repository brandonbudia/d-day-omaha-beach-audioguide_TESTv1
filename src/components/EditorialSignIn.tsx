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

export function editorialDemoDestination(pageOrigin: string, configured: string | null | undefined) {
  if (!configured || !/^http:\/\/localhost:[1-9]\d*$/.test(pageOrigin)) return;
  try {
    const url = new URL(configured);
    if (url.protocol === 'http:' && url.host === `127.0.0.1:${url.port}` && url.port && url.pathname === '/connexion' &&
        !url.username && !url.password && !url.search && !url.hash) return url.href;
  } catch { /* The local preview must supply a valid loopback address. */ }
}

export function EditorialSignIn({ language }: { language: SupportedLanguage }) {
  const demo = typeof document === 'undefined' ? undefined
    : editorialDemoDestination(window.location.origin, document.querySelector('meta[name="dday-editorial-demo"]')?.getAttribute('content'));
  const url = demo ?? editorialSignInDestination(import.meta.env?.VITE_EDITORIAL_AUTH_READY, import.meta.env?.VITE_EDITORIAL_SIGN_IN_URL);
  if (!url) return null;
  return <a className="museum-editorial-sign-in" href={url} rel="noreferrer">{experienceText('editorialSignIn', language)}</a>;
}
