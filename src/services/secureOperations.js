import { collection, deleteDoc, doc, getDocs, query, runTransaction, setDoc, where, serverTimestamp, Timestamp } from 'firebase/firestore';
import { auth, db } from '../firebase.js';
import { buildMemberSnapshot } from '../domain/memberSchema.js';
import {
    makeMemberDayCounterId,
    makeRegistrationId,
    makeShiftInstanceId,
    normalizeQuotaGroup,
    normalizeShiftSettings,
    resolveQuotaAllocation,
    resolveQuotaSnapshot
} from '../domain/shiftQuota.js';
import { resolveScheduleSnapshot } from '../domain/shiftAttendance.js';

const ACTIVE_REGISTRATION_STATUSES = new Set([
    'registered', 'leave_pending', 'completed', 'Đã đăng ký', 'Chờ duyệt', 'Đã hoàn thành'
]);

const cleanText = (value, maxLength = 500) => String(value || '').trim().slice(0, maxLength);
const nonNegativeInt = (value, fallback = 0) => {
    const number = Number(value);
    return Number.isFinite(number) && number >= 0 ? Math.floor(number) : fallback;
};

function requireFirebaseUser() {
    const user = auth.currentUser;
    if (!user) throw new Error('Bạn cần đăng nhập lại để thực hiện thao tác này.');
    return user;
}

function vietnamToday() {
    return new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Ho_Chi_Minh', year: 'numeric', month: '2-digit', day: '2-digit'
    }).format(new Date());
}

function toTimestampSchedule(schedule) {
    if (!schedule) return null;
    const convert = (value) => Timestamp.fromDate(new Date(value));
    return {
        timezone: schedule.timezone,
        startsAt: convert(schedule.startsAt),
        endsAt: convert(schedule.endsAt),
        checkInOpensAt: convert(schedule.checkInOpensAt),
        lateAfter: convert(schedule.lateAfter),
        checkInClosesAt: convert(schedule.checkInClosesAt),
        sourceShiftTime: schedule.sourceShiftTime
    };
}

function normalizeCounters(raw = {}) {
    return {
        official: nonNegativeInt(raw.official),
        collaborator: nonNegativeInt(raw.collaborator),
        unclassified: nonNegativeInt(raw.unclassified)
    };
}

function buildSettingsIndex(settings) {
    const shiftCapacityById = {};
    const shiftTimeById = {};
    for (const shift of settings.shiftTypes || []) {
        const shiftId = cleanText(shift.id || shift.name, 100);
        if (!shiftId) continue;
        shiftTimeById[shiftId] = cleanText(shift.time, 50);
        if (shift.capacityOverride) {
            shiftCapacityById[shiftId] = {
                official: nonNegativeInt(shift.capacityOverride.official),
                collaborator: nonNegativeInt(shift.capacityOverride.collaborator)
            };
        }
    }
    const instanceCapacityById = {};
    for (const override of settings.instanceOverrides || []) {
        const instanceId = makeShiftInstanceId(override.date, override.shiftId);
        instanceCapacityById[instanceId] = {
            official: nonNegativeInt(override.capacity?.official),
            collaborator: nonNegativeInt(override.capacity?.collaborator),
            reason: cleanText(override.reason, 300)
        };
    }
    return { shiftCapacityById, shiftTimeById, instanceCapacityById };
}

async function getActorAccess(transaction, user) {
    const accessSnapshot = await transaction.get(doc(db, 'access_roles', user.uid));
    const access = accessSnapshot.data();
    if (!accessSnapshot.exists() || access?.status !== 'active') {
        throw new Error('Tài khoản không có quyền thực hiện thao tác này.');
    }
    return { ...access, uid: user.uid };
}

function requireAdmin(access) {
    if (!['admin', 'superadmin'].includes(access?.role)) {
        throw new Error('Chỉ Quản trị viên mới có quyền thực hiện thao tác này.');
    }
}

export async function saveShiftSettingsSecurely(rawSettings) {
    const user = requireFirebaseUser();
    const settings = normalizeShiftSettings(rawSettings, rawSettings?.shiftTypes || []);
    const indexed = buildSettingsIndex(settings);
    const settingsRef = doc(db, 'app_config', 'shift_settings');
    for (const override of settings.instanceOverrides || []) {
        if (!cleanText(override.reason, 300)) throw new Error('Mỗi override quota phải có lý do.');
    }
    await runTransaction(db, async (transaction) => {
        const actor = await getActorAccess(transaction, user);
        requireAdmin(actor);
        transaction.set(settingsRef, {
            ...settings,
            ...indexed,
            updatedByUid: user.uid,
            updatedAt: serverTimestamp()
        }, { merge: true });
    });
    for (const override of settings.instanceOverrides || []) {
        const instanceId = makeShiftInstanceId(override.date, override.shiftId);
        const instanceRef = doc(db, 'shift_instances', instanceId);
        await runTransaction(db, async (transaction) => {
            const actor = await getActorAccess(transaction, user);
            requireAdmin(actor);
            const instanceSnapshot = await transaction.get(instanceRef);
            if (!instanceSnapshot.exists()) return;
            const instance = instanceSnapshot.data();
            const counters = normalizeCounters(instance.counters);
            const capacity = {
                official: nonNegativeInt(override.capacity?.official),
                collaborator: nonNegativeInt(override.capacity?.collaborator)
            };
            if (capacity.official < counters.official || capacity.collaborator < counters.collaborator) {
                throw new Error(`Không thể giảm quota ${override.shiftId} ngày ${override.date} thấp hơn số đã đăng ký.`);
            }
            const auditRef = doc(collection(db, 'audit_logs'));
            transaction.update(instanceRef, {
                quotaSnapshot: {
                    ...instance.quotaSnapshot,
                    capacity,
                    source: 'instance_override',
                    overrideReason: cleanText(override.reason, 300)
                },
                quotaOverride: {
                    reason: cleanText(override.reason, 300),
                    changedByUid: user.uid,
                    changedAt: serverTimestamp()
                },
                updatedAt: serverTimestamp()
            });
            transaction.set(auditRef, {
                action: 'shift_quota_override',
                actorUid: user.uid,
                instanceId,
                oldCapacity: instance.quotaSnapshot?.capacity || null,
                newCapacity: capacity,
                reason: cleanText(override.reason, 300),
                createdAt: serverTimestamp()
            });
        });
    }
    return { ok: true, settings };
}

export async function upsertMemberProfileSecurely(rawProfile, targetUid = '', roleChange = null, statusChange = null) {
    const user = requireFirebaseUser();
    const uid = cleanText(targetUid, 128);
    if (!uid) throw new Error('Spark không thể tạo Firebase Auth user từ trình duyệt. Hãy provision tài khoản bằng script quản trị trước.');
    const profileRef = doc(db, 'members', uid);
    const accessRef = doc(db, 'access_roles', uid);
    const auditRef = roleChange ? doc(collection(db, 'audit_logs')) : null;
    const statusAuditRef = statusChange ? doc(collection(db, 'audit_logs')) : null;
    let savedProfile;
    await runTransaction(db, async (transaction) => {
        const actor = await getActorAccess(transaction, user);
        requireAdmin(actor);
        const [profileSnapshot, accessSnapshot] = await Promise.all([
            transaction.get(profileRef), transaction.get(accessRef)
        ]);
        if (!profileSnapshot.exists() || !accessSnapshot.exists()) throw new Error('Tài khoản chưa được provision đầy đủ trên Firebase.');
        const current = profileSnapshot.data();
        const access = accessSnapshot.data();
        let nextRole = access.role || current.role || 'member';
        const statusChanged = access.status !== rawProfile.status;
        if (access.role === 'superadmin' && (statusChanged || current.status !== rawProfile.status)) {
            if (actor.role !== 'superadmin' || user.uid === uid) {
                throw new Error('Chỉ một Superadmin khác đang hoạt động mới được đổi trạng thái tài khoản này.');
            }
            if (!statusChange || statusChange.expectedStatus !== access.status || !statusChanged) {
                throw new Error('Trạng thái tài khoản đã thay đổi. Hãy mở lại hồ sơ và thử lại.');
            }
            const reason = String(statusChange.reason || '').trim();
            if (!reason || reason.length > 300) throw new Error('Nhập lý do đổi trạng thái từ 1 đến 300 ký tự.');
            transaction.set(statusAuditRef, {
                action: 'superadmin_status_changed', actorUid: user.uid, targetUid: uid,
                oldStatus: access.status, newStatus: rawProfile.status, reason, createdAt: serverTimestamp()
            });
        } else if (statusChange) {
            throw new Error('Trạng thái hoặc vai trò tài khoản đã thay đổi. Hãy mở lại hồ sơ và thử lại.');
        }
        if (roleChange) {
            const { expectedRole, newRole, reason } = roleChange;
            if (actor.role !== 'superadmin' || user.uid === uid
                || !['member', 'admin'].includes(nextRole) || !['member', 'admin'].includes(newRole)) {
                throw new Error('Bạn không có quyền thực hiện thay đổi vai trò này.');
            }
            if (access.role !== expectedRole || current.role !== expectedRole || newRole === expectedRole) {
                throw new Error('Vai trò đã thay đổi. Hãy mở lại hồ sơ và thử lại.');
            }
            const auditReason = String(reason || '').trim();
            if (!auditReason || auditReason.length > 300) throw new Error('Nhập lý do đổi vai trò từ 1 đến 300 ký tự.');
            nextRole = newRole;
            transaction.set(auditRef, {
                action: 'member_role_changed', actorUid: user.uid, targetUid: uid,
                oldRole: expectedRole, newRole, reason: auditReason, createdAt: serverTimestamp()
            });
        }
        const memberId = cleanText(current.memberId || current.id, 16).toUpperCase();
        savedProfile = {
            ...rawProfile,
            uid,
            id: memberId,
            memberId,
            role: nextRole,
            status: rawProfile.status,
            updatedByUid: user.uid
        };
        transaction.set(profileRef, { ...savedProfile, updatedAt: serverTimestamp() }, { merge: true });
        if (roleChange || statusChanged) {
            transaction.update(accessRef, {
                ...(roleChange ? { role: nextRole, roleChangeId: auditRef.id } : {}),
                ...(statusChange ? { statusChangeId: statusAuditRef.id } : {}),
                status: rawProfile.status,
                updatedByUid: user.uid,
                updatedAt: serverTimestamp()
            });
        }
    });
    return { ok: true, profile: savedProfile };
}

export async function registerShiftSecurely(payload) {
    const user = requireFirebaseUser();
    const date = cleanText(payload?.date, 10);
    const shiftType = cleanText(payload?.shiftType, 100);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !shiftType) throw new Error('Ngày hoặc ca trực không hợp lệ.');
    const settingsRef = doc(db, 'app_config', 'shift_settings');
    let result;
    await runTransaction(db, async (transaction) => {
        const actor = await getActorAccess(transaction, user);
        const isAdmin = ['admin', 'superadmin'].includes(actor.role);
        const targetUid = isAdmin && payload.targetUid ? cleanText(payload.targetUid, 128) : user.uid;
        const memberRef = doc(db, 'members', targetUid);
        const accessRef = doc(db, 'access_roles', targetUid);
        const [memberSnapshot, targetAccessSnapshot, settingsSnapshot] = await Promise.all([
            transaction.get(memberRef), transaction.get(accessRef), transaction.get(settingsRef)
        ]);
        if (!memberSnapshot.exists() || !targetAccessSnapshot.exists()) throw new Error('Không tìm thấy tài khoản thành viên.');
        const member = memberSnapshot.data();
        const targetAccess = targetAccessSnapshot.data();
        if (targetAccess.status !== 'active' || member.status !== 'active') throw new Error('Tài khoản thành viên không hoạt động.');
        if (!isAdmin && date < vietnamToday()) throw new Error('Không thể đăng ký ngày trong quá khứ.');
        const settings = normalizeShiftSettings(settingsSnapshot.data() || {}, []);
        if (!isAdmin && settings.isRegistrationOpen === false) throw new Error('Cổng đăng ký đang đóng.');
        const memberType = normalizeQuotaGroup(member.memberType);
        if (!memberType) throw new Error('Thành viên chưa có loại nhân sự hợp lệ.');
        const quotaSnapshot = resolveQuotaSnapshot(settings, date, shiftType);
        const schedule = resolveScheduleSnapshot(settings.shiftTypes, date, shiftType, settings.checkInWindow);
        if (!schedule) throw new Error('Ca trực chưa có khung giờ hợp lệ.');

        const memberId = cleanText(member.memberId || member.id, 16).toUpperCase();
        const instanceId = makeShiftInstanceId(date, shiftType);
        const registrationId = makeRegistrationId(instanceId, targetUid);
        const dayCounterId = makeMemberDayCounterId(targetUid, date);
        const legacyRegistrationId = `${instanceId}__${encodeURIComponent(memberId)}`;
        const legacyCounterId = `${encodeURIComponent(memberId)}__${date}`;
        const instanceRef = doc(db, 'shift_instances', instanceId);
        const registrationRef = doc(db, 'registrations', registrationId);
        const counterRef = doc(db, 'member_day_counters', dayCounterId);
        const legacyRegistrationRef = doc(db, 'registrations', legacyRegistrationId);
        const legacyCounterRef = doc(db, 'member_day_counters', legacyCounterId);
        const [instanceSnapshot, registrationSnapshot, counterSnapshot, legacyRegistrationSnapshot, legacyCounterSnapshot] = await Promise.all([
            transaction.get(instanceRef),
            transaction.get(registrationRef),
            transaction.get(counterRef),
            transaction.get(legacyRegistrationRef),
            transaction.get(legacyCounterRef)
        ]);
        if (registrationSnapshot.exists() && ACTIVE_REGISTRATION_STATUSES.has(registrationSnapshot.data().status || 'registered')) throw new Error('Thành viên đã đăng ký ca này.');
        if (legacyRegistrationSnapshot.exists() && ACTIVE_REGISTRATION_STATUSES.has(legacyRegistrationSnapshot.data().status || 'registered')) throw new Error('Thành viên đã đăng ký ca này trong dữ liệu cũ.');
        const previous = registrationSnapshot.data();
        if (previous && previous.status !== 'cancelled') throw new Error('Không thể đăng ký lại ca đã kết thúc hoặc đã duyệt nghỉ.');
        const instance = instanceSnapshot.data() || {};
        const counters = normalizeCounters(instance.counters);
        const effectiveQuota = instance.quotaSnapshot || quotaSnapshot;
        const allocation = resolveQuotaAllocation(effectiveQuota, counters, memberType);
        if (!allocation.allowed) throw new Error('Quota của loại nhân sự này đã đầy.');
        const activeShiftCount = Math.max(
            nonNegativeInt(counterSnapshot.data()?.activeShiftCount),
            nonNegativeInt(legacyCounterSnapshot.data()?.activeShiftCount)
        );
        if (effectiveQuota.maxPerDay > 0 && activeShiftCount >= effectiveQuota.maxPerDay) throw new Error('Đã đạt giới hạn số ca trong ngày.');

        const nextCounters = { ...counters, [allocation.quotaGroup]: counters[allocation.quotaGroup] + 1 };
        result = {
            id: registrationId,
            instanceId,
            ownerUid: targetUid,
            memberId,
            date,
            shiftType,
            notes: cleanText(payload?.notes),
            memberSnapshot: buildMemberSnapshot({ ...member, status: targetAccess.status }),
            memberTypeSnapshot: memberType,
            status: 'registered',
            quotaGroup: allocation.quotaGroup,
            borrowedFrom: allocation.borrowedFrom,
            quotaSnapshot: effectiveQuota,
            scheduleSnapshot: toTimestampSchedule(schedule)
        };
        transaction.set(instanceRef, {
            id: instanceId,
            date,
            shiftId: shiftType,
            quotaSnapshot: effectiveQuota,
            scheduleSnapshot: instance.scheduleSnapshot || toTimestampSchedule(schedule),
            counters: nextCounters,
            lastMutation: { type: 'register', registrationId, ownerUid: targetUid },
            updatedAt: serverTimestamp()
        }, { merge: true });
        transaction.set(registrationRef, {
            ...result, createdAt: previous?.createdAt || serverTimestamp(), updatedAt: serverTimestamp(),
            ...(previous ? { cancelledAt: previous.cancelledAt, cancelledByUid: previous.cancelledByUid, reRegisteredAt: serverTimestamp() } : {})
        });
        transaction.set(counterRef, {
            id: dayCounterId,
            ownerUid: targetUid,
            memberId,
            date,
            activeShiftCount: activeShiftCount + 1,
            lastRegistrationId: registrationId,
            updatedAt: serverTimestamp()
        }, { merge: true });
    });
    return { ok: true, registration: result };
}

async function releaseRegistration(transaction, user, regId, finalStatus) {
    const registrationRef = doc(db, 'registrations', regId);
    const registrationSnapshot = await transaction.get(registrationRef);
    if (!registrationSnapshot.exists()) throw new Error('Không tìm thấy đăng ký.');
    const registration = registrationSnapshot.data();
    if (!ACTIVE_REGISTRATION_STATUSES.has(registration.status || 'registered')) return;
    const instanceRef = doc(db, 'shift_instances', registration.instanceId);
    const counterRef = doc(db, 'member_day_counters', makeMemberDayCounterId(registration.ownerUid, registration.date));
    const [instanceSnapshot, counterSnapshot] = await Promise.all([
        transaction.get(instanceRef), transaction.get(counterRef)
    ]);
    const counters = normalizeCounters(instanceSnapshot.data()?.counters);
    const group = normalizeQuotaGroup(registration.quotaGroup || registration.memberTypeSnapshot);
    if (!group || counters[group] <= 0) throw new Error('Bộ đếm quota không hợp lệ.');
    const activeShiftCount = nonNegativeInt(counterSnapshot.data()?.activeShiftCount);
    transaction.update(registrationRef, {
        status: finalStatus,
        cancelledAt: serverTimestamp(),
        cancelledByUid: user.uid,
        updatedAt: serverTimestamp()
    });
    transaction.update(instanceRef, {
        [`counters.${group}`]: counters[group] - 1,
        lastMutation: { type: 'cancel', registrationId: regId, ownerUid: registration.ownerUid },
        updatedAt: serverTimestamp()
    });
    transaction.set(counterRef, {
        activeShiftCount: Math.max(0, activeShiftCount - 1),
        lastRegistrationId: regId,
        updatedAt: serverTimestamp()
    }, { merge: true });
}

export async function cancelShiftRegistrationSecurely(registrationId, finalStatus = 'cancelled') {
    const user = requireFirebaseUser();
    const regId = cleanText(registrationId, 400);
    await runTransaction(db, async (transaction) => {
        const actor = await getActorAccess(transaction, user);
        requireAdmin(actor);
        await releaseRegistration(transaction, user, regId, finalStatus);
    });
    return { ok: true };
}

export async function recordShiftCheckInSecurely(payload) {
    const user = requireFirebaseUser();
    const registrationId = cleanText(payload?.registrationId, 400);
    await runTransaction(db, async (transaction) => {
        const actor = await getActorAccess(transaction, user);
        const isAdmin = ['admin', 'superadmin'].includes(actor.role);
        const registrationRef = doc(db, 'registrations', registrationId);
        const checkInRef = doc(db, 'shifts', registrationId);
        const [registrationSnapshot, checkInSnapshot] = await Promise.all([
            transaction.get(registrationRef), transaction.get(checkInRef)
        ]);
        if (!registrationSnapshot.exists()) throw new Error('Không tìm thấy đăng ký.');
        const registration = registrationSnapshot.data();
        if (!isAdmin && registration.ownerUid !== user.uid) throw new Error('Không thể điểm danh thay người khác.');
        if (!ACTIVE_REGISTRATION_STATUSES.has(registration.status || 'registered')) throw new Error('Đăng ký không còn hiệu lực.');
        if (checkInSnapshot.exists()) throw new Error('Ca này đã được điểm danh.');
        const manualReason = cleanText(payload?.manualReason);
        if (isAdmin && !manualReason) throw new Error('Admin phải nhập lý do điểm danh hộ hoặc điểm danh bù.');
        const schedule = registration.scheduleSnapshot;
        const now = Timestamp.now();
        if (!isAdmin && (!schedule || now.toMillis() < schedule.checkInOpensAt.toMillis() || now.toMillis() > schedule.checkInClosesAt.toMillis())) throw new Error('Ngoài thời gian điểm danh.');
        const punctualityStatus = isAdmin ? 'not_applicable' : (now.toMillis() <= schedule.lateAfter.toMillis() ? 'on_time' : 'late');
        const status = punctualityStatus === 'on_time' ? 'Đúng giờ' : (punctualityStatus === 'late' ? 'Đi trễ' : 'Không áp dụng');
        transaction.set(checkInRef, {
            id: registrationId,
            registrationId,
            instanceId: registration.instanceId,
            ownerUid: registration.ownerUid,
            memberId: registration.memberId,
            memberSnapshot: registration.memberSnapshot,
            date: registration.date,
            shiftType: registration.shiftType,
            presenceStatus: 'present',
            punctualityStatus,
            completionStatus: 'completed',
            method: isAdmin ? 'admin_manual' : 'self_web',
            checkedByUid: user.uid,
            checkedBy: actor.memberId,
            manualReason: isAdmin ? manualReason : '',
            scheduleSnapshot: schedule,
            pageNo: payload?.pageNo ? Number(payload.pageNo) : null,
            sttNo: payload?.sttNo ? Number(payload.sttNo) : null,
            notes: cleanText(payload?.notes),
            status,
            checkedInAt: serverTimestamp(),
            recordedAt: serverTimestamp(),
            createdAt: serverTimestamp(),
            schemaVersion: 2
        });
        transaction.update(registrationRef, {
            status: 'completed',
            checkInId: registrationId,
            completedAt: serverTimestamp(),
            updatedAt: serverTimestamp()
        });
    });
    return { ok: true };
}

export async function submitLeaveRequestSecurely({ registrationId, isActivity, reason }) {
    const user = requireFirebaseUser();
    const message = String(reason || '').trim();
    if (!message || message.length > 1000) throw new Error('Nhập lý do xin nghỉ từ 1 đến 1000 ký tự.');
    const leaveRef = doc(collection(db, 'leave_requests'));
    const registrationRef = doc(db, isActivity ? 'activity_registrations' : 'registrations', registrationId);
    const leaveRequest = await runTransaction(db, async transaction => {
        const actor = await getActorAccess(transaction, user);
        const registration = (await transaction.get(registrationRef)).data();
        if (!registration) throw new Error('Không tìm thấy đăng ký gốc.');
        if (actor.role === 'member' && registration.memberId !== actor.memberId) throw new Error('Chỉ được xin nghỉ cho ca của mình.');
        const leave = {
            id: leaveRef.id, regId: registrationId, memberId: registration.memberId,
            shiftDate: registration.date, shiftType: registration.shiftType,
            isActivity, activityId: isActivity ? registration.activityId : null,
            reason: message, status: 'Chờ duyệt'
        };
        transaction.set(leaveRef, { ...leave, createdAt: serverTimestamp() });
        return { ...leave, createdAt: new Date().toISOString() };
    });
    return { ok: true, leaveRequest };
}

export async function reviewLeaveRequestSecurely(leaveId, status) {
    const user = requireFirebaseUser();
    if (!['Đã duyệt', 'Đã từ chối'].includes(status)) throw new Error('Trạng thái duyệt không hợp lệ.');
    await runTransaction(db, async transaction => {
        const actor = await getActorAccess(transaction, user);
        requireAdmin(actor);
        const ref = doc(db, 'leave_requests', leaveId);
        const leave = (await transaction.get(ref)).data();
        if (!leave || leave.status !== 'Chờ duyệt') throw new Error('Đơn không còn chờ duyệt.');
        const review = { status, reviewedBy: actor.memberId, reviewedAt: serverTimestamp(), updatedAt: serverTimestamp() };
        if (leave.isActivity) {
            const checkId = encodeURIComponent(leave.activityId) + '__' + encodeURIComponent(leave.memberId);
            const checkRef = doc(db, 'activity_checkins', checkId);
            const check = (await transaction.get(checkRef)).data();
            if (status === 'Đã duyệt') {
                const ids = new Set(leave.selectedShiftIds?.length ? leave.selectedShiftIds : [leave.regId]);
                const shifts = [];
                for (const id of ids) {
                    const reg = await transaction.get(doc(db, 'activity_registrations', id));
                    if (!reg.exists() || reg.data().activityId !== leave.activityId || reg.data().memberId !== leave.memberId)
                        throw new Error('Ca hoạt động không còn khớp với đơn xin nghỉ.');
                    shifts.push({ id, date: reg.data().date, shiftType: reg.data().shiftType });
                }
                review.selectedShifts = shifts;
                for (const id of ids) transaction.delete(doc(db, 'activity_registrations', id));
                const recordId = 'leave__' + leaveId;
                transaction.set(doc(db, 'activity_checkins', recordId), {
                    id: recordId, leaveRequestId: leaveId, leaveShifts: shifts, leaveReason: leave.reason, timestamp: serverTimestamp(),
                    activityId: leave.activityId, memberId: leave.memberId, status: 'leave',
                    leaveApproved: true, reviewedBy: actor.memberId, reviewedAt: serverTimestamp()
                }, { merge: true });
            }
            if (check?.status === 'leave' && !check.leaveApproved && check.leaveReason === leave.reason) {
                transaction.delete(checkRef);
            }
        } else if (status === 'Đã duyệt') {
            await releaseRegistration(transaction, user, leave.regId, 'leave_approved');
        }
        transaction.update(ref, review);
    });
    return { ok: true };
}
export async function registerActivityShiftSecurely({ activityId, date, shiftType, notes }) {
    const user = requireFirebaseUser();
    return runTransaction(db, async tx => {
        const actor = await getActorAccess(tx, user);
        const activity = (await tx.get(doc(db, 'activities', activityId))).data();
        if (!activity) throw new Error('Không tìm thấy hoạt động.');
        const start = activity.date || activity.startDate;
        if (!start || date < start || date > (activity.endDate || start)) throw new Error('Ngày nằm ngoài thời gian hoạt động.');
        const id = [activityId, date, encodeURIComponent(shiftType), actor.memberId].join('__');
        const ref = doc(db, 'activity_registrations', id);
        const legacyId = [encodeURIComponent(activityId), date, encodeURIComponent(shiftType), encodeURIComponent(actor.memberId)].join('__');
        if ((await tx.get(ref)).exists() || (legacyId !== id && (await tx.get(doc(db, 'activity_registrations', legacyId))).exists()))
            throw new Error('Bạn đã đăng ký ca này.');
        const member = (await tx.get(doc(db, 'members', user.uid))).data();
        if (!member || member.status !== 'active') throw new Error('Hồ sơ chưa hoạt động.');
        const registration = {
            id, activityId, ownerUid: user.uid, memberId: actor.memberId, memberName: member.name,
            memberSnapshot: buildMemberSnapshot(member), date, shiftType, notes: cleanText(notes), status: 'registered'
        };
        tx.set(ref, { ...registration, createdAt: serverTimestamp(), updatedAt: serverTimestamp() });
        return { registration: { ...registration, createdAt: new Date().toISOString() } };
    });
}

export async function deleteActivityRegistrationSecurely(id) {
    requireFirebaseUser();
    await deleteDoc(doc(db, 'activity_registrations', id));
}

export async function recordActivityCheckInSecurely({ activityId, memberId, date, shiftType }) {
    const user = requireFirebaseUser();
    const actor = await runTransaction(db, tx => getActorAccess(tx, user));
    const isAdmin = ['admin', 'superadmin'].includes(actor.role);
    const target = isAdmin && memberId ? memberId : actor.memberId;
    const day = isAdmin ? date : vietnamToday();
    const regs = await getDocs(query(collection(db, 'activity_registrations'), where('activityId','==',activityId), where('memberId','==',target)));
    const match = regs.docs.find(row => (!day || row.data().date === day) && (!shiftType || row.data().shiftType === shiftType));
    if (!match) throw new Error('Không tìm thấy ca hoạt động đã đăng ký phù hợp để điểm danh.');
    const id = activityId + '__' + target;
    const ref = doc(db, 'activity_checkins', id);
    return runTransaction(db, async tx => {
        const registration = (await tx.get(match.ref)).data();
        if (!registration || registration.activityId !== activityId || registration.memberId !== target) throw new Error('Ca đã thay đổi.');
        if (!(await tx.get(doc(db, 'activities', activityId))).exists()) throw new Error('Hoạt động không còn tồn tại.');
        const previous = (await tx.get(ref)).data();
        const legacyId = encodeURIComponent(activityId) + '__' + encodeURIComponent(target);
        const legacy = id === legacyId ? previous : (await tx.get(doc(db, 'activity_checkins', legacyId))).data();
        if (previous?.status === 'present' || legacy?.status === 'present') throw new Error('Thành viên đã điểm danh.');
        const checkIn = {
            id, activityId, memberId: target, registrationId: match.id, memberName: registration.memberName || target,
            memberSnapshot: registration.memberSnapshot || null, shiftType: registration.shiftType, shiftDate: registration.date,
            status: 'present', adminCheckedIn: isAdmin, checkedBy: actor.memberId, method: isAdmin ? 'admin_manual' : 'self_web'
        };
        tx.set(ref, { ...checkIn, timestamp: serverTimestamp(), updatedAt: serverTimestamp() });
        return { checkIn: { ...checkIn, timestamp: new Date().toISOString() } };
    });
}

// Validate selections in groups of five to stay within Firestore's per-write rule read limit.
// Only the final transaction publishes a request. It re-reads every selected registration.
export async function submitActivityLeaveSecurely({ activityId, reason, registrationIds }) {
    const user = requireFirebaseUser();
    const message = String(reason || '').trim();
    const ids = [...new Set(registrationIds)];
    if (!ids.length || ids.length > 20 || !message || message.length > 1000) throw new Error('Chọn từ 1 đến 20 ca và nhập lý do từ 1 đến 1000 ký tự.');
    const leaveRef = doc(collection(db, 'leave_requests'));
    const actor = await runTransaction(db, tx => getActorAccess(tx, user));
    const chunks = [];
    try {
        for (let index = 0; index < ids.length; index += 5) {
            const ref = doc(leaveRef, 'selections', String(index / 5));
            await setDoc(ref, { activityId, memberId: actor.memberId, ownerUid: user.uid, ids: ids.slice(index,index + 5) });
            chunks.push(ref);
        }
        return await runTransaction(db, async tx => {
            const selected = [];
            for (const id of ids) {
                const reg = (await tx.get(doc(db, 'activity_registrations', id))).data();
                if (!reg || reg.activityId !== activityId || reg.memberId !== actor.memberId) throw new Error('Ca đã thay đổi hoặc không thuộc thành viên.');
                selected.push({ id, date: reg.date, shiftType: reg.shiftType });
            }
            const leave = {
                id: leaveRef.id, regId: ids[0], memberId: actor.memberId, activityId, isActivity: true,
                reason: message, shiftDate: selected[0].date, shiftType: selected[0].shiftType,
                selectedShiftIds: ids, status: 'Chờ duyệt'
            };
            tx.set(leaveRef, { ...leave, createdAt: serverTimestamp() });
            return { leaveRequest: { ...leave, createdAt: new Date().toISOString() } };
        });
    } catch (error) {
        await Promise.allSettled(chunks.map(ref => deleteDoc(ref)));
        throw error;
    }
}

export async function deleteMemberAccountSecurely() {
    throw new Error('Spark không thể xóa Firebase Auth user từ trình duyệt. Hãy dùng Firebase Console.');
}
