import { ref, computed } from 'vue';
import { useToast } from './useToast.js';
import {
    MEMBER_SCHEMA_VERSION,
    createDepartmentId,
    getMemberStatusLabel,
    getMemberTypeLabel,
    normalizeMember,
    validateMember
} from '../domain/memberSchema.js';
import { isAdminRole, isSuperadminRole } from '../domain/accessControl.js';
import { upsertMemberProfileSecurely } from '../services/secureOperations.js';

// Hồ sơ thành viên không được hydrate từ localStorage trước khi Firebase Auth xác minh người dùng.
const members = ref([]);
const departments = ref([]);

const memberFilterSearch = ref('');
const memberFilterDept = ref('all');
const memberFilterTarget = ref('all');
const memberFilterType = ref('all');
const memberFilterStatus = ref('all');

const showMemberModal = ref(false);
const editingMember = ref(null);
const memberForm = ref({
    id: '', name: '', department: '', departmentId: '', dob: '', role: 'member',
    memberType: 'official', status: 'active', targetShifts: 10, roleChangeReason: '', schemaVersion: MEMBER_SCHEMA_VERSION
});
const showBatchModal = ref(false);
const batchText = ref('');
const deleteModal = ref({ show: false, title: '', message: '', action: null });

export function useMembers(currentUserRoleRef, loggedInMemberIdRef, shiftsRef, registrationsRef, selectedMonthRef) {
    const { showToast } = useToast();

    const syncDepartmentsToCloud = async () => {
        if (window.FirebaseSDK && window.firebaseDb) {
            try {
                const { doc, setDoc } = window.FirebaseSDK;
                const docRef = doc(window.firebaseDb, 'app_config', 'departments');
                await setDoc(docRef, { list: departments.value });
            } catch (err) {
                console.warn('Không thể đồng bộ Ban lên Cloud:', err);
            }
        }
    };

    const addDepartment = async (deptName) => {
        if (!deptName || !deptName.trim()) return showToast('Vui lòng nhập tên Ban mới!', 'error');
        const name = deptName.trim();
        if (departments.value.includes(name)) return showToast('Ban này đã tồn tại!', 'warning');
        departments.value.push(name);
        await syncDepartmentsToCloud();
        showToast(`Đã thêm Ban "${name}" lên Cloud thành công! 🎉`);
    };

    const toPlainObject = (obj) => JSON.parse(JSON.stringify(obj));

    const getRole = () => {
        if (!currentUserRoleRef) return 'member';
        return typeof currentUserRoleRef === 'string' ? currentUserRoleRef : (currentUserRoleRef.value || 'member');
    };

    const resetMemberFilters = () => {
        memberFilterSearch.value = '';
        memberFilterDept.value = 'all';
        memberFilterTarget.value = 'all';
        memberFilterType.value = 'all';
        memberFilterStatus.value = 'all';
    };

    const getDeptColorClass = (dept) => {
        switch (dept) {
            case 'Ban Điều hành': return 'bg-purple-100 text-purple-800 border-purple-300 dark:bg-purple-950 dark:text-purple-300 dark:border-purple-800';
            case 'Ban Hành chính': return 'bg-sky-100 text-sky-800 border-sky-300 dark:bg-sky-950 dark:text-sky-300 dark:border-sky-800';
            case 'Ban Nhân sự': return 'bg-emerald-100 text-emerald-800 border-emerald-300 dark:bg-emerald-950 dark:text-emerald-300 dark:border-emerald-800';
            case 'Ban Truyền thông': return 'bg-amber-100 text-amber-800 border-amber-300 dark:bg-amber-950 dark:text-amber-300 dark:border-amber-800';
            default: return 'bg-slate-100 text-slate-700 border-slate-300 dark:bg-slate-800 dark:text-slate-300 dark:border-slate-700';
        }
    };

    const filteredMembersList = computed(() => {
        let list = members.value;
        const currentRole = getRole();

        if (!isAdminRole(currentRole) && loggedInMemberIdRef && loggedInMemberIdRef.value) {
            list = list.filter(m => m.id === loggedInMemberIdRef.value);
        }

        if (memberFilterSearch.value.trim()) {
            const kw = memberFilterSearch.value.trim().toLowerCase();
            list = list.filter(m => String(m.name).toLowerCase().includes(kw) || String(m.id).toLowerCase().includes(kw));
        }

        if (memberFilterDept.value !== 'all') {
            list = list.filter(m => m.department === memberFilterDept.value);
        }

        if (memberFilterType.value !== 'all') {
            list = list.filter(m => m.memberType === memberFilterType.value);
        }

        if (memberFilterStatus.value !== 'all') {
            list = list.filter(m => m.status === memberFilterStatus.value);
        }

        if (memberFilterTarget.value !== 'all') {
            list = list.filter(m => {
                const actualCnt = shiftsRef && selectedMonthRef && selectedMonthRef.value ? shiftsRef.value.filter(s => s.memberId === m.id && s.date && s.date.substring(0, 7) === selectedMonthRef.value).length : 0;
                return memberFilterTarget.value === 'pass' ? actualCnt >= 10 : actualCnt < 10;
            });
        }

        return list.map(m => {
            const actualCnt = shiftsRef && selectedMonthRef && selectedMonthRef.value ? shiftsRef.value.filter(s => s.memberId === m.id && s.date && s.date.substring(0, 7) === selectedMonthRef.value).length : 0;
            const regCnt = registrationsRef && selectedMonthRef && selectedMonthRef.value ? registrationsRef.value.filter(r => r.memberId === m.id && r.date && r.date.substring(0, 7) === selectedMonthRef.value).length : 0;
            return {
                ...m,
                actualCount: actualCnt,
                regCount: regCnt,
                progressPercent: Math.min(100, Math.round((actualCnt / 10) * 100))
            };
        });
    });

    const openMemberModal = (m = null) => {
        const role = getRole();
        if (!isAdminRole(role)) return showToast('Chỉ Quản trị viên mới có quyền quản lý thành viên!', 'error');
        if (m) {
            editingMember.value = m;
            memberForm.value = { ...normalizeMember(m), targetShifts: m.targetShifts || 10, roleChangeReason: '', statusChangeReason: '' };
        } else {
            return showToast('Gói Spark không thể tạo Firebase Auth user từ web. Hãy dùng script provision-users trước.', 'warning');
        }
        showMemberModal.value = true;
    };

    const saveMember = async () => {
        const role = getRole();
        if (!isAdminRole(role)) return showToast('Chỉ Quản trị viên mới có quyền thực hiện!', 'error');
        if (!memberForm.value.id || !memberForm.value.id.trim()) return showToast('Vui lòng nhập MSSV (ID)!', 'error');
        if (!memberForm.value.name || !memberForm.value.name.trim()) return showToast('Vui lòng nhập Họ tên!', 'error');

        const mId = memberForm.value.id.trim().toUpperCase();
        const previousMember = members.value.find(m => m.id === mId);
        const previousRole = editingMember.value?.role || previousMember?.role || 'member';
        if (!previousMember?.uid && !previousMember?.docId) {
            return showToast('Hồ sơ chưa liên kết Firebase UID. Hãy chạy provision-users trước.', 'error');
        }
        const { role: selectedRole, roleChangeReason, statusChangeReason, ...profileFields } = memberForm.value;
        const roleChange = selectedRole !== previousRole
            ? { expectedRole: previousRole, newRole: selectedRole, reason: String(roleChangeReason || '').trim() }
            : null;
        if (roleChange && (!isSuperadminRole(role) || loggedInMemberIdRef.value === mId
            || !['member', 'admin'].includes(previousRole) || !['member', 'admin'].includes(selectedRole))) {
            return showToast('Bạn không có quyền thực hiện thay đổi vai trò này.', 'error');
        }
        if (roleChange && (!roleChange.reason || roleChange.reason.length > 300)) {
            return showToast('Nhập lý do đổi vai trò từ 1 đến 300 ký tự.', 'error');
        }
        const originalStatus = editingMember.value?.status;
        const statusChange = previousRole === 'superadmin' && memberForm.value.status !== originalStatus
            ? { expectedStatus: originalStatus, reason: String(statusChangeReason || '').trim() }
            : null;
        if (statusChange && (!isSuperadminRole(role) || loggedInMemberIdRef.value === mId)) {
            return showToast('Chỉ một Superadmin khác đang hoạt động mới được đổi trạng thái tài khoản này.', 'error');
        }
        if (statusChange && (!statusChange.reason || statusChange.reason.length > 300)) {
            return showToast('Nhập lý do đổi trạng thái từ 1 đến 300 ký tự.', 'error');
        }
        const now = new Date().toISOString();
        const mData = toPlainObject(normalizeMember({
            ...profileFields,
            id: mId,
            name: memberForm.value.name.trim(),
            department: memberForm.value.department.trim(),
            departmentId: createDepartmentId(memberForm.value.department),
            dob: memberForm.value.dob || '',
            role: previousRole,
            memberType: memberForm.value.memberType,
            status: memberForm.value.status,
            targetShifts: Number(memberForm.value.targetShifts) || 10,
            createdAt: previousMember?.createdAt || now,
            updatedAt: now,
            schemaVersion: MEMBER_SCHEMA_VERSION,
            migrationStatus: 'ready'
        }));
        const validationErrors = validateMember(mData);
        if (validationErrors.length > 0) {
            return showToast(`Không thể lưu thành viên: ${validationErrors.join('; ')}`, 'error');
        }
        if (roleChange && !window.confirm(`Đổi vai trò của ${mId} từ ${previousRole === 'admin' ? 'Quản trị viên' : 'Thành viên'} sang ${selectedRole === 'admin' ? 'Quản trị viên' : 'Thành viên'}?\nLý do: ${roleChange.reason}`)) return;

        try {
            const targetUid = previousMember?.uid || previousMember?.docId || '';
            const result = await upsertMemberProfileSecurely(mData, targetUid, roleChange, statusChange);
            const saved = { ...mData, ...result.profile };
            const idx = members.value.findIndex(m => m.id === mId);
            if (idx !== -1) members.value[idx] = saved;
            else members.value.push(saved);
            showToast(roleChange ? 'Đã cập nhật hồ sơ và vai trò thành viên.' : 'Đã cập nhật hồ sơ thành viên.');
            showMemberModal.value = false;
        } catch (err) {
            console.error('Lỗi cập nhật hồ sơ:', err);
            showToast(err.message || 'Không thể cập nhật hồ sơ thành viên.', 'error');
        }
    };

    const confirmDeleteMember = (m) => {
        showToast(`Gói Spark không thể xóa Firebase Auth user ${m?.id || ''} từ web. Hãy dùng Firebase Console.`, 'warning');
    };

    const confirmResetMemberPassword = (m) => {
        showToast(`Gói Spark không thể đặt lại mật khẩu ${m?.id || ''} từ web. Hãy dùng Firebase Console hoặc script reset-user-password.`, 'warning');
    };

    const openBatchModal = () => {
        const role = getRole();
        if (!isAdminRole(role)) return showToast('Chỉ Quản trị viên mới có quyền!', 'error');
        showToast('Trên Spark, nhập thành viên phải dùng script provision-users để tạo Firebase Auth và hồ sơ đồng bộ.', 'warning');
    };

    const saveBatchMembers = async () => {
        showToast('Hãy dùng npm.cmd --prefix functions run provision-users -- <users.json>.', 'warning');
    };

    const pushAllMembersToCloud = async () => {
        try {
            for (const rawMember of members.value) {
                if (!rawMember.uid && !rawMember.docId) continue;
                const m = normalizeMember(rawMember);
                await upsertMemberProfileSecurely(toPlainObject(m), rawMember.uid || rawMember.docId || '');
            }
            showToast(`Đã đồng bộ hồ sơ của ${members.value.length} thành viên lên Cloud.`);
        } catch (e) {
            showToast('Lỗi đồng bộ danh sách lên Cloud: ' + e.message, 'error');
        }
    };

    return {
        members,
        departments,
        addDepartment,
        memberFilterSearch,
        memberFilterDept,
        memberFilterTarget,
        memberFilterType,
        memberFilterStatus,
        resetMemberFilters,
        getDeptColorClass,
        getMemberTypeLabel,
        getMemberStatusLabel,
        filteredMembersList,
        showMemberModal,
        editingMember,
        memberForm,
        openMemberModal,
        saveMember,
        confirmDeleteMember,
        confirmResetMemberPassword,
        showBatchModal,
        batchText,
        openBatchModal,
        saveBatchMembers,
        pushAllMembersToCloud,
        deleteModal
    };
}
