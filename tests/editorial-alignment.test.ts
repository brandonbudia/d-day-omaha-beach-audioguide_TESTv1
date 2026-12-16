import assert from 'node:assert/strict';
import test from 'node:test';
import { compareAlignment, type AlignmentInput, type AlignmentObservation } from '../tools/editorial/alignment';
import { acousticReference, reviewAcousticEvidence } from '../tools/editorial/acoustic-alignment';
import { rowsFromAlignment } from '../tools/editorial/language-editor.mjs';

const sha256 = 'a'.repeat(64);
const engine = { id: 'fixture-import', version: '1' };
const interval = (startSeconds: number, endSeconds: number) => ({ startSeconds, endSeconds });

test('acoustic evidence proposes only whole, contiguous phrases and never splits an engine interval', () => {
  const reference = acousticReference(['Das Museum.', 'Es öffnet.'])!;
  const observations = inputs('de', reference.reference, [
    { text: 'Das', timing: interval(.2, .4) }, { text: 'Museum', timing: interval(.4, 1) },
    { text: 'Es öffnet', timing: interval(1.3, 2) },
  ]).observations;
  const proposal = reviewAcousticEvidence({ ...reference, stationId: '23', language: 'de', audioSha256: sha256, bytes: 42 },
    { durationSeconds: 12, observations, metrics: { seconds: 2 } });
  assert.deepEqual(proposal.comparison.segments, [{ text: 'Das Museum.', phraseIndex: 0, ...interval(.2, 1) }]);
  assert.deepEqual(proposal.comparison.wordTimings, []);
  assert.deepEqual(proposal.comparison.units.slice(2).map(unit => unit.status), ['untimed', 'untimed']);
  assert.notEqual(proposal.referenceSha256, acousticReference(['Das Museum!', 'Es öffnet.'])?.referenceSha256);
});

function inputs(language: AlignmentInput['language'], reference: string[], items: AlignmentObservation[], mode: 'words' | 'phrases' = 'words'): AlignmentInput {
  return { language, audio: { sha256, durationSeconds: 12 }, reference, observations: { audioSha256: sha256, language, mode, engine, items } };
}

test('the editor can save partial French timings using observed passage edges only', () => {
  const result = compareAlignment(inputs('fr', ['Le joli musée.', 'Un autre passage.'], [
    { text: 'Le', timing: interval(0, .3) }, { text: 'musée', timing: interval(.8, 1) },
    { text: 'autre', timing: interval(1.5, 1.8) }, { text: 'passage', timing: interval(2, 2.4) },
  ]), { derivePhraseBounds: true });
  assert.deepEqual(result.segments, []);
  const [first, second] = rowsFromAlignment(result, [], 'fr');
  assert.deepEqual([first.startSeconds, first.endSeconds], ['0', '1']);
  assert.deepEqual(JSON.parse(first.words).map(({ tokenIndex }: { tokenIndex: number }) => tokenIndex), [0, 2]);
  assert.deepEqual([second.startSeconds, second.endSeconds], ['', '']);
});

test('FR preserves the reference, punctuation, apostrophes and dates while exposing omissions and insertions', (context) => {
  const reference = ['L’Omaha, Étienne voit le pont en 1944.'];
  const imported = inputs('fr', reference, [
    { text: " L'Omaha,", timing: interval(.05, .35) },
    { text: 'E\u0301tienne', timing: interval(.45, .85) },
    { text: 'voit', timing: interval(.95, 1.15) },
    { text: 'vite', timing: interval(1.25, 1.35) },
    { text: 'le', timing: interval(1.45, 1.65) },
    { text: 'en', timing: interval(2.05, 2.15), uncertain: true },
    { text: '1944.', timing: interval(2.25, 2.65) },
  ]);
  const result = compareAlignment(imported);
  assert.deepEqual(result.reference, reference);
  assert.equal(result.status, 'review-required');
  assert.deepEqual(result.provenance.engine, engine);
  assert.deepEqual(result.wordTimings.map(({ text, tokenIndex }) => [text, tokenIndex]), [
    ['L’Omaha', 0], ['Étienne', 1], ['voit', 2], ['le', 3], ['1944', 6],
  ]);
  assert.deepEqual(result.units.filter(({ status }) => status !== 'timed').map(({ text, status }) => [text, status]), [['pont', 'omitted'], ['en', 'untimed']]);
  assert.deepEqual(result.insertions.map(({ text }) => text), ['vite']);
  assert.equal(result.metrics.coverage, 5 / 7);
  assert.equal(result.metrics.tableBytes, 256);
  assert.equal(result.metrics.unaligned, 2);

  const referenceBounds = new Map([
    ['L’Omaha', interval(0, .3)], ['Étienne', interval(.4, .8)], ['voit', interval(.9, 1.1)],
    ['le', interval(1.4, 1.6)], ['1944', interval(2.2, 2.6)],
  ]);
  const errors = result.wordTimings.flatMap(({ text, startSeconds, endSeconds }) => {
    const expected = referenceBounds.get(text)!;
    return [startSeconds - expected.startSeconds, endSeconds - expected.endSeconds].map((value) => Math.abs(value) * 1000);
  });
  const meanAbsoluteError = errors.reduce((sum, value) => sum + value, 0) / errors.length;
  assert.equal(Math.round(meanAbsoluteError), 50);
  assert.equal(Math.round(Math.max(...errors)), 50);
  context.diagnostic(`FR import synthétique: ${result.metrics.timed}/${result.metrics.referenceUnits} unités horodatées, 1 omission, 1 insertion, 1 incertaine, MAE ${meanAbsoluteError.toFixed(1)} ms, max ${Math.max(...errors).toFixed(1)} ms, matrices ${result.metrics.tableBytes} o, ${result.metrics.elapsedMs.toFixed(3)} ms.`);
});

test('EN does not choose an arbitrary occurrence of a repeated phrase', (context) => {
  const words = [
    { text: 'We', timing: interval(.1, .2) }, { text: 'saw', timing: interval(.25, .4) },
    { text: 'Omaha.', timing: interval(.45, .9) }, { text: 'Then', timing: interval(2.5, 2.75) },
    { text: 'stop.', timing: interval(2.8, 3.1) },
  ];
  const result = compareAlignment(inputs('en', ['We saw Omaha.', 'We saw Omaha.', 'Then stop.'], words));
  assert.equal(result.metrics.ambiguous, 6);
  assert.equal(result.metrics.omissions, 0);
  assert.equal(result.metrics.insertions, 0);
  assert.equal(result.metrics.coverage, .25);
  assert.deepEqual(result.observations, words);
  assert.deepEqual(result.wordTimings, [
    { text: 'Then', phraseIndex: 2, tokenIndex: 0, ...interval(2.5, 2.75) },
    { text: 'stop', phraseIndex: 2, tokenIndex: 1, ...interval(2.8, 3.1) },
  ]);
  context.diagnostic(`EN import synthétique: ${result.metrics.timed}/${result.metrics.referenceUnits} unités horodatées, ${result.metrics.ambiguous} ambiguës, matrices ${result.metrics.tableBytes} o, ${result.metrics.elapsedMs.toFixed(3)} ms.`);
});

test('empty evidence and accent differences do not fabricate words or times', () => {
  const silent = compareAlignment(inputs('fr', ['Un silence.'], []));
  assert.equal(silent.metrics.omissions, 2);
  assert.equal(silent.metrics.coverage, 0);
  assert.deepEqual(silent.wordTimings, []);

  const accented = compareAlignment(inputs('fr', ['Côte.'], [{ text: 'cote', timing: interval(0, 1) }]));
  assert.equal(accented.metrics.omissions, 1);
  assert.equal(accented.metrics.insertions, 1);
  assert.deepEqual(accented.wordTimings, []);
});

test('caption imports retain segment times only and preserve phrase-only languages', () => {
  const phrases = ['Eine Vitrine.', 'Eine Pause!'];
  const observed = [
    { text: 'Eine Vitrine', timing: interval(.5, 1.3) },
    { text: 'Eine Pause', timing: interval(3, 4) },
  ];
  const result = compareAlignment(inputs('de', phrases, observed, 'phrases'));
  assert.deepEqual(result.segments, [
    { text: 'Eine Vitrine.', phraseIndex: 0, ...interval(.5, 1.3) },
    { text: 'Eine Pause!', phraseIndex: 1, ...interval(3, 4) },
  ]);
  assert.deepEqual(result.wordTimings, []);
  assert.deepEqual(compareAlignment(inputs('en', ['A gap.'], [{ text: 'A gap', timing: interval(1, 3) }], 'phrases')).wordTimings, []);
  const words = compareAlignment(inputs('de', ['Pause.'], [{ text: 'Pause', timing: interval(1, 2) }]));
  assert.equal(words.units[0].status, 'untimed');
  assert.deepEqual(words.wordTimings, []);
  assert.deepEqual(words.segments, []);
});

test('imports with the wrong identity, invalid bounds or unbounded comparison size are rejected', () => {
  const initial = inputs('fr', ['Une pièce.'], [{ text: 'Une', timing: interval(.2, .9) }]);
  assert.throws(() => compareAlignment({ ...initial, audio: { ...initial.audio, sha256: 'b'.repeat(64) } }), /identité/);
  assert.throws(() => compareAlignment({ ...initial, language: 'en' }), /langue/);
  assert.throws(() => compareAlignment(inputs('fr', ['Une pièce.'], [{ text: 'Une pièce', timing: interval(.2, .9) }])), /granularité/);
  assert.throws(() => compareAlignment(inputs('fr', ['Une pièce.'], [
    { text: 'Une', timing: interval(.2, .9) }, { text: 'pièce', timing: interval(.8, 1.8) },
  ])), /bornes/);
  assert.throws(() => compareAlignment(inputs('fr', ['Une.'], [{ text: 'Une', timing: interval(.2, 13) }])), /bornes/);
  const count = 1_500;
  assert.throws(() => compareAlignment(inputs('fr', ['mot '.repeat(count)], Array.from({ length: count }, () => ({ text: 'mot' })))), /Découpez/);
});
