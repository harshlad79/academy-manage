import { describe, expect, it } from 'vitest';
import { formatSeoulDateTime } from './date-seoul';

describe('Seoul timestamp display', () => {
	it.each([
		['2026-06-18T14:59:59.999Z', '2026-06-18 23:59:59'],
		['2026-06-18T15:00:00.000Z', '2026-06-19 00:00:00'],
		['2026-04-30T15:00:00.000Z', '2026-05-01 00:00:00'],
		['2026-12-31T15:00:00.000Z', '2027-01-01 00:00:00'],
		['2026-01-01T00:00:00Z', '2026-01-01 09:00:00']
	])('converts %s to %s', (input, expected) => {
		expect(formatSeoulDateTime(input)).toBe(expected);
	});

	it.each([null, '', 'invalid', '2026-04-31T00:00:00Z', '2026-06-18T15:00:00'])(
		'uses the existing missing-value marker for %s',
		(input) => {
			expect(formatSeoulDateTime(input)).toBe('—');
		}
	);

	it('keeps a valid calendar date date-only rather than treating it as a UTC instant', () => {
		expect(formatSeoulDateTime('2026-06-18')).toBe('2026-06-18');
		expect(formatSeoulDateTime('2026-02-29')).toBe('—');
	});
});
