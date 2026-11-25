import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ensureSimulationSeed } from '$lib/simulation/sqlite';
import { simulationRouteAllowed, resolveActiveAcademyContext } from '$lib/server/active-academy';
import { load, actions } from '../../routes/platform/inquiries/+page.server';
import { actions as publicActions } from '../../routes/academy-inquiry/+page.server';
import { load as layout } from '../../routes/+layout.server';
import { handle } from '../../hooks.server';

const mocks = vi.hoisted(() => ({
	sqlite: true,
	user: null as App.Locals['user'],
	connect: vi.fn(),
	find: vi.fn(),
	findById: vi.fn(),
	create: vi.fn(),
	findInvites: vi.fn(),
	trial: vi.fn(),
	active: vi.fn(),
	send: vi.fn()
}));
vi.mock('$lib/server/simulation-mode', () => ({ isSqliteSimulationMode: () => mocks.sqlite }));
vi.mock('$lib/server/auth', () => ({
	isMockAuthMode: () => true,
	getAuth: () => ({ api: { getSession: async () => ({ user: mocks.user, session: null }) } })
}));
vi.mock('$lib/server/db', () => ({ default: mocks.connect }));
vi.mock('$lib/server/models/academy-inquiry', async (original) => ({
	...(await original<typeof import('$lib/server/models/academy-inquiry')>()),
	AcademyInquiry: { find: mocks.find, findById: mocks.findById, create: mocks.create }
}));
vi.mock('$lib/server/models/academy-invite', async (original) => ({
	...(await original<typeof import('$lib/server/models/academy-invite')>()),
	AcademyInvite: { find: mocks.findInvites }
}));
vi.mock('$lib/server/platform-inquiry-approve', () => ({
	approveInquiryToTrial: mocks.trial,
	approveInquiryToActive: mocks.active,
	PlatformInquiryApproveError: Error
}));
vi.mock('$lib/server/invite-mail', async (original) => ({
	...(await original<typeof import('$lib/server/invite-mail')>()),
	sendAcademyInviteEmail: mocks.send
}));
vi.mock('$app/paths', () => ({ resolve: (path: string) => path }));

const dir = mkdtempSync(join(tmpdir(), 'academy-r47-inquiries-'));
const path = join(dir, 'fixture.sqlite');
const prior = process.env.SIMULATION_DB_PATH;
const demo = 'academy-demo',
	branch = 'r47-branch';
const route = '/platform/inquiries';
const url = new URL('http://localhost' + route);
let db: DatabaseSync;
const fields = {
	academyName: 'Synthetic R47 public',
	contactName: 'Synthetic contact',
	phone: '010-0000-0047',
	email: 'R47@EXAMPLE.TEST',
	region: 'Synthetic region',
	memo: 'Synthetic memo'
};
const statuses = ['new', 'contacted', 'trial', 'approved', 'rejected'] as const;
beforeAll(async () => {
	process.env.SIMULATION_DB_PATH = path;
	ensureSimulationSeed();
	db = new DatabaseSync(path);
	db.exec(
		"INSERT INTO academies(id,name,status) VALUES ('r47-branch','Synthetic branch','active')"
	);
	db.exec(
		"INSERT INTO users(id,name,email) VALUES ('r47-office','Synthetic office','office@example.test'),('r47-orphan','Synthetic orphan','orphan@example.test')"
	);
	db.exec(
		"INSERT INTO memberships(user_id,academy_id,role) VALUES ('r47-office','academy-demo','office'),('superadmin','r47-branch','super_admin')"
	);
	const insert = db.prepare(
		'INSERT INTO academy_inquiries(id,academy_name,contact_name,phone,email,region,memo,status,trial_days,academy_id,processed_by_user_id,processed_at,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)'
	);
	for (const [i, status] of statuses.entries()) {
		const date = new Date(Date.UTC(2020, 0, i + 1)).toISOString();
		insert.run(
			'r47-' + status,
			'Synthetic ' + status,
			'Synthetic contact',
			'01000000047',
			'r47@example.test',
			'Synthetic region',
			null,
			status,
			status === 'trial' ? 7 : null,
			status === 'trial' || status === 'approved' ? branch : null,
			'private-processor',
			status === 'new' ? null : date,
			date,
			date
		);
	}
	// Simulate a legacy dangling reference without changing the production schema.
	db.exec('PRAGMA foreign_keys=OFF');
	insert.run(
		'r47-dangling',
		'Synthetic dangling',
		'Synthetic contact',
		'01000000047',
		'r47@example.test',
		'Synthetic region',
		null,
		'approved',
		null,
		'missing-academy',
		'private-processor',
		'bad-date',
		'2020-01-06T00:00:00.000Z',
		'2020-01-06T00:00:00.000Z'
	);
	db.exec('PRAGMA foreign_keys=ON');
	const action = publicActions.default!;
	await expect(
		action({
			request: new Request('http://localhost/academy-inquiry', {
				method: 'POST',
				body: new URLSearchParams(fields)
			})
		} as Parameters<typeof action>[0])
	).rejects.toMatchObject({ status: 303, location: '/academy-inquiry/success' });
});
afterAll(() => {
	db?.close();
	if (prior === undefined) delete process.env.SIMULATION_DB_PATH;
	else process.env.SIMULATION_DB_PATH = prior;
	rmSync(dir, { recursive: true, force: true });
});
function noMongo() {
	for (const fn of [
		mocks.connect,
		mocks.find,
		mocks.findById,
		mocks.create,
		mocks.findInvites,
		mocks.trial,
		mocks.active,
		mocks.send
	])
		expect(fn).not.toHaveBeenCalled();
}
beforeEach(() => {
	mocks.sqlite = true;
	mocks.user = null;
	vi.resetAllMocks();
	for (const fn of [
		mocks.connect,
		mocks.find,
		mocks.findById,
		mocks.create,
		mocks.findInvites,
		mocks.trial,
		mocks.active,
		mocks.send
	])
		fn.mockImplementation(() => {
			throw Error('Mongo/provider forbidden in fixture');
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
async function context(id: string | null = 'superadmin', academy = demo): Promise<App.Locals> {
	const ctx = id ? await resolveActiveAcademyContext(id, academy) : null;
	return {
		user: id ? user(id) : null,
		session: null,
		academyMembership: ctx?.membership ?? null,
		simulationAcademyId: ctx?.simulationAcademyId ?? null
	};
}
function read(locals: App.Locals, status?: string) {
	const input = new URL(url);
	if (status !== undefined) input.searchParams.set('status', status);
	return load({ locals, url: input } as Parameters<typeof load>[0]);
}
async function hooked(id: string | null, academy: string, method = 'GET') {
	mocks.user = id ? user(id) : null;
	const locals: App.Locals = { user: null, session: null, academyMembership: null };
	const event = {
		locals,
		cookies: { get: () => academy },
		route: { id: route },
		url,
		request: new Request(url, { method })
	};
	const resolve = vi.fn(async () => new Response('fixture'));
	return {
		locals,
		resolve,
		run: () => handle({ event, resolve } as unknown as Parameters<typeof handle>[0])
	};
}
describe('R47 persisted platform inquiry queue', () => {
	it('reads actual R46 submission and all statuses, newest first, safe linked academy and no credentials', async () => {
		const before = snapshot();
		const actor = await context();
		const data = await read(actor);
		expect(data).toMatchObject({
			localReadOnly: true,
			statusFilter: null,
			notice: null,
			noticeMessage: null
		});
		expect(data?.rows.map((r: { status: string }) => r.status)).toEqual([
			'new',
			'approved',
			'rejected',
			'approved',
			'trial',
			'contacted',
			'new'
		]);
		expect(data?.rows[0]).toMatchObject({
			academyName: 'Synthetic R47 public',
			email: 'r47@example.test',
			phone: '01000000047',
			memo: 'Synthetic memo',
			academyIdHex: null
		});
		expect(data?.rows.find((r: { id: string }) => r.id === 'r47-trial')).toMatchObject({
			academyIdHex: branch,
			trialDays: 7
		});
		expect(data?.rows.find((r: { id: string }) => r.id === 'r47-dangling')).toMatchObject({
			academyIdHex: null,
			processedAt: null
		});
		expect(JSON.stringify(data)).not.toContain('private-processor');
		for (const row of data?.rows ?? [])
			expect(row).toMatchObject({
				inviteToken: null,
				inviteExpiresAt: null,
				inviteAcceptUrl: null
			});
		for (const status of statuses) {
			const filtered = await read(actor, status);
			expect(filtered?.statusFilter).toBe(status);
			expect(filtered?.rows.length).toBeGreaterThan(0);
			expect(filtered?.rows.every((r: { status: string }) => r.status === status)).toBe(true);
		}
		expect((await read(actor, 'invalid'))?.rows).toEqual(data?.rows);
		expect(snapshot()).toEqual(before);
		noMongo();
	});
	it('returns an empty filtered queue and respects existing newest 200 limit', async () => {
		const actor = await context();
		db.exec("DELETE FROM academy_inquiries WHERE status='rejected'");
		try {
			expect((await read(actor, 'rejected'))?.rows).toEqual([]);
			const insert = db.prepare(
				"INSERT INTO academy_inquiries(id,academy_name,contact_name,phone,email,region,status,created_at,updated_at) VALUES (?,?,?,?,?,?,'contacted',?,?)"
			);
			for (let i = 0; i < 205; i++) {
				const date = new Date(Date.UTC(2021, 0, 1, 0, i)).toISOString();
				insert.run(
					'r47-limit-' + i,
					'Synthetic',
					'Synthetic',
					'01000000047',
					'r47@example.test',
					'Synthetic',
					date,
					date
				);
			}
			const before = snapshot();
			const data = await read(actor, 'contacted');
			expect(data?.rows).toHaveLength(200);
			expect(data?.rows[0]?.id).toBe('r47-limit-204');
			expect(data?.rows.at(-1)?.id).toBe('r47-limit-5');
			expect(snapshot()).toEqual(before);
			noMongo();
		} finally {
			db.exec("DELETE FROM academy_inquiries WHERE id LIKE 'r47-limit-%'");
			db.exec(
				"INSERT INTO academy_inquiries(id,academy_name,contact_name,phone,email,region,status,processed_by_user_id,processed_at,created_at,updated_at) VALUES ('r47-rejected','Synthetic rejected','Synthetic contact','01000000047','r47@example.test','Synthetic region','rejected','private-processor','2020-01-05T00:00:00.000Z','2020-01-05T00:00:00.000Z','2020-01-05T00:00:00.000Z')"
			);
		}
	});
	it('denies stale, forged, non-demo or missing authority and keeps hook/navigation scoped', async () => {
		const admin = await context();
		const before = snapshot();
		for (const id of ['testuser', 'r47-office', 'teacher-demo', 'parent-kim', 'r47-orphan', null]) {
			const actor = await context(id);
			await expect(read(actor)).rejects.toMatchObject({ status: id ? 403 : 401 });
			if (id)
				await expect(
					read({ ...actor, academyMembership: admin.academyMembership, simulationAcademyId: demo })
				).rejects.toMatchObject({ status: 403 });
			const h = await hooked(id, demo);
			await expect(h.run()).rejects.toMatchObject({ status: 403 });
			expect(h.resolve).not.toHaveBeenCalled();
		}
		await expect(read(await context('superadmin', branch))).rejects.toMatchObject({ status: 403 });
		await expect(read({ ...admin, simulationAcademyId: null })).rejects.toMatchObject({
			status: 403
		});
		expect(simulationRouteAllowed(branch, 'super_admin', route)).toBe(false);
		expect(simulationRouteAllowed(demo, 'academy_admin', route)).toBe(false);
		const valid = await hooked('superadmin', demo);
		expect((await valid.run()).status).toBe(200);
		expect(
			(await layout({ locals: valid.locals, url } as Parameters<typeof layout>[0]))?.navLinks
		).toContainEqual(expect.objectContaining({ href: '/platform' }));
		const nonDemo = await hooked('superadmin', branch);
		await expect(nonDemo.run()).rejects.toMatchObject({ status: 403 });
		db.exec(
			"UPDATE memberships SET role='office' WHERE user_id='superadmin' AND academy_id='academy-demo'"
		);
		try {
			await expect(read(admin)).rejects.toMatchObject({ status: 403 });
		} finally {
			db.exec(
				"UPDATE memberships SET role='super_admin' WHERE user_id='superadmin' AND academy_id='academy-demo'"
			);
		}
		db.exec("DELETE FROM memberships WHERE user_id='superadmin' AND academy_id='academy-demo'");
		try {
			await expect(read(admin)).rejects.toMatchObject({ status: 403 });
		} finally {
			db.exec(
				"INSERT INTO memberships(user_id,academy_id,role) VALUES ('superadmin','academy-demo','super_admin')"
			);
		}
		expect(snapshot().academy_inquiries).toEqual(before.academy_inquiries);
		noMongo();
	});
	it('denies every unsupported mutation before parsing or database/provider access', async () => {
		const before = snapshot();
		const actor = await context();
		for (const action of Object.values(actions)) {
			const request = {
				formData: vi.fn(() => {
					throw Error('body parsed');
				})
			} as unknown as Request;
			expect(
				await action({ locals: actor, request, url } as Parameters<typeof action>[0])
			).toMatchObject({ status: 403 });
			expect(request.formData).not.toHaveBeenCalled();
		}
		for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']) {
			const h = await hooked('superadmin', demo, method);
			await expect(h.run()).rejects.toMatchObject({ status: 405 });
			expect(h.resolve).not.toHaveBeenCalled();
		}
		expect((await (await hooked('superadmin', demo, 'HEAD')).run()).status).toBe(200);
		expect(snapshot()).toEqual(before);
		noMongo();
	});
});
describe('Mongo compatibility — mocked only', () => {
	it('preserves status filter, sort, limit and projection', async () => {
		const actor = await context();
		mocks.sqlite = false;
		mocks.connect.mockResolvedValue(undefined);
		const sort = vi.fn(),
			limit = vi.fn(),
			lean = vi.fn(async () => [
				{
					_id: 'synthetic-id',
					academyName: 'Synthetic',
					contactName: 'Synthetic',
					phone: '01000000047',
					email: 'r47@example.test',
					region: 'Synthetic',
					status: 'new',
					createdAt: new Date(0)
				}
			]);
		sort.mockReturnValue({ limit });
		limit.mockReturnValue({ lean });
		mocks.find.mockReturnValue({ sort });
		const result = await read(actor, 'new');
		expect(mocks.find).toHaveBeenCalledWith({ status: 'new' });
		expect(sort).toHaveBeenCalledWith({ createdAt: -1 });
		expect(limit).toHaveBeenCalledWith(200);
		expect(result?.rows[0]).toMatchObject({
			id: 'synthetic-id',
			status: 'new',
			academyIdHex: null
		});
		expect(mocks.findInvites).not.toHaveBeenCalled();
	});
});
