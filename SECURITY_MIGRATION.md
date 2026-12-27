# Triển khai Firebase Spark cho phạm vi mục 1-6

Phiên bản này không deploy Cloud Functions cho xác thực, thành viên, quota, đăng ký và điểm danh ca trực. Các thao tác đó dùng Firebase Auth, Firestore transaction và Security Rules. Tab Xin nghỉ phép nộp và duyệt đơn qua Firestore. Màn hình Hoạt động dùng Firestore để đăng ký, hủy, điểm danh và xin nghỉ nhiều ca.

Không deploy Rules mới trước khi provision tài khoản và bootstrap Superadmin. Rules yêu cầu hồ sơ `members/{uid}` và `access_roles/{uid}` tồn tại.

## 1. Chuẩn bị

1. Trong Firebase Console, bật Authentication > Sign-in method > Email/Password.
2. Cài Firebase CLI và đăng nhập:

```powershell
npx.cmd --yes firebase-tools@15.38.1 login
npx.cmd --yes firebase-tools@15.38.1 use sctdt-a6bf9
```

3. Dùng Application Default Credentials hoặc service-account JSON được bảo vệ bên ngoài repository để chạy script quản trị.
4. Không commit `users.json`, reset link, service-account JSON hoặc file `.env`.

## 2. Provision tài khoản

Không cần nhập tay toàn bộ thành viên. Có thể xuất file mẫu từ collection `members` hiện tại:

```powershell
npm.cmd --prefix functions run export-users-template -- C:\secure\d-team\users.json
```

Script tạo thêm `C:\secure\d-team\users.review.json`. Chỉ sửa các hồ sơ được liệt kê trong báo cáo này, sau đó kiểm tra lại `users.json`.

Hoặc sao chép `functions/scripts/users.example.json` ra ngoài repository. Mỗi bản ghi phải có:

- `memberId`, `displayName`;
- `department`, `departmentId`;
- `memberType`: `official` hoặc `collaborator`;
- `role`: `member` hoặc `admin`;
- `status`: `active`, `inactive` hoặc `graduated`.

```powershell
npm.cmd --prefix functions run provision-users -- C:\secure\users.json
```

Script kiểm tra toàn bộ danh sách trước khi ghi, tạo/cập nhật Firebase Auth user, `members/{uid}`, `access_roles/{uid}` và sinh password-reset link. Gửi từng link qua kênh riêng tư.

## 3. Bootstrap Superadmin

Lấy UID từ Firebase Console hoặc kết quả provision:

```powershell
npm.cmd --prefix functions run bootstrap -- FIREBASE_UID MSSV
```

Nên có hai Superadmin. Trên Spark, tạo/xóa tài khoản, đổi role và reset mật khẩu người khác được thực hiện bằng Firebase Console hoặc script quản trị, không thực hiện từ trình duyệt.

## 4. Kiểm tra local

```powershell
npm.cmd test
npm.cmd --prefix functions test
npm.cmd run test:rules
npm.cmd run build
```

Kiểm tra tối thiểu:

- sửa token/localStorage không nâng được quyền;
- Admin sửa profile nhưng không sửa role;
- Member không đăng ký/điểm danh thay người khác;
- transaction đăng ký cập nhật registration, shift instance và day counter đồng thời;
- không vượt quota official/collaborator;
- hủy ca hoàn đúng counter;
- check-in dùng server timestamp, đúng cửa sổ và không trùng.

## 5. App Check

1. Tạo reCAPTCHA Enterprise score-based key cho domain GitHub Pages.
2. Đăng ký Web App trong Firebase Console > App Check.
3. Tạo GitHub Actions secret `FIREBASE_APP_CHECK_SITE_KEY`.
4. Deploy frontend và theo dõi App Check metrics.
5. Chỉ bật enforcement cho Firestore sau khi request hợp lệ ổn định.

## 6. Thứ tự deploy

1. Commit vào nhánh riêng và chạy toàn bộ test.
2. Provision user và bootstrap Superadmin.
3. Merge/push `main` để GitHub Actions deploy frontend.
4. Kiểm tra trang đăng nhập đã tải bản mới.
5. Deploy Rules ngay sau đó:

```powershell
npx.cmd --yes firebase-tools@15.38.1 deploy --only firestore:rules --project sctdt-a6bf9
```

6. Đăng xuất/đăng nhập lại, kiểm tra bằng một Member và một Admin test.
7. Theo dõi lỗi permission, counter và audit log trước khi mở cho toàn bộ người dùng.

## 7. Dữ liệu cũ

- Rules vẫn cho người dùng đọc registration/check-in cũ theo `memberId`.
- Ghi mới dùng `ownerUid`, ID deterministic theo UID và snapshot member/quota/schedule.
- Không xóa `admin_accounts` trước khi mọi tài khoản cần dùng đã đăng nhập thành công bằng Firebase Auth.
- Export backup Firestore trước khi xóa dữ liệu cũ.

## 8. Giới hạn Spark

- Phát hành Firestore Rules trước giao diện. Đơn nghỉ hoạt động nhiều ca lưu tối đa 20 đăng ký, được kiểm tra theo nhóm 5 ca rồi kiểm tra lại khi nộp và khi duyệt.
- Không quản trị Firebase Auth user từ web.
- Không có backend bí mật để phát hành/xác minh QR động.
- Mật khẩu khởi tạo theo công thức vẫn là rủi ro được chấp nhận tạm thời theo quyết định triển khai hiện tại.
