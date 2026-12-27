import { ref, computed, watch } from 'vue';
import * as XLSX from 'xlsx';
import { useToast } from './useToast.js';
import { useHaptics } from './useHaptics.js';
import { useNotifications } from './useNotifications.js';
import { exportExcelFile } from '../utils/fileExport.js';
import { sanitizeExcelRows } from '../utils/excelSafety.js';
import {
    cancelShiftRegistrationSecurely,
    recordShiftCheckInSecurely,
    registerShiftSecurely,
    reviewLeaveRequestSecurely,
    saveShiftSettingsSecurely,
    submitLeaveRequestSecurely
} from '../services/secureOperations.js';
import {
    DEFAULT_QUOTA_SETTINGS,
    countQuotaUsage,
    isCapacityConsuming,
    normalizeQuotaGroup,
    normalizeShiftSettings,
    makeShiftInstanceId,
    resolveQuotaAllocation,
    resolveQuotaSnapshot
} from '../domain/shiftQuota.js';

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
const shiftInstances = ref({});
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

        try {
            const result = await saveShiftSettingsSecurely(toPlainObject(normalizedSettings));
            shiftSettings.value = normalizeShiftSettings(result.settings, DEFAULT_SHIFT_SETTINGS.shiftTypes);
            localStorage.setItem('shift_settings', JSON.stringify(shiftSettings.value));
            showToast('Đã lưu cấu hình ca trực & đồng bộ Cloud! 🚀');
            showShiftSettingsModal.value = false;
        } catch (error) {
            showToast(error.message || 'Không thể lưu cấu hình ca trực.', 'error');
        }
    };

    const toggleRegistrationOpen = async (explicitState = null) => {
        const nextState = explicitState !== null ? Boolean(explicitState) : !(shiftSettings.value?.isRegistrationOpen !== false);
        const updated = {
            ...shiftSettings.value,
            isRegistrationOpen: nextState
        };
        try {
            const result = await saveShiftSettingsSecurely(toPlainObject(updated));
            shiftSettings.value = normalizeShiftSettings(result.settings, DEFAULT_SHIFT_SETTINGS.shiftTypes);
            localStorage.setItem('shift_settings', JSON.stringify(shiftSettings.value));
        } catch (error) {
            return showToast(error.message || 'Không thể thay đổi trạng thái cổng đăng ký.', 'error');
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

        if (shifts.value.some(item => item.id === registration.id || item.registrationId === registration.id)) {
            return showToast('Registration này đã được điểm danh!', 'error');
        }

        try {
            await recordShiftCheckInSecurely({
                registrationId: registration.id,
                manualReason: isAdmin ? String(shiftForm.value.manualReason).trim() : '',
                pageNo: shiftForm.value.pageNo || null,
                sttNo: shiftForm.value.sttNo || null,
                notes: shiftForm.value.notes || ''
            });
            showToast('Điểm danh thành công!');
            resetShiftForm();
        } catch (error) {
            showToast(error.message || 'Không thể điểm danh.', 'error');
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
        const instance = shiftInstances.value[makeShiftInstanceId(dateStr, shiftType)];
        const snapshot = instance?.quotaSnapshot || resolveQuotaSnapshot(shiftSettings.value, dateStr, shiftType);
        const usage = instance?.counters || countQuotaUsage(registrations.value, dateStr, shiftType);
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

    const registrationMemberMessage = computed(() => {
        const id = currentUserRoleRef?.value === 'admin' ? regForm.value.memberId : loggedInMemberIdRef?.value;
        if (!id && currentUserRoleRef?.value === 'admin') return 'Vui lòng chọn thành viên để xem số chỗ còn lại.';
        const member = findMemberObj(id);
        if (!member) return 'Đang tải thông tin thành viên…';
        if (member.status !== 'active') return 'Tài khoản thành viên không hoạt động.';
        if (!normalizeQuotaGroup(member.memberType)) return 'Hồ sơ chưa có loại thành viên. Vui lòng liên hệ quản trị viên.';
        return '';
    });

    const isShiftFullOnDate = (shiftType, dateStr, memberId = null) => {
        if (!dateStr || !shiftType) return false;
        const state = getShiftQuotaState(shiftType, dateStr, memberId);
        return !!state.memberType && !state.allocation.allowed;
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
        if (registrationMemberMessage.value) return showToast(registrationMemberMessage.value, 'warning');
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

        try {
            const result = await registerShiftSecurely({
                memberId: mId,
                targetUid: registrationMember.uid || registrationMember.docId || '',
                date: rDate,
                shiftType: rShift,
                notes: regForm.value.notes || ''
            });
            const committedRegistration = result.registration;
            const existingIndex = registrations.value.findIndex(item => item.id === committedRegistration.id);
            if (existingIndex >= 0) registrations.value[existingIndex] = committedRegistration;
            else registrations.value.unshift(committedRegistration);
            scheduleShiftReminder(committedRegistration, getMemberName(committedRegistration.memberId));
            showToast('Đã đăng ký ca trực thành công! ⏰ Đã bật nhắc nhở');
            regForm.value.notes = '';
        } catch (error) {
            showToast(error.message || 'Không thể đăng ký ca.', 'error');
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

        try {
            const result = await submitLeaveRequestSecurely({
                registrationId: leaveForm.value.selectedRegId,
                isActivity,
                activityId: actId,
                activityName: actName,
                reason: leaveForm.value.reason.trim()
            });
            if (!leaveRequests.value.some(item => item.id === result.leaveRequest.id)) {
                leaveRequests.value.unshift(result.leaveRequest);
            }
            showToast('Đã nộp đơn xin nghỉ phép! Đang chờ Admin duyệt.');
        } catch (error) {
            return showToast(error.message || 'Không thể nộp đơn xin nghỉ phép.', 'error');
        }

        leaveForm.value.selectedRegId = '';
        leaveForm.value.shiftDate = '';
        leaveForm.value.shiftType = '';
        leaveForm.value.reason = '';
    };

    const updateLeaveStatus = async (l, newStatus) => {
        if (currentUserRoleRef.value !== 'admin') return showToast('Chỉ Admin mới có quyền duyệt đơn!', 'error');
        const normalizedStatus = newStatus === 'Đồng ý' ? 'Đã duyệt' : newStatus;
        try {
            await reviewLeaveRequestSecurely(l.id, normalizedStatus);
            l.status = normalizedStatus;
            if (normalizedStatus === 'Đã duyệt' && l.regId && !l.isActivity) {
                const registration = registrations.value.find(item => item.id === l.regId);
                if (registration) registration.status = 'leave_approved';
            }
            showToast(`Đã cập nhật trạng thái đơn: ${newStatus}!`);
        } catch (error) {
            showToast(error.message || 'Không thể duyệt đơn.', 'error');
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

        try {
            await cancelShiftRegistrationSecurely(registration.id, finalStatus);
        } catch (error) {
            showToast(error.message || 'Không thể hủy đăng ký.', 'error');
            return false;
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
        registrationMemberMessage,
        shiftInstances,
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
