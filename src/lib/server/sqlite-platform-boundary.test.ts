import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ensureSimulationSeed } from '$lib/simulation/sqlite';
import { simulationRouteAllowed } from '$lib/server/active-academy';
import type { AcademyRole } from '$lib/server/rbac';
import { handle } from '../../hooks.server';
import { load as rootLayout } from '../../routes/+layout.server';
import { load as platformLayout } from '../../routes/platform/+layout.server';
import {
	load as academies,
	actions as academyActions
} from '../../routes/platform/academies/+page.server';
import {
	load as members,
	actions as memberActions
} from '../../routes/platform/academies/[academyId]/members/+page.server';
import {
	load as inquiries,
	actions as inquiryActions
} from '../../routes/platform/inquiries/+page.server';

const mock = vi.hoisted(() => ({
	user: null as App.Locals['user'],
	connect: vi.fn(),
	liveUser: vi.fn()
}));
vi.mock('$lib/server/simulation-mode', () => ({ isSqliteSimulationMode: () => true }));
vi.mock('$lib/server/auth', () => ({
	isMockAuthMode: () => true,
	getAuth: () => ({ api: { getSession: async () => ({ user: mock.user, session: null }) } }),
	liveBetterAuthUserExists: mock.liveUser
}));
vi.mock('$lib/server/db', () => ({ default: mock.connect }));
vi.mock('$app/paths', () => ({ resolve: (path: string) => path }));
const demo = 'academy-demo',
	branch = 'r14-branch';
const roles = ['super_admin', 'academy_admin', 'office', 'teacher', 'parent'] as const;
const routes = [
	'/platform',
	'/platform/academies',
	'/platform/academies/[academyId]/members',
	'/platform/inquiries'
] as const;
type Route = (typeof routes)[number];
const dir = mkdtempSync(join(tmpdir(), 'academy-r14-platform-'));
const prior = process.env.SIMULATION_DB_PATH;
let db: DatabaseSync;
beforeAll(() => {
	process.env.SIMULATION_DB_PATH = join(dir, 'fixture.sqlite');
	ensureSimulationSeed();
	db = new DatabaseSync(process.env.SIMULATION_DB_PATH);
	db.exec(
		"INSERT INTO academies(id,name,status) VALUES ('r14-branch','R14 private fixture','active')"
	);
	for (const role of roles) {
		const id = 'r14-' + role;
		db.prepare('INSERT INTO users(id,name,email) VALUES (?,?,?)').run(id, id, id + '@example.test');
		for (const academy of [demo, branch])
			db.prepare('INSERT INTO memberships(user_id,academy_id,role) VALUES (?,?,?)').run(
				id,
				academy,
				role
			);
	}
});
afterAll(() => {
	db?.close();
	if (prior === undefined) delete process.env.SIMULATION_DB_PATH;
	else process.env.SIMULATION_DB_PATH = prior;
	rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => {
	mock.user = null;
	mock.connect.mockReset().mockImplementation(() => {
		throw Error('Mongo forbidden in fixture');
	});
	mock.liveUser.mockReset().mockImplementation(() => {
		throw Error('External auth forbidden in fixture');
	});
});
afterEach(() => {
	expect(mock.connect).not.toHaveBeenCalled();
	expect(mock.liveUser).not.toHaveBeenCalled();
});

function snapshot() {
	const tables = db
		.prepare(
			"SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name"
		)
		.all() as { name: string }[];
	return tables.map(({ name }) => db.prepare('SELECT * FROM "' + name + '" ORDER BY rowid').all());
}
function user(role: AcademyRole | null) {
	return role
		? {
				id: 'r14-' + role,
				name: 'Fixture',
				email: 'fixture@example.test',
				emailVerified: true,
				createdAt: new Date(0),
				updatedAt: new Date(0)
			}
		: null;
}
async function layout(locals: App.Locals, url: URL) {
	return rootLayout({ locals, url } as Parameters<typeof rootLayout>[0]);
}
async function read(route: Route, locals: App.Locals, url: URL) {
	await platformLayout({ locals } as Parameters<typeof platformLayout>[0]);
	if (route === '/platform/academies')
		return academies({ locals, url } as Parameters<typeof academies>[0]);
	if (route === '/platform/academies/[academyId]/members')
		return members({ locals, url, params: { academyId: branch } } as Parameters<typeof members>[0]);
	if (route === '/platform/inquiries')
		return inquiries({ locals, url } as Parameters<typeof inquiries>[0]);
	return {};
}
type FixturePost = {
	route: Route;
	name: string;
	action: (locals: App.Locals, url: URL, request: Request) => Promise<unknown>;
	body: Record<string, string>;
};
const posts: readonly FixturePost[] = [
	{
		route: '/platform/academies',
		name: 'deactivateAcademy',
		action: async (locals, url, request) =>
			academyActions.deactivateAcademy!({ locals, url, request } as Parameters<
				NonNullable<typeof academyActions.deactivateAcademy>
			>[0]),
		body: { academyId: branch }
	},
	{
		route: '/platform/academies/[academyId]/members',
		name: 'addMember',
		action: async (locals, url, request) =>
			memberActions.addMember!({
				locals,
				url,
				params: { academyId: branch },
				request
			} as Parameters<NonNullable<typeof memberActions.addMember>>[0]),
		body: { userId: 'r14-office', role: 'office' }
	},
	{
		route: '/platform/inquiries',
		name: 'markContacted',
		action: async (locals, url, request) =>
			inquiryActions.markContacted!({ locals, url, request } as Parameters<
				NonNullable<typeof inquiryActions.markContacted>
			>[0]),
		body: { inquiryId: 'r14-missing' }
	}
] as const;
function request(
	role: AcademyRole | null,
	selected: string | undefined,
	route: string,
	method = 'GET',
	search = '',
	body?: Record<string, string>,
	run?: (locals: App.Locals, url: URL, req: Request) => Promise<unknown>
) {
	mock.user = user(role);
	const locals: App.Locals = { user: null, session: null, academyMembership: null };
	const url = new URL('http://localhost' + route.replace('[academyId]', branch) + search);
	const req = new Request(url, { method, ...(body ? { body: new URLSearchParams(body) } : {}) });
	const event = {
		locals,
		url,
		request: req,
		cookies: { get: () => selected },
		route: { id: route },
		params: { academyId: branch }
	};
	const resolve = vi.fn(async () => {
		const result = run ? await run(locals, url, req) : {};
		return Response.json(result ?? {});
	});
	return {
		locals,
		resolve,
		run: () => handle({ event, resolve } as unknown as Parameters<typeof handle>[0])
	};
}
describe('R14 platform direct request boundaries', () => {
	it.each(['academy_admin', 'office', 'teacher'] as const)(
		'denies %s demo platform hook admission for every direct GET/POST',
		async (role) => {
			const before = snapshot();
			for (const route of routes) {
				expect.soft(simulationRouteAllowed(demo, role, route)).toBe(false);
				for (const method of ['GET', 'POST']) {
					const req = request(role, demo, route, method);
					await expect.soft(req.run()).rejects.toMatchObject({ status: 403 });
					expect.soft(req.resolve).not.toHaveBeenCalled();
				}
			}
			expect(snapshot()).toEqual(before);
		}
	);
	it('existing platform layout and leaf handlers independently deny non-super roles, without data or changes', async () => {
		const before = snapshot();
		for (const role of ['academy_admin', 'office', 'teacher', 'parent'] as const) {
			const locals: App.Locals = {
				user: user(role),
				session: null,
				academyMembership: { role, linkedTeacherId: null },
				simulationAcademyId: demo
			};
			const url = new URL('http://localhost/platform');
			await expect(
				platformLayout({ locals } as Parameters<typeof platformLayout>[0])
			).rejects.toMatchObject({ status: 403 });
			await expect(
				academies({ locals, url } as Parameters<typeof academies>[0])
			).rejects.toMatchObject({ status: 403 });
			await expect(
				members({ locals, url, params: { academyId: branch } } as Parameters<typeof members>[0])
			).rejects.toMatchObject({ status: 403 });
			await expect(
				inquiries({ locals, url } as Parameters<typeof inquiries>[0])
			).rejects.toMatchObject({ status: 403 });
			for (const p of posts) {
				const req = new Request(url, { method: 'POST', body: new URLSearchParams(p.body) });
				await expect(p.action(locals, url, req)).rejects.toMatchObject({ status: 403 });
			}
		}
		expect(snapshot()).toEqual(before);
	});
	it('admits only selected demo super_admin including no-cookie resolution; actual loaders expose approved platform data', async () => {
		const before = snapshot();
		for (const selected of [demo, undefined]) {
			for (const route of routes) {
				const req = request('super_admin', selected, route, 'GET', '', undefined, (locals, url) =>
					read(route, locals, url)
				);
				const response = await req.run();
				expect(response.status).toBe(200);
				expect(req.locals.simulationAcademyId).toBe(demo);
				const result = await response.json();
				if (route === '/platform/academies')
					expect(result.rows).toEqual(
						expect.arrayContaining([
							expect.objectContaining({ id: branch, name: 'R14 private fixture' })
						])
					);
				if (route === '/platform/academies/[academyId]/members')
					expect(result).toMatchObject({ academyName: 'R14 private fixture' });
			}
		}
		expect(snapshot()).toEqual(before);
	});
	it('all roles selected non-demo, missing explicit academy, parent and signed-out direct GET/POST are denied before resolve', async () => {
		const before = snapshot();
		for (const role of [...roles, null]) {
			for (const selected of [
				branch,
				'r14-unknown',
				...(role === 'parent' || role === null ? [demo, undefined] : [])
			]) {
				for (const route of routes)
					for (const method of ['GET', 'POST']) {
						const req = request(role, selected, route, method);
						await expect(req.run()).rejects.toMatchObject({ status: 403 });
						expect(req.resolve).not.toHaveBeenCalled();
					}
			}
		}
		expect(snapshot()).toEqual(before);
	});
	it('direct POST to supported handlers rejects all unauthorized roles and preserves B01/B02 writes', async () => {
		const before = snapshot();
		for (const role of ['academy_admin', 'office', 'teacher', 'parent', null] as const) {
			for (const p of posts) {
				const req = request(
					role,
					demo,
					p.route,
					'POST',
					'?/' + p.name,
					p.body,
					async (locals, url, request) => p.action(locals, url, request)
				);
				await expect(req.run()).rejects.toMatchObject({ status: 403 });
			}
		}
		expect(snapshot()).toEqual(before);
	});
	it('allows approved existing POST handlers only for demo-selected super_admin', async () => {
		const id = '14141414-1414-4141-8141-141414141414';
		const before = snapshot();
		db.prepare(
			"INSERT INTO academy_inquiries(id,academy_name,contact_name,phone,email,region,status,created_at,updated_at) VALUES (?,?,?,?,?,?,'new',?,?)"
		).run(
			id,
			'Fixture',
			'Synthetic',
			'01000000000',
			'r14-inquiry@example.test',
			'Seoul',
			'2026-01-01T00:00:00Z',
			'2026-01-01T00:00:00Z'
		);
		try {
			const cases: FixturePost[] = [
				{ ...posts[0], body: { academyId: branch } },
				{ ...posts[1], body: { userId: 'testuser', role: 'office' } },
				{ ...posts[2], body: { inquiryId: id } }
			];
			for (const p of cases) {
				const denied = request(
					'super_admin',
					branch,
					p.route,
					'POST',
					'?/' + p.name,
					p.body,
					async (locals, url, request) => p.action(locals, url, request)
				);
				await expect(denied.run()).rejects.toMatchObject({ status: 403 });
				expect(denied.resolve).not.toHaveBeenCalled();
				const allowed = request(
					'super_admin',
					demo,
					p.route,
					'POST',
					'?/' + p.name,
					p.body,
					async (locals, url, request) => p.action(locals, url, request)
				);
				await expect(allowed.run()).rejects.toMatchObject({ status: 303 });
				expect(allowed.resolve).toHaveBeenCalledTimes(1);
			}
			expect(db.prepare('SELECT status FROM academies WHERE id=?').get(branch)).toEqual({
				status: 'inactive'
			});
			expect(
				db
					.prepare('SELECT role FROM memberships WHERE user_id=? AND academy_id=?')
					.get('testuser', branch)
			).toEqual({ role: 'office' });
			expect(db.prepare('SELECT status FROM academy_inquiries WHERE id=?').get(id)).toEqual({
				status: 'contacted'
			});
		} finally {
			db.prepare('DELETE FROM academy_inquiries WHERE id=?').run(id);
			db.prepare("DELETE FROM memberships WHERE user_id='testuser' AND academy_id=?").run(branch);
			db.prepare("UPDATE academies SET status='active' WHERE id=?").run(branch);
		}
		expect(snapshot()).toEqual(before);
	});
	it('management reads reject non-demo, missing or forged local authority before target existence, and retain authorized 404', async () => {
		const before = snapshot();
		const url = new URL('http://localhost/platform/academies');
		const valid: App.Locals = {
			user: user('super_admin'),
			session: null,
			academyMembership: { role: 'super_admin', linkedTeacherId: null },
			simulationAcademyId: demo
		};
		for (const locals of [
			{ ...valid, simulationAcademyId: branch },
			{ ...valid, simulationAcademyId: undefined },
			{ ...valid, user: user('office') }
		]) {
			await expect(
				academies({ locals, url } as Parameters<typeof academies>[0])
			).rejects.toMatchObject({ status: 403 });
			for (const academyId of [branch, 'r14-unknown'])
				await expect(
					members({ locals, url, params: { academyId } } as Parameters<typeof members>[0])
				).rejects.toMatchObject({ status: 403 });
		}
		await expect(
			members({ locals: valid, url, params: { academyId: 'r14-unknown' } } as Parameters<
				typeof members
			>[0])
		).rejects.toMatchObject({ status: 404 });
		expect(snapshot()).toEqual(before);
	});

	it('revoked demo authority cannot recover from another academy on a new request', async () => {
		db.exec(
			"DELETE FROM memberships WHERE user_id='r14-super_admin' AND academy_id='academy-demo'"
		);
		try {
			const before = snapshot();
			for (const selected of [demo, undefined])
				for (const route of routes)
					for (const method of ['GET', 'POST']) {
						const req = request('super_admin', selected, route, method);
						await expect(req.run()).rejects.toMatchObject({ status: 403 });
						expect(req.resolve).not.toHaveBeenCalled();
					}
			expect(snapshot()).toEqual(before);
		} finally {
			db.exec(
				"INSERT INTO memberships(user_id,academy_id,role) VALUES ('r14-super_admin','academy-demo','super_admin')"
			);
		}
	});
	it.each([
		'/platform/academies',
		'/platform/academies/[academyId]/members',
		'/platform/inquiries'
	] as const)('rechecks revoked persisted authority before %s management read', async (route) => {
		const req = request('super_admin', demo, route, 'GET', '', undefined, async (locals, url) => {
			db.exec(
				"UPDATE memberships SET role='office' WHERE user_id='r14-super_admin' AND academy_id='academy-demo'"
			);
			return read(route, locals, url);
		});
		try {
			await expect(req.run()).rejects.toMatchObject({ status: 403 });
		} finally {
			db.exec(
				"UPDATE memberships SET role='super_admin' WHERE user_id='r14-super_admin' AND academy_id='academy-demo'"
			);
		}
	});
	it('parent root redirects to portal for both resolved academies, while platform direct request stays denied', async () => {
		for (const selected of [demo, branch]) {
			const req = request('parent', selected, '/', 'GET', '', undefined, (locals, url) =>
				layout(locals, url)
			);
			await expect.soft(req.run()).rejects.toMatchObject({ status: 303, location: '/p' });
			const platform = request('parent', selected, '/platform');
			await expect(platform.run()).rejects.toMatchObject({ status: 403 });
		}
	});
	it('existing root layout navigation and limited-scope notice reflect selected academy without new rights', async () => {
		for (const selected of [demo, branch]) {
			const req = request('super_admin', selected, '/', 'GET', '', undefined, (locals, url) =>
				layout(locals, url)
			);
			const result = await (await req.run()).json();
			expect(result.simulationScopeLimited).toBe(selected !== demo);
			expect(result.navLinks.some((link: { href: string }) => link.href === '/platform')).toBe(
				selected === demo
			);
		}
		expect(mock.connect).not.toHaveBeenCalled();
		expect(mock.liveUser).not.toHaveBeenCalled();
	});
});
