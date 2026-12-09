import { ref } from 'vue';
import { doc, onSnapshot } from 'firebase/firestore';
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
import { loadActiveSessionProfile } from '../services/sessionProfile.js';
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
let stopAccessListener;

function applyRole(role) {
    authenticatedRole.value = role;
    currentUserRole.value = role === 'superadmin' ? 'admin' : role;
}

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
        stopAccessListener?.();
        stopAccessListener = undefined;
        isLoggedIn.value = false;
        applyRole('member');
        loggedInMemberId.value = '';
        firebaseUid.value = '';
        return;
    }

    const token = await user.getIdTokenResult(forceRefresh);
    const profile = await loadActiveSessionProfile(db, user.uid);
    const memberId = String(profile.id || profile.memberId || token.claims.memberId || '').trim().toUpperCase();
    if (!memberId) throw new Error('Tài khoản Firebase chưa được liên kết với hồ sơ thành viên.');
    if (auth.currentUser !== user) throw new Error('Phiên đăng nhập đã thay đổi. Vui lòng đăng nhập lại.');

    firebaseUid.value = user.uid;
    loggedInMemberId.value = memberId;
    applyRole(profile.role);
    isLoggedIn.value = true;

    const endSession = async () => {
        if (auth.currentUser !== user) return;
        await resolveSession(null);
        await signOut(auth).catch(() => {});
        useToast().showToast('Phiên đăng nhập đã kết thúc vì quyền truy cập đã thay đổi.', 'error');
    };
    stopAccessListener?.();
    stopAccessListener = onSnapshot(doc(db, 'access_roles', user.uid), { includeMetadataChanges: true }, (snapshot) => {
        if (auth.currentUser !== user || snapshot.metadata.fromCache || snapshot.metadata.hasPendingWrites) return;
        const access = snapshot.data();
        if (access?.status !== 'active') {
            void endSession();
            return;
        }
        applyRole(normalizeAppRole(access.role));
    }, () => void endSession());
}

let authObserverStarted = false;

export function useAuth() {
    const { showToast } = useToast();

    if (!authObserverStarted) {
        authObserverStarted = true;
        clearLegacyAuthAndSensitiveCache();
        onAuthStateChanged(auth, async (user) => {
            if (user && isAuthenticating.value) return;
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
        let signedInUser;
        try {
            const email = memberIdToAuthEmail(memberId);
            const credential = await signInWithEmailAndPassword(auth, email, password);
            signedInUser = credential.user;
            await resolveSession(signedInUser, true);
            showToast('Đăng nhập thành công.');
            return true;
        } catch (error) {
            if (signedInUser && auth.currentUser === signedInUser) {
                await signOut(auth).catch(() => {});
                await resolveSession(null);
            }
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
