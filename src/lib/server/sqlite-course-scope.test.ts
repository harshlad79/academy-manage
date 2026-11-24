import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ensureSimulationSeed } from '$lib/simulation/sqlite';
import { resolveActiveAcademyContext, simulationRouteAllowed } from '$lib/server/active-academy';
import { load, actions } from '../../routes/courses/+page.server';
import { load as detail, actions as edits } from '../../routes/courses/[id]/edit/+page.server';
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
const dir = mkdtempSync(join(tmpdir(), 'academy-course-scope-'));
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
 INSERT INTO courses(id,academy_id,name,teacher_id) VALUES ('branch-course','branch-teachers','Branch course','branch-assigned'),('branch-free','branch-teachers','Branch free','branch-a'),('foreign-course','other-teachers','Foreign course','507f1f77bcf86cd799439099'),('branch-inconsistent','branch-teachers','Branch inconsistent','507f1f77bcf86cd799439099');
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
		url: new URL('http://localhost/courses?q=' + encodeURIComponent(q))
	} as Parameters<typeof load>[0]);
}
async function read(locals: App.Locals, id: string) {
	return detail({
		locals,
		params: { id },
		url: new URL('http://localhost/courses/' + id + '/edit')
	} as Parameters<typeof detail>[0]);
}
async function act(locals: App.Locals, name: string, fields: Record<string, string>, id?: string) {
	const event = {
		locals,
		params: { id },
		url: new URL('http://localhost/courses'),
		request: new Request('http://localhost/courses?/' + name, {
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
	return db.prepare('SELECT * FROM courses WHERE id=?').get(id);
}

function snapshot() {
	return [
		'courses',
		'teachers',
		'memberships',
		'enrollments',
		'attendance',
		'makeup_sessions',
		'invoices',
		'payments'
	].map((t) => db.prepare('SELECT * FROM ' + t + ' ORDER BY rowid').all());
}
describe('SQLite course directory tenant boundary', () => {
	it('scopes list, search, detail and teacher choices without disclosing inconsistent foreign assignment', async () => {
		const actor = await context();
		const result = await list(actor);
		expect(result?.courses.map((c: { id: string }) => c.id)).toEqual([
			'branch-course',
			'branch-free',
			'branch-inconsistent'
		]);
		expect(result?.teachers.map((t: { id: string }) => t.id)).toEqual([
			'branch-a',
			'branch-assigned',
			'branch-linked'
		]);
		expect(
			result?.courses.find((c: { id: string }) => c.id === 'branch-inconsistent')
		).toMatchObject({ teacherId: '', teacherName: '' });
		expect((await list(actor, 'Foreign'))?.courses).toEqual([]);
		expect(await read(actor, 'branch-course')).toMatchObject({
			course: { id: 'branch-course', teacherId: 'branch-assigned' }
		});
		expect(await read(actor, 'branch-inconsistent')).toMatchObject({ course: { teacherId: '' } });
		for (const id of ['foreign-course', 'course-1', 'missing'])
			await expect(read(actor, id)).rejects.toMatchObject({ status: 404 });
	});
	it('creates and changes same-tenant assignment, rejects foreign and missing IDs, deletes only free course', async () => {
		const actor = await context();
		const foreignBefore = row('foreign-course');
		expect(
			await act(actor, 'create', { name: 'New branch course', teacherId: 'branch-a' })
		).toMatchObject({ success: true });
		const created = db.prepare("SELECT * FROM courses WHERE name='New branch course'").get() as {
			id: string;
			academy_id: string;
			teacher_id: string;
		};
		expect(created).toMatchObject({ academy_id: 'branch-teachers', teacher_id: 'branch-a' });
		await expect(
			act(actor, 'update', { name: 'Edited course', teacherId: 'branch-linked' }, created.id)
		).rejects.toMatchObject({ status: 303 });
		expect(row(created.id)).toMatchObject({ name: 'Edited course', teacher_id: 'branch-linked' });
		const before = snapshot();
		for (const teacherId of [foreign, 'teacher-demo', 'missing']) {
			expect(await act(actor, 'create', { name: 'Forbidden', teacherId })).toMatchObject({
				status: 400
			});
			expect(
				await act(actor, 'update', { name: 'Forbidden', teacherId }, created.id)
			).toMatchObject({ status: 400 });
		}
		for (const id of ['foreign-course', 'course-1', 'missing']) {
			expect(
				await act(actor, 'update', { name: 'Forbidden', teacherId: 'branch-a' }, id)
			).toMatchObject({ status: 404 });
			expect(await act(actor, 'delete', { id })).toMatchObject({ status: 404 });
		}
		expect(snapshot()).toEqual(before);
		expect(await act(actor, 'delete', { id: created.id })).toMatchObject({ success: true });
		expect(row(created.id)).toBeUndefined();
		expect(row('foreign-course')).toEqual(foreignBefore);
	});
	it('preserves enrollment and downstream historical records, including inconsistent tenant references', async () => {
		const actor = await context();
		const before = snapshot();
		expect(await act(actor, 'delete', { id: 'branch-course' })).toMatchObject({ status: 400 });
		expect(snapshot()).toEqual(before);
		db.exec(
			"INSERT INTO enrollments(id,academy_id,student_id,course_id) VALUES ('foreign-ref','other-teachers','branch-student','branch-free')"
		);
		try {
			const withRef = snapshot();
			expect(await act(actor, 'delete', { id: 'branch-free' })).toMatchObject({ status: 400 });
			expect(snapshot()).toEqual(withRef);
		} finally {
			db.exec("DELETE FROM enrollments WHERE id='foreign-ref'");
		}
	});
	it('rejects forged roles, stale membership and forged payload fields without writes', async () => {
		const before = snapshot();
		for (const id of ['teacher-demo', 'parent-kim']) {
			const actor = await context('branch-teachers', id);
			actor.academyMembership = { role: 'academy_admin', linkedTeacherId: null };
			await expect(list(actor)).rejects.toMatchObject({ status: 403 });
			await expect(read(actor, 'branch-course')).rejects.toMatchObject({ status: 403 });
			expect(
				await act(actor, 'create', { name: 'Forbidden', teacherId: 'branch-a' })
			).toMatchObject({ status: 403 });
			expect(
				await act(actor, 'update', { name: 'Forbidden', teacherId: 'branch-a' }, 'branch-free')
			).toMatchObject({ status: 403 });
			expect(await act(actor, 'delete', { id: 'branch-free' })).toMatchObject({ status: 403 });
		}
		const actor = await context();
		for (const selection of [null, undefined, 'other-teachers']) {
			const invalid = { ...actor, simulationAcademyId: selection };
			await expect(list(invalid)).rejects.toMatchObject({ status: 403 });
			expect(
				await act(invalid, 'create', { name: 'Forbidden', teacherId: 'branch-a' })
			).toMatchObject({ status: 403 });
		}
		for (const field of ['academyId', 'role', 'studentId', 'schedule', 'courseId']) {
			expect(
				await act(actor, 'create', { name: 'Forbidden', teacherId: 'branch-a', [field]: foreign })
			).toMatchObject({ status: 400 });
			expect(
				await act(
					actor,
					'update',
					{ name: 'Forbidden', teacherId: 'branch-a', [field]: foreign },
					'branch-free'
				)
			).toMatchObject({ status: 400 });
			expect(await act(actor, 'delete', { id: 'branch-free', [field]: foreign })).toMatchObject({
				status: 400
			});
		}
		db.exec("DELETE FROM memberships WHERE user_id='testuser' AND academy_id='branch-teachers'");
		try {
			await expect(list(actor)).rejects.toMatchObject({ status: 403 });
			await expect(read(actor, 'branch-course')).rejects.toMatchObject({ status: 403 });
			expect(
				await act(actor, 'update', { name: 'Forbidden', teacherId: 'branch-a' }, 'branch-free')
			).toMatchObject({ status: 403 });
		} finally {
			db.exec(
				"INSERT INTO memberships(user_id,academy_id,role) VALUES ('testuser','branch-teachers','office')"
			);
		}
		expect(snapshot().filter((_, i) => i !== 2)).toEqual(before.filter((_, i) => i !== 2));
	});
	it('preserves demo CRUD and blocks deletion of a demo course referenced by a foreign enrollment', async () => {
		const demo = await context('academy-demo');
		expect(
			await act(demo, 'create', { name: 'Demo fixture course', teacherId: 'teacher-demo' })
		).toMatchObject({ success: true });
		const created = db
			.prepare("SELECT id,academy_id FROM courses WHERE name='Demo fixture course'")
			.get() as { id: string; academy_id: string };
		expect(created.academy_id).toBe('academy-demo');
		await expect(
			act(demo, 'update', { name: 'Demo edited', teacherId: 'teacher-demo' }, created.id)
		).rejects.toMatchObject({ status: 303 });
		db.prepare(
			"INSERT INTO enrollments(id,academy_id,student_id,course_id) VALUES ('demo-foreign-ref','other-teachers','branch-student',?)"
		).run(created.id);
		try {
			expect(await act(demo, 'delete', { id: created.id })).toMatchObject({ status: 400 });
			expect(row(created.id)).toBeDefined();
		} finally {
			db.exec("DELETE FROM enrollments WHERE id='demo-foreign-ref'");
		}
		expect(await act(demo, 'delete', { id: created.id })).toMatchObject({ success: true });
		expect(await act(demo, 'delete', { id: 'course-1' })).toMatchObject({ status: 400 });
	});
	it('admits only exact course directory routes and authorized menu', async () => {
		const actor = await context();
		for (const route of ['/courses', '/courses/[id]/edit']) {
			expect(simulationRouteAllowed('branch-teachers', 'office', route)).toBe(true);
			expect(simulationRouteAllowed('branch-teachers', 'teacher', route)).toBe(false);
		}
		for (const route of [
			'/courses/[id]',
			'/enrollments/[id]',
			'/attendance/[id]',
			'/makeup',
			'/settings/members'
		])
			expect(simulationRouteAllowed('branch-teachers', 'office', route)).toBe(false);
		const menu = await layout({
			locals: actor,
			url: new URL('http://localhost/courses')
		} as Parameters<typeof layout>[0]);
		expect(menu?.navLinks.some((l: { href: string }) => l.href === '/courses')).toBe(true);
	});
});
