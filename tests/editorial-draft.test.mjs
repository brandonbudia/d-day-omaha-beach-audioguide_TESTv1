import assert from 'node:assert/strict';
import test from 'node:test';
import { addStation, createDraft, moveStation, summarizeDraft, validateDraft } from '../tools/editorial/draft.mjs';

const catalog = {
  revision: 'a'.repeat(64),
  stations: ['01', '02', '03'].map((id) => ({ id, title: `Station ${id}`, subtitle: '', description: '', sector: 'Musée' })),
};

test('a draft adds, edits, reorders, archives and restores with stable identities', () => {
  const draft = createDraft(catalog);
  assert.equal(addStation(draft), '04');
  draft.stations[0].title = 'Cartel révisé';
  draft.stations[1].archived = true;
  assert.equal(moveStation(draft, '03', -1), true);
  assert.deepEqual(draft.stations.map(({ id }) => id), ['03', '02', '01', '04']);
  assert.equal(moveStation(draft, '02', 1), false);
  assert.deepEqual(summarizeDraft(draft, catalog), { created: ['04'], edited: ['01'], archived: ['02'], reordered: true, mediaCount: 0 });
  draft.stations[1].archived = false;
  assert.deepEqual(validateDraft(JSON.parse(JSON.stringify(draft)), catalog), draft);
  assert.equal(catalog.stations[0].title, 'Station 01');
});

test('invalid imports cannot remove identities, change origin or smuggle resource URLs', () => {
  const valid = createDraft(catalog);
  assert.throws(() => validateDraft({ ...valid, base: 'b'.repeat(64) }, catalog), /autre version/);
  assert.throws(() => validateDraft({ ...valid, stations: valid.stations.slice(1) }, catalog), /station d’origine/);
  assert.throws(() => validateDraft({ ...valid, stations: [...valid.stations, valid.stations[0]] }, catalog), /uniques/);
  for (const title of ['', '  ', 'a'.repeat(181)]) {
    const draft = structuredClone(valid);
    draft.stations[0].title = title;
    assert.throws(() => validateDraft(draft, catalog), /title/);
  }
  const draft = structuredClone(valid);
  draft.stations[0].imageUrl = 'https://example.invalid/replacement.svg';
  assert.equal(Object.hasOwn(validateDraft(draft, catalog).stations[0], 'imageUrl'), false);
});

test('a media proposal requires the expected identity and limits for each slot', () => {
  const draft = createDraft(catalog);
  const image = { kind: 'image', language: null, name: 'photo.png', mime: 'image/png', bytes: 100, sha256: 'a'.repeat(64), credit: 'Collection' };
  const audio = { kind: 'audio', language: 'pl', name: 'audio.mp3', mime: 'audio/mpeg', bytes: 400, sha256: 'b'.repeat(64), credit: '' };
  for (const media of [[null], [image, image], [{ ...image, credit: '' }], [{ ...image, bytes: 12 * 1024 * 1024 }], [{ ...audio, language: 'xx' }]]) {
    draft.stations[0].media = media;
    assert.throws(() => validateDraft(draft, catalog), /média|Crédit/);
  }
  draft.stations[0].media = [image, audio];
  assert.deepEqual(validateDraft(draft, catalog), draft);
  assert.equal(summarizeDraft(draft, catalog).mediaCount, 2);
});
