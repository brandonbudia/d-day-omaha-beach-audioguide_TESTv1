import { createSupabaseEditorial } from './supabase';

export function remoteEditorialConfig(env: NodeJS.ProcessEnv) {
  const required = (key: string) => {
    const value = env[key]?.trim();
    if (!value) throw new Error(`Configuration manquante : ${key}`);
    return value;
  };
  const config = {
    url: required('DDAY_SUPABASE_URL'),
    publishableKey: required('DDAY_SUPABASE_PUBLISHABLE_KEY'),
    secretKey: required('DDAY_SUPABASE_SECRET_KEY'),
    workspaceId: required('DDAY_SUPABASE_WORKSPACE'),
  };
  const origin = required('DDAY_EDITORIAL_ORIGIN');
  const backend = createSupabaseEditorial(config);
  return {
    identity: { url: config.url, publishableKey: config.publishableKey, workspaceId: config.workspaceId, origin, resolveToken: backend.resolveToken },
    workspace: backend.workspace,
    previewOrigin: env.DDAY_EDITORIAL_PREVIEW_ORIGIN?.trim() || undefined,
  };
}
