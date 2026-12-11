<template>
  <Transition name="modal-fade">
    <div v-if="show" class="fixed inset-0 bg-slate-900/50 backdrop-blur-sm z-50 flex items-center justify-center p-4">
      <div class="bg-white rounded-2xl max-w-md w-full p-6 shadow-xl space-y-4 max-h-[90vh] overflow-y-auto">
        <div class="flex justify-between items-center border-b border-slate-100 pb-3">
          <h3 class="font-bold text-slate-800 text-base flex items-center gap-2">
            <i class="fa-solid fa-user-gear text-indigo-600"></i> {{ editingMember ? 'Chỉnh Sửa Thành Viên' : 'Thêm Thành Viên Mới' }}
          </h3>
          <button @click="$emit('close')" class="text-slate-400 hover:text-slate-600"><i class="fa-solid fa-xmark text-lg"></i></button>
        </div>

        <form @submit.prevent="$emit('save')" class="space-y-3.5">
          <div>
            <label class="block text-xs font-semibold text-slate-700 uppercase mb-1">Mã Số Sinh Viên (MSSV - ID) <span class="text-red-500">*</span></label>
            <input type="text" v-model="memberForm.id" :disabled="!!editingMember" required placeholder="VD: 20210001"
                   class="w-full border border-slate-300 rounded-lg p-2.5 text-xs focus:ring-2 focus:ring-indigo-500 focus:outline-none font-bold"
                   :class="editingMember ? 'bg-slate-100 text-slate-500 cursor-not-allowed' : 'bg-white'">
          </div>

          <div>
            <label class="block text-xs font-semibold text-slate-700 uppercase mb-1">Họ Và Tên <span class="text-red-500">*</span></label>
            <input type="text" v-model="memberForm.name" required placeholder="VD: Nguyễn Văn An"
                   class="w-full border border-slate-300 rounded-lg p-2.5 text-xs focus:ring-2 focus:ring-indigo-500 focus:outline-none">
          </div>

          <div>
            <div class="flex items-center justify-between mb-1">
              <label class="block text-xs font-semibold text-slate-700 uppercase">Ban Hoạt Động <span class="text-red-500">*</span></label>
              <button type="button" @click="showAddDeptInput = !showAddDeptInput" class="text-[11px] text-indigo-600 font-bold hover:underline cursor-pointer">
                {{ showAddDeptInput ? '▲ Ẩn thêm' : '➕ Thêm Ban mới' }}
              </button>
            </div>

            <div v-if="showAddDeptInput" class="mb-2 flex items-center gap-1">
              <input type="text" v-model="newDeptName" placeholder="Nhập tên Ban mới..."
                     class="flex-grow px-2.5 py-1.5 rounded-lg border border-indigo-300 bg-indigo-50 text-slate-800 text-xs font-semibold focus:outline-none">
              <button type="button" @click="handleAddNewDept" class="px-2.5 py-1.5 bg-indigo-600 hover:bg-indigo-700 text-white font-bold rounded-lg text-xs cursor-pointer">
                Lưu
              </button>
            </div>

            <select v-model="memberForm.department" required class="w-full border border-slate-300 rounded-lg p-2.5 text-xs focus:ring-2 focus:ring-indigo-500 focus:outline-none bg-white font-medium">
              <option value="" disabled>-- Chọn Ban --</option>
              <option v-for="d in departmentOptions" :key="d" :value="d">
                {{ d }}
              </option>
            </select>
          </div>

          <div>
            <label class="block text-xs font-semibold text-slate-700 uppercase mb-1">Loại Nhân Sự <span class="text-red-500">*</span></label>
            <select v-model="memberForm.memberType" required class="w-full border border-slate-300 rounded-lg p-2.5 text-xs focus:ring-2 focus:ring-indigo-500 focus:outline-none bg-white font-semibold">
              <option value="official">Thành viên chính thức</option>
              <option value="collaborator">Cộng tác viên</option>
              <option v-if="memberForm.memberType === 'legacy_unknown'" value="legacy_unknown" disabled>Chưa xác định — cần cập nhật</option>
            </select>
            <p v-if="memberForm.memberType === 'legacy_unknown'" class="text-[11px] text-rose-600 mt-1 font-semibold">Dữ liệu cũ chưa xác định loại nhân sự. Vui lòng chọn lại trước khi lưu.</p>
          </div>

          <div>
            <label class="block text-xs font-semibold text-slate-700 uppercase mb-1">Vai Trò Hệ Thống <span class="text-red-500">*</span></label>
            <select v-if="canEditRole" v-model="memberForm.role" required aria-label="Vai trò hệ thống" class="w-full border border-slate-300 rounded-lg p-2.5 text-xs bg-white font-semibold">
              <option value="member">Thành viên</option>
              <option value="admin">Quản trị viên</option>
            </select>
            <input v-else type="text" :value="roleLabels[editingMember?.role || memberForm.role]" disabled aria-label="Vai trò hệ thống"
                   class="w-full border border-slate-300 rounded-lg p-2.5 text-xs font-bold bg-slate-100 text-slate-500 cursor-not-allowed">
            <label v-if="canEditRole && memberForm.role !== editingMember.role" class="block text-xs font-semibold text-slate-700 mt-2">
              Lý do đổi vai trò
              <input v-model="memberForm.roleChangeReason" required maxlength="300" class="block w-full border border-slate-300 rounded-lg p-2.5 mt-1">
            </label>
          </div>

          <div>
            <label for="member-account-status" class="block text-xs font-semibold text-slate-700 uppercase mb-1">Trạng Thái Tài Khoản <span v-if="canEditStatus" class="text-red-500">*</span></label>
            <select id="member-account-status" v-model="memberForm.status" :disabled="!canEditStatus" :required="canEditStatus"
                    :aria-describedby="canEditStatus ? undefined : 'member-account-status-help'"
                    class="w-full border border-slate-300 rounded-lg p-2.5 text-xs focus:ring-2 focus:ring-indigo-500 focus:outline-none bg-white font-semibold disabled:bg-slate-100 disabled:text-slate-500 disabled:cursor-not-allowed">
              <option value="active">Đang hoạt động</option>
              <option value="inactive">Tạm ngưng</option>
              <option value="graduated">Đã tốt nghiệp</option>
            </select>
            <p v-if="!canEditStatus" id="member-account-status-help" class="mt-1 text-xs text-slate-600">
              Chỉ một Superadmin khác đang hoạt động mới được đổi trạng thái tài khoản này.
            </p>
            <label v-if="canEditStatus && isSuperadminAccount && memberForm.status !== editingMember.status"
                   class="block text-xs font-semibold text-slate-700 mt-2">
              Lý do đổi trạng thái
              <input v-model="memberForm.statusChangeReason" required maxlength="300" class="block w-full border border-slate-300 rounded-lg p-2.5 mt-1">
            </label>
          </div>

          <div>
            <label class="block text-xs font-semibold text-slate-700 uppercase mb-1">Ngày Tháng Năm Sinh</label>
            <input type="date" v-model="memberForm.dob" class="w-full border border-slate-300 rounded-lg p-2.5 text-xs focus:ring-2 focus:ring-indigo-500 focus:outline-none">
          </div>

          <div class="flex justify-end gap-2 pt-2">
            <button type="button" @click="$emit('close')" class="px-4 py-2 text-xs font-semibold text-slate-600 bg-slate-100 rounded-xl">Hủy</button>
            <button type="submit" class="px-5 py-2 text-xs font-bold text-white bg-indigo-600 rounded-xl shadow">Lưu Thành Viên</button>
          </div>
        </form>
      </div>
    </div>
  </Transition>
</template>

<script setup>
import { computed, ref } from 'vue';
import { isCollaboratorDepartment } from '../../domain/memberSchema.js';

const props = defineProps(['show', 'editingMember', 'memberForm', 'departments', 'currentUserRole', 'loggedInMemberId']);
const emit = defineEmits(['close', 'save', 'add-department']);
const departmentOptions = computed(() => (props.departments ?? []).filter(name => !isCollaboratorDepartment(name)));
const roleLabels = { member: 'Thành viên', admin: 'Quản trị viên', superadmin: 'Superadmin' };
const canEditRole = computed(() => props.currentUserRole === 'superadmin'
  && ['member', 'admin'].includes(props.editingMember?.role)
  && props.editingMember.id !== props.loggedInMemberId);
const isSuperadminAccount = computed(() => props.editingMember?.role === 'superadmin');
const canEditStatus = computed(() => !isSuperadminAccount.value
  || (props.currentUserRole === 'superadmin' && props.editingMember.id !== props.loggedInMemberId));

const showAddDeptInput = ref(false);
const newDeptName = ref('');

const handleAddNewDept = () => {
  const name = newDeptName.value.trim();
  if (!name) return;
  emit('add-department', name);
  if (!isCollaboratorDepartment(name)) props.memberForm.department = name;
  newDeptName.value = '';
  showAddDeptInput.value = false;
};
</script>
