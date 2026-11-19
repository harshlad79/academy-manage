/** 캘린더 날짜 `YYYY-MM-DD` (Asia/Seoul, PRD §3). */
export function formatSeoulDateString(d: Date = new Date()): string {
	return new Intl.DateTimeFormat('en-CA', {
		timeZone: 'Asia/Seoul',
		year: 'numeric',
		month: '2-digit',
		day: '2-digit'
	}).format(d);
}

/**
 * `YYYY-MM` 한 달의 `[start, endExclusive)` (입금일 등 서울 달력 기준).
 * 잘못된 입력이면 `null`.
 */
export function seoulMonthRange(ym: string): { start: Date; endExclusive: Date } | null {
	if (!/^\d{4}-\d{2}$/.test(ym)) return null;
	const [yStr, mStr] = ym.split('-');
	const y = Number(yStr);
	const m = Number(mStr);
	if (!Number.isInteger(y) || y < 1 || m < 1 || m > 12) return null;
	// Construct the calendar day in UTC before applying Seoul's +09:00 offset.
	// setUTCFullYear preserves years 0001–0099 and normalizes December rollover.
	const seoulMidnight = (monthIndex: number): Date => {
		const date = new Date(0);
		date.setUTCFullYear(y, monthIndex, 1);
		date.setUTCHours(-9, 0, 0, 0);
		return date;
	};
	return { start: seoulMidnight(m - 1), endExclusive: seoulMidnight(m) };
}

/** 현재 시각 기준 서울 달력의 `YYYY-MM` */
export function formatSeoulYearMonth(d: Date = new Date()): string {
	return formatSeoulDateString(d).slice(0, 7);
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export function isYmdSeoulCalendarDate(s: string): boolean {
	if (!DATE_RE.test(s)) return false;
	const [y, m, d] = s.split('-').map(Number);
	if (y < 1 || m < 1 || m > 12 || d < 1 || d > 31) return false;
	const dt = new Date(0);
	dt.setUTCFullYear(y, m - 1, d);
	return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}
