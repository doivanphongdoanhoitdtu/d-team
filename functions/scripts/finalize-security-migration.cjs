const { applicationDefault, initializeApp } = require('firebase-admin/app');
const { getAuth } = require('firebase-admin/auth');
const { FieldValue, getFirestore } = require('firebase-admin/firestore');

const shouldApply = process.argv.includes('--apply');
const deleteLegacyOnly = process.argv.includes('--delete-legacy-only');

async function listAllUsers(auth) {
  const users = [];
  let pageToken;
  do {
    const page = await auth.listUsers(1000, pageToken);
    users.push(...page.users);
    pageToken = page.pageToken;
  } while (pageToken);
  return users;
}

async function main() {
  initializeApp({ credential: applicationDefault() });
  const auth = getAuth();
  const db = getFirestore();
  const [users, rolesSnapshot, legacyAccountsSnapshot] = await Promise.all([
    listAllUsers(auth),
    db.collection('access_roles').get(),
    db.collection('admin_accounts').get()
  ]);
  const roles = new Map(rolesSnapshot.docs.map((item) => [item.id, item.data()]));
  const targets = users.filter((user) => {
    const role = roles.get(user.uid)?.role || user.customClaims?.role || 'member';
    return role !== 'superadmin' && roles.has(user.uid);
  });
  const summary = {
    mode: shouldApply ? 'apply' : 'dry-run',
    accountsToRequirePasswordChange: deleteLegacyOnly ? 0 : targets.length,
    legacyAdminAccountDocuments: legacyAccountsSnapshot.size,
    updatedAccounts: 0,
    deletedLegacyDocuments: 0,
    failures: []
  };

  if (shouldApply) {
    for (const user of (deleteLegacyOnly ? [] : targets)) {
      try {
        const access = roles.get(user.uid);
        await auth.setCustomUserClaims(user.uid, {
          ...(user.customClaims || {}),
          role: access.role,
          memberId: access.memberId,
          status: access.status || 'active',
          mustChangePassword: true
        });
        const batch = db.batch();
        batch.set(db.doc(`access_roles/${user.uid}`), {
          mustChangePassword: true,
          updatedAt: FieldValue.serverTimestamp()
        }, { merge: true });
        batch.set(db.doc(`members/${user.uid}`), {
          mustChangePassword: true,
          updatedAt: FieldValue.serverTimestamp()
        }, { merge: true });
        await batch.commit();
        await auth.revokeRefreshTokens(user.uid);
        summary.updatedAccounts += 1;
      } catch (error) {
        summary.failures.push({ uid: user.uid, code: error.code || 'unknown' });
      }
    }
    for (const item of legacyAccountsSnapshot.docs) {
      await item.ref.delete();
      summary.deletedLegacyDocuments += 1;
    }
  }
  console.log(JSON.stringify(summary, null, 2));
  if (summary.failures.length > 0) process.exitCode = 1;
}

main().catch((error) => {
  console.error(`${error.code || 'error'}: ${error.message || 'Không xác định'}`);
  process.exitCode = 1;
});
