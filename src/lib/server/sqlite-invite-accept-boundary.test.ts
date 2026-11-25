import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { simulationRouteAllowed, resolveActiveAcademyContext } from '$lib/server/active-academy';
import { ensureSimulationSeed } from '$lib/simulation/sqlite';
import type { AcademyRole } from '$lib/server/rbac';
import { load, actions } from '../../routes/invite/accept/+page.server';
import { handle } from '../../hooks.server';

const mocks = vi.hoisted(() => ({
	sqlite: true,
	user: null as App.Locals['user'],
	connect: vi.fn(),
	findInvite: vi.fn(),
	findAcademy: vi.fn(),
	consume: vi.fn()
}));
vi.mock('$lib/server/simulation-mode', () => ({ isSqliteSimulationMode: () => mocks.sqlite }));
vi.mock('$lib/server/auth', () => ({
	isMockAuthMode: () => mocks.sqlite,
	getAuth: () => ({ api: { getSession: async () => ({ user: mocks.user, session: null }) } })
}));
vi.mock('$lib/server/db', () => ({ default: mocks.connect }));
vi.mock('$lib/server/models/academy-invite', async (importOriginal) => ({
	...(await importOriginal<typeof import('$lib/server/models/academy-invite')>()),
	AcademyInvite: { findOne: mocks.findInvite }
}));
vi.mock('$lib/server/models/academy', () => ({ Academy: { findById: mocks.findAcademy } }));
vi.mock('$lib/server/invite-consume', () => ({
	consumeAcademyInviteForLoggedInUser: mocks.consume,
	consumeInviteFailureMessage: () => 'fixture rejection',
	invitePhoneLast4: () => null,
	resolveInviteAcceptUi: (user: unknown) => (user ? 'can_accept' : 'need_login')
}));

const roles: AcademyRole[] = ['super_admin', 'academy_admin', 'office', 'teacher', 'parent'];
const dir = mkdtempSync(join(tmpdir(), 'academy-r45-'));
const path = join(dir, 'fixture.sqlite');
const prior = process.env.SIMULATION_DB_PATH;
let db: DatabaseSync;
const route = '/invite/accept';
const url = new URL('http://localhost' + route);
const fixtureMarker = 'noncredential-r45-fixture';
const localId = 'r45-local-only';
const branch = 'r45-branch';
const user = (id: string): NonNullable<App.Locals['user']> => ({
	id,
	name: 'Synthetic fixture',
	email: 'r45-recipient@example.test',
	emailVerified: true,
	createdAt: new Date(0),
	updatedAt: new Date(0)
});
beforeAll(() => {
	process.env.SIMULATION_DB_PATH = path;
	ensureSimulationSeed();
	db = new DatabaseSync(path);
	db.exec(
		"INSERT INTO academies(id,name,status) VALUES ('r45-branch','Synthetic branch','active')"
	);
	for (const role of roles) {
		const id = 'r45-' + role;
		db.prepare('INSERT INTO users(id,name,email) VALUES (?,?,?)').run(
			id,
			'Synthetic fixture',
			id + '@example.test'
		);
		for (const academy of ['academy-demo', branch])
			db.prepare('INSERT INTO memberships(user_id,academy_id,role) VALUES (?,?,?)').run(
				id,
				academy,
				role
			);
	}
	db.prepare(
		"INSERT INTO local_academy_invites(id,academy_id,email,role,created_by_user_id,created_at,expires_at,status) VALUES (?,?,?,'office',?,?,?,'local_only')"
	).run(
		localId,
		branch,
		'r45-recipient@example.test',
		'r45-academy_admin',
		new Date(0).toISOString(),
		new Date(Date.now() + 86400000).toISOString()
	);
});
afterAll(() => {
	db?.close();
	if (prior === undefined) delete process.env.SIMULATION_DB_PATH;
	else process.env.SIMULATION_DB_PATH = prior;
	rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => {
	mocks.sqlite = true;
	mocks.user = null;
	vi.resetAllMocks();
	mocks.connect.mockImplementation(() => {
		throw Error('Mongo forbidden in SQLite fixture');
	});
	mocks.findInvite.mockImplementation(() => {
		throw Error('Invite model forbidden in SQLite fixture');
	});
	mocks.findAcademy.mockImplementation(() => {
		throw Error('Academy model forbidden in SQLite fixture');
	});
	mocks.consume.mockImplementation(() => {
		throw Error('Consumer forbidden in SQLite fixture');
	});
});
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
function noMongo() {
	for (const fn of [mocks.connect, mocks.findInvite, mocks.findAcademy, mocks.consume])
		expect(fn).not.toHaveBeenCalled();
}
async function localsFor(id: string | null, academy?: string): Promise<App.Locals> {
	const ctx = id ? await resolveActiveAcademyContext(id, academy) : null;
	return {
		user: id ? user(id) : null,
		session: null,
		academyMembership: ctx?.membership ?? null,
		simulationAcademyId: ctx?.simulationAcademyId ?? null
	};
}
function read(locals: App.Locals, input: URL) {
	return load({ locals, url: input } as Parameters<typeof load>[0]);
}
const accept = actions.acceptInvite!;
function submit(locals: App.Locals, request: Request) {
	return accept({ locals, request, url } as Parameters<typeof accept>[0]);
}
function post(value?: string) {
	const body = new URLSearchParams();
	if (value !== undefined) body.set('token', value);
	return new Request(url, { method: 'POST', body });
}
describe('SQLite invitation backend boundary', () => {
	it('denies the exact acceptance route for every role and selection, preserving member directory routes', () => {
		for (const academy of ['academy-demo', branch, undefined, null])
			for (const role of [...roles, null])
				expect(simulationRouteAllowed(academy, role, route)).toBe(false);
		expect(simulationRouteAllowed(branch, 'academy_admin', '/settings/members')).toBe(true);
		expect(simulationRouteAllowed('academy-demo', 'super_admin', '/settings/members')).toBe(true);
		expect(simulationRouteAllowed(branch, 'office', '/settings/members')).toBe(false);
	});
	it('actual mock-auth hook rejects all methods before resolve for demo/non-demo and missing membership', async () => {
		const before = snapshot();
		for (const academy of ['academy-demo', branch, 'missing'])
			for (const id of [...roles.map((role) => 'r45-' + role), null]) {
				mocks.user = id ? user(id) : null;
				for (const method of ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']) {
					const locals: App.Locals = { user: null, session: null, academyMembership: null };
					const input = new URL(url);
					if (method === 'POST') input.search = '?/acceptInvite';
					const event = {
						locals,
						cookies: { get: () => academy },
						route: { id: route },
						url: input,
						request: new Request(input, { method })
					};
					const resolve = vi.fn(async () => new Response('unexpected resolve'));
					await expect(
						handle({ event, resolve } as unknown as Parameters<typeof handle>[0])
					).rejects.toMatchObject({ status: 403 });
					expect(resolve).not.toHaveBeenCalled();
				}
			}
		noMongo();
		expect(snapshot()).toEqual(before);
	});
	it('direct load and action deny before reading input or touching Mongo, including local-only ID', async () => {
		const before = snapshot();
		const actors = [await localsFor(null), await localsFor('r45-office', 'missing')];
		for (const academy of ['academy-demo', branch])
			for (const role of roles) actors.push(await localsFor('r45-' + role, academy));
		for (const locals of actors) {
			for (const value of [undefined, '', fixtureMarker, localId, 'malformed %']) {
				const input = new URL(url);
				if (value !== undefined) input.searchParams.set('token', value);
				await expect(read(locals, input)).rejects.toMatchObject({ status: 403 });
				await expect(submit(locals, post(value))).rejects.toMatchObject({ status: 403 });
			}
			const poisonUrl = {
				get searchParams() {
					throw Error('query parsed');
				}
			} as unknown as URL;
			const poisonRequest = {
				formData: vi.fn(() => {
					throw Error('body parsed');
				})
			} as unknown as Request;
			await expect(read(locals, poisonUrl)).rejects.toMatchObject({ status: 403 });
			await expect(submit(locals, poisonRequest)).rejects.toMatchObject({ status: 403 });
			expect(poisonRequest.formData).not.toHaveBeenCalled();
		}
		noMongo();
		expect(snapshot()).toEqual(before);
		expect(
			db.prepare('SELECT status FROM local_academy_invites WHERE id=?').get(localId)
		).toMatchObject({ status: 'local_only' });
	});
});
describe('Mongo-mode route compatibility — mocks only', () => {
	it('retains missing/invalid public load and unauthenticated action without real DB', async () => {
		mocks.sqlite = false;
		mocks.connect.mockResolvedValue(undefined);
		mocks.findInvite.mockReturnValue({ lean: async () => null });
		const anon: App.Locals = { user: null, session: null, academyMembership: null };
		expect(await read(anon, new URL(url))).toMatchObject({ kind: 'missing' });
		expect(mocks.connect).not.toHaveBeenCalled();
		const input = new URL(url);
		input.searchParams.set('token', fixtureMarker);
		expect(await read(anon, input)).toMatchObject({ kind: 'invalid' });
		expect(mocks.connect).toHaveBeenCalledTimes(1);
		expect(mocks.findInvite).toHaveBeenCalledTimes(1);
		expect(await submit(anon, post(fixtureMarker))).toMatchObject({ status: 401 });
		expect(mocks.connect).toHaveBeenCalledTimes(1);
		expect(mocks.consume).not.toHaveBeenCalled();
	});
	it('retains public/authenticated projection and delegates authenticated action only in Mongo mode', async () => {
		mocks.sqlite = false;
		mocks.connect.mockResolvedValue(undefined);
		mocks.findInvite.mockReturnValue({
			lean: async () => ({
				academyId: 'synthetic-academy',
				role: 'office',
				email: 'r45-recipient@example.test',
				expiresAt: new Date(Date.now() + 86400000)
			})
		});
		mocks.findAcademy.mockReturnValue({
			select: () => ({ lean: async () => ({ name: 'Synthetic academy', status: 'active' }) })
		});
		mocks.consume.mockResolvedValue({ ok: false, code: 'invalid' });
		const anon: App.Locals = { user: null, session: null, academyMembership: null };
		const actor: App.Locals = { ...anon, user: user('synthetic-recipient') };
		const input = new URL(url);
		input.searchParams.set('token', fixtureMarker);
		expect(await read(anon, input)).toMatchObject({
			kind: 'ok',
			acceptUi: 'need_login',
			academyName: 'Synthetic academy'
		});
		expect(await read(actor, input)).toMatchObject({ kind: 'ok', acceptUi: 'can_accept' });
		expect(await submit(actor, post(fixtureMarker))).toMatchObject({ status: 400 });
		expect(mocks.consume).toHaveBeenCalledTimes(1);
	});
});
