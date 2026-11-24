import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ensureSimulationSeed } from '$lib/simulation/sqlite';
import { resolveActiveAcademyContext, simulationRouteAllowed } from '$lib/server/active-academy';
import { load, actions } from '../../routes/students/+page.server';
import { load as detail, actions as edits } from '../../routes/students/[id]/edit/+page.server';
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
const dir = mkdtempSync(join(tmpdir(), 'academy-student-scope-'));
const path = join(dir, 'fixture.sqlite');
const original = process.env.SIMULATION_DB_PATH;
let db: DatabaseSync;
const foreign = '507f1f77bcf86cd799439099';
beforeAll(() => {
	process.env.SIMULATION_DB_PATH = path;
	ensureSimulationSeed();
	db = new DatabaseSync(path);
	db.exec(`
 INSERT INTO academies(id,name,status) VALUES ('branch-students','Branch students','active'),('other-students','Other students','active');
 INSERT INTO memberships(user_id,academy_id,role) VALUES ('testuser','branch-students','office'),('teacher-demo','branch-students','teacher'),('parent-kim','branch-students','parent');
 INSERT INTO students(id,academy_id,name,grade,guardian_name,guardian_phone) VALUES
 ('branch-a','branch-students','Branch Alpha','중1','Fixture guardian','01000000000'),
 ('branch-enrolled','branch-students','Branch enrolled',NULL,NULL,NULL),
 ('branch-invoiced','branch-students','Branch invoiced',NULL,NULL,NULL),
 ('branch-lead','branch-students','Branch lead',NULL,NULL,NULL),
 ('${foreign}','other-students','Foreign private','고3','Foreign guardian','01011111111');
 INSERT INTO courses(id,academy_id,name) VALUES ('branch-course','branch-students','Branch course');
 INSERT INTO enrollments(id,academy_id,student_id,course_id) VALUES ('branch-enrollment','branch-students','branch-enrolled','branch-course');
 INSERT INTO attendance(enrollment_id,session_date,status) VALUES ('branch-enrollment','2026-01-01','present');
 INSERT INTO makeup_sessions(id,enrollment_id,session_date,description) VALUES ('branch-makeup','branch-enrollment','2026-01-02','fixture');
 INSERT INTO invoices(id,academy_id,student_id,amount_krw,status) VALUES ('branch-invoice','branch-students','branch-invoiced',10000,'paid');
 INSERT INTO payments(id,academy_id,invoice_id,amount_krw,paid_at,method,recorded_by_user_id) VALUES ('branch-receipt','branch-students','branch-invoice',10000,'2026-01-01','manual','testuser');
 INSERT INTO leads(id,academy_id,student_name,guardian_name,phone,source,status,student_id,created_at) VALUES ('branch-lead-ref','branch-students','Fixture','Guardian','01000000000','manual','converted','branch-lead','2026-01-01');
 `);
});
afterAll(() => {
	db?.close();
	if (original === undefined) delete process.env.SIMULATION_DB_PATH;
	else process.env.SIMULATION_DB_PATH = original;
	rmSync(dir, { recursive: true, force: true });
});
async function context(academy = 'branch-students', id = 'testuser'): Promise<App.Locals> {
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
		url: new URL('http://localhost/students?q=' + encodeURIComponent(q))
	} as Parameters<typeof load>[0]);
}
async function read(locals: App.Locals, id: string) {
	return detail({
		locals,
		params: { id },
		url: new URL('http://localhost/students/' + id + '/edit')
	} as Parameters<typeof detail>[0]);
}
async function act(locals: App.Locals, name: string, fields: Record<string, string>, id?: string) {
	const event = {
		locals,
		params: { id },
		url: new URL('http://localhost/students'),
		request: new Request('http://localhost/students?/' + name, {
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
	return db.prepare('SELECT * FROM students WHERE id=?').get(id);
}
describe('SQLite student tenant boundary', () => {
	it('lists/searches and loads only selected academy and enables only exact proven routes', async () => {
		const actor = await context();
		expect((await list(actor))?.students.map((s: { id: string }) => s.id)).toEqual([
			'branch-a',
			'branch-enrolled',
			'branch-invoiced',
			'branch-lead'
		]);
		expect((await list(actor, 'Alpha'))?.students.map((s: { id: string }) => s.id)).toEqual([
			'branch-a'
		]);
		expect((await list(actor, 'Foreign'))?.students).toEqual([]);
		expect(await read(actor, 'branch-a')).toMatchObject({
			academyName: 'Branch students',
			student: { name: 'Branch Alpha', guardianName: 'Fixture guardian' },
			parentManagementSupported: false
		});
		await expect(read(actor, foreign)).rejects.toMatchObject({ status: 404 });
		expect(simulationRouteAllowed('branch-students', 'office', '/students')).toBe(true);
		expect(simulationRouteAllowed('branch-students', 'office', '/students/[id]/edit')).toBe(true);
		expect(simulationRouteAllowed('branch-students', 'office', '/students/[id]')).toBe(false);
		expect(simulationRouteAllowed('branch-students', 'office', '/courses/[id]')).toBe(false);
		expect(simulationRouteAllowed('branch-students', 'teacher', '/students')).toBe(false);
		const menu = await layout({
			locals: actor,
			url: new URL('http://localhost/students')
		} as Parameters<typeof layout>[0]);
		expect(menu?.navLinks.some((l: { href: string }) => l.href === '/students')).toBe(true);
	});
	it('creates, updates and deletes within selection; rejects foreign and missing targets', async () => {
		const actor = await context();
		const originalForeign = row(foreign);
		expect(await act(actor, 'create', { name: 'New branch', grade: '고1' })).toMatchObject({
			success: true
		});
		const created = db
			.prepare("SELECT id,academy_id FROM students WHERE name='New branch'")
			.get() as { id: string; academy_id: string };
		expect(created.academy_id).toBe('branch-students');
		await expect(
			act(
				actor,
				'update',
				{
					name: 'Edited branch',
					grade: '고2',
					guardianName: 'New guardian',
					guardianPhone: '01012345678'
				},
				created.id
			)
		).rejects.toMatchObject({ status: 303 });
		expect(row(created.id)).toMatchObject({
			name: 'Edited branch',
			grade: '고2',
			guardian_name: 'New guardian',
			guardian_phone: '01012345678'
		});
		for (const id of [foreign, 'missing', 'student-1']) {
			expect(await act(actor, 'update', { name: 'Wrong' }, id)).toMatchObject({ status: 404 });
			expect(await act(actor, 'delete', { id })).toMatchObject({ status: 404 });
		}
		expect(row(foreign)).toEqual(originalForeign);
		expect(await act(actor, 'delete', { id: created.id })).toMatchObject({ success: true });
		expect(row(created.id)).toBeUndefined();
	});
	it('preserves all dependent records and rejects unsupported linked-parent actions', async () => {
		const actor = await context();
		for (const id of ['branch-enrolled', 'branch-invoiced', 'branch-lead']) {
			const before = row(id);
			expect(await act(actor, 'delete', { id })).toMatchObject({ status: 400 });
			expect(row(id)).toEqual(before);
		}
		for (const action of [
			'createParentSmsInvite',
			'resendParentSmsInvite',
			'linkParent',
			'unlinkParent'
		]) {
			expect(
				await act(
					actor,
					action,
					{ parentUserId: 'parent-kim', phone: '01000000000', inviteId: foreign },
					foreign
				)
			).toMatchObject({ status: 403 });
		}
		expect(db.prepare('SELECT count(*) AS n FROM payments').get()).toEqual({ n: 1 });
		expect(db.prepare('SELECT count(*) AS n FROM attendance').get()).toEqual({ n: 1 });
		expect(db.prepare('SELECT count(*) AS n FROM makeup_sessions').get()).toEqual({ n: 1 });
	});
	it('revalidates persisted role and revoked selection even with forged/stale locals', async () => {
		for (const id of ['teacher-demo', 'parent-kim']) {
			const actor = await context('branch-students', id);
			actor.academyMembership = { role: 'academy_admin', linkedTeacherId: null };
			await expect(list(actor)).rejects.toMatchObject({ status: 403 });
			expect(await act(actor, 'create', { name: 'Forbidden' })).toMatchObject({ status: 403 });
			expect(await act(actor, 'delete', { id: 'branch-a' })).toMatchObject({ status: 403 });
		}
		const stale = await context();
		db.exec("DELETE FROM memberships WHERE user_id='testuser' AND academy_id='branch-students'");
		try {
			await expect(list(stale)).rejects.toMatchObject({ status: 403 });
			await expect(read(stale, 'branch-a')).rejects.toMatchObject({ status: 403 });
			expect(await act(stale, 'update', { name: 'Forbidden' }, 'branch-a')).toMatchObject({
				status: 403
			});
		} finally {
			db.exec(
				"INSERT INTO memberships(user_id,academy_id,role) VALUES ('testuser','branch-students','office')"
			);
		}
		expect(db.prepare("SELECT count(*) AS n FROM students WHERE name='Forbidden'").get()).toEqual({
			n: 0
		});
	});
	it('rejects forged relation fields and missing selection; retains default demo CRUD', async () => {
		const actor = await context();
		const before = row('branch-a');
		for (const field of [
			'academyId',
			'studentId',
			'courseId',
			'enrollmentId',
			'parentUserId',
			'guardianId'
		]) {
			expect(
				await act(actor, 'create', { name: 'Forbidden related', [field]: foreign })
			).toMatchObject({ status: 400 });
			expect(
				await act(actor, 'update', { name: 'Forbidden related', [field]: foreign }, 'branch-a')
			).toMatchObject({ status: 400 });
			expect(await act(actor, 'delete', { id: 'branch-a', [field]: foreign })).toMatchObject({
				status: 400
			});
		}
		expect(row('branch-a')).toEqual(before);
		expect(
			db.prepare("SELECT count(*) AS n FROM students WHERE name='Forbidden related'").get()
		).toEqual({ n: 0 });
		for (const selection of [null, undefined, 'other-students']) {
			const invalid = { ...actor, simulationAcademyId: selection };
			await expect(list(invalid)).rejects.toMatchObject({ status: 403 });
			expect(await act(invalid, 'create', { name: 'Forbidden' })).toMatchObject({ status: 403 });
		}
		const demo = await context('academy-demo');
		expect((await list(demo))?.students.map((s: { id: string }) => s.id).sort()).toEqual([
			'student-1',
			'student-2'
		]);
		expect(await act(demo, 'create', { name: 'Demo fixture new' })).toMatchObject({
			success: true
		});
		const created = db
			.prepare("SELECT id,academy_id FROM students WHERE name='Demo fixture new'")
			.get() as { id: string; academy_id: string };
		expect(created.academy_id).toBe('academy-demo');
		await expect(
			act(demo, 'update', { name: 'Demo fixture edit' }, created.id)
		).rejects.toMatchObject({ status: 303 });
		expect(await act(demo, 'delete', { id: created.id })).toMatchObject({ success: true });
		expect(row(created.id)).toBeUndefined();
		expect(await act(demo, 'delete', { id: 'student-1' })).toMatchObject({ status: 400 });
	});
});
