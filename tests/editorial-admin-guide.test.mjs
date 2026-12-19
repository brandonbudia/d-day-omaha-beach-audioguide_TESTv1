import assert from 'node:assert/strict';
import test from 'node:test';
import { guideTopics } from '../tools/editorial/admin-guide.mjs';

test('guide search ignores French accents and searches across categories', () => {
  const pronunciation = guideTopics('decouverte', 'prononciation voix');
  assert(pronunciation.some(({ title }) => title.includes('prononciation')));
  const obsolete = guideTopics('decouverte', 'synchronisation obsolete');
  assert(obsolete.some(({ category }) => category === 'Synchronisation'));
  assert.deepEqual(guideTopics('decouverte', 'élément introuvable XYZ'), []);
});

test('the creation guide gives eight actionable steps and links to the existing workshop pages', () => {
  const [creation] = guideTopics('creation');
  assert.equal(creation.steps.length, 8);
  assert(creation.steps[0].includes('Nouvelle station'));
  assert(creation.steps[6].includes('Enregistrer et prévisualiser'));
  assert(creation.steps[7].includes('Publier sur le site'));
  assert(!creation.links.includes('studio'));
  assert(creation.links.includes('publication'));
  assert(creation.warning.includes('aperçu privé'));
});
