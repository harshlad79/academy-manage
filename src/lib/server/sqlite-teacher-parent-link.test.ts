import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ensureSimulationSeed } from '$lib/simulation/sqlite';
import { resolveActiveAcademyContext, simulationRouteAllowed } from '$lib/server/active-academy';
import { load, actions } from '../../routes/attendance/parent-links/[id]/+page.server';
import { load as studentDetail } from '../../routes/students/[id]/edit/+page.server';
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
const dir = mkdtempSync(join(tmpdir(), 'academy-teacher-parent-'));
const path = join(dir, 'fixture.sqlite');
const original = process.env.SIMULATION_DB_PATH;
let db: DatabaseSync;
beforeAll(() => {
	process.env.SIMULATION_DB_PATH = path;
	ensureSimulationSeed();
	db = new DatabaseSync(path);
	db.exec(`
 INSERT INTO academies(id,name,status) VALUES ('r21-a','R21 A','active'),('r21-b','R21 B','active');
 INSERT INTO users(id,name,email) VALUES ('r21-other-teacher','Other teacher','other@example.test'),('r21-other-parent','Other parent','parent@example.test'),('r21-foreign-parent','Foreign parent','foreign@example.test');
 INSERT INTO teachers(id,academy_id,name) VALUES ('r21-t','r21-a','Assigned'),('r21-u','r21-a','Unassigned'),('r21-v','r21-b','Foreign');
 INSERT INTO memberships(user_id,academy_id,role,linked_teacher_id) VALUES ('teacher-demo','r21-a','teacher','r21-t'),('r21-other-teacher','r21-a','teacher','r21-u'),('teacher-demo','r21-b','teacher','r21-v'),('testuser','r21-a','office',NULL),('parent-kim','r21-a','parent',NULL),('r21-other-parent','r21-a','parent',NULL),('r21-foreign-parent','r21-b','parent',NULL),('r21-missing-user','r21-a','parent',NULL);
 INSERT INTO students(id,academy_id,name,guardian_name,guardian_phone) VALUES ('r21-child','r21-a','Assigned child','Private guardian','01000000000'),('r21-child2','r21-a','Second assigned',NULL,NULL),('r21-unassigned','r21-a','Unassigned child',NULL,NULL),('r21-foreign','r21-b','Foreign child',NULL,NULL);
 INSERT INTO courses(id,academy_id,name,teacher_id) VALUES ('r21-c','r21-a','Assigned course','r21-t'),('r21-d','r21-a','Unassigned course','r21-u'),('r21-f','r21-b','Foreign course','r21-v'),('r21-corrupt-course','r21-a','Corrupt course','r21-v');
 INSERT INTO enrollments(id,academy_id,student_id,course_id) VALUES ('r21-e','r21-a','r21-child','r21-c'),('r21-e2','r21-a','r21-child2','r21-c'),('r21-x','r21-a','r21-unassigned','r21-d'),('r21-y','r21-b','r21-foreign','r21-f'),('r21-bad-student','r21-a','r21-foreign','r21-c'),('r21-bad-course','r21-a','r21-child','r21-f'),('r21-bad-teacher','r21-a','r21-child','r21-corrupt-course');
 INSERT INTO parent_student_links(academy_id,parent_user_id,student_id) VALUES ('r21-a','r21-other-parent','r21-child2'),('r21-b','r21-foreign-parent','r21-foreign');
 `);
});
afterAll(() => {
	db?.close();
	if (original === undefined) delete process.env.SIMULATION_DB_PATH;
	else process.env.SIMULATION_DB_PATH = original;
	rmSync(dir, { recursive: true, force: true });
});
async function context(academy = 'r21-a', id = 'teacher-demo'): Promise<App.Locals> {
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
async function read(locals: App.Locals, id = 'r21-e') {
	return load({ locals, params: { id }, setHeaders: vi.fn() } as unknown as Parameters<
		typeof load
	>[0]);
}
async function act(
	locals: App.Locals,
	id = 'r21-e',
	fields: Record<string, string> | URLSearchParams = { parentUserId: 'parent-kim' }
) {
	const event = {
		locals,
		params: { id },
		request: new Request('http://localhost/attendance/parent-links/' + id + '?/linkParent', {
			method: 'POST',
			body: new URLSearchParams(fields)
		})
	};
	return actions.linkParent(event as unknown as Parameters<typeof actions.linkParent>[0]);
}
function links() {
	return db
		.prepare('SELECT * FROM parent_student_links ORDER BY academy_id,parent_user_id,student_id')
		.all();
}
function protectedRows() {
	return Object.fromEntries(
		[
			'students',
			'teachers',
			'courses',
			'enrollments',
			'users',
			'memberships',
			'invoices',
			'payments',
			'attendance',
			'makeup_sessions'
		].map((t) => [t, db.prepare('SELECT * FROM ' + t + ' ORDER BY rowid').all()])
	);
}
describe('teacher assigned roster parent designation', () => {
	it('reads only assigned enrollment and minimal same-tenant existing account IDs', async () => {
		const actor = await context();
		const data = await read(actor);
		expect(data).toMatchObject({
			studentName: 'Assigned child',
			courseName: 'Assigned course',
			linkedParents: [],
			candidateParents: [{ parentUserId: 'parent-kim' }, { parentUserId: 'r21-other-parent' }]
		});
		expect(JSON.stringify(data)).not.toMatch(
			/Private guardian|01000000000|Foreign|Unassigned|example.test/
		);
		expect(await read(actor, 'r21-e2')).toMatchObject({
			linkedParents: [{ parentUserId: 'r21-other-parent' }],
			candidateParents: [{ parentUserId: 'parent-kim' }]
		});
		expect(await read(await context('r21-b'), 'r21-y')).toMatchObject({
			studentName: 'Foreign child',
			linkedParents: [{ parentUserId: 'r21-foreign-parent' }],
			candidateParents: []
		});
	});
	it('designates an existing parent only, rejects duplicate and leaves unrelated data intact', async () => {
		const actor = await context();
		const before = protectedRows();
		const originalLinks = links();
		expect(await act(actor)).toMatchObject({ success: true });
		expect(await read(actor)).toMatchObject({
			linkedParents: [{ parentUserId: 'parent-kim' }],
			candidateParents: [{ parentUserId: 'r21-other-parent' }]
		});
		expect(await act(actor)).toMatchObject({ status: 409 });
		expect(links()).toEqual(expect.arrayContaining(originalLinks));
		expect(links()).toHaveLength(originalLinks.length + 1);
		expect(protectedRows()).toEqual(before);
		expect(Object.keys(actions)).toEqual(['linkParent']);
	});
	it('rejects unassigned, foreign, unknown and corrupt references without disclosure or writes', async () => {
		const actor = await context();
		const before = links();
		for (const id of [
			'r21-x',
			'r21-y',
			'r21-bad-student',
			'r21-bad-course',
			'r21-bad-teacher',
			'missing',
			'enrollment-1'
		]) {
			await expect(read(actor, id)).rejects.toMatchObject({ status: 403 });
			expect(await act(actor, id)).toMatchObject({ status: 403 });
		}
		for (const parentUserId of [
			'r21-foreign-parent',
			'r21-missing-user',
			'missing',
			'testuser',
			'teacher-demo'
		]) {
			expect(await act(actor, 'r21-e', { parentUserId })).toMatchObject({ status: 403 });
		}
		expect(links()).toEqual(before);
	});
	it('rechecks actual membership, linked teacher, reassignment and enrollment removal', async () => {
		const actor = await context();
		const before = links();
		for (const other of [
			await context('r21-a', 'r21-other-teacher'),
			await context('r21-a', 'testuser'),
			await context('r21-a', 'parent-kim'),
			await context('missing')
		]) {
			await expect(read(other)).rejects.toMatchObject({ status: 403 });
			expect(await act(other)).toMatchObject({ status: 403 });
		}
		const forged = {
			...actor,
			academyMembership: { role: 'teacher' as const, linkedTeacherId: 'r21-u' }
		};
		await expect(read(forged, 'r21-x')).rejects.toMatchObject({ status: 403 });
		expect(await act(forged, 'r21-x')).toMatchObject({ status: 403 });
		for (const [change, restore] of [
			[
				"UPDATE courses SET teacher_id='r21-u' WHERE id='r21-c'",
				"UPDATE courses SET teacher_id='r21-t' WHERE id='r21-c'"
			],
			[
				"UPDATE memberships SET linked_teacher_id='r21-u' WHERE user_id='teacher-demo' AND academy_id='r21-a'",
				"UPDATE memberships SET linked_teacher_id='r21-t' WHERE user_id='teacher-demo' AND academy_id='r21-a'"
			],
			[
				"UPDATE memberships SET role='office' WHERE user_id='teacher-demo' AND academy_id='r21-a'",
				"UPDATE memberships SET role='teacher' WHERE user_id='teacher-demo' AND academy_id='r21-a'"
			],
			[
				"DELETE FROM memberships WHERE user_id='teacher-demo' AND academy_id='r21-a'",
				"INSERT INTO memberships(user_id,academy_id,role,linked_teacher_id) VALUES ('teacher-demo','r21-a','teacher','r21-t')"
			],
			[
				"DELETE FROM enrollments WHERE id='r21-e'",
				"INSERT INTO enrollments VALUES ('r21-e','r21-a','r21-child','r21-c')"
			]
		]) {
			db.exec(change);
			try {
				await expect(read(actor)).rejects.toMatchObject({ status: 403 });
				expect(await act(actor)).toMatchObject({ status: 403 });
			} finally {
				db.exec(restore);
			}
		}
		expect(links()).toEqual(before);
	});
	it('rejects forged form fields, preserves directory gate and exact route admission', async () => {
		const actor = await context();
		const before = links();
		expect(
			await act(actor, 'r21-e', { parentUserId: 'r21-other-parent', studentId: 'r21-unassigned' })
		).toMatchObject({ status: 400 });
		expect(
			await act(
				actor,
				'r21-e',
				new URLSearchParams([
					['parentUserId', 'parent-kim'],
					['parentUserId', 'r21-other-parent']
				])
			)
		).toMatchObject({ status: 400 });
		await expect(
			studentDetail({
				locals: actor,
				params: { id: 'r21-child' },
				url: new URL('http://localhost/students/r21-child/edit')
			} as Parameters<typeof studentDetail>[0])
		).rejects.toMatchObject({ status: 403 });
		expect(simulationRouteAllowed('r21-a', 'teacher', '/attendance/parent-links/[id]')).toBe(true);
		expect(simulationRouteAllowed('academy-demo', 'office', '/attendance/parent-links/[id]')).toBe(
			false
		);
		expect(simulationRouteAllowed('r21-a', 'teacher', '/students/[id]/edit')).toBe(false);
		expect(links()).toEqual(before);
	});
});
