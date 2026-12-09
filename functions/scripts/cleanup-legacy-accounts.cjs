const { applicationDefault, initializeApp } = require('firebase-admin/app');
const { getAuth } = require('firebase-admin/auth');
const { getFirestore } = require('firebase-admin/firestore');

const shouldApply = process.argv.includes('--apply');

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

function isUnlinkedAnonymousUser(user, linkedUids) {
  return user.providerData.length === 0
    && !user.email
    && !user.phoneNumber
    && !user.customClaims?.role
    && !user.customClaims?.memberId
    && !linkedUids.has(user.uid);
}

async function main() {
  initializeApp({ credential: applicationDefault() });
  const auth = getAuth();
  const db = getFirestore();
  const [users, rolesSnapshot, profilesSnapshot] = await Promise.all([
    listAllUsers(auth),
    db.collection('access_roles').get(),
    db.collection('members').get()
  ]);

  const linkedUids = new Set(rolesSnapshot.docs.map((item) => item.id));
  for (const item of profilesSnapshot.docs) {
    const profile = item.data();
    if (profile.uid) linkedUids.add(String(profile.uid));
    if (item.id.length > 20) linkedUids.add(item.id);
  }

  const anonymousUsers = users.filter((user) => isUnlinkedAnonymousUser(user, linkedUids));
  const passwordUsers = users.filter((user) => user.providerData.some((provider) => provider.providerId === 'password'));
  const legacyAdminRef = db.doc('members/ADMIN');
  const legacyAdminSnapshot = await legacyAdminRef.get();

  const summary = {
    mode: shouldApply ? 'apply' : 'dry-run',
    authUsersBefore: users.length,
    passwordUsersPreserved: passwordUsers.length,
    anonymousUsersMatched: anonymousUsers.length,
    anonymousUsersDeleted: 0,
    legacyAdminExisted: legacyAdminSnapshot.exists,
    legacyAdminDeleted: false,
    failures: []
  };

  if (shouldApply && anonymousUsers.length > 0) {
    const result = await auth.deleteUsers(anonymousUsers.map((user) => user.uid));
    summary.anonymousUsersDeleted = result.successCount;
    summary.failures = result.errors.map((item) => ({ index: item.index, code: item.error.code }));
  }

  if (shouldApply && legacyAdminSnapshot.exists) {
    await legacyAdminRef.delete();
    summary.legacyAdminDeleted = true;
  }

  console.log(JSON.stringify(summary, null, 2));
  if (summary.failures.length > 0) process.exitCode = 1;
}

if (require.main === module) {
  main().catch((error) => {
    console.error(`${error.code || 'error'}: ${error.message || 'Không xác định'}`);
    process.exitCode = 1;
  });
}

module.exports = { isUnlinkedAnonymousUser };
