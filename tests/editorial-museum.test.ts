import assert from 'node:assert/strict';
import test from 'node:test';
import { checksum, createBackup, openBackup } from '../tools/editorial/backup.mjs';
import { createDraft, LANGUAGES, MUSEUM_IMAGE_LIMIT, validateDraft, validateMuseum } from '../tools/editorial/draft.mjs';
import { museumInk } from '../src/data/museumContent';
import { isVisitorAsset, visitorContentTypes } from '../tools/editorial/visitor-assets';

const catalog = { revision: 'catalog-1', stations: [{ id: '01', title: 'Station 01', subtitle: '', description: '', sector: '' }] };

test('museum settings preserve legacy drafts, keep seven independent languages and validate the publication inputs', () => {
  const draft = createDraft(catalog);
  assert.deepEqual(validateDraft(draft, catalog), draft);
  const locales = Object.fromEntries(LANGUAGES.map((language) => [language, { welcomeTitle: `Musée ${language}`, hours: '' }]));
  const checked = validateDraft({ ...draft, museum: { locales, colors: { primary: '#aabbcc' } } }, catalog);
  assert(checked.museum);
  assert.equal(checked.museum.colors.primary, '#AABBCC');
  for (const language of LANGUAGES) assert.deepEqual(checked.museum.locales[language], { welcomeTitle: `Musée ${language}` });
  assert.deepEqual(validateDraft({ ...draft, museum: { locales: { fr: { name: ' ' } }, colors: { secondary: '' } } }, catalog), draft);
  assert.throws(() => validateMuseum({ locales: { pt: { name: 'Museu' } } }), /inconnu/);
  assert.throws(() => validateMuseum({ links: { website: 'javascript:alert(1)' } }), /https/);
  assert.throws(() => validateMuseum({ links: { website: 'https://auth@example.org' } }), /identifiants/);
  assert.throws(() => validateMuseum({ colors: { primary: 'var(--museum-bg)' } }), /#RRGGBB/);
  assert.throws(() => validateMuseum({ media: { hero: {
    kind: 'image', language: null, name: 'photo.jpg', mime: 'image/jpeg', sha256: 'a'.repeat(64), credit: 'Musée',
    bytes: MUSEUM_IMAGE_LIMIT + 1,
  } } }), /5 Mio/);
});

test('museum-only images survive backup and can be served in a candidate under their content address', async () => {
  const bytes = new Uint8Array([5, 6, 8, 10]);
  const image = { kind: 'image', language: null, name: 'photo.jpg', mime: 'image/jpeg', bytes: bytes.length,
    sha256: await checksum(bytes), credit: 'Photo de test' };
  const draft = { ...createDraft(catalog), museum: { media: { hero: image, footer: image }, locales: { fr: { footer: 'Recette' } } } };
  const backup = await createBackup(draft, catalog, 'a'.repeat(64));
  assert.equal(backup.parts.length, 1);
  assert.equal(backup.parts[0].bytes, image.bytes);
  const recovered = await openBackup([
    new File([backup.manifest], backup.manifestName), new File([bytes], backup.parts[0].name),
  ], catalog);
  assert.deepEqual(recovered.draft, draft);
  assert.deepEqual(new Uint8Array(await recovered.media[0].blob.arrayBuffer()), bytes);
  assert.equal(visitorContentTypes.get('.jpg'), 'image/jpeg');
  assert(isVisitorAsset(`/images/editorial/${image.sha256}.jpg`, new Set()));
  assert(!isVisitorAsset('/images/editorial/brouillon.jpg', new Set()));
  assert.equal(museumInk('#102030'), '#FFFFFF');
  assert.equal(museumInk('#FABE55'), '#000000');
  assert.equal(museumInk('#777777'), '#000000');
});
