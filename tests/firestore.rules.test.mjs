import { after, before, beforeEach, test } from 'node:test';
import fs from 'node:fs';
import assert from 'node:assert/strict';
import { loadActiveSessionProfile } from '../src/services/sessionProfile.js';
import { assertFails, assertSucceeds, initializeTestEnvironment } from '@firebase/rules-unit-testing';
import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  runTransaction,
  serverTimestamp,
  setDoc,
  Timestamp,
  updateDoc,
  writeBatch
} from 'firebase/firestore';

let environment;

const INSTANCE_ID = '2026-12-09__Ca%201';
const MEMBER_REG_ID = `${INSTANCE_ID}__member-uid`;
const MEMBER_COUNTER_ID = 'member-uid__2026-12-09';

const quotaSnapshot = {
  capacityMode: 'limited',
  capacity: { official: 1, collaborator: 1 },
  maxPerDay: 2,
  borrowingPolicy: 'none',
  configVersion: 2,
  source: 'system_default',
  overrideReason: ''
};

function scheduleSnapshot() {
  const now = Date.now();
  return {
    timezone: 'Asia/Ho_Chi_Minh',
    checkInOpensAt: Timestamp.fromMillis(now - 60 * 60 * 1000),
    startsAt: Timestamp.fromMillis(now - 30 * 60 * 1000),
    lateAfter: Timestamp.fromMillis(now + 30 * 60 * 1000),
    checkInClosesAt: Timestamp.fromMillis(now + 60 * 60 * 1000),
    endsAt: Timestamp.fromMillis(now + 2 * 60 * 60 * 1000),
    sourceShiftTime: '7h30 - 9h20'
  };
}

function registrationData({ ownerUid = 'member-uid', memberId = 'M001', memberType = 'official', quotaGroup = 'official' } = {}) {
  const id = `${INSTANCE_ID}__${ownerUid}`;
  return {
    id,
    instanceId: INSTANCE_ID,
    ownerUid,
    memberId,
    date: '2026-12-09',
    shiftType: 'Ca 1',
    notes: '',
    memberSnapshot: {
      memberId,
      displayName: memberId,
      memberType,
      departmentId: 'ban-hanh-chinh',
      departmentName: 'Ban Hành chính',
      status: 'active',
      schemaVersion: 2
    },
    memberTypeSnapshot: memberType,
    status: 'registered',
    quotaGroup,
    borrowedFrom: null,
    quotaSnapshot,
    scheduleSnapshot: scheduleSnapshot(),
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp()
  };
}

function writeRegistration(db, writer, options = {}) {
  const registration = registrationData(options);
  const ownerUid = registration.ownerUid;
  const counterId = `${ownerUid}__2026-12-09`;
  const counters = registration.quotaGroup === 'official'
    ? { official: 1, collaborator: 0, unclassified: 0 }
    : { official: 0, collaborator: 1, unclassified: 0 };
  writer.set(doc(db, 'registrations', registration.id), registration);
  writer.set(doc(db, 'shift_instances', INSTANCE_ID), {
    id: INSTANCE_ID,
    date: '2026-12-09',
    shiftId: 'Ca 1',
    quotaSnapshot,
    scheduleSnapshot: registration.scheduleSnapshot,
    counters,
    lastMutation: { type: 'register', registrationId: registration.id, ownerUid },
    updatedAt: serverTimestamp()
  });
  writer.set(doc(db, 'member_day_counters', counterId), {
    id: counterId,
    ownerUid,
    memberId: registration.memberId,
    date: '2026-12-09',
    activeShiftCount: 1,
    lastRegistrationId: registration.id,
    updatedAt: serverTimestamp()
  });
}

async function seedRegistration(db, options = {}) {
  const batch = writeBatch(db);
  writeRegistration(db, batch, options);
  await batch.commit();
}

before(async () => {
  environment = await initializeTestEnvironment({
    projectId: 'sctdt-a6bf9',
    firestore: { rules: fs.readFileSync('firestore.rules', 'utf8') }
  });
});

beforeEach(async () => {
  await environment.clearFirestore();
  await environment.withSecurityRulesDisabled(async (context) => {
    const db = context.firestore();
    const profiles = [
      ['member-uid', 'M001', 'official'],
      ['other-uid', 'M002', 'collaborator'],
      ['official-2-uid', 'M003', 'official'],
      ['admin-uid', 'A001', 'official'],
      ['root-uid', 'S001', 'official']
    ];
    for (const [uid, memberId, memberType] of profiles) {
      await setDoc(doc(db, 'members', uid), {
        uid, id: memberId, memberId, name: memberId, role: uid === 'root-uid' ? 'superadmin' : (uid === 'admin-uid' ? 'admin' : 'member'),
        department: 'Ban Hành chính', departmentId: 'ban-hanh-chinh', memberType, status: 'active', schemaVersion: 2
      });
      await setDoc(doc(db, 'access_roles', uid), {
        role: uid === 'root-uid' ? 'superadmin' : (uid === 'admin-uid' ? 'admin' : 'member'),
        memberId, status: 'active'
      });
    }
    await setDoc(doc(db, 'app_config', 'shift_settings'), {
      isRegistrationOpen: true,
      capacityMode: 'limited',
      defaultCapacity: { official: 1, collaborator: 1 },
      maxPerDay: 2,
      borrowingPolicy: 'none',
      shiftCapacityById: {},
      instanceCapacityById: {},
      shiftTimeById: { 'Ca 1': '7h30 - 9h20' }
    });
  });
});

after(async () => environment.cleanup());

test('leave submission binds the current member and shift, review is admin-only and final', async () => {
  const member = environment.authenticatedContext('member-uid').firestore();
  const other = environment.authenticatedContext('other-uid').firestore();
  const admin = environment.authenticatedContext('admin-uid').firestore();
  await environment.withSecurityRulesDisabled(async context => {
    await setDoc(doc(context.firestore(), 'registrations', MEMBER_REG_ID), registrationData());
  });
  const leave = {
    id: 'leave-1', regId: MEMBER_REG_ID, memberId: 'M001', shiftDate: '2026-12-09',
    shiftType: 'Ca 1', isActivity: false, activityId: null, reason: 'Bận học',
    status: 'Chờ duyệt', createdAt: serverTimestamp()
  };
  const ref = db => doc(db, 'leave_requests', leave.id);
  await assertFails(setDoc(ref(other), { ...leave, memberId: 'M002' }));
  await assertFails(setDoc(ref(member), { ...leave, shiftType: 'Ca 2' }));
  await assertFails(setDoc(ref(member), { ...leave, status: 'Đã duyệt' }));
  await assertSucceeds(setDoc(ref(member), leave));
  const review = { status: 'Đã từ chối', reviewedBy: 'A001', reviewedAt: serverTimestamp(), updatedAt: serverTimestamp() };
  await assertFails(updateDoc(ref(member), review));
  await assertSucceeds(updateDoc(ref(admin), review));
  await assertFails(updateDoc(ref(admin), { ...review, status: 'Đã duyệt' }));
});

test('anonymous users cannot read profiles', async () => {
  const db = environment.unauthenticatedContext().firestore();
  await assertFails(getDoc(doc(db, 'members', 'member-uid')));
});

test('server access role overrides forged token claims', async () => {
  const db = environment.authenticatedContext('member-uid', { role: 'superadmin', memberId: 'M001' }).firestore();
  await assertSucceeds(getDoc(doc(db, 'members', 'member-uid')));
  await assertFails(getDoc(doc(db, 'members', 'other-uid')));
});

test('admin edits member profile but cannot edit role', async () => {
  const db = environment.authenticatedContext('admin-uid', { role: 'admin', memberId: 'A001' }).firestore();
  await assertSucceeds(updateDoc(doc(db, 'members', 'member-uid'), {
    department: 'Ban Nhân sự',
    departmentId: 'ban-nhan-su',
    updatedByUid: 'admin-uid',
    updatedAt: serverTimestamp()
  }));
  await assertFails(updateDoc(doc(db, 'members', 'member-uid'), {
    role: 'admin',
    updatedByUid: 'admin-uid',
    updatedAt: serverTimestamp()
  }));
});

test('admin changes member status atomically in profile and access role', async () => {
  const db = environment.authenticatedContext('admin-uid', { role: 'admin', memberId: 'A001' }).firestore();
  const memberDb = environment.authenticatedContext('member-uid', { status: 'active' }).firestore();
  const profileRef = doc(db, 'members', 'member-uid');
  const accessRef = doc(db, 'access_roles', 'member-uid');

  const changeStatus = (status) => runTransaction(db, async (transaction) => {
    await transaction.get(doc(db, 'access_roles', 'admin-uid'));
    await Promise.all([transaction.get(profileRef), transaction.get(accessRef)]);
    const update = { status, updatedByUid: 'admin-uid', updatedAt: serverTimestamp() };
    transaction.update(profileRef, update);
    transaction.update(accessRef, update);
  });

  await loadActiveSessionProfile(memberDb, 'member-uid');
  for (const status of ['inactive', 'graduated']) {
    await assertSucceeds(changeStatus(status));
    await assert.rejects(loadActiveSessionProfile(memberDb, 'member-uid'), /không có quyền truy cập/);
  }
  await assertSucceeds(changeStatus('active'));
  await loadActiveSessionProfile(memberDb, 'member-uid');
});

function superadminStatusBatch(db, {
  actorUid = 'root-uid', targetUid = 'other-root-uid', oldStatus = 'active', newStatus = 'inactive',
  auditId = 'status-change', reason = 'Tạm ngưng theo quyết định bàn giao', audit = true
} = {}) {
  const batch = writeBatch(db);
  const update = { status: newStatus, updatedByUid: actorUid, updatedAt: serverTimestamp() };
  batch.update(doc(db, 'members', targetUid), update);
  batch.update(doc(db, 'access_roles', targetUid), audit ? { ...update, statusChangeId: auditId } : update);
  if (audit) batch.set(doc(db, 'audit_logs', auditId), {
    action: 'superadmin_status_changed', actorUid, targetUid,
    oldStatus, newStatus, reason, createdAt: serverTimestamp()
  });
  return batch;
}

test('admins may edit a superadmin profile without changing account status', async () => {
  const admin = environment.authenticatedContext('admin-uid', { role: 'superadmin' }).firestore();
  await assertSucceeds(updateDoc(doc(admin, 'members', 'root-uid'), {
    name: 'Cập nhật hồ sơ', updatedByUid: 'admin-uid', updatedAt: serverTimestamp()
  }));
  await assertFails(superadminStatusBatch(admin, {
    actorUid: 'admin-uid', targetUid: 'root-uid', audit: false
  }).commit());
});

test('a superadmin cannot change their own status or remove the last active superadmin', async () => {
  const root = environment.authenticatedContext('root-uid').firestore();
  await assertFails(superadminStatusBatch(root, { targetUid: 'root-uid' }).commit());
  await loadActiveSessionProfile(root, 'root-uid');
});

test('another active superadmin can suspend and restore a superadmin with a recorded reason', async () => {
  const root = environment.authenticatedContext('root-uid').firestore();
  const other = environment.authenticatedContext('other-root-uid').firestore();
  await environment.withSecurityRulesDisabled(async (context) => {
    const db = context.firestore();
    const profile = (await getDoc(doc(db, 'members', 'root-uid'))).data();
    const access = (await getDoc(doc(db, 'access_roles', 'root-uid'))).data();
    await setDoc(doc(db, 'members', 'other-root-uid'), {
      ...profile, uid: 'other-root-uid', id: 'S002', memberId: 'S002'
    });
    await setDoc(doc(db, 'access_roles', 'other-root-uid'), { ...access, memberId: 'S002' });
  });
  await assertFails(superadminStatusBatch(root, { audit: false }).commit());
  await assertFails(superadminStatusBatch(root, { reason: '   ' }).commit());
  await assertSucceeds(superadminStatusBatch(root).commit());
  await assert.rejects(loadActiveSessionProfile(other, 'other-root-uid'), /không có quyền truy cập/);
  await assertFails(superadminStatusBatch(other, {
    actorUid: 'other-root-uid', targetUid: 'root-uid', auditId: 'inactive-actor'
  }).commit());
  const audit = (await getDoc(doc(root, 'audit_logs', 'status-change'))).data();
  assert.equal(audit.reason, 'Tạm ngưng theo quyết định bàn giao');
  assert.equal(audit.oldStatus, 'active');
  assert.equal(audit.newStatus, 'inactive');
  await assertSucceeds(superadminStatusBatch(root, {
    oldStatus: 'inactive', newStatus: 'active', auditId: 'reactivation', reason: 'Kết thúc thời gian bàn giao'
  }).commit());
  await loadActiveSessionProfile(other, 'other-root-uid');

  const results = await Promise.allSettled([
    superadminStatusBatch(root, { auditId: 'suspend-other' }).commit(),
    superadminStatusBatch(other, {
      actorUid: 'other-root-uid', targetUid: 'root-uid', auditId: 'suspend-root'
    }).commit()
  ]);
  assert.ok(results.filter(result => result.status === 'fulfilled').length <= 1);
  const admin = environment.authenticatedContext('admin-uid').firestore();
  const accessRecords = await Promise.all(['root-uid', 'other-root-uid'].map(uid =>
    getDoc(doc(admin, 'access_roles', uid))));
  assert.ok(accessRecords.some(record => record.data().status === 'active'));
});

test('members can get only their own active access role and role listing stays denied', async () => {
  const memberDb = environment.authenticatedContext('member-uid').firestore();
  const adminDb = environment.authenticatedContext('admin-uid').firestore();
  await assertSucceeds(getDoc(doc(memberDb, 'access_roles', 'member-uid')));
  await assertFails(getDoc(doc(memberDb, 'access_roles', 'other-uid')));
  await assertFails(getDocs(collection(adminDb, 'access_roles')));
});

function roleChangeBatch(db, { actorUid = 'root-uid', targetUid = 'member-uid', oldRole = 'member',
  newRole = 'admin', auditId = 'role-change', reason = 'Phân công quản trị', audit = true, profile = true } = {}) {
  const batch = writeBatch(db);
  const update = { role: newRole, updatedByUid: actorUid, updatedAt: serverTimestamp() };
  if (profile) batch.update(doc(db, 'members', targetUid), update);
  batch.update(doc(db, 'access_roles', targetUid), { ...update, roleChangeId: auditId });
  if (audit) batch.set(doc(db, 'audit_logs', auditId), {
    action: 'member_role_changed', actorUid, targetUid, oldRole, newRole, reason, createdAt: serverTimestamp()
  });
  return batch;
}

test('superadmin can promote and demote with an audit, and the session uses the new role despite stale claims', async () => {
  const root = environment.authenticatedContext('root-uid').firestore();
  const member = environment.authenticatedContext('member-uid', { role: 'member' }).firestore();
  await assertSucceeds(roleChangeBatch(root).commit());
  assert.equal((await loadActiveSessionProfile(member, 'member-uid')).role, 'admin');
  await assertSucceeds(getDoc(doc(member, 'members', 'other-uid')));
  const auditor = await getDoc(doc(root, 'audit_logs', 'role-change'));
  assert.equal(auditor.data().newRole, 'admin');
  const formerAdmin = environment.authenticatedContext('member-uid', { role: 'admin' }).firestore();
  await assertSucceeds(roleChangeBatch(root, { oldRole: 'admin', newRole: 'member', auditId: 'demotion' }).commit());
  assert.equal((await loadActiveSessionProfile(formerAdmin, 'member-uid')).role, 'member');
  await assertFails(getDoc(doc(formerAdmin, 'members', 'other-uid')));
});

test('role changes reject regular admins, superadmin transitions, and incomplete or invalid audits', async () => {
  const root = environment.authenticatedContext('root-uid').firestore();
  const admin = environment.authenticatedContext('admin-uid', { role: 'superadmin' }).firestore();
  const member = environment.authenticatedContext('member-uid').firestore();
  await assertFails(roleChangeBatch(admin, { actorUid: 'admin-uid' }).commit());
  await assertFails(roleChangeBatch(member, { actorUid: 'member-uid' }).commit());
  await assertFails(roleChangeBatch(root, { newRole: 'superadmin' }).commit());
  await assertFails(roleChangeBatch(root, { targetUid: 'root-uid', oldRole: 'superadmin' }).commit());
  await assertFails(roleChangeBatch(root, { audit: false }).commit());
  await assertFails(roleChangeBatch(root, { profile: false }).commit());
  await assertFails(roleChangeBatch(root, { reason: '   ' }).commit());
  await assertFails(setDoc(doc(root, 'audit_logs', 'standalone'), {
    action: 'member_role_changed', actorUid: 'root-uid', targetUid: 'member-uid',
    oldRole: 'member', newRole: 'admin', reason: 'Phân công quản trị', createdAt: serverTimestamp()
  }));
});

test('admin can save Spark shift settings, member cannot', async () => {
  const adminDb = environment.authenticatedContext('admin-uid').firestore();
  const memberDb = environment.authenticatedContext('member-uid').firestore();
  await assertSucceeds(updateDoc(doc(adminDb, 'app_config', 'shift_settings'), {
    maxPerDay: 3,
    updatedByUid: 'admin-uid',
    updatedAt: serverTimestamp()
  }));
  await assertFails(updateDoc(doc(memberDb, 'app_config', 'shift_settings'), {
    maxPerDay: 99,
    updatedByUid: 'member-uid',
    updatedAt: serverTimestamp()
  }));
});

test('member registers own shift with atomic instance and day counters', async () => {
  const db = environment.authenticatedContext('member-uid', { role: 'member', memberId: 'M001' }).firestore();
  const refs = [
    doc(db, 'shift_instances', INSTANCE_ID),
    doc(db, 'registrations', MEMBER_REG_ID),
    doc(db, 'member_day_counters', MEMBER_COUNTER_ID),
    doc(db, 'registrations', `${INSTANCE_ID}__M001`),
    doc(db, 'member_day_counters', 'M001__2026-12-09')
  ];
  await assertSucceeds(runTransaction(db, async (transaction) => {
    const snapshots = await Promise.all(refs.map(ref => transaction.get(ref)));
    assert.ok(snapshots.every(snapshot => !snapshot.exists()));
    writeRegistration(db, transaction);
  }));
  await assertSucceeds(getDoc(doc(db, 'registrations', MEMBER_REG_ID)));
  await assertSucceeds(getDoc(doc(db, 'member_day_counters', MEMBER_COUNTER_ID)));
});

test('members can read their legacy day counter while other accounts stay denied', async () => {
  const legacyId = 'M001__2026-12-09';
  await environment.withSecurityRulesDisabled(async (context) => {
    await setDoc(doc(context.firestore(), 'member_day_counters', legacyId), {
      memberId: 'M001', date: '2026-12-09', activeShiftCount: 1
    });
  });
  const memberDb = environment.authenticatedContext('member-uid').firestore();
  const otherDb = environment.authenticatedContext('other-uid').firestore();
  const anonymousDb = environment.unauthenticatedContext().firestore();
  assert.equal((await getDoc(doc(memberDb, 'member_day_counters', legacyId))).data().activeShiftCount, 1);
  await assertFails(getDoc(doc(otherDb, 'member_day_counters', legacyId)));
  await assertFails(getDoc(doc(otherDb, 'member_day_counters', MEMBER_COUNTER_ID)));
  await assertFails(getDoc(doc(otherDb, 'registrations', MEMBER_REG_ID)));
  await assertFails(getDoc(doc(anonymousDb, 'registrations', MEMBER_REG_ID)));
});

test('member cannot register for another account', async () => {
  const db = environment.authenticatedContext('member-uid').firestore();
  await assertFails(seedRegistration(db, {
    ownerUid: 'other-uid', memberId: 'M002', memberType: 'collaborator', quotaGroup: 'collaborator'
  }));
});

test('legacy MSSV registration blocks a duplicate UID registration', async () => {
  await environment.withSecurityRulesDisabled(async (context) => {
    await setDoc(doc(context.firestore(), 'registrations', `${INSTANCE_ID}__M001`), {
      id: `${INSTANCE_ID}__M001`, instanceId: INSTANCE_ID, memberId: 'M001', date: '2026-12-09',
      shiftType: 'Ca 1', status: 'registered'
    });
  });
  const db = environment.authenticatedContext('member-uid').firestore();
  await assertFails(seedRegistration(db));
});

test('quota cannot be exceeded by a forged counter update', async () => {
  await environment.withSecurityRulesDisabled(async (context) => {
    const db = context.firestore();
    const existing = registrationData();
    await setDoc(doc(db, 'registrations', existing.id), { ...existing, createdAt: Timestamp.now(), updatedAt: Timestamp.now() });
    await setDoc(doc(db, 'shift_instances', INSTANCE_ID), {
      id: INSTANCE_ID, date: '2026-12-09', shiftId: 'Ca 1', quotaSnapshot,
      scheduleSnapshot: existing.scheduleSnapshot,
      counters: { official: 1, collaborator: 0, unclassified: 0 },
      lastMutation: { type: 'register', registrationId: existing.id, ownerUid: 'member-uid' }
    });
  });
  const db = environment.authenticatedContext('official-2-uid').firestore();
  const registration = registrationData({ ownerUid: 'official-2-uid', memberId: 'M003' });
  const batch = writeBatch(db);
  batch.set(doc(db, 'registrations', registration.id), registration);
  batch.update(doc(db, 'shift_instances', INSTANCE_ID), {
    counters: { official: 2, collaborator: 0, unclassified: 0 },
    lastMutation: { type: 'register', registrationId: registration.id, ownerUid: 'official-2-uid' },
    updatedAt: serverTimestamp()
  });
  batch.set(doc(db, 'member_day_counters', 'official-2-uid__2026-12-09'), {
    id: 'official-2-uid__2026-12-09', ownerUid: 'official-2-uid', memberId: 'M003', date: '2026-12-09',
    activeShiftCount: 1, lastRegistrationId: registration.id, updatedAt: serverTimestamp()
  });
  await assertFails(batch.commit());
});

test('admin quota override keeps snapshot safe and writes an immutable audit entry', async () => {
  const memberDb = environment.authenticatedContext('member-uid').firestore();
  await seedRegistration(memberDb);
  const adminDb = environment.authenticatedContext('admin-uid').firestore();
  await assertSucceeds(updateDoc(doc(adminDb, 'app_config', 'shift_settings'), {
    instanceCapacityById: {
      [INSTANCE_ID]: { official: 2, collaborator: 1, reason: 'Tăng người cho ngày cao điểm' }
    },
    updatedByUid: 'admin-uid',
    updatedAt: serverTimestamp()
  }));
  const current = (await getDoc(doc(adminDb, 'shift_instances', INSTANCE_ID))).data();
  const batch = writeBatch(adminDb);
  batch.update(doc(adminDb, 'shift_instances', INSTANCE_ID), {
    quotaSnapshot: {
      ...current.quotaSnapshot,
      capacity: { official: 2, collaborator: 1 },
      source: 'instance_override',
      overrideReason: 'Tăng người cho ngày cao điểm'
    },
    quotaOverride: {
      reason: 'Tăng người cho ngày cao điểm',
      changedByUid: 'admin-uid',
      changedAt: serverTimestamp()
    },
    updatedAt: serverTimestamp()
  });
  batch.set(doc(adminDb, 'audit_logs', 'quota-entry'), {
    action: 'shift_quota_override',
    actorUid: 'admin-uid',
    instanceId: INSTANCE_ID,
    reason: 'Tăng người cho ngày cao điểm',
    createdAt: serverTimestamp()
  });
  await assertSucceeds(batch.commit());
});

test('member check-in is atomic, server-timed and cannot be duplicated', async () => {
  const db = environment.authenticatedContext('member-uid').firestore();
  await seedRegistration(db);
  const registration = (await getDoc(doc(db, 'registrations', MEMBER_REG_ID))).data();
  const batch = writeBatch(db);
  batch.set(doc(db, 'shifts', MEMBER_REG_ID), {
    id: MEMBER_REG_ID,
    registrationId: MEMBER_REG_ID,
    instanceId: INSTANCE_ID,
    ownerUid: 'member-uid',
    memberId: 'M001',
    memberSnapshot: registration.memberSnapshot,
    date: '2026-12-09',
    shiftType: 'Ca 1',
    presenceStatus: 'present',
    punctualityStatus: 'on_time',
    completionStatus: 'completed',
    method: 'self_web',
    checkedByUid: 'member-uid',
    checkedBy: 'M001',
    manualReason: '',
    scheduleSnapshot: registration.scheduleSnapshot,
    status: 'Đúng giờ',
    checkedInAt: serverTimestamp(),
    recordedAt: serverTimestamp(),
    createdAt: serverTimestamp(),
    schemaVersion: 2
  });
  batch.update(doc(db, 'registrations', MEMBER_REG_ID), {
    status: 'completed', checkInId: MEMBER_REG_ID, completedAt: serverTimestamp(), updatedAt: serverTimestamp()
  });
  await assertSucceeds(batch.commit());
  await assertFails(setDoc(doc(db, 'shifts', MEMBER_REG_ID), { id: MEMBER_REG_ID }));
});

test('admin cancellation releases both quota and daily counter atomically', async () => {
  const memberDb = environment.authenticatedContext('member-uid').firestore();
  await seedRegistration(memberDb);
  const adminDb = environment.authenticatedContext('admin-uid').firestore();
  const batch = writeBatch(adminDb);
  batch.update(doc(adminDb, 'registrations', MEMBER_REG_ID), {
    status: 'cancelled', cancelledAt: serverTimestamp(), cancelledByUid: 'admin-uid', updatedAt: serverTimestamp()
  });
  batch.update(doc(adminDb, 'shift_instances', INSTANCE_ID), {
    counters: { official: 0, collaborator: 0, unclassified: 0 },
    lastMutation: { type: 'cancel', registrationId: MEMBER_REG_ID, ownerUid: 'member-uid' },
    updatedAt: serverTimestamp()
  });
  batch.update(doc(adminDb, 'member_day_counters', MEMBER_COUNTER_ID), {
    activeShiftCount: 0, lastRegistrationId: MEMBER_REG_ID, updatedAt: serverTimestamp()
  });
  await assertSucceeds(batch.commit());
});

test('audit logs are create-only and tied to the authenticated admin', async () => {
  const adminDb = environment.authenticatedContext('admin-uid').firestore();
  await assertSucceeds(setDoc(doc(adminDb, 'audit_logs', 'entry'), {
    action: 'quota_override', actorUid: 'admin-uid', createdAt: serverTimestamp()
  }));
  await assertFails(updateDoc(doc(adminDb, 'audit_logs', 'entry'), { action: 'forged' }));
});


test('two simultaneous attempts restore a cancelled registration and increment capacity exactly once', async () => {
  const db = environment.authenticatedContext('member-uid').firestore();
  const date = '2099-05-04';
  const instanceId = date + '__Ca%201';
  const id = instanceId + '__member-uid';
  const day = 'member-uid__' + date;
  const previous = { ...registrationData(), id, date, instanceId, status: 'cancelled',
    cancelledAt: Timestamp.now(), cancelledByUid: 'admin-uid', createdAt: Timestamp.now() };
  await environment.withSecurityRulesDisabled(async ctx => {
    const admin = ctx.firestore();
    await setDoc(doc(admin,'registrations',id),previous);
    await setDoc(doc(admin,'shift_instances',instanceId), {
      id: instanceId, date, shiftId: 'Ca 1', quotaSnapshot, scheduleSnapshot: previous.scheduleSnapshot,
      counters: { official: 0, collaborator: 0, unclassified: 0 },
      lastMutation: { type: 'cancel', registrationId: id, ownerUid: 'member-uid' }
    });
    await setDoc(doc(admin,'member_day_counters',day), { id: day, ownerUid: 'member-uid', memberId: 'M001', date, activeShiftCount: 0, lastRegistrationId: id });
  });
  const restore = () => runTransaction(db, async tx => {
    const ref = doc(db,'registrations',id);
    const reg = (await tx.get(ref)).data();
    if (reg.status !== 'cancelled') throw new Error('Already registered');
    tx.update(ref,{status:'registered', reRegisteredAt:serverTimestamp(), updatedAt:serverTimestamp()});
    tx.update(doc(db,'member_day_counters',day),{activeShiftCount:1});
    tx.update(doc(db,'shift_instances',instanceId),{'counters.official':1, lastMutation:{type:'register', registrationId:id, ownerUid:'member-uid'}});
  });
  await environment.withSecurityRulesDisabled(ctx => updateDoc(doc(ctx.firestore(),'shift_instances',instanceId),{'counters.official':1}));
  await assertFails(restore());
  await environment.withSecurityRulesDisabled(ctx => updateDoc(doc(ctx.firestore(),'shift_instances',instanceId),{'counters.official':0}));
  const attempts = await Promise.allSettled([restore(), restore()]);
  assert.equal(attempts.filter(item => item.status === 'fulfilled').length, 1, attempts.map(item => item.reason?.message).join('; '));
  assert.equal((await getDoc(doc(db,'member_day_counters',day))).data().activeShiftCount,1);
  assert.equal((await getDoc(doc(db,'shift_instances',instanceId))).data().counters.official,1);
});

test('activity registration, attendance and cancellation enforce ownership and prevent duplicates', async () => {
  const db = environment.authenticatedContext('member-uid').firestore();
  const other = environment.authenticatedContext('other-uid').firestore();
  const date = new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Ho_Chi_Minh',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date());
  const id = 'act1__' + date + '__Ca%201__M001';
  const docRef = doc(db,'activity_registrations',id);
  const memberSnapshot = registrationData().memberSnapshot;
  const data = {id, ownerUid:'member-uid', memberId:'M001', activityId:'act1', shiftType:'Ca 1', date,
    memberSnapshot, memberName:'M001', status:'registered',notes:'',createdAt:serverTimestamp(),updatedAt:serverTimestamp()};
  await environment.withSecurityRulesDisabled(ctx => setDoc(doc(ctx.firestore(),'activities','act1'),{date}));
  await assertFails(setDoc(doc(other,'activity_registrations',id),data));
  await assertSucceeds(setDoc(docRef,data));
  await assertFails(setDoc(docRef,data));
  const check = {id:'act1__M001',activityId:'act1',memberId:'M001',registrationId:id, memberName:'M001', memberSnapshot,
    status:'present',shiftType:'Ca 1',shiftDate:date,method:'self_web',adminCheckedIn:false,checkedBy:'M001',timestamp:serverTimestamp(),updatedAt:serverTimestamp()};
  await assertFails(setDoc(doc(other,'activity_checkins',check.id),check));
  await assertFails(setDoc(doc(db,'activity_checkins',check.id),{...check,registrationId:'missing'}));
  await assertSucceeds(setDoc(doc(db,'activity_checkins',check.id),check));
  await assertFails(setDoc(doc(db,'activity_checkins',check.id),check));
  await assertFails(deleteDoc(doc(other,'activity_registrations',id)));
  await assertSucceeds(deleteDoc(docRef));
});

test('multi-shift leave validates all twenty owned shifts and rejects mixed selections', async () => {
  const db = environment.authenticatedContext('member-uid').firestore();
  const ids = Array.from({length:20},(_,i) => 'reg' + i);
  await environment.withSecurityRulesDisabled(async ctx => {
    const batch = writeBatch(ctx.firestore());
    for (const id of [...ids,'other']) batch.set(doc(ctx.firestore(),'activity_registrations',id), {
      memberId:id === 'other' ? 'M002':'M001', activityId:'act', date:'2099-05-04',shiftType:'Ca 1'
    });
    await batch.commit();
  });
  const ref = doc(db,'leave_requests','group');
  const selection = {memberId:'M001',ownerUid:'member-uid',activityId:'act'};
  await assertFails(setDoc(doc(ref,'selections','0'),{...selection,ids:[ids[0],'other']}));
  for (let i=0;i<4;i++) await assertSucceeds(setDoc(doc(ref,'selections',String(i)),{...selection,ids:ids.slice(i*5,i*5+5)}));
  const leave = {id:'group',regId:ids[0],memberId:'M001',shiftDate:'2099-05-04',shiftType:'Ca 1',isActivity:true,
    activityId:'act',reason:'Bận học',status:'Chờ duyệt',createdAt:serverTimestamp(),selectedShiftIds:ids};
  await assertFails(setDoc(ref,{...leave,selectedShiftIds:[...ids.slice(0,19),'other']}));
  await assertSucceeds(setDoc(ref,leave));
  await assertFails(deleteDoc(doc(ref,'selections','0')));
});


test('activity services register, check in, reject leave and approve only the selected shifts', async () => {
  // Replace only the browser Firebase binding. All service transactions go to the emulator.
  const { registerHooks } = await import('node:module');
  const binding = 'data:text/javascript,' + encodeURIComponent(
    'export let db; export const auth = {}; export function useSession(database, uid) { db = database; auth.currentUser = { uid }; }'
  );
  const hook = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === '../firebase.js' && context.parentURL?.endsWith('/secureOperations.js')) {
        return { url: binding, shortCircuit: true };
      }
      return next(specifier, context);
    }
  });
  try {
    const session = await import(binding);
    const service = await import('../src/services/secureOperations.js');
    const member = environment.authenticatedContext('member-uid').firestore();
    const admin = environment.authenticatedContext('admin-uid').firestore();
    const date = new Intl.DateTimeFormat('en-CA', { timeZone:'Asia/Ho_Chi_Minh',year:'numeric',month:'2-digit',day:'2-digit' }).format(new Date());
    await environment.withSecurityRulesDisabled(ctx => setDoc(doc(ctx.firestore(),'activities','act-test'),{date}));
    session.useSession(member,'member-uid');
    const ids = [];
    for (const shiftType of ['Ca 1','Ca 2','Ca 3','Ca 4']) {
      const result = await service.registerActivityShiftSecurely({activityId:'act-test',date,shiftType});
      ids.push(result.registration.id);
    }
    await service.deleteActivityRegistrationSecurely(ids[3]);
    const check = await service.recordActivityCheckInSecurely({activityId:'act-test',date,shiftType:'Ca 1'});
    await assert.rejects(service.recordActivityCheckInSecurely({activityId:'act-test',date,shiftType:'Ca 1'}));
    const payload = {activityId:'act-test',registrationIds:ids.slice(1,3),reason:'Bận học'};
    const denied = await service.submitActivityLeaveSecurely(payload);
    session.useSession(admin,'admin-uid');
    await service.reviewLeaveRequestSecurely(denied.leaveRequest.id,'Đã từ chối');
    for (const id of ids.slice(0,3)) assert.ok((await getDoc(doc(admin,'activity_registrations',id))).exists());
    session.useSession(member,'member-uid');
    const accepted = await service.submitActivityLeaveSecurely(payload);
    session.useSession(admin,'admin-uid');
    await service.reviewLeaveRequestSecurely(accepted.leaveRequest.id,'Đã duyệt');
    for (const id of ids.slice(1)) assert.equal((await getDoc(doc(admin,'activity_registrations',id))).exists(),false);
    assert.ok((await getDoc(doc(admin,'activity_registrations',ids[0]))).exists());
    assert.equal((await getDoc(doc(admin,'activity_checkins',check.checkIn.id))).data().status,'present');
  } finally {
    hook.deregister();
  }
});
