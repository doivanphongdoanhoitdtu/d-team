import { ref, computed } from 'vue';
import * as XLSX from 'xlsx';
import { useToast } from './useToast.js';
import {
    deleteActivityRegistrationSecurely,
    recordActivityCheckInSecurely,
    registerActivityShiftSecurely,
    submitActivityLeaveSecurely
} from '../services/secureOperations.js';
import { useHaptics } from './useHaptics.js';
import { useNotifications } from './useNotifications.js';
import { exportExcelFile } from '../utils/fileExport.js';
import { makeParticipationKey, sanitizeExcelRows } from '../utils/excelSafety.js';
import { buildMemberSnapshot } from '../domain/memberSchema.js';

// Local cache initialization for instant offline / reload UX
let initActivities = [];
let initCheckIns = [];
let initRegistrations = [];
try {
    const a = localStorage.getItem('local_activities');
    if (a) initActivities = JSON.parse(a);
    const c = localStorage.getItem('local_activity_checkins');
    if (c) initCheckIns = JSON.parse(c);
    const r = localStorage.getItem('local_activity_registrations');
    if (r) initRegistrations = JSON.parse(r);
} catch (e) {}

const activities = ref(initActivities);
const activityCheckIns = ref(initCheckIns);
const semesters = ref([]);
const activityRegistrations = ref(initRegistrations);

export function useActivities(membersRef, loggedInMemberIdRef, currentUserRoleRef) {
    const { showToast } = useToast();
    const { notificationSuccess, impactMedium } = useHaptics();
    const { scheduleActivityReminder } = useNotifications();

    const toPlainObject = (obj) => JSON.parse(JSON.stringify(obj));

    const formatDate = (dateStr) => {
        if (!dateStr) return '';
        const parts = dateStr.split('-');
        if (parts.length < 3) return dateStr;
        return `${parts[2]}/${parts[1]}/${parts[0]}`;
    };

    const persistLocal = () => {
        try {
            localStorage.setItem('local_activities', JSON.stringify(activities.value));
            localStorage.setItem('local_activity_checkins', JSON.stringify(activityCheckIns.value));
            localStorage.setItem('local_activity_registrations', JSON.stringify(activityRegistrations.value));
        } catch (e) {}
    };

    const syncSemestersToCloud = async () => {
        if (window.FirebaseSDK && window.firebaseDb) {
            try {
                const { doc, setDoc } = window.FirebaseSDK;
                const docRef = doc(window.firebaseDb, 'app_config', 'semesters');
                await setDoc(docRef, { list: semesters.value });
            } catch (err) {
                console.warn('Không thể đồng bộ Học kỳ lên Cloud:', err);
            }
        }
    };

    const addSemester = async (semName) => {
        if (!semName || !semName.trim()) return showToast('Vui lòng nhập tên học kỳ!', 'error');
        const name = semName.trim();
        if (semesters.value.includes(name)) return showToast('Học kỳ này đã tồn tại!', 'warning');
        semesters.value.push(name);
        await syncSemestersToCloud();
        showToast(`Đã thêm học kỳ "${name}" lên Cloud thành công! 🎉`);
    };

    const deleteSemester = async (semName) => {
        if (!semName) return;
        semesters.value = semesters.value.filter(s => s !== semName);
        await syncSemestersToCloud();
        showToast(`Đã xóa học kỳ "${semName}" trên Cloud thành công!`);
    };

    const syncActivityToCloud = async (actObj) => {
        if (window.FirebaseSDK && window.firebaseDb) {
            try {
                const { doc, setDoc } = window.FirebaseSDK;
                const docRef = doc(window.firebaseDb, 'activities', actObj.id);
                await setDoc(docRef, toPlainObject(actObj));
            } catch (err) {
                console.warn('Không thể đồng bộ Hoạt động lên Cloud:', err);
            }
        }
    };

    const syncCheckInToCloud = async (chkObj) => {
        if (window.FirebaseSDK && window.firebaseDb) {
            try {
                const { doc, setDoc } = window.FirebaseSDK;
                const docRef = doc(window.firebaseDb, 'activity_checkins', chkObj.id);
                await setDoc(docRef, toPlainObject(chkObj));
            } catch (err) {
                console.warn('Không thể đồng bộ Điểm danh lên Cloud:', err);
            }
        }
    };

    const syncActivityRegToCloud = async (regObj) => {
        if (window.FirebaseSDK && window.firebaseDb) {
            try {
                const { doc, setDoc } = window.FirebaseSDK;
                const docRef = doc(window.firebaseDb, 'activity_registrations', regObj.id);
                await setDoc(docRef, toPlainObject(regObj));
            } catch (err) {
                console.warn('Không thể đồng bộ Đăng ký hoạt động lên Cloud:', err);
            }
        }
    };

    const deleteActivityFromCloud = async (actId) => {
        if (window.FirebaseSDK && window.firebaseDb) {
            try {
                const { doc, deleteDoc } = window.FirebaseSDK;
                await deleteDoc(doc(window.firebaseDb, 'activities', actId));
                // Dọn dẹp sạch các đăng ký ca và điểm danh liên quan trên Cloud
                const chksToDelete = activityCheckIns.value.filter(c => c.activityId === actId);
                for (const c of chksToDelete) {
                    try { await deleteDoc(doc(window.firebaseDb, 'activity_checkins', c.id)); } catch (e) {}
                }
                const regsToDelete = activityRegistrations.value.filter(r => r.activityId === actId);
                for (const r of regsToDelete) {
                    try { await deleteDoc(doc(window.firebaseDb, 'activity_registrations', r.id)); } catch (e) {}
                }
            } catch (err) {
                console.warn('Không thể xóa hoạt động trên Cloud:', err);
            }
        }
    };

    const addDaysToStr = (dateStr, numDays) => {
        if (!dateStr) return '';
        const parts = dateStr.split('-');
        if (parts.length < 3) return dateStr;
        const d = new Date(Number(parts[0]), Number(parts[1]) - 1, Number(parts[2]));
        d.setDate(d.getDate() + numDays);
        const yyyy = d.getFullYear();
        const mm = String(d.getMonth() + 1).padStart(2, '0');
        const dd = String(d.getDate()).padStart(2, '0');
        return `${yyyy}-${mm}-${dd}`;
    };

    const getTodayStr = () => {
        const d = new Date();
        const yyyy = d.getFullYear();
        const mm = String(d.getMonth() + 1).padStart(2, '0');
        const dd = String(d.getDate()).padStart(2, '0');
        return `${yyyy}-${mm}-${dd}`;
    };

    const getNextCodeId = () => {
        if (!activities.value.length) return 1;
        const maxCode = activities.value.reduce((max, a) => {
            const c = Number(a.codeId || a.code || 0);
            return c > max ? c : max;
        }, 0);
        return maxCode + 1;
    };

    const computeActivityDerivedFields = (act) => {
        if (!act) return {};
        const codeId = act.codeId || act.code || 1;
        const startDate = act.date || act.startDate || getTodayStr();
        const endDate = act.endDate || startDate || getTodayStr();
        const deadlineDate = act.deadlineDate || addDaysToStr(endDate, 3);
        const location = act.location || 'Trường ĐH';

        const contentVN = `Tham gia ${act.name} tại ${location}, ngày ${formatDate(endDate)}`;
        const contentEN = `Participating in ${act.name} at ${location}, on ${formatDate(endDate)}`;

        const submitDate = act.submitDate || '';
        const todayStr = getTodayStr();

        let progressStatus = 'Chưa gửi';
        let conclusionStatus = 'Chưa gửi';

        if (submitDate) {
            progressStatus = 'Đã xử lý';
            if (submitDate < deadlineDate) {
                conclusionStatus = 'Gửi sớm hạn';
            } else if (submitDate === deadlineDate) {
                conclusionStatus = 'Gửi đúng hạn';
            } else {
                conclusionStatus = 'Gửi trễ hạn';
            }
        } else {
            if (todayStr > deadlineDate) {
                progressStatus = 'Đã quá hạn';
            } else {
                progressStatus = 'Chưa gửi';
            }
            conclusionStatus = 'Chưa có';
        }

        const cleanEndDateStr = endDate.replace(/-/g, '');
        const excelFileName = `${codeId}-${cleanEndDateStr} DSSV ${act.name}.xlsx`;

        return {
            codeId,
            startDate,
            endDate,
            deadlineDate,
            location,
            contentVN,
            contentEN,
            submitDate,
            progressStatus,
            conclusionStatus,
            excelFileName
        };
    };

    const toggleTrainingPointsSubmitted = async (actId) => {
        const act = activities.value.find(a => a.id === actId);
        if (!act) return;
        act.submittedTrainingPoints = !act.submittedTrainingPoints;
        if (act.submittedTrainingPoints && !act.submitDate) {
            act.submitDate = getTodayStr();
        }
        persistLocal();
        await syncActivityToCloud(act);
        showToast(act.submittedTrainingPoints
            ? `Đã đánh dấu HOÀN THÀNH gửi điểm rèn luyện cho "${act.name}"! 🟢`
            : `Đã bỏ đánh dấu gửi điểm rèn luyện cho "${act.name}". ⚪`
        );
    };

    const updateActivitySubmitDate = async (actId, newSubmitDate) => {
        const act = activities.value.find(a => a.id === actId);
        if (!act) return;
        act.submitDate = newSubmitDate || '';
        if (newSubmitDate) act.submittedTrainingPoints = true;
        persistLocal();
        await syncActivityToCloud(act);
        showToast(`Đã cập nhật ngày gửi hồ sơ cho "${act.name}"! 📅`);
    };

    const createActivity = async (formData) => {
        if (!formData.name || !formData.name.trim()) {
            return showToast('Vui lòng nhập tên hoạt động!', 'error');
        }
        const endDate = formData.endDate || formData.date;
        if (!endDate) {
            return showToast('Vui lòng chọn thời gian kết thúc hoạt động!', 'error');
        }
        if (!formData.semester || !formData.semester.trim()) {
            return showToast('Vui lòng nhập/chọn học kỳ diễn ra!', 'error');
        }

        const startDate = formData.date || endDate;
        const codeId = getNextCodeId();
        const deadlineDate = addDaysToStr(endDate, 3);
        const location = formData.location ? formData.location.trim() : 'Trường ĐH';
        const submitDate = formData.submitDate ? formData.submitDate.trim() : '';

        const newAct = {
            id: 'act_' + Date.now(),
            codeId: codeId,
            code: codeId,
            name: formData.name.trim(),
            date: startDate,
            endDate: endDate,
            deadlineDate: deadlineDate,
            submitDate: submitDate,
            semester: formData.semester.trim(),
            location: location,
            description: formData.description ? formData.description.trim() : '',
            submittedTrainingPoints: Boolean(formData.submittedTrainingPoints) || Boolean(submitDate),
            createdAt: new Date().toISOString()
        };

        activities.value.unshift(newAct);
        persistLocal();
        await syncActivityToCloud(newAct);

        showToast(`Tạo thành công hoạt động Mã #${newAct.codeId} "${newAct.name}"! 🎉`);
        return true;
    };

    const formatCheckInTime = (dateObj) => {
        if (!dateObj) return '—';
        const d = new Date(dateObj);
        if (isNaN(d.getTime())) return String(dateObj);
        const hours = String(d.getHours()).padStart(2, '0');
        const mins = String(d.getMinutes()).padStart(2, '0');
        const day = String(d.getDate()).padStart(2, '0');
        const month = String(d.getMonth() + 1).padStart(2, '0');
        const year = d.getFullYear();
        return `${hours}h${mins}, ${day}/${month}/${year}`;
    };

    const getResolvedMembersList = (membersList) => {
        if (Array.isArray(membersList)) return membersList;
        if (membersList && Array.isArray(membersList.value)) return membersList.value;
        if (typeof membersList === 'function') {
            const res = membersList();
            if (Array.isArray(res)) return res;
        }
        if (membersRef && Array.isArray(membersRef.value)) return membersRef.value;
        return [];
    };

    const exportActivityExcel = async (act, stats, membersList = []) => {
        const sheetXLSX = XLSX || (typeof window !== 'undefined' ? window.XLSX : null);
        if (!sheetXLSX) {
            return showToast('Thư viện XLSX chưa sẵn sàng!', 'error');
        }
        if (!act) return;

        const members = getResolvedMembersList(membersList);
        const derived = computeActivityDerivedFields(act);
        const fileName = `${derived.codeId}-${(derived.endDate || '').replace(/-/g, '')} DS DIEM DANH ${act.name}.xlsx`;

        const checkIns = activityCheckIns.value.filter(c => c.activityId === act.id);
        const actRegs = activityRegistrations.value.filter(r => r.activityId === act.id);

        if (checkIns.length === 0 && actRegs.length === 0) {
            return showToast('Không có dữ liệu phù hợp để xuất Excel!', 'warning');
        }

        const claimedCheckIns = new Set();
        const detailRows = [[
            'STT', 'MSSV', 'Họ và Tên', 'Loại thành viên', 'Ban Hoạt Động',
            'Ngày', 'Ca', 'Trạng thái đăng ký', 'Trạng thái điểm danh',
            'Thời gian điểm danh', 'Phương thức', 'Người xác nhận', 'Ghi chú'
        ]];
        const pendingRows = [[
            'STT', 'MSSV', 'Họ và Tên', 'Loại thành viên', 'Ban Hoạt Động',
            'Ngày', 'Ca', 'Ghi chú'
        ]];

        const normalizedId = value => String(value || '').trim().toUpperCase();
        const getMember = memberId => members.find(m => normalizedId(m.id || m.mssv) === normalizedId(memberId));
        const getCheckInKey = checkIn => makeParticipationKey({
            activityId: checkIn.activityId,
            memberId: checkIn.memberId,
            date: checkIn.shiftDate || checkIn.date,
            shiftType: checkIn.shiftType
        });
        const getRegistrationKey = registration => makeParticipationKey({
            activityId: registration.activityId,
            memberId: registration.memberId,
            date: registration.date,
            shiftType: registration.shiftType
        });
        const findCheckInForRegistration = registration => {
            const exactKey = getRegistrationKey(registration);
            let index = checkIns.findIndex((checkIn, checkInIndex) =>
                !claimedCheckIns.has(checkInIndex) && getCheckInKey(checkIn) === exactKey
            );
            if (index >= 0) return index;

            // Legacy records did not store date/shift. Claim one once, never for every
            // registration of the same member.
            index = checkIns.findIndex((checkIn, checkInIndex) =>
                !claimedCheckIns.has(checkInIndex) &&
                normalizedId(checkIn.memberId) === normalizedId(registration.memberId) &&
                !checkIn.shiftDate && !checkIn.date && !checkIn.shiftType
            );
            return index;
        };
        const statusLabel = checkIn => {
            if (!checkIn) return 'Chưa điểm danh';
            if (checkIn.status === 'leave') return 'Vắng có lý do';
            if (checkIn.status === 'late') return 'Đi trễ';
            return checkIn.adminCheckedIn ? 'Có mặt (Admin xác nhận)' : 'Có mặt';
        };
        const appendDetailRow = (registration, checkIn) => {
            const memberId = normalizedId(registration?.memberId || checkIn?.memberId);
            const member = getMember(memberId);
            const snapshot = registration?.memberSnapshot || checkIn?.memberSnapshot;
            const timestamp = checkIn?.formattedTime || (checkIn?.timestamp ? formatCheckInTime(checkIn.timestamp) : '—');
            detailRows.push([
                detailRows.length,
                memberId,
                snapshot?.displayName || registration?.memberName || checkIn?.memberName || member?.name || memberId,
                snapshot?.memberType || member?.memberType || member?.type || '—',
                snapshot?.departmentName || member?.department || '—',
                formatDate(registration?.date || checkIn?.shiftDate || checkIn?.date || act.date),
                registration?.shiftType || checkIn?.shiftType || '—',
                registration ? (registration.status || 'Đã đăng ký') : 'Không có đăng ký',
                statusLabel(checkIn),
                timestamp,
                checkIn ? (checkIn.adminCheckedIn ? 'admin_manual' : 'dynamic_qr') : '—',
                checkIn?.confirmedBy || checkIn?.checkedBy || (checkIn?.adminCheckedIn ? 'Quản trị viên' : '—'),
                checkIn?.leaveReason || registration?.notes || '—'
            ]);
        };

        actRegs.forEach(registration => {
            const checkInIndex = findCheckInForRegistration(registration);
            const checkIn = checkInIndex >= 0 ? checkIns[checkInIndex] : null;
            if (checkInIndex >= 0) claimedCheckIns.add(checkInIndex);
            appendDetailRow(registration, checkIn);

            if (!checkIn) {
                const memberId = normalizedId(registration.memberId);
                const member = getMember(memberId);
                const snapshot = registration.memberSnapshot;
                pendingRows.push([
                    pendingRows.length,
                    memberId,
                    snapshot?.displayName || registration.memberName || member?.name || memberId,
                    snapshot?.memberType || member?.memberType || member?.type || '—',
                    snapshot?.departmentName || member?.department || '—',
                    formatDate(registration.date || act.date),
                    registration.shiftType || '—',
                    registration.notes || '—'
                ]);
            }
        });

        checkIns.forEach((checkIn, index) => {
            if (!claimedCheckIns.has(index)) appendDetailRow(null, checkIn);
        });

        const presentCount = checkIns.filter(item => item.status === 'present' || !item.status).length;
        const lateCount = checkIns.filter(item => item.status === 'late').length;
        const leaveCount = checkIns.filter(item => item.status === 'leave').length;
        const summaryRows = [
            ['BÁO CÁO ĐIỂM DANH HOẠT ĐỘNG'],
            ['Hoạt động', act.name || derived.contentVN],
            ['Từ ngày', formatDate(derived.startDate || act.date)],
            ['Đến ngày', formatDate(derived.endDate || act.endDate || act.date)],
            ['Tổng đăng ký', actRegs.length],
            ['Có mặt', presentCount],
            ['Đi trễ', lateCount],
            ['Có phép', leaveCount],
            ['Chưa điểm danh', pendingRows.length - 1]
        ];

        const summarySheet = sheetXLSX.utils.aoa_to_sheet(sanitizeExcelRows(summaryRows));
        const detailSheet = sheetXLSX.utils.aoa_to_sheet(sanitizeExcelRows(detailRows));
        const pendingSheet = sheetXLSX.utils.aoa_to_sheet(sanitizeExcelRows(pendingRows));
        detailSheet['!cols'] = [
            { wch: 6 }, { wch: 14 }, { wch: 25 }, { wch: 18 }, { wch: 20 },
            { wch: 15 }, { wch: 15 }, { wch: 20 }, { wch: 24 },
            { wch: 22 }, { wch: 16 }, { wch: 20 }, { wch: 30 }
        ];
        pendingSheet['!cols'] = [
            { wch: 6 }, { wch: 14 }, { wch: 25 }, { wch: 18 },
            { wch: 20 }, { wch: 15 }, { wch: 15 }, { wch: 30 }
        ];

        const wb = sheetXLSX.utils.book_new();
        sheetXLSX.utils.book_append_sheet(wb, summarySheet, 'TongQuan');
        sheetXLSX.utils.book_append_sheet(wb, detailSheet, 'DiemDanh');
        sheetXLSX.utils.book_append_sheet(wb, pendingSheet, 'ChuaDiemDanh');
        await exportExcelFile(wb, fileName, showToast);
    };

    const formatDayMonth = (dateStr) => {
        if (!dateStr) return '';
        const parts = dateStr.split('-');
        if (parts.length < 3) return dateStr;
        return `${parseInt(parts[2], 10)}/${parseInt(parts[1], 10)}`;
    };

    const getDateRangeArray = (startStr, endStr) => {
        if (!startStr) return [];
        const end = endStr || startStr;
        const p1 = startStr.split('-').map(Number);
        const p2 = end.split('-').map(Number);
        if (p1.length < 3 || p2.length < 3) return [startStr];
        const result = [];
        let curr = new Date(p1[0], p1[1] - 1, p1[2]);
        const last = new Date(p2[0], p2[1] - 1, p2[2]);
        while (curr <= last) {
            const yyyy = curr.getFullYear();
            const mm = String(curr.getMonth() + 1).padStart(2, '0');
            const dd = String(curr.getDate()).padStart(2, '0');
            result.push(`${yyyy}-${mm}-${dd}`);
            curr.setDate(curr.getDate() + 1);
        }
        return result;
    };

    const exportActivityRegistrationMatrixExcel = async (act, membersList = []) => {
        const sheetXLSX = XLSX || (typeof window !== 'undefined' ? window.XLSX : null);
        if (!sheetXLSX) {
            return showToast('Thư viện XLSX chưa sẵn sàng!', 'error');
        }

        const members = getResolvedMembersList(membersList);
        const derived = computeActivityDerivedFields(act);
        const cleanEndDateStr = (derived.endDate || '').replace(/-/g, '');
        const fileName = `${derived.codeId}-${cleanEndDateStr} DS DANG KY ${act.name}.xlsx`;

        // 1. Gather all activity registrations for this activity
        const actRegs = activityRegistrations.value.filter(r => r.activityId === act.id);

        if (actRegs.length === 0) {
            return showToast('Không có dữ liệu đăng ký hoạt động để xuất Excel!', 'warning');
        }

        // 2. Discover dates
        const dateSet = new Set(getDateRangeArray(derived.startDate, derived.endDate));
        actRegs.forEach(r => {
            if (r.date) dateSet.add(r.date);
        });
        const dateList = Array.from(dateSet).sort();

        if (dateList.length === 0) {
            return showToast('Hoạt động này chưa có ngày diễn ra để xuất danh sách!', 'warning');
        }

        // 3. Dynamic Shift Types
        const configuredActivityShifts = Array.isArray(act.activityShifts)
            ? act.activityShifts
            : (Array.isArray(act.shiftTypes) ? act.shiftTypes : []);
        const dynamicTypesSet = new Set(configuredActivityShifts.map(shift =>
            typeof shift === 'string' ? shift : (shift.name || shift.id)
        ).filter(Boolean));
        actRegs.forEach(r => {
            if (r.shiftType) dynamicTypesSet.add(r.shiftType);
        });
        if (dynamicTypesSet.size === 0) dynamicTypesSet.add('Không xác định');
        const shiftTypes = Array.from(dynamicTypesSet);

        // 4. Build Matrix Rows Data
        const rowsData = [];

        // Row 1: Headers (Col A: BUỔI, Col B: STT, Date Headers merged across Col C&D, E&F...)
        const row1 = ["BUỔI", "STT"];
        dateList.forEach(d => {
            row1.push(formatDayMonth(d), "");
        });
        rowsData.push(row1);

        // Row 2: Sub-headers ("MSSV", "HỌ VÀ TÊN" under each date)
        const row2 = ["", ""];
        dateList.forEach(() => {
            row2.push("MSSV", "HỌ VÀ TÊN");
        });
        rowsData.push(row2);

        // Group registrations by shiftType and date
        const shiftDateMap = {};
        shiftTypes.forEach(st => {
            shiftDateMap[st] = {};
            dateList.forEach(d => {
                shiftDateMap[st][d] = [];
            });
        });

        actRegs.forEach(r => {
            const st = r.shiftType || shiftTypes[0];
            const d = r.date;
            if (shiftDateMap[st] && shiftDateMap[st][d]) {
                const mObj = members.find(m => String(m.id).toUpperCase() === String(r.memberId).toUpperCase());
                const name = r.memberSnapshot?.displayName || r.memberName || mObj?.name || r.memberId;
                shiftDateMap[st][d].push({
                    mssv: String(r.memberId).trim().toUpperCase(),
                    name: name
                });
            }
        });

        const merges = [];

        // Date Header Merges (Row 1: C1:D1, E1:F1...)
        for (let i = 0; i < dateList.length; i++) {
            const colStart = 2 + i * 2;
            merges.push({
                s: { r: 0, c: colStart },
                e: { r: 0, c: colStart + 1 }
            });
        }

        // Generate Section Rows per Shift (Ca 1, Ca 2, Ca 3, Ca 4) dynamically adapted to actual participants
        shiftTypes.forEach(st => {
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

        // Set column widths matching Hỗ trợ nhập học.xlsx template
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
        sheetXLSX.utils.book_append_sheet(wb, ws, "DS Đăng Ký Ca");
        await exportExcelFile(wb, fileName, showToast);
    };

    const adminActivitySummaryStats = computed(() => {
        const todayStr = getTodayStr();
        let totalExecuted = activities.value.length;
        let submittedOnTimeCount = 0;
        let overdueCount = 0;

        activities.value.forEach(act => {
            const derived = computeActivityDerivedFields(act);
            if (act.submittedTrainingPoints || (derived.submitDate && derived.submitDate <= derived.deadlineDate)) {
                submittedOnTimeCount++;
            } else if ((derived.submitDate && derived.submitDate > derived.deadlineDate) || (!derived.submitDate && todayStr > derived.deadlineDate)) {
                overdueCount++;
            }
        });

        return {
            totalExecuted,
            submittedOnTimeCount,
            overdueCount
        };
    });

    const deleteActivity = async (actId) => {
        const act = activities.value.find(a => a.id === actId);
        const actName = act ? act.name : actId;

        activities.value = activities.value.filter(a => a.id !== actId);
        activityCheckIns.value = activityCheckIns.value.filter(c => c.activityId !== actId);
        activityRegistrations.value = activityRegistrations.value.filter(r => r.activityId !== actId);

        persistLocal();
        await deleteActivityFromCloud(actId);

        showToast(`Đã xóa hoạt động "${actName}"!`);
    };

    const registerActivityShift = async ({ activityId, date, shiftType, notes }) => {
        const memberId = loggedInMemberIdRef ? loggedInMemberIdRef.value : '';
        if (!memberId) return showToast('Bạn chưa đăng nhập MSSV!', 'error');

        const memberObj = membersRef?.value?.find(m => m.id === memberId);
        const memberName = memberObj ? memberObj.name : memberId;

        const existing = activityRegistrations.value.find(
            r => r.activityId === activityId && r.memberId.toLowerCase() === memberId.toLowerCase() && r.date === date && r.shiftType === shiftType
        );

        if (existing) {
            return showToast('Bạn đã đăng ký ca này rồi!', 'warning');
        }

        try {
            const result = await registerActivityShiftSecurely({ activityId, date, shiftType, notes });
            activityRegistrations.value.push(result.registration);
            persistLocal();
            showToast(`Đăng ký thành công ca ${shiftType} ngày ${formatDate(date)}! 🎉`);
        } catch (error) {
            showToast(error.message || 'Không thể đăng ký ca hoạt động.', 'error');
        }
    };

    const deleteActivityRegistration = async (regId) => {
        try {
            await deleteActivityRegistrationSecurely(regId);
            activityRegistrations.value = activityRegistrations.value.filter(r => r.id !== regId);
            persistLocal();
            showToast('Đã hủy lịch đăng ký ca hoạt động!');
        } catch (error) {
            showToast(error.message || 'Không thể hủy đăng ký hoạt động.', 'error');
        }
    };

    const getActivityDates = (act) => {
        if (!act) return [];
        const start = act.date || act.startDate || getTodayStr();
        const end = act.endDate || act.date || start;
        return getDateRangeArray(start, end);
    };

    const DEFAULT_GAS_URL = 'https://script.google.com/macros/s/AKfycbymKPkZlGwOwHSW1wiUoyNRKvsNnaevzPXZ-EvXHDa4Nauc5iAjjblCJet7Bg62quLE/exec';

    const uploadProofToGoogleDrive = async (base64Data, fileName, folderDateName, actName) => {
        if (!base64Data) return;
        const gasUrl = localStorage.getItem('google_drive_script_url') || window.__googleDriveScriptUrl || DEFAULT_GAS_URL;
        if (!gasUrl) {
            console.log('Google Drive Apps Script Web App chưa cấu hình (Ảnh đã lưu an toàn trên Firestore Cloud).');
            return;
        }

        try {
            const cleanBase64 = base64Data.replace(/^data:image\/\w+;base64,/, '');
            const payload = {
                base64: cleanBase64,
                fileName: fileName || 'photo.jpg',
                folderName: folderDateName || 'HoatDong',
                folderId: '1zbUHwDzxXVfYK_kTIdQvVZXYJ2sVMBsd',
                mimeType: 'image/jpeg',
                actName: actName || ''
            };

            await fetch(gasUrl, {
                method: 'POST',
                mode: 'no-cors',
                headers: {
                    'Content-Type': 'text/plain;charset=utf-8'
                },
                body: JSON.stringify(payload)
            });
            console.log('⚡ Đã gửi yêu cầu tự động tạo folder & lưu ảnh lên Google Drive!');
        } catch (err) {
            console.warn('Lỗi khi gửi ảnh tới Google Drive Web App:', err);
        }
    };

    // Check-in Activity with strict date permission, proof image, formatted timestamp & Admin check-in on behalf
    const checkInActivityLegacy = async (activityId, targetMemberId = null, proofImage = null, proofFileName = null, proofFolderDate = null, shiftInfo = null) => {
        const memberId = targetMemberId || (loggedInMemberIdRef ? loggedInMemberIdRef.value : '');
        const isAdminOperation = Boolean(targetMemberId) || (currentUserRoleRef && (currentUserRoleRef.value === 'admin' || currentUserRoleRef === 'admin'));

        if (!memberId) {
            return showToast('Chưa chọn thành viên hoặc chưa đăng nhập MSSV!', 'error');
        }

        const act = activities.value.find(a => a.id === activityId);
        if (!act) return showToast('Không tìm thấy hoạt động!', 'error');

        const todayDate = getTodayStr();

        // Tighten check-in rules for regular members: ONLY allowed on dates of activity
        if (!isAdminOperation) {
            const actDates = getActivityDates(act);
            if (!actDates.includes(todayDate)) {
                if (act.date > todayDate) {
                    return showToast(`Chưa đến ngày diễn ra (${formatDate(act.date)}). Không thể điểm danh trước!`, 'warning');
                } else {
                    const existing = activityCheckIns.value.find(
                        c => c.activityId === activityId && c.memberId.toLowerCase() === memberId.toLowerCase()
                    );
                    if (!existing || existing.status !== 'present') {
                        return showToast(`Hoạt động ngày ${formatDate(act.date)} đã quá hạn! Nhờ Quản trị viên điểm danh bù.`, 'error');
                    }
                }
            }
        }

        const memberObj = membersRef?.value?.find(m => m.id === memberId);
        const memberName = memberObj ? memberObj.name : memberId;

        const existing = activityCheckIns.value.find(
            c => c.activityId === activityId && c.memberId.toLowerCase() === memberId.toLowerCase()
        );

        const formattedNow = formatCheckInTime(new Date());
        const shiftDesc = shiftInfo?.shiftType ? ` (${shiftInfo.shiftType}${shiftInfo.date ? ' - ' + formatDate(shiftInfo.date) : ''})` : '';

        if (existing) {
            if (existing.status === 'present' && !isAdminOperation) {
                return showToast('Bạn đã điểm danh hoạt động này rồi!', 'warning');
            }
            existing.status = 'present';
            existing.timestamp = new Date().toISOString();
            existing.formattedTime = formattedNow;
            existing.leaveReason = '';
            if (shiftInfo?.shiftType) existing.shiftType = shiftInfo.shiftType;
            if (shiftInfo?.date) existing.shiftDate = shiftInfo.date;
            if (proofImage) existing.proofImage = proofImage;
            if (proofFileName) existing.proofFileName = proofFileName;
            if (proofFolderDate) existing.proofFolderDate = proofFolderDate;
            if (isAdminOperation) existing.adminCheckedIn = true;
            if (!existing.memberSnapshot) existing.memberSnapshot = buildMemberSnapshot(memberObj || { id: memberId, name: memberName });
            persistLocal();
            await syncCheckInToCloud(existing);
            if (proofImage) {
                uploadProofToGoogleDrive(proofImage, proofFileName, proofFolderDate, act.name);
            }
            return showToast(isAdminOperation 
                ? `Quản trị viên đã điểm danh hộ/bù cho "${memberName}" [${memberId}]${shiftDesc}! 👑`
                : `Đã chuyển trạng thái sang: Điểm Danh thành công cho "${memberName}" lúc ${formattedNow}! ✅`
            );
        }

        const newChk = {
            id: 'chk_' + Date.now(),
            activityId,
            memberId,
            memberName,
            memberSnapshot: buildMemberSnapshot(memberObj || { id: memberId, name: memberName }),
            shiftType: shiftInfo?.shiftType || '',
            shiftDate: shiftInfo?.date || '',
            timestamp: new Date().toISOString(),
            status: 'present',
            leaveReason: '',
            proofImage: proofImage || '',
            proofFileName: proofFileName || '',
            proofFolderDate: proofFolderDate || '',
            adminCheckedIn: isAdminOperation
        };

        activityCheckIns.value.unshift(newChk);
        persistLocal();
        await syncCheckInToCloud(newChk);
        if (proofImage) {
            uploadProofToGoogleDrive(proofImage, proofFileName, proofFolderDate, act.name);
        }

        showToast(isAdminOperation 
            ? `Quản trị viên đã điểm danh hộ/bù thành công cho "${memberName}"${shiftDesc}! 👑`
            : `Điểm danh hoạt động thành công! 🎉 (${memberName})`
        );
    };

    const checkInActivity = async (activityId, targetMemberId = null, proofImage = null, proofFileName = null, proofFolderDate = null, shiftInfo = null) => {
        try {
            const result = await recordActivityCheckInSecurely({
                activityId,
                memberId: targetMemberId || undefined,
                date: shiftInfo?.date || undefined,
                shiftType: shiftInfo?.shiftType || undefined
            });
            const index = activityCheckIns.value.findIndex(item => item.id === result.checkIn.id);
            if (index >= 0) activityCheckIns.value[index] = { ...activityCheckIns.value[index], ...result.checkIn };
            else activityCheckIns.value.unshift(result.checkIn);
            persistLocal();
            if (proofImage) {
                const act = activities.value.find(item => item.id === activityId);
                uploadProofToGoogleDrive(proofImage, proofFileName, proofFolderDate, act?.name || 'Hoạt động');
            }
            showToast(targetMemberId ? 'Đã điểm danh hoạt động cho thành viên.' : 'Điểm danh hoạt động thành công! 🎉');
        } catch (error) {
            showToast(error.message || 'Không thể điểm danh hoạt động.', 'error');
        }
    };

    const requestLeaveActivityLegacy = async (activityId, leaveReason, leaveShifts = []) => {
        const memberId = loggedInMemberIdRef ? loggedInMemberIdRef.value : '';
        if (!memberId) {
            return showToast('Bạn chưa đăng nhập MSSV!', 'error');
        }
        if (!leaveReason || !leaveReason.trim()) {
            return showToast('Vui lòng nhập lý do xin nghỉ!', 'error');
        }

        const memberObj = membersRef?.value?.find(m => m.id === memberId);
        const memberName = memberObj ? memberObj.name : memberId;

        const existing = activityCheckIns.value.find(
            c => c.activityId === activityId && c.memberId.toLowerCase() === memberId.toLowerCase()
        );

        if (existing) {
            existing.status = 'leave';
            existing.leaveReason = leaveReason.trim();
            existing.leaveShifts = leaveShifts;
            existing.timestamp = new Date().toISOString();
            if (!existing.memberSnapshot) existing.memberSnapshot = buildMemberSnapshot(memberObj || { id: memberId, name: memberName });
            persistLocal();
            await syncCheckInToCloud(existing);
            return showToast('Cập nhật đơn xin nghỉ hoạt động thành công! 📝');
        }

        const newChk = {
            id: 'chk_' + Date.now(),
            activityId,
            memberId,
            memberName,
            memberSnapshot: buildMemberSnapshot(memberObj || { id: memberId, name: memberName }),
            timestamp: new Date().toISOString(),
            status: 'leave',
            leaveReason: leaveReason.trim(),
            leaveShifts: leaveShifts
        };

        activityCheckIns.value.unshift(newChk);
        persistLocal();
        await syncCheckInToCloud(newChk);

        showToast('Đã gửi đơn xin nghỉ hoạt động thành công! 📝');
    };

    const requestLeaveActivity = async (activityId, leaveReason, leaveShifts = []) => {
        const registrationIds = (leaveShifts || []).map(item => item.id).filter(Boolean);
        try {
            const result = await submitActivityLeaveSecurely({
                activityId,
                reason: String(leaveReason || '').trim(),
                registrationIds
            });
            const checkInIndex = activityCheckIns.value.findIndex(item => item.id === result.checkIn.id);
            if (checkInIndex >= 0) activityCheckIns.value[checkInIndex] = { ...activityCheckIns.value[checkInIndex], ...result.checkIn };
            else activityCheckIns.value.unshift(result.checkIn);
            persistLocal();
            showToast('Đã gửi đơn xin nghỉ hoạt động thành công! 📝');
            return result;
        } catch (error) {
            showToast(error.message || 'Không thể gửi đơn xin nghỉ hoạt động.', 'error');
            return null;
        }
    };

    const getUserCheckInRecord = (activityId) => {
        const memberId = loggedInMemberIdRef ? loggedInMemberIdRef.value : '';
        if (!memberId) return null;
        return activityCheckIns.value.find(
            c => c.activityId === activityId && c.memberId.toLowerCase() === memberId.toLowerCase()
        ) || null;
    };

    const getActivityStats = (activityId) => {
        const checkIns = activityCheckIns.value.filter(c => c.activityId === activityId);
        const presentList = checkIns.filter(c => c.status === 'present');
        const leaveList = checkIns.filter(c => c.status === 'leave');
        const regsList = activityRegistrations.value.filter(r => r.activityId === activityId);

        return {
            totalCheckIns: presentList.length,
            totalLeaves: leaveList.length,
            totalRegistrations: regsList.length,
            presentList,
            leaveList,
            regsList,
            allRecords: checkIns
        };
    };

    return {
        activities,
        activityCheckIns,
        semesters,
        activityRegistrations,
        addSemester,
        deleteSemester,
        toggleTrainingPointsSubmitted,
        updateActivitySubmitDate,
        createActivity,
        deleteActivity,
        registerActivityShift,
        deleteActivityRegistration,
        getActivityDates,
        checkInActivity,
        requestLeaveActivity,
        getUserCheckInRecord,
        getActivityStats,
        computeActivityDerivedFields,
        addDaysToStr,
        exportActivityExcel,
        exportActivityRegistrationMatrixExcel,
        adminActivitySummaryStats,
        persistLocal
    };
}
