import test from 'node:test';
import assert from 'node:assert/strict';
import {
  memberIdToAuthEmail,
  normalizeMemberLoginId,
  validateMemberLoginId
} from '../src/domain/authIdentity.js';

test('normalizes MSSV before authentication', () => {
  assert.equal(normalizeMemberLoginId(' c2300023 '), 'C2300023');
});

test('maps MSSV deterministically to internal Firebase email', () => {
  assert.equal(memberIdToAuthEmail('52200001'), '52200001@members.dteam.app');
});

test('rejects identifiers containing email or special characters', () => {
  assert.equal(validateMemberLoginId('user@example.com'), false);
  assert.equal(validateMemberLoginId('52-200001'), false);
});

