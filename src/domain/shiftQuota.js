export const QUOTA_GROUPS = Object.freeze(['official', 'collaborator']);
export const CAPACITY_STATUSES = Object.freeze(['registered', 'leave_pending', 'completed', 'Đã đăng ký', 'Chờ duyệt', 'Đã hoàn thành']);

export const DEFAULT_QUOTA_SETTINGS = Object.freeze({
    capacityMode: 'limited',
    defaultCapacity: { official: 3, collaborator: 1 },
    maxPerDay: 2,
    borrowingPolicy: 'none',
    checkInWindow: { opensBeforeMinutes: 15, lateAfterMinutes: 5, closesAfterMinutes: 30 },
    instanceOverrides: [],
    quotaSchemaVersion: 2
});

const nonNegativeInt = (value, fallback = 0) => {
    const number = Number(value);
    return Number.isFinite(number) && number >= 0 ? Math.floor(number) : fallback;
};

export function normalizeQuotaGroup(memberType) {
    return QUOTA_GROUPS.includes(memberType) ? memberType : null;
}

export function makeShiftInstanceId(date, shiftId) {
    return `${String(date || '').trim()}__${encodeURIComponent(String(shiftId || '').trim())}`;
}

export function makeRegistrationId(instanceId, memberId) {
    return `${instanceId}__${encodeURIComponent(String(memberId || '').trim().toUpperCase())}`;
}

export function makeMemberDayCounterId(memberId, date) {
    return `${encodeURIComponent(String(memberId || '').trim().toUpperCase())}__${String(date || '').trim()}`;
}

export function normalizeShiftSettings(raw = {}, fallbackShiftTypes = []) {
    const legacyMax = nonNegativeInt(raw.maxPerShift, 0);
    const isLegacySettings = raw.capacityMode === undefined && raw.quotaSchemaVersion === undefined;
    const defaultCapacity = {
        official: nonNegativeInt(raw.defaultCapacity?.official, legacyMax > 0 ? legacyMax : DEFAULT_QUOTA_SETTINGS.defaultCapacity.official),
        collaborator: nonNegativeInt(raw.defaultCapacity?.collaborator, legacyMax > 0 ? legacyMax : DEFAULT_QUOTA_SETTINGS.defaultCapacity.collaborator)
    };

    const shiftTypes = (Array.isArray(raw.shiftTypes) && raw.shiftTypes.length > 0 ? raw.shiftTypes : fallbackShiftTypes).map(shift => {
        const { useCapacityOverride, ...persistedShift } = shift;
        return {
            ...persistedShift,
            id: String(shift.id || shift.name || '').trim(),
            name: String(shift.name || shift.id || '').trim(),
            capacityOverride: shift.capacityOverride ? {
                official: nonNegativeInt(shift.capacityOverride.official, defaultCapacity.official),
                collaborator: nonNegativeInt(shift.capacityOverride.collaborator, defaultCapacity.collaborator)
            } : null
        };
    });

    return {
        ...raw,
        isRegistrationOpen: raw.isRegistrationOpen !== false,
        capacityMode: raw.capacityMode === 'unlimited' || (isLegacySettings && legacyMax === 0) ? 'unlimited' : 'limited',
        defaultCapacity,
        maxPerDay: nonNegativeInt(raw.maxPerDay, DEFAULT_QUOTA_SETTINGS.maxPerDay),
        borrowingPolicy: raw.borrowingPolicy === 'always' ? 'always' : 'none',
        checkInWindow: {
            opensBeforeMinutes: nonNegativeInt(raw.checkInWindow?.opensBeforeMinutes, 15),
            lateAfterMinutes: nonNegativeInt(raw.checkInWindow?.lateAfterMinutes, 5),
            closesAfterMinutes: nonNegativeInt(raw.checkInWindow?.closesAfterMinutes, 30)
        },
        instanceOverrides: Array.isArray(raw.instanceOverrides) ? raw.instanceOverrides : [],
        shiftTypes,
        quotaSchemaVersion: 2
    };
}

export function resolveQuotaSnapshot(settings, date, shiftId) {
    const normalized = normalizeShiftSettings(settings, settings?.shiftTypes || []);
    const shiftDefinition = normalized.shiftTypes.find(shift =>
        shift.id === shiftId || shift.name === shiftId
    );
    const instanceOverride = normalized.instanceOverrides.find(override =>
        override.date === date && override.shiftId === (shiftDefinition?.id || shiftId)
    );

    const baseCapacity = shiftDefinition?.capacityOverride || normalized.defaultCapacity;
    const capacity = instanceOverride?.capacity ? {
        official: nonNegativeInt(instanceOverride.capacity.official, baseCapacity.official),
        collaborator: nonNegativeInt(instanceOverride.capacity.collaborator, baseCapacity.collaborator)
    } : { ...baseCapacity };

    return {
        capacityMode: normalized.capacityMode,
        capacity,
        maxPerDay: normalized.maxPerDay,
        borrowingPolicy: normalized.borrowingPolicy,
        configVersion: normalized.quotaSchemaVersion,
        source: instanceOverride ? 'instance_override' : (shiftDefinition?.capacityOverride ? 'shift_definition' : 'system_default'),
        overrideReason: instanceOverride?.reason || ''
    };
}

export function isCapacityConsuming(registration) {
    return CAPACITY_STATUSES.includes(registration?.status || 'registered');
}

export function countQuotaUsage(registrations, date, shiftType) {
    return registrations.reduce((usage, registration) => {
        if (registration.date !== date || registration.shiftType !== shiftType || !isCapacityConsuming(registration)) return usage;
        const group = normalizeQuotaGroup(registration.quotaGroup || registration.memberTypeSnapshot || registration.memberSnapshot?.memberType);
        if (group) usage[group] += 1;
        else usage.unclassified += 1;
        return usage;
    }, { official: 0, collaborator: 0, unclassified: 0 });
}

export function resolveQuotaAllocation(snapshot, counters, requestedGroup) {
    if (!normalizeQuotaGroup(requestedGroup)) return { allowed: false, reason: 'MEMBER_TYPE_REQUIRED' };
    if (snapshot.capacityMode === 'unlimited') {
        return { allowed: true, quotaGroup: requestedGroup, borrowedFrom: null };
    }

    const totalUsed = nonNegativeInt(counters?.official, 0) + nonNegativeInt(counters?.collaborator, 0) + nonNegativeInt(counters?.unclassified, 0);
    const totalCapacity = nonNegativeInt(snapshot.capacity?.official, 0) + nonNegativeInt(snapshot.capacity?.collaborator, 0);
    if (totalUsed >= totalCapacity) return { allowed: false, reason: 'QUOTA_FULL' };

    const used = nonNegativeInt(counters?.[requestedGroup], 0);
    const limit = nonNegativeInt(snapshot.capacity?.[requestedGroup], 0);
    if (used < limit) return { allowed: true, quotaGroup: requestedGroup, borrowedFrom: null };

    if (snapshot.borrowingPolicy === 'always') {
        const otherGroup = requestedGroup === 'official' ? 'collaborator' : 'official';
        const otherUsed = nonNegativeInt(counters?.[otherGroup], 0);
        const otherLimit = nonNegativeInt(snapshot.capacity?.[otherGroup], 0);
        if (otherUsed < otherLimit) return { allowed: true, quotaGroup: otherGroup, borrowedFrom: otherGroup };
    }

    return { allowed: false, reason: 'QUOTA_FULL' };
}
