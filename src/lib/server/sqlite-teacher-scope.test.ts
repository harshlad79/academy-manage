import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ensureSimulationSeed } from '$lib/simulation/sqlite';
import { resolveActiveAcademyContext, simulationRouteAllowed } from '$lib/server/active-academy';
import { load, actions } from '../../routes/teachers/+page.server';
import { load as detail, actions as edits } from '../../routes/teachers/[id]/edit/+page.server';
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
const dir = mkdtempSync(join(tmpdir(), 'academy-teacher-scope-'));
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
 INSERT INTO courses(id,academy_id,name,teacher_id) VALUES ('branch-course','branch-teachers','Branch course','branch-assigned');
 INSERT INTO enrollments(id,academy_id,student_id,course_id) VALUES ('branch-enrollment','branch-teachers','branch-student','branch-course');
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
async function list(locals: App.Locals, q = '') {
	return load({
		locals,
		url: new URL('http://localhost/teachers?q=' + encodeURIComponent(q))
	} as Parameters<typeof load>[0]);
}
async function read(locals: App.Locals, id: string) {
	return detail({
		locals,
		params: { id },
		url: new URL('http://localhost/teachers/' + id + '/edit')
	} as Parameters<typeof detail>[0]);
}
async function act(locals: App.Locals, name: string, fields: Record<string, string>, id?: string) {
	const event = {
		locals,
		params: { id },
		url: new URL('http://localhost/teachers'),
		request: new Request('http://localhost/teachers?/' + name, {
			method: 'POST',
			body: new URLSearchParams(fields)
		})
	};
	if (id === undefined) {
		const action = actions[name]!;
		return action(event as unknown as Parameters<typeof action>[0]);
	}
	const action = edits[name]!;
	return action(event as unknown as Parameters<typeof action>[0]);
}
function row(id: string) {
	return db.prepare('SELECT * FROM teachers WHERE id=?').get(id);
}

describe('SQLite teacher directory tenant boundary', () => {
	it('lists and searches the selected academy, loads its detail, admits exact directory routes', async () => {
		const actor = await context();
		expect((await list(actor))?.teachers.map((t: { id: string }) => t.id)).toEqual([
			'branch-a',
			'branch-assigned',
			'branch-linked'
		]);
		expect((await list(actor, 'Alpha'))?.teachers.map((t: { id: string }) => t.id)).toEqual([
			'branch-a'
		]);
		expect((await list(actor, 'Foreign'))?.teachers).toEqual([]);
		expect(await read(actor, 'branch-a')).toMatchObject({
			teacher: { id: 'branch-a', name: 'Branch Alpha', subject: 'Math' }
		});
		await expect(read(actor, foreign)).rejects.toMatchObject({ status: 404 });
		await expect(read(actor, 'missing')).rejects.toMatchObject({ status: 404 });
		for (const route of ['/teachers', '/teachers/[id]/edit']) {
			expect(simulationRouteAllowed('branch-teachers', 'office', route)).toBe(true);
			expect(simulationRouteAllowed('branch-teachers', 'teacher', route)).toBe(false);
		}
		for (const route of ['/teachers/[id]', '/courses/[id]', '/settings/members'])
			expect(simulationRouteAllowed('branch-teachers', 'office', route)).toBe(false);
		const menu = await layout({
			locals: actor,
			url: new URL('http://localhost/teachers')
		} as Parameters<typeof layout>[0]);
		expect(menu?.navLinks.some((l: { href: string }) => l.href === '/teachers')).toBe(true);
	});
	it('creates updates and deletes only selected teacher profiles without granting account membership', async () => {
		const actor = await context();
		const membershipBefore = db
			.prepare('SELECT * FROM memberships ORDER BY user_id,academy_id')
			.all();
		const usersBefore = db.prepare('SELECT * FROM users ORDER BY id').all();
		const foreignBefore = row(foreign);
		expect(
			await act(actor, 'create', { name: 'New branch teacher', subject: 'Math' })
		).toMatchObject({ success: true });
		const created = db
			.prepare("SELECT id,academy_id FROM teachers WHERE name='New branch teacher'")
			.get() as { id: string; academy_id: string };
		expect(created.academy_id).toBe('branch-teachers');
		await expect(
			act(actor, 'update', { name: 'Edited branch teacher', subject: 'English' }, created.id)
		).rejects.toMatchObject({ status: 303 });
		expect(row(created.id)).toMatchObject({ name: 'Edited branch teacher', subject: 'English' });
		for (const id of [foreign, 'missing', 'teacher-demo']) {
			expect(await act(actor, 'update', { name: 'Wrong' }, id)).toMatchObject({ status: 404 });
			expect(await act(actor, 'delete', { id })).toMatchObject({ status: 404 });
		}
		expect(await act(actor, 'delete', { id: created.id })).toMatchObject({ success: true });
		expect(row(created.id)).toBeUndefined();
		expect(row(foreign)).toEqual(foreignBefore);
		expect(db.prepare('SELECT * FROM memberships ORDER BY user_id,academy_id').all()).toEqual(
			membershipBefore
		);
		expect(db.prepare('SELECT * FROM users ORDER BY id').all()).toEqual(usersBefore);
	});
	it('blocks deletion of assigned or account-linked profiles, retaining all dependent records', async () => {
		const actor = await context();
		const before = [
			'teachers',
			'courses',
			'memberships',
			'enrollments',
			'attendance',
			'makeup_sessions',
			'invoices',
			'payments'
		].map((t) => db.prepare('SELECT * FROM ' + t + ' ORDER BY rowid').all());
		for (const id of ['branch-assigned', 'branch-linked'])
			expect(await act(actor, 'delete', { id })).toMatchObject({ status: 400 });
		expect(
			[
				'teachers',
				'courses',
				'memberships',
				'enrollments',
				'attendance',
				'makeup_sessions',
				'invoices',
				'payments'
			].map((t) => db.prepare('SELECT * FROM ' + t + ' ORDER BY rowid').all())
		).toEqual(before);
		// Legacy inconsistent reference must not be orphaned, either.
		db.exec(
			"INSERT INTO courses(id,academy_id,name,teacher_id) VALUES ('foreign-reference','other-teachers','Fixture inconsistent','branch-a')"
		);
		try {
			expect(await act(actor, 'delete', { id: 'branch-a' })).toMatchObject({ status: 400 });
		} finally {
			db.exec("DELETE FROM courses WHERE id='foreign-reference'");
		}
	});
	it('denies stale selection and forged role, rejects account and relationship payloads', async () => {
		for (const id of ['teacher-demo', 'parent-kim']) {
			const actor = await context('branch-teachers', id);
			actor.academyMembership = { role: 'academy_admin', linkedTeacherId: null };
			await expect(list(actor)).rejects.toMatchObject({ status: 403 });
			await expect(read(actor, 'branch-a')).rejects.toMatchObject({ status: 403 });
			expect(await act(actor, 'create', { name: 'Forbidden' })).toMatchObject({ status: 403 });
			expect(await act(actor, 'update', { name: 'Forbidden' }, 'branch-a')).toMatchObject({
				status: 403
			});
			expect(await act(actor, 'delete', { id: 'branch-a' })).toMatchObject({ status: 403 });
		}
		const actor = await context();
		for (const selection of [null, undefined, 'other-teachers']) {
			const invalid = { ...actor, simulationAcademyId: selection };
			await expect(list(invalid)).rejects.toMatchObject({ status: 403 });
			expect(await act(invalid, 'create', { name: 'Forbidden' })).toMatchObject({ status: 403 });
		}
		for (const field of [
			'academyId',
			'teacherId',
			'courseId',
			'role',
			'userId',
			'linkedTeacherId',
			'email'
		]) {
			expect(await act(actor, 'create', { name: 'Forbidden', [field]: foreign })).toMatchObject({
				status: 400
			});
			expect(
				await act(actor, 'update', { name: 'Forbidden', [field]: foreign }, 'branch-a')
			).toMatchObject({ status: 400 });
			expect(await act(actor, 'delete', { id: 'branch-a', [field]: foreign })).toMatchObject({
				status: 400
			});
		}
		db.exec("DELETE FROM memberships WHERE user_id='testuser' AND academy_id='branch-teachers'");
		try {
			await expect(list(actor)).rejects.toMatchObject({ status: 403 });
			await expect(read(actor, 'branch-a')).rejects.toMatchObject({ status: 403 });
			expect(await act(actor, 'update', { name: 'Forbidden' }, 'branch-a')).toMatchObject({
				status: 403
			});
		} finally {
			db.exec(
				"INSERT INTO memberships(user_id,academy_id,role) VALUES ('testuser','branch-teachers','office')"
			);
		}
		expect(db.prepare("SELECT count(*) AS n FROM teachers WHERE name='Forbidden'").get()).toEqual({
			n: 0
		});
	});
	it('preserves demo directory and blocks deletion of linked demo teacher', async () => {
		const demo = await context('academy-demo');
		expect((await list(demo))?.teachers.map((t: { id: string }) => t.id)).toEqual(['teacher-demo']);
		expect(await act(demo, 'create', { name: 'Demo fixture teacher' })).toMatchObject({
			success: true
		});
		const created = db
			.prepare("SELECT id,academy_id FROM teachers WHERE name='Demo fixture teacher'")
			.get() as { id: string; academy_id: string };
		expect(created.academy_id).toBe('academy-demo');
		await expect(
			act(demo, 'update', { name: 'Demo fixture edited' }, created.id)
		).rejects.toMatchObject({ status: 303 });
		expect(await act(demo, 'delete', { id: created.id })).toMatchObject({ success: true });
		expect(row(created.id)).toBeUndefined();
		expect(await act(demo, 'delete', { id: 'teacher-demo' })).toMatchObject({ status: 400 });
	});

	it('independently protects a demo profile linked only to an account membership', async () => {
		db.exec(
			"INSERT INTO teachers(id,academy_id,name) VALUES ('demo-linked-only','academy-demo','Fixture linked only'); INSERT INTO users(id,name,email) VALUES ('demo-linked-account','Fixture','linked@example.test'); INSERT INTO memberships(user_id,academy_id,role,linked_teacher_id) VALUES ('demo-linked-account','academy-demo','teacher','demo-linked-only')"
		);
		try {
			const demo = await context('academy-demo');
			expect(await act(demo, 'delete', { id: 'demo-linked-only' })).toMatchObject({ status: 400 });
			expect(row('demo-linked-only')).toBeDefined();
			expect(
				db
					.prepare("SELECT linked_teacher_id FROM memberships WHERE user_id='demo-linked-account'")
					.get()
			).toEqual({ linked_teacher_id: 'demo-linked-only' });
		} finally {
			db.exec(
				"DELETE FROM memberships WHERE user_id='demo-linked-account'; DELETE FROM users WHERE id='demo-linked-account'; DELETE FROM teachers WHERE id='demo-linked-only'"
			);
		}
	});
});
