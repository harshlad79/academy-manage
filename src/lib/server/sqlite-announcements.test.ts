import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ensureSimulationSeed } from '$lib/simulation/sqlite';
import { resolveActiveAcademyContext, simulationRouteAllowed } from '$lib/server/active-academy';
import { load, actions } from '../../routes/communications/+page.server';
import { load as portal } from '../../routes/p/+page.server';
vi.mock('$lib/server/simulation-mode', () => ({ isSqliteSimulationMode: () => true }));
vi.mock('$lib/server/db', () => ({
	default: () => {
		throw Error('Mongo forbidden');
	}
}));
vi.mock('$lib/server/academy-scope', () => ({
	withAcademyScope: () => {
		throw Error('Mongo forbidden');
	}
}));
const dir = mkdtempSync(join(tmpdir(), 'academy-r24-'));
const path = join(dir, 'fixture.sqlite');
const original = process.env.SIMULATION_DB_PATH;
let db: DatabaseSync;
beforeAll(() => {
	process.env.SIMULATION_DB_PATH = path;
	ensureSimulationSeed();
	db = new DatabaseSync(path);
	db.exec(`
 INSERT INTO academies(id,name,status) VALUES ('r24-a','A','active'),('r24-b','B','active');
 INSERT INTO users(id,name,email) VALUES ('r24-office','Office','office@example.test'),('r24-parent','Parent','p@example.test'),('r24-other','Other','o@example.test'),('r24-empty','Empty','e@example.test');
 INSERT INTO memberships(user_id,academy_id,role,linked_teacher_id) VALUES ('testuser','r24-a','academy_admin',NULL),('testuser','r24-b','academy_admin',NULL),('r24-office','r24-a','office',NULL),('r24-parent','r24-a','parent',NULL),('r24-parent','r24-b','parent',NULL),('r24-other','r24-a','parent',NULL),('r24-empty','r24-a','parent',NULL),('teacher-demo','r24-a','teacher','teacher-demo'),('superadmin','r24-a','super_admin',NULL);
 INSERT INTO academy_flags VALUES ('r24-a',0,1,1),('r24-b',0,1,1);
 INSERT INTO students(id,academy_id,name) VALUES ('r24-s1','r24-a','One'),('r24-s2','r24-a','Two'),('r24-s3','r24-a','Unlinked'),('r24-sb','r24-b','Foreign');
 INSERT INTO courses(id,academy_id,name) VALUES ('r24-c1','r24-a','Class One'),('r24-c2','r24-a','Class Two'),('r24-cb','r24-b','Foreign Class');
 INSERT INTO enrollments VALUES ('r24-e1','r24-a','r24-s1','r24-c1'),('r24-e2','r24-a','r24-s2','r24-c2'),('r24-eb','r24-b','r24-sb','r24-cb'),('r24-corrupt','r24-a','r24-s2','r24-cb');
 INSERT INTO parent_student_links VALUES ('r24-a','r24-parent','r24-s1'),('r24-a','r24-other','r24-s2'),('r24-b','r24-parent','r24-sb');
 INSERT INTO announcements VALUES ('r24-old','r24-a','Legacy secret','Legacy body','testuser','2026-01-01'),('r24-foreign','r24-b','Foreign legacy','Foreign body','testuser','2026-01-01');
 `);
});
afterAll(() => {
	db?.close();
	if (original === undefined) delete process.env.SIMULATION_DB_PATH;
	else process.env.SIMULATION_DB_PATH = original;
	rmSync(dir, { recursive: true, force: true });
});
async function context(academy = 'r24-a', id = 'testuser'): Promise<App.Locals> {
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
		simulationAcademyId: ctx?.simulationAcademyId ?? null,
		academyOperationalStatus: ctx?.academyOperationalStatus
	};
}
async function staff(locals: App.Locals) {
	return (await load({ locals, setHeaders: vi.fn() } as unknown as Parameters<typeof load>[0])) as {
		scopeVersion: string;
		announcements: { id: string; title: string }[];
	};
}
async function parent(locals: App.Locals) {
	return (await portal({ locals, setHeaders: vi.fn() } as unknown as Parameters<
		typeof portal
	>[0])) as { announcements: { id: string; title: string }[] };
}
async function act(
	locals: App.Locals,
	body: Record<string, string> | URLSearchParams,
	kind: 'createAnnouncement' | 'deleteAnnouncement' = 'createAnnouncement'
) {
	return actions[kind]!({
		locals,
		request: new Request('http://localhost/communications?/' + kind, {
			method: 'POST',
			body: new URLSearchParams(body)
		})
	} as Parameters<NonNullable<typeof actions.createAnnouncement>>[0]);
}
async function form(locals: App.Locals, target: string, title = 'Target notice') {
	const d = (await staff(locals)) as { scopeVersion?: string };
	return { scopeVersion: d.scopeVersion ?? '', target, title, body: 'Fixture body' };
}
function rows() {
	return db.prepare('SELECT * FROM announcements ORDER BY id').all();
}
function audiences() {
	return db.prepare('SELECT * FROM announcement_audiences ORDER BY announcement_id').all();
}
function protectedSnapshot() {
	return (
		db
			.prepare(
				"SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT IN ('announcements','announcement_audiences') ORDER BY name"
			)
			.all() as { name: string }[]
	).map(({ name }) => [name, db.prepare('SELECT * FROM "' + name + '" ORDER BY rowid').all()]);
}
describe('SQLite targeted announcements', () => {
	it('scopes staff list and selector, admits exact route only', async () => {
		const a = await context();
		const d = await staff(a);
		expect(d).toMatchObject({
			communicationsEnabled: true,
			canManageCommunications: true,
			announcements: [],
			targetOptions: [
				{ value: 'all', label: expect.any(String) },
				expect.objectContaining({ value: 'student:r24-s1' }),
				expect.objectContaining({ value: 'student:r24-s2' }),
				expect.objectContaining({ value: 'student:r24-s3' }),
				expect.objectContaining({ value: 'course:r24-c1' }),
				expect.objectContaining({ value: 'course:r24-c2' })
			]
		});
		expect(simulationRouteAllowed('r24-a', 'academy_admin', '/communications')).toBe(true);
		expect(simulationRouteAllowed('academy-demo', 'teacher', '/communications')).toBe(false);
		expect(simulationRouteAllowed('r24-a', 'office', '/communications/other')).toBe(false);
	});
	it('publishes student, course and explicit all audience, only current authorized parent receives', async () => {
		const a = await context(),
			office = await context('r24-a', 'r24-office'),
			b = await context('r24-b');
		const before = protectedSnapshot();
		expect(await act(a, await form(a, 'student:r24-s1', 'Student only'))).toMatchObject({
			success: true
		});
		expect(await act(office, await form(office, 'course:r24-c2', 'Course only'))).toMatchObject({
			success: true
		});
		expect(await act(a, await form(a, 'all', 'Explicit all'))).toMatchObject({ success: true });
		expect(await act(b, await form(b, 'course:r24-cb', 'B class'))).toMatchObject({
			success: true
		});
		const titles = async (id: string, academy = 'r24-a') =>
			(await parent(await context(academy, id))).announcements.map((x) => x.title).sort();
		expect(await titles('r24-parent')).toEqual(['Explicit all', 'Student only']);
		expect(await titles('r24-other')).toEqual(['Course only', 'Explicit all']);
		expect(await titles('r24-empty')).toEqual(['Explicit all']);
		expect(await titles('r24-parent', 'r24-b')).toEqual(['B class']);
		expect((await staff(a)).announcements.map((x) => x.title).sort()).toEqual([
			'Course only',
			'Explicit all',
			'Student only'
		]);
		expect(protectedSnapshot()).toEqual(before);
	});
	it('rejects malformed, foreign, stale and forged submissions without mutation', async () => {
		const a = await context(),
			b = await context('r24-b'),
			v = await form(a, 'student:r24-s1', 'Invalid fixture');
		const before = rows();
		const beforeAudiences = audiences();
		for (const target of [
			'',
			'student:r24-sb',
			'course:r24-cb',
			'student:missing',
			'course:missing',
			'broadcast',
			'all:',
			'student:',
			'student:r24-s1,student:r24-s2'
		])
			expect(await act(a, { ...v, target })).toMatchObject({ status: 400 });
		for (const fields of [
			{ ...v, academyId: 'r24-b' },
			{ ...v, userId: 'r24-other' },
			{ ...v, createdByUserId: 'r24-other' },
			{ ...v, title: ' ' },
			{ ...v, body: 'x'.repeat(4001) }
		])
			expect(await act(a, fields)).toMatchObject({ status: 400 });
		const dup = new URLSearchParams(v);
		dup.append('target', 'all');
		expect(await act(a, dup)).toMatchObject({ status: 400 });
		expect(await act(b, v)).toMatchObject({ status: 409 });
		for (const l of [
			await context('r24-a', 'r24-parent'),
			await context('r24-a', 'teacher-demo'),
			await context('r24-a', 'superadmin'),
			{ ...a, simulationAcademyId: null },
			{ ...a, user: { ...a.user!, id: 'r24-parent' } }
		]) {
			await expect(staff(l)).rejects.toMatchObject({ status: 403 });
			expect(await act(l, v)).toMatchObject({ status: 403 });
		}
		db.exec("UPDATE memberships SET role='office' WHERE user_id='testuser' AND academy_id='r24-a'");
		await expect(staff(a)).rejects.toMatchObject({ status: 403 });
		expect(await act(a, v)).toMatchObject({ status: 403 });
		db.exec(
			"UPDATE memberships SET role='academy_admin' WHERE user_id='testuser' AND academy_id='r24-a'"
		);
		expect(rows()).toEqual(before);
		expect(audiences()).toEqual(beforeAudiences);
	});
	it('preserves atomicity and rejects corrupt cross-tenant audience or enrollment references', async () => {
		const a = await context(),
			p = await context('r24-a', 'r24-parent'),
			other = await context('r24-a', 'r24-other');
		const before = rows(),
			beforeAudiences = audiences(),
			protectedBefore = protectedSnapshot();
		const v = await form(a, 'student:r24-s1', 'Atomic fixture');
		db.exec(
			"CREATE TRIGGER r24_force_failure BEFORE INSERT ON announcement_audiences BEGIN SELECT RAISE(ABORT,'fixture target insert failure'); END"
		);
		try {
			await expect(act(a, v)).rejects.toThrow('fixture target insert failure');
		} finally {
			db.exec('DROP TRIGGER r24_force_failure');
		}
		expect(rows()).toEqual(before);
		expect(audiences()).toEqual(beforeAudiences);
		expect(protectedSnapshot()).toEqual(protectedBefore);
		db.exec(
			"INSERT INTO announcements VALUES ('r24-bad-target','r24-a','Corrupt target','Secret','testuser','2026-01-01'); INSERT INTO announcement_audiences VALUES ('r24-a','r24-bad-target','course','r24-cb'); INSERT INTO enrollments VALUES ('r24-bad-chain','r24-b','r24-s1','r24-cb')"
		);
		try {
			expect((await staff(a)).announcements.map((x) => x.title)).not.toContain('Corrupt target');
			expect((await parent(p)).announcements.map((x) => x.title).sort()).toEqual([
				'Explicit all',
				'Student only'
			]);
			expect((await parent(other)).announcements.map((x) => x.title).sort()).toEqual([
				'Course only',
				'Explicit all'
			]);
			db.exec("DELETE FROM enrollments WHERE id='r24-e2'");
			try {
				expect((await parent(other)).announcements.map((x) => x.title)).toEqual(['Explicit all']);
			} finally {
				db.exec("INSERT INTO enrollments VALUES ('r24-e2','r24-a','r24-s2','r24-c2')");
			}
		} finally {
			db.exec(
				"DELETE FROM announcement_audiences WHERE announcement_id='r24-bad-target'; DELETE FROM announcements WHERE id='r24-bad-target'; DELETE FROM enrollments WHERE id='r24-bad-chain'"
			);
		}
		expect(rows()).toEqual(before);
		expect(audiences()).toEqual(beforeAudiences);
	});
	it('honors both flags, current links, corrupt references and scoped withdrawal', async () => {
		const a = await context(),
			p = await context('r24-a', 'r24-parent'),
			other = await context('r24-a', 'r24-other'),
			b = await context('r24-b');
		const v = await form(a, 'student:r24-s1', 'Flag fixture');
		expect(await act(a, v)).toMatchObject({ success: true });
		const before = rows();
		const beforeAudiences = audiences();
		for (const flag of [0, 2]) {
			db.prepare("UPDATE academy_flags SET communications_enabled=? WHERE academy_id='r24-a'").run(
				flag
			);
			expect(await staff(a)).toMatchObject({
				communicationsEnabled: false,
				announcements: [],
				targetOptions: []
			});
			expect(await parent(p)).toMatchObject({ communicationsEnabled: false, announcements: [] });
			expect(await act(a, v)).toMatchObject({ status: 403 });
		}
		db.exec(
			"UPDATE academy_flags SET communications_enabled=1,parent_portal_enabled=0 WHERE academy_id='r24-a'"
		);
		expect(await parent(p)).toMatchObject({ parentPortalEnabled: false, announcements: [] });
		db.exec("UPDATE academy_flags SET parent_portal_enabled=1 WHERE academy_id='r24-a'");
		expect(rows()).toEqual(before);
		expect(audiences()).toEqual(beforeAudiences);
		db.exec(
			"DELETE FROM parent_student_links WHERE academy_id='r24-a' AND parent_user_id='r24-parent' AND student_id='r24-s1'"
		);
		expect((await parent(p)).announcements.map((x) => x.title)).toEqual(['Explicit all']);
		db.exec("DELETE FROM memberships WHERE academy_id='r24-a' AND user_id='r24-parent'");
		await expect(parent(p)).rejects.toMatchObject({ status: 403 });
		expect((await parent(other)).announcements.map((x) => x.title).sort()).toEqual([
			'Course only',
			'Explicit all'
		]);
		const d = (await staff(a)) as {
			scopeVersion?: string;
			announcements: { id: string; title: string }[];
		};
		const bd = (await staff(b)) as {
			scopeVersion?: string;
			announcements: { id: string; title: string }[];
		};
		const id = d.announcements.find((x) => x.title === 'Flag fixture')!.id;
		expect(
			await act(a, { scopeVersion: d.scopeVersion!, id: 'r24-old' }, 'deleteAnnouncement')
		).toMatchObject({ status: 404 });
		expect(
			await act(
				a,
				{
					scopeVersion: d.scopeVersion!,
					id: bd.announcements.find((x) => x.title === 'B class')!.id
				},
				'deleteAnnouncement'
			)
		).toMatchObject({ status: 404 });
		expect(await act(a, { scopeVersion: d.scopeVersion!, id }, 'deleteAnnouncement')).toMatchObject(
			{ success: true }
		);
		expect(rows()).toEqual(before.filter((x) => x.id !== id));
		expect(audiences()).toEqual(beforeAudiences.filter((x) => x.announcement_id !== id));
	});
});
