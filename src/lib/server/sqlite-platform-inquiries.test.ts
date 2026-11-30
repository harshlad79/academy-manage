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
	const legacy = new DatabaseSync(path);
	legacy.exec(`CREATE TABLE academies (id TEXT PRIMARY KEY,name TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'active',trial_ends_at TEXT);
	INSERT INTO academies(id,name,status) VALUES ('r2-legacy','Synthetic legacy','active');
	CREATE TABLE IF NOT EXISTS local_academy_invites (
			id TEXT PRIMARY KEY,
			academy_id TEXT NOT NULL REFERENCES academies(id),
			email TEXT,
			phone TEXT,
			role TEXT NOT NULL CHECK(role IN ('office','teacher','parent')),
			linked_teacher_id TEXT,
			created_by_user_id TEXT NOT NULL,
			created_at TEXT NOT NULL,
			expires_at TEXT NOT NULL,
			status TEXT NOT NULL CHECK(status='local_only'),
			UNIQUE(academy_id,email),
			UNIQUE(academy_id,phone),
			CHECK ((role='parent' AND phone IS NOT NULL AND email IS NULL) OR
				(role IN ('office','teacher') AND email IS NOT NULL AND phone IS NULL)),
			CHECK (role='teacher' OR linked_teacher_id IS NULL)
		);
	INSERT INTO local_academy_invites(id,academy_id,email,role,created_by_user_id,created_at,expires_at,status) VALUES ('r2-legacy-invite','r2-legacy','legacy@example.test','office','superadmin','2020-01-01T00:00:00.000Z','2020-01-15T00:00:00.000Z','local_only');`);
	legacy.close();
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
async function hooked(id: string | null, academy: string, method = 'GET', search = '') {
	mocks.user = id ? user(id) : null;
	const locals: App.Locals = { user: null, session: null, academyMembership: null };
	const input = new URL(url);
	input.search = search;
	const event = {
		locals,
		cookies: { get: () => academy },
		route: { id: route },
		url: input,
		request: new Request(input, { method })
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
		for (const [name, action] of Object.entries(actions)) {
			if (
				name === 'markContacted' ||
				name === 'reject' ||
				name === 'approveActive' ||
				name === 'approveTrial'
			)
				continue;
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

const mark = actions.markContacted!;
function markRequest(locals: App.Locals, body: FormData | URLSearchParams | Request) {
	const input = new URL(url);
	input.search = '?/markContacted';
	const request = body instanceof Request ? body : new Request(input, { method: 'POST', body });
	return mark({ locals, request, url: input } as Parameters<typeof mark>[0]);
}
function markId(locals: App.Locals, id: string) {
	return markRequest(locals, new URLSearchParams({ inquiryId: id }));
}
function inquiryId() {
	return String(
		db.prepare("SELECT id FROM academy_inquiries WHERE academy_name='Synthetic R47 public'").get()
			?.id
	);
}
function otherTables() {
	return Object.fromEntries(
		Object.entries(snapshot()).filter(([name]) => name !== 'academy_inquiries')
	);
}
const syntheticId = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');

describe('R48 status-only local contact marker', () => {
	it('marks the actual R46 submission once and reads contacted status through R47', async () => {
		const actor = await context();
		const id = inquiryId();
		const before = snapshot();
		const row = db.prepare('SELECT * FROM academy_inquiries WHERE id=?').get(id)!;
		// Force an older timestamp so a successful change is observable even on a fast clock.
		db.prepare('UPDATE academy_inquiries SET updated_at=? WHERE id=?').run(
			'2020-01-01T00:00:00.000Z',
			id
		);
		const original = db.prepare('SELECT * FROM academy_inquiries WHERE id=?').get(id)!;
		const untouched = otherTables();
		const otherRows = db
			.prepare('SELECT * FROM academy_inquiries WHERE id<>? ORDER BY rowid')
			.all(id);
		try {
			await expect(markId(actor, id)).rejects.toMatchObject({
				status: 303,
				location: '/platform/inquiries'
			});
			const after = db.prepare('SELECT * FROM academy_inquiries WHERE id=?').get(id)!;
			expect(after).toEqual({ ...original, status: 'contacted', updated_at: after.updated_at });
			expect(Date.parse(String(after.updated_at))).toBeGreaterThan(
				Date.parse(String(original.updated_at))
			);
			expect((await read(actor, 'contacted'))?.rows).toEqual(
				expect.arrayContaining([expect.objectContaining({ id, status: 'contacted' })])
			);
			expect((await read(actor, 'new'))?.rows).not.toEqual(
				expect.arrayContaining([expect.objectContaining({ id })])
			);
			const stable = snapshot();
			expect(await markId(actor, id)).toMatchObject({ status: 400 });
			expect(snapshot()).toEqual(stable);
			expect(otherTables()).toEqual(untouched);
			expect(
				db.prepare('SELECT * FROM academy_inquiries WHERE id<>? ORDER BY rowid').all(id)
			).toEqual(otherRows);
			noMongo();
		} finally {
			db.prepare('UPDATE academy_inquiries SET status=?,updated_at=? WHERE id=?').run(
				String(row.status),
				String(row.updated_at),
				id
			);
		}
		expect(snapshot()).toEqual(before);
	});
	it('rejects non-new statuses, missing and malformed IDs, duplicate/file/forged fields without effects', async () => {
		const actor = await context();
		const id = inquiryId();
		const insert = db.prepare(
			'INSERT INTO academy_inquiries(id,academy_name,contact_name,phone,email,region,status,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)'
		);
		const date = '2020-01-01T00:00:00.000Z';
		for (const [i, status] of statuses.slice(1).entries())
			insert.run(
				syntheticId(i + 1),
				'Synthetic',
				'Synthetic',
				'01000000047',
				'r47@example.test',
				'Synthetic',
				status,
				date,
				date
			);
		try {
			const before = snapshot();
			for (let i = 1; i <= 4; i++)
				expect(await markId(actor, syntheticId(i))).toMatchObject({ status: 400 });
			expect(await markId(actor, syntheticId(99))).toMatchObject({ status: 404 });
			for (const bad of [
				'',
				'bad',
				' ' + id,
				id + ' ',
				id.toUpperCase(),
				'r47-new',
				'000000000000000000000000'
			])
				expect(await markId(actor, bad)).toMatchObject({ status: 400 });
			for (const values of [
				[],
				[
					['inquiryId', id],
					['inquiryId', id]
				],
				[
					['inquiryId', id],
					['status', 'approved']
				],
				[
					['inquiryId', id],
					['actor', 'superadmin']
				],
				[
					['inquiryId', id],
					['academyId', branch]
				]
			])
				expect(await markRequest(actor, new URLSearchParams(values))).toMatchObject({
					status: 400
				});
			const file = new FormData();
			file.set('inquiryId', new Blob(['synthetic']), 'fixture.txt');
			expect(await markRequest(actor, file)).toMatchObject({ status: 400 });
			expect(
				await markRequest(
					actor,
					new Request(url, {
						method: 'POST',
						headers: { 'content-type': 'application/json' },
						body: '{}'
					})
				)
			).toMatchObject({ status: 400 });
			expect(snapshot()).toEqual(before);
			noMongo();
		} finally {
			for (let i = 1; i <= 4; i++)
				db.prepare('DELETE FROM academy_inquiries WHERE id=?').run(syntheticId(i));
		}
	});
	it('denies unauthorized, forged, revoked and non-demo actors; permits only exact authorized POST', async () => {
		const admin = await context();
		const id = inquiryId();
		const before = snapshot();
		for (const who of [
			'testuser',
			'r47-office',
			'teacher-demo',
			'parent-kim',
			'r47-orphan',
			null
		]) {
			const actor = await context(who);
			await expect(markId(actor, id)).rejects.toMatchObject({ status: who ? 403 : 401 });
			if (who)
				expect(
					await markId(
						{ ...actor, academyMembership: admin.academyMembership, simulationAcademyId: demo },
						id
					)
				).toMatchObject({ status: 403 });
			const h = await hooked(who, demo, 'POST', '?/markContacted');
			await expect(h.run()).rejects.toMatchObject({ status: 403 });
			expect(h.resolve).not.toHaveBeenCalled();
		}
		expect(await markId(await context('superadmin', branch), id)).toMatchObject({ status: 403 });
		expect(await markId({ ...admin, simulationAcademyId: null }, id)).toMatchObject({
			status: 403
		});
		db.exec(
			"UPDATE memberships SET role='office' WHERE user_id='superadmin' AND academy_id='academy-demo'"
		);
		try {
			expect(await markId(admin, id)).toMatchObject({ status: 403 });
		} finally {
			db.exec(
				"UPDATE memberships SET role='super_admin' WHERE user_id='superadmin' AND academy_id='academy-demo'"
			);
		}
		db.exec("DELETE FROM memberships WHERE user_id='superadmin' AND academy_id='academy-demo'");
		try {
			expect(await markId(admin, id)).toMatchObject({ status: 403 });
		} finally {
			db.exec(
				"INSERT INTO memberships(user_id,academy_id,role) VALUES ('superadmin','academy-demo','super_admin')"
			);
		}
		const valid = await hooked('superadmin', demo, 'POST', '?/markContacted');
		expect((await valid.run()).status).toBe(200);
		expect(valid.resolve).toHaveBeenCalledTimes(1);
		for (const search of [
			'?/markContacted&extra=1',
			'?/reject&extra=1',
			'?/approveTrial&extra=1',
			'?/approveActive&extra=1',
			'?/markContacted=',
			''
		]) {
			const h = await hooked('superadmin', demo, 'POST', search);
			await expect(h.run()).rejects.toMatchObject({ status: 405 });
			expect(h.resolve).not.toHaveBeenCalled();
		}
		await expect(
			(await hooked('superadmin', branch, 'POST', '?/markContacted')).run()
		).rejects.toMatchObject({ status: 403 });
		const after = snapshot();
		for (const name of Object.keys(before)) {
			if (name === 'memberships')
				expect(after[name].map((row) => JSON.stringify(row)).sort()).toEqual(
					before[name].map((row) => JSON.stringify(row)).sort()
				);
			else expect(after[name]).toEqual(before[name]);
		}
		expect(snapshot().academy_inquiries).toEqual(before.academy_inquiries);
		noMongo();
	});
	it('rolls back on update failure with no success or protected changes', async () => {
		const actor = await context(),
			id = inquiryId();
		const before = snapshot();
		db.exec(
			"CREATE TRIGGER r48_fail AFTER UPDATE ON academy_inquiries BEGIN SELECT RAISE(ABORT,'synthetic rollback'); END"
		);
		try {
			expect(await markId(actor, id)).toMatchObject({ status: 500 });
			expect(snapshot()).toEqual(before);
			noMongo();
		} finally {
			db.exec('DROP TRIGGER r48_fail');
		}
	});
	it('preserves Mongo markContacted behavior with mocks only', async () => {
		const actor = await context();
		mocks.sqlite = false;
		mocks.connect.mockResolvedValue(undefined);
		const doc = { status: 'new', save: vi.fn(async () => undefined) };
		mocks.findById.mockResolvedValue(doc);
		await expect(markId(actor, '000000000000000000000001')).rejects.toMatchObject({
			status: 303,
			location: '/platform/inquiries'
		});
		expect(doc.status).toBe('contacted');
		expect(doc.save).toHaveBeenCalledTimes(1);
		expect(await markId(actor, '000000000000000000000001')).toMatchObject({ status: 400 });
		expect(doc.save).toHaveBeenCalledTimes(1);
		expect(mocks.send).not.toHaveBeenCalled();
	});
});

const rejectInquiry = actions.reject!;
function rejectRequest(locals: App.Locals, body: FormData | URLSearchParams | Request) {
	const input = new URL(url);
	input.search = '?/reject';
	const request = body instanceof Request ? body : new Request(input, { method: 'POST', body });
	return rejectInquiry({ locals, request, url: input } as Parameters<typeof rejectInquiry>[0]);
}
function rejectId(locals: App.Locals, id: string) {
	return rejectRequest(locals, new URLSearchParams({ inquiryId: id }));
}
describe('R49 local inquiry rejection', () => {
	it('rejects actual R46 inquiry from either eligible state, preserving other fields and rows', async () => {
		const actor = await context(),
			id = inquiryId();
		const baseline = snapshot(),
			original = db.prepare('SELECT * FROM academy_inquiries WHERE id=?').get(id)!;
		try {
			for (const state of ['new', 'contacted']) {
				db.prepare(
					'UPDATE academy_inquiries SET status=?,processed_by_user_id=NULL,processed_at=NULL,updated_at=? WHERE id=?'
				).run(state, '2020-01-01T00:00:00.000Z', id);
				const before = db.prepare('SELECT * FROM academy_inquiries WHERE id=?').get(id)!;
				const others = db
					.prepare('SELECT * FROM academy_inquiries WHERE id<>? ORDER BY rowid')
					.all(id);
				const protectedTables = otherTables();
				expect((await read(actor, state))?.rows).toEqual(
					expect.arrayContaining([expect.objectContaining({ id, canReject: true })])
				);
				const now = Date.now();
				await expect(rejectId(actor, id)).rejects.toMatchObject({
					status: 303,
					location: '/platform/inquiries'
				});
				const after = db.prepare('SELECT * FROM academy_inquiries WHERE id=?').get(id)!;
				expect(after).toEqual({
					...before,
					status: 'rejected',
					processed_by_user_id: 'superadmin',
					processed_at: after.processed_at,
					updated_at: after.processed_at
				});
				expect(Date.parse(String(after.processed_at))).toBeGreaterThanOrEqual(now);
				expect(Date.parse(String(after.processed_at))).toBeLessThanOrEqual(Date.now());
				expect((await read(actor, 'rejected'))?.rows).toEqual(
					expect.arrayContaining([
						expect.objectContaining({
							id,
							status: 'rejected',
							processedAt: after.processed_at,
							canReject: false,
							canMarkContacted: false
						})
					])
				);
				expect((await read(actor, state))?.rows).not.toEqual(
					expect.arrayContaining([expect.objectContaining({ id })])
				);
				const stable = snapshot();
				expect(await rejectId(actor, id)).toMatchObject({ status: 400 });
				expect(await markId(actor, id)).toMatchObject({ status: 400 });
				expect(snapshot()).toEqual(stable);
				expect(otherTables()).toEqual(protectedTables);
				expect(
					db.prepare('SELECT * FROM academy_inquiries WHERE id<>? ORDER BY rowid').all(id)
				).toEqual(others);
			}
			noMongo();
		} finally {
			db.prepare(
				'UPDATE academy_inquiries SET status=?,processed_by_user_id=?,processed_at=?,updated_at=? WHERE id=?'
			).run(
				String(original.status),
				original.processed_by_user_id ?? null,
				original.processed_at ?? null,
				String(original.updated_at),
				id
			);
		}
		expect(snapshot()).toEqual(baseline);
	});
	it('rejects forbidden statuses and malformed, duplicate, file and forged inputs without writes', async () => {
		const actor = await context(),
			id = inquiryId(),
			date = '2020-01-01T00:00:00.000Z';
		const insert = db.prepare(
			'INSERT INTO academy_inquiries(id,academy_name,contact_name,phone,email,region,status,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)'
		);
		for (const [i, status] of ['trial', 'approved', 'rejected'].entries())
			insert.run(
				syntheticId(50 + i),
				'Synthetic',
				'Synthetic',
				'01000000047',
				'r47@example.test',
				'Synthetic',
				status,
				date,
				date
			);
		try {
			const before = snapshot();
			for (let i = 50; i < 53; i++)
				expect(await rejectId(actor, syntheticId(i))).toMatchObject({ status: 400 });
			expect(await rejectId(actor, syntheticId(99))).toMatchObject({ status: 404 });
			for (const bad of [
				'',
				'bad',
				' ' + id,
				id + ' ',
				id.toUpperCase(),
				'r47-new',
				'000000000000000000000000'
			])
				expect(await rejectId(actor, bad)).toMatchObject({ status: 400 });
			for (const values of [
				[],
				[
					['inquiryId', id],
					['inquiryId', id]
				],
				...['status', 'processedByUserId', 'processedAt', 'updatedAt', 'academyId', 'actor'].map(
					(key) => [
						['inquiryId', id],
						[key, 'forged']
					]
				)
			])
				expect(await rejectRequest(actor, new URLSearchParams(values))).toMatchObject({
					status: 400
				});
			const file = new FormData();
			file.set('inquiryId', new Blob(['synthetic']), 'fixture.txt');
			expect(await rejectRequest(actor, file)).toMatchObject({ status: 400 });
			expect(
				await rejectRequest(
					actor,
					new Request(url, {
						method: 'POST',
						headers: { 'content-type': 'application/json' },
						body: '{}'
					})
				)
			).toMatchObject({ status: 400 });
			expect(snapshot()).toEqual(before);
			noMongo();
		} finally {
			for (let i = 50; i < 53; i++)
				db.prepare('DELETE FROM academy_inquiries WHERE id=?').run(syntheticId(i));
		}
	});
	it('denies unauthorized, forged, revoked and non-demo authority; admits only exact reject POST', async () => {
		const admin = await context(),
			id = inquiryId(),
			before = snapshot();
		for (const who of [
			'testuser',
			'r47-office',
			'teacher-demo',
			'parent-kim',
			'r47-orphan',
			null
		]) {
			const actor = await context(who);
			await expect(rejectId(actor, id)).rejects.toMatchObject({ status: who ? 403 : 401 });
			if (who)
				expect(
					await rejectId(
						{ ...actor, academyMembership: admin.academyMembership, simulationAcademyId: demo },
						id
					)
				).toMatchObject({ status: 403 });
			const h = await hooked(who, demo, 'POST', '?/reject');
			await expect(h.run()).rejects.toMatchObject({ status: 403 });
			expect(h.resolve).not.toHaveBeenCalled();
		}
		expect(await rejectId(await context('superadmin', branch), id)).toMatchObject({ status: 403 });
		expect(await rejectId({ ...admin, simulationAcademyId: null }, id)).toMatchObject({
			status: 403
		});
		db.exec(
			"UPDATE memberships SET role='office' WHERE user_id='superadmin' AND academy_id='academy-demo'"
		);
		try {
			expect(await rejectId(admin, id)).toMatchObject({ status: 403 });
		} finally {
			db.exec(
				"UPDATE memberships SET role='super_admin' WHERE user_id='superadmin' AND academy_id='academy-demo'"
			);
		}
		db.exec("DELETE FROM memberships WHERE user_id='superadmin' AND academy_id='academy-demo'");
		try {
			expect(await rejectId(admin, id)).toMatchObject({ status: 403 });
		} finally {
			db.exec(
				"INSERT INTO memberships(user_id,academy_id,role) VALUES ('superadmin','academy-demo','super_admin')"
			);
		}
		const h = await hooked('superadmin', demo, 'POST', '?/reject');
		expect((await h.run()).status).toBe(200);
		expect(h.resolve).toHaveBeenCalledTimes(1);
		for (const query of [
			'?/reject&extra=1',
			'?/reject=',
			'?/approveTrial&extra=1',
			'?/approveActive&extra=1',
			''
		]) {
			const denied = await hooked('superadmin', demo, 'POST', query);
			await expect(denied.run()).rejects.toMatchObject({ status: 405 });
			expect(denied.resolve).not.toHaveBeenCalled();
		}
		await expect(
			(await hooked('superadmin', branch, 'POST', '?/reject')).run()
		).rejects.toMatchObject({ status: 403 });
		const after = snapshot();
		for (const name of Object.keys(before)) {
			if (name === 'memberships')
				expect(after[name].map((row) => JSON.stringify(row)).sort()).toEqual(
					before[name].map((row) => JSON.stringify(row)).sort()
				);
			else expect(after[name]).toEqual(before[name]);
		}
		noMongo();
	});
	it('rolls back all fields on a failed rejection', async () => {
		const actor = await context(),
			id = inquiryId(),
			before = snapshot();
		db.exec(
			"CREATE TRIGGER r49_fail AFTER UPDATE ON academy_inquiries BEGIN SELECT RAISE(ABORT,'synthetic rollback'); END"
		);
		try {
			expect(await rejectId(actor, id)).toMatchObject({ status: 500 });
			expect(snapshot()).toEqual(before);
			noMongo();
		} finally {
			db.exec('DROP TRIGGER r49_fail');
		}
	});
	it('preserves Mongo reject provenance and eligible state checks with mocks only', async () => {
		const actor = await context();
		mocks.sqlite = false;
		mocks.connect.mockResolvedValue(undefined);
		for (const state of ['new', 'contacted']) {
			const doc = {
				status: state,
				processedByUserId: undefined as string | undefined,
				processedAt: undefined as Date | undefined,
				save: vi.fn(async () => undefined)
			};
			mocks.findById.mockResolvedValue(doc);
			await expect(rejectId(actor, '000000000000000000000001')).rejects.toMatchObject({
				status: 303,
				location: '/platform/inquiries'
			});
			expect(doc.status).toBe('rejected');
			expect(doc.processedByUserId).toBe('superadmin');
			expect(doc.processedAt).toBeInstanceOf(Date);
			expect(doc.save).toHaveBeenCalledTimes(1);
			expect(await rejectId(actor, '000000000000000000000001')).toMatchObject({ status: 400 });
			expect(doc.save).toHaveBeenCalledTimes(1);
		}
		expect(mocks.send).not.toHaveBeenCalled();
	});
});

describe('SQLite active approval', () => {
	const target = 'r1-active-target';
	const id = syntheticId(501);
	const date = '2020-01-01T00:00:00.000Z';
	const approve = actions.approveActive!;
	function submit(
		locals: App.Locals,
		body: URLSearchParams | FormData = new URLSearchParams({ inquiryId: id })
	) {
		return approve({
			locals,
			request: new Request(url, { method: 'POST', body }),
			url
		} as Parameters<typeof approve>[0]);
	}
	function fixture(status = 'trial', academyStatus = 'trial') {
		db.prepare('INSERT INTO academies(id,name,status,trial_ends_at) VALUES (?,?,?,?)').run(
			target,
			'Synthetic trial',
			academyStatus,
			date
		);
		db.prepare(
			'INSERT INTO academy_inquiries(id,academy_name,contact_name,phone,email,region,status,trial_days,academy_id,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)'
		).run(
			id,
			'Synthetic trial',
			'Synthetic contact',
			'01000000047',
			'fixture@example.test',
			'Synthetic',
			status,
			7,
			target,
			date,
			date
		);
	}
	function cleanup() {
		db.prepare('DELETE FROM academy_inquiries WHERE id=?').run(id);
		db.prepare('DELETE FROM academies WHERE id=?').run(target);
	}
	it('converts only the linked trial academy and inquiry atomically, preserves all other rows, and rejects repeat', async () => {
		fixture();
		try {
			const actor = await context();
			const before = snapshot();
			expect(
				(await read(actor, 'trial'))?.rows.find((row: { id: string }) => row.id === id)
			).toMatchObject({
				canApproveActive: true
			});
			await expect(submit(actor)).rejects.toMatchObject({
				status: 303,
				location: '/platform/inquiries'
			});
			const after = snapshot();
			const approved = after.academy_inquiries.find((row) => row.id === id)!;
			expect(approved).toEqual({
				...before.academy_inquiries.find((row) => row.id === id),
				status: 'approved',
				processed_by_user_id: 'superadmin',
				processed_at: approved.updated_at,
				updated_at: approved.updated_at
			});
			expect(Date.parse(String(approved.processed_at))).toBeGreaterThan(Date.parse(date));
			expect(after.academies).toEqual(
				before.academies.map((row) =>
					row.id === target ? { ...row, status: 'active', trial_ends_at: null } : row
				)
			);
			expect(after.academy_inquiries.filter((row) => row.id !== id)).toEqual(
				before.academy_inquiries.filter((row) => row.id !== id)
			);
			for (const table of Object.keys(before))
				if (!['academies', 'academy_inquiries'].includes(table))
					expect(after[table]).toEqual(before[table]);
			expect(
				(await read(actor, 'approved'))?.rows.find((row: { id: string }) => row.id === id)
			).toMatchObject({
				canApproveActive: false,
				status: 'approved'
			});
			expect(await submit(actor)).toMatchObject({ status: 400 });
			expect(snapshot()).toEqual(after);
			noMongo();
		} finally {
			cleanup();
		}
	});
	it('rejects unauthorized, forged, stale and non-demo contexts, without effects', async () => {
		fixture();
		try {
			const admin = await context();
			const before = snapshot();
			for (const who of [
				'testuser',
				'r47-office',
				'teacher-demo',
				'parent-kim',
				'r47-orphan',
				null
			]) {
				const actor = await context(who);
				await expect(submit(actor)).rejects.toMatchObject({ status: who ? 403 : 401 });
				if (who)
					expect(
						await submit({
							...actor,
							academyMembership: admin.academyMembership,
							simulationAcademyId: demo
						})
					).toMatchObject({ status: 403 });
				const h = await hooked(who, demo, 'POST', '?/approveActive');
				await expect(h.run()).rejects.toMatchObject({ status: 403 });
				expect(h.resolve).not.toHaveBeenCalled();
			}
			expect(await submit(await context('superadmin', branch))).toMatchObject({ status: 403 });
			expect(await submit({ ...admin, simulationAcademyId: null })).toMatchObject({ status: 403 });
			db.exec(
				"UPDATE memberships SET role='office' WHERE user_id='superadmin' AND academy_id='academy-demo'"
			);
			try {
				expect(await submit(admin)).toMatchObject({ status: 403 });
			} finally {
				db.exec(
					"UPDATE memberships SET role='super_admin' WHERE user_id='superadmin' AND academy_id='academy-demo'"
				);
			}
			const valid = await hooked('superadmin', demo, 'POST', '?/approveActive');
			expect((await valid.run()).status).toBe(200);
			expect(valid.resolve).toHaveBeenCalledTimes(1);
			for (const query of [
				'?/approveActive&extra=1',
				'?/approveActive=',
				'?/approveTrial&extra=1'
			]) {
				const h = await hooked('superadmin', demo, 'POST', query);
				await expect(h.run()).rejects.toMatchObject({ status: 405 });
				expect(h.resolve).not.toHaveBeenCalled();
			}
			expect(snapshot()).toEqual(before);
			noMongo();
		} finally {
			cleanup();
		}
	});
	it('rejects invalid inputs, missing or non-trial inquiry and non-trial linked academy', async () => {
		fixture();
		try {
			const actor = await context();
			const before = snapshot();
			for (const body of [
				new URLSearchParams(),
				new URLSearchParams({ inquiryId: 'invalid' }),
				new URLSearchParams([
					['inquiryId', id],
					['inquiryId', id]
				]),
				new URLSearchParams({ inquiryId: id, academyId: branch })
			])
				expect(await submit(actor, body)).toMatchObject({ status: 400 });
			expect(
				await submit(actor, new URLSearchParams({ inquiryId: syntheticId(599) }))
			).toMatchObject({ status: 404 });
			expect(snapshot()).toEqual(before);
			for (const status of ['new', 'contacted', 'approved', 'rejected']) {
				db.prepare('UPDATE academy_inquiries SET status=? WHERE id=?').run(status, id);
				const stable = snapshot();
				expect(await submit(actor)).toMatchObject({ status: 400 });
				expect(snapshot()).toEqual(stable);
			}
			db.prepare("UPDATE academy_inquiries SET status='trial',academy_id=NULL WHERE id=?").run(id);
			const unlinked = snapshot();
			expect(await submit(actor)).toMatchObject({ status: 400 });
			expect(snapshot()).toEqual(unlinked);
			db.prepare('UPDATE academy_inquiries SET academy_id=? WHERE id=?').run(target, id);
			for (const status of ['active', 'inactive']) {
				db.prepare('UPDATE academies SET status=? WHERE id=?').run(status, target);
				const stable = snapshot();
				expect(await submit(actor)).toMatchObject({ status: 400 });
				expect(snapshot()).toEqual(stable);
			}
			noMongo();
		} finally {
			cleanup();
		}
	});
	it('rolls back both tables if second update fails', async () => {
		fixture();
		try {
			const actor = await context();
			const before = snapshot();
			db.exec(
				"CREATE TRIGGER r1_approval_failure AFTER UPDATE ON academy_inquiries BEGIN SELECT RAISE(ABORT,'synthetic rollback'); END"
			);
			try {
				expect(await submit(actor)).toMatchObject({ status: 500 });
				expect(snapshot()).toEqual(before);
				noMongo();
			} finally {
				db.exec('DROP TRIGGER r1_approval_failure');
			}
		} finally {
			cleanup();
		}
	});
});

describe('SQLite trial approval', () => {
	const id = syntheticId(601);
	const date = '2020-01-01T00:00:00.000Z';
	const approve = actions.approveTrial!;
	function submit(
		locals: App.Locals,
		body: URLSearchParams | FormData = new URLSearchParams({ inquiryId: id })
	) {
		return approve({
			locals,
			request: new Request(url, { method: 'POST', body }),
			url
		} as Parameters<typeof approve>[0]);
	}
	function fixture(status = 'new') {
		db.prepare(
			'INSERT INTO academy_inquiries(id,academy_name,contact_name,phone,email,region,status,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)'
		).run(
			id,
			'Synthetic trial R2',
			'Synthetic contact',
			'01000000047',
			'trial@example.test',
			'Synthetic',
			status,
			date,
			date
		);
	}
	function cleanup() {
		const linked = db
			.prepare('SELECT academy_id FROM academy_inquiries WHERE id=?')
			.get(id)?.academy_id;
		db.prepare('DELETE FROM academy_inquiries WHERE id=?').run(id);
		if (typeof linked === 'string' && linked.startsWith('academy-') && linked !== demo) {
			db.prepare('DELETE FROM local_academy_invites WHERE academy_id=?').run(linked);
			db.prepare('DELETE FROM memberships WHERE academy_id=?').run(linked);
			db.prepare('DELETE FROM academies WHERE id=?').run(linked);
		}
	}
	it('migrates previous local invitation schema without losing existing records or relaxing channel rules', () => {
		expect(
			db.prepare("SELECT * FROM local_academy_invites WHERE id='r2-legacy-invite'").get()
		).toEqual({
			id: 'r2-legacy-invite',
			academy_id: 'r2-legacy',
			email: 'legacy@example.test',
			phone: null,
			role: 'office',
			linked_teacher_id: null,
			created_by_user_id: 'superadmin',
			created_at: date,
			expires_at: '2020-01-15T00:00:00.000Z',
			status: 'local_only'
		});
		const before = snapshot();
		expect(() =>
			db
				.prepare(
					"INSERT INTO local_academy_invites(id,academy_id,phone,role,created_by_user_id,created_at,expires_at,status) VALUES (?,? ,?,'academy_admin',?,?,?,'local_only')"
				)
				.run('r2-invalid', 'r2-legacy', '01000000047', 'superadmin', date, date)
		).toThrow();
		expect(snapshot()).toEqual(before);
	});
	it.each([
		['new', undefined, 7],
		['contacted', '3', 3]
	] as const)(
		'approves %s, creates only linked academy, creator membership and local principal metadata, then converts to active',
		async (status, raw, days) => {
			fixture(status);
			try {
				const actor = await context();
				const before = snapshot();
				expect(
					(await read(actor, status))?.rows.find((row: { id: string }) => row.id === id)
				).toMatchObject({ canApproveTrial: true });
				const body = new URLSearchParams({ inquiryId: id });
				if (raw !== undefined) body.set('trialDays', raw);
				await expect(submit(actor, body)).rejects.toMatchObject({
					status: 303,
					location: '/platform/inquiries'
				});
				const after = snapshot(),
					row = after.academy_inquiries.find((r) => r.id === id)!;
				const academyId = String(row.academy_id);
				expect(academyId).toMatch(/^academy-/);
				const created = after.academies.find((r) => r.id === academyId)!;
				const expectedEnd = new Date(String(row.processed_at));
				expectedEnd.setDate(expectedEnd.getDate() + days);
				expect(created).toEqual({
					id: academyId,
					name: 'Synthetic trial R2',
					status: 'trial',
					trial_ends_at: expectedEnd.toISOString()
				});
				expect(row).toEqual({
					...before.academy_inquiries.find((r) => r.id === id),
					status: 'trial',
					academy_id: academyId,
					trial_days: days,
					processed_by_user_id: 'superadmin',
					processed_at: row.updated_at,
					updated_at: row.updated_at
				});
				expect(after.academies.filter((r) => r.id !== academyId)).toEqual(before.academies);
				expect(after.memberships.filter((r) => r.academy_id === academyId)).toEqual([
					{
						user_id: 'superadmin',
						academy_id: academyId,
						role: 'super_admin',
						linked_teacher_id: null
					}
				]);
				expect(after.memberships.filter((r) => r.academy_id !== academyId)).toEqual(
					before.memberships
				);
				const invites = after.local_academy_invites.filter((r) => r.academy_id === academyId);
				expect(invites).toHaveLength(1);
				expect(invites[0]).toMatchObject({
					email: 'trial@example.test',
					phone: null,
					role: 'academy_admin',
					linked_teacher_id: null,
					created_by_user_id: 'superadmin',
					created_at: row.processed_at,
					status: 'local_only'
				});
				expect(
					Date.parse(String(invites[0].expires_at)) - Date.parse(String(invites[0].created_at))
				).toBeGreaterThan(13 * 86400000);
				expect(
					Date.parse(String(invites[0].expires_at)) - Date.parse(String(invites[0].created_at))
				).toBeLessThan(15 * 86400000);
				expect(after.local_academy_invites.filter((r) => r.academy_id !== academyId)).toEqual(
					before.local_academy_invites
				);
				expect(after.academy_inquiries.filter((r) => r.id !== id)).toEqual(
					before.academy_inquiries.filter((r) => r.id !== id)
				);
				for (const table of Object.keys(before))
					if (
						!['academies', 'memberships', 'local_academy_invites', 'academy_inquiries'].includes(
							table
						)
					)
						expect(after[table]).toEqual(before[table]);
				expect(
					(await read(actor, 'trial'))?.rows.find((r: { id: string }) => r.id === id)
				).toMatchObject({
					canApproveTrial: false,
					canApproveActive: true,
					inviteExpiresAt: invites[0].expires_at,
					inviteAcceptUrl: null
				});
				expect(await submit(actor, body)).toMatchObject({ status: 400 });
				expect(snapshot()).toEqual(after);
				const active = actions.approveActive!;
				await expect(
					active({
						locals: actor,
						request: new Request(url, {
							method: 'POST',
							body: new URLSearchParams({ inquiryId: id })
						}),
						url
					} as Parameters<typeof active>[0])
				).rejects.toMatchObject({ status: 303 });
				expect(
					db.prepare('SELECT status,trial_ends_at FROM academies WHERE id=?').get(academyId)
				).toEqual({ status: 'active', trial_ends_at: null });
				expect(snapshot().local_academy_invites).toEqual(after.local_academy_invites);
				noMongo();
			} finally {
				cleanup();
			}
		}
	);
	it('denies unauthorized and forged actors, revoked authority and wrong selected tenant', async () => {
		fixture();
		try {
			const admin = await context();
			const before = snapshot();
			for (const who of [
				'testuser',
				'r47-office',
				'teacher-demo',
				'parent-kim',
				'r47-orphan',
				null
			]) {
				const actor = await context(who);
				await expect(submit(actor)).rejects.toMatchObject({ status: who ? 403 : 401 });
				if (who)
					expect(
						await submit({
							...actor,
							academyMembership: admin.academyMembership,
							simulationAcademyId: demo
						})
					).toMatchObject({ status: 403 });
				const h = await hooked(who, demo, 'POST', '?/approveTrial');
				await expect(h.run()).rejects.toMatchObject({ status: 403 });
				expect(h.resolve).not.toHaveBeenCalled();
			}
			expect(await submit(await context('superadmin', branch))).toMatchObject({ status: 403 });
			db.exec(
				"UPDATE memberships SET role='office' WHERE user_id='superadmin' AND academy_id='academy-demo'"
			);
			try {
				expect(await submit(admin)).toMatchObject({ status: 403 });
			} finally {
				db.exec(
					"UPDATE memberships SET role='super_admin' WHERE user_id='superadmin' AND academy_id='academy-demo'"
				);
			}
			const h = await hooked('superadmin', demo, 'POST', '?/approveTrial');
			expect((await h.run()).status).toBe(200);
			expect(h.resolve).toHaveBeenCalledTimes(1);
			for (const search of ['?/approveTrial&extra=1', '?/approveTrial=']) {
				const bad = await hooked('superadmin', demo, 'POST', search);
				await expect(bad.run()).rejects.toMatchObject({ status: 405 });
				expect(bad.resolve).not.toHaveBeenCalled();
			}
			expect(snapshot()).toEqual(before);
			noMongo();
		} finally {
			cleanup();
		}
	});
	it('rejects malformed forms, invalid days, missing inquiry, terminal or already-linked states', async () => {
		fixture();
		try {
			const actor = await context();
			const before = snapshot();
			for (const trialDays of [
				'0',
				'-1',
				'1.5',
				'2oops',
				'1e2',
				'NaN',
				'Infinity',
				'9007199254740992',
				'999999999999'
			])
				expect(
					await submit(actor, new URLSearchParams({ inquiryId: id, trialDays }))
				).toMatchObject({ status: 400 });
			for (const body of [
				new URLSearchParams(),
				new URLSearchParams({ inquiryId: 'bad' }),
				new URLSearchParams([
					['inquiryId', id],
					['trialDays', '1'],
					['trialDays', '2']
				]),
				new URLSearchParams({ inquiryId: id, academyId: branch }),
				new URLSearchParams({ inquiryId: id, role: 'academy_admin' })
			])
				expect(await submit(actor, body)).toMatchObject({ status: 400 });
			expect(
				await submit(actor, new URLSearchParams({ inquiryId: syntheticId(602) }))
			).toMatchObject({ status: 404 });
			expect(snapshot()).toEqual(before);
			for (const status of ['trial', 'approved', 'rejected']) {
				db.prepare('UPDATE academy_inquiries SET status=? WHERE id=?').run(status, id);
				const stable = snapshot();
				expect(await submit(actor)).toMatchObject({ status: 400 });
				expect(snapshot()).toEqual(stable);
			}
			db.prepare("UPDATE academy_inquiries SET status='new',academy_id=? WHERE id=?").run(
				branch,
				id
			);
			const stable = snapshot();
			expect(await submit(actor)).toMatchObject({ status: 400 });
			expect(snapshot()).toEqual(stable);
			db.prepare('UPDATE academy_inquiries SET academy_id=NULL WHERE id=?').run(id);
			noMongo();
		} finally {
			cleanup();
		}
	});
	it.each([
		['memberships', 'INSERT'],
		['local_academy_invites', 'INSERT'],
		['academy_inquiries', 'UPDATE']
	])('rolls back all writes on %s failure', async (table, operation) => {
		fixture();
		try {
			const actor = await context(),
				before = snapshot();
			db.exec(
				`CREATE TRIGGER r2_failure AFTER ${operation} ON ${table} BEGIN SELECT RAISE(ABORT,'synthetic rollback'); END`
			);
			try {
				expect(await submit(actor)).toMatchObject({ status: 500 });
				expect(snapshot()).toEqual(before);
				noMongo();
			} finally {
				db.exec('DROP TRIGGER r2_failure');
			}
		} finally {
			cleanup();
		}
	});
});
