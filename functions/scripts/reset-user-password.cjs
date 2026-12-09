const { applicationDefault, initializeApp } = require('firebase-admin/app');
const { getAuth } = require('firebase-admin/auth');
const { FieldValue, getFirestore } = require('firebase-admin/firestore');
const { passwordFromMemberId } = require('./set-initial-passwords.cjs');

const shouldApply = process.argv.includes('--apply');
const memberId = String(process.argv.slice(2).find((value) => value !== '--apply') || '').trim().toUpperCase();

async function main() {
  if (!/^[A-Z0-9]{4,16}$/.test(memberId)) {
    throw new Error('Hãy cung cấp một MSSV hợp lệ, ví dụ: C2300023.');
  }
  const password = passwordFromMemberId(memberId);
  if (!password) throw new Error('MSSV phải kết thúc bằng ba chữ số.');

  initializeApp({ credential: applicationDefault() });
  const auth = getAuth();
  const db = getFirestore();
  const email = `${memberId.toLowerCase()}@members.dteam.app`;
  const user = await auth.getUserByEmail(email);
  const roleSnapshot = await db.doc(`access_roles/${user.uid}`).get();
  const role = String(roleSnapshot.data()?.role || user.customClaims?.role || 'member');
  if (role === 'superadmin') throw new Error('Không đặt lại mật khẩu superadmin bằng script này.');

  if (!shouldApply) {
    console.log(JSON.stringify({ mode: 'dry-run', memberId, uid: user.uid, action: 'reset-password' }, null, 2));
    return;
  }

  await auth.updateUser(user.uid, { password });
  await auth.setCustomUserClaims(user.uid, {
    ...(user.customClaims || {}),
    role,
    memberId,
    status: roleSnapshot.data()?.status || user.customClaims?.status || 'active',
    mustChangePassword: false
  });
  const batch = db.batch();
  batch.set(db.doc(`access_roles/${user.uid}`), {
    mustChangePassword: false,
    passwordResetAt: FieldValue.serverTimestamp(),
    updatedAt: FieldValue.serverTimestamp()
  }, { merge: true });
  batch.set(db.doc(`members/${user.uid}`), {
    mustChangePassword: false,
    passwordResetAt: FieldValue.serverTimestamp(),
    updatedAt: FieldValue.serverTimestamp()
  }, { merge: true });
  batch.set(db.collection('audit_logs').doc(), {
    action: 'user_password_reset_by_local_admin',
    targetUid: user.uid,
    memberId,
    createdAt: FieldValue.serverTimestamp()
  });
  await batch.commit();
  await auth.revokeRefreshTokens(user.uid);
  console.log(JSON.stringify({ mode: 'apply', memberId, uid: user.uid, password }, null, 2));
}

main().catch((error) => {
  console.error(`${error.code || 'error'}: ${error.message || 'Không xác định'}`);
  process.exitCode = 1;
});
