const test = require('node:test');
const assert = require('node:assert/strict');
const { assertRoleChange, normalizeRole } = require('../access-control');

test('unknown roles normalize to member', () => {
  assert.equal(normalizeRole('owner'), 'member');
});

test('admin cannot grant roles', () => {
  assert.throws(() => assertRoleChange({
    actorRole: 'admin', actorUid: 'a', targetUid: 'b', currentRole: 'member',
    nextRole: 'admin', reason: 'test', superadminUids: ['root']
  }), /PERMISSION_DENIED/);
});

test('role changes require a reason', () => {
  assert.throws(() => assertRoleChange({
    actorRole: 'superadmin', actorUid: 'root', targetUid: 'b', currentRole: 'member',
    nextRole: 'admin', reason: '', superadminUids: ['root']
  }), /REASON_REQUIRED/);
});

test('last superadmin cannot be demoted', () => {
  assert.throws(() => assertRoleChange({
    actorRole: 'superadmin', actorUid: 'root2', targetUid: 'root', currentRole: 'superadmin',
    nextRole: 'admin', reason: 'rotation', superadminUids: ['root']
  }), /LAST_SUPERADMIN/);
});

