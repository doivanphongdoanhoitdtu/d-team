const test = require('node:test');
const assert = require('node:assert/strict');
const { buildExportCandidates, createDepartmentId, normalizeLegacyMember } = require('../scripts/export-users-template.cjs');

test('creates stable department IDs from Vietnamese names', () => {
  assert.equal(createDepartmentId('Ban Hành chính'), 'ban-hanh-chinh');
  assert.equal(createDepartmentId('Ban Truyền thông'), 'ban-truyen-thong');
});

test('normalizes a legacy member without requiring a real email', () => {
  const result = normalizeLegacyMember('C2300023', {
    name: 'Nguyễn Văn A', department: 'Ban Hành chính', memberType: 'official', status: 'active'
  });
  assert.deepEqual(result.user, {
    memberId: 'C2300023',
    displayName: 'Nguyễn Văn A',
    department: 'Ban Hành chính',
    departmentId: 'ban-hanh-chinh',
    memberType: 'official',
    role: 'member',
    status: 'active'
  });
  assert.deepEqual(result.issues, []);
});

test('flags collaborator-as-department records for manual review', () => {
  const result = normalizeLegacyMember('C2300024', {
    name: 'Trần Thị B', department: 'Cộng tác viên'
  });
  assert.equal(result.user.memberType, 'collaborator');
  assert.equal(result.user.department, '');
  assert.ok(result.issues.some(issue => issue.includes('chọn ban thật')));
});

test('deduplicates MSSV and prefers the UID-linked profile', () => {
  const result = buildExportCandidates([
    { id: 'C2300023', data: { id: 'C2300023', name: 'Tên cũ', department: 'Ban Hành chính', memberType: 'official' } },
    { id: 'firebase-uid', data: { uid: 'firebase-uid', memberId: 'C2300023', name: 'Tên mới', department: 'Ban Nhân sự', memberType: 'official' } }
  ]);
  assert.equal(result.users.length, 1);
  assert.equal(result.users[0].uid, 'firebase-uid');
  assert.equal(result.users[0].displayName, 'Tên mới');
  assert.equal(result.duplicateDocumentsSkipped, 1);
});
