const fs = require('node:fs');
const path = require('node:path');
const { applicationDefault, initializeApp } = require('firebase-admin/app');
const { getFirestore } = require('firebase-admin/firestore');

function clean(value) {
  return String(value || '').trim();
}

function createDepartmentId(value) {
  return clean(value)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function normalizeMemberType(value) {
  const key = clean(value).toLowerCase();
  if (['official', 'tv', 'thành viên', 'thành viên chính thức'].includes(key)) return 'official';
  if (['collaborator', 'ctv', 'cộng tác viên'].includes(key)) return 'collaborator';
  return '';
}

function normalizeStatus(value) {
  const key = clean(value).toLowerCase();
  if (['inactive', 'tạm ngưng'].includes(key)) return 'inactive';
  if (['graduated', 'đã tốt nghiệp'].includes(key)) return 'graduated';
  return 'active';
}

function normalizeRole(value) {
  const key = clean(value).toLowerCase();
  return key === 'admin' || key === 'superadmin' ? 'admin' : 'member';
}

function firstValue(source, keys) {
  for (const key of keys) {
    const value = clean(source[key]);
    if (value) return value;
  }
  return '';
}

function normalizeLegacyMember(docId, source = {}) {
  const memberId = firstValue(source, ['id', 'memberId', 'mssv', 'maSV', 'studentId', 'code']) || clean(docId);
  const displayName = firstValue(source, ['name', 'displayName', 'fullName', 'hoTen', 'user_name', 'display_name']);
  let department = firstValue(source, ['department', 'departmentName', 'ban']);
  let memberType = normalizeMemberType(source.memberType || source.type || source.member_type);
  const issues = [];

  if (department.toLowerCase() === 'cộng tác viên') {
    memberType = memberType || 'collaborator';
    department = '';
    issues.push('Dữ liệu cũ dùng "Cộng tác viên" làm tên ban; cần chọn ban thật');
  }
  if (!/^[A-Z0-9]{4,16}$/.test(memberId.toUpperCase())) issues.push('MSSV không hợp lệ');
  if (!displayName) issues.push('Thiếu họ tên');
  if (!department) issues.push('Thiếu ban');
  if (!memberType) issues.push('Thiếu memberType official/collaborator');
  if (clean(source.role).toLowerCase() === 'superadmin') issues.push('Cần bootstrap lại Superadmin sau provision');

  const user = {
    memberId: memberId.toUpperCase(),
    displayName,
    department,
    departmentId: clean(source.departmentId) || createDepartmentId(department),
    memberType,
    role: normalizeRole(source.role),
    status: normalizeStatus(source.status)
  };
  const recoveryEmail = firstValue(source, ['recoveryEmail', 'email']);
  if (recoveryEmail && !recoveryEmail.endsWith('@members.dteam.app')) user.recoveryEmail = recoveryEmail.toLowerCase();
  if (clean(source.uid)) user.uid = clean(source.uid);
  return { user, issues, sourceDocId: docId };
}

function candidateScore(candidate) {
  let score = 0;
  if (candidate.user.uid) score += 100;
  if (candidate.user.displayName) score += 10;
  if (candidate.user.department) score += 10;
  if (candidate.user.memberType) score += 10;
  score -= candidate.issues.length;
  return score;
}

function buildExportCandidates(documents) {
  const byMemberId = new Map();
  for (const document of documents) {
    const candidate = normalizeLegacyMember(document.id, document.data);
    if (!candidate.user.memberId) continue;
    const previous = byMemberId.get(candidate.user.memberId);
    if (!previous || candidateScore(candidate) > candidateScore(previous)) {
      byMemberId.set(candidate.user.memberId, candidate);
    }
  }
  const selected = Array.from(byMemberId.values()).sort((a, b) => a.user.memberId.localeCompare(b.user.memberId));
  return {
    users: selected.map(item => item.user),
    review: selected
      .filter(item => item.issues.length > 0)
      .map(item => ({ memberId: item.user.memberId, sourceDocId: item.sourceDocId, issues: item.issues })),
    duplicateDocumentsSkipped: documents.length - selected.length
  };
}

function assertOutputOutsideRepository(outputPath) {
  const repositoryRoot = path.resolve(__dirname, '..', '..');
  const relative = path.relative(repositoryRoot, outputPath);
  if (relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))) {
    throw new Error('File chứa dữ liệu thành viên phải được xuất ra ngoài repository. Ví dụ: C:\\secure\\d-team\\users.json');
  }
}

async function main() {
  const args = process.argv.slice(2);
  const outputArgument = args.find(arg => arg !== '--force');
  const force = args.includes('--force');
  if (!outputArgument) {
    throw new Error('Cách dùng: npm --prefix functions run export-users-template -- C:\\secure\\d-team\\users.json [--force]');
  }
  const outputPath = path.resolve(process.cwd(), outputArgument);
  assertOutputOutsideRepository(outputPath);
  if (fs.existsSync(outputPath) && !force) {
    throw new Error(`File đã tồn tại: ${outputPath}. Dùng --force nếu muốn ghi đè.`);
  }
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });

  initializeApp({ credential: applicationDefault(), projectId: process.env.GCLOUD_PROJECT || 'sctdt-a6bf9' });
  const snapshot = await getFirestore().collection('members').get();
  const documents = snapshot.docs.map(item => ({ id: item.id, data: item.data() }));
  const result = buildExportCandidates(documents);
  const reviewPath = outputPath.replace(/\.json$/i, '') + '.review.json';
  fs.writeFileSync(outputPath, JSON.stringify(result.users, null, 2) + '\n', { encoding: 'utf8', flag: force ? 'w' : 'wx' });
  fs.writeFileSync(reviewPath, JSON.stringify({
    sourceDocuments: documents.length,
    usersExported: result.users.length,
    duplicateDocumentsSkipped: result.duplicateDocumentsSkipped,
    recordsNeedingReview: result.review.length,
    records: result.review
  }, null, 2) + '\n', 'utf8');

  console.log(JSON.stringify({
    outputPath,
    reviewPath,
    sourceDocuments: documents.length,
    usersExported: result.users.length,
    duplicateDocumentsSkipped: result.duplicateDocumentsSkipped,
    recordsNeedingReview: result.review.length
  }, null, 2));
}

if (require.main === module) {
  main().catch(error => {
    console.error(error.message || error);
    process.exitCode = 1;
  });
}

module.exports = {
  buildExportCandidates,
  createDepartmentId,
  normalizeLegacyMember
};
