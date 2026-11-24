import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { render } from 'svelte/server';
import Page from '../../routes/makeups/+page.svelte';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import * as sim from '$lib/simulation/sqlite';
import { load } from '../../routes/makeups/+page.server';

vi.mock('$app/paths', () => ({ resolve: (path: string) => path }));
vi.mock('$app/forms', () => ({ enhance: () => ({ destroy() {} }) }));

vi.mock('$lib/server/simulation-mode', () => ({ isSqliteSimulationMode: () => true }));
vi.mock('$lib/server/academy-scope', () => ({
	withAcademyScope: () => {
		throw new Error('MongoDB must not be used for SQLite makeup reads');
	}
}));

const directory = mkdtempSync(join(tmpdir(), 'academy-makeup-scope-'));
const databasePath = join(directory, 'test.sqlite');
const originalDbPath = process.env.SIMULATION_DB_PATH;

beforeAll(() => {
	process.env.SIMULATION_DB_PATH = databasePath;
	sim.ensureSimulationSeed();
	const db = new DatabaseSync(databasePath);
	try {
		db.exec(`
			INSERT INTO users (id, name, email) VALUES
				('teacher-unlinked', 'Unlinked', 'unlinked@example.test'),
				('teacher-empty', 'No assignment', 'empty@example.test'),
				('office-test', 'Office', 'office@example.test');
			INSERT INTO memberships (user_id, academy_id, role, linked_teacher_id) VALUES
				('teacher-unlinked', 'academy-demo', 'teacher', NULL),
				('teacher-empty', 'academy-demo', 'teacher', 'teacher-empty'),
				('office-test', 'academy-demo', 'office', NULL);
			INSERT INTO teachers (id, academy_id, name) VALUES
				('teacher-other', 'academy-demo', 'Other teacher'),
				('teacher-empty', 'academy-demo', 'No assignment');
			INSERT INTO courses (id, academy_id, name, teacher_id) VALUES
				('course-own-two', 'academy-demo', 'Own second class', 'teacher-demo'),
				('course-other', 'academy-demo', 'Other class', 'teacher-other'),
				('course-unassigned', 'academy-demo', 'Unassigned class', NULL);
			INSERT INTO enrollments (id, academy_id, student_id, course_id) VALUES
				('enrollment-own-two', 'academy-demo', 'student-2', 'course-own-two'),
				('enrollment-other', 'academy-demo', 'student-2', 'course-other'),
				('enrollment-unassigned', 'academy-demo', 'student-2', 'course-unassigned');
			INSERT INTO makeup_sessions (id, enrollment_id, session_date, description) VALUES
				('makeup-own-one', 'enrollment-1', '2026-11-10', 'Own one'),
				('makeup-own-two', 'enrollment-own-two', '2026-11-11', 'Own two'),
				('makeup-other', 'enrollment-other', '2026-11-12', 'Other'),
				('makeup-unassigned', 'enrollment-unassigned', '2026-11-13', 'Unassigned');
		`);
	} finally {
		db.close();
	}
});

afterAll(() => {
	if (originalDbPath === undefined) delete process.env.SIMULATION_DB_PATH;
	else process.env.SIMULATION_DB_PATH = originalDbPath;
	rmSync(directory, { recursive: true, force: true });
});

function requestFor(userId: string, courseId = '') {
	const user = sim.simulationUser(userId)!;
	const url = new URL('http://localhost/makeups');
	if (courseId) url.searchParams.set('courseId', courseId);
	const locals: App.Locals = {
		user: {
			id: user.id,
			name: user.name,
			email: user.email,
			emailVerified: true,
			createdAt: new Date(0),
			updatedAt: new Date(0)
		},
		session: null,
		simulationAcademyId: user.academyId,
		academyMembership: { role: user.role, linkedTeacherId: user.linkedTeacherId }
	};
	return { url, locals } as Parameters<typeof load>[0];
}

async function readMakeup(userId: string, courseId = '') {
	const result = await load(requestFor(userId, courseId));
	if (!result) throw new Error('Makeup load returned no data');
	return result;
}

function ids(rows: { id: string }[]) {
	return rows.map((row) => row.id).sort();
}

const ownCourses = ['course-1', 'course-own-two'];
const ownEnrollments = ['enrollment-1', 'enrollment-own-two'];
const ownMakeups = ['makeup-own-one', 'makeup-own-two'];
const allCourses = [...ownCourses, 'course-other', 'course-unassigned'].sort();
const allEnrollments = [...ownEnrollments, 'enrollment-other', 'enrollment-unassigned'].sort();
const allMakeups = [...ownMakeups, 'makeup-other', 'makeup-unassigned'].sort();

describe('SQLite makeup read scope (PRD §6.1, §6.5, §8)', () => {
	it('omitted course filter returns only all assigned-course rows and options', async () => {
		const result = await readMakeup('teacher-demo');
		expect(result.dbError).toBeNull();
		expect(ids(result.rows)).toEqual(ownMakeups);
		expect(ids(result.courses)).toEqual(ownCourses);
		expect(ids(result.enrollmentOptions)).toEqual(ownEnrollments);
	});

	it('explicit assigned course filters rows and enrollment options; course options stay assigned', async () => {
		const result = await readMakeup('teacher-demo', 'course-own-two');
		expect(result.dbError).toBeNull();
		expect(result.courseFilterId).toBe('course-own-two');
		expect(ids(result.rows)).toEqual(['makeup-own-two']);
		expect(ids(result.courses)).toEqual(ownCourses);
		expect(ids(result.enrollmentOptions)).toEqual(['enrollment-own-two']);
	});

	it('explicit out-of-scope course remains denied', async () => {
		const result = await readMakeup('teacher-demo', 'course-other');
		expect(result).toMatchObject({
			rows: [],
			courses: [],
			enrollmentOptions: [],
			dbError: '접근 권한이 없습니다.'
		});
	});

	it.each(['teacher-unlinked', 'teacher-empty'])(
		'%s has no rows, course options or enrollment options',
		async (userId) => {
			const result = await readMakeup(userId);
			expect(result).toMatchObject({ rows: [], courses: [], enrollmentOptions: [] });
			const denied = await readMakeup(userId, 'course-1');
			expect(denied).toMatchObject({
				rows: [],
				courses: [],
				enrollmentOptions: [],
				dbError: '접근 권한이 없습니다.'
			});
		}
	);

	it.each(['testuser', 'office-test', 'superadmin'])(
		'%s retains full academy visibility and explicit-course filtering',
		async (userId) => {
			const result = await readMakeup(userId);
			expect(result.dbError).toBeNull();
			expect(ids(result.rows)).toEqual(allMakeups);
			expect(ids(result.courses)).toEqual(allCourses);
			expect(ids(result.enrollmentOptions)).toEqual(allEnrollments);
			const filtered = await readMakeup(userId, 'course-other');
			expect(filtered.dbError).toBeNull();
			expect(ids(filtered.rows)).toEqual(['makeup-other']);
			expect(ids(filtered.courses)).toEqual(allCourses);
			expect(ids(filtered.enrollmentOptions)).toEqual(['enrollment-other']);
		}
	);
});

describe('makeup form Seoul calendar default (PRD §3)', () => {
	afterEach(() => vi.useRealTimers());

	function defaultDate(data: Awaited<ReturnType<typeof readMakeup>>, success = false) {
		const { body } = render(Page, {
			props: {
				data: { ...data, navLinks: [] },
				form: success ? { success: true } : undefined
			} as never
		});
		const input = body.match(/<input\b[^>]*id="sessionDate"[^>]*>/)?.[0];
		expect(input).toBeDefined();
		expect(input).toContain('type="date"');
		return input?.match(/\bvalue="([^"]+)"/)?.[1];
	}

	it.each([
		['2026-11-24T14:59:59.999Z', '2026-11-24'],
		['2026-11-24T15:00:00.000Z', '2026-11-25'],
		['2026-11-24T21:55:00.000Z', '2026-11-25'],
		['2026-11-25T03:00:00.000Z', '2026-11-25']
	])('renders the actual form at %s with Seoul date %s', async (instant, expected) => {
		vi.useFakeTimers({ toFake: ['Date'] });
		vi.setSystemTime(new Date(instant));
		expect(defaultDate(await readMakeup('testuser'))).toBe(expected);
	});

	it('keeps the loaded default across a render-time midnight and refreshes the success form', async () => {
		vi.useFakeTimers({ toFake: ['Date'] });
		vi.setSystemTime(new Date('2026-11-24T14:59:59.999Z'));
		const initial = await readMakeup('testuser');
		vi.setSystemTime(new Date('2026-11-25T00:00:00.000Z'));
		expect(defaultDate(initial)).toBe('2026-11-24');
		expect(defaultDate(await readMakeup('testuser'), true)).toBe('2026-11-25');
	});
});
