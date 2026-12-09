import { ref } from 'vue';
import { doc, getDoc } from 'firebase/firestore';
import {
    EmailAuthProvider,
    onAuthStateChanged,
    reauthenticateWithCredential,
    signInWithEmailAndPassword,
    signOut,
    updatePassword
} from 'firebase/auth';
import { auth, db } from '../firebase.js';
import { normalizeAppRole } from '../domain/accessControl.js';
import { memberIdToAuthEmail, normalizeMemberLoginId, validateMemberLoginId } from '../domain/authIdentity.js';
import { useToast } from './useToast.js';

const isLoggedIn = ref(false);
const isAuthReady = ref(false);
const isAuthenticating = ref(false);
const loginForm = ref({ memberId: '', password: '' });
const currentUserRole = ref('member');
const authenticatedRole = ref('member');
const loggedInMemberId = ref('');
const firebaseUid = ref('');
const isChangingPassword = ref(false);

const SENSITIVE_CACHE_KEYS = [
    'socatruc_is_logged_in',
    'socatruc_user_role',
    'socatruc_member_id',
    'local_members',
    'local_leave_requests',
    'local_activity_checkins'
];

function clearLegacyAuthAndSensitiveCache() {
    SENSITIVE_CACHE_KEYS.forEach((key) => localStorage.removeItem(key));
}

async function resolveSession(user, forceRefresh = false) {
    if (!user) {
        isLoggedIn.value = false;
        currentUserRole.value = 'member';
        authenticatedRole.value = 'member';
        loggedInMemberId.value = '';
        firebaseUid.value = '';
        return;
    }

    const token = await user.getIdTokenResult(forceRefresh);
    const role = normalizeAppRole(token.claims.role);
    let memberId = String(token.claims.memberId || '').trim().toUpperCase();
    let status = String(token.claims.status || 'active');

    try {
        const profileSnapshot = await getDoc(doc(db, 'members', user.uid));
        if (profileSnapshot.exists()) {
            const profile = profileSnapshot.data();
            memberId = String(profile.id || profile.memberId || memberId).trim().toUpperCase();
            status = String(profile.status || status);
        }
    } catch (error) {
        console.warn('Không thể đọc hồ sơ đăng nhập:', error.code || error.message);
    }

    if (!memberId) throw new Error('Tài khoản Firebase chưa được liên kết với hồ sơ thành viên.');
    if (status !== 'active') throw new Error('Tài khoản hiện không ở trạng thái hoạt động.');

    firebaseUid.value = user.uid;
    loggedInMemberId.value = memberId;
    authenticatedRole.value = role;
    currentUserRole.value = role === 'superadmin' ? 'admin' : role;
    isLoggedIn.value = true;
}

let authObserverStarted = false;

export function useAuth() {
    const { showToast } = useToast();

    if (!authObserverStarted) {
        authObserverStarted = true;
        clearLegacyAuthAndSensitiveCache();
        onAuthStateChanged(auth, async (user) => {
            try {
                await resolveSession(user);
            } catch (error) {
                await signOut(auth).catch(() => {});
                isLoggedIn.value = false;
                showToast(error.message || 'Không thể xác minh tài khoản.', 'error');
            } finally {
                isAuthReady.value = true;
            }
        });
    }

    const handleLogin = async () => {
        const memberId = normalizeMemberLoginId(loginForm.value.memberId);
        const password = String(loginForm.value.password || '');
        if (!validateMemberLoginId(memberId)) return showToast('MSSV phải gồm 4-16 chữ cái hoặc chữ số.', 'error');
        if (!password) return showToast('Vui lòng nhập mật khẩu.', 'error');

        isAuthenticating.value = true;
        try {
            const email = memberIdToAuthEmail(memberId);
            const credential = await signInWithEmailAndPassword(auth, email, password);
            await resolveSession(credential.user, true);
            showToast('Đăng nhập thành công.');
            return true;
        } catch (error) {
            const messages = {
                'auth/invalid-credential': 'MSSV hoặc mật khẩu không đúng.',
                'auth/invalid-email': 'MSSV không hợp lệ.',
                'auth/too-many-requests': 'Tài khoản tạm bị giới hạn do đăng nhập sai nhiều lần.',
                'auth/user-disabled': 'Tài khoản đã bị vô hiệu hóa.'
            };
            showToast(messages[error.code] || error.message || 'Đăng nhập thất bại.', 'error');
            return false;
        } finally {
            isAuthenticating.value = false;
        }
    };

    const logout = async () => {
        await signOut(auth);
        clearLegacyAuthAndSensitiveCache();
        loginForm.value.password = '';
        showToast('Đã đăng xuất khỏi hệ thống.');
    };

    const changePassword = async ({ currentPassword, newPassword, confirmPassword }) => {
        const current = String(currentPassword || '');
        const password = String(newPassword || '');
        if (!current) return showToast('Vui lòng nhập mật khẩu hiện tại.', 'error');
        if (password.length < 6) return showToast('Mật khẩu mới phải có ít nhất 6 ký tự.', 'error');
        if (password !== String(confirmPassword || '')) return showToast('Hai lần nhập mật khẩu không khớp.', 'error');
        if (password === current) return showToast('Mật khẩu mới phải khác mật khẩu hiện tại.', 'error');
        const user = auth.currentUser;
        if (!user?.email) return showToast('Không tìm thấy phiên đăng nhập hợp lệ.', 'error');
        isChangingPassword.value = true;
        try {
            const credential = EmailAuthProvider.credential(user.email, current);
            await reauthenticateWithCredential(user, credential);
            await updatePassword(user, password);
            await signOut(auth);
            loginForm.value.password = '';
            showToast('Đổi mật khẩu thành công. Vui lòng đăng nhập lại bằng mật khẩu mới.');
            return true;
        } catch (error) {
            const messages = {
                'auth/invalid-credential': 'Mật khẩu hiện tại không đúng.',
                'auth/wrong-password': 'Mật khẩu hiện tại không đúng.',
                'auth/weak-password': 'Mật khẩu mới phải có ít nhất 6 ký tự.',
                'auth/too-many-requests': 'Thao tác tạm bị giới hạn. Vui lòng thử lại sau.'
            };
            showToast(messages[error.code] || error.message || 'Không thể đổi mật khẩu.', 'error');
            return false;
        } finally {
            isChangingPassword.value = false;
        }
    };

    return {
        isLoggedIn,
        isAuthReady,
        isAuthenticating,
        loginForm,
        currentUserRole,
        authenticatedRole,
        loggedInMemberId,
        firebaseUid,
        isChangingPassword,
        handleLogin,
        changePassword,
        logout
    };
}
