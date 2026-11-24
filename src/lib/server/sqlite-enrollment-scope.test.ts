import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ensureSimulationSeed } from '$lib/simulation/sqlite';
import { resolveActiveAcademyContext, simulationRouteAllowed } from '$lib/server/active-academy';
import { load, actions } from '../../routes/enrollments/+page.server';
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
const dir = mkdtempSync(join(tmpdir(), 'academy-enrollment-scope-'));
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
 INSERT INTO students(id,academy_id,name) VALUES ('foreign-student','other-teachers','Foreign private student');
 INSERT INTO courses(id,academy_id,name,teacher_id) VALUES ('branch-course','branch-teachers','Branch course','branch-assigned'),('branch-free','branch-teachers','Branch free','branch-a'),('foreign-course','other-teachers','Foreign course','507f1f77bcf86cd799439099'),('branch-inconsistent','branch-teachers','Branch inconsistent','507f1f77bcf86cd799439099');
 INSERT INTO enrollments(id,academy_id,student_id,course_id) VALUES ('branch-enrollment','branch-teachers','branch-student','branch-course');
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

async function list(locals: App.Locals, studentId = '', courseId = '') {
	return load({
		locals,
		url: new URL('http://localhost/enrollments?' + new URLSearchParams({ studentId, courseId }))
	} as Parameters<typeof load>[0]);
}
async function act(locals: App.Locals, name: string, fields: Record<string, string>) {
	const action = actions[name]!;
	return action({
		locals,
		request: new Request('http://localhost/enrollments?/' + name, {
			method: 'POST',
			body: new URLSearchParams(fields)
		})
	} as unknown as Parameters<typeof action>[0]);
}
function snapshot() {
	return [
		'students',
		'courses',
		'teachers',
		'enrollments',
		'attendance',
		'makeup_sessions',
		'invoices',
		'payments',
		'leads'
	].map((t) => db.prepare('SELECT * FROM ' + t + ' ORDER BY rowid').all());
}
describe('SQLite enrollment directory tenant boundary', () => {
	it('scopes list, filters and pickers and hides inconsistent cross-tenant relations', async () => {
		const actor = await context();
		const result = await list(actor);
		expect(result?.students.map((r: { id: string }) => r.id)).toEqual(['branch-student']);
		expect(result?.courses.map((r: { id: string }) => r.id)).toEqual([
			'branch-course',
			'branch-free',
			'branch-inconsistent'
		]);
		expect(result?.enrollments.map((r: { id: string }) => r.id)).toEqual(['branch-enrollment']);
		expect((await list(actor, 'branch-student', 'branch-course'))?.enrollments).toHaveLength(1);
		for (const [student, course] of [
			['foreign-student', ''],
			['', 'foreign-course'],
			['missing', ''],
			['', 'missing']
		])
			expect((await list(actor, student, course))?.enrollments).toEqual([]);
	});
	it('creates same-tenant enrollment once, rejects duplicate and foreign IDs without financial side effects, deletes only free enrollment', async () => {
		const actor = await context();
		const before = snapshot();
		const payload = { studentId: 'branch-student', courseId: 'branch-free' };
		expect(await act(actor, 'create', payload)).toMatchObject({ success: true });
		const created = db
			.prepare(
				"SELECT * FROM enrollments WHERE student_id='branch-student' AND course_id='branch-free'"
			)
			.get() as { id: string; academy_id: string };
		expect(created.academy_id).toBe('branch-teachers');
		const added = snapshot();
		expect(await act(actor, 'create', payload)).toMatchObject({ status: 400 });
		for (const studentId of ['foreign-student', 'student-1', 'missing'])
			expect(await act(actor, 'create', { ...payload, studentId })).toMatchObject({ status: 400 });
		for (const courseId of ['foreign-course', 'course-1', 'missing'])
			expect(await act(actor, 'create', { ...payload, courseId })).toMatchObject({ status: 400 });
		for (const id of [
			'foreign-enrollment',
			'enrollment-1',
			'missing',
			'inconsistent-student',
			'inconsistent-course'
		])
			expect(await act(actor, 'delete', { id })).toMatchObject({ status: 404 });
		expect(snapshot()).toEqual(added);
		expect(await act(actor, 'delete', { id: created.id })).toMatchObject({ success: true });
		expect(snapshot()).toEqual(before);
	});
	it('preserves history with independent attendance, makeup and foreign invoice references', async () => {
		const actor = await context();
		const demo = await context('academy-demo');
		const base = snapshot();
		expect(await act(demo, 'delete', { id: 'enrollment-1' })).toMatchObject({ status: 400 });
		expect(await act(actor, 'delete', { id: 'branch-enrollment' })).toMatchObject({ status: 400 });
		expect(snapshot()).toEqual(base);
		expect(
			await act(actor, 'create', { studentId: 'branch-student', courseId: 'branch-free' })
		).toMatchObject({ success: true });
		const id = (
			db
				.prepare(
					"SELECT id FROM enrollments WHERE student_id='branch-student' AND course_id='branch-free'"
				)
				.get() as { id: string }
		).id;
		db.prepare(
			"INSERT INTO attendance(enrollment_id,session_date,status) VALUES (?,'2026-01-01','present')"
		).run(id);
		let before = snapshot();
		expect(await act(actor, 'delete', { id })).toMatchObject({ status: 400 });
		expect(snapshot()).toEqual(before);
		db.prepare('DELETE FROM attendance WHERE enrollment_id=?').run(id);
		db.prepare(
			"INSERT INTO makeup_sessions(id,enrollment_id,session_date,description) VALUES ('isolated-makeup',?,'2026-01-02','fixture')"
		).run(id);
		before = snapshot();
		expect(await act(actor, 'delete', { id })).toMatchObject({ status: 400 });
		expect(snapshot()).toEqual(before);
		db.exec("DELETE FROM makeup_sessions WHERE id='isolated-makeup'");
		db.prepare(
			"INSERT INTO invoices(id,academy_id,enrollment_id,student_id,amount_krw,status) VALUES ('foreign-reference','other-teachers',?,'foreign-student',100,'open')"
		).run(id);
		before = snapshot();
		expect(await act(actor, 'delete', { id })).toMatchObject({ status: 400 });
		expect(snapshot()).toEqual(before);
		db.exec("DELETE FROM invoices WHERE id='foreign-reference'");
		expect(await act(actor, 'delete', { id })).toMatchObject({ success: true });
		expect(snapshot()).toEqual(base);
	});
	it('denies forged roles, missing/stale selection and unexpected fields without writes', async () => {
		const before = snapshot();
		const payload = { studentId: 'branch-student', courseId: 'branch-free' };
		for (const id of ['teacher-demo', 'parent-kim']) {
			const actor = await context('branch-teachers', id);
			actor.academyMembership = { role: 'academy_admin', linkedTeacherId: null };
			await expect(list(actor)).rejects.toMatchObject({ status: 403 });
			expect(await act(actor, 'create', payload)).toMatchObject({ status: 403 });
			expect(await act(actor, 'delete', { id: 'branch-enrollment' })).toMatchObject({
				status: 403
			});
		}
		const actor = await context();
		for (const selection of [null, undefined, 'other-teachers']) {
			const invalid = { ...actor, simulationAcademyId: selection };
			await expect(list(invalid)).rejects.toMatchObject({ status: 403 });
			expect(await act(invalid, 'create', payload)).toMatchObject({ status: 403 });
		}
		for (const field of ['academyId', 'role', 'amountKrw', 'status', 'teacherId']) {
			expect(await act(actor, 'create', { ...payload, [field]: foreign })).toMatchObject({
				status: 400
			});
			expect(
				await act(actor, 'delete', { id: 'branch-enrollment', [field]: foreign })
			).toMatchObject({ status: 400 });
		}
		db.exec("DELETE FROM memberships WHERE user_id='testuser' AND academy_id='branch-teachers'");
		try {
			await expect(list(actor)).rejects.toMatchObject({ status: 403 });
			expect(await act(actor, 'create', payload)).toMatchObject({ status: 403 });
			expect(await act(actor, 'delete', { id: 'branch-enrollment' })).toMatchObject({
				status: 403
			});
		} finally {
			db.exec(
				"INSERT INTO memberships(user_id,academy_id,role) VALUES ('testuser','branch-teachers','office')"
			);
		}
		expect(snapshot()).toEqual(before);
	});
	it('retains demo registration and duplicate behavior', async () => {
		const demo = await context('academy-demo');
		expect((await list(demo))?.enrollments.map((r: { id: string }) => r.id)).toEqual([
			'enrollment-1'
		]);
		expect(
			await act(demo, 'create', { studentId: 'student-1', courseId: 'course-1' })
		).toMatchObject({ status: 400 });
		db.exec(
			"INSERT INTO courses(id,academy_id,name,teacher_id) VALUES ('demo-r15-course','academy-demo','Fixture course','teacher-demo')"
		);
		try {
			const payload = { studentId: 'student-1', courseId: 'demo-r15-course' };
			expect(await act(demo, 'create', payload)).toMatchObject({ success: true });
			expect(await act(demo, 'create', payload)).toMatchObject({ status: 400 });
			const id = (
				db.prepare("SELECT id FROM enrollments WHERE course_id='demo-r15-course'").get() as {
					id: string;
				}
			).id;
			expect(await act(demo, 'delete', { id })).toMatchObject({ success: true });
		} finally {
			db.exec("DELETE FROM courses WHERE id='demo-r15-course'");
		}
	});
	it('admits exact enrollment route and keeps unsupported routes closed', async () => {
		const actor = await context();
		expect(simulationRouteAllowed('branch-teachers', 'office', '/enrollments')).toBe(true);
		expect(simulationRouteAllowed('branch-teachers', 'teacher', '/enrollments')).toBe(false);
		for (const route of [
			'/enrollments/[id]',
			'/attendance/[id]',
			'/makeups/[id]',
			'/settings/members',
			'/p'
		])
			expect(simulationRouteAllowed('branch-teachers', 'office', route)).toBe(false);
		const menu = await layout({
			locals: actor,
			url: new URL('http://localhost/enrollments')
		} as Parameters<typeof layout>[0]);
		expect(menu?.navLinks.some((l: { href: string }) => l.href === '/enrollments')).toBe(true);
	});
});
