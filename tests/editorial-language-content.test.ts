import assert from 'node:assert/strict';
import test from 'node:test';
import type { TranscriptAudioResource } from '../src/data/transcriptResolution';
import { compareTranscriptText, describeEditorialTranslation, validateTranscriptDraft, type TranscriptDraft, type TranslationTarget } from '../tools/editorial/language-content';
import { reviewCandidateLanguages, type EditorialLanguageDraft } from '../tools/editorial/candidate-language-plugin';

const audio: TranscriptAudioResource = { id: '23', language: 'fr', sha256: 'a'.repeat(64), durationSeconds: 8, status: 'ready' };
const target = { audio, corpusRevision: 'corpus-fixture-v1' };
const draft: TranscriptDraft = {
  id: '23', language: 'fr', audioSha256: audio.sha256, corpusRevision: target.corpusRevision,
  segments: [{ startSeconds: 0.5, endSeconds: 3, text: '« Je  l’écoute, à l’abri. »', wordTimings: [
    { text: 'l’écoute', tokenIndex: 1, startSeconds: 1, endSeconds: 1.5 },
  ] }],
  referenceOnlyParagraphs: ['Texte de référence.'],
};

test('a new unapproved proposal preserves the validated transcript for the same recording', () => {
  const project: EditorialLanguageDraft = { base: target.corpusRevision, stations: [{ id: '23', title: 'Recette',
    subtitle: '', description: '', sector: '', approvedTranscripts: { fr: { ...draft, review: 'validated' } },
    transcripts: { fr: { ...draft, review: 'review', segments: [{ text: 'Nouvelle proposition.', startSeconds: 1 }] } },
  }] };
  const retained = reviewCandidateLanguages(project, () => audio);
  assert.deepEqual(retained.errors, []);
  assert.equal(retained.transcripts.fr?.['23']?.segments[0].text, draft.segments[0].text);
  const changedAudio = reviewCandidateLanguages(project, () => ({ ...audio, sha256: 'b'.repeat(64) }));
  assert.deepEqual(changedAudio.errors, []);
  assert.equal(changedAudio.transcripts.fr?.['23'], undefined);
});

test('word preview uses the public resolver, preserves exact text and never fills an untimed word', () => {
  const before = JSON.stringify(draft);
  const result = validateTranscriptDraft(draft, target);
  assert.deepEqual(result.issues, []);
  assert.ok(result.preview);
  assert.equal(result.preview.mode, 'synchronized');
  assert.deepEqual(result.preview.paragraphs, ['« Je  l’écoute, à l’abri. »']);
  assert.deepEqual(result.preview.segments[0].wordTimings, [{ text: 'l’écoute', tokenIndex: 1, startSeconds: 1, endSeconds: 1.5 }]);
  assert.equal(result.preview.provenance?.humanListeningReviewed, false);
  assert.equal(JSON.stringify(draft), before);
});

test('a different recording or corpus revision disables synchronization while keeping the text', () => {
  for (const replacement of [{ ...audio, id: '24' }, { ...audio, language: 'en' }, { ...audio, sha256: 'b'.repeat(64) }] as TranscriptAudioResource[]) {
    const result = validateTranscriptDraft(draft, { ...target, audio: replacement });
    assert.deepEqual(result.issues, ['audio-identity-mismatch']);
    assert.ok(result.preview);
    assert.equal(result.preview.mode, 'static');
    assert.deepEqual(result.preview.segments, []);
    assert.equal(result.preview.paragraphs[0], draft.segments[0].text);
  }
  assert.deepEqual(validateTranscriptDraft(draft, { ...target, corpusRevision: 'corpus-fixture-v2' }).issues, ['corpus-revision-mismatch']);
  assert.deepEqual(validateTranscriptDraft(draft, { ...target, audio: { ...audio, status: 'unverified' } }).issues, ['audio-not-ready']);
});

test('draft validation refuses impossible times, overlap, token mismatch and ambiguous partial positions', () => {
  const base = draft.segments[0];
  assert.ok(base.wordTimings?.length);
  const first = base.wordTimings[0];
  for (const segment of [
    { ...base, startSeconds: -1 },
    { ...base, endSeconds: 9 },
    { ...base, endSeconds: 1.1 },
    { ...base, wordTimings: [{ ...first, text: 'absence' }] },
    { ...base, wordTimings: [{ ...first, tokenIndex: undefined }] },
    { ...base, wordTimings: [first, { text: 'à', tokenIndex: 2, startSeconds: 1.3, endSeconds: 1.8 }] },
    { ...base, wordTimings: [{ text: 'à', tokenIndex: 2, startSeconds: 0.6, endSeconds: 0.9 }, first] },
  ]) {
    const result = validateTranscriptDraft({ ...draft, segments: [segment] }, target);
    assert.deepEqual(result.issues, ['invalid-timings'], JSON.stringify(segment));
    assert.ok(result.preview);
    assert.equal(result.preview.mode, 'static');
  }
  assert.deepEqual(validateTranscriptDraft({ ...draft, segments: [{ ...base, wordTimings: [null] }] }, target).issues, ['invalid-draft']);
});

test('phrase preview validates order and preserves paragraphs without timings, including a purely static draft', () => {
  const germanTarget = { ...target, audio: { ...audio, language: 'de' as const } };
  const german: TranscriptDraft = {
    ...draft, language: 'de', referenceOnlyParagraphs: [],
    segments: [{ text: 'Der erste Satz.', startSeconds: 0.4, endSeconds: 2 }, { text: 'Der nächste Satz.', startSeconds: 3, endSeconds: 5 }],
    untimedPhrases: [{ text: 'Lesbar ohne Zeitmarke.', beforeSegment: 1 }],
  };
  const result = validateTranscriptDraft(german, germanTarget);
  assert.deepEqual(result.issues, []);
  assert.ok(result.preview);
  assert.equal(result.preview.mode, 'phrase-synchronized');
  assert.deepEqual(result.preview.paragraphs, ['Der erste Satz.', 'Lesbar ohne Zeitmarke.', 'Der nächste Satz.']);
  assert.deepEqual(result.preview.untimedPhrases, german.untimedPhrases);
  assert.deepEqual(validateTranscriptDraft({ ...german, segments: [german.segments[0], { ...german.segments[1], startSeconds: 1.8 }] }, germanTarget).issues, ['invalid-timings']);
  const untimed = validateTranscriptDraft({ ...german, segments: [], untimedPhrases: [{ text: 'Nur als Text.', beforeSegment: 0 }] }, germanTarget);
  assert.deepEqual(untimed.issues, []);
  assert.ok(untimed.preview);
  assert.equal(untimed.preview.mode, 'static');
  assert.deepEqual(untimed.preview.referenceOnlyParagraphs, ['Nur als Text.']);
});

test('even a punctuation edit requires timing review, without regenerating any bounds', () => {
  assert.deepEqual(compareTranscriptText('Je  l’écoute.', 'Je l’écoute !'), { changed: true, tokenSequenceChanged: false, requiresTimingReview: true });
  assert.deepEqual(compareTranscriptText('Je l’écoute.', 'Je peux l’écouter.'), { changed: true, tokenSequenceChanged: true, requiresTimingReview: true });
  assert.deepEqual(compareTranscriptText('À l’abri.', 'À l’abri.'), { changed: false, tokenSequenceChanged: false, requiresTimingReview: false });
});

const translationTarget: TranslationTarget = {
  id: '23', language: 'en', reference: { title: 'Titre de la pièce', description: 'Texte de référence.' },
  audioStatus: 'unavailable', unofficial: true,
};

test('French reference, translated text, unofficial provenance and audio availability stay distinct', () => {
  const missing = describeEditorialTranslation(translationTarget);
  assert.equal(missing.status, 'missing');
  assert.equal(missing.complete, false);
  assert.equal(missing.audioStatus, 'unavailable');
  assert.equal(missing.unofficial, true);
  assert.deepEqual(missing.comparison[0], { field: 'title', original: 'Titre de la pièce', translation: undefined, missing: true });
  const partial = describeEditorialTranslation(translationTarget, { id: '23', language: 'en', status: 'validated', unofficial: false, fields: { title: 'An exhibit' } });
  assert.equal(partial.status, 'review');
  assert.equal(partial.complete, false);
  assert.equal(partial.unofficial, true);
  const complete = describeEditorialTranslation(translationTarget, { id: '23', language: 'en', status: 'validated', fields: { title: '  An exhibit  ', description: 'Reference text.' } });
  assert.equal(complete.status, 'validated');
  assert.equal(complete.complete, true);
  assert.equal(complete.audioStatus, 'unavailable');
  assert.equal(complete.comparison[0].translation, '  An exhibit  ');
});

test('translation validation rejects a different station, language or oversized field', () => {
  for (const change of [{ id: '17' }, { language: 'nl' }, { fields: { title: 'a'.repeat(181) } }]) {
    assert.throws(() => describeEditorialTranslation(translationTarget, { id: '23', language: 'en', status: 'draft', fields: {}, ...change }), /incompatible|invalide/);
  }
  assert.equal(describeEditorialTranslation({ ...translationTarget, audioStatus: undefined }).audioStatus, 'unknown');
});
