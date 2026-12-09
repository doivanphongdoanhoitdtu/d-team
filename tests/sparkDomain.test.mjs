import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeMember, validateMember } from '../src/domain/memberSchema.js';
import {
  makeMemberDayCounterId,
  makeRegistrationId,
  makeShiftInstanceId,
  resolveQuotaAllocation
} from '../src/domain/shiftQuota.js';
import { evaluateCheckInWindow } from '../src/domain/shiftAttendance.js';

test('department never grants a member type implicitly', () => {
  const member = normalizeMember({
    id: 'M001', name: 'Member', department: 'Cộng tác viên', status: 'active'
  });
  assert.equal(member.memberType, 'legacy_unknown');
  assert.ok(validateMember(member).includes('Chưa xác định loại nhân sự'));
});

test('Spark document IDs use stable Firebase UID ownership', () => {
  const instanceId = makeShiftInstanceId('2026-12-09', 'Ca 1');
  assert.equal(instanceId, '2026-12-09__Ca%201');
  assert.equal(makeRegistrationId(instanceId, 'firebase-uid'), '2026-12-09__Ca%201__firebase-uid');
  assert.equal(makeMemberDayCounterId('firebase-uid', '2026-12-09'), 'firebase-uid__2026-12-09');
});

test('quota allocation keeps official and collaborator counters separate', () => {
  const snapshot = {
    capacityMode: 'limited',
    capacity: { official: 1, collaborator: 1 },
    borrowingPolicy: 'none'
  };
  assert.equal(resolveQuotaAllocation(snapshot, { official: 0, collaborator: 1 }, 'official').allowed, true);
  assert.equal(resolveQuotaAllocation(snapshot, { official: 1, collaborator: 0 }, 'official').allowed, false);
});

test('attendance window accepts Firestore Timestamp-shaped values', () => {
  const timestamp = millis => ({ seconds: Math.floor(millis / 1000), nanoseconds: (millis % 1000) * 1000000 });
  const now = Date.now();
  const result = evaluateCheckInWindow({
    checkInOpensAt: timestamp(now - 1000),
    lateAfter: timestamp(now + 1000),
    checkInClosesAt: timestamp(now + 2000)
  }, new Date(now));
  assert.deepEqual(result, { allowed: true, punctualityStatus: 'on_time' });
});
