const { applicationDefault, initializeApp } = require('firebase-admin/app');
const { getAuth } = require('firebase-admin/auth');
const { getFirestore } = require('firebase-admin/firestore');

const APPLY_FLAG = '--apply';
const shouldApply = process.argv.includes(APPLY_FLAG);

function passwordFromMemberId(value) {
  const memberId = String(value || '').trim().toUpperCase();
  const match = /(\d{3})$/.exec(memberId);
  return match ? `Dteam${match[1]}` : null;
}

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
  const [users, accessRolesSnapshot, profilesSnapshot] = await Promise.all([
    listAllUsers(auth),
    db.collection('access_roles').get(),
    db.collection('members').get()
  ]);
  const accessRolesByUid = new Map(accessRolesSnapshot.docs.map((item) => [item.id, item.data()]));
  const superadminMemberIds = new Set();
  for (const user of users) {
    const role = String(accessRolesByUid.get(user.uid)?.role || user.customClaims?.role || 'member');
    if (role === 'superadmin') {
      const memberId = String(user.customClaims?.memberId || '').trim().toUpperCase();
      if (memberId) superadminMemberIds.add(memberId);
    }
  }

  const profilesByMemberId = new Map();
  for (const item of profilesSnapshot.docs) {
    const profile = item.data();
    const memberId = String(profile.id || profile.memberId || item.id).trim().toUpperCase();
    if (!/^[A-Z0-9]{4,16}$/.test(memberId)) continue;
    const candidate = { docId: item.id, ...profile, memberId };
    const current = profilesByMemberId.get(memberId);
    if (!current || item.id === profile.uid) profilesByMemberId.set(memberId, candidate);
  }

  const summary = {
    authUsers: users.length,
    authProviderCounts: {},
    profiles: profilesByMemberId.size,
    eligible: 0,
    toCreate: 0,
    toUpdate: 0,
    updated: 0,
    superadminsSkipped: 0,
    invalidMemberIds: [],
    duplicateOrInvalidProfilesSkipped: profilesSnapshot.size - profilesByMemberId.size,
    failed: []
  };

  for (const user of users) {
    const provider = user.providerData[0]?.providerId || (user.email ? 'password' : 'anonymous');
    summary.authProviderCounts[provider] = (summary.authProviderCounts[provider] || 0) + 1;
  }

  for (const profile of profilesByMemberId.values()) {
    const memberId = profile.memberId;
    const role = profile.role === 'admin' ? 'admin' : (profile.role === 'superadmin' ? 'superadmin' : 'member');

    if (role === 'superadmin' || superadminMemberIds.has(memberId)) {
      summary.superadminsSkipped += 1;
      continue;
    }

    const password = passwordFromMemberId(memberId);
    if (!password) {
      summary.invalidMemberIds.push(memberId);
      continue;
    }

    const loginEmail = `${memberId.toLowerCase()}@members.dteam.app`;
    let user;
    try {
      user = await auth.getUserByEmail(loginEmail);
      if (user.customClaims?.role === 'superadmin') {
        summary.superadminsSkipped += 1;
        continue;
      }
      summary.toUpdate += 1;
    } catch (error) {
      if (error.code !== 'auth/user-not-found') throw error;
      summary.toCreate += 1;
    }

    summary.eligible += 1;
    if (!shouldApply) continue;

    try {
      const status = ['inactive', 'graduated'].includes(profile.status) ? profile.status : 'active';
      if (user) {
        user = await auth.updateUser(user.uid, {
          password,
          displayName: profile.name || profile.displayName || memberId,
          disabled: status !== 'active'
        });
      } else {
        user = await auth.createUser({
          email: loginEmail,
          password,
          displayName: profile.name || profile.displayName || memberId,
          disabled: status !== 'active'
        });
      }
      await auth.setCustomUserClaims(user.uid, {
        ...(user.customClaims || {}),
        role,
        memberId,
        status,
        mustChangePassword: false
      });
      const { docId, ...profileData } = profile;
      await db.doc(`members/${user.uid}`).set({
        ...profileData,
        uid: user.uid,
        id: memberId,
        memberId,
        authEmail: loginEmail,
        role,
        status,
        mustChangePassword: false
      }, { merge: true });
      await db.doc(`access_roles/${user.uid}`).set({
        role, memberId, status, mustChangePassword: false
      }, { merge: true });
      if (docId !== user.uid) {
        await db.doc(`members/${docId}`).set({
          migratedToUid: user.uid,
          migrationStatus: 'migrated'
        }, { merge: true });
      }
      await auth.revokeRefreshTokens(user.uid);
      summary.updated += 1;
    } catch (error) {
      summary.failed.push({ memberId, code: error.code || 'unknown' });
    }
  }

  console.log(JSON.stringify({
    mode: shouldApply ? 'apply' : 'dry-run',
    ...summary
  }, null, 2));

  if (summary.failed.length > 0) process.exitCode = 1;
}

if (require.main === module) {
  main().catch((error) => {
    console.error(`${error.code || 'error'}: ${error.message || 'Không xác định'}`);
    process.exitCode = 1;
  });
}

module.exports = { passwordFromMemberId };
