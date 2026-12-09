const fs = require('node:fs');
const path = require('node:path');
const { applicationDefault, initializeApp } = require('firebase-admin/app');
const { getAuth } = require('firebase-admin/auth');
const { FieldValue, getFirestore } = require('firebase-admin/firestore');

const mappingPath = process.argv[2];
if (!mappingPath) {
  console.error('Cách dùng: npm --prefix functions run provision-users -- <duong-dan/users.json>');
  process.exit(1);
}

const absoluteMappingPath = path.resolve(process.cwd(), mappingPath);
const mappingText = fs.readFileSync(absoluteMappingPath, 'utf8').replace(/^\uFEFF/, '');
const records = JSON.parse(mappingText);
if (!Array.isArray(records)) throw new Error('File mapping phải là một JSON array.');

function createDepartmentId(value) {
  return String(value || '')
    .trim()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function normalizeAndValidateRecords(input) {
  const errors = [];
  const seenMemberIds = new Set();
  const normalized = input.map((record, index) => {
    const row = index + 1;
    const memberId = String(record.memberId || '').trim().toUpperCase();
    const displayName = String(record.displayName || record.name || '').trim();
    const department = String(record.department || '').trim();
    const departmentId = String(record.departmentId || '').trim() || createDepartmentId(department);
    const memberType = String(record.memberType || '').trim().toLowerCase();
    const requestedRole = String(record.role || 'member').trim().toLowerCase();
    const status = String(record.status || 'active').trim().toLowerCase();
    if (!/^[A-Z0-9]{4,16}$/.test(memberId)) errors.push(`Dòng ${row}: MSSV không hợp lệ`);
    if (seenMemberIds.has(memberId)) errors.push(`Dòng ${row}: MSSV ${memberId} bị lặp`);
    seenMemberIds.add(memberId);
    if (!displayName) errors.push(`Dòng ${row}: thiếu họ tên`);
    if (!department) errors.push(`Dòng ${row}: thiếu ban`);
    if (!departmentId) errors.push(`Dòng ${row}: thiếu departmentId`);
    if (!['official', 'collaborator'].includes(memberType)) errors.push(`Dòng ${row}: memberType phải là official hoặc collaborator`);
    if (!['member', 'admin'].includes(requestedRole)) errors.push(`Dòng ${row}: role phải là member hoặc admin`);
    if (!['active', 'inactive', 'graduated'].includes(status)) errors.push(`Dòng ${row}: status không hợp lệ`);
    if (department.toLowerCase() === 'cộng tác viên') errors.push(`Dòng ${row}: Cộng tác viên là memberType, không phải tên ban`);
    return { ...record, memberId, displayName, department, departmentId, memberType, role: requestedRole, status };
  });
  if (errors.length > 0) {
    throw new Error(`Không ghi dữ liệu vì danh sách có ${errors.length} lỗi:\n- ${errors.join('\n- ')}`);
  }
  return normalized;
}

const normalizedRecords = normalizeAndValidateRecords(records);

initializeApp({ credential: applicationDefault(), projectId: process.env.GCLOUD_PROJECT || 'sctdt-a6bf9' });

async function main() {
  const auth = getAuth();
  const db = getFirestore();
  const resetLinks = [];
  const failures = [];

  for (const record of normalizedRecords) {
    const memberId = record.memberId;
    const loginEmail = `${memberId.toLowerCase()}@members.dteam.app`;
    const recoveryEmail = String(record.recoveryEmail || record.email || '').trim().toLowerCase();
    const requestedRole = record.role;
    const status = record.status;

    try {
      let user;
      try {
        user = record.uid ? await auth.getUser(String(record.uid)) : await auth.getUserByEmail(loginEmail);
      } catch (error) {
        if (!['auth/user-not-found', 'auth/invalid-uid'].includes(error.code)) throw error;
        if (recoveryEmail) {
          try {
            user = await auth.getUserByEmail(recoveryEmail);
          } catch (recoveryError) {
            if (recoveryError.code !== 'auth/user-not-found') throw recoveryError;
          }
        }
        if (!user) {
          user = await auth.createUser({
            email: loginEmail,
            displayName: record.displayName || memberId,
            disabled: status !== 'active'
          });
        }
      }

      if (user.email !== loginEmail || user.disabled !== (status !== 'active')) {
        user = await auth.updateUser(user.uid, {
          email: loginEmail,
          displayName: record.displayName || user.displayName || memberId,
          disabled: status !== 'active'
        });
      }

    // Provision có thể chạy lặp lại nhưng không được vô tình hạ tài khoản đã bootstrap.
    const role = user.customClaims?.role === 'superadmin' ? 'superadmin' : requestedRole;

    await auth.setCustomUserClaims(user.uid, { role, memberId, status });
    const legacySnapshot = await db.doc(`members/${memberId}`).get();
    const legacyProfile = legacySnapshot.exists ? legacySnapshot.data() : {};
    await db.doc(`members/${user.uid}`).set({
      ...legacyProfile,
      uid: user.uid,
      id: memberId,
      memberId,
      authEmail: loginEmail,
      recoveryEmail: recoveryEmail || FieldValue.delete(),
      role,
      department: record.department,
      departmentId: record.departmentId,
      memberType: record.memberType,
      status,
      schemaVersion: 2,
      migratedFrom: legacySnapshot.exists ? memberId : null,
      updatedAt: FieldValue.serverTimestamp()
    }, { merge: true });
    await db.doc(`access_roles/${user.uid}`).set({
      role, memberId, status, updatedAt: FieldValue.serverTimestamp()
    }, { merge: true });
    if (legacySnapshot.exists) {
      await legacySnapshot.ref.set({ migratedToUid: user.uid, migrationStatus: 'migrated' }, { merge: true });
    }
    resetLinks.push({
      uid: user.uid,
      memberId,
      resetLink: await auth.generatePasswordResetLink(loginEmail)
    });
    } catch (error) {
      failures.push({ memberId, code: error.code || 'unknown', message: error.message || String(error) });
    }
  }

  console.log(JSON.stringify(resetLinks, null, 2));
  console.error(`Đã provision ${resetLinks.length}/${normalizedRecords.length} tài khoản. Gửi từng resetLink qua kênh riêng tư.`);
  if (failures.length > 0) {
    console.error(JSON.stringify({ failures }, null, 2));
    process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});

