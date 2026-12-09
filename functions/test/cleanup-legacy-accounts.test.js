const test = require('node:test');
const assert = require('node:assert/strict');
const { isUnlinkedAnonymousUser } = require('../scripts/cleanup-legacy-accounts.cjs');

test('matches only an unlinked anonymous Firebase user', () => {
  const user = { uid: 'anonymous-uid', providerData: [], customClaims: undefined };
  assert.equal(isUnlinkedAnonymousUser(user, new Set()), true);
});

test('preserves password users and users linked to application data', () => {
  const passwordUser = {
    uid: 'password-uid', email: 'member@members.dteam.app',
    providerData: [{ providerId: 'password' }], customClaims: { role: 'member' }
  };
  const linkedAnonymous = { uid: 'linked-uid', providerData: [], customClaims: undefined };
  assert.equal(isUnlinkedAnonymousUser(passwordUser, new Set()), false);
  assert.equal(isUnlinkedAnonymousUser(linkedAnonymous, new Set(['linked-uid'])), false);
});
