const test = require('node:test');
const assert = require('node:assert/strict');
const { passwordFromMemberId } = require('../scripts/set-initial-passwords.cjs');

test('creates Dteam plus the final three digits of a member ID', () => {
  assert.equal(passwordFromMemberId('C2300023'), 'Dteam023');
});

test('preserves leading zeroes in the final three digits', () => {
  assert.equal(passwordFromMemberId('02600014'), 'Dteam014');
});

test('rejects IDs that do not end in three digits', () => {
  assert.equal(passwordFromMemberId(''), null);
  assert.equal(passwordFromMemberId('ADMIN'), null);
});
