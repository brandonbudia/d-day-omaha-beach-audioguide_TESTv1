import { spawn } from 'node:child_process';
import { mkdtemp, readdir, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { startEditorialPreview, startEditorialServer } from './serve';
import type { CandidateBuilder } from './releases';

const project = fileURLToPath(new URL('../../', import.meta.url));

async function visitorFiles(root: string, prefix = ''): Promise<string[]> {
  const entries = await readdir(join(root, prefix), { withFileTypes: true });
  const files = await Promise.all(entries.map(async (entry) => {
    const path = `${prefix}${entry.name}`;
    if (entry.isDirectory()) return visitorFiles(root, `${path}/`);
    return entry.isFile() ? [path] : [];
  }));
  return files.flat();
}

async function openVisitor(origin: string) {
  if (process.platform !== 'win32') throw new Error('Ouverture automatique réservée au lanceur Windows.');
  const command = join(process.env.SystemRoot ?? 'C:\\Windows', 'explorer.exe');
  await new Promise<void>((done, fail) => {
    const child = spawn(command, [`${origin}/`], { detached: true, stdio: 'ignore', windowsHide: true });
    child.once('error', fail);
    child.once('spawn', () => { child.unref(); done(); });
  });
}

export async function startEditorialDemo({ publicRoot, visitorPort = 44208, editorPort = 44209, build, open = false }: {
  publicRoot?: string;
  visitorPort?: number;
  editorPort?: number;
  build?: CandidateBuilder;
  open?: boolean;
} = {}) {
  if (process.env.NODE_ENV !== 'development') throw new Error('La démonstration est réservée au mode développement.');
  const scratch = await mkdtemp(join(await realpath(tmpdir()), 'dday-editorial-demo-'));
  const bundled = publicRoot ? await realpath(publicRoot) : join(scratch, 'visiteurs');
  if (!publicRoot) {
    // Keep temp output and the demonstration workspace separate from the repository.
    const { build: viteBuild } = await import('vite');
    await viteBuild({ root: project, configLoader: 'runner', logLevel: 'warn', build: { outDir: bundled, emptyOutDir: false } });
  }
  const files = await visitorFiles(bundled);
  if (!files.includes('index.html') || !files.includes('sw.js') || !files.includes('manifest.json')) throw new Error('L’audioguide isolé est incomplet.');
  let signIn: string | undefined;
  const visitors = await startEditorialPreview(bundled, files, { port: visitorPort, signIn: () => signIn });
  let editorial: Awaited<ReturnType<typeof startEditorialServer>> | undefined;
  try {
    editorial = await startEditorialServer(editorPort, { workspaceDirectory: join(scratch, 'brouillons'), demo: { visitorOrigin: visitors.origin }, build });
    signIn = `${editorial.origin}/connexion`;
    if (open) await openVisitor(visitors.origin);
    return {
      publicOrigin: visitors.origin,
      editorialOrigin: editorial.origin,
      async close() { await Promise.all([visitors.close(), editorial?.close()]); },
    };
  } catch (error) {
    await Promise.allSettled([visitors.close(), editorial?.close()]);
    throw error;
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const args = process.argv.slice(2);
  if (args.length > 1 || args.some((arg) => arg !== '--open')) throw new Error('Seule l’option --open est disponible.');
  const demo = await startEditorialDemo({ open: args[0] === '--open' });
  const stop = () => { void demo.close().catch(() => { process.exitCode = 1; }); };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  process.stdout.write(`Démonstration locale : ${demo.publicOrigin}/\n`);
}
