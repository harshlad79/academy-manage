import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Types } from 'mongoose';
import type { AcademyMembershipLocals } from './rbac';
import { load } from '../../routes/makeups/+page.server';

const db = vi.hoisted(() => ({
	courseFind: vi.fn(),
	enrollmentFind: vi.fn(),
	makeupFind: vi.fn(),
	academyScope: vi.fn()
}));
vi.mock('$lib/server/academy-scope', () => ({ withAcademyScope: db.academyScope }));
vi.mock('$lib/server/models/course', () => ({ Course: { find: db.courseFind } }));
vi.mock('$lib/server/models/enrollment', () => ({ Enrollment: { find: db.enrollmentFind } }));
vi.mock('$lib/server/models/makeup-session', () => ({ MakeupSession: { find: db.makeupFind } }));
vi.mock('$lib/server/simulation-mode', () => ({ isSqliteSimulationMode: () => false }));
vi.mock('$lib/simulation/sqlite', () => ({
	simulationMakeupData: vi.fn(),
	simulationCreateMakeup: vi.fn(),
	simulationDeleteMakeup: vi.fn(),
	simulationCanAccessEnrollment: vi.fn()
}));

const oid = (n: number) => new Types.ObjectId(n.toString(16).padStart(24, '0'));
const academyId = oid(1);
const foreignAcademy = oid(2);
const teacherId = oid(3);
const otherTeacher = oid(4);
const own = oid(10);
const ownTwo = oid(11);
const emptyOwn = oid(12);
const other = oid(13);
const foreign = oid(14);
const courseRows = [
	{ _id: own, academyId, teacherId, name: 'Own one' },
	{ _id: ownTwo, academyId, teacherId, name: 'Own two' },
	{ _id: emptyOwn, academyId, teacherId, name: 'Own empty' },
	{ _id: other, academyId, teacherId: otherTeacher, name: 'Other' },
	{ _id: foreign, academyId: foreignAcademy, teacherId, name: 'Foreign' }
];
const enrollments = [
	{ _id: oid(20), academyId, courseId: own, studentId: oid(30) },
	{ _id: oid(21), academyId, courseId: ownTwo, studentId: oid(31) },
	{ _id: oid(22), academyId, courseId: other, studentId: oid(32) },
	{ _id: oid(23), academyId: foreignAcademy, courseId: foreign, studentId: oid(33) }
];
const makeups = enrollments.map((en, i) => ({
	_id: oid(40 + i),
	academyId: en.academyId,
	enrollmentId: en._id,
	sessionDate: '2026-11-19',
	description: 'Makeup'
}));

// Evaluate the actual predicate rather than returning pre-scoped fixtures.
function matches(row: Record<string, unknown>, filter: Record<string, unknown>) {
	return Object.entries(filter).every(([key, value]) => {
		const actual = String(row[key]);
		if (value && typeof value === 'object' && '$in' in value && Array.isArray(value.$in)) {
			return value.$in.some((candidate: unknown) => String(candidate) === actual);
		}
		return String(value) === actual;
	});
}

function queryResult<T>(rows: T[], populated: () => unknown[] = () => rows) {
	let populate = false;
	const chain = {
		select: vi.fn(() => chain),
		sort: vi.fn(() => chain),
		populate: vi.fn(() => {
			populate = true;
			return chain;
		}),
		limit: vi.fn(() => chain),
		lean: vi.fn(async () => (populate ? populated() : rows))
	};
	return chain;
}
function populateEnrollment(en: (typeof enrollments)[number]) {
	return {
		...en,
		studentId: { _id: en.studentId, name: 'Student' },
		courseId: courseRows.find((c) => c._id.equals(en.courseId))
	};
}
beforeEach(() => {
	vi.resetAllMocks();
	db.academyScope.mockResolvedValue({ academyId });
	db.courseFind.mockImplementation((filter: Record<string, unknown>) =>
		queryResult(courseRows.filter((row) => matches(row, filter)))
	);
	db.enrollmentFind.mockImplementation((filter: Record<string, unknown>) => {
		const rows = enrollments.filter((row) => matches(row, filter));
		return queryResult(rows, () => rows.map(populateEnrollment));
	});
	db.makeupFind.mockImplementation((filter: Record<string, unknown>) => {
		const rows = makeups.filter((row) => matches(row, filter));
		return queryResult(rows, () =>
			rows.map((row) => ({
				...row,
				enrollmentId: populateEnrollment(enrollments.find((en) => en._id.equals(row.enrollmentId))!)
			}))
		);
	});
});

const teacher: AcademyMembershipLocals = { role: 'teacher', linkedTeacherId: teacherId.toString() };
function requestFor(membership: AcademyMembershipLocals, courseId = '') {
	const url = new URL('http://localhost/makeups');
	if (courseId) url.searchParams.set('courseId', courseId);
	const locals: App.Locals = {
		user: {
			id: 'staff-test',
			name: 'Staff',
			email: 'staff@example.test',
			emailVerified: true,
			createdAt: new Date(0),
			updatedAt: new Date(0)
		},
		session: null,
		academyMembership: membership
	};
	return { url, locals } as Parameters<typeof load>[0];
}
async function read(membership: AcademyMembershipLocals, courseId = '') {
	const result = await load(requestFor(membership, courseId));
	if (!result) throw new Error('Makeup load returned no data');
	return result;
}
const ids = (rows: { id: string }[]) => rows.map((row) => row.id).sort();
const strings = (...values: Types.ObjectId[]) => values.map(String).sort();
const ownCourses = strings(own, ownTwo, emptyOwn);
const allCourses = strings(own, ownTwo, emptyOwn, other);

describe('MongoDB makeup read scope (PRD §6.1, §6.5, §8)', () => {
	it('omitted filter exposes only assigned courses, enrollments and makeups', async () => {
		const result = await read(teacher);
		expect(result.dbError).toBeNull();
		expect(ids(result.courses)).toEqual(ownCourses);
		expect(ids(result.enrollmentOptions)).toEqual(strings(oid(20), oid(21)));
		expect(ids(result.rows)).toEqual(strings(oid(40), oid(41)));
		expect(db.courseFind).toHaveBeenCalledWith({ academyId, teacherId });
		expect(db.courseFind).not.toHaveBeenCalledWith({ academyId });
	});
	it('explicit assigned course filters rows and enrollments, not assigned course options', async () => {
		const result = await read(teacher, ownTwo.toString());
		expect(result.dbError).toBeNull();
		expect(result.courseFilterId).toBe(ownTwo.toString());
		expect(ids(result.courses)).toEqual(ownCourses);
		expect(ids(result.enrollmentOptions)).toEqual(strings(oid(21)));
		expect(ids(result.rows)).toEqual(strings(oid(41)));
	});
	it('assigned empty class remains selectable with no student data', async () => {
		const result = await read(teacher, emptyOwn.toString());
		expect(result.dbError).toBeNull();
		expect(ids(result.courses)).toEqual(ownCourses);
		expect(result.rows).toEqual([]);
		expect(result.enrollmentOptions).toEqual([]);
	});
	it.each([other.toString(), foreign.toString(), oid(99).toString(), 'invalid'])(
		'denies out-of-scope or invalid explicit course %s before enrollment reads',
		async (courseId) => {
			const result = await read(teacher, courseId);
			expect(result).toMatchObject({
				rows: [],
				courses: [],
				enrollmentOptions: [],
				courseFilterId: courseId,
				dbError: '접근 권한이 없습니다.'
			});
			expect(db.enrollmentFind).not.toHaveBeenCalled();
			expect(db.makeupFind).not.toHaveBeenCalled();
		}
	);
	it.each([null, oid(98).toString()])(
		'unlinked or unassigned teacher %s sees no data',
		async (linkedTeacherId) => {
			const membership: AcademyMembershipLocals = { role: 'teacher', linkedTeacherId };
			expect(await read(membership)).toMatchObject({
				rows: [],
				courses: [],
				enrollmentOptions: [],
				dbError: null
			});
			expect(db.enrollmentFind).not.toHaveBeenCalled();
			expect(db.makeupFind).not.toHaveBeenCalled();
			expect(await read(membership, own.toString())).toMatchObject({
				rows: [],
				courses: [],
				enrollmentOptions: [],
				dbError: '접근 권한이 없습니다.'
			});
		}
	);
	it.each(['academy_admin', 'office', 'super_admin'] as const)(
		'%s retains academy visibility and explicit filtering',
		async (role) => {
			const membership: AcademyMembershipLocals = { role, linkedTeacherId: null };
			const result = await read(membership);
			expect(result.dbError).toBeNull();
			expect(ids(result.courses)).toEqual(allCourses);
			expect(ids(result.enrollmentOptions)).toEqual(strings(oid(20), oid(21), oid(22)));
			expect(ids(result.rows)).toEqual(strings(oid(40), oid(41), oid(42)));
			const filtered = await read(membership, other.toString());
			expect(filtered.dbError).toBeNull();
			expect(ids(filtered.courses)).toEqual(allCourses);
			expect(ids(filtered.enrollmentOptions)).toEqual(strings(oid(22)));
			expect(ids(filtered.rows)).toEqual(strings(oid(42)));
			const denied = await read(membership, foreign.toString());
			expect(denied).toMatchObject({
				rows: [],
				courses: [],
				enrollmentOptions: [],
				dbError: '접근 권한이 없습니다.'
			});
		}
	);
});
