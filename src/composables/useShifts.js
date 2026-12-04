import { ref, computed, watch } from 'vue';
import * as XLSX from 'xlsx';
import { useToast } from './useToast.js';
import { useHaptics } from './useHaptics.js';
import { useNotifications } from './useNotifications.js';
import { exportExcelFile } from '../utils/fileExport.js';
import { sanitizeExcelRows } from '../utils/excelSafety.js';
import { buildMemberSnapshot } from '../domain/memberSchema.js';
import {
    DEFAULT_QUOTA_SETTINGS,
    countQuotaUsage,
    isCapacityConsuming,
    makeMemberDayCounterId,
    makeRegistrationId,
    makeShiftInstanceId,
    normalizeQuotaGroup,
    normalizeShiftSettings,
    resolveQuotaAllocation,
    resolveQuotaSnapshot
} from '../domain/shiftQuota.js';
import {
    evaluateCheckInWindow,
    getPunctualityLabel,
    makeCheckInId,
    resolveScheduleSnapshot
} from '../domain/shiftAttendance.js';

const getSavedShifts = () => {
    try {
        const saved = localStorage.getItem('local_shifts');
        if (saved) {
            const parsed = JSON.parse(saved);
            if (Array.isArray(parsed)) return parsed;
        }
    } catch (e) {}
    return [];
};

const getSavedRegistrations = () => {
    try {
        const saved = localStorage.getItem('local_registrations');
        if (saved) {
            const parsed = JSON.parse(saved);
            if (Array.isArray(parsed)) return parsed;
        }
    } catch (e) {}
    return [];
};

const shifts = ref(getSavedShifts());
const registrations = ref(getSavedRegistrations());

// Auto-sync shifts and registrations to localStorage
watch(shifts, (val) => {
    try {
        localStorage.setItem('local_shifts', JSON.stringify(val));
    } catch (e) {}
}, { deep: true });

watch(registrations, (val) => {
    try {
        localStorage.setItem('local_registrations', JSON.stringify(val));
    } catch (e) {}
}, { deep: true });

const getSavedLeaveRequests = () => {
    try {
        const saved = localStorage.getItem('local_leave_requests');
        if (saved) {
            const parsed = JSON.parse(saved);
            if (Array.isArray(parsed)) return parsed;
        }
    } catch (e) {}
    return [];
};

const leaveRequests = ref(getSavedLeaveRequests());

const DEFAULT_SHIFT_SETTINGS = {
    isRegistrationOpen: true, // true = Cho phép thành viên đăng ký, false = Tạm đóng cổng đăng ký
    ...DEFAULT_QUOTA_SETTINGS,
    shiftTypes: [
        { id: 'Ca 1', name: 'Ca 1', time: '7h30 - 9h20', capacityOverride: null },
        { id: 'Ca 2', name: 'Ca 2', time: '9h20 - 11h30', capacityOverride: null },
        { id: 'Ca 3', name: 'Ca 3', time: '13h00 - 15h20', capacityOverride: null },
        { id: 'Ca 4', name: 'Ca 4', time: '15h20 - 17h00', capacityOverride: null }
    ]
};

const getSavedShiftSettings = () => {
    try {
        const saved = localStorage.getItem('shift_settings');
        if (saved) {
            const parsed = JSON.parse(saved);
            if (parsed && Array.isArray(parsed.shiftTypes) && parsed.shiftTypes.length > 0) {
                return normalizeShiftSettings(parsed, DEFAULT_SHIFT_SETTINGS.shiftTypes);
            }
        }
    } catch (e) {}
    return normalizeShiftSettings(JSON.parse(JSON.stringify(DEFAULT_SHIFT_SETTINGS)), DEFAULT_SHIFT_SETTINGS.shiftTypes);
};

const shiftSettings = ref(getSavedShiftSettings());
const showShiftSettingsModal = ref(false);

export function useShifts(membersRef, currentUserRoleRef, loggedInMemberIdRef, deleteModalRef, activityRegistrationsRef = null, activitiesRef = null) {
    const { showToast } = useToast();
    const { scheduleShiftReminder } = useNotifications();

    const shiftTypes = computed(() => {
        if (shiftSettings.value && Array.isArray(shiftSettings.value.shiftTypes) && shiftSettings.value.shiftTypes.length > 0) {
            return shiftSettings.value.shiftTypes;
        }
        return DEFAULT_SHIFT_SETTINGS.shiftTypes;
    });

    const shiftTypeNames = computed(() => shiftTypes.value.map(st => st.name || st.id));

    const openShiftSettingsModal = () => {
        showShiftSettingsModal.value = true;
    };

    const saveShiftSettings = async (newSettings) => {
        const normalizedSettings = normalizeShiftSettings(newSettings, DEFAULT_SHIFT_SETTINGS.shiftTypes);
        for (const override of normalizedSettings.instanceOverrides) {
            const usage = countQuotaUsage(registrations.value, override.date, override.shiftId);
            const newTotal = override.capacity.official + override.capacity.collaborator;
            const usedTotal = usage.official + usage.collaborator + usage.unclassified;
            if (override.capacity.official < usage.official || override.capacity.collaborator < usage.collaborator || newTotal < usedTotal) {
                return showToast(`Không thể giảm quota ${override.shiftId} ngày ${formatDate(override.date)} thấp hơn số người đã đăng ký (TV ${usage.official}, CTV ${usage.collaborator}).`, 'error');
            }
        }

        const previousSettings = toPlainObject(shiftSettings.value);
        shiftSettings.value = normalizedSettings;
        localStorage.setItem('shift_settings', JSON.stringify(shiftSettings.value));

        if (window.firebaseDb && window.FirebaseSDK) {
            try {
                const { doc, setDoc, serverTimestamp } = window.FirebaseSDK;
                await setDoc(doc(window.firebaseDb, 'app_config', 'shift_settings'), shiftSettings.value);
                for (const override of shiftSettings.value.instanceOverrides) {
                    const instanceId = makeShiftInstanceId(override.date, override.shiftId);
                    await setDoc(doc(window.firebaseDb, 'shift_instances', instanceId), {
                        id: instanceId,
                        date: override.date,
                        shiftId: override.shiftId,
                        quotaSnapshot: resolveQuotaSnapshot(shiftSettings.value, override.date, override.shiftId),
                        override: {
                            enabled: true,
                            reason: override.reason,
                            changedBy: loggedInMemberIdRef?.value || 'admin',
                            changedAt: serverTimestamp ? serverTimestamp() : new Date().toISOString()
                        }
                    }, { merge: true });
                }
                const auditId = `quota_${Date.now()}`;
                await setDoc(doc(window.firebaseDb, 'audit_logs', auditId), {
                    id: auditId,
                    action: 'shift_quota_settings_updated',
                    previousValue: previousSettings,
                    newValue: toPlainObject(shiftSettings.value),
                    changedBy: loggedInMemberIdRef?.value || 'admin',
                    changedAt: serverTimestamp ? serverTimestamp() : new Date().toISOString()
                });
            } catch (e) {
                console.warn("Lỗi lưu shift_settings lên cloud:", e);
            }
        }
        showToast('Đã lưu cấu hình ca trực & Đồng bộ Cloud! 🚀');
        showShiftSettingsModal.value = false;
    };

    const toggleRegistrationOpen = async (explicitState = null) => {
        const nextState = explicitState !== null ? Boolean(explicitState) : !(shiftSettings.value?.isRegistrationOpen !== false);
        const updated = {
            ...shiftSettings.value,
            isRegistrationOpen: nextState
        };
        shiftSettings.value = updated;
        localStorage.setItem('shift_settings', JSON.stringify(updated));

        if (window.firebaseDb && window.FirebaseSDK) {
            try {
                const { doc, setDoc } = window.FirebaseSDK;
                await setDoc(doc(window.firebaseDb, 'app_config', 'shift_settings'), updated);
            } catch (e) {
                console.warn("Lỗi lưu toggle shift_settings lên cloud:", e);
            }
        }
        if (nextState) {
            showToast('🟢 Đã MỞ cổng đăng ký ca trực cho thành viên! 🚀');
        } else {
            showToast('🔴 Đã ĐÓNG cổng đăng ký ca trực! (Chỉ Admin mới có thể điều chỉnh)', 'info');
        }
    };

    const resetShiftSettingsToDefault = async () => {
        await saveShiftSettings(DEFAULT_SHIFT_SETTINGS);
        showToast('Đã khôi phục cấu hình ca trực mặc định! ⚡');
    };

    const getTodayStr = () => {
        const d = new Date();
        const yyyy = d.getFullYear();
        const mm = String(d.getMonth() + 1).padStart(2, '0');
        const dd = String(d.getDate()).padStart(2, '0');
        return `${yyyy}-${mm}-${dd}`;
    };

    const getMonthStr = () => {
        const d = new Date();
        const yyyy = d.getFullYear();
        const mm = String(d.getMonth() + 1).padStart(2, '0');
        return `${yyyy}-${mm}`;
    };

    const selectedMonth = ref(getMonthStr());
    const selectedWeek = ref('all');
    const todayDate = computed(() => getTodayStr());

    const toPlainObject = (obj) => JSON.parse(JSON.stringify(obj));

    const findMemberObj = (id) => {
        if (!membersRef || !membersRef.value || !id) return null;
        const target = String(id).trim().toUpperCase();
        const matches = membersRef.value.filter(m => {
            if (!m || typeof m !== 'object') return false;
            for (const key in m) {
                const val = m[key];
                if (val !== undefined && val !== null && typeof val !== 'object') {
                    if (String(val).trim().toUpperCase() === target) {
                        return true;
                    }
                }
            }
            return false;
        });

        if (!matches.length) return null;

        const matchWithRealName = matches.find(m => {
            for (const key in m) {
                if (m[key] && typeof m[key] === 'string' && m[key].trim()) {
                    const val = m[key].trim();
                    if (val.toUpperCase() !== target && !val.startsWith('Thành viên [')) {
                        return true;
                    }
                }
            }
            return false;
        });

        return matchWithRealName || matches[0];
    };

    const getMemberName = (id) => {
        if (!id) return '';
        const target = String(id).trim().toUpperCase();
        const found = findMemberObj(id);
        if (!found) return target;

        const nameKeys = [
            'name', 'fullName', 'hoTen', 'ho_ten', 'full_name', 'ten',
            'Name', 'HoTen', 'FullName', 'HoVaTen', 'ho_va_ten',
            'tenSV', 'ten_sv', 'TenSV', 'StudentName', 'student_name',
            'user_name', 'display_name', 'label'
        ];

        for (const key of nameKeys) {
            if (found[key] && typeof found[key] === 'string' && found[key].trim()) {
                const val = found[key].trim();
                if (val.toUpperCase() !== target && !val.startsWith('Thành viên [')) {
                    return val;
                }
            }
        }

        const excludeKeys = new Set(['id', 'mssv', 'maSV', 'studentId', 'code', 'memberId', 'role', 'department', 'dob', 'createdAt', 'targetShifts', 'password', 'docId']);

        for (const key in found) {
            if (!excludeKeys.has(key) && found[key] && typeof found[key] === 'string' && found[key].trim()) {
                const val = found[key].trim();
                if (val.toUpperCase() !== target && !val.startsWith('Thành viên [')) {
                    return val;
                }
            }
        }

        return target;
    };

    const getMemberDept = (id) => {
        if (!id) return '—';
        const found = findMemberObj(id);
        return found ? (found.department || '—') : '—';
    };

    const formatDate = (dateStr) => {
        if (!dateStr) return '';
        const parts = dateStr.split('-');
        if (parts.length < 3) return dateStr;
        return `${parts[2]}/${parts[1]}/${parts[0]}`;
    };

    const getInitials = (name) => {
        if (!name) return '?';
        const parts = name.trim().split(' ');
        return parts[parts.length - 1].charAt(0).toUpperCase();
    };

    const getWeekNumFromDate = (dateStr) => {
        if (!dateStr) return 1;
        const day = parseInt(dateStr.split('-')[2], 10);
        if (day <= 8) return 1;
        if (day <= 18) return 2;
        if (day <= 25) return 3;
        return 4;
    };

    const getWeekNameFromDate = (dateStr) => {
        const w = getWeekNumFromDate(dateStr);
        if (w === 1) return 'Tuần 1 (Ngày 1 - 8)';
        if (w === 2) return 'Tuần 2 (Ngày 9 - 18)';
        if (w === 3) return 'Tuần 3 (Ngày 19 - 25)';
        return 'Tuần 4 (Ngày 26 - Cuối tháng)';
    };

    // Active Member Helper
    const activeMember = computed(() => {
        if (!membersRef) return null;
        if (currentUserRoleRef.value === 'admin') {
            return membersRef.value.find(m => m.id === loggedInMemberIdRef.value) || membersRef.value[0] || null;
        }
        return membersRef.value.find(m => m.id === loggedInMemberIdRef.value) || null;
    });

    // Form Entry
    const shiftForm = ref({
        memberId: '',
        date: getTodayStr(),
        shiftType: 'Ca 1',
        pageNo: '',
        sttNo: '',
        status: 'Đúng giờ',
        notes: '',
        manualReason: ''
    });

    const resetShiftForm = () => {
        const isAdmin = currentUserRoleRef && currentUserRoleRef.value === 'admin';
        shiftForm.value = {
            memberId: (!isAdmin && loggedInMemberIdRef && loggedInMemberIdRef.value) ? loggedInMemberIdRef.value : (activeMember.value ? activeMember.value.id : ''),
            date: (!isAdmin && todayDate.value) ? todayDate.value : getTodayStr(),
            shiftType: 'Ca 1',
            pageNo: '',
            sttNo: '',
            status: 'Đúng giờ',
            notes: '',
            manualReason: ''
        };
    };

    const saveShift = async () => {
        const isAdmin = currentUserRoleRef?.value === 'admin';
        const memberId = isAdmin ? shiftForm.value.memberId : loggedInMemberIdRef?.value;
        const date = isAdmin ? shiftForm.value.date : todayDate.value;
        const shiftType = shiftForm.value.shiftType;
        if (!memberId) return showToast('Vui lòng chọn Thành Viên Trực!', 'error');
        if (!date || !shiftType) return showToast('Vui lòng chọn ngày và ca trực!', 'error');
        if (!isAdmin && date !== todayDate.value) return showToast('Thành viên chỉ được điểm danh ca của ngày hôm nay!', 'error');
        if (isAdmin && !String(shiftForm.value.manualReason || '').trim()) {
            return showToast('Admin phải nhập lý do khi điểm danh hộ hoặc điểm danh bù!', 'error');
        }

        const registration = registrations.value.find(item =>
            String(item.memberId || '').toUpperCase() === String(memberId).toUpperCase() &&
            item.date === date && item.shiftType === shiftType &&
            !['cancelled', 'leave_approved'].includes(item.status)
        );
        if (!registration) return showToast('Không tìm thấy registration hợp lệ cho thành viên/ngày/ca này!', 'error');

        const checkInId = makeCheckInId(registration.id);
        if (shifts.value.some(item => item.id === checkInId || item.registrationId === registration.id)) {
            return showToast('Registration này đã được điểm danh!', 'error');
        }

        const scheduleSnapshot = resolveScheduleSnapshot(shiftTypes.value, date, shiftType, shiftSettings.value.checkInWindow);
        if (!scheduleSnapshot) return showToast('Ca trực chưa có khung giờ hợp lệ để điểm danh!', 'error');
        const windowResult = isAdmin
            ? { allowed: true, punctualityStatus: 'not_applicable' }
            : evaluateCheckInWindow(scheduleSnapshot, new Date());
        if (!windowResult.allowed) {
            const message = windowResult.reason === 'CHECK_IN_NOT_OPEN'
                ? 'Chưa đến giờ mở điểm danh!'
                : 'Đã quá giờ điểm danh cho ca này!';
            return showToast(message, 'error');
        }
        if (!window.firebaseDb || !window.FirebaseSDK) {
            return showToast('Không thể xác minh thời gian máy chủ. Vui lòng kết nối Cloud để điểm danh!', 'error');
        }

        const shiftMember = findMemberObj(memberId);
        const now = new Date().toISOString();
        const baseCheckIn = {
            id: checkInId,
            registrationId: registration.id,
            instanceId: registration.instanceId || makeShiftInstanceId(date, shiftType),
            memberId,
            memberSnapshot: registration.memberSnapshot || buildMemberSnapshot(shiftMember || { id: memberId }),
            date,
            shiftType,
            presenceStatus: 'present',
            punctualityStatus: windowResult.punctualityStatus,
            completionStatus: 'completed',
            method: isAdmin ? 'admin_manual' : 'self_web',
            checkedBy: loggedInMemberIdRef?.value || memberId,
            manualReason: isAdmin ? String(shiftForm.value.manualReason).trim() : '',
            scheduleSnapshot,
            timeTrust: 'server_recorded_client_classified',
            pageNo: shiftForm.value.pageNo ? Number(shiftForm.value.pageNo) : null,
            sttNo: shiftForm.value.sttNo ? Number(shiftForm.value.sttNo) : null,
            bookReference: {
                pageNo: shiftForm.value.pageNo ? Number(shiftForm.value.pageNo) : null,
                rowNo: shiftForm.value.sttNo ? Number(shiftForm.value.sttNo) : null,
                status: 'unverified'
            },
            status: getPunctualityLabel(windowResult.punctualityStatus),
            notes: shiftForm.value.notes || '',
            createdAt: now,
            schemaVersion: 2
        };

        try {
            const { doc, runTransaction, serverTimestamp } = window.FirebaseSDK;
            if (!runTransaction) throw new Error('TRANSACTION_SDK_UNAVAILABLE');
            const registrationRef = doc(window.firebaseDb, 'registrations', registration.id);
            const checkInRef = doc(window.firebaseDb, 'shifts', checkInId);
            const instanceRef = doc(window.firebaseDb, 'shift_instances', baseCheckIn.instanceId);
            const auditRef = doc(window.firebaseDb, 'audit_logs', `checkin_${checkInId}_${Date.now()}`);

            await runTransaction(window.firebaseDb, async transaction => {
                const [registrationDoc, checkInDoc, instanceDoc] = await Promise.all([
                    transaction.get(registrationRef),
                    transaction.get(checkInRef),
                    transaction.get(instanceRef)
                ]);
                if (!registrationDoc.exists()) throw new Error('REGISTRATION_NOT_FOUND');
                const cloudRegistration = registrationDoc.data();
                if (['cancelled', 'leave_approved'].includes(cloudRegistration.status)) throw new Error('REGISTRATION_NOT_ACTIVE');
                if (checkInDoc.exists()) throw new Error('ALREADY_CHECKED_IN');

                const effectiveSchedule = instanceDoc.data()?.scheduleSnapshot || scheduleSnapshot;
                const effectiveWindowResult = isAdmin
                    ? windowResult
                    : evaluateCheckInWindow(effectiveSchedule, new Date());
                if (!effectiveWindowResult.allowed) throw new Error(effectiveWindowResult.reason);
                const serverValue = serverTimestamp ? serverTimestamp() : now;
                const checkInData = {
                    ...baseCheckIn,
                    scheduleSnapshot: effectiveSchedule,
                    punctualityStatus: effectiveWindowResult.punctualityStatus,
                    status: getPunctualityLabel(effectiveWindowResult.punctualityStatus),
                    checkedInAt: serverValue,
                    recordedAt: serverValue,
                    createdAt: serverValue
                };
                transaction.set(checkInRef, checkInData);
                transaction.update(registrationRef, {
                    status: 'completed',
                    checkInId,
                    completedAt: serverValue,
                    updatedAt: serverValue
                });
                if (isAdmin) {
                    transaction.set(auditRef, {
                        action: 'shift_checkin_manual',
                        registrationId: registration.id,
                        checkInId,
                        actorId: loggedInMemberIdRef?.value || 'admin',
                        reason: baseCheckIn.manualReason,
                        effectiveDate: date,
                        recordedAt: serverValue
                    });
                }
            });

            shifts.value.unshift(baseCheckIn);
            showToast(`Điểm danh thành công: ${baseCheckIn.status}!`);
            resetShiftForm();
        } catch (error) {
            const messages = {
                ALREADY_CHECKED_IN: 'Registration này đã được điểm danh!',
                REGISTRATION_NOT_FOUND: 'Registration không còn tồn tại!',
                REGISTRATION_NOT_ACTIVE: 'Registration đã hủy hoặc đã được duyệt nghỉ!',
                CHECK_IN_NOT_OPEN: 'Chưa đến giờ mở điểm danh!',
                CHECK_IN_CLOSED: 'Đã quá giờ điểm danh!',
                TRANSACTION_SDK_UNAVAILABLE: 'Firebase SDK chưa hỗ trợ transaction. Hãy tải lại trang!'
            };
            showToast(messages[error.message] || `Không thể điểm danh: ${error.message || 'Lỗi Cloud'}`, 'error');
        }
    };

    // Registration Form
    const regForm = ref({
        memberId: loggedInMemberIdRef ? loggedInMemberIdRef.value : '',
        date: getTodayStr(),
        shiftType: 'Ca 1',
        notes: ''
    });

    // Leave Form
    const leaveForm = ref({ memberId: '', selectedRegId: '', shiftDate: '', shiftType: '', department: '', reason: '' });

    watch(
        () => [loggedInMemberIdRef ? loggedInMemberIdRef.value : '', currentUserRoleRef ? currentUserRoleRef.value : ''],
        ([newId, role]) => {
            if (newId && (role !== 'admin' || !regForm.value.memberId)) {
                regForm.value.memberId = newId;
            }
            if (newId && !shiftForm.value.memberId) {
                shiftForm.value.memberId = newId;
            }
            if (newId && !leaveForm.value.memberId) {
                leaveForm.value.memberId = newId;
            }
        },
        { immediate: true }
    );

    const getShiftRegisteredCount = (shiftType, dateStr, quotaGroup = null) => {
        if (!dateStr || !shiftType) return 0;
        const usage = countQuotaUsage(registrations.value, dateStr, shiftType);
        if (quotaGroup) return usage[quotaGroup] || 0;
        return usage.official + usage.collaborator + usage.unclassified;
    };

    const getShiftQuotaState = (shiftType, dateStr, memberId = null) => {
        const member = findMemberObj(memberId || regForm.value.memberId || loggedInMemberIdRef?.value);
        const memberType = normalizeQuotaGroup(member?.memberType);
        const snapshot = resolveQuotaSnapshot(shiftSettings.value, dateStr, shiftType);
        const usage = countQuotaUsage(registrations.value, dateStr, shiftType);
        const allocation = memberType
            ? resolveQuotaAllocation(snapshot, usage, memberType)
            : { allowed: false, reason: 'MEMBER_TYPE_REQUIRED' };
        return {
            snapshot,
            usage,
            memberType,
            allocation,
            remaining: {
                official: snapshot.capacityMode === 'unlimited' ? null : Math.max(0, snapshot.capacity.official - usage.official),
                collaborator: snapshot.capacityMode === 'unlimited' ? null : Math.max(0, snapshot.capacity.collaborator - usage.collaborator)
            }
        };
    };

    const isShiftFullOnDate = (shiftType, dateStr, memberId = null) => {
        if (!dateStr || !shiftType) return false;
        return !getShiftQuotaState(shiftType, dateStr, memberId).allocation.allowed;
    };

    const isShiftTakenOnDate = (shiftType, dateStr) => {
        return isShiftFullOnDate(shiftType, dateStr);
    };

    const getTakenShiftsCountForDate = (dateStr) => {
        if (!dateStr) return 0;
        const allTypes = shiftTypeNames.value;
        return allTypes.filter(st => isShiftFullOnDate(st, dateStr)).length;
    };

    const isRegDateFull = computed(() => {
        if (!regForm.value.date) return false;
        const totalShifts = shiftTypeNames.value.length;
        if (totalShifts === 0) return false;
        return getTakenShiftsCountForDate(regForm.value.date) >= totalShifts;
    });

    const saveRegistration = async () => {
        // Check if registration is closed for non-admin
        if (shiftSettings.value?.isRegistrationOpen === false && (!currentUserRoleRef || currentUserRoleRef.value !== 'admin')) {
            return showToast('🔒 Cổng đăng ký ca trực hiện đang tạm đóng bởi Quản trị viên!', 'error');
        }

        // Enforce memberId for non-admin users or if empty
        if ((!currentUserRoleRef || currentUserRoleRef.value !== 'admin' || !regForm.value.memberId) && loggedInMemberIdRef && loggedInMemberIdRef.value) {
            regForm.value.memberId = loggedInMemberIdRef.value;
        }

        if (!regForm.value.memberId) return showToast('Vui lòng chọn Thành Viên Đăng Ký!', 'error');
        if (!regForm.value.date) return showToast('Vui lòng chọn Ngày Đăng Ký!', 'error');

        const mId = regForm.value.memberId;
        const rDate = regForm.value.date;
        const rShift = regForm.value.shiftType;

        // Block registration for past dates (thành viên thường không được đăng ký quá khứ)
        if (rDate < todayDate.value && (!currentUserRoleRef || currentUserRoleRef.value !== 'admin')) {
            return showToast('⚠️ Không thể đăng ký ca trực cho ngày trong quá khứ! Vui lòng chọn từ hôm nay trở đi.', 'error');
        }

        const registrationMember = findMemberObj(mId);
        const memberType = normalizeQuotaGroup(registrationMember?.memberType);
        if (!registrationMember || registrationMember.status !== 'active') {
            return showToast('Thành viên không tồn tại hoặc tài khoản không hoạt động!', 'error');
        }
        if (!memberType) {
            return showToast('Thành viên chưa được xác định loại nhân sự. Hãy cập nhật official/collaborator trước khi đăng ký!', 'error');
        }

        const isDuplicate = registrations.value.some(r =>
            r.memberId === mId && r.date === rDate && r.shiftType === rShift && isCapacityConsuming(r)
        );
        if (isDuplicate) return showToast(`⚠️ Thành viên đã đăng ký ${rShift} cho ngày ${formatDate(rDate)} rồi!`, 'error');

        const quotaState = getShiftQuotaState(rShift, rDate, mId);
        if (!quotaState.allocation.allowed) {
            return showToast(`⚠️ Quota ${memberType === 'official' ? 'thành viên chính thức' : 'cộng tác viên'} của ${rShift} ngày ${formatDate(rDate)} đã đầy!`, 'error');
        }

        const maxPerDay = Number(shiftSettings.value?.maxPerDay) || 0;
        if (maxPerDay > 0) {
            const countForDay = registrations.value.filter(r => r.memberId === mId && r.date === rDate && isCapacityConsuming(r)).length;
            if (countForDay >= maxPerDay) {
                return showToast(`⚠️ Thành viên đã đăng ký tối đa ${maxPerDay} ca trực trong ngày ${formatDate(rDate)}! Không thể đăng ký thêm.`, 'error');
            }
        }

        const instanceId = makeShiftInstanceId(rDate, rShift);
        const newId = makeRegistrationId(instanceId, mId);
        const quotaSnapshot = resolveQuotaSnapshot(shiftSettings.value, rDate, rShift);
        const baseRegData = {
            id: newId,
            instanceId,
            memberId: mId,
            date: rDate,
            shiftType: rShift,
            notes: regForm.value.notes || '',
            memberSnapshot: buildMemberSnapshot(registrationMember || { id: mId }),
            memberTypeSnapshot: memberType,
            status: 'registered',
            quotaGroup: quotaState.allocation.quotaGroup,
            borrowedFrom: quotaState.allocation.borrowedFrom,
            createdAt: new Date().toISOString()
        };

        const memberName = getMemberName(baseRegData.memberId);

        if (window.firebaseDb && window.FirebaseSDK) {
            try {
                const { doc, runTransaction, serverTimestamp } = window.FirebaseSDK;
                if (!runTransaction) throw new Error('TRANSACTION_SDK_UNAVAILABLE');
                const instanceRef = doc(window.firebaseDb, 'shift_instances', instanceId);
                const registrationRef = doc(window.firebaseDb, 'registrations', newId);
                const dayCounterRef = doc(window.firebaseDb, 'member_day_counters', makeMemberDayCounterId(mId, rDate));

                let committedRegistration = null;
                await runTransaction(window.firebaseDb, async transaction => {
                    const [instanceDoc, registrationDoc, dayCounterDoc] = await Promise.all([
                        transaction.get(instanceRef),
                        transaction.get(registrationRef),
                        transaction.get(dayCounterRef)
                    ]);

                    if (registrationDoc.exists() && isCapacityConsuming(registrationDoc.data())) {
                        throw new Error('ALREADY_REGISTERED');
                    }

                    const localUsage = countQuotaUsage(registrations.value, rDate, rShift);
                    const instanceData = instanceDoc.exists() ? instanceDoc.data() : {};
                    const snapshot = instanceData.quotaSnapshot || quotaSnapshot;
                    const counters = instanceData.counters || localUsage;
                    const allocation = resolveQuotaAllocation(snapshot, counters, memberType);
                    if (!allocation.allowed) throw new Error(allocation.reason || 'QUOTA_FULL');

                    const localDailyCount = registrations.value.filter(registration =>
                        registration.memberId === mId && registration.date === rDate && isCapacityConsuming(registration)
                    ).length;
                    const activeShiftCount = dayCounterDoc.exists()
                        ? Number(dayCounterDoc.data().activeShiftCount) || 0
                        : localDailyCount;
                    if (snapshot.maxPerDay > 0 && activeShiftCount >= snapshot.maxPerDay) {
                        throw new Error('DAILY_LIMIT_REACHED');
                    }

                    const nextCounters = {
                        official: Number(counters.official) || 0,
                        collaborator: Number(counters.collaborator) || 0,
                        unclassified: Number(counters.unclassified) || 0
                    };
                    nextCounters[allocation.quotaGroup] += 1;

                    const transactionRegistration = {
                        ...baseRegData,
                        quotaGroup: allocation.quotaGroup,
                        borrowedFrom: allocation.borrowedFrom,
                        createdAt: serverTimestamp ? serverTimestamp() : baseRegData.createdAt,
                        updatedAt: serverTimestamp ? serverTimestamp() : baseRegData.createdAt
                    };
                    transaction.set(instanceRef, {
                        id: instanceId,
                        date: rDate,
                        shiftId: rShift,
                        quotaSnapshot: snapshot,
                        scheduleSnapshot: instanceData.scheduleSnapshot || resolveScheduleSnapshot(shiftTypes.value, rDate, rShift, shiftSettings.value.checkInWindow),
                        counters: nextCounters,
                        updatedAt: serverTimestamp ? serverTimestamp() : baseRegData.createdAt
                    }, { merge: true });
                    transaction.set(registrationRef, transactionRegistration, { merge: true });
                    transaction.set(dayCounterRef, {
                        memberId: mId,
                        date: rDate,
                        activeShiftCount: activeShiftCount + 1,
                        updatedAt: serverTimestamp ? serverTimestamp() : baseRegData.createdAt
                    }, { merge: true });
                    committedRegistration = {
                        ...baseRegData,
                        quotaGroup: allocation.quotaGroup,
                        borrowedFrom: allocation.borrowedFrom
                    };
                });

                const existingIndex = registrations.value.findIndex(registration => registration.id === newId);
                if (existingIndex >= 0) registrations.value[existingIndex] = committedRegistration;
                else registrations.value.unshift(committedRegistration);
                scheduleShiftReminder(committedRegistration, memberName);
                showToast('Đã đăng ký ca trực thành công! ⏰ Đã bật nhắc nhở');
                regForm.value.notes = '';
            } catch (e) {
                const messages = {
                    ALREADY_REGISTERED: 'Bạn đã đăng ký ca này rồi!',
                    QUOTA_FULL: 'Quota của loại nhân sự này vừa hết. Vui lòng chọn ca khác!',
                    DAILY_LIMIT_REACHED: 'Bạn đã đạt giới hạn số ca được đăng ký trong ngày!',
                    MEMBER_TYPE_REQUIRED: 'Thành viên chưa có loại nhân sự hợp lệ!',
                    TRANSACTION_SDK_UNAVAILABLE: 'Firebase SDK chưa hỗ trợ transaction. Hãy tải lại trang!'
                };
                showToast(messages[e.message] || `Không thể đăng ký ca: ${e.message || 'Lỗi đồng bộ'}`, 'error');
            }
        } else {
            const regData = toPlainObject(baseRegData);
            registrations.value.unshift(regData);
            scheduleShiftReminder(regData, memberName);
            showToast('Đã đăng ký ca ở chế độ Local. Quota chỉ được đảm bảo khi kết nối Cloud!', 'warning');
            regForm.value.notes = '';
        }
    };

    // Leave Form & Approvals
    const leaveStatusFilter = ref('all');

    const availableRegisteredShifts = computed(() => {
        let mId = leaveForm.value.memberId || (activeMember.value ? activeMember.value.id : '');
        if (!mId) return [];
        const canonicalId = String(mId).trim().toUpperCase();

        const regularShifts = registrations.value
            .filter(r => String(r.memberId).trim().toUpperCase() === canonicalId && r.date >= todayDate.value && isCapacityConsuming(r))
            .map(r => ({
                id: r.id,
                date: r.date,
                shiftType: r.shiftType,
                notes: r.notes || '',
                isActivity: false
            }));

        let actShifts = [];
        if (activityRegistrationsRef && activityRegistrationsRef.value) {
            actShifts = activityRegistrationsRef.value
                .filter(r => String(r.memberId).trim().toUpperCase() === canonicalId && r.date >= todayDate.value)
                .map(r => {
                    const act = activitiesRef?.value?.find(a => a.id === r.activityId);
                    const actName = act ? act.name : 'Hoạt động';
                    return {
                        id: r.id,
                        activityId: r.activityId,
                        activityName: actName,
                        date: r.date,
                        shiftType: `Hoạt động: ${actName} (${r.shiftType})`,
                        rawShiftType: r.shiftType,
                        notes: r.notes || '',
                        isActivity: true
                    };
                });
        }

        return [...regularShifts, ...actShifts];
    });

    const onLeaveMemberChange = () => {
        leaveForm.value.selectedRegId = '';
        leaveForm.value.shiftDate = '';
        leaveForm.value.shiftType = '';
        leaveForm.value.department = getMemberDept(leaveForm.value.memberId);
    };

    const onLeaveRegSelect = () => {
        const found = availableRegisteredShifts.value.find(r => r.id === leaveForm.value.selectedRegId);
        if (found) {
            leaveForm.value.shiftDate = found.date;
            leaveForm.value.shiftType = found.shiftType;
        } else {
            leaveForm.value.shiftDate = '';
            leaveForm.value.shiftType = '';
        }
    };

    const saveLeaveRequest = async () => {
        if (!leaveForm.value.memberId) return showToast('Vui lòng chọn Thành Viên!', 'error');
        if (!leaveForm.value.selectedRegId || !leaveForm.value.shiftDate) return showToast('Vui lòng chọn ca trực đã đăng ký để xin nghỉ!', 'error');
        if (!leaveForm.value.reason.trim()) return showToast('Vui lòng nhập Lý Do Xin Nghỉ!', 'error');

        const foundReg = availableRegisteredShifts.value.find(r => r.id === leaveForm.value.selectedRegId);
        const isActivity = Boolean(foundReg?.isActivity);
        const actId = foundReg?.activityId || null;
        const actName = foundReg?.activityName || '';

        const newId = 'l_' + Date.now();
        const leaveMember = findMemberObj(leaveForm.value.memberId);
        const leaveData = toPlainObject({
            id: newId,
            regId: leaveForm.value.selectedRegId,
            activityId: actId,
            activityName: actName,
            isActivity: isActivity,
            memberId: leaveForm.value.memberId,
            memberName: getMemberName(leaveForm.value.memberId),
            department: leaveForm.value.department || getMemberDept(leaveForm.value.memberId),
            memberSnapshot: buildMemberSnapshot(leaveMember || { id: leaveForm.value.memberId }),
            shiftDate: leaveForm.value.shiftDate,
            shiftType: leaveForm.value.shiftType,
            reason: leaveForm.value.reason.trim(),
            status: 'Chờ duyệt',
            createdAt: new Date().toISOString()
        });

        // Always update local reactive state immediately
        const existingIdx = leaveRequests.value.findIndex(l => l.id === newId);
        if (existingIdx === -1) {
            leaveRequests.value.unshift(leaveData);
        }
        try {
            localStorage.setItem('local_leave_requests', JSON.stringify(leaveRequests.value));
        } catch (e) {}

        if (window.firebaseDb && window.FirebaseSDK) {
            try {
                const { collection, doc, setDoc } = window.FirebaseSDK;
                await setDoc(doc(collection(window.firebaseDb, 'leave_requests'), newId), leaveData);
                showToast('Đã nộp đơn xin nghỉ phép! Đang chờ Admin duyệt.');
            } catch (e) {
                showToast('Đã nộp đơn xin nghỉ phép!');
            }
        } else {
            showToast('Đã nộp đơn xin nghỉ phép!');
        }

        leaveForm.value.selectedRegId = '';
        leaveForm.value.shiftDate = '';
        leaveForm.value.shiftType = '';
        leaveForm.value.reason = '';
    };

    const updateLeaveStatus = async (l, newStatus) => {
        if (currentUserRoleRef.value !== 'admin') return showToast('Chỉ Admin mới có quyền duyệt đơn!', 'error');
        const targetRegId = l.regId || l.selectedRegId;
        let savedAtomically = false;
        if ((newStatus === 'Đã duyệt' || newStatus === 'Đồng ý') && targetRegId && !l.isActivity) {
            const registration = registrations.value.find(r => r.id === targetRegId);
            if (!registration) return showToast('Không tìm thấy đăng ký gốc để hoàn slot!', 'error');
            const nextLeaveRequest = { ...l, status: newStatus };
            const released = await deleteRegistration(registration, 'leave_approved', nextLeaveRequest);
            if (!released) return;
            Object.assign(l, nextLeaveRequest);
            savedAtomically = Boolean(window.firebaseDb && window.FirebaseSDK);
        } else {
            l.status = newStatus;
        }

        try {
            localStorage.setItem('local_leave_requests', JSON.stringify(leaveRequests.value));
        } catch (e) {}

        if (!savedAtomically && window.firebaseDb && window.FirebaseSDK) {
            try {
                const { collection, doc, setDoc } = window.FirebaseSDK;
                await setDoc(doc(collection(window.firebaseDb, 'leave_requests'), l.id), toPlainObject(l), { merge: true });
                showToast(`Đã cập nhật trạng thái đơn: ${newStatus}!`);
            } catch (e) { }
        } else {
            showToast(`Đã cập nhật trạng thái đơn: ${newStatus}!`);
        }
    };

    const filteredLeaveRequests = computed(() => {
        let list = leaveRequests.value;
        if (currentUserRoleRef.value === 'member') {
            const myId = String(loggedInMemberIdRef.value || '').trim().toUpperCase();
            list = list.filter(l => String(l.memberId || '').trim().toUpperCase() === myId);
        }
        if (leaveStatusFilter.value !== 'all') {
            list = list.filter(l => l.status === leaveStatusFilter.value);
        }
        return list;
    });

    const pendingLeaveCount = computed(() => {
        return leaveRequests.value.filter(l => l.status === 'Chờ duyệt').length;
    });

    const isDateInSelectedWeek = (dateStr) => {
        if (!dateStr) return false;
        if (!selectedWeek.value || selectedWeek.value === 'all') return true;
        const parts = dateStr.split('-');
        if (parts.length < 3) return true;
        const day = parseInt(parts[2], 10);
        if (selectedWeek.value === '1') return day >= 1 && day <= 8;
        if (selectedWeek.value === '2') return day >= 9 && day <= 18;
        if (selectedWeek.value === '3') return day >= 19 && day <= 25;
        if (selectedWeek.value === '4') return day >= 26;
        return true;
    };

    const isDateInSelectedMonth = (dateStr) => {
        if (!dateStr || !selectedMonth.value) return true;
        return dateStr.substring(0, 7) === selectedMonth.value;
    };

    // Filtered Registrations by Month and Week
    const filteredRegistrations = computed(() => {
        let list = registrations.value.filter(isCapacityConsuming);
        if (selectedMonth.value) {
            list = list.filter(r => isDateInSelectedMonth(r.date));
        }
        if (selectedWeek.value && selectedWeek.value !== 'all') {
            list = list.filter(r => isDateInSelectedWeek(r.date));
        }
        return list;
    });

    // History & Filters
    const historyFilter = ref({ keyword: '', memberId: '', shiftType: '' });
    const searchedShifts = computed(() => {
        let list = shifts.value;
        if (currentUserRoleRef.value === 'member') {
            list = list.filter(s => s.memberId === loggedInMemberIdRef.value);
        }
        if (selectedMonth.value) {
            list = list.filter(s => isDateInSelectedMonth(s.date));
        }
        if (selectedWeek.value && selectedWeek.value !== 'all') {
            list = list.filter(s => isDateInSelectedWeek(s.date));
        }
        return list.filter(s => {
            if (historyFilter.value.memberId && s.memberId !== historyFilter.value.memberId) return false;
            if (historyFilter.value.shiftType && s.shiftType !== historyFilter.value.shiftType) return false;
            if (historyFilter.value.keyword) {
                const kw = historyFilter.value.keyword.toLowerCase();
                const mName = getMemberName(s.memberId).toLowerCase();
                const mId = String(s.memberId).toLowerCase();
                const page = String(s.pageNo || '');
                const stt = String(s.sttNo || '');
                if (!mName.includes(kw) && !mId.includes(kw) && !page.includes(kw) && !stt.includes(kw)) return false;
            }
            return true;
        });
    });

    const deleteRegistration = async (registrationInput, finalStatus = 'cancelled', linkedLeaveRequest = null) => {
        if (currentUserRoleRef && (currentUserRoleRef.value === 'member' || currentUserRoleRef === 'member')) {
            return showToast('Thành viên không được xóa ca trực đã đăng ký! Quản trị viên sẽ xóa sau khi duyệt đơn xin nghỉ.', 'error');
        }
        const registration = typeof registrationInput === 'string'
            ? registrations.value.find(item => item.id === registrationInput)
            : registrationInput;
        if (!registration) {
            showToast('Không tìm thấy đăng ký cần hủy!', 'error');
            return false;
        }
        if (!isCapacityConsuming(registration)) {
            showToast('Đăng ký này đã được hủy hoặc hoàn slot trước đó!', 'warning');
            return false;
        }

        if (window.firebaseDb && window.FirebaseSDK) {
            try {
                const { doc, runTransaction, serverTimestamp } = window.FirebaseSDK;
                if (!runTransaction) throw new Error('TRANSACTION_SDK_UNAVAILABLE');
                const instanceId = registration.instanceId || makeShiftInstanceId(registration.date, registration.shiftType);
                const instanceRef = doc(window.firebaseDb, 'shift_instances', instanceId);
                const registrationRef = doc(window.firebaseDb, 'registrations', registration.id);
                const dayCounterRef = doc(window.firebaseDb, 'member_day_counters', makeMemberDayCounterId(registration.memberId, registration.date));
                const leaveRequestRef = linkedLeaveRequest?.id
                    ? doc(window.firebaseDb, 'leave_requests', linkedLeaveRequest.id)
                    : null;

                await runTransaction(window.firebaseDb, async transaction => {
                    const [registrationDoc, instanceDoc, dayCounterDoc] = await Promise.all([
                        transaction.get(registrationRef),
                        transaction.get(instanceRef),
                        transaction.get(dayCounterRef)
                    ]);
                    const cloudRegistration = registrationDoc.exists() ? registrationDoc.data() : registration;
                    if (!isCapacityConsuming(cloudRegistration)) return;

                    const group = normalizeQuotaGroup(cloudRegistration.quotaGroup || cloudRegistration.memberTypeSnapshot || cloudRegistration.memberSnapshot?.memberType);
                    const currentCounters = instanceDoc.exists()
                        ? (instanceDoc.data().counters || {})
                        : countQuotaUsage(registrations.value, registration.date, registration.shiftType);
                    const nextCounters = {
                        official: Number(currentCounters.official) || 0,
                        collaborator: Number(currentCounters.collaborator) || 0,
                        unclassified: Number(currentCounters.unclassified) || 0
                    };
                    if (group) nextCounters[group] = Math.max(0, nextCounters[group] - 1);
                    else nextCounters.unclassified = Math.max(0, nextCounters.unclassified - 1);

                    const currentDailyCount = dayCounterDoc.exists()
                        ? Number(dayCounterDoc.data().activeShiftCount) || 0
                        : registrations.value.filter(item => item.memberId === registration.memberId && item.date === registration.date && isCapacityConsuming(item)).length;
                    const now = new Date().toISOString();
                    transaction.set(registrationRef, {
                        ...cloudRegistration,
                        status: finalStatus,
                        cancelledAt: serverTimestamp ? serverTimestamp() : now,
                        cancelledBy: loggedInMemberIdRef?.value || 'admin',
                        updatedAt: serverTimestamp ? serverTimestamp() : now
                    }, { merge: true });
                    transaction.set(instanceRef, {
                        id: instanceId,
                        date: registration.date,
                        shiftId: registration.shiftType,
                        counters: nextCounters,
                        updatedAt: serverTimestamp ? serverTimestamp() : now
                    }, { merge: true });
                    transaction.set(dayCounterRef, {
                        memberId: registration.memberId,
                        date: registration.date,
                        activeShiftCount: Math.max(0, currentDailyCount - 1),
                        updatedAt: serverTimestamp ? serverTimestamp() : now
                    }, { merge: true });
                    if (leaveRequestRef) {
                        transaction.set(leaveRequestRef, {
                            ...toPlainObject(linkedLeaveRequest),
                            updatedAt: serverTimestamp ? serverTimestamp() : now
                        }, { merge: true });
                    }
                });
            } catch (e) {
                console.warn('Lỗi hủy đăng ký ca trên Cloud:', e);
                showToast(`Không thể hủy đăng ký: ${e.message || 'Lỗi transaction'}`, 'error');
                return false;
            }
        }
        const localIndex = registrations.value.findIndex(item => item.id === registration.id);
        if (localIndex >= 0) {
            registrations.value[localIndex] = {
                ...registrations.value[localIndex],
                status: finalStatus,
                cancelledAt: new Date().toISOString(),
                cancelledBy: loggedInMemberIdRef?.value || 'admin'
            };
        }
        if (linkedLeaveRequest) Object.assign(linkedLeaveRequest, { updatedAt: new Date().toISOString() });
        showToast(finalStatus === 'leave_approved' ? 'Đã duyệt nghỉ và hoàn slot thành công!' : 'Đã hủy đăng ký và hoàn slot thành công!');
        return true;
    };

    const confirmDeleteRegistration = (regObj) => {
        if (!regObj) return;
        if (currentUserRoleRef && (currentUserRoleRef.value === 'member' || currentUserRoleRef === 'member')) {
            return showToast('Thành viên không được tự xóa ca trực đã đăng ký! Hãy gửi Đơn xin nghỉ phép để Quản trị viên duyệt.', 'error');
        }
        const regName = getMemberName(regObj.memberId);
        const shiftInfo = `${regObj.shiftType} ngày ${formatDate(regObj.date)}`;

        if (deleteModalRef && deleteModalRef.value) {
            deleteModalRef.value = {
                show: true,
                title: 'Hủy Lịch Đăng Ký?',
                message: `Bạn có chắc muốn hủy lịch đăng ký ${shiftInfo} của ${regName} [MSSV: ${regObj.memberId}]?`,
                action: async () => {
                    await deleteRegistration(regObj);
                }
            };
        } else {
            if (confirm(`Bạn có chắc muốn hủy lịch đăng ký ${shiftInfo} của ${regName}?`)) {
                deleteRegistration(regObj);
            }
        }
    };
    const formatDayMonth = (dateStr) => {
        if (!dateStr) return '';
        const parts = dateStr.split('-');
        if (parts.length < 3) return dateStr;
        return `${parseInt(parts[2], 10)}/${parseInt(parts[1], 10)}`;
    };

    const exportShiftScheduleMatrixExcel = async (targetMonth = null, customRegs = null) => {
        const sheetXLSX = XLSX || (typeof window !== 'undefined' ? window.XLSX : null);
        if (!sheetXLSX) {
            return showToast('Thư viện XLSX chưa sẵn sàng!', 'error');
        }

        const monthStr = targetMonth || selectedMonth.value || getMonthStr();
        // An explicitly supplied array, including [], is the exact visible scope.
        const baseList = Array.isArray(customRegs) ? customRegs : registrations.value;
        const currentMembers = membersRef ? (typeof membersRef === 'function' ? membersRef() : (membersRef.value || membersRef)) : [];

        // Filter registrations for selected month and week if applicable
        let monthRegs = baseList.filter(r => r.date && r.date.substring(0, 7) === monthStr);
        if (selectedWeek.value && selectedWeek.value !== 'all') {
            monthRegs = monthRegs.filter(r => isDateInSelectedWeek(r.date));
        }

        if (monthRegs.length === 0) {
            return showToast('Chưa có lịch đăng ký ca trực nào để xuất Excel!', 'warning');
        }

        // Discover unique sorted dates
        const dateSet = new Set();
        monthRegs.forEach(r => { if (r.date) dateSet.add(r.date); });
        const dateList = Array.from(dateSet).sort();

        const configuredTypes = shiftTypeNames.value && shiftTypeNames.value.length > 0 ? shiftTypeNames.value : ['Ca 1', 'Ca 2', 'Ca 3', 'Ca 4'];
        const dynamicTypesSet = new Set(configuredTypes);
        monthRegs.forEach(r => {
            if (r.shiftType) dynamicTypesSet.add(r.shiftType);
        });
        const matrixShiftTypes = Array.from(dynamicTypesSet);

        const rowsData = [];

        // Row 1: Headers
        const row1 = ["BUỔI", "STT"];
        dateList.forEach(d => {
            row1.push(formatDayMonth(d), "");
        });
        rowsData.push(row1);

        // Row 2: Sub-headers
        const row2 = ["", ""];
        dateList.forEach(() => {
            row2.push("MSSV", "HỌ VÀ TÊN");
        });
        rowsData.push(row2);

        // Map shift and date to list of students
        const shiftDateMap = {};
        matrixShiftTypes.forEach(st => {
            shiftDateMap[st] = {};
            dateList.forEach(d => {
                shiftDateMap[st][d] = [];
            });
        });

        monthRegs.forEach(r => {
            const st = r.shiftType || (matrixShiftTypes[0] || 'Ca 1');
            const d = r.date;
            if (shiftDateMap[st] && shiftDateMap[st][d]) {
                const mId = String(r.memberId || '').trim().toUpperCase();
                const mObj = findMemberObj(mId) || (Array.isArray(currentMembers) ? currentMembers.find(m => String(m.id).toUpperCase() === mId) : null);
                const name = r.memberSnapshot?.displayName || r.memberName || mObj?.name || getMemberName(mId);
                shiftDateMap[st][d].push({
                    mssv: mId,
                    name: name
                });
            }
        });

        const merges = [];

        // Date headers merges (Row 1: C1:D1, E1:F1...)
        for (let i = 0; i < dateList.length; i++) {
            const colStart = 2 + i * 2;
            merges.push({
                s: { r: 0, c: colStart },
                e: { r: 0, c: colStart + 1 }
            });
        }

        // Sections per Shift dynamically adapted to actual participants
        matrixShiftTypes.forEach(st => {
            let maxCount = 0;
            dateList.forEach(d => {
                if (shiftDateMap[st][d].length > maxCount) {
                    maxCount = shiftDateMap[st][d].length;
                }
            });

            // Dynamically fit row count to actual participants (only 1 row if empty)
            const rowCount = Math.max(1, maxCount);

            const startRowIndex = rowsData.length;

            for (let idx = 0; idx < rowCount; idx++) {
                const row = [st.toUpperCase(), idx + 1];
                dateList.forEach(d => {
                    const student = shiftDateMap[st][d][idx];
                    if (student) {
                        row.push(student.mssv, student.name);
                    } else {
                        row.push("", "");
                    }
                });
                rowsData.push(row);
            }

            // Vertical merge for BUỔI column (Col A) for this shift block
            merges.push({
                s: { r: startRowIndex, c: 0 },
                e: { r: startRowIndex + rowCount - 1, c: 0 }
            });
        });

        const ws = sheetXLSX.utils.aoa_to_sheet(sanitizeExcelRows(rowsData));
        ws['!merges'] = merges;

        // Set column widths matching template
        const cols = [
            { wch: 10 }, // BUỔI
            { wch: 6 }   // STT
        ];
        dateList.forEach(() => {
            cols.push({ wch: 14 }); // MSSV
            cols.push({ wch: 25 }); // HỌ VÀ TÊN
        });
        ws['!cols'] = cols;

        const wb = sheetXLSX.utils.book_new();
        sheetXLSX.utils.book_append_sheet(wb, ws, "Lịch Ca Làm");
        const fileName = `Lich_Ca_Lam_${monthStr}.xlsx`;
        await exportExcelFile(wb, fileName, showToast);
    };

    return {
        shifts,
        registrations,
        leaveRequests,
        shiftSettings,
        shiftTypes,
        shiftTypeNames,
        showShiftSettingsModal,
        openShiftSettingsModal,
        saveShiftSettings,
        toggleRegistrationOpen,
        resetShiftSettingsToDefault,
        selectedMonth,
        selectedWeek,
        todayDate,
        activeMember,
        getMemberName,
        getMemberDept,
        formatDate,
        getInitials,
        getWeekNumFromDate,
        getWeekNameFromDate,
        shiftForm,
        resetShiftForm,
        saveShift,
        regForm,
        saveRegistration,
        getShiftRegisteredCount,
        getShiftQuotaState,
        isShiftFullOnDate,
        isShiftTakenOnDate,
        getTakenShiftsCountForDate,
        isRegDateFull,
        leaveForm,
        availableRegisteredShifts,
        onLeaveMemberChange,
        onLeaveRegSelect,
        saveLeaveRequest,
        leaveStatusFilter,
        filteredLeaveRequests,
        pendingLeaveCount,
        updateLeaveStatus,
        historyFilter,
        searchedShifts,
        filteredRegistrations,
        deleteRegistration,
        confirmDeleteRegistration,
        exportShiftScheduleMatrixExcel
    };
}
