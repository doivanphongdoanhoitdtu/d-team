export const MEMBER_SCHEMA_VERSION = 2;

export const MEMBER_ROLES = Object.freeze(['member', 'admin']);
export const MEMBER_TYPES = Object.freeze(['official', 'collaborator', 'legacy_unknown']);
export const MEMBER_STATUSES = Object.freeze(['active', 'inactive', 'graduated']);

const MEMBER_TYPE_ALIASES = Object.freeze({
    official: 'official',
    tv: 'official',
    'thành viên': 'official',
    'thành viên chính thức': 'official',
    collaborator: 'collaborator',
    ctv: 'collaborator',
    'cộng tác viên': 'collaborator',
    legacy_unknown: 'legacy_unknown'
});

const MEMBER_STATUS_ALIASES = Object.freeze({
    active: 'active',
    'đang hoạt động': 'active',
    inactive: 'inactive',
    'tạm ngưng': 'inactive',
    graduated: 'graduated',
    'đã tốt nghiệp': 'graduated'
});

export function createDepartmentId(name) {
    return String(name || '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/đ/g, 'd')
        .replace(/Đ/g, 'D')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '');
}

export function normalizeMemberType(value, department = '') {
    const normalized = MEMBER_TYPE_ALIASES[String(value || '').trim().toLowerCase()];
    if (normalized) return normalized;
    if (String(department || '').trim().toLowerCase() === 'cộng tác viên') return 'collaborator';
    return 'legacy_unknown';
}

export function normalizeMemberStatus(value) {
    return MEMBER_STATUS_ALIASES[String(value || '').trim().toLowerCase()] || 'active';
}

export function normalizeMember(rawMember = {}) {
    const department = String(rawMember.department || rawMember.departmentName || '').trim();
    const memberType = normalizeMemberType(rawMember.memberType, department);
    const needsDepartmentReview = department.toLowerCase() === 'cộng tác viên';

    return {
        ...rawMember,
        id: String(rawMember.id || rawMember.mssv || rawMember.studentId || '').trim().toUpperCase(),
        name: String(rawMember.name || rawMember.displayName || rawMember.fullName || '').trim(),
        role: MEMBER_ROLES.includes(rawMember.role) ? rawMember.role : 'member',
        memberType,
        department: needsDepartmentReview ? '' : department,
        departmentId: needsDepartmentReview
            ? ''
            : (rawMember.departmentId || createDepartmentId(department)),
        status: normalizeMemberStatus(rawMember.status),
        schemaVersion: MEMBER_SCHEMA_VERSION,
        migrationStatus: needsDepartmentReview
            ? 'needs_department_review'
            : (memberType === 'legacy_unknown' ? 'needs_member_type_review' : 'ready')
    };
}

export function validateMember(member, { allowLegacyType = false } = {}) {
    const errors = [];
    if (!String(member.id || '').trim()) errors.push('Thiếu MSSV');
    if (!String(member.name || '').trim()) errors.push('Thiếu họ tên');
    if (!String(member.department || '').trim()) errors.push('Chưa chọn ban');
    if (!String(member.departmentId || '').trim()) errors.push('Ban chưa có mã định danh');
    if (!MEMBER_ROLES.includes(member.role)) errors.push('Vai trò không hợp lệ');
    if (!MEMBER_TYPES.includes(member.memberType)) errors.push('Loại nhân sự không hợp lệ');
    if (!allowLegacyType && member.memberType === 'legacy_unknown') errors.push('Chưa xác định loại nhân sự');
    if (!MEMBER_STATUSES.includes(member.status)) errors.push('Trạng thái không hợp lệ');
    return errors;
}

export function buildMemberSnapshot(member = {}) {
    const normalized = normalizeMember(member);
    return {
        memberId: normalized.id,
        displayName: normalized.name,
        memberType: normalized.memberType,
        departmentId: normalized.departmentId,
        departmentName: normalized.department,
        status: normalized.status,
        schemaVersion: MEMBER_SCHEMA_VERSION
    };
}

export function getMemberTypeLabel(memberType) {
    if (memberType === 'official') return 'Thành viên chính thức';
    if (memberType === 'collaborator') return 'Cộng tác viên';
    return 'Chưa xác định';
}

export function getMemberStatusLabel(status) {
    if (status === 'inactive') return 'Tạm ngưng';
    if (status === 'graduated') return 'Đã tốt nghiệp';
    return 'Đang hoạt động';
}
