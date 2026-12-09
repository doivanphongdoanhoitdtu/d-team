export const APP_ROLES = Object.freeze(['member', 'admin', 'superadmin']);

export function normalizeAppRole(value) {
    return APP_ROLES.includes(value) ? value : 'member';
}

export function isAdminRole(value) {
    return value === 'admin' || value === 'superadmin';
}

export function isSuperadminRole(value) {
    return value === 'superadmin';
}

