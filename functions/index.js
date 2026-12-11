const { initializeApp } = require('firebase-admin/app');
const { getAuth } = require('firebase-admin/auth');
const { FieldValue, getFirestore } = require('firebase-admin/firestore');
const { HttpsError, onCall } = require('firebase-functions/v2/https');
const { assertRoleChange, normalizeRole } = require('./access-control');

initializeApp();
const callableOptions = {
  region: 'asia-southeast1',
  enforceAppCheck: process.env.ENFORCE_APP_CHECK === 'true'
};

exports.setUserRole = onCall(callableOptions, async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Bạn cần đăng nhập.');

  const targetUid = String(request.data?.targetUid || '').trim();
  const nextRole = String(request.data?.role || '').trim();
  const reason = String(request.data?.reason || '').trim();
  if (!targetUid) throw new HttpsError('invalid-argument', 'Thiếu targetUid.');

  const auth = getAuth();
  const db = getFirestore();
  const targetUser = await auth.getUser(targetUid);
  const accessRef = db.doc('system_settings/access_control');
  const memberId = String(targetUser.customClaims?.memberId || '').trim().toUpperCase();
  const claimStatus = String(targetUser.customClaims?.status || 'active');
  const actorRoleRef = db.doc(`access_roles/${request.auth.uid}`);
  const targetRoleRef = db.doc(`access_roles/${targetUid}`);
  const auditRef = db.collection('audit_logs').doc();
  let currentRole = normalizeRole(targetUser.customClaims?.role);
  let status;

  await db.runTransaction(async (transaction) => {
    const [accessSnapshot, actorRoleSnapshot, targetRoleSnapshot] = await Promise.all([
      transaction.get(accessRef),
      transaction.get(actorRoleRef),
      transaction.get(targetRoleRef)
    ]);
    const actorAccess = actorRoleSnapshot.data();
    if (actorAccess?.status !== 'active') {
      throw new HttpsError('permission-denied', 'Tài khoản quản trị không hoạt động.');
    }
    const actorRole = normalizeRole(actorAccess.role);
    currentRole = normalizeRole(targetRoleSnapshot.data()?.role || currentRole);
    status = targetRoleSnapshot.data()?.status || claimStatus;
    const superadminUids = accessSnapshot.data()?.superadminUids || [];

    try {
      assertRoleChange({
        actorRole,
        actorUid: request.auth.uid,
        targetUid,
        currentRole,
        nextRole,
        reason,
        superadminUids
      });
    } catch (error) {
      const permissionErrors = ['PERMISSION_DENIED', 'CANNOT_DEMOTE_SELF', 'LAST_SUPERADMIN'];
      throw new HttpsError(permissionErrors.includes(error.message) ? 'permission-denied' : 'invalid-argument', error.message);
    }

    const nextSuperadminUids = new Set(superadminUids);
    if (nextRole === 'superadmin') nextSuperadminUids.add(targetUid);
    else nextSuperadminUids.delete(targetUid);

    transaction.set(db.doc(`members/${targetUid}`), {
      role: nextRole, uid: targetUid, updatedAt: FieldValue.serverTimestamp()
    }, { merge: true });
    transaction.set(targetRoleRef, {
      role: nextRole, memberId, status, updatedAt: FieldValue.serverTimestamp()
    }, { merge: true });
    transaction.set(accessRef, {
      superadminUids: Array.from(nextSuperadminUids), updatedAt: FieldValue.serverTimestamp()
    }, { merge: true });
    transaction.set(auditRef, {
      action: 'user_role_changed', actorUid: request.auth.uid, targetUid,
      oldRole: currentRole, newRole: nextRole, reason,
      createdAt: FieldValue.serverTimestamp()
    });
  });

  await auth.setCustomUserClaims(targetUid, {
    ...(targetUser.customClaims || {}), memberId, role: nextRole, status
  });
  await auth.revokeRefreshTokens(targetUid);
  return { ok: true, targetUid, role: nextRole };
});

async function getServerAccess(uid) {
  const snapshot = await getFirestore().doc(`access_roles/${uid}`).get();
  return snapshot.exists ? snapshot.data() : null;
}

exports.resetUserPassword = onCall(callableOptions, async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Bạn cần đăng nhập.');
  const db = getFirestore();
  const actorAccess = await getServerAccess(request.auth.uid);
  if (normalizeRole(actorAccess?.role) !== 'superadmin') {
    throw new HttpsError('permission-denied', 'Chỉ Superadmin được cấp lại mật khẩu.');
  }

  const targetUid = String(request.data?.targetUid || '').trim();
  if (!targetUid) throw new HttpsError('invalid-argument', 'Thiếu targetUid.');
  const targetAccess = await getServerAccess(targetUid);
  if (!targetAccess) throw new HttpsError('not-found', 'Không tìm thấy quyền truy cập của tài khoản.');
  if (normalizeRole(targetAccess.role) === 'superadmin') {
    throw new HttpsError('permission-denied', 'Không cấp lại mật khẩu Superadmin bằng chức năng này.');
  }
  const memberId = String(targetAccess.memberId || '').trim().toUpperCase();
  const suffix = memberId.match(/(\d{3})$/)?.[1];
  if (!suffix) throw new HttpsError('failed-precondition', 'MSSV không kết thúc bằng ba chữ số.');

  const auth = getAuth();
  const targetUser = await auth.getUser(targetUid);
  await auth.updateUser(targetUid, { password: `Dteam${suffix}` });
  await auth.setCustomUserClaims(targetUid, {
    ...(targetUser.customClaims || {}),
    memberId,
    role: normalizeRole(targetAccess.role),
    status: targetAccess.status || 'active',
    mustChangePassword: false
  });
  const batch = db.batch();
  batch.set(db.doc(`members/${targetUid}`), {
    mustChangePassword: false,
    passwordResetAt: FieldValue.serverTimestamp(),
    updatedAt: FieldValue.serverTimestamp()
  }, { merge: true });
  batch.set(db.doc(`access_roles/${targetUid}`), {
    mustChangePassword: false,
    passwordResetAt: FieldValue.serverTimestamp(),
    updatedAt: FieldValue.serverTimestamp()
  }, { merge: true });
  batch.set(db.collection('audit_logs').doc(), {
    action: 'user_password_reset',
    actorUid: request.auth.uid,
    targetUid,
    reason: String(request.data?.reason || 'Cấp lại mật khẩu bởi Superadmin').trim(),
    createdAt: FieldValue.serverTimestamp()
  });
  await batch.commit();
  await auth.revokeRefreshTokens(targetUid);
  return { ok: true, targetUid };
});

const ACTIVE_REGISTRATION_STATUSES = new Set([
  'registered', 'leave_pending', 'completed', 'Đã đăng ký', 'Chờ duyệt', 'Đã hoàn thành'
]);

function cleanText(value, maxLength = 500) {
  return String(value || '').trim().slice(0, maxLength);
}

function requireDate(value) {
  const date = cleanText(value, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new HttpsError('invalid-argument', 'Ngày không hợp lệ.');
  return date;
}

function vietnamToday() {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Ho_Chi_Minh', year: 'numeric', month: '2-digit', day: '2-digit'
  }).format(new Date());
}

function nonNegativeInt(value, fallback = 0) {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? Math.floor(number) : fallback;
}

function normalizeServerSettings(raw = {}) {
  const defaultCapacity = {
    official: nonNegativeInt(raw.defaultCapacity?.official, 3),
    collaborator: nonNegativeInt(raw.defaultCapacity?.collaborator, 1)
  };
  return {
    ...raw,
    isRegistrationOpen: raw.isRegistrationOpen !== false,
    capacityMode: raw.capacityMode === 'unlimited' ? 'unlimited' : 'limited',
    defaultCapacity,
    maxPerDay: nonNegativeInt(raw.maxPerDay, 2),
    borrowingPolicy: raw.borrowingPolicy === 'always' ? 'always' : 'none',
    checkInWindow: {
      opensBeforeMinutes: nonNegativeInt(raw.checkInWindow?.opensBeforeMinutes, 15),
      lateAfterMinutes: nonNegativeInt(raw.checkInWindow?.lateAfterMinutes, 5),
      closesAfterMinutes: nonNegativeInt(raw.checkInWindow?.closesAfterMinutes, 30)
    },
    shiftTypes: Array.isArray(raw.shiftTypes) ? raw.shiftTypes.slice(0, 20) : [],
    instanceOverrides: Array.isArray(raw.instanceOverrides) ? raw.instanceOverrides.slice(0, 500) : [],
    quotaSchemaVersion: 2
  };
}

function resolveServerQuota(settings, date, shiftType) {
  const shift = settings.shiftTypes.find((item) => item.id === shiftType || item.name === shiftType);
  if (!shift) throw new HttpsError('failed-precondition', 'Ca trực không tồn tại trong cấu hình.');
  const shiftId = cleanText(shift.id || shift.name, 100);
  const override = settings.instanceOverrides.find((item) => item.date === date && item.shiftId === shiftId);
  const base = shift.capacityOverride || settings.defaultCapacity;
  const capacity = override?.capacity || base;
  return {
    capacityMode: settings.capacityMode,
    capacity: {
      official: nonNegativeInt(capacity?.official, settings.defaultCapacity.official),
      collaborator: nonNegativeInt(capacity?.collaborator, settings.defaultCapacity.collaborator)
    },
    maxPerDay: settings.maxPerDay,
    borrowingPolicy: settings.borrowingPolicy,
    configVersion: 2,
    source: override ? 'instance_override' : (shift.capacityOverride ? 'shift_definition' : 'system_default'),
    overrideReason: cleanText(override?.reason, 300)
  };
}

function allocateQuota(snapshot, counters, requestedGroup) {
  if (!['official', 'collaborator'].includes(requestedGroup)) {
    throw new HttpsError('failed-precondition', 'Thành viên chưa có loại nhân sự hợp lệ.');
  }
  if (snapshot.capacityMode === 'unlimited') return { quotaGroup: requestedGroup, borrowedFrom: null };
  const official = nonNegativeInt(counters?.official);
  const collaborator = nonNegativeInt(counters?.collaborator);
  const unclassified = nonNegativeInt(counters?.unclassified);
  if (official + collaborator + unclassified >= snapshot.capacity.official + snapshot.capacity.collaborator) {
    throw new HttpsError('resource-exhausted', 'Ca trực đã đủ người.');
  }
  if (nonNegativeInt(counters?.[requestedGroup]) < snapshot.capacity[requestedGroup]) {
    return { quotaGroup: requestedGroup, borrowedFrom: null };
  }
  if (snapshot.borrowingPolicy === 'always') {
    const other = requestedGroup === 'official' ? 'collaborator' : 'official';
    if (nonNegativeInt(counters?.[other]) < snapshot.capacity[other]) {
      return { quotaGroup: other, borrowedFrom: other };
    }
  }
  throw new HttpsError('resource-exhausted', 'Quota của loại nhân sự này đã đầy.');
}

function parseClock(value) {
  const match = cleanText(value, 30).match(/(\d{1,2})\s*(?:h|:)?\s*(\d{2})?/i);
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2] || 0);
  return hour <= 23 && minute <= 59 ? { hour, minute } : null;
}

function resolveServerSchedule(settings, date, shiftType) {
  const shift = settings.shiftTypes.find((item) => item.id === shiftType || item.name === shiftType);
  const [startText, endText] = String(shift?.time || '').split(/\s*-\s*/);
  const start = parseClock(startText);
  const end = parseClock(endText);
  if (!start || !end) throw new HttpsError('failed-precondition', 'Ca trực chưa có khung giờ hợp lệ.');
  const toDate = (clock) => new Date(`${date}T${String(clock.hour).padStart(2, '0')}:${String(clock.minute).padStart(2, '0')}:00+07:00`);
  const startsAt = toDate(start);
  const endsAt = toDate(end);
  return {
    timezone: 'Asia/Ho_Chi_Minh',
    startsAt: startsAt.toISOString(),
    endsAt: endsAt.toISOString(),
    checkInOpensAt: new Date(startsAt.getTime() - settings.checkInWindow.opensBeforeMinutes * 60000).toISOString(),
    lateAfter: new Date(startsAt.getTime() + settings.checkInWindow.lateAfterMinutes * 60000).toISOString(),
    checkInClosesAt: new Date(startsAt.getTime() + settings.checkInWindow.closesAfterMinutes * 60000).toISOString(),
    sourceShiftTime: cleanText(shift.time, 50)
  };
}

function registrationId(date, shiftType, memberId) {
  return `${date}__${encodeURIComponent(shiftType)}__${encodeURIComponent(memberId)}`;
}

function instanceId(date, shiftType) {
  return `${date}__${encodeURIComponent(shiftType)}`;
}

function dayCounterId(memberId, date) {
  return `${encodeURIComponent(memberId)}__${date}`;
}

async function requireActor(request, allowedRoles = ['member', 'admin', 'superadmin']) {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Bạn cần đăng nhập.');
  const access = await getServerAccess(request.auth.uid);
  const role = normalizeRole(access?.role);
  if (!access || access.status !== 'active' || !allowedRoles.includes(role)) {
    throw new HttpsError('permission-denied', 'Tài khoản không có quyền thực hiện thao tác này.');
  }
  return { ...access, uid: request.auth.uid, role };
}

async function findMemberById(memberId) {
  const db = getFirestore();
  const accessQuery = await db.collection('access_roles').where('memberId', '==', memberId).limit(1).get();
  if (accessQuery.empty) throw new HttpsError('not-found', 'Không tìm thấy tài khoản thành viên.');
  const accessDoc = accessQuery.docs[0];
  const profile = await db.doc(`members/${accessDoc.id}`).get();
  if (!profile.exists) throw new HttpsError('not-found', 'Không tìm thấy hồ sơ thành viên.');
  return { uid: accessDoc.id, access: accessDoc.data(), profile: profile.data() };
}

exports.registerShift = onCall(callableOptions, async (request) => {
  const actor = await requireActor(request);
  const db = getFirestore();
  const date = requireDate(request.data?.date);
  const shiftType = cleanText(request.data?.shiftType, 100);
  if (!shiftType) throw new HttpsError('invalid-argument', 'Thiếu ca trực.');
  let memberId = String(actor.memberId || '').trim().toUpperCase();
  if (actor.role !== 'member' && request.data?.memberId) memberId = cleanText(request.data.memberId, 16).toUpperCase();
  if (actor.role === 'member' && date < vietnamToday()) throw new HttpsError('failed-precondition', 'Không thể đăng ký ngày trong quá khứ.');
  const member = await findMemberById(memberId);
  if (member.access.status !== 'active') throw new HttpsError('failed-precondition', 'Tài khoản thành viên không hoạt động.');
  const memberType = member.profile.memberType;

  const settingsSnapshot = await db.doc('app_config/shift_settings').get();
  const settings = normalizeServerSettings(settingsSnapshot.data() || {});
  if (actor.role === 'member' && !settings.isRegistrationOpen) throw new HttpsError('failed-precondition', 'Cổng đăng ký đang đóng.');
  const quotaSnapshot = resolveServerQuota(settings, date, shiftType);
  const instId = instanceId(date, shiftType);
  const regId = registrationId(date, shiftType, memberId);
  const counterId = dayCounterId(memberId, date);
  let result;

  await db.runTransaction(async (transaction) => {
    const instanceRef = db.doc(`shift_instances/${instId}`);
    const registrationRef = db.doc(`registrations/${regId}`);
    const counterRef = db.doc(`member_day_counters/${counterId}`);
    const [instanceDoc, registrationDoc, counterDoc] = await Promise.all([
      transaction.get(instanceRef), transaction.get(registrationRef), transaction.get(counterRef)
    ]);
    if (registrationDoc.exists && ACTIVE_REGISTRATION_STATUSES.has(registrationDoc.data().status || 'registered')) {
      throw new HttpsError('already-exists', 'Thành viên đã đăng ký ca này.');
    }
    const instance = instanceDoc.exists ? instanceDoc.data() : {};
    const counters = instance.counters || { official: 0, collaborator: 0, unclassified: 0 };
    const snapshot = instance.quotaSnapshot || quotaSnapshot;
    const allocation = allocateQuota(snapshot, counters, memberType);
    const activeShiftCount = counterDoc.exists ? nonNegativeInt(counterDoc.data().activeShiftCount) : 0;
    if (snapshot.maxPerDay > 0 && activeShiftCount >= snapshot.maxPerDay) {
      throw new HttpsError('resource-exhausted', 'Đã đạt giới hạn số ca trong ngày.');
    }
    const nextCounters = {
      official: nonNegativeInt(counters.official),
      collaborator: nonNegativeInt(counters.collaborator),
      unclassified: nonNegativeInt(counters.unclassified)
    };
    nextCounters[allocation.quotaGroup] += 1;
    const now = FieldValue.serverTimestamp();
    const memberSnapshot = {
      memberId,
      displayName: cleanText(member.profile.name || member.profile.displayName, 150),
      memberType,
      departmentId: cleanText(member.profile.departmentId, 100),
      departmentName: cleanText(member.profile.department, 150),
      status: member.access.status,
      schemaVersion: 2
    };
    result = {
      id: regId, instanceId: instId, memberId, date, shiftType,
      notes: cleanText(request.data?.notes, 500), memberSnapshot,
      memberTypeSnapshot: memberType, status: 'registered',
      quotaGroup: allocation.quotaGroup, borrowedFrom: allocation.borrowedFrom
    };
    transaction.set(instanceRef, {
      id: instId, date, shiftId: shiftType, quotaSnapshot: snapshot,
      scheduleSnapshot: instance.scheduleSnapshot || resolveServerSchedule(settings, date, shiftType),
      counters: nextCounters, updatedAt: now
    }, { merge: true });
    transaction.set(registrationRef, { ...result, createdAt: now, updatedAt: now }, { merge: true });
    transaction.set(counterRef, { memberId, date, activeShiftCount: activeShiftCount + 1, updatedAt: now }, { merge: true });
  });
  return { ok: true, registration: result };
});

async function releaseRegistration(transaction, registrationRef, registration, actor, finalStatus) {
  const db = getFirestore();
  const instId = registration.instanceId || instanceId(registration.date, registration.shiftType);
  const instanceRef = db.doc(`shift_instances/${instId}`);
  const counterRef = db.doc(`member_day_counters/${dayCounterId(registration.memberId, registration.date)}`);
  const [instanceDoc, counterDoc] = await Promise.all([transaction.get(instanceRef), transaction.get(counterRef)]);
  if (!ACTIVE_REGISTRATION_STATUSES.has(registration.status || 'registered')) return;
  const counters = instanceDoc.exists ? (instanceDoc.data().counters || {}) : {};
  const group = ['official', 'collaborator'].includes(registration.quotaGroup)
    ? registration.quotaGroup : registration.memberTypeSnapshot;
  const nextCounters = {
    official: nonNegativeInt(counters.official), collaborator: nonNegativeInt(counters.collaborator),
    unclassified: nonNegativeInt(counters.unclassified)
  };
  if (nextCounters[group] !== undefined) nextCounters[group] = Math.max(0, nextCounters[group] - 1);
  else nextCounters.unclassified = Math.max(0, nextCounters.unclassified - 1);
  const activeShiftCount = counterDoc.exists ? nonNegativeInt(counterDoc.data().activeShiftCount) : 0;
  const now = FieldValue.serverTimestamp();
  transaction.set(registrationRef, {
    status: finalStatus, cancelledAt: now, cancelledBy: actor.memberId, updatedAt: now
  }, { merge: true });
  transaction.set(instanceRef, { counters: nextCounters, updatedAt: now }, { merge: true });
  transaction.set(counterRef, {
    memberId: registration.memberId, date: registration.date,
    activeShiftCount: Math.max(0, activeShiftCount - 1), updatedAt: now
  }, { merge: true });
}

exports.cancelShiftRegistration = onCall(callableOptions, async (request) => {
  const actor = await requireActor(request, ['admin', 'superadmin']);
  const regId = cleanText(request.data?.registrationId, 300);
  if (!regId) throw new HttpsError('invalid-argument', 'Thiếu registrationId.');
  const db = getFirestore();
  await db.runTransaction(async (transaction) => {
    const ref = db.doc(`registrations/${regId}`);
    const snapshot = await transaction.get(ref);
    if (!snapshot.exists) throw new HttpsError('not-found', 'Không tìm thấy đăng ký.');
    await releaseRegistration(transaction, ref, snapshot.data(), actor, 'cancelled');
  });
  return { ok: true };
});

exports.submitLeaveRequest = onCall(callableOptions, async (request) => {
  const actor = await requireActor(request);
  const db = getFirestore();
  const regId = cleanText(request.data?.registrationId, 300);
  const reason = cleanText(request.data?.reason, 1000);
  if (!regId || !reason) throw new HttpsError('invalid-argument', 'Thiếu ca đăng ký hoặc lý do.');
  const isActivity = request.data?.isActivity === true;
  const collectionName = isActivity ? 'activity_registrations' : 'registrations';
  const registration = await db.doc(`${collectionName}/${regId}`).get();
  if (!registration.exists) throw new HttpsError('not-found', 'Không tìm thấy đăng ký gốc.');
  const data = registration.data();
  if (actor.role === 'member' && data.memberId !== actor.memberId) {
    throw new HttpsError('permission-denied', 'Không thể gửi đơn cho người khác.');
  }
  const member = await findMemberById(data.memberId);
  const leaveRef = db.collection('leave_requests').doc();
  const leave = {
    id: leaveRef.id, regId, activityId: data.activityId || null,
    activityName: cleanText(request.data?.activityName, 200), isActivity,
    memberId: data.memberId,
    memberName: cleanText(member.profile.name || member.profile.displayName, 150),
    department: cleanText(member.profile.department, 150),
    memberSnapshot: data.memberSnapshot || null,
    shiftDate: data.date || data.shiftDate,
    shiftType: data.shiftType,
    reason, status: 'Chờ duyệt', createdAt: FieldValue.serverTimestamp()
  };
  await leaveRef.set(leave);
  return { ok: true, leaveRequest: { ...leave, createdAt: new Date().toISOString() } };
});

exports.reviewLeaveRequest = onCall(callableOptions, async (request) => {
  const actor = await requireActor(request, ['admin', 'superadmin']);
  const leaveId = cleanText(request.data?.leaveRequestId, 300);
  const status = cleanText(request.data?.status, 30);
  if (!['Đã duyệt', 'Đã từ chối'].includes(status)) throw new HttpsError('invalid-argument', 'Trạng thái duyệt không hợp lệ.');
  const db = getFirestore();
  await db.runTransaction(async (transaction) => {
    const leaveRef = db.doc(`leave_requests/${leaveId}`);
    const leaveDoc = await transaction.get(leaveRef);
    if (!leaveDoc.exists) throw new HttpsError('not-found', 'Không tìm thấy đơn nghỉ.');
    const leave = leaveDoc.data();
    if (leave.status !== 'Chờ duyệt') throw new HttpsError('failed-precondition', 'Đơn đã được xử lý.');
    if (status === 'Đã duyệt' && leave.regId && !leave.isActivity) {
      const registrationRef = db.doc(`registrations/${leave.regId}`);
      const registrationDoc = await transaction.get(registrationRef);
      if (!registrationDoc.exists) throw new HttpsError('not-found', 'Không tìm thấy đăng ký gốc.');
      await releaseRegistration(transaction, registrationRef, registrationDoc.data(), actor, 'leave_approved');
    }
    if (leave.isActivity && leave.activityId) {
      const checkInRef = db.doc(`activity_checkins/${activityCheckInId(leave.activityId, leave.memberId)}`);
      const checkInDoc = await transaction.get(checkInRef);
      const selectedIds = Array.isArray(leave.selectedShiftIds) ? leave.selectedShiftIds.slice(0, 20) : [];
      const registrationRefs = selectedIds.map((id) => db.doc(`activity_registrations/${id}`));
      const registrationDocs = [];
      for (const ref of registrationRefs) registrationDocs.push(await transaction.get(ref));
      if (status === 'Đã duyệt') {
        transaction.set(checkInRef, {
          status: 'leave', leaveApproved: true,
          reviewedBy: actor.memberId, reviewedAt: FieldValue.serverTimestamp()
        }, { merge: true });
        registrationDocs.forEach((item, index) => {
          if (item.exists) transaction.delete(registrationRefs[index]);
        });
      } else if (checkInDoc.exists && checkInDoc.data().status === 'leave') {
        transaction.delete(checkInRef);
      }
    }
    transaction.set(leaveRef, {
      status, reviewedBy: actor.memberId, reviewedAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp()
    }, { merge: true });
  });
  return { ok: true };
});

exports.recordShiftCheckIn = onCall(callableOptions, async (request) => {
  const actor = await requireActor(request);
  const regId = cleanText(request.data?.registrationId, 300);
  const db = getFirestore();
  const registrationRef = db.doc(`registrations/${regId}`);
  const initialRegistration = await registrationRef.get();
  if (!initialRegistration.exists) throw new HttpsError('not-found', 'Không tìm thấy đăng ký.');
  const registration = initialRegistration.data();
  const isAdmin = actor.role === 'admin' || actor.role === 'superadmin';
  if (!isAdmin && registration.memberId !== actor.memberId) throw new HttpsError('permission-denied', 'Không thể điểm danh thay người khác.');
  const manualReason = cleanText(request.data?.manualReason, 500);
  if (isAdmin && !manualReason) throw new HttpsError('invalid-argument', 'Admin phải nhập lý do điểm danh hộ hoặc bù.');
  const settings = normalizeServerSettings((await db.doc('app_config/shift_settings').get()).data() || {});

  await db.runTransaction(async (transaction) => {
    const checkInRef = db.doc(`shifts/${regId}`);
    const instanceRef = db.doc(`shift_instances/${registration.instanceId || instanceId(registration.date, registration.shiftType)}`);
    const [regDoc, checkInDoc, instanceDoc] = await Promise.all([
      transaction.get(registrationRef), transaction.get(checkInRef), transaction.get(instanceRef)
    ]);
    if (!regDoc.exists || !ACTIVE_REGISTRATION_STATUSES.has(regDoc.data().status || 'registered')) {
      throw new HttpsError('failed-precondition', 'Đăng ký không còn hiệu lực.');
    }
    if (checkInDoc.exists) throw new HttpsError('already-exists', 'Ca này đã được điểm danh.');
    const schedule = instanceDoc.data()?.scheduleSnapshot || resolveServerSchedule(settings, registration.date, registration.shiftType);
    const nowMs = Date.now();
    if (!isAdmin && (nowMs < Date.parse(schedule.checkInOpensAt) || nowMs > Date.parse(schedule.checkInClosesAt))) {
      throw new HttpsError('failed-precondition', 'Ngoài thời gian điểm danh.');
    }
    const punctuality = isAdmin ? 'not_applicable' : (nowMs <= Date.parse(schedule.lateAfter) ? 'on_time' : 'late');
    const now = FieldValue.serverTimestamp();
    transaction.set(checkInRef, {
      id: regId, registrationId: regId,
      instanceId: registration.instanceId || instanceId(registration.date, registration.shiftType),
      memberId: registration.memberId, memberSnapshot: registration.memberSnapshot || null,
      date: registration.date, shiftType: registration.shiftType,
      presenceStatus: 'present', punctualityStatus: punctuality, completionStatus: 'completed',
      method: isAdmin ? 'admin_manual' : 'self_web', checkedBy: actor.memberId,
      manualReason: isAdmin ? manualReason : '', scheduleSnapshot: schedule,
      pageNo: request.data?.pageNo ? Number(request.data.pageNo) : null,
      sttNo: request.data?.sttNo ? Number(request.data.sttNo) : null,
      notes: cleanText(request.data?.notes, 500),
      status: punctuality === 'on_time' ? 'Đúng giờ' : (punctuality === 'late' ? 'Đi trễ' : 'Không áp dụng'),
      checkedInAt: now, recordedAt: now, createdAt: now, schemaVersion: 2
    });
    transaction.set(registrationRef, { status: 'completed', checkInId: regId, completedAt: now, updatedAt: now }, { merge: true });
    if (isAdmin) transaction.set(db.collection('audit_logs').doc(), {
      action: 'shift_checkin_manual', registrationId: regId, checkInId: regId,
      actorUid: actor.uid, actorId: actor.memberId, reason: manualReason,
      effectiveDate: registration.date, recordedAt: now
    });
  });
  return { ok: true };
});

exports.saveShiftSettings = onCall(callableOptions, async (request) => {
  const actor = await requireActor(request, ['admin', 'superadmin']);
  const db = getFirestore();
  const settings = normalizeServerSettings(request.data?.settings || {});
  if (settings.shiftTypes.length === 0) throw new HttpsError('invalid-argument', 'Phải có ít nhất một ca trực.');
  const previous = await db.doc('app_config/shift_settings').get();
  const batch = db.batch();
  batch.set(db.doc('app_config/shift_settings'), settings);
  for (const override of settings.instanceOverrides) {
    const date = requireDate(override.date);
    const shiftType = cleanText(override.shiftId, 100);
    batch.set(db.doc(`shift_instances/${instanceId(date, shiftType)}`), {
      id: instanceId(date, shiftType), date, shiftId: shiftType,
      quotaSnapshot: resolveServerQuota(settings, date, shiftType),
      override: {
        enabled: true, reason: cleanText(override.reason, 300), changedBy: actor.memberId,
        changedAt: FieldValue.serverTimestamp()
      }
    }, { merge: true });
  }
  batch.set(db.collection('audit_logs').doc(), {
    action: 'shift_quota_settings_updated', actorUid: actor.uid, changedBy: actor.memberId,
    previousValue: previous.data() || null, newValue: settings, changedAt: FieldValue.serverTimestamp()
  });
  await batch.commit();
  return { ok: true, settings };
});

function activityRegistrationId(activityId, date, shiftType, memberId) {
  return `${encodeURIComponent(activityId)}__${date}__${encodeURIComponent(shiftType)}__${encodeURIComponent(memberId)}`;
}

function activityCheckInId(activityId, memberId) {
  return `${encodeURIComponent(activityId)}__${encodeURIComponent(memberId)}`;
}

exports.registerActivityShift = onCall(callableOptions, async (request) => {
  const actor = await requireActor(request);
  const activityId = cleanText(request.data?.activityId, 200);
  const date = requireDate(request.data?.date);
  const shiftType = cleanText(request.data?.shiftType, 100);
  if (!activityId || !shiftType) throw new HttpsError('invalid-argument', 'Thiếu hoạt động hoặc ca.');
  const db = getFirestore();
  const activity = await db.doc(`activities/${activityId}`).get();
  if (!activity.exists) throw new HttpsError('not-found', 'Không tìm thấy hoạt động.');
  const data = activity.data();
  const start = data.date || data.startDate;
  const end = data.endDate || data.date || start;
  if (!start || date < start || date > end) throw new HttpsError('failed-precondition', 'Ngày không thuộc thời gian hoạt động.');
  const member = await findMemberById(actor.memberId);
  const regId = activityRegistrationId(activityId, date, shiftType, actor.memberId);
  const registration = {
    id: regId, activityId, memberId: actor.memberId,
    memberName: cleanText(member.profile.name || member.profile.displayName, 150),
    memberSnapshot: {
      memberId: actor.memberId,
      displayName: cleanText(member.profile.name || member.profile.displayName, 150),
      memberType: member.profile.memberType,
      departmentId: cleanText(member.profile.departmentId, 100),
      departmentName: cleanText(member.profile.department, 150),
      status: member.access.status,
      schemaVersion: 2
    },
    date, shiftType, notes: cleanText(request.data?.notes, 500), status: 'registered'
  };
  await db.doc(`activity_registrations/${regId}`).create({
    ...registration, createdAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp()
  }).catch((error) => {
    if (error.code === 6 || error.code === 'already-exists') throw new HttpsError('already-exists', 'Bạn đã đăng ký ca này.');
    throw error;
  });
  return { ok: true, registration: { ...registration, createdAt: new Date().toISOString() } };
});

exports.deleteActivityRegistration = onCall(callableOptions, async (request) => {
  const actor = await requireActor(request);
  const registrationIdValue = cleanText(request.data?.registrationId, 500);
  const db = getFirestore();
  const ref = db.doc(`activity_registrations/${registrationIdValue}`);
  const snapshot = await ref.get();
  if (!snapshot.exists) throw new HttpsError('not-found', 'Không tìm thấy đăng ký hoạt động.');
  if (actor.role === 'member' && snapshot.data().memberId !== actor.memberId) {
    throw new HttpsError('permission-denied', 'Không thể hủy đăng ký của người khác.');
  }
  await ref.delete();
  return { ok: true };
});

exports.recordActivityCheckIn = onCall(callableOptions, async (request) => {
  const actor = await requireActor(request);
  const activityId = cleanText(request.data?.activityId, 200);
  const isAdmin = actor.role === 'admin' || actor.role === 'superadmin';
  const memberId = isAdmin && request.data?.memberId
    ? cleanText(request.data.memberId, 16).toUpperCase()
    : actor.memberId;
  const db = getFirestore();
  const [activity, member] = await Promise.all([
    db.doc(`activities/${activityId}`).get(),
    findMemberById(memberId)
  ]);
  if (!activity.exists) throw new HttpsError('not-found', 'Không tìm thấy hoạt động.');
  const registrations = await db.collection('activity_registrations')
    .where('activityId', '==', activityId).where('memberId', '==', memberId).get();
  if (registrations.empty) throw new HttpsError('failed-precondition', 'Thành viên chưa đăng ký hoạt động.');
  const today = vietnamToday();
  if (!isAdmin && !registrations.docs.some((item) => item.data().date === today)) {
    throw new HttpsError('failed-precondition', 'Hôm nay không có ca hoạt động đã đăng ký.');
  }
  const selected = registrations.docs.find((item) => {
    const reg = item.data();
    return (!request.data?.date || reg.date === request.data.date)
      && (!request.data?.shiftType || reg.shiftType === request.data.shiftType);
  })?.data() || registrations.docs[0].data();
  const checkInId = activityCheckInId(activityId, memberId);
  const checkIn = {
    id: checkInId, activityId, memberId,
    memberName: cleanText(member.profile.name || member.profile.displayName, 150),
    memberSnapshot: selected.memberSnapshot || null,
    shiftType: selected.shiftType || '', shiftDate: selected.date || '',
    status: 'present', leaveReason: '',
    adminCheckedIn: isAdmin, checkedBy: actor.memberId,
    method: isAdmin ? 'admin_manual' : 'self_web'
  };
  await db.doc(`activity_checkins/${checkInId}`).set({
    ...checkIn, timestamp: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp()
  }, { merge: true });
  return { ok: true, checkIn: { ...checkIn, timestamp: new Date().toISOString() } };
});

exports.submitActivityLeave = onCall(callableOptions, async (request) => {
  const actor = await requireActor(request);
  const activityId = cleanText(request.data?.activityId, 200);
  const reason = cleanText(request.data?.reason, 1000);
  const selectedIds = Array.isArray(request.data?.registrationIds)
    ? [...new Set(request.data.registrationIds.map((value) => cleanText(value, 500)))].slice(0, 20)
    : [];
  if (!activityId || !reason || selectedIds.length === 0) {
    throw new HttpsError('invalid-argument', 'Phải chọn ca hoạt động và nhập lý do.');
  }
  const db = getFirestore();
  const [activity, member, ...registrations] = await Promise.all([
    db.doc(`activities/${activityId}`).get(),
    findMemberById(actor.memberId),
    ...selectedIds.map((id) => db.doc(`activity_registrations/${id}`).get())
  ]);
  if (!activity.exists) throw new HttpsError('not-found', 'Không tìm thấy hoạt động.');
  if (registrations.some((item) => !item.exists || item.data().activityId !== activityId || item.data().memberId !== actor.memberId)) {
    throw new HttpsError('permission-denied', 'Danh sách ca xin nghỉ không hợp lệ.');
  }
  const activityData = activity.data();
  const leaveRef = db.collection('leave_requests').doc();
  const checkInId = activityCheckInId(activityId, actor.memberId);
  const selectedShifts = registrations.map((item) => ({
    id: item.id, date: item.data().date, shiftType: item.data().shiftType
  }));
  const leave = {
    id: leaveRef.id, regId: selectedIds[0], activityId,
    activityName: cleanText(activityData.name, 200), isActivity: true,
    selectedShiftIds: selectedIds, selectedShifts,
    memberId: actor.memberId,
    memberName: cleanText(member.profile.name || member.profile.displayName, 150),
    department: cleanText(member.profile.department, 150),
    shiftDate: selectedShifts[0].date,
    shiftType: `Hoạt động: ${cleanText(activityData.name, 200)}`,
    reason, status: 'Chờ duyệt'
  };
  const batch = db.batch();
  batch.set(leaveRef, { ...leave, createdAt: FieldValue.serverTimestamp() });
  batch.set(db.doc(`activity_checkins/${checkInId}`), {
    id: checkInId, activityId, memberId: actor.memberId,
    memberName: leave.memberName, memberSnapshot: registrations[0].data().memberSnapshot || null,
    status: 'leave', leaveReason: reason, leaveShifts: selectedShifts,
    timestamp: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp()
  }, { merge: true });
  await batch.commit();
  return {
    ok: true,
    leaveRequest: { ...leave, createdAt: new Date().toISOString() },
    checkIn: { id: checkInId, activityId, memberId: actor.memberId, status: 'leave', leaveReason: reason, leaveShifts: selectedShifts }
  };
});

function normalizeMemberProfileInput(raw = {}) {
  const id = cleanText(raw.id || raw.memberId, 16).toUpperCase();
  const name = cleanText(raw.name || raw.displayName, 150);
  const department = cleanText(raw.department, 150);
  const departmentId = cleanText(raw.departmentId, 100);
  const memberType = ['official', 'collaborator'].includes(raw.memberType) ? raw.memberType : null;
  const status = ['active', 'inactive', 'graduated'].includes(raw.status) ? raw.status : null;
  if (!/^[A-Z0-9]{4,16}$/.test(id) || !name || !department || !departmentId || !memberType || !status) {
    throw new HttpsError('invalid-argument', 'Hồ sơ thành viên không hợp lệ hoặc còn thiếu dữ liệu.');
  }
  return {
    id, memberId: id, name, department, departmentId, memberType, status,
    dob: cleanText(raw.dob, 10),
    targetShifts: Math.max(1, Math.min(100, nonNegativeInt(raw.targetShifts, 10))),
    schemaVersion: 2,
    migrationStatus: 'ready'
  };
}

exports.upsertMemberProfile = onCall(callableOptions, async (request) => {
  const actor = await requireActor(request, ['admin', 'superadmin']);
  const db = getFirestore();
  const auth = getAuth();
  const profile = normalizeMemberProfileInput(request.data?.profile || {});
  let targetUid = cleanText(request.data?.targetUid, 128);
  let user;
  if (targetUid) {
    user = await auth.getUser(targetUid);
  } else {
    const email = `${profile.id.toLowerCase()}@members.dteam.app`;
    try {
      user = await auth.getUserByEmail(email);
    } catch (error) {
      if (error.code !== 'auth/user-not-found') throw error;
      const suffix = profile.id.match(/(\d{3})$/)?.[1];
      if (!suffix) throw new HttpsError('failed-precondition', 'MSSV phải kết thúc bằng ba chữ số để tạo mật khẩu tạm.');
      user = await auth.createUser({
        email, password: `Dteam${suffix}`, displayName: profile.name,
        disabled: profile.status !== 'active'
      });
      targetUid = user.uid;
    }
  }
  targetUid = user.uid;
  const currentAccess = await getServerAccess(targetUid);
  const currentRole = normalizeRole(currentAccess?.role || user.customClaims?.role);
  if (currentRole === 'superadmin') {
    throw new HttpsError('permission-denied', 'Hãy dùng biểu mẫu quản lý thành viên để cập nhật hồ sơ Superadmin.');
  }
  const role = currentRole;
  const mustChangePassword = false;
  await auth.updateUser(targetUid, {
    displayName: profile.name,
    disabled: profile.status !== 'active'
  });
  await auth.setCustomUserClaims(targetUid, {
    ...(user.customClaims || {}), role, memberId: profile.id,
    status: profile.status, mustChangePassword
  });
  const savedProfile = {
    ...profile, uid: targetUid, role, mustChangePassword,
    authEmail: `${profile.id.toLowerCase()}@members.dteam.app`
  };
  const batch = db.batch();
  batch.set(db.doc(`members/${targetUid}`), {
    ...savedProfile,
    ...(currentAccess ? {} : { createdAt: FieldValue.serverTimestamp() }),
    updatedAt: FieldValue.serverTimestamp()
  }, { merge: true });
  batch.set(db.doc(`access_roles/${targetUid}`), {
    role, memberId: profile.id, status: profile.status, mustChangePassword,
    updatedAt: FieldValue.serverTimestamp()
  }, { merge: true });
  batch.set(db.collection('audit_logs').doc(), {
    action: currentAccess ? 'member_profile_updated' : 'member_account_created',
    actorUid: actor.uid, targetUid, memberId: profile.id,
    createdAt: FieldValue.serverTimestamp()
  });
  await batch.commit();
  if (profile.status !== 'active') await auth.revokeRefreshTokens(targetUid);
  return { ok: true, profile: savedProfile };
});

exports.deleteMemberAccount = onCall(callableOptions, async (request) => {
  const actor = await requireActor(request, ['admin', 'superadmin']);
  const targetUid = cleanText(request.data?.targetUid, 128);
  const target = await getServerAccess(targetUid);
  if (!target) throw new HttpsError('not-found', 'Không tìm thấy tài khoản.');
  if (normalizeRole(target.role) !== 'member') {
    throw new HttpsError('permission-denied', 'Chỉ có thể xóa tài khoản thành viên thường.');
  }
  const db = getFirestore();
  const collections = ['registrations', 'shifts', 'leave_requests', 'activity_registrations', 'activity_checkins'];
  const counts = await Promise.all(collections.map((name) =>
    db.collection(name).where('memberId', '==', target.memberId).limit(1).get()
  ));
  if (counts.some((snapshot) => !snapshot.empty)) {
    throw new HttpsError('failed-precondition', 'Tài khoản đã có dữ liệu nghiệp vụ; hãy chuyển trạng thái sang không hoạt động thay vì xóa.');
  }
  await getAuth().deleteUser(targetUid);
  const batch = db.batch();
  batch.delete(db.doc(`members/${targetUid}`));
  batch.delete(db.doc(`access_roles/${targetUid}`));
  batch.set(db.collection('audit_logs').doc(), {
    action: 'member_account_deleted', actorUid: actor.uid,
    targetUid, memberId: target.memberId, createdAt: FieldValue.serverTimestamp()
  });
  await batch.commit();
  return { ok: true };
});

