const dateFormatter = new Intl.DateTimeFormat('en-CA', {
	timeZone: 'Asia/Seoul',
	year: 'numeric',
	month: '2-digit',
	day: '2-digit'
});

/** 캘린더 날짜 `YYYY-MM-DD` (Asia/Seoul, PRD §3). */
export function formatSeoulDateString(d: Date = new Date()): string {
	return dateFormatter.format(d);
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

const timeFormatter = new Intl.DateTimeFormat('en-GB', {
	timeZone: 'Asia/Seoul',
	hourCycle: 'h23',
	hour: '2-digit',
	minute: '2-digit',
	second: '2-digit'
});

/** Display a UTC ISO timestamp in Seoul; do not reinterpret calendar dates as instants. */
export function formatSeoulDateTime(iso: string | null): string {
	if (!iso) return '—';
	if (isYmdSeoulCalendarDate(iso)) return iso;
	if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(iso)) return '—';
	const instant = new Date(iso);
	const canonical = iso.length === 20 ? iso.replace('Z', '.000Z') : iso;
	if (!Number.isFinite(instant.getTime()) || instant.toISOString() !== canonical) return '—';
	return formatSeoulDateString(instant) + ' ' + timeFormatter.format(instant);
}
