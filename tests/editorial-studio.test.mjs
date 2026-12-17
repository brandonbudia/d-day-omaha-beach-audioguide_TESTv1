import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createDraft, draftMedia, duplicateStation, replaceStudioAudio, restoreStudioAudio,
  studioTargetSha256, studioTextSha256, studioTranslationSha256, validateDraft,
} from '../tools/editorial/draft.mjs';

const catalog = { revision: 'studio-fixture', stations: [{ id: '01', title: 'Poste de secours', subtitle: 'Le 6 juin 1944', description: '', sector: 'Omaha Beach' }] };
const track = (sha, language = 'en') => ({ kind: 'audio', language, name: `${language}.mp3`, mime: 'audio/mpeg', bytes: 3000, sha256: sha.repeat(64), credit: '' });

test('studio data round-trips independently of the visitor catalogue and valid existing assets', async () => {
  const draft = createDraft(catalog);
  const initial = validateDraft(draft, catalog);
  assert.deepEqual(initial, draft);
  const station = draft.stations[0];
  const original = 'Au poste d’Omaha Beach, 18 personnes ont attendu le 6 juin 1944.';
  const digest = await studioTextSha256(original);
  station.studio = { narrations: {
    fr: { text: original, status: 'validated', origin: 'manual' },
    en: { text: 'At the Omaha Beach post, 18 people waited on 6 June 1944.', status: 'review', origin: 'generated', sourceSha256: digest },
  } };
  draft.studio = {
    glossary: [{ term: 'Omaha Beach', preserve: true, translations: { pl: 'Omaha Beach' }, pronunciations: { fr: 'O-ma-ha' } }],
    voices: { en: { id: 'M1', speed: 0.9, pauseMs: 350, gainDb: -1.5 } },
  };
  const checked = validateDraft(draft, catalog);
  assert.deepEqual(checked, draft);
  const copy = duplicateStation(checked, '01');
  assert.equal(checked.stations.at(-1).id, copy);
  assert.equal(checked.stations.at(-1).studio.narrations.en.status, 'draft');
  assert.equal(checked.stations[0].studio.narrations.en.status, 'review');
  assert.throws(() => validateDraft({ ...draft, studio: { glossary: [...draft.studio.glossary, { term: 'OMAHA BEACH', preserve: true }] } }, catalog), /double/);
});

test('studio fingerprints are stable by field and detect independent manual or source edits', async () => {
  const draft = createDraft(catalog);
  const station = draft.stations[0];
  const fr = await studioTranslationSha256(station, ['narration', 'title']);
  const target = await studioTargetSha256(station, 'en', ['title']);
  assert.equal(await studioTranslationSha256(station, ['title', 'narration']), fr);
  station.translations = { en: { id: '01', status: 'draft', language: 'en', fields: { title: 'Aid station' } } };
  assert.notEqual(await studioTargetSha256(station, 'en', ['title']), target);
  assert.equal(await studioTranslationSha256(station, ['title', 'narration']), fr);
  station.studio = { narrations: { fr: { text: 'Le 6 juin 1944.', status: 'draft', origin: 'manual' } } };
  assert.notEqual(await studioTranslationSha256(station, ['title', 'narration']), fr);
});

test('replacing one track records its predecessor for private recovery and preserves other languages', async () => {
  const draft = createDraft(catalog);
  const station = draft.stations[0];
  const first = track('a');
  const second = track('b');
  const polish = track('c', 'pl');
  station.media.push(first, polish);
  const provenance = { sha256: second.sha256, origin: 'generated', textSha256: 'd'.repeat(64), voice: 'F1',
    engine: 'test-engine', durationSeconds: 12, speed: 1, pauseMs: 250, gainDb: 2 };
  replaceStudioAudio(station, 'en', second, provenance);
  assert.deepEqual(validateDraft(draft, catalog).stations[0].studio.audio.en, provenance);
  assert.deepEqual(draftMedia(draft).map(({ sha256 }) => sha256), [polish.sha256, second.sha256]);
  assert.deepEqual(draftMedia(draft, { includeHistory: true }).map(({ sha256 }) => sha256), [polish.sha256, second.sha256, first.sha256]);
  restoreStudioAudio(station, 'en', first.sha256);
  assert.deepEqual(validateDraft(draft, catalog).stations[0].media.map(({ sha256 }) => sha256), [polish.sha256, first.sha256]);
  restoreStudioAudio(station, 'en', second.sha256);
  assert.deepEqual(validateDraft(draft, catalog).stations[0].studio.audio.en, provenance);
  assert.throws(() => restoreStudioAudio(station, 'en', polish.sha256), /introuvable/);
  assert.throws(() => {
    station.studio.audio.en.sha256 = first.sha256;
    validateDraft(draft, catalog);
  }, /identité audio/);
});
