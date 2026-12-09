import { doc, getDocFromServer } from 'firebase/firestore';
import { APP_ROLES } from '../domain/accessControl.js';

export async function loadActiveSessionProfile(db, uid) {
    let snapshot;
    let accessSnapshot;
    try {
        [snapshot, accessSnapshot] = await Promise.all([
            getDocFromServer(doc(db, 'members', uid)),
            getDocFromServer(doc(db, 'access_roles', uid))
        ]);
    } catch (error) {
        if (error.code === 'permission-denied') {
            throw new Error('Tài khoản đã tạm ngưng hoặc không có quyền truy cập.');
        }
        throw new Error('Không thể xác minh trạng thái tài khoản. Vui lòng thử lại.');
    }

    if (!snapshot.exists() || !accessSnapshot.exists()) {
        throw new Error('Tài khoản Firebase chưa được liên kết với hồ sơ thành viên.');
    }
    const profile = snapshot.data();
    const access = accessSnapshot.data();
    if (profile.status !== 'active' || access.status !== 'active') {
        throw new Error('Tài khoản hiện không ở trạng thái hoạt động.');
    }
    if (!APP_ROLES.includes(access.role)) throw new Error('Vai trò tài khoản không hợp lệ.');
    return { ...profile, role: access.role };
}
