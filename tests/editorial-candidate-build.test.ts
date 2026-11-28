import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, realpath, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { getMediaResource } from '../src/data/mediaCatalog';
import { buildEditorialCandidate } from '../tools/editorial/candidate-build';
import { createDraft } from '../tools/editorial/draft.mjs';
import { editorialCatalog } from '../tools/editorial/catalogue';

const coverSource = fileURLToPath(new URL('../public/icons/audioguide-192.png', import.meta.url));
const stationSource = new URL('../src/data/stops.ts', import.meta.url);
const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

test('real Vite builds a candidate with a reordered itinerary and retained archive identities', async () => {
  const parent = await realpath(tmpdir());
  const directory = await mkdtemp(join(parent, 'dday-candidate-test-'));
  try {
    const outputDirectory = join(directory, 'candidate');
    const source = await readFile(stationSource);
    const coverBytes = await readFile(coverSource);
    const coverHash = sha256(coverBytes);
    const draft = createDraft(editorialCatalog);
    const archived = draft.stations.find(({ id }: { id: string }) => id === '10')!;
    archived.archived = true;
    draft.stations[0].title = 'Témoin éditorial — nouvelle présentation';
    draft.stations.unshift({ id: '23', title: 'Station locale ajoutée', subtitle: '', description: 'Récit de test.', sector: 'Essai', archived: false,
      media: [{ kind: 'image', language: null, mime: 'image/png', name: 'couverture.png', bytes: coverBytes.length, sha256: coverHash, credit: 'Fixture locale' }] });
    const candidate = await buildEditorialCandidate({ outputDirectory, draft, mediaPath: async () => coverSource, fixtureAudio: ['fr/10'] });
    assert.equal(candidate.activeIds[0], '23');
    assert(!candidate.activeIds.includes('10'));
    assert.deepEqual(candidate.archivedIds, ['10']);
    assert.deepEqual(candidate.addedIds, ['23']);
    assert.deepEqual(await readFile(stationSource), source);

    const cover = candidate.covers[0];
    assert.equal(cover.url, `/images/editorial/${coverHash}.png`);
    assert.equal(sha256(await readFile(join(outputDirectory, cover.url.slice(1)))), coverHash);
    const worker = await readFile(join(outputDirectory, 'sw.js'), 'utf8');
    assert(worker.includes(cover.url.slice(1)));
    assert.match(await readFile(join(outputDirectory, 'index.html'), 'utf8'), /dday-offline-shell-revision/);
    assert.equal(JSON.parse(await readFile(join(outputDirectory, 'manifest.json'), 'utf8')).scope, '/');
    const scripts = (await readdir(join(outputDirectory, 'assets'))).filter((file) => file.endsWith('.js'));
    const code = (await Promise.all(scripts.map((file) => readFile(join(outputDirectory, 'assets', file), 'utf8')))).join('\n');
    assert.match(code, /Station locale ajoutée/);
    assert.match(code, /Témoin éditorial — nouvelle présentation/);
    assert.match(code, /Fixture locale/);
    assert.deepEqual(await readdir(join(outputDirectory, 'audio')), ['fr']);
    assert.deepEqual(await readdir(join(outputDirectory, 'audio/fr')), ['stop-10.mp3']);
    assert.equal(await stat(join(outputDirectory, 'audio/fr/stop-10.mp3')).then((file) => file.size), getMediaResource('10', 'fr').bytes);
  } finally {
    const owned = await realpath(directory);
    assert.equal(dirname(owned), parent);
    assert(basename(owned).startsWith('dday-candidate-test-'));
    await rm(owned, { recursive: true, maxRetries: 3 });
  }
});

test('audio replacements without independent duration proof fail before building', async () => {
  const draft = createDraft(editorialCatalog);
  const audio = getMediaResource('01', 'fr');
  draft.stations[0].media.push({ kind: 'audio', language: 'fr', name: 'original.mp3', mime: 'audio/mpeg',
    sha256: audio.sha256, bytes: audio.bytes, credit: '' });
  await assert.rejects(() => buildEditorialCandidate({ draft, outputDirectory: tmpdir(), mediaPath: async () => assert.fail('Audio should be rejected before reading files') }),
    /remplacement audio exige une durée indépendante/);
});
