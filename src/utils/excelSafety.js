const FORMULA_PREFIX_RE = /^\s*[=+\-@]/;
const INVALID_FILE_NAME_RE = /[\\/:*?"<>|]/g;

export function escapeExcelValue(value) {
    if (typeof value !== 'string') return value;
    return FORMULA_PREFIX_RE.test(value) ? `'${value}` : value;
}

export function sanitizeExcelRows(rows) {
    return rows.map(row => row.map(escapeExcelValue));
}

export function sanitizeExcelRecords(records) {
    return records.map(record => Object.fromEntries(
        Object.entries(record).map(([key, value]) => [key, escapeExcelValue(value)])
    ));
}

export function sanitizeFileName(fileName, fallback = 'BaoCao.xlsx') {
    const cleaned = String(fileName || '')
        .replace(INVALID_FILE_NAME_RE, '_')
        .replace(/\s+/g, ' ')
        .trim()
        .replace(/[. ]+$/g, '')
        .slice(0, 180);

    return cleaned || fallback;
}

export function makeParticipationKey({ activityId = '', memberId = '', date = '', shiftType = '' } = {}) {
    return [activityId, memberId, date, shiftType]
        .map(value => String(value || '').trim().toLowerCase())
        .join('|');
}
