import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ensureSimulationSeed } from '$lib/simulation/sqlite';
import { simulationRouteAllowed, resolveActiveAcademyContext } from '$lib/server/active-academy';
import { load, actions } from '../../routes/academy-inquiry/+page.server';
import { load as layout } from '../../routes/+layout.server';
import { handle } from '../../hooks.server';

const mocks = vi.hoisted(() => ({
	sqlite: true,
	user: null as App.Locals['user'],
	connect: vi.fn(),
	create: vi.fn()
}));
vi.mock('$lib/server/simulation-mode', () => ({ isSqliteSimulationMode: () => mocks.sqlite }));
vi.mock('$lib/server/auth', () => ({
	isMockAuthMode: () => true,
	getAuth: () => ({ api: { getSession: async () => ({ user: mocks.user, session: null }) } })
}));
vi.mock('$lib/server/db', () => ({ default: mocks.connect }));
vi.mock('$lib/server/models/academy-inquiry', async (original) => ({
	...(await original<typeof import('$lib/server/models/academy-inquiry')>()),
	AcademyInquiry: { create: mocks.create }
}));
vi.mock('$app/paths', () => ({ resolve: (path: string) => path }));

const dir = mkdtempSync(join(tmpdir(), 'academy-r46-inquiry-'));
const path = join(dir, 'fixture.sqlite');
const previous = process.env.SIMULATION_DB_PATH;
const route = '/academy-inquiry';
const url = new URL('http://localhost' + route);
const branch = 'r46-branch';
const fields = {
	academyName: ' Synthetic R46 Academy ',
	contactName: ' Synthetic R46 Contact ',
	phone: '+82 10-0000-0046',
	email: ' R46@EXAMPLE.TEST ',
	region: ' Synthetic region ',
	memo: ' Synthetic memo '
};
let db: DatabaseSync;
beforeAll(() => {
	process.env.SIMULATION_DB_PATH = path;
	ensureSimulationSeed();
	db = new DatabaseSync(path);
	db.exec(
		"INSERT INTO academies(id,name,status) VALUES ('r46-branch','Synthetic branch','active')"
	);
	db.exec(
		"INSERT INTO memberships(user_id,academy_id,role) VALUES ('testuser','r46-branch','office'),('parent-kim','r46-branch','parent')"
	);
});
afterAll(() => {
	db?.close();
	if (previous === undefined) delete process.env.SIMULATION_DB_PATH;
	else process.env.SIMULATION_DB_PATH = previous;
	rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => {
	mocks.sqlite = true;
	mocks.user = null;
	vi.resetAllMocks();
	mocks.connect.mockImplementation(() => {
		throw Error('Mongo forbidden in local fixture');
	});
	mocks.create.mockImplementation(() => {
		throw Error('Mongo model forbidden in local fixture');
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
function protectedSnapshot() {
	return Object.fromEntries(
		Object.entries(snapshot()).filter(([name]) => name !== 'academy_inquiries')
	);
}
function rows() {
	return db.prepare('SELECT * FROM academy_inquiries ORDER BY rowid').all();
}
function user(id: string): NonNullable<App.Locals['user']> {
	return {
		id,
		name: 'Synthetic actor',
		email: 'actor@example.test',
		emailVerified: true,
		createdAt: new Date(0),
		updatedAt: new Date(0)
	};
}
async function context(id: string | null, academy?: string): Promise<App.Locals> {
	const ctx = id ? await resolveActiveAcademyContext(id, academy) : null;
	return {
		user: id ? user(id) : null,
		session: null,
		academyMembership: ctx?.membership ?? null,
		simulationAcademyId: ctx?.simulationAcademyId ?? null
	};
}
const action = actions.default!;
function submit(locals: App.Locals, body: Record<string, string> | FormData = fields) {
	return action({
		locals,
		url,
		request: new Request(url, {
			method: 'POST',
			body: body instanceof FormData ? body : new URLSearchParams(body)
		})
	} as Parameters<typeof action>[0]);
}
function noMongo() {
	expect(mocks.connect).not.toHaveBeenCalled();
	expect(mocks.create).not.toHaveBeenCalled();
}
describe('R46 public SQLite inquiry', () => {
	it('admits only the existing exact public routes and isolates layout for every selected context', async () => {
		const before = snapshot();
		const actors = [
			await context(null),
			await context('testuser', 'missing'),
			await context('testuser', 'academy-demo'),
			await context('testuser', branch),
			await context('parent-kim', branch)
		];
		for (const locals of actors) {
			for (const routeId of [route, route + '/success']) {
				expect(
					simulationRouteAllowed(
						locals.simulationAcademyId,
						locals.academyMembership?.role ?? null,
						routeId
					)
				).toBe(true);
				const input = new URL('http://localhost' + routeId);
				expect(await layout({ locals, url: input } as Parameters<typeof layout>[0])).toEqual({
					user: null,
					academyRole: null,
					navLinks: [],
					portalBrand: null,
					academySwitcher: null,
					simulationScopeLimited: false
				});
				mocks.user = locals.user;
				for (const method of routeId === route ? ['GET', 'HEAD', 'POST'] : ['GET', 'HEAD']) {
					const request = new Request(input, { method });
					const event = {
						locals: { user: null, session: null, academyMembership: null },
						cookies: { get: () => locals.simulationAcademyId ?? 'missing' },
						route: { id: routeId },
						url: input,
						request
					};
					const resolve = vi.fn(async () => new Response('fixture'));
					expect(
						(await handle({ event, resolve } as unknown as Parameters<typeof handle>[0])).status
					).toBe(200);
					expect(resolve).toHaveBeenCalledTimes(1);
				}
			}
			expect(await load({ locals, url } as Parameters<typeof load>[0])).toEqual({});
		}
		expect(simulationRouteAllowed(null, null, route + '/other')).toBe(false);
		expect(simulationRouteAllowed(branch, 'office', '/platform/inquiries')).toBe(false);
		expect(simulationRouteAllowed('academy-demo', 'super_admin', '/invite/accept')).toBe(false);
		noMongo();
		expect(snapshot()).toEqual(before);
	});
	it('writes one new platform-level row per valid request, normalizes fields, and redirects only after persistence', async () => {
		const before = protectedSnapshot();
		const start = rows().length;
		const actors = [
			await context(null),
			await context('testuser', 'academy-demo'),
			await context('testuser', branch),
			await context('parent-kim', branch)
		];
		const ids = new Set<unknown>();
		for (const [i, locals] of actors.entries()) {
			const payload = { ...fields, memo: i === 0 ? fields.memo : '  ' };
			if (i === 2) delete (payload as Partial<typeof fields>).memo;
			const now = Date.now();
			await expect(submit(locals, payload)).rejects.toMatchObject({
				status: 303,
				location: '/academy-inquiry/success'
			});
			const all = rows();
			expect(all).toHaveLength(start + i + 1);
			const row = all.at(-1)!;
			expect(row).toMatchObject({
				academy_name: 'Synthetic R46 Academy',
				contact_name: 'Synthetic R46 Contact',
				phone: '01000000046',
				email: 'r46@example.test',
				region: 'Synthetic region',
				memo: i === 0 ? 'Synthetic memo' : null,
				status: 'new',
				academy_id: null,
				trial_days: null,
				processed_by_user_id: null,
				processed_at: null
			});
			expect(typeof row.id).toBe('string');
			expect(ids.has(row.id)).toBe(false);
			ids.add(row.id);
			expect(Date.parse(String(row.created_at))).toBeGreaterThanOrEqual(now);
			expect(row.updated_at).toBe(row.created_at);
			expect(protectedSnapshot()).toEqual(before);
		}
		noMongo();
	});
	it('rejects missing, invalid, forged, repeated and file inputs with no writes', async () => {
		const locals = await context(null);
		const before = snapshot();
		for (const key of ['academyName', 'contactName', 'phone', 'email', 'region'] as const) {
			const omitted: Partial<typeof fields> = { ...fields };
			delete omitted[key];
			expect(await submit(locals, omitted as Record<string, string>)).toMatchObject({
				status: 400
			});
			expect(await submit(locals, { ...fields, [key]: '  ' })).toMatchObject({ status: 400 });
		}
		const patches: Record<string, string>[] = [
			{ phone: 'bad' },
			{ email: 'bad' },
			{ email: 'a'.repeat(255) + '@example.test' },
			{ status: 'approved' },
			{ academyId: branch },
			{ trialDays: '7' },
			{ processedByUserId: 'forged' },
			{ processedAt: '2026-01-01' },
			{ role: 'super_admin' },
			{ actor: 'forged' },
			{ id: 'forged' },
			{ createdAt: '2026-01-01' }
		];
		for (const patch of patches)
			expect(await submit(locals, { ...fields, ...patch })).toMatchObject({ status: 400 });
		for (const kind of ['duplicate', 'file']) {
			const form = new FormData();
			for (const [k, v] of Object.entries(fields)) form.set(k, v);
			if (kind === 'duplicate') form.append('email', 'second@example.test');
			else form.set('memo', new Blob(['synthetic']), 'fixture.txt');
			expect(await submit(locals, form)).toMatchObject({ status: 400 });
		}
		const invalid = new Request(url, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: '{}'
		});
		expect(
			await action({ locals, url, request: invalid } as Parameters<typeof action>[0])
		).toMatchObject({ status: 400 });
		noMongo();
		expect(snapshot()).toEqual(before);
	});
	it('does not report successful submission if SQLite insert fails, with rollback and no other effects', async () => {
		const before = snapshot();
		db.exec(
			"CREATE TRIGGER r46_fail_inquiry AFTER INSERT ON academy_inquiries BEGIN SELECT RAISE(ABORT,'synthetic rollback'); END"
		);
		try {
			expect(await submit(await context(null))).toMatchObject({ status: 500 });
			expect(snapshot()).toEqual(before);
			noMongo();
		} finally {
			db.exec('DROP TRIGGER r46_fail_inquiry');
		}
	});
});
describe('Existing Mongo inquiry contract — mocks only', () => {
	it('preserves normalized creation and redirect, validation and DB-failure behavior', async () => {
		mocks.sqlite = false;
		mocks.connect.mockResolvedValue(undefined);
		mocks.create.mockResolvedValue({});
		const locals: App.Locals = { user: null, session: null, academyMembership: null };
		expect(await submit(locals, { ...fields, email: 'bad' })).toMatchObject({ status: 400 });
		expect(mocks.connect).not.toHaveBeenCalled();
		await expect(submit(locals)).rejects.toMatchObject({
			status: 303,
			location: '/academy-inquiry/success'
		});
		expect(mocks.connect).toHaveBeenCalledTimes(1);
		expect(mocks.create).toHaveBeenCalledExactlyOnceWith({
			academyName: 'Synthetic R46 Academy',
			contactName: 'Synthetic R46 Contact',
			phone: '01000000046',
			email: 'r46@example.test',
			region: 'Synthetic region',
			memo: 'Synthetic memo',
			status: 'new'
		});
		mocks.create.mockRejectedValueOnce(Error('synthetic database error'));
		const log = vi.spyOn(console, 'error').mockImplementation(() => {});
		try {
			expect(await submit(locals)).toMatchObject({ status: 500 });
		} finally {
			log.mockRestore();
		}
	});
});
