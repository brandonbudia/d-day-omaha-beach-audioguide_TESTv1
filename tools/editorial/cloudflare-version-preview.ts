import { buildId } from './cloudflare-build-jobs';

const visitorHostname = 'dday-audioguide-testv1.brandonbudia19.workers.dev';
const accessOrigin = 'https://soft-frost-d63d.cloudflareaccess.com';

export function versionPreviewUrl(version: string) {
  if (!buildId.test(version)) throw new Error('Invalid TESTv1 version');
  return `https://${version.slice(0, 8)}-${visitorHostname}/`;
}

export async function verifiesPrivateVersion(version: string, transport: typeof fetch = fetch) {
  const url = versionPreviewUrl(version);
  const response = await transport(url, { method: 'HEAD', redirect: 'manual', signal: AbortSignal.timeout(8000) });
  const location = response.headers.get('Location');
  if (response.status !== 302 || !location) return false;
  const target = new URL(location, url);
  return target.origin === accessOrigin && target.pathname.startsWith('/cdn-cgi/access/login/');
}
