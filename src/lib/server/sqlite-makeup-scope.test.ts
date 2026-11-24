import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ensureSimulationSeed } from '$lib/simulation/sqlite';
import { resolveActiveAcademyContext, simulationRouteAllowed } from '$lib/server/active-academy';
import { load, actions } from '../../routes/makeups/+page.server';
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
const dir = mkdtempSync(join(tmpdir(), 'academy-makeup-tenant-'));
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
 INSERT INTO enrollments(id,academy_id,student_id,course_id) VALUES ('branch-free-enrollment','branch-teachers','branch-student','branch-free'),('bad-teacher-enrollment','branch-teachers','branch-student','branch-inconsistent');
 INSERT INTO makeup_sessions(id,enrollment_id,session_date,description) VALUES ('branch-free-makeup','branch-free-enrollment','2026-01-03','other assigned'),('bad-teacher-makeup','bad-teacher-enrollment','2026-01-03','corrupt teacher');
 INSERT INTO attendance(enrollment_id,session_date,status) VALUES ('branch-enrollment','2026-01-01','present');
 INSERT INTO makeup_sessions(id,enrollment_id,session_date,description) VALUES ('branch-makeup','branch-enrollment','2026-01-02','fixture'),('foreign-makeup','foreign-enrollment','2026-01-02','foreign private'),('bad-student-makeup','inconsistent-student','2026-01-02','corrupt student'),('bad-course-makeup','inconsistent-course','2026-01-02','corrupt course');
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

async function list(locals: App.Locals, courseId = '') {
	return load({
		locals,
		url: new URL('http://localhost/makeups?' + new URLSearchParams({ courseId }))
	} as Parameters<typeof load>[0]);
}
async function act(
	locals: App.Locals,
	action: 'create' | 'delete',
	fields: Record<string, string> | URLSearchParams
) {
	return actions[action]({
		locals,
		request: new Request('http://localhost/makeups?/' + action, {
			method: 'POST',
			body: new URLSearchParams(fields)
		})
	} as unknown as Parameters<typeof actions.create>[0]);
}
const payload = (enrollmentId = 'branch-enrollment') => ({
	enrollmentId,
	sessionDate: '2026-02-28',
	sessionTime: '14:30',
	description: '  fixture makeup  '
});
function rows() {
	return db.prepare('SELECT * FROM makeup_sessions ORDER BY id').all();
}
function related() {
	return [
		'attendance',
		'attendance_audit',
		'enrollments',
		'invoices',
		'payments',
		'students',
		'courses',
		'teachers',
		'memberships'
	].map((t) => db.prepare('SELECT * FROM ' + t + ' ORDER BY rowid').all());
}
function ids(items: { id: string }[]) {
	return items.map((x) => x.id).sort();
}
describe('SQLite makeup selected tenant boundary', () => {
	it('scopes rows and options, including corrupt joins and unknown filters', async () => {
		const actor = await context();
		const result = await list(actor);
		expect(ids(result!.courses)).toEqual(['branch-course', 'branch-free']);
		expect(ids(result!.rows)).toEqual(['branch-free-makeup', 'branch-makeup']);
		expect(ids(result!.enrollmentOptions)).toEqual([
			'branch-enrollment',
			'branch-free-enrollment',
			'branch-second-enrollment'
		]);
		expect(ids((await list(actor, 'branch-course'))!.rows)).toEqual(['branch-makeup']);
		for (const id of ['foreign-course', 'course-1', 'missing', 'branch-inconsistent']) {
			expect(await list(actor, id)).toMatchObject({
				rows: [],
				courses: [],
				enrollmentOptions: [],
				dbError: '접근 권한이 없습니다.'
			});
		}
	});
	it('creates and deletes eligible branch makeup without touching other records', async () => {
		const actor = await context();
		const before = rows();
		const dependencies = related();
		expect(await act(actor, 'create', payload())).toMatchObject({ success: true });
		const created = db
			.prepare('SELECT * FROM makeup_sessions WHERE description=?')
			.get('fixture makeup');
		expect(created).toMatchObject({
			enrollment_id: 'branch-enrollment',
			session_date: '2026-02-28',
			session_time: '14:30'
		});
		expect(await act(actor, 'delete', { id: String(created!.id) })).toMatchObject({
			success: true
		});
		expect(rows()).toEqual(before);
		expect(related()).toEqual(dependencies);
	});
	it('teacher is limited to assigned class for reads and writes', async () => {
		const teacher = await context('branch-teachers', 'teacher-demo');
		const before = rows();
		expect(ids((await list(teacher))!.courses)).toEqual(['branch-course']);
		expect(ids((await list(teacher))!.rows)).toEqual(['branch-makeup']);
		expect(await act(teacher, 'create', payload('branch-free-enrollment'))).toMatchObject({
			status: 403
		});
		expect(await act(teacher, 'delete', { id: 'branch-free-makeup' })).toMatchObject({
			status: 403
		});
		expect(rows()).toEqual(before);
		expect(await act(teacher, 'create', { ...payload(), sessionTime: '' })).toMatchObject({
			success: true
		});
		const created = db
			.prepare("SELECT id FROM makeup_sessions WHERE description='fixture makeup'")
			.get();
		expect(await act(teacher, 'delete', { id: String(created!.id) })).toMatchObject({
			success: true
		});
		expect(rows()).toEqual(before);
	});
	it('rejects foreign and corrupt references without disclosing protected rows', async () => {
		const actor = await context();
		const before = rows();
		for (const id of [
			'foreign-enrollment',
			'enrollment-1',
			'missing',
			'inconsistent-student',
			'inconsistent-course',
			'bad-teacher-enrollment'
		]) {
			expect(await act(actor, 'create', payload(id))).toMatchObject({ status: 403 });
		}
		const missing = await act(actor, 'delete', { id: 'missing' });
		expect(missing).toMatchObject({ status: 404 });
		expect(await act(actor, 'delete', { id: 'foreign-makeup' })).toEqual(missing);
		for (const id of ['bad-student-makeup', 'bad-course-makeup', 'bad-teacher-makeup']) {
			expect(await act(actor, 'delete', { id })).toMatchObject({ status: 403 });
		}
		expect(rows()).toEqual(before);
	});
	it('rejects forged role or teacher, stale selection and revoked membership', async () => {
		const actor = await context();
		const before = rows();
		const parent = await context('branch-teachers', 'parent-kim');
		parent.academyMembership = { role: 'office', linkedTeacherId: null };
		const teacher = await context('branch-teachers', 'teacher-demo');
		teacher.academyMembership = { role: 'teacher', linkedTeacherId: 'branch-a' };
		for (const bad of [
			parent,
			teacher,
			{ ...actor, simulationAcademyId: 'other-teachers' },
			{ ...actor, simulationAcademyId: null }
		]) {
			await expect(list(bad)).rejects.toMatchObject({ status: 403 });
			expect(await act(bad, 'create', payload())).toMatchObject({ status: 403 });
			expect(await act(bad, 'delete', { id: 'branch-makeup' })).toMatchObject({ status: 403 });
		}
		db.prepare(
			"DELETE FROM memberships WHERE user_id='testuser' AND academy_id='branch-teachers'"
		).run();
		try {
			await expect(list(actor)).rejects.toMatchObject({ status: 403 });
			expect(await act(actor, 'create', payload())).toMatchObject({ status: 403 });
			expect(await act(actor, 'delete', { id: 'branch-makeup' })).toMatchObject({ status: 403 });
		} finally {
			db.exec(
				"INSERT INTO memberships(user_id,academy_id,role) VALUES ('testuser','branch-teachers','office')"
			);
		}
		expect(rows()).toEqual(before);
	});
	it('validates demo input independently of new tenant scope', async () => {
		const actor = await context('academy-demo');
		const before = rows();
		const invalidInputs: Array<Record<string, string>> = [
			{ sessionDate: '2026-02-30' },
			{ sessionTime: '24:00' },
			{ description: '' },
			{ description: 'x'.repeat(2001) },
			{ status: 'complete' },
			{ fee: '10000' }
		];
		for (const extra of invalidInputs) {
			expect
				.soft(
					await act(actor, 'create', {
						...payload('enrollment-1'),
						...extra
					})
				)
				.toMatchObject({ status: 400 });
		}
		const duplicate = new URLSearchParams(payload('enrollment-1'));
		duplicate.append('enrollmentId', 'foreign-enrollment');
		expect.soft(await act(actor, 'create', duplicate)).toMatchObject({ status: 400 });
		expect(rows()).toEqual(before);
	});
	it('rolls back failed writes and preserves related history', async () => {
		const actor = await context();
		const before = rows();
		const deps = related();
		db.exec(
			"CREATE TRIGGER r17_fail_insert BEFORE INSERT ON makeup_sessions WHEN NEW.description='fixture makeup' BEGIN SELECT RAISE(ABORT,'fixture failure'); END"
		);
		try {
			expect(await act(actor, 'create', payload())).toMatchObject({ status: 500 });
		} finally {
			db.exec('DROP TRIGGER r17_fail_insert');
		}
		db.exec(
			"CREATE TRIGGER r17_fail_delete BEFORE DELETE ON makeup_sessions WHEN OLD.id='branch-makeup' BEGIN SELECT RAISE(ABORT,'fixture failure'); END"
		);
		try {
			expect(await act(actor, 'delete', { id: 'branch-makeup' })).toMatchObject({ status: 500 });
		} finally {
			db.exec('DROP TRIGGER r17_fail_delete');
		}
		expect(rows()).toEqual(before);
		expect(related()).toEqual(deps);
	});
	it('admits only supported makeup route and nav for staff and teacher', async () => {
		for (const role of ['academy_admin', 'office', 'super_admin', 'teacher'] as const)
			expect(simulationRouteAllowed('branch-teachers', role, '/makeups')).toBe(true);
		expect(simulationRouteAllowed('branch-teachers', 'parent', '/makeups')).toBe(false);
		expect(simulationRouteAllowed('branch-teachers', 'office', '/makeups/[id]')).toBe(false);
		const actor = await context();
		const result = await layout({
			locals: actor,
			url: new URL('http://localhost/makeups')
		} as unknown as Parameters<typeof layout>[0]);
		expect(result?.navLinks?.some((link: { href: string }) => link.href === '/makeups')).toBe(true);
	});
});
