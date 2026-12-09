const { applicationDefault, initializeApp } = require('firebase-admin/app');
const { getAuth } = require('firebase-admin/auth');
const { FieldValue, getFirestore } = require('firebase-admin/firestore');

const [uid, memberId] = process.argv.slice(2);
if (!uid || !memberId) {
  console.error('Cách dùng: npm --prefix functions run bootstrap -- <firebaseUid> <MSSV>');
  process.exit(1);
}

initializeApp({ credential: applicationDefault(), projectId: process.env.GCLOUD_PROJECT || 'sctdt-a6bf9' });

async function main() {
  const normalizedMemberId = memberId.trim().toUpperCase();
  await getAuth().setCustomUserClaims(uid, {
    role: 'superadmin', memberId: normalizedMemberId, status: 'active'
  });
  const db = getFirestore();
  await db.doc(`members/${uid}`).set({
    uid, id: normalizedMemberId, memberId: normalizedMemberId,
    role: 'superadmin', status: 'active', updatedAt: FieldValue.serverTimestamp()
  }, { merge: true });
  await db.doc(`access_roles/${uid}`).set({
    role: 'superadmin', memberId: normalizedMemberId,
    status: 'active', updatedAt: FieldValue.serverTimestamp()
  }, { merge: true });
  await db.doc('system_settings/access_control').set({
    superadminUids: FieldValue.arrayUnion(uid), updatedAt: FieldValue.serverTimestamp()
  }, { merge: true });
  console.log(`Đã bootstrap Superadmin ${normalizedMemberId} (${uid}).`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});

