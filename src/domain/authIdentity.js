const AUTH_EMAIL_DOMAIN = 'members.dteam.app';

export function normalizeMemberLoginId(value) {
    return String(value || '').trim().toUpperCase();
}

export function validateMemberLoginId(value) {
    return /^[A-Z0-9]{4,16}$/.test(normalizeMemberLoginId(value));
}

export function memberIdToAuthEmail(value) {
    const memberId = normalizeMemberLoginId(value);
    if (!validateMemberLoginId(memberId)) throw new Error('MSSV không hợp lệ.');
    return `${memberId.toLowerCase()}@${AUTH_EMAIL_DOMAIN}`;
}

