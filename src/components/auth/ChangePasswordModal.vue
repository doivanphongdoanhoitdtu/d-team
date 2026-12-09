<template>
  <Transition name="modal-fade">
    <div v-if="show" class="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 p-4 backdrop-blur-sm" @click.self="$emit('close')">
      <div class="w-full max-w-md rounded-3xl border border-slate-200 bg-white p-6 shadow-2xl dark:border-slate-700 dark:bg-slate-900">
        <div class="mb-5 flex items-start justify-between gap-4">
          <div>
            <h2 class="text-lg font-black text-slate-900 dark:text-white">
              <i class="fa-solid fa-key mr-2 text-indigo-600"></i>Đổi mật khẩu
            </h2>
            <p class="mt-1 text-xs text-slate-500 dark:text-slate-400">Nhập mật khẩu hiện tại để xác minh tài khoản.</p>
          </div>
          <button type="button" class="h-9 w-9 rounded-xl text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800" aria-label="Đóng" @click="$emit('close')">
            <i class="fa-solid fa-xmark"></i>
          </button>
        </div>

        <form class="space-y-4" @submit.prevent="submit">
          <label class="block text-xs font-bold text-slate-700 dark:text-slate-200">
            Mật khẩu hiện tại
            <input v-model="form.currentPassword" type="password" required autocomplete="current-password"
                   class="mt-1.5 w-full rounded-xl border border-slate-300 bg-white px-4 py-3 text-sm font-normal text-slate-900 focus:outline-none focus:ring-2 focus:ring-indigo-500 dark:border-slate-700 dark:bg-slate-950 dark:text-white">
          </label>
          <label class="block text-xs font-bold text-slate-700 dark:text-slate-200">
            Mật khẩu mới
            <input v-model="form.newPassword" type="password" minlength="6" required autocomplete="new-password"
                   class="mt-1.5 w-full rounded-xl border border-slate-300 bg-white px-4 py-3 text-sm font-normal text-slate-900 focus:outline-none focus:ring-2 focus:ring-indigo-500 dark:border-slate-700 dark:bg-slate-950 dark:text-white"
                   placeholder="Tối thiểu 6 ký tự">
          </label>
          <label class="block text-xs font-bold text-slate-700 dark:text-slate-200">
            Nhập lại mật khẩu mới
            <input v-model="form.confirmPassword" type="password" minlength="6" required autocomplete="new-password"
                   class="mt-1.5 w-full rounded-xl border border-slate-300 bg-white px-4 py-3 text-sm font-normal text-slate-900 focus:outline-none focus:ring-2 focus:ring-indigo-500 dark:border-slate-700 dark:bg-slate-950 dark:text-white">
          </label>

          <div class="flex justify-end gap-3 pt-2">
            <button type="button" class="rounded-xl bg-slate-100 px-4 py-2.5 text-xs font-bold text-slate-600 hover:bg-slate-200 dark:bg-slate-800 dark:text-slate-200" @click="$emit('close')">Hủy</button>
            <button type="submit" :disabled="isSubmitting" class="rounded-xl bg-indigo-600 px-5 py-2.5 text-xs font-bold text-white hover:bg-indigo-700 disabled:cursor-not-allowed disabled:opacity-60">
              <i class="fa-solid mr-1.5" :class="isSubmitting ? 'fa-spinner fa-spin' : 'fa-shield-halved'"></i>
              {{ isSubmitting ? 'Đang đổi...' : 'Đổi mật khẩu' }}
            </button>
          </div>
        </form>
      </div>
    </div>
  </Transition>
</template>

<script setup>
import { reactive, watch } from 'vue';

const props = defineProps({ show: Boolean, isSubmitting: Boolean });
const emit = defineEmits(['close', 'submit']);
const form = reactive({ currentPassword: '', newPassword: '', confirmPassword: '' });

watch(() => props.show, (visible) => {
  if (!visible) Object.assign(form, { currentPassword: '', newPassword: '', confirmPassword: '' });
});

const submit = () => emit('submit', { ...form });
</script>
