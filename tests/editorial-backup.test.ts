import assert from 'node:assert/strict';
import test from 'node:test';
import { checksum, createBackup, openBackup } from '../tools/editorial/backup.mjs';
import { createDraft } from '../tools/editorial/draft.mjs';

const catalog = { revision: 'catalog-1', stations: ['01', '02'].map(id => ({ id, title: `Station ${id}`, subtitle: '', description: '', sector: '' })) };

test('a backup restores actual media, deduplicates copies and rejects incomplete or incompatible files', async () => {
  const contents = new Uint8Array([5, 6, 8, 10]);
  const draft = createDraft(catalog);
  const image = { kind: 'image', language: null, name: 'photo.png', mime: 'image/png', bytes: contents.length,
    sha256: await checksum(contents), credit: 'Atelier' };
  draft.stations[0].media.push(image);
  draft.stations[1].media.push(image);
  const backup = await createBackup(draft, catalog, 'a'.repeat(64), new Date('2026-12-14T12:00:00Z'));
  assert.equal(backup.parts.length, 1);
  assert.equal(backup.parts[0].bytes, contents.length);
  const manifest = new File([backup.manifest], backup.manifestName);
  const media = new File([contents], backup.parts[0].name);
  const recovered = await openBackup([manifest, media], catalog);
  assert.deepEqual(recovered.draft, draft);
  assert.deepEqual(new Uint8Array(await recovered.media[0].blob.arrayBuffer()), contents);
  await assert.rejects(openBackup([manifest], catalog), /incomplet/u);
  await assert.rejects(openBackup([manifest, new File([new Uint8Array([5, 6, 8, 11])], media.name)], catalog), /altéré/u);
  await assert.rejects(openBackup([new File([backup.manifest.replace('Station 01', 'Station 20')], manifest.name), media], catalog), /manifeste.*altéré/u);
  await assert.rejects(openBackup([manifest, media], { ...catalog, revision: 'catalog-2' }), /autre version/u);
});
