import assert from 'node:assert/strict';
import { File } from 'node:buffer';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { createEditorialWorkspace, EditorialDraftConflict, EditorialWorkspaceBusy } from '../tools/editorial/workspace';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jcYsAAAAASUVORK5CYII=', 'base64');
const frame = Buffer.alloc(417);
Buffer.from([0xff, 0xfb, 0x90, 0x64]).copy(frame);
const mp3 = Buffer.concat([frame, frame]);
const draftA = { version: 1, stations: [{ id: '01', title: 'Première révision' }] };
const draftB = { version: 1, stations: [{ id: '01', title: 'Deuxième révision' }] };
const sha256 = (body: Buffer) => createHash('sha256').update(body).digest('hex');

async function temporaryWorkspace(context: TestContext) {
  const parent = await realpath(tmpdir());
  const directory = await mkdtemp(join(parent, 'dday-editorial-workspace-'));
  context.after(async () => {
    const target = await realpath(directory);
    assert.equal(dirname(target), parent);
    assert.match(basename(target), /^dday-editorial-workspace-[a-z\d]+$/i);
    await rm(target, { recursive: true });
  });
  return directory;
}

test('an editorial draft survives reopening and keeps a separate revision from its catalogue constraints', async (context) => {
  const directory = await temporaryWorkspace(context);
  const first = await createEditorialWorkspace(directory);
  assert.deepEqual(await first.readDraft(), { revision: null, draft: null });

  const { revision } = await first.saveDraft(draftA, null);
  assert.match(revision, /^[a-f0-9]{64}$/);
  const reopened = await createEditorialWorkspace(directory);
  assert.deepEqual(await reopened.readDraft(), { revision, draft: draftA });
  assert.equal(sha256(await readFile(join(directory, 'draft.json'))), revision);
  assert.deepEqual((await readdir(directory)).sort(), ['draft.json', 'media']);
});

test('separate workspace handles compare and exchange without silently overwriting a newer draft', async (context) => {
  const directory = await temporaryWorkspace(context);
  const first = await createEditorialWorkspace(directory);
  const second = await createEditorialWorkspace(directory);
  const before = await first.saveDraft(draftA, null);

  const alternatives = [draftB, { ...draftB, stations: [{ id: '01', title: 'Une autre rédaction' }] }];
  const results = await Promise.allSettled([first.saveDraft(alternatives[0], before.revision), second.saveDraft(alternatives[1], before.revision)]);
  const winnerIndex = results.findIndex((item) => item.status === 'fulfilled');
  assert.notEqual(winnerIndex, -1);
  const winner = results[winnerIndex];
  const loser = results[1 - winnerIndex];
  assert.equal(winner.status, 'fulfilled');
  assert.equal(loser.status, 'rejected');
  if (winner.status !== 'fulfilled' || loser.status !== 'rejected') assert.fail('Expected one successful draft write and one conflict.');
  assert(loser.reason instanceof EditorialDraftConflict);
  assert.equal(loser.reason.currentRevision, winner.value.revision);
  assert.deepEqual(await second.readDraft(), { revision: winner.value.revision, draft: alternatives[winnerIndex] });

  const restored = await second.saveDraft(draftA, winner.value.revision);
  assert.notEqual(restored.revision, before.revision);
  await assert.rejects(first.saveDraft(draftB, before.revision), { name: 'EditorialDraftConflict', currentRevision: restored.revision });
  assert.deepEqual(await first.readDraft(), { ...restored, draft: draftA });
});

test('polling during saves observes intact revisions, including after a lost acknowledgement and reopening', async (context) => {
  const directory = await temporaryWorkspace(context);
  const writer = await createEditorialWorkspace(directory);
  const reader = await createEditorialWorkspace(directory);
  const previous = await writer.saveDraft(draftA, null);
  // Alternate larger and smaller snapshots to exercise the complete replacement path.
  const versions = [draftA, ...Array.from({ length: 20 }, (_, sequence) => ({
    ...draftB, stations: [{ id: '01', title: `Rédaction ${sequence}`, text: 'a'.repeat(sequence % 2 ? 750_000 : 75) }],
  }))];
  const committed = new Map<string, unknown>([[previous.revision, draftA]]);
  const observed: Awaited<ReturnType<typeof reader.readDraft>>[] = [];
  let writing = true;
  const polling = Promise.all(Array.from({ length: 4 }, async () => {
    while (writing && observed.length < 200) observed.push(await reader.readDraft());
  }));
  let revision = previous.revision;
  let lastAcknowledged = revision;
  async function saveVersions() {
    try {
      for (const draft of versions.slice(1)) {
        lastAcknowledged = revision;
        ({ revision } = await writer.saveDraft(draft, revision));
        committed.set(revision, draft);
      }
    } finally {
      writing = false;
    }
  }
  const results = await Promise.allSettled([saveVersions(), polling]);
  for (const result of results) if (result.status === 'rejected') throw result.reason;
  assert(observed.length >= 4);
  for (const snapshot of observed) {
    assert(snapshot.revision !== null && committed.has(snapshot.revision));
    assert.deepEqual(snapshot.draft, committed.get(snapshot.revision));
  }
  const reopened = await createEditorialWorkspace(directory);
  // A client that missed a successful response must resolve a conflict, not overwrite the committed draft.
  await assert.rejects(reopened.saveDraft(versions.at(-1), lastAcknowledged), { name: 'EditorialDraftConflict', currentRevision: revision });
  assert.deepEqual(await reopened.readDraft(), { revision, draft: versions.at(-1) });
  assert.deepEqual((await readdir(directory)).sort(), ['draft.json', 'media']);
});

test('invalid JSON, stored corruption and an occupied workspace do not rewrite the saved draft', async (context) => {
  const directory = await temporaryWorkspace(context);
  const workspace = await createEditorialWorkspace(directory);
  await assert.rejects(workspace.saveDraft([], null), /Format de brouillon/);
  await assert.rejects(workspace.saveDraft(draftA, 'bad-revision'), /Révision du brouillon/);
  await assert.rejects(workspace.saveDraft({ content: 'x'.repeat(1024 ** 2) }, null), /1 Mio/);
  assert.deepEqual(await workspace.readDraft(), { revision: null, draft: null });

  const saved = await workspace.saveDraft(draftA, null);
  await writeFile(join(directory, '.draft.lock'), 'another writer', { flag: 'wx' });
  await assert.rejects(workspace.saveDraft(draftB, saved.revision), EditorialWorkspaceBusy);
  assert.deepEqual(await workspace.readDraft(), { ...saved, draft: draftA });
  assert.equal(await readFile(join(directory, '.draft.lock'), 'utf8'), 'another writer');

  const invalid = await temporaryWorkspace(context);
  const invalidWorkspace = await createEditorialWorkspace(invalid);
  await writeFile(join(invalid, 'draft.json'), '{unterminated');
  await assert.rejects(invalidWorkspace.readDraft(), /brouillon reconnu/);
  await assert.rejects(invalidWorkspace.saveDraft(draftB, null), /brouillon reconnu/);
  assert.equal(await readFile(join(invalid, 'draft.json'), 'utf8'), '{unterminated');
});

test('the workspace path cannot select the checkout or a redirected media directory', async (context) => {
  await assert.rejects(createEditorialWorkspace(join(process.cwd(), 'public', 'editorial-drafts')), /en dehors du dépôt/);
  const directory = await temporaryWorkspace(context);
  const invalid = join(directory, 'invalid');
  await mkdir(invalid);
  await writeFile(join(invalid, 'media'), 'not a directory');
  await assert.rejects(createEditorialWorkspace(invalid), /redirigé/);

  await context.test('a media junction is refused when the environment permits creating it', async (subtest) => {
    const displaced = join(directory, 'displaced');
    const workspace = join(directory, 'workspace');
    await mkdir(displaced);
    await mkdir(workspace);
    try { await symlink(displaced, join(workspace, 'media'), 'junction'); }
    catch (error) {
      if (error instanceof Error && 'code' in error && (error.code === 'EPERM' || error.code === 'EACCES')) {
        subtest.skip('La création d’une jonction est interdite dans cet environnement.');
        return;
      }
      throw error;
    }
    await assert.rejects(createEditorialWorkspace(workspace), /redirigé/);
    assert.deepEqual(await readdir(displaced), []);
  });
});

test('media storage reuses inspection and preserves both immutable versions independently', async (context) => {
  const directory = await temporaryWorkspace(context);
  const workspace = await createEditorialWorkspace(directory);
  const reopened = await createEditorialWorkspace(directory);
  const image = await workspace.saveMedia(new File([png], 'Figure.PNG', { type: 'application/octet-stream' }), 'image');
  assert.deepEqual(image, { name: 'Figure.PNG', mime: 'image/png', bytes: png.length, sha256: sha256(png) });
  const captions = await Promise.all([
    workspace.saveMedia(new File([png], 'Même figure.png'), 'image'),
    reopened.saveMedia(new File([png], 'Autre nom.png'), 'image'),
  ]);
  assert(captions.every((media) => media.sha256 === image.sha256));

  const audio = await workspace.saveMedia(new File([mp3], 'Version 1.mp3'), 'audio');
  const alternate = Buffer.from(mp3);
  alternate[21] = 25;
  const newer = await reopened.saveMedia(new File([alternate], 'Version 2.mp3'), 'audio');
  assert.notEqual(audio.sha256, newer.sha256);

  for (const [expected, bytes] of [[image, png], [audio, mp3], [newer, alternate]] as const) {
    const stored = await reopened.getMediaPath(expected.sha256);
    assert(stored);
    assert.equal(stored.sha256, expected.sha256);
    assert.equal(stored.mime, expected.mime);
    assert.equal(stored.bytes, expected.bytes);
    assert.deepEqual(await readFile(stored.path), bytes);
  }
  assert.deepEqual((await readdir(join(directory, 'media'))).sort(), [image.sha256 + '.png', audio.sha256 + '.mp3', newer.sha256 + '.mp3'].sort());
  assert.equal(await reopened.getMediaPath('../draft.json'), null);
  assert.equal(await reopened.getMediaPath('a'.repeat(64)), null);
});

test('invalid media and a conflicting blob are refused without replacing stored bytes', async (context) => {
  const directory = await temporaryWorkspace(context);
  const workspace = await createEditorialWorkspace(directory);
  await assert.rejects(workspace.saveMedia(new File(['not an image'], 'invalid.png'), 'image'), /structure/);
  await assert.rejects(workspace.saveMedia({ name: 'large.mp3', size: 30 * 1024 ** 2 + 1,
    arrayBuffer: async () => assert.fail('Size is checked before reading bytes.'),
  }, 'audio'), /30 Mio/);
  assert.deepEqual(await readdir(join(directory, 'media')), []);

  // Simulate unrelated local damage. Even matching names and sizes must not overwrite it.
  const damaged = Buffer.alloc(png.length);
  const path = join(directory, 'media', `${sha256(png)}.png`);
  await writeFile(path, damaged, { flag: 'wx' });
  await assert.rejects(workspace.saveMedia(new File([png], 'Figure.png'), 'image'), /ne correspond pas/);
  assert.deepEqual(await readFile(path), damaged);
  assert.deepEqual(await readdir(join(directory, 'media')), [basename(path)]);
});
