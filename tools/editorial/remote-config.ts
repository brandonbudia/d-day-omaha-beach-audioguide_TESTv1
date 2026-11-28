import { createSupabaseEditorial } from './supabase';
import { join } from 'node:path';
import { createRemotePublication, createSupabasePublicationStore, createVercelPublicationProvider } from './remote-publication';
import { createVercelStaging, type PublicationFiles } from './vercel-staging';

export function remoteEditorialConfig(env: NodeJS.ProcessEnv, workspaceDirectory: string) {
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
  const previewOrigin = env.DDAY_EDITORIAL_PREVIEW_ORIGIN?.trim() || undefined;
  const publicConfig = env.DDAY_EDITORIAL_PUBLICATION_ENABLED === 'true' ? {
    projectId: required('DDAY_VERCEL_PROJECT_ID'), projectName: required('DDAY_VERCEL_PROJECT_NAME'),
    teamId: env.DDAY_VERCEL_TEAM_ID?.trim() || undefined, token: required('DDAY_VERCEL_TOKEN'),
    publicOrigin: required('DDAY_VERCEL_PUBLIC_ORIGIN'), previewProtectionSecret: required('DDAY_VERCEL_PREVIEW_PROTECTION'),
    baselineDeploymentId: env.DDAY_VERCEL_BASELINE_DEPLOYMENT_ID?.trim() || undefined,
  } : null;
  if (publicConfig && (!previewOrigin || !workspaceDirectory || [origin, previewOrigin].some((privateOrigin) =>
    new URL(privateOrigin).hostname === new URL(publicConfig.publicOrigin).hostname))) throw new Error('Origines de publication non isolées.');
  return {
    identity: { url: config.url, publishableKey: config.publishableKey, workspaceId: config.workspaceId, origin, resolveToken: backend.resolveToken },
    workspace: backend.workspace,
    previewOrigin,
    visitorOrigin: env.DDAY_EDITORIAL_VISITOR_ORIGIN?.trim() || undefined,
    configurePublication: publicConfig ? (readRelease: (id: string) => Promise<PublicationFiles>) => {
      const staging = createVercelStaging({ ...publicConfig, readRelease, journalDirectory: join(workspaceDirectory, 'vercel-intents') });
      return createRemotePublication({
        workspace: config.workspaceId, canActivate: backend.canPublish, buildLeaseMs: 20 * 60_000,
        store: createSupabasePublicationStore({ origin: config.url, workspace: config.workspaceId, serviceKey: config.secretKey }),
        provider: createVercelPublicationProvider({ ...publicConfig, activationEnabled: true, resolveDeployment: staging.prepare, verifyArtifact: staging.verifyArtifact }),
      });
    } : undefined,
  };
}
