import { formatSeoulDateString } from '$lib/date-seoul';
export { formatSeoulDateString, isYmdSeoulCalendarDate } from '$lib/date-seoul';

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
