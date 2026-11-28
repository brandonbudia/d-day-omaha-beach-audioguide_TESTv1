import assert from 'node:assert/strict';
import test from 'node:test';
import { editorialDemoDestination, editorialSignInDestination } from '../src/components/EditorialSignIn';

test('the public link requires explicit HTTPS configuration without credentials or query', () => {
  const address = 'https://staff.example.invalid/connexion';
  assert.equal(editorialSignInDestination('true', address), address);
  assert.equal(editorialSignInDestination(undefined, address), undefined);
  for (const bad of ['http://127.0.0.1:44209/', '//example.invalid', 'javascript:void(0)', address + '?secret=1', address + '#fragment', 'https://user:pass@example.invalid/']) {
    assert.equal(editorialSignInDestination('true', bad), undefined);
  }
});

test('a demo link requires the local visitor origin and the exact local sign-in address', () => {
  const demo = 'http://127.0.0.1:44209/connexion';
  const visitor = 'http://localhost:44208';
  assert.equal(editorialDemoDestination(visitor, demo), demo);
  for (const origin of ['https://example.invalid', 'https://localhost:44208', 'http://127.0.0.1:44208', 'http://localhost.example.invalid:44208']) {
    assert.equal(editorialDemoDestination(origin, demo), undefined);
  }
  for (const address of [undefined, 'http://localhost:44209/connexion', 'https://127.0.0.1:44209/connexion', 'http://127.0.0.1:44209/',
    'http://127.0.0.1.example.invalid:44209/connexion', `${demo}?user=example`, `${demo}#demo`, 'http://somebody@127.0.0.1:44209/connexion']) {
    assert.equal(editorialDemoDestination(visitor, address), undefined);
  }
});
