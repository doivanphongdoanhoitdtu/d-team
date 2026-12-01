import { ref, computed } from 'vue';
import { useToast } from './useToast.js';
import {
    MEMBER_SCHEMA_VERSION,
    createDepartmentId,
    getMemberStatusLabel,
    getMemberTypeLabel,
    normalizeMember,
    normalizeMemberStatus,
    normalizeMemberType,
    validateMember
} from '../domain/memberSchema.js';

let initMembers = [];
try {
    const saved = localStorage.getItem('local_members');
    if (saved) {
        const parsed = JSON.parse(saved);
        if (Array.isArray(parsed)) initMembers = parsed.map(normalizeMember);
    }
} catch (e) {}

const members = ref(initMembers);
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
    memberType: 'official', status: 'active', targetShifts: 10, schemaVersion: MEMBER_SCHEMA_VERSION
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

    const getAdminPassword = (mId) => {
        if (!mId) return 'DVP1234BDH';
        const cleanId = mId.toString().trim();
        const last4 = cleanId.length >= 4 ? cleanId.slice(-4) : cleanId.padStart(4, '0');
        return `DVP${last4}BDH`;
    };

    const toPlainObject = (obj) => JSON.parse(JSON.stringify(obj));

    const getRole = () => {
        if (!currentUserRoleRef) return 'admin';
        return typeof currentUserRoleRef === 'string' ? currentUserRoleRef : (currentUserRoleRef.value || 'admin');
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

        if (currentRole === 'member' && loggedInMemberIdRef && loggedInMemberIdRef.value) {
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
        if (role !== 'admin') return showToast('Chỉ Quản trị viên mới có quyền quản lý thành viên!', 'error');
        if (m) {
            editingMember.value = m;
            memberForm.value = { ...normalizeMember(m), targetShifts: m.targetShifts || 10 };
        } else {
            editingMember.value = null;
            memberForm.value = {
                id: '', name: '', department: '', departmentId: '', dob: '', role: 'member',
                memberType: 'official', status: 'active', targetShifts: 10,
                schemaVersion: MEMBER_SCHEMA_VERSION
            };
        }
        showMemberModal.value = true;
    };

    const saveMember = async () => {
        const role = getRole();
        if (role !== 'admin') return showToast('Chỉ Quản trị viên mới có quyền thực hiện!', 'error');
        if (!memberForm.value.id || !memberForm.value.id.trim()) return showToast('Vui lòng nhập MSSV (ID)!', 'error');
        if (!memberForm.value.name || !memberForm.value.name.trim()) return showToast('Vui lòng nhập Họ tên!', 'error');

        const mId = memberForm.value.id.trim().toUpperCase();
        const previousMember = members.value.find(m => m.id === mId);
        const now = new Date().toISOString();
        const mData = toPlainObject(normalizeMember({
            ...memberForm.value,
            id: mId,
            name: memberForm.value.name.trim(),
            department: memberForm.value.department.trim(),
            departmentId: createDepartmentId(memberForm.value.department),
            dob: memberForm.value.dob || '',
            role: memberForm.value.role || 'member',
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

        const idx = members.value.findIndex(m => m.id === mId);
        if (idx !== -1) members.value[idx] = mData;
        else members.value.push(mData);

        localStorage.setItem('local_members', JSON.stringify(members.value));

        if (window.firebaseDb && window.FirebaseSDK) {
            try {
                const { collection, doc, setDoc, deleteDoc } = window.FirebaseSDK;
                const refDoc = doc(collection(window.firebaseDb, 'members'), mId);
                await setDoc(refDoc, mData, { merge: true });

                const adminRefDoc = doc(collection(window.firebaseDb, 'admin_accounts'), mId);
                if (mData.role === 'admin') {
                    const adminPwd = getAdminPassword(mId);
                    await setDoc(adminRefDoc, {
                        id: mId,
                        name: mData.name,
                        department: mData.department,
                        departmentId: mData.departmentId,
                        memberType: mData.memberType,
                        status: mData.status,
                        role: 'admin',
                        targetShifts: 10,
                        password: adminPwd
                    }, { merge: true });
                    showToast(`Đã cấp quyền Quản Trị Viên (Mật khẩu: ${adminPwd}) & Đồng bộ Cloud! 🎉`);
                } else {
                    try {
                        await deleteDoc(adminRefDoc);
                    } catch (e) { }
                    showToast(`Đã chuyển thành User thường & Đồng bộ Cloud! 🎉`);
                }
            } catch (err) {
                console.error("Lỗi đồng bộ Cloud:", err);
                showToast(`Lỗi đồng bộ: ${err.message || 'Không xác định'}`, 'error');
            }
        } else {
            showToast('Đã lưu thông tin thành viên!');
        }
        showMemberModal.value = false;
    };

    const confirmDeleteMember = (m) => {
        deleteModal.value = {
            show: true,
            title: 'Xóa Thành Viên?',
            message: `Bạn có chắc muốn xóa thành viên ${m.name} [MSSV: ${m.id}]?`,
            action: async () => {
                members.value = members.value.filter(i => i.id !== m.id);
                localStorage.setItem('local_members', JSON.stringify(members.value));
                if (window.firebaseDb && window.FirebaseSDK) {
                    try {
                        const { collection, doc, deleteDoc: delDoc } = window.FirebaseSDK;
                        await delDoc(doc(collection(window.firebaseDb, 'members'), m.id));
                        try {
                            await delDoc(doc(collection(window.firebaseDb, 'admin_accounts'), m.id));
                        } catch (e) { }
                    } catch (e) { console.error("Lỗi xóa Cloud:", e); }
                }
                showToast('Đã xóa thành viên!');
            }
        };
    };

    const openBatchModal = () => {
        const role = getRole();
        if (role !== 'admin') return showToast('Chỉ Quản trị viên mới có quyền!', 'error');
        batchText.value = '';
        showBatchModal.value = true;
    };

    const saveBatchMembers = async () => {
        const role = getRole();
        if (role !== 'admin') return showToast('Chỉ Quản trị viên mới có quyền!', 'error');
        if (!batchText.value || !batchText.value.trim()) return showToast('Vui lòng dán danh sách!', 'error');
        const lines = batchText.value.split('\n').map(l => l.trim()).filter(Boolean);
        const parsedMembers = [];
        const errors = [];
        const seenIds = new Set();

        lines.forEach((line, index) => {
            const parts = (line.includes('\t') ? line.split('\t') : line.split(/[;,|]/)).map(p => p.trim());
            if (index === 0 && /^(mssv|id)$/i.test(parts[0])) return;
            if (parts.length < 5) {
                errors.push(`Dòng ${index + 1}: cần đủ MSSV, họ tên, ban, loại nhân sự và trạng thái`);
                return;
            }

            const member = normalizeMember({
                id: parts[0].toUpperCase(),
                name: parts[1],
                department: parts[2],
                departmentId: createDepartmentId(parts[2]),
                memberType: normalizeMemberType(parts[3]),
                status: normalizeMemberStatus(parts[4]),
                role: 'member',
                targetShifts: 10,
                schemaVersion: MEMBER_SCHEMA_VERSION,
                createdAt: new Date().toISOString(),
                updatedAt: new Date().toISOString()
            });
            const rowErrors = validateMember(member);
            const rawStatus = String(parts[4] || '').trim().toLowerCase();
            if (!['active', 'đang hoạt động', 'inactive', 'tạm ngưng', 'graduated', 'đã tốt nghiệp'].includes(rawStatus)) {
                rowErrors.push('Trạng thái không hợp lệ');
            }
            if (seenIds.has(member.id)) rowErrors.push('MSSV bị lặp trong danh sách nhập');
            seenIds.add(member.id);
            if (rowErrors.length > 0) errors.push(`Dòng ${index + 1}: ${rowErrors.join('; ')}`);
            else parsedMembers.push(member);
        });

        if (errors.length > 0) {
            return showToast(`Không nhập dữ liệu. ${errors.slice(0, 3).join(' | ')}${errors.length > 3 ? ` | Và ${errors.length - 3} lỗi khác` : ''}`, 'error');
        }

        for (const mData of parsedMembers) {
            const existing = members.value.find(m => m.id === mData.id);
            if (existing?.createdAt) mData.createdAt = existing.createdAt;
            const idx = members.value.findIndex(m => m.id === mData.id);
            if (idx !== -1) members.value[idx] = mData;
            else members.value.push(mData);

            if (window.firebaseDb && window.FirebaseSDK) {
                try {
                    const { collection, doc, setDoc } = window.FirebaseSDK;
                    await setDoc(doc(collection(window.firebaseDb, 'members'), mData.id), mData, { merge: true });
                } catch (e) {
                    console.warn(`Không thể đồng bộ thành viên ${mData.id}:`, e);
                }
            }
        }

        localStorage.setItem('local_members', JSON.stringify(members.value));
        showToast(`Đã nhập thành công ${parsedMembers.length} thành viên!`);
        showBatchModal.value = false;
    };

    const pushAllMembersToCloud = async () => {
        if (!window.firebaseDb || !window.FirebaseSDK) return showToast('Chưa kết nối Cloud Firestore!', 'error');
        try {
            const { collection, doc, setDoc, deleteDoc } = window.FirebaseSDK;
            for (const rawMember of members.value) {
                const m = normalizeMember(rawMember);
                await setDoc(doc(collection(window.firebaseDb, 'members'), m.id), toPlainObject(m), { merge: true });
                const adminRefDoc = doc(collection(window.firebaseDb, 'admin_accounts'), m.id);
                if (m.role === 'admin') {
                    const adminPwd = getAdminPassword(m.id);
                    await setDoc(adminRefDoc, {
                        id: m.id,
                        name: m.name,
                        department: m.department,
                        departmentId: m.departmentId || createDepartmentId(m.department),
                        memberType: m.memberType || 'legacy_unknown',
                        status: m.status || 'active',
                        role: 'admin',
                        targetShifts: 10,
                        password: adminPwd
                    }, { merge: true });
                } else {
                    try { await deleteDoc(adminRefDoc); } catch (e) {}
                }
            }
            showToast(`Đã đồng bộ toàn bộ ${members.value.length} thành viên (kèm mật khẩu DVP...BDH cho Admin) lên Cloud!`);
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
        showBatchModal,
        batchText,
        openBatchModal,
        saveBatchMembers,
        pushAllMembersToCloud,
        deleteModal
    };
}
