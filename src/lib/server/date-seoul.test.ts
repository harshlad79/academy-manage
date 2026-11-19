import { describe, expect, it } from 'vitest';
import { formatSeoulDateString, isYmdSeoulCalendarDate, seoulMonthRange } from './date-seoul';

describe('date-seoul', () => {
	it('formatSeoulDateString returns YYYY-MM-DD', () => {
		expect(formatSeoulDateString(new Date('2026-05-11T12:00:00Z'))).toMatch(/^\d{4}-\d{2}-\d{2}$/);
	});

	it('isYmdSeoulCalendarDate', () => {
		expect(isYmdSeoulCalendarDate('2026-05-11')).toBe(true);
		expect(isYmdSeoulCalendarDate('2026-13-01')).toBe(false);
		expect(isYmdSeoulCalendarDate('bad')).toBe(false);
	});

	it('validates Gregorian calendar days without relying on the server timezone', () => {
		expect(isYmdSeoulCalendarDate('2011-12-30')).toBe(true);
		expect(isYmdSeoulCalendarDate('2024-02-29')).toBe(true);
		expect(isYmdSeoulCalendarDate('2026-02-29')).toBe(false);
		expect(isYmdSeoulCalendarDate('2026-04-31')).toBe(false);
		expect(isYmdSeoulCalendarDate('0001-01-01')).toBe(true);
		expect(isYmdSeoulCalendarDate('0000-01-01')).toBe(false);
	});

	it('seoulMonthRange', () => {
		const r = seoulMonthRange('2026-03');
		expect(r).not.toBeNull();
		const days = (r!.endExclusive.getTime() - r!.start.getTime()) / 86400000;
		expect(days).toBe(31);
		expect(seoulMonthRange('2026-13')).toBeNull();
		expect(seoulMonthRange('bad')).toBeNull();
	});

	it('returns Seoul midnight boundaries across year rollover and four-digit years', () => {
		const december = seoulMonthRange('2026-12')!;
		expect(december.start.toISOString()).toBe('2026-11-30T15:00:00.000Z');
		expect(december.endExclusive.toISOString()).toBe('2026-12-31T15:00:00.000Z');
		const earliest = seoulMonthRange('0001-01')!;
		expect(earliest.start.toISOString()).toBe('0000-12-31T15:00:00.000Z');
		expect(earliest.endExclusive.toISOString()).toBe('0001-01-31T15:00:00.000Z');
		expect(seoulMonthRange('9999-12')!.endExclusive.toISOString()).toBe('9999-12-31T15:00:00.000Z');
		expect(seoulMonthRange('0000-01')).toBeNull();
	});
});
