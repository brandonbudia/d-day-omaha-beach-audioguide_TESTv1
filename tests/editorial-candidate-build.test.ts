import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { getMediaResource } from '../src/data/mediaCatalog';
import { resolveTranscript } from '../src/data/transcripts';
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

function silentMp3(frames: number) {
  const frame = Buffer.alloc(417);
  frame.set([0xff, 0xfb, 0x90, 0x64]);
  return Buffer.concat(Array.from({ length: frames }, () => frame));
}

test('audio with a valid digest but truncated frames fails before building', async () => {
  const directory = await mkdtemp(join(await realpath(tmpdir()), 'dday-candidate-test-'));
  try {
    const draft = createDraft(editorialCatalog);
    const invalid = silentMp3(5).subarray(0, -1);
    const input = join(directory, 'import.mp3');
    await writeFile(input, invalid);
    draft.stations[0].media.push({ kind: 'audio', language: 'fr', name: 'import.mp3', mime: 'audio/mpeg',
      sha256: sha256(invalid), bytes: invalid.length, credit: '' });
    await assert.rejects(() => buildEditorialCandidate({ draft, outputDirectory: join(directory, 'candidate'), mediaPath: async () => input }), /trames tronquées/);
    assert.deepEqual(await readdir(directory), ['import.mp3']);
  } finally {
    const owned = await realpath(directory);
    assert.equal(dirname(owned), await realpath(tmpdir()));
    assert(basename(owned).startsWith('dday-candidate-test-'));
    await rm(owned, { recursive: true, maxRetries: 3 });
  }
});

test('real Vite packages a decoded audio replacement and a new track, keeps prior bytes and drops incompatible timing', { skip: process.platform !== 'win32' }, async () => {
  const parent = await realpath(tmpdir());
  const directory = await mkdtemp(join(parent, 'dday-candidate-test-'));
  try {
    const outputDirectory = join(directory, 'candidate');
    const previousOutputDirectory = join(directory, 'previous');
    const historical = silentMp3(10);
    const historicalDigest = sha256(historical);
    const historyDirectory = join(previousOutputDirectory, 'audio/fr', historicalDigest);
    await mkdir(historyDirectory, { recursive: true });
    await writeFile(join(historyDirectory, 'stop-10.mp3'), historical);
    const input = silentMp3(8);
    const hash = sha256(input);
    const inputPath = join(directory, 'import.mp3');
    await writeFile(inputPath, input);
    const draft = createDraft(editorialCatalog);
    const proposal = { kind: 'audio', language: 'fr', name: 'import.mp3', mime: 'audio/mpeg', sha256: hash, bytes: input.length, credit: 'Fixture locale' };
    draft.stations.find(({ id }: { id: string }) => id === '10')!.media.push(proposal);
    draft.stations.push({ id: '23', title: 'Station audio de test', subtitle: '', description: '', sector: 'Essai', archived: false,
      media: [proposal], studio: { audio: { fr: { sha256: hash, origin: 'generated', textSha256: 'a'.repeat(64),
        voice: 'F1', engine: 'test', durationSeconds: .2 } } } });

    const candidate = await buildEditorialCandidate({ outputDirectory, previousOutputDirectory, draft, mediaPath: async () => inputPath, fixtureAudio: ['fr/10'] });
    const original = getMediaResource('10', 'fr');
    for (const track of candidate.audio) {
      assert.equal(track.status, 'ready');
      assert.equal(track.url, `/audio/fr/${hash}/stop-${track.id}.mp3`);
      assert.equal(track.sha256, hash);
      assert.ok(track.durationSeconds > .15 && track.durationSeconds < .25);
      assert.deepEqual(await readFile(join(outputDirectory, track.url.slice(1))), input);
    }
    const replaced = candidate.audio.find(({ id }) => id === '10')!;
    assert.equal(candidate.audio.find(({ id }) => id === '23')?.reason, 'editorial-synthetic-narration');
    assert.equal(replaced.reason, 'editorial-media-verified');
    assert.equal(replaced.previousSha256, original.sha256);
    assert.equal(resolveTranscript('10', 'fr', original).mode, 'synchronized');
    assert.equal(resolveTranscript('10', 'fr', replaced).reason, 'audio-hash-mismatch');
    assert.equal(resolveTranscript('10', 'fr', replaced).mode, 'static');
    assert.equal(sha256(await readFile(join(outputDirectory, 'audio/fr/stop-10.mp3'))), original.sha256);
    assert.deepEqual(await readFile(join(outputDirectory, 'audio/fr', historicalDigest, 'stop-10.mp3')), historical);
    assert.deepEqual(candidate.addedIds, ['23']);
    const assets = (await readdir(join(outputDirectory, 'assets'))).filter((name) => name.endsWith('.js'));
    const scripts = (await Promise.all(assets.map((name) => readFile(join(outputDirectory, 'assets', name), 'utf8')))).join('\n');
    assert(scripts.includes(replaced.url));
    assert(scripts.includes(`/audio/fr/${hash}/stop-23.mp3`));
    assert.match(await readFile(join(outputDirectory, 'sw.js'), 'utf8'), /dday-verified-media-v1/);
    assert.equal(sha256(await readFile(new URL('../public/audio/fr/stop-10.mp3', import.meta.url))), original.sha256);
  } finally {
    const owned = await realpath(directory);
    assert.equal(dirname(owned), parent);
    assert(basename(owned).startsWith('dday-candidate-test-'));
    await rm(owned, { recursive: true, maxRetries: 3 });
  }
});
