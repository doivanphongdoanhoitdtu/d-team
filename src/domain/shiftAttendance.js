export const CHECK_IN_METHODS = Object.freeze(['self_web', 'admin_manual', 'dynamic_qr', 'legacy_import']);
export const PUNCTUALITY_STATUSES = Object.freeze(['on_time', 'late', 'not_applicable']);

const parseClock = value => {
    const match = String(value || '').trim().match(/(\d{1,2})\s*(?:h|:)?\s*(\d{2})?/i);
    if (!match) return null;
    const hour = Number(match[1]);
    const minute = Number(match[2] || 0);
    if (hour > 23 || minute > 59) return null;
    return { hour, minute };
};

const toVietnamDate = (date, clock) => new Date(
    `${date}T${String(clock.hour).padStart(2, '0')}:${String(clock.minute).padStart(2, '0')}:00+07:00`
);

const nonNegativeNumber = (value, fallback) => {
    const number = Number(value);
    return Number.isFinite(number) && number >= 0 ? number : fallback;
};

export function resolveScheduleSnapshot(shiftTypes, date, shiftType, windowConfig = {}) {
    const definition = (shiftTypes || []).find(shift => shift.id === shiftType || shift.name === shiftType);
    const [startText, endText] = String(definition?.time || '').split(/\s*-\s*/);
    const startClock = parseClock(startText);
    const endClock = parseClock(endText);
    if (!date || !startClock || !endClock) return null;

    const startsAt = toVietnamDate(date, startClock);
    const endsAt = toVietnamDate(date, endClock);
    const opensBeforeMinutes = nonNegativeNumber(windowConfig.opensBeforeMinutes, 15);
    const lateAfterMinutes = nonNegativeNumber(windowConfig.lateAfterMinutes, 5);
    const closesAfterMinutes = nonNegativeNumber(windowConfig.closesAfterMinutes, 30);

    return {
        timezone: 'Asia/Ho_Chi_Minh',
        startsAt: startsAt.toISOString(),
        endsAt: endsAt.toISOString(),
        checkInOpensAt: new Date(startsAt.getTime() - opensBeforeMinutes * 60000).toISOString(),
        lateAfter: new Date(startsAt.getTime() + lateAfterMinutes * 60000).toISOString(),
        checkInClosesAt: new Date(startsAt.getTime() + closesAfterMinutes * 60000).toISOString(),
        sourceShiftTime: definition?.time || ''
    };
}

export function evaluateCheckInWindow(scheduleSnapshot, now = new Date()) {
    if (!scheduleSnapshot) return { allowed: false, reason: 'SCHEDULE_NOT_CONFIGURED' };
    const toMillis = value => {
        if (value?.toMillis) return value.toMillis();
        if (value?.toDate) return value.toDate().getTime();
        if (value && Number.isFinite(value.seconds)) return value.seconds * 1000 + Math.floor((value.nanoseconds || 0) / 1000000);
        return value instanceof Date ? value.getTime() : new Date(value).getTime();
    };
    const currentTime = toMillis(now);
    const opensAt = toMillis(scheduleSnapshot.checkInOpensAt);
    const closesAt = toMillis(scheduleSnapshot.checkInClosesAt);
    const lateAfter = toMillis(scheduleSnapshot.lateAfter);
    if (![currentTime, opensAt, closesAt, lateAfter].every(Number.isFinite)) {
        return { allowed: false, reason: 'SCHEDULE_NOT_CONFIGURED' };
    }
    if (currentTime < opensAt) return { allowed: false, reason: 'CHECK_IN_NOT_OPEN' };
    if (currentTime > closesAt) return { allowed: false, reason: 'CHECK_IN_CLOSED' };
    return {
        allowed: true,
        punctualityStatus: currentTime <= lateAfter ? 'on_time' : 'late'
    };
}

export function makeCheckInId(registrationId) {
    return String(registrationId || '').trim();
}

export function getPunctualityLabel(status) {
    if (status === 'on_time') return 'Đúng giờ';
    if (status === 'late') return 'Đi trễ';
    return 'Không áp dụng';
}
