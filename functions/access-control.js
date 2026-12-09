const VALID_ROLES = Object.freeze(['member', 'admin', 'superadmin']);

function normalizeRole(value) {
  return VALID_ROLES.includes(value) ? value : 'member';
}

function assertRoleChange({ actorRole, actorUid, targetUid, currentRole, nextRole, reason, superadminUids }) {
  if (actorRole !== 'superadmin') throw new Error('PERMISSION_DENIED');
  if (!VALID_ROLES.includes(nextRole)) throw new Error('INVALID_ROLE');
  if (!String(reason || '').trim()) throw new Error('REASON_REQUIRED');
  if (actorUid === targetUid && currentRole === 'superadmin' && nextRole !== 'superadmin') {
    throw new Error('CANNOT_DEMOTE_SELF');
  }
  if (currentRole === 'superadmin' && nextRole !== 'superadmin' && (superadminUids || []).length <= 1) {
    throw new Error('LAST_SUPERADMIN');
  }
}

module.exports = { VALID_ROLES, normalizeRole, assertRoleChange };

