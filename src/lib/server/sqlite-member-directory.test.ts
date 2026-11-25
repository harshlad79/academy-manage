import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ensureSimulationSeed } from '$lib/simulation/sqlite';
import { resolveActiveAcademyContext, simulationRouteAllowed } from '$lib/server/active-academy';
import { load, actions } from '../../routes/settings/members/+page.server';
import { load as layout } from '../../routes/+layout.server';
import { handle } from '../../hooks.server';

vi.mock('$lib/server/simulation-mode', () => ({ isSqliteSimulationMode: () => true }));
vi.mock('$lib/server/db', () => ({
	default: () => {
		throw Error('Mongo forbidden in fixture');
	}
}));
vi.mock('$app/paths', () => ({ resolve: (path: string) => path }));
vi.mock('$lib/server/auth', () => ({
	isMockAuthMode: () => true,
	getAuth: () => ({
		api: {
			getSession: async () => ({
				user: { id: 'testuser', name: 'Fixture', email: 'fixture@example.test' },
				session: null
			})
		}
	})
}));
vi.mock('$lib/server/academy-members-invite', () => ({
	createAcademyInvite: vi.fn(() => {
		throw Error('Provider forbidden in fixture');
	}),
	resendAcademyInvite: vi.fn(() => {
		throw Error('Provider forbidden in fixture');
	}),
	loadMembersPageData: vi.fn(() => {
		throw Error('Mongo forbidden in fixture');
	}),
	membersRedirect: vi.fn(() => {
		throw Error('Fake success forbidden');
	})
}));

const dir = mkdtempSync(join(tmpdir(), 'academy-r42-members-'));
const path = join(dir, 'fixture.sqlite');
const prior = process.env.SIMULATION_DB_PATH;
let db: DatabaseSync;
const a = 'r42-a',
	b = 'r42-b';
beforeAll(() => {
	process.env.SIMULATION_DB_PATH = path;
	ensureSimulationSeed();
	db = new DatabaseSync(path);
	db.exec(`
 INSERT INTO academies(id,name,status) VALUES ('r42-a','R42 Academy A','trial'),('r42-b','R42 Academy B','active');
 INSERT INTO users(id,name,email) VALUES ('r42-office','Fixture Office','office@example.test'),('r42-teacher','Fixture Teacher','teacher@example.test'),('r42-bad','Fixture Bad','bad@example.test'),('r42-parent','Fixture Parent','parent@example.test'),('r42-unknown','Fixture Unknown','unknown@example.test'),('r42-badmin','Fixture B admin','badmin@example.test');
 INSERT INTO memberships(user_id,academy_id,role,linked_teacher_id) VALUES
 ('testuser','r42-a','academy_admin',NULL),('r42-badmin','r42-b','academy_admin',NULL),
 ('r42-office','r42-a','office','r42-local-teacher'),('r42-teacher','r42-a','teacher','r42-local-teacher'),
 ('r42-bad','r42-a','teacher','r42-foreign-teacher'),('r42-parent','r42-a','parent',NULL),
 ('r42-unknown','r42-a','unknown',NULL),('superadmin','r42-a','super_admin',NULL);
 INSERT INTO teachers(id,academy_id,name,subject) VALUES ('r42-local-teacher','r42-a','R42 local profile','Math'),('r42-local-unused','r42-a','R42 unused',NULL),('r42-foreign-teacher','academy-demo','R42 FOREIGN profile','Secret');
 `);
});
afterAll(() => {
	db?.close();
	if (prior === undefined) delete process.env.SIMULATION_DB_PATH;
	else process.env.SIMULATION_DB_PATH = prior;
	rmSync(dir, { recursive: true, force: true });
});
async function context(academy: string | undefined = a, id = 'testuser'): Promise<App.Locals> {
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
const url = new URL('http://localhost/settings/members');
async function read(locals: App.Locals) {
	return load({ locals, url } as Parameters<typeof load>[0]);
}
async function invite(locals: App.Locals, name: 'createInvite' | 'resendInvite') {
	const action = actions[name]!;
	return action({
		locals,
		url,
		request: new Request(url, {
			method: 'POST',
			body: new URLSearchParams({ role: 'office', email: 'fixture@example.test', inviteId: 'fake' })
		})
	} as Parameters<typeof action>[0]);
}
function snapshot() {
	const tables = db
		.prepare(
			"SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name"
		)
		.all() as { name: string }[];
	return Object.fromEntries(
		tables.map(({ name }) => [
			name,
			db.prepare('SELECT * FROM "' + name + '" ORDER BY rowid').all()
		])
	);
}
async function hooked(cookie: string, method = 'GET', route = '/settings/members') {
	const locals: App.Locals = { user: null, session: null, academyMembership: null };
	const event = {
		locals,
		cookies: { get: () => cookie },
		route: { id: route },
		url: new URL('http://localhost' + route),
		request: new Request('http://localhost' + route, { method })
	};
	const resolve = vi.fn(async () => new Response('fixture'));
	return {
		locals,
		resolve,
		run: () => handle({ event, resolve } as unknown as Parameters<typeof handle>[0])
	};
}
describe('R42 selected academy member directory read-only', () => {
	it('returns only persisted allowed role rows and same-academy teacher projections, no contact data', async () => {
		const actor = await context();
		const before = snapshot();
		const data = await read(actor);
		expect(data).toMatchObject({
			academyIdHex: a,
			academyName: 'R42 Academy A',
			academyStatus: 'trial',
			localReadOnly: true,
			inviteRows: [],
			inviteRoles: [],
			teacherOptions: [
				{ id: 'r42-local-teacher', name: 'R42 local profile', subject: 'Math' },
				{ id: 'r42-local-unused', name: 'R42 unused', subject: null }
			]
		});
		expect(data).toMatchObject({
			rows: [
				{
					userId: 'testuser',
					role: 'academy_admin',
					linkedTeacherId: null,
					linkedTeacherName: null
				},
				{ userId: 'r42-office', role: 'office', linkedTeacherId: null, linkedTeacherName: null },
				{ userId: 'r42-parent', role: 'parent', linkedTeacherId: null, linkedTeacherName: null },
				{
					userId: 'superadmin',
					role: 'super_admin',
					linkedTeacherId: null,
					linkedTeacherName: null
				},
				{ userId: 'r42-bad', role: 'teacher', linkedTeacherId: null, linkedTeacherName: null },
				{
					userId: 'r42-teacher',
					role: 'teacher',
					linkedTeacherId: 'r42-local-teacher',
					linkedTeacherName: 'R42 local profile'
				}
			]
		});
		const serialized = JSON.stringify(data);
		for (const forbidden of [
			'r42-unknown',
			'r42-badmin',
			'r42-foreign-teacher',
			'R42 FOREIGN profile',
			'example.test',
			'teacher-demo'
		])
			expect(serialized).not.toContain(forbidden);
		expect(snapshot()).toEqual(before);
	});
	it('distinguishes actor-only directory and empty teacher options from missing or forbidden selection', async () => {
		const before = snapshot();
		expect(await read(await context(b, 'r42-badmin'))).toMatchObject({
			academyIdHex: b,
			academyName: 'R42 Academy B',
			rows: [
				{
					userId: 'r42-badmin',
					role: 'academy_admin',
					linkedTeacherId: null,
					linkedTeacherName: null
				}
			],
			teacherOptions: []
		});
		const actor = await context();
		for (const selected of [b, 'missing', null, undefined]) {
			await expect(read({ ...actor, simulationAcademyId: selected })).rejects.toMatchObject({
				status: 403
			});
		}
		const demo = await context('academy-demo', 'superadmin');
		expect(await read(demo)).toMatchObject({
			academyIdHex: 'academy-demo',
			localReadOnly: true,
			rows: expect.arrayContaining([
				expect.objectContaining({ userId: 'superadmin', role: 'super_admin' })
			])
		});
		await expect(read(await context(a, 'superadmin'))).rejects.toMatchObject({ status: 403 });
		expect(snapshot()).toEqual(before);
	});
	it('rejects stale role, revoked membership and forged locals; invitation actions cannot succeed', async () => {
		const actor = await context();
		const before = snapshot();
		for (const id of ['r42-office', 'r42-teacher', 'r42-parent', 'r42-badmin']) {
			const other = await context(a, id);
			await expect(read(other)).rejects.toMatchObject({ status: 403 });
			await expect(
				read({ ...other, academyMembership: actor.academyMembership, simulationAcademyId: a })
			).rejects.toMatchObject({ status: 403 });
		}
		await expect(
			read({ ...actor, academyMembership: { role: 'super_admin', linkedTeacherId: null } })
		).rejects.toMatchObject({ status: 403 });
		for (const admin of [actor, await context('academy-demo'), await context(b, 'r42-badmin')])
			for (const name of ['createInvite', 'resendInvite'] as const)
				expect(await invite(admin, name)).toMatchObject({ status: 403 });
		expect(snapshot()).toEqual(before);
		db.exec("UPDATE memberships SET role='office' WHERE user_id='testuser' AND academy_id='r42-a'");
		try {
			const changed = snapshot();
			await expect(read(actor)).rejects.toMatchObject({ status: 403 });
			expect(await invite(actor, 'createInvite')).toMatchObject({ status: 403 });
			expect(snapshot()).toEqual(changed);
		} finally {
			db.exec(
				"UPDATE memberships SET role='academy_admin' WHERE user_id='testuser' AND academy_id='r42-a'"
			);
		}
		db.exec("DELETE FROM memberships WHERE user_id='testuser' AND academy_id='r42-a'");
		try {
			await expect(read(actor)).rejects.toMatchObject({ status: 403 });
		} finally {
			db.exec(
				"INSERT INTO memberships(user_id,academy_id,role) VALUES ('testuser','r42-a','academy_admin')"
			);
		}
	});
	it('admits exact admin GET via actual hook and navigation; denies foreign selection, lower role and POST', async () => {
		const admin = await hooked(a);
		expect((await admin.run()).status).toBe(200);
		expect(admin.locals.simulationAcademyId).toBe(a);
		expect(await read(admin.locals)).toMatchObject({ academyIdHex: a });
		const menu = await layout({ locals: admin.locals, url } as Parameters<typeof layout>[0]);
		expect(menu?.navLinks).toContainEqual(expect.objectContaining({ href: '/settings/members' }));
		for (const [cookie, method, route] of [
			[b, 'GET', '/settings/members'],
			[a, 'GET', '/settings/members/other'],
			[a, 'POST', '/settings/members']
		]) {
			const attempt = await hooked(cookie!, method!, route!);
			await expect(attempt.run()).rejects.toMatchObject({ status: method === 'POST' ? 405 : 403 });
			expect(attempt.resolve).not.toHaveBeenCalled();
		}
		for (const role of ['office', 'teacher', 'parent'] as const) {
			expect(simulationRouteAllowed(a, role, '/settings/members')).toBe(false);
			expect(simulationRouteAllowed('academy-demo', role, '/settings/members')).toBe(false);
		}
		db.exec("UPDATE memberships SET role='office' WHERE user_id='testuser' AND academy_id='r42-a'");
		try {
			const attempt = await hooked(a);
			await expect(attempt.run()).rejects.toMatchObject({ status: 403 });
			expect(attempt.resolve).not.toHaveBeenCalled();
			const menu = await layout({ locals: await context(), url } as Parameters<typeof layout>[0]);
			expect(menu?.navLinks).not.toContainEqual(
				expect.objectContaining({ href: '/settings/members' })
			);
		} finally {
			db.exec(
				"UPDATE memberships SET role='academy_admin' WHERE user_id='testuser' AND academy_id='r42-a'"
			);
		}
	});
});
