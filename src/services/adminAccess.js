const SPARK_ADMIN_MESSAGE = 'Gói Spark không cho phép quản trị Firebase Auth từ trình duyệt. Hãy dùng Firebase Console hoặc script quản trị.';

export async function setUserRole() {
    throw new Error(SPARK_ADMIN_MESSAGE);
}

export async function resetUserPassword() {
    throw new Error(SPARK_ADMIN_MESSAGE);
}
