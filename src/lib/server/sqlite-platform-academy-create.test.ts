import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ensureSimulationSeed } from '$lib/simulation/sqlite';
import { resolveActiveAcademyContext } from '$lib/server/active-academy';
import { actions } from '../../routes/platform/academies/+page.server';
import { handle } from '../../hooks.server';

const mocks = vi.hoisted(() => ({
	sqlite: true,
	user: null as App.Locals['user'],
	connect: vi.fn(),
	academy: vi.fn(),
	membership: vi.fn()
}));
vi.mock('$lib/server/simulation-mode', () => ({ isSqliteSimulationMode: () => mocks.sqlite }));
vi.mock('$lib/server/auth', () => ({
	isMockAuthMode: () => true,
	getAuth: () => ({ api: { getSession: async () => ({ user: mocks.user, session: null }) } })
}));
vi.mock('$lib/server/db', () => ({ default: mocks.connect }));
vi.mock('$lib/server/models/academy', async (original) => ({
	...(await original<typeof import('$lib/server/models/academy')>()),
	Academy: { create: mocks.academy }
}));
vi.mock('$lib/server/models/academy-membership', async (original) => ({
	...(await original<typeof import('$lib/server/models/academy-membership')>()),
	AcademyMembership: { create: mocks.membership }
}));

const dir = mkdtempSync(join(tmpdir(), 'academy-r51-create-'));
const path = join(dir, 'fixture.sqlite'),
	prior = process.env.SIMULATION_DB_PATH;
const demo = 'academy-demo',
	branch = 'r51-branch',
	actorId = 'r51-super';
const route = '/platform/academies',
	url = new URL('http://localhost' + route + '?/createAcademy');
let db: DatabaseSync;
beforeAll(() => {
	process.env.SIMULATION_DB_PATH = path;
	ensureSimulationSeed();
	db = new DatabaseSync(path);
	db.exec(
		"INSERT INTO academies(id,name,status) VALUES ('r51-branch','Synthetic branch','active')"
	);
	db.exec(
		"INSERT INTO users(id,name,email) VALUES ('r51-super','Synthetic platform actor','r51-super@example.test'),('r51-office','Synthetic office','r51-office@example.test'),('r51-orphan','Synthetic orphan','r51-orphan@example.test')"
	);
	db.exec(
		"INSERT INTO memberships(user_id,academy_id,role) VALUES ('r51-super','academy-demo','super_admin'),('r51-super','r51-branch','super_admin'),('r51-office','academy-demo','office')"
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
	for (const fn of [mocks.connect, mocks.academy, mocks.membership])
		fn.mockImplementation(() => {
			throw Error('Mongo forbidden in SQLite fixture');
		});
});
function noMongo() {
	for (const fn of [mocks.connect, mocks.academy, mocks.membership])
		expect(fn).not.toHaveBeenCalled();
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
async function context(id: string | null = actorId, selected = demo): Promise<App.Locals> {
	const ctx = id ? await resolveActiveAcademyContext(id, selected) : null;
	return {
		user: id ? user(id) : null,
		session: null,
		academyMembership: ctx?.membership ?? null,
		simulationAcademyId: ctx?.simulationAcademyId ?? null
	};
}
const create = actions.createAcademy!;
function submit(locals: App.Locals, body: FormData | URLSearchParams | Request) {
	const request = body instanceof Request ? body : new Request(url, { method: 'POST', body });
	return create({ locals, request, url } as Parameters<typeof create>[0]);
}
function named(locals: App.Locals, name: string) {
	return submit(locals, new URLSearchParams({ name }));
}
function hook(id: string | null, selected: string, body: URLSearchParams) {
	mocks.user = id ? user(id) : null;
	const locals: App.Locals = { user: null, session: null, academyMembership: null };
	const request = new Request(url, { method: 'POST', body });
	const event = { locals, cookies: { get: () => selected }, route: { id: route }, url, request };
	const resolve = vi.fn(async () => {
		await create({ locals, request, url } as Parameters<typeof create>[0]);
		return new Response('fixture');
	});
	return {
		resolve,
		run: () => handle({ event, resolve } as unknown as Parameters<typeof handle>[0])
	};
}
describe('R51 atomic manual academy creation', () => {
	it('creates one active academy and only the actual actor membership per valid request', async () => {
		const before = snapshot(),
			actor = await context(),
			name = 'Synthetic R51 academy';
		try {
			for (const input of [' ' + name + ' ', name, 'x'.repeat(120)]) {
				const previous = snapshot();
				await expect(named(actor, input)).rejects.toMatchObject({ status: 303, location: route });
				const after = snapshot();
				expect(after.academies).toHaveLength(previous.academies.length + 1);
				expect(after.memberships).toHaveLength(previous.memberships.length + 1);
				const academy = after.academies.at(-1)!;
				expect(academy).toEqual({
					id: expect.stringMatching(/^academy-[0-9a-f-]{36}$/),
					name: input.trim(),
					status: 'active',
					trial_ends_at: null
				});
				expect(after.memberships.at(-1)).toEqual({
					user_id: actorId,
					academy_id: academy.id,
					role: 'super_admin',
					linked_teacher_id: null
				});
				expect(after.academies.slice(0, -1)).toEqual(previous.academies);
				expect(after.memberships.slice(0, -1)).toEqual(previous.memberships);
				for (const table of Object.keys(previous).filter(
					(t) => !['academies', 'memberships'].includes(t)
				))
					expect(after[table]).toEqual(previous[table]);
			}
			noMongo();
		} finally {
			for (const row of snapshot().academies.filter(
				(r) => !before.academies.some((a) => a.id === r.id)
			)) {
				db.prepare('DELETE FROM memberships WHERE academy_id=?').run(row.id);
				db.prepare('DELETE FROM academies WHERE id=?').run(row.id);
			}
		}
		expect(snapshot()).toEqual(before);
	});
	it('rejects malformed, missing, duplicate, file and extra fields', async () => {
		const before = snapshot(),
			actor = await context();
		for (const name of ['', '  ', 'x'.repeat(121)])
			expect(await named(actor, name)).toMatchObject({ status: 400 });
		for (const entries of [
			[],
			[
				['name', 'Synthetic'],
				['name', 'Other']
			],
			...['status', 'userId', 'role', 'academyId', 'trialEndsAt'].map((key) => [
				['name', 'Synthetic'],
				[key, 'forged']
			])
		]) {
			expect(await submit(actor, new URLSearchParams(entries))).toMatchObject({ status: 400 });
		}
		const file = new FormData();
		file.set('name', new Blob(['synthetic']), 'fixture.txt');
		expect(await submit(actor, file)).toMatchObject({ status: 400 });
		expect(
			await submit(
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
	});
	it('rechecks selected persisted authority, rejects forged, revoked and non-demo selections', async () => {
		const before = snapshot(),
			admin = await context();
		for (const id of [
			'testuser',
			'r51-office',
			'teacher-demo',
			'parent-kim',
			'r51-orphan',
			'missing-user',
			null
		]) {
			const actor = await context(id);
			await expect(named(actor, 'Synthetic denied')).rejects.toMatchObject({
				status: id ? 403 : 401
			});
			if (id)
				expect(
					await named(
						{ ...actor, academyMembership: admin.academyMembership, simulationAcademyId: demo },
						'Synthetic forged'
					)
				).toMatchObject({ status: 403 });
		}
		for (const selected of [branch, 'missing', null, undefined])
			expect(
				await named({ ...admin, simulationAcademyId: selected }, 'Synthetic denied')
			).toMatchObject({ status: 403 });
		db.exec(
			"UPDATE memberships SET role='office' WHERE user_id='r51-super' AND academy_id='academy-demo'"
		);
		try {
			expect(await named(admin, 'Synthetic stale')).toMatchObject({ status: 403 });
		} finally {
			db.exec(
				"UPDATE memberships SET role='super_admin' WHERE user_id='r51-super' AND academy_id='academy-demo'"
			);
		}
		db.exec("DELETE FROM memberships WHERE user_id='r51-super' AND academy_id='academy-demo'");
		try {
			expect(await named(admin, 'Synthetic revoked')).toMatchObject({ status: 403 });
		} finally {
			db.exec(
				"INSERT INTO memberships(user_id,academy_id,role) VALUES ('r51-super','academy-demo','super_admin')"
			);
		}
		const after = snapshot();
		for (const table of Object.keys(before))
			if (table === 'memberships')
				expect(after[table].map((r) => JSON.stringify(r)).sort()).toEqual(
					before[table].map((r) => JSON.stringify(r)).sort()
				);
			else expect(after[table]).toEqual(before[table]);
		noMongo();
	});
	it('rolls back academy insert if actor membership insert fails', async () => {
		const before = snapshot(),
			actor = await context();
		db.exec(
			"CREATE TRIGGER r51_fail BEFORE INSERT ON memberships BEGIN SELECT RAISE(ABORT,'synthetic second insert failure'); END"
		);
		try {
			expect(await named(actor, 'Synthetic rollback')).toMatchObject({ status: 500 });
			expect(snapshot()).toEqual(before);
			noMongo();
		} finally {
			db.exec('DROP TRIGGER r51_fail');
		}
	});
	it('preserves actual hook selection boundary and processes the existing form as the persisted actor', async () => {
		const before = snapshot();
		for (const [id, selected] of [
			[null, demo],
			[actorId, branch],
			[actorId, 'missing']
		] as const) {
			const h = hook(id, selected, new URLSearchParams({ name: 'Synthetic denied' }));
			await expect(h.run()).rejects.toMatchObject({ status: 403 });
			expect(h.resolve).not.toHaveBeenCalled();
		}
		const unauthorized = hook('testuser', demo, new URLSearchParams({ name: 'Synthetic denied' }));
		await expect(unauthorized.run()).rejects.toMatchObject({ status: 403 });
		expect(snapshot()).toEqual(before);
		try {
			const valid = hook(actorId, demo, new URLSearchParams({ name: 'Synthetic hook creation' }));
			await expect(valid.run()).rejects.toMatchObject({ status: 303, location: route });
			expect(valid.resolve).toHaveBeenCalledTimes(1);
			const after = snapshot(),
				academy = after.academies.at(-1)!;
			expect(academy.name).toBe('Synthetic hook creation');
			expect(after.memberships.at(-1)).toMatchObject({
				user_id: actorId,
				academy_id: academy.id,
				role: 'super_admin'
			});
			noMongo();
		} finally {
			for (const row of snapshot().academies.filter(
				(r) => !before.academies.some((a) => a.id === r.id)
			)) {
				db.prepare('DELETE FROM memberships WHERE academy_id=?').run(row.id);
				db.prepare('DELETE FROM academies WHERE id=?').run(row.id);
			}
		}
		expect(snapshot()).toEqual(before);
	});
	it('preserves existing Mongo actor membership contract with mocks only', async () => {
		const actor = await context();
		mocks.sqlite = false;
		mocks.connect.mockResolvedValue(undefined);
		mocks.academy.mockResolvedValue({ _id: 'synthetic-mongo-id' });
		mocks.membership.mockResolvedValue({});
		await expect(named(actor, ' Synthetic Mongo ')).rejects.toMatchObject({
			status: 303,
			location: route
		});
		expect(mocks.academy).toHaveBeenCalledExactlyOnceWith({
			name: 'Synthetic Mongo',
			status: 'active'
		});
		expect(mocks.membership).toHaveBeenCalledExactlyOnceWith({
			userId: actorId,
			academyId: 'synthetic-mongo-id',
			role: 'super_admin'
		});
	});
});
