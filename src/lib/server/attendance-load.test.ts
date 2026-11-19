import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Types } from 'mongoose';
import type { AcademyMembershipLocals } from './rbac';
import { load } from '../../routes/attendance/+page.server';

const db = vi.hoisted(() => ({
	courseFind: vi.fn(),
	courseExists: vi.fn(),
	enrollmentFind: vi.fn(),
	attendanceFind: vi.fn(),
	auditFind: vi.fn(),
	academyScope: vi.fn()
}));

vi.mock('$lib/server/academy-scope', () => ({ withAcademyScope: db.academyScope }));
vi.mock('$lib/server/models/course', () => ({
	Course: { find: db.courseFind, exists: db.courseExists }
}));
vi.mock('$lib/server/models/enrollment', () => ({
	Enrollment: { find: db.enrollmentFind }
}));
vi.mock('$lib/server/models/attendance', () => ({
	Attendance: { find: db.attendanceFind },
	attendanceStatuses: ['present', 'late', 'absent']
}));
vi.mock('$lib/server/models/attendance-audit-log', () => ({
	AttendanceAuditLog: { find: db.auditFind }
}));
vi.mock('$lib/server/simulation-mode', () => ({ isSqliteSimulationMode: () => false }));
vi.mock('$lib/simulation/sqlite', () => ({
	simulationAttendanceData: vi.fn(),
	simulationCanAccessCourse: vi.fn(),
	simulationSaveAttendance: vi.fn()
}));

const academyId = new Types.ObjectId('000000000000000000000001');
const teacherId = new Types.ObjectId('000000000000000000000002');
const ownCourse = new Types.ObjectId('000000000000000000000003');
const otherCourse = new Types.ObjectId('000000000000000000000004');
const ownRow = { _id: ownCourse, name: '담당 반' };
const otherRow = { _id: otherCourse, name: '다른 반' };
const enrollmentId = new Types.ObjectId('000000000000000000000005');
const studentId = new Types.ObjectId('000000000000000000000006');

function queryResult<T>(rows: T[]) {
	const chain = {
		sort: vi.fn(() => chain),
		populate: vi.fn(() => chain),
		limit: vi.fn(() => chain),
		lean: vi.fn().mockResolvedValue(rows)
	};
	return chain;
}

function requestFor(courseId: string, membership: AcademyMembershipLocals) {
	const url = new URL('http://localhost/attendance?date=2026-11-14');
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

const teacher: AcademyMembershipLocals = {
	role: 'teacher',
	linkedTeacherId: teacherId.toString()
};

beforeEach(() => {
	vi.resetAllMocks();
	db.academyScope.mockResolvedValue({ academyId });
	db.courseFind.mockReturnValue(queryResult([ownRow]));
	// The other course exists in the academy but is not assigned to this teacher.
	db.courseExists.mockResolvedValue({ _id: otherCourse });
	db.enrollmentFind.mockReturnValue(
		queryResult([{ _id: enrollmentId, studentId: { _id: studentId, name: '학생' } }])
	);
	db.attendanceFind.mockReturnValue(queryResult([]));
	db.auditFind.mockReturnValue(queryResult([]));
});

describe('attendance load: course scope (PRD §6.1, §6.5)', () => {
	it('rejects a same-academy course outside the teacher assignment before querying student data', async () => {
		const result = await load(requestFor(otherCourse.toString(), teacher));
		expect(result).toMatchObject({ selectedCourseId: '', rows: [], auditTrail: [] });
		expect(db.enrollmentFind).not.toHaveBeenCalled();
		expect(db.attendanceFind).not.toHaveBeenCalled();
		expect(db.auditFind).not.toHaveBeenCalled();
	});

	it('loads the assigned class and its student rows', async () => {
		const result = await load(requestFor(ownCourse.toString(), teacher));
		expect(db.courseFind).toHaveBeenCalledWith({ academyId, teacherId });
		expect(result).toMatchObject({
			selectedCourseId: ownCourse.toString(),
			rows: [{ enrollmentId: enrollmentId.toString(), studentName: '학생', status: 'present' }],
			dbError: null
		});
		expect(db.enrollmentFind).toHaveBeenCalledWith({
			academyId,
			courseId: ownCourse.toString()
		});
	});

	it('does not query student data when the teacher is not linked to an assignment', async () => {
		db.courseFind.mockReturnValue(queryResult([]));
		const result = await load(
			requestFor(otherCourse.toString(), { role: 'teacher', linkedTeacherId: null })
		);
		expect(result).toMatchObject({ selectedCourseId: '', rows: [] });
		expect(db.enrollmentFind).not.toHaveBeenCalled();
	});

	it('allows an administrator to select any class in the scoped academy list', async () => {
		db.courseFind.mockReturnValue(queryResult([ownRow, otherRow]));
		const result = await load(
			requestFor(otherCourse.toString(), { role: 'academy_admin', linkedTeacherId: null })
		);
		expect(db.courseFind).toHaveBeenCalledWith({ academyId });
		expect(result).toMatchObject({
			selectedCourseId: otherCourse.toString(),
			rows: [{ enrollmentId: enrollmentId.toString() }],
			dbError: null
		});
	});

	it('defaults to the first accessible class when no course is requested', async () => {
		const result = await load(requestFor('', teacher));
		expect(result).toMatchObject({ selectedCourseId: ownCourse.toString(), dbError: null });
	});
});
