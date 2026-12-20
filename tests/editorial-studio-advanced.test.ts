import assert from 'node:assert/strict';
import test from 'node:test';
import { createDraft, duplicateStation, studioAudioPreferencesSha256, studioGlossarySha256, validateDraft } from '../tools/editorial/draft.mjs';
import { checkedSpeech, checkedTranslation, planStudioJob, studioSelection, type AudioEntry } from '../tools/editorial/studio-jobs';
import { acousticReference, reviewAcousticEvidence, speechForAlignment } from '../tools/editorial/acoustic-alignment';
import type { EditorialDraft, StudioSpeech } from '../tools/editorial/releases';

const catalog = { revision: 'advanced-fixture', stations: [{ id: '01', title: 'Musée', subtitle: '', description: '', sector: '' }] };
const display = 'En 1944, Omaha Beach.';
const speech: StudioSpeech = { spokenText: 'En mille neuf cent quarante-quatre, O-ma-ha Beach.',
  edits: [{ start: 3, end: 7, spoken: 'mille neuf cent quarante-quatre' }, { start: 9, end: 14, spoken: 'O-ma-ha' }] };
const checksum = 'a'.repeat(64);

test('station preferences, glossary variants and effective generation fingerprints survive draft recovery', async () => {
  const draft: EditorialDraft = createDraft(catalog);
  const station = draft.stations[0];
  station.studio = { narrations: { fr: { text: display, status: 'draft', origin: 'manual' } },
    pronunciations: { fr: [{ term: 'Omaha', spoken: 'O-ma-ha' }] }, voices: { fr: { id: 'M1', speed: 0.9 } } };
  draft.studio = { voices: { en: { id: 'M1', speed: 1.05 }, fr: { id: 'F1', speed: 1 } },
    glossary: [{ term: 'Omaha Beach', preserve: true, variants: { en: ['Omaha'] }, pronunciations: { fr: 'Omaha Bitch' } }] };
  assert.deepEqual(validateDraft(draft, catalog), draft);
  const selection = studioSelection({ station: '01', operation: 'synthesize', languages: ['fr'] })!;
  const plan = await planStudioJob(selection, draft);
  const entry = plan?.entries[0] as AudioEntry;
  assert.equal(entry.voice, 'M1');
  assert.equal(entry.speed, 0.9);
  assert.deepEqual(entry.pronunciations, station.studio.pronunciations?.fr);
  const hash = entry.preferencesSha256;
  draft.studio.voices!.en!.speed = 1.1;
  assert.equal(await studioAudioPreferencesSha256(draft, station, 'fr'), hash);
  station.studio.pronunciations!.fr![0].spoken = 'Oma-ha';
  assert.notEqual(await studioAudioPreferencesSha256(draft, station, 'fr'), hash);
  const glossaryHash = await studioGlossarySha256(draft, 'en');
  draft.studio.glossary![0].variants!.en!.push('Omaha shore');
  assert.notEqual(await studioGlossarySha256(draft, 'en'), glossaryHash);
  const copied = duplicateStation(draft, '01');
  const other = draft.stations.find(item => item.id === copied)!;
  assert.deepEqual(other.studio?.voices, station.studio.voices);
  assert.deepEqual(other.studio?.pronunciations, station.studio.pronunciations);
  const preview = await planStudioJob(studioSelection({ station: '01', operation: 'preview', languages: ['fr'], previewText: '1944' })!, draft);
  assert.equal((preview?.entries[0] as AudioEntry).text, '1944');
  assert.equal(await planStudioJob(studioSelection({ station: '01', operation: 'preview', languages: ['fr'], previewText: '1945' })!, draft), null);
});

test('speech correspondence is exact, with no fabricated timings for groups of displayed tokens', () => {
  const entry = { language: 'fr', text: display, voice: 'F1', speed: 1, textSha256: checksum } satisfies AudioEntry;
  const mapping = speech.edits.map(edit => ({ ...edit, display: display.slice(edit.start, edit.end) }));
  assert.deepEqual(checkedSpeech(entry, speech.spokenText, mapping), speech);
  assert.deepEqual(checkedSpeech(entry, speech.spokenText, [{ ...mapping[0], display: '1945' }]), { spokenText: speech.spokenText, edits: [] });
  const speechPassages = speechForAlignment([display], display, speech)!;
  assert.equal(speechPassages[0].spoken, speech.spokenText);
  assert.equal(speechForAlignment([display], display, { ...speech, edits: [] }), undefined);
  const reference = acousticReference([display])!;
  const observations = ['En', 'mille', 'neuf', 'cent', 'quarante-quatre', 'O-ma-ha', 'Beach'].map((text, index) =>
    ({ text, timing: { startSeconds: index, endSeconds: index + 0.5 } }));
  const result = reviewAcousticEvidence({ ...reference, stationId: '01', language: 'fr', audioSha256: checksum, bytes: 42, speechPassages },
    { durationSeconds: 8, metrics: { seconds: 1 }, observations: { mode: 'words', audioSha256: checksum, language: 'fr',
      engine: { id: 'fixture', version: '1' }, items: observations } });
  assert.deepEqual(result.comparison.reference, [display]);
  assert.deepEqual(result.comparison.wordTimings.find(item => item.text === '1944'),
    { text: '1944', phraseIndex: 0, tokenIndex: 1, startSeconds: 1, endSeconds: 4.5 });
  assert.equal(result.comparison.segments[0].text, display);
  const changed = reviewAcousticEvidence({ ...reference, stationId: '01', language: 'fr', audioSha256: checksum, bytes: 42, speechPassages },
    { durationSeconds: 8, metrics: { seconds: 1 }, observations: { mode: 'words', audioSha256: checksum, language: 'fr',
      engine: { id: 'fixture', version: '1' }, items: observations.filter(item => item.text !== 'neuf') } });
  assert.equal(changed.comparison.wordTimings.some(item => item.text === '1944'), false);
  assert.equal(changed.comparison.segments.length, 0);
  const numeric = reviewAcousticEvidence({ ...reference, stationId: '01', language: 'fr', audioSha256: checksum, bytes: 42, speechPassages },
    { durationSeconds: 8, metrics: { seconds: 1 }, observations: { mode: 'words', audioSha256: checksum, language: 'fr',
      engine: { id: 'fixture', version: '1' }, items: [
        { text: 'En', timing: { startSeconds: 0, endSeconds: 0.5 } },
        { text: '1944', timing: { startSeconds: 1, endSeconds: 4.5 } },
        { text: 'Omaha', timing: { startSeconds: 5, endSeconds: 5.5 } },
        { text: 'Beach', timing: { startSeconds: 6, endSeconds: 6.5 } },
      ] } });
  assert.deepEqual(numeric.comparison.wordTimings.find(item => item.text === '1944'),
    { text: '1944', phraseIndex: 0, tokenIndex: 1, startSeconds: 1, endSeconds: 4.5 });
  assert.equal(numeric.comparison.segments[0].text, display);
});

test('translation proposals retain glossary identity and only display recognized review warnings', () => {
  const result = checkedTranslation({ narration: 'On 6 June 1944.' }, { language: 'en', fields: { narration: 'Le 6 juin 1944.' },
    sourceSha256: checksum, targetSha256: checksum, glossarySha256: checksum }, ['glossary-review', 'private/path']);
  assert.equal(result?.glossarySha256, checksum);
  assert.deepEqual(result?.reviewNotes, ['Vérifier les termes du glossaire.']);
});
