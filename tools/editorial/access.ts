import type { IncomingMessage } from 'node:http';

export interface EditorialSession {
  subject: string;
  workspace: string;
  role?: 'editor' | 'administrator';
  expiresAt: number;
  revoked?: boolean;
}

export type ResolveEditorialSession = (request: IncomingMessage) => Promise<EditorialSession | null>;

export function editorialPermission(session: EditorialSession | null, action: 'edit' | 'activate', workspace: string, now = Date.now()) {
  if (!session?.subject || !Number.isFinite(session.expiresAt) || session.expiresAt <= now || session.revoked) return 401;
  if (session.workspace !== workspace) return 403;
  if (session.role === 'administrator' || (session.role === 'editor' && action === 'edit')) return 200;
  return 403;
}
