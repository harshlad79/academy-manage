import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ensureSimulationSeed } from '$lib/simulation/sqlite';
import { handle } from '../../hooks.server';
import { load as layoutLoad } from '../../routes/+layout.server';
import { actions as rootActions } from '../../routes/+page.server';

const mock = vi.hoisted(() => ({ id: 'testuser' }));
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
				user: { id: mock.id, name: 'Synthetic', email: 'fixture@example.test' },
				session: null
			})
		}
	})
}));

const dir = mkdtempSync(join(tmpdir(), 'academy-trial-expiry-'));
const path = join(dir, 'fixture.sqlite');
const prior = process.env.SIMULATION_DB_PATH;
let db: DatabaseSync;
const expired = 'r3-expired',
	future = 'r3-future';
const roles = ['academy_admin', 'office', 'teacher', 'parent', 'super_admin'] as const;
beforeAll(() => {
	process.env.SIMULATION_DB_PATH = path;
	ensureSimulationSeed();
	db = new DatabaseSync(path);
	db.exec(`INSERT INTO academies(id,name,status,trial_ends_at) VALUES ('r3-expired','Expired fixture','trial','2000-01-01T00:00:00.000Z'),('r3-future','Future fixture','trial','2999-01-01T00:00:00.000Z');
	INSERT INTO students(id,academy_id,name) VALUES ('r3-student','r3-expired','Synthetic student');`);
	for (const role of roles) {
		const id = 'r3-' + role;
		db.prepare('INSERT INTO users(id,name,email) VALUES (?,?,?)').run(
			id,
			'Synthetic',
			id + '@example.test'
		);
		for (const academy of [expired, future, 'academy-demo'])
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
async function request(
	role: (typeof roles)[number],
	academy: string | undefined,
	route: string,
	method = 'GET',
	search = ''
) {
	mock.id = 'r3-' + role;
	const locals: App.Locals = { user: null, session: null, academyMembership: null };
	const url = new URL('http://localhost' + route + search);
	const event = {
		locals,
		url,
		request: new Request(url, { method }),
		cookies: { get: () => academy },
		route: { id: route }
	};
	const resolve = vi.fn(async () => new Response('fixture'));
	return {
		locals,
		resolve,
		run: () => handle({ event, resolve } as unknown as Parameters<typeof handle>[0])
	};
}
describe('SQLite expired trial staff request boundary', () => {
	it('blocks expired staff GET/HEAD and direct mutations before resolve, including report export and root', async () => {
		const before = snapshot();
		for (const role of ['academy_admin', 'office', 'teacher'] as const) {
			for (const route of ['/', '/attendance', '/makeups', '/reports/course-revenue/export']) {
				for (const method of ['GET', 'HEAD', 'POST', 'PUT', 'DELETE']) {
					const r = await request(role, expired, route, method);
					await expect(r.run()).rejects.toMatchObject(
						['GET', 'HEAD'].includes(method)
							? { status: 303, location: '/trial-expired' }
							: { status: 403 }
					);
					expect(r.resolve).not.toHaveBeenCalled();
				}
			}
		}
		expect(snapshot()).toEqual(before);
	});
	it('allows expired notice without redirect loops and existing authorized tenant switch only', async () => {
		const before = snapshot();
		for (const role of ['academy_admin', 'office', 'teacher'] as const) {
			const notice = await request(role, expired, '/trial-expired');
			expect((await notice.run()).status).toBe(200);
			expect(notice.locals.academyMembership).toBeNull();
			const deniedNotice = await request(role, expired, '/trial-expired', 'POST');
			await expect(deniedNotice.run()).rejects.toMatchObject({ status: 403 });
			expect(deniedNotice.resolve).not.toHaveBeenCalled();
			expect(
				await layoutLoad({
					locals: notice.locals,
					url: new URL('http://localhost/trial-expired')
				} as Parameters<typeof layoutLoad>[0])
			).toMatchObject({ academyRole: null });
			const switchRequest = await request(role, expired, '/', 'POST', '?/setActiveAcademy');
			expect((await switchRequest.run()).status).toBe(200);
			const action = rootActions.setActiveAcademy!;
			const set = vi.fn();
			await expect(
				action({
					locals: switchRequest.locals,
					request: new Request('http://localhost/?/setActiveAcademy', {
						method: 'POST',
						body: new URLSearchParams({ academyId: future })
					}),
					cookies: { set },
					url: new URL('http://localhost/')
				} as unknown as Parameters<typeof action>[0])
			).rejects.toMatchObject({ status: 303 });
			expect(set).toHaveBeenCalledWith('active_academy_id', future, expect.anything());
			const bad = await request(role, expired, '/', 'POST', '?/setActiveAcademy&extra=1');
			await expect(bad.run()).rejects.toMatchObject({ status: 403 });
			expect(bad.resolve).not.toHaveBeenCalled();
		}
		expect(snapshot()).toEqual(before);
	});
	it('retains existing route denials, public and settings exclusions, super-admin and parent exceptions, and other active tenants', async () => {
		const before = snapshot();
		for (const [role, academy, route, method, search] of [
			['super_admin', expired, '/attendance', 'GET', ''],
			['parent', expired, '/p', 'GET', ''],
			['parent', expired, '/p/settings', 'GET', ''],
			['office', future, '/attendance', 'POST', '?/anything'],
			['teacher', 'academy-demo', '/attendance', 'GET', ''],
			['office', expired, '/academy-inquiry', 'POST', ''],
			['office', expired, '/apply', 'POST', '']
		] as const) {
			const r = await request(role, academy, route, method, search);
			expect((await r.run()).status).toBe(200);
			expect(r.resolve).toHaveBeenCalledTimes(1);
		}
		for (const [role, route] of [
			['office', '/invite/accept'],
			['academy_admin', '/settings/members'],
			['teacher', '/students'],
			['parent', '/trial-expired']
		] as const) {
			const r = await request(role, expired, route);
			await expect(r.run()).rejects.toMatchObject({ status: 403 });
			expect(r.resolve).not.toHaveBeenCalled();
		}
		expect(snapshot()).toEqual(before);
	});
	it('notifies a cookie-less expired-only staff member without restoring any academy context', async () => {
		db.prepare("DELETE FROM memberships WHERE user_id='r3-office' AND academy_id<>?").run(expired);
		try {
			const before = snapshot();
			for (const route of ['/', '/attendance', '/leads']) {
				for (const method of ['GET', 'HEAD', 'POST']) {
					const r = await request('office', undefined, route, method);
					await expect(r.run()).rejects.toMatchObject(
						method === 'POST' ? { status: 403 } : { status: 303, location: '/trial-expired' }
					);
					expect(r.resolve).not.toHaveBeenCalled();
					expect(r.locals.academyMembership).toBeNull();
					expect(r.locals.simulationAcademyId).toBeNull();
				}
			}
			const notice = await request('office', undefined, '/trial-expired');
			expect((await notice.run()).status).toBe(200);
			expect(notice.locals.academyMembership).toBeNull();
			const forgedSelection = await request('office', 'nonmember-fixture', '/attendance');
			await expect(forgedSelection.run()).rejects.toMatchObject({ status: 403 });
			expect(snapshot()).toEqual(before);
			db.prepare("UPDATE academies SET status='inactive' WHERE id=?").run(expired);
			const inactive = await request('office', undefined, '/attendance');
			await expect(inactive.run()).rejects.toMatchObject({ status: 403 });
		} finally {
			db.prepare("UPDATE academies SET status='trial' WHERE id=?").run(expired);
			for (const academy of [future, 'academy-demo'])
				db.prepare(
					"INSERT INTO memberships(user_id,academy_id,role) VALUES ('r3-office',?,'office')"
				).run(academy);
		}
	});

	it('does not replace a valid resolved membership or parent/super-admin exceptions', async () => {
		const before = snapshot();
		for (const [role, route, expected] of [
			['office', '/attendance', 'office'],
			['teacher', '/attendance', 'teacher'],
			['parent', '/p', 'parent'],
			['super_admin', '/platform', 'super_admin']
		] as const) {
			const r = await request(role, undefined, route);
			expect((await r.run()).status).toBe(200);
			expect(r.locals.academyMembership?.role).toBe(expected);
			expect(r.locals.simulationAcademyId).toBe('academy-demo');
		}
		expect(snapshot()).toEqual(before);
	});

	it('restores work access when the linked academy becomes active, without deleting data', async () => {
		const before = snapshot();
		db.prepare("UPDATE academies SET status='active',trial_ends_at=NULL WHERE id=?").run(expired);
		try {
			const r = await request('office', expired, '/attendance', 'POST');
			expect((await r.run()).status).toBe(200);
			expect(r.locals.academyOperationalStatus).toBe('active');
			for (const [table, rows] of Object.entries(before))
				if (table !== 'academies') expect(snapshot()[table]).toEqual(rows);
		} finally {
			db.prepare(
				"UPDATE academies SET status='trial',trial_ends_at='2000-01-01T00:00:00.000Z' WHERE id=?"
			).run(expired);
		}
		expect(snapshot()).toEqual(before);
	});
});
