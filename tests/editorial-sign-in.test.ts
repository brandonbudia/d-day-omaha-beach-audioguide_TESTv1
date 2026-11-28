import assert from 'node:assert/strict';
import test from 'node:test';
import { editorialSignInDestination } from '../src/components/EditorialSignIn';

test('the public link requires explicit HTTPS configuration without credentials or query', () => {
  const address = 'https://staff.example.invalid/connexion';
  assert.equal(editorialSignInDestination('true', address), address);
  assert.equal(editorialSignInDestination(undefined, address), undefined);
  for (const bad of ['http://127.0.0.1:44209/', '//example.invalid', 'javascript:void(0)', address + '?secret=1', address + '#fragment', 'https://user:pass@example.invalid/']) {
    assert.equal(editorialSignInDestination('true', bad), undefined);
  }
});
