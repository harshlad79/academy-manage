import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ensureSimulationSeed } from '$lib/simulation/sqlite';
import { resolveActiveAcademyContext, simulationRouteAllowed } from '$lib/server/active-academy';
import { load, actions } from '../../routes/attendance/+page.server';
import { load as layout } from '../../routes/+layout.server';
vi.mock('$lib/server/simulation-mode', () => ({ isSqliteSimulationMode: () => true }));
vi.mock('$lib/server/db', () => ({
	default: () => {
		throw Error('Mongo forbidden in fixture');
	}
}));
vi.mock('$lib/server/academy-scope', () => ({
	withAcademyScope: () => {
		throw Error('Mongo forbidden in fixture');
	}
}));
vi.mock('$app/paths', () => ({ resolve: (path: string) => path }));
const dir = mkdtempSync(join(tmpdir(), 'academy-attendance-scope-'));
const path = join(dir, 'fixture.sqlite');
const original = process.env.SIMULATION_DB_PATH;
let db: DatabaseSync;
const foreign = '507f1f77bcf86cd799439099';
beforeAll(() => {
	process.env.SIMULATION_DB_PATH = path;
	ensureSimulationSeed();
	db = new DatabaseSync(path);
	db.exec(`
 INSERT INTO academies(id,name,status) VALUES ('branch-teachers','Branch teachers','active'),('other-teachers','Other teachers','active');
 INSERT INTO teachers(id,academy_id,name,subject) VALUES ('branch-a','branch-teachers','Branch Alpha','Math'),('branch-assigned','branch-teachers','Branch assigned','Science'),('branch-linked','branch-teachers','Branch linked','English'),('${foreign}','other-teachers','Foreign private','History');
 INSERT INTO memberships(user_id,academy_id,role,linked_teacher_id) VALUES ('testuser','branch-teachers','office',NULL),('teacher-demo','branch-teachers','teacher','branch-linked'),('parent-kim','branch-teachers','parent',NULL);
 INSERT INTO students(id,academy_id,name) VALUES ('branch-student','branch-teachers','Fixture student');
 INSERT INTO students(id,academy_id,name) VALUES ('branch-second','branch-teachers','Fixture second');
 INSERT INTO students(id,academy_id,name) VALUES ('foreign-student','other-teachers','Foreign private student');
 INSERT INTO courses(id,academy_id,name,teacher_id) VALUES ('branch-course','branch-teachers','Branch course','branch-linked'),('branch-free','branch-teachers','Branch free','branch-a'),('foreign-course','other-teachers','Foreign course','507f1f77bcf86cd799439099'),('branch-inconsistent','branch-teachers','Branch inconsistent','507f1f77bcf86cd799439099');
 INSERT INTO enrollments(id,academy_id,student_id,course_id) VALUES ('branch-enrollment','branch-teachers','branch-student','branch-course'),('branch-second-enrollment','branch-teachers','branch-second','branch-course');
 INSERT INTO enrollments(id,academy_id,student_id,course_id) VALUES ('foreign-enrollment','other-teachers','foreign-student','foreign-course'),('inconsistent-student','branch-teachers','foreign-student','branch-course'),('inconsistent-course','branch-teachers','branch-student','foreign-course');
 INSERT INTO attendance(enrollment_id,session_date,status) VALUES ('branch-enrollment','2026-01-01','present');
 INSERT INTO makeup_sessions(id,enrollment_id,session_date,description) VALUES ('branch-makeup','branch-enrollment','2026-01-02','fixture');
 INSERT INTO invoices(id,academy_id,enrollment_id,student_id,amount_krw,status) VALUES ('branch-invoice','branch-teachers','branch-enrollment','branch-student',10000,'paid');
 INSERT INTO payments(id,academy_id,invoice_id,amount_krw,paid_at,method,recorded_by_user_id) VALUES ('branch-receipt','branch-teachers','branch-invoice',10000,'2026-01-01','manual','testuser');
 `);
});
afterAll(() => {
	db?.close();
	if (original === undefined) delete process.env.SIMULATION_DB_PATH;
	else process.env.SIMULATION_DB_PATH = original;
	rmSync(dir, { recursive: true, force: true });
});
async function context(academy = 'branch-teachers', id = 'testuser'): Promise<App.Locals> {
	const ctx = await resolveActiveAcademyContext(id, academy);
	return {
		user: {
			id,
			name: 'Fixture',
			email: 'fixture@example.test',
			emailVerified: true,
			createdAt: new Date(0),
			updatedAt: new Date(0)
		},
		session: null,
		academyMembership: ctx?.membership ?? null,
		simulationAcademyId: ctx?.simulationAcademyId ?? null
	};
}

async function list(locals: App.Locals, courseId = '', date = '2026-02-28') {
	return load({
		locals,
		url: new URL('http://localhost/attendance?' + new URLSearchParams({ courseId, date }))
	} as Parameters<typeof load>[0]);
}
async function save(locals: App.Locals, fields: Record<string, string> | URLSearchParams) {
	return actions.save({
		locals,
		request: new Request('http://localhost/attendance?/save', {
			method: 'POST',
			body: new URLSearchParams(fields)
		})
	} as unknown as Parameters<typeof actions.save>[0]);
}
const payload = (sessionDate = '2026-02-28') => ({
	courseId: 'branch-course',
	sessionDate,
	'status_branch-enrollment': 'late',
	'reason_branch-enrollment': '  traffic  ',
	'status_branch-second-enrollment': 'absent',
	'reason_branch-second-enrollment': 'sick'
});
function attendance() {
	return db.prepare('SELECT * FROM attendance ORDER BY enrollment_id,session_date').all();
}
function related() {
	return [
		'enrollments',
		'makeup_sessions',
		'invoices',
		'payments',
		'students',
		'courses',
		'teachers',
		'memberships'
	].map((t) => db.prepare('SELECT * FROM ' + t + ' ORDER BY rowid').all());
}
describe('SQLite attendance tenant boundary', () => {
	it('scopes course picker and roster, rejects invalid date and foreign course without disclosure', async () => {
		const actor = await context();
		const result = await list(actor, 'branch-course');
		expect(result?.courses.map((c: { id: string }) => c.id)).toEqual([
			'branch-course',
			'branch-free'
		]);
		expect(result?.rows.map((r: { enrollmentId: string }) => r.enrollmentId).sort()).toEqual([
			'branch-enrollment',
			'branch-second-enrollment'
		]);
		for (const id of ['foreign-course', 'course-1', 'missing', 'branch-inconsistent']) {
			const denied = await list(actor, id);
			expect(denied).toMatchObject({ selectedCourseId: '', rows: [], auditTrail: [] });
			expect(denied?.dbError).toBeTruthy();
		}
		await expect(list(actor, 'branch-course', '2026-02-30')).rejects.toMatchObject({ status: 400 });
	});
	it('limits teacher to assigned class and rejects forged linked teacher', async () => {
		const teacher = await context('branch-teachers', 'teacher-demo');
		const result = await list(teacher);
		expect(result?.courses.map((c: { id: string }) => c.id)).toEqual(['branch-course']);
		expect(result?.selectedCourseId).toBe('branch-course');
		const before = attendance();
		expect(await save(teacher, { ...payload(), courseId: 'branch-free' })).toMatchObject({
			status: 403
		});
		expect(await save(teacher, { ...payload(), courseId: 'course-1' })).toMatchObject({
			status: 403
		});
		const forged = {
			...teacher,
			academyMembership: { role: 'teacher' as const, linkedTeacherId: 'branch-a' }
		};
		await expect(list(forged)).rejects.toMatchObject({ status: 403 });
		expect(await save(forged, payload())).toMatchObject({ status: 403 });
		expect(attendance()).toEqual(before);
		expect(await save(teacher, payload('2026-02-27'))).toMatchObject({ success: true });
	});
	it('bulk saves valid rows, normalizes reason, updates idempotently and audits actual past changes', async () => {
		const actor = await context();
		const before = related();
		expect(await save(actor, payload())).toMatchObject({ success: true });
		const first = await list(actor, 'branch-course');
		expect(first?.rows).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					enrollmentId: 'branch-enrollment',
					status: 'late',
					reason: 'traffic'
				}),
				expect.objectContaining({
					enrollmentId: 'branch-second-enrollment',
					status: 'absent',
					reason: 'sick'
				})
			])
		);
		expect(first?.auditTrail).toHaveLength(2);
		const rows = attendance();
		expect(await save(actor, payload())).toMatchObject({ success: true });
		expect(attendance()).toEqual(rows);
		expect((await list(actor, 'branch-course'))?.auditTrail).toHaveLength(2);
		expect(
			await save(actor, {
				...payload(),
				'status_branch-enrollment': 'present',
				'reason_branch-enrollment': 'discard'
			})
		).toMatchObject({ success: true });
		const updated = await list(actor, 'branch-course');
		expect(updated?.rows).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					enrollmentId: 'branch-enrollment',
					status: 'present',
					reason: ''
				})
			])
		);
		expect(updated?.auditTrail).toHaveLength(3);
		expect(related()).toEqual(before);
	});
	it('denies invalid dates/status/reason, foreign or missing form fields atomically', async () => {
		const actor = await context();
		const before = attendance();
		const base = payload('2026-03-01');
		for (const invalid of [
			{ ...base, sessionDate: '2026-02-30' },
			{ ...base, 'status_branch-second-enrollment': 'excused' },
			{ ...base, 'reason_branch-second-enrollment': 'x'.repeat(501) },
			{ ...base, 'status_foreign-enrollment': 'present' },
			{ ...base, 'status_inconsistent-student': 'absent' },
			{ ...base, academyId: 'other-teachers' }
		]) {
			expect(await save(actor, invalid)).toMatchObject({ status: 400 });
			expect(attendance()).toEqual(before);
		}
		const missing = new URLSearchParams(base);
		missing.delete('status_branch-second-enrollment');
		expect(await save(actor, missing)).toMatchObject({ status: 400 });
		const dup = new URLSearchParams(base);
		dup.append('status_branch-enrollment', 'absent');
		expect(await save(actor, dup)).toMatchObject({ status: 400 });
		expect(attendance()).toEqual(before);
	});
	it('rolls back first row and audit when the second DB write fails', async () => {
		const actor = await context();
		const before = attendance(),
			others = related();
		db.exec(
			"CREATE TRIGGER attendance_fixture_failure BEFORE INSERT ON attendance WHEN NEW.enrollment_id='branch-enrollment' AND NEW.session_date='2026-03-02' AND EXISTS(SELECT 1 FROM attendance WHERE enrollment_id='branch-second-enrollment' AND session_date='2026-03-02') BEGIN SELECT RAISE(ABORT,'fixture failure'); END"
		);
		try {
			expect(await save(actor, payload('2026-03-02'))).toMatchObject({ status: 500 });
			expect(attendance()).toEqual(before);
			expect((await list(actor, 'branch-course', '2026-03-02'))?.auditTrail).toEqual([]);
			expect(related()).toEqual(others);
		} finally {
			db.exec('DROP TRIGGER attendance_fixture_failure');
		}
	});
	it('denies forged parent role, stale selection and revoked membership without writes', async () => {
		const before = attendance();
		const parent = await context('branch-teachers', 'parent-kim');
		parent.academyMembership = { role: 'office', linkedTeacherId: null };
		await expect(list(parent)).rejects.toMatchObject({ status: 403 });
		expect(await save(parent, payload())).toMatchObject({ status: 403 });
		const actor = await context();
		for (const id of [null, undefined, 'other-teachers']) {
			const stale = { ...actor, simulationAcademyId: id };
			await expect(list(stale)).rejects.toMatchObject({ status: 403 });
			expect(await save(stale, payload())).toMatchObject({ status: 403 });
		}
		db.exec("DELETE FROM memberships WHERE user_id='testuser' AND academy_id='branch-teachers'");
		try {
			await expect(list(actor)).rejects.toMatchObject({ status: 403 });
			expect(await save(actor, payload())).toMatchObject({ status: 403 });
		} finally {
			db.exec(
				"INSERT INTO memberships(user_id,academy_id,role) VALUES ('testuser','branch-teachers','office')"
			);
		}
		expect(attendance()).toEqual(before);
	});
	it('rejects invalid demo status independently of branch scope', async () => {
		const demo = await context('academy-demo');
		const before = attendance();
		expect(
			await save(demo, {
				courseId: 'course-1',
				sessionDate: '2026-03-05',
				'status_enrollment-1': 'excused'
			})
		).toMatchObject({ status: 400 });
		expect(attendance()).toEqual(before);
	});
	it('rolls back demo bulk writes independently of branch scope', async () => {
		const demo = await context('academy-demo');
		db.exec(
			"INSERT INTO enrollments(id,academy_id,student_id,course_id) VALUES ('demo-r16-second','academy-demo','student-2','course-1')"
		);
		const before = attendance();
		db.exec(
			"CREATE TRIGGER attendance_demo_failure BEFORE INSERT ON attendance WHEN NEW.enrollment_id='demo-r16-second' AND NEW.session_date='2026-03-06' AND EXISTS(SELECT 1 FROM attendance WHERE enrollment_id='enrollment-1' AND session_date='2026-03-06') BEGIN SELECT RAISE(ABORT,'fixture failure'); END"
		);
		try {
			const result = await save(demo, {
				courseId: 'course-1',
				sessionDate: '2026-03-06',
				'status_enrollment-1': 'late',
				'status_demo-r16-second': 'absent'
			}).catch((e) => ({ error: String(e) }));
			expect(attendance()).toEqual(before);
			expect(result).toMatchObject({ status: 500 });
		} finally {
			db.exec(
				"DROP TRIGGER attendance_demo_failure; DELETE FROM attendance WHERE session_date='2026-03-06'; DELETE FROM enrollments WHERE id='demo-r16-second'"
			);
		}
	});
	it('retains authorized demo and admits only exact attendance route for staff and teachers', async () => {
		const demo = await context('academy-demo');
		expect(
			await save(demo, {
				courseId: 'course-1',
				sessionDate: '2026-03-04',
				'status_enrollment-1': 'late',
				'reason_enrollment-1': 'fixture'
			})
		).toMatchObject({ success: true });
		expect((await list(demo, 'course-1', '2026-03-04'))?.rows).toEqual([
			expect.objectContaining({ enrollmentId: 'enrollment-1', status: 'late', reason: 'fixture' })
		]);
		for (const role of ['office', 'teacher', 'academy_admin', 'super_admin'] as const)
			expect(simulationRouteAllowed('branch-teachers', role, '/attendance')).toBe(true);
		expect(simulationRouteAllowed('branch-teachers', 'parent', '/attendance')).toBe(false);
		for (const route of ['/attendance/[id]', '/makeups/[id]', '/settings/members', '/p'])
			expect(simulationRouteAllowed('branch-teachers', 'office', route)).toBe(false);
		const menu = await layout({
			locals: await context('branch-teachers', 'teacher-demo'),
			url: new URL('http://localhost/attendance')
		} as Parameters<typeof layout>[0]);
		expect(menu?.navLinks.some((l: { href: string }) => l.href === '/attendance')).toBe(true);
	});
});
