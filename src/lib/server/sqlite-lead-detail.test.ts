import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ensureSimulationSeed } from '$lib/simulation/sqlite';
import { resolveActiveAcademyContext, simulationRouteAllowed } from '$lib/server/active-academy';
import { load, actions } from '../../routes/leads/+page.server';
import { load as detail, actions as detailActions } from '../../routes/leads/[id]/+page.server';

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

const dir = mkdtempSync(join(tmpdir(), 'academy-r36-leads-'));
const path = join(dir, 'fixture.sqlite');
const original = process.env.SIMULATION_DB_PATH;
let db: DatabaseSync;
const branch = 'r35-branch';
const demo = 'academy-demo';
beforeAll(() => {
	process.env.SIMULATION_DB_PATH = path;
	ensureSimulationSeed();
	db = new DatabaseSync(path);
	db.exec(`
 INSERT INTO academies(id,name,status) VALUES ('r35-branch','R35 Branch','active');
 INSERT INTO memberships(user_id,academy_id,role) VALUES ('testuser','r35-branch','office'),('teacher-demo','r35-branch','teacher'),('parent-kim','r35-branch','parent');
 INSERT INTO users(id,name,email) VALUES ('r35-admin','R35 admin','r35-admin@example.test');
 INSERT INTO memberships(user_id,academy_id,role) VALUES ('r35-admin','academy-demo','academy_admin');
 INSERT INTO students(id,academy_id,name) VALUES ('r35-local-student','r35-branch','R35 local linked'),('r35-foreign-student','academy-demo','R35 foreign linked');
 INSERT INTO leads(id,academy_id,student_name,guardian_name,phone,memo,source,status,student_id,created_at) VALUES
 ('r35-local','r35-branch','R35 branch only','R35 local guardian','01000000042','R35 branch memo','staff','new',NULL,'2026-11-02T00:00:00Z'),
 ('r35-local-wait','r35-branch','R35 waiting','R35 wait guardian','01000000043',NULL,'web','waitlisted',NULL,'2026-11-01T00:00:00Z'),
 ('r35-local-linked','r35-branch','R35 linked','R35 linked guardian','01000000044',NULL,'staff','converted','r35-local-student','2026-10-30T00:00:00Z'),
 ('r35-corrupt','r35-branch','R35 corrupt link','R35 guardian','01000000045',NULL,'staff','converted','r35-foreign-student','2026-10-29T00:00:00Z'),
 ('r35-foreign','academy-demo','R35 FOREIGN SECRET','R35 FOREIGN GUARDIAN','01000000046','R35 FOREIGN MEMO','staff','new',NULL,'2026-11-03T00:00:00Z'),
 ('r36-dangling','r35-branch','Fixture','Guardian','01000000047',NULL,'staff','converted','missing-student','2026-11-03T00:00:00Z'),
 ('r36-unlinked-converted','r35-branch','Fixture','Guardian','01000000048',NULL,'staff','converted',NULL,'2026-11-03T00:00:00Z'),
 ('r36-linked-ordinary','r35-branch','Fixture','Guardian','01000000049',NULL,'staff','contacted','r35-local-student','2026-11-03T00:00:00Z');
 `);
});
afterAll(() => {
	db?.close();
	if (original === undefined) delete process.env.SIMULATION_DB_PATH;
	else process.env.SIMULATION_DB_PATH = original;
	rmSync(dir, { recursive: true, force: true });
});
async function context(academy = branch, id = 'testuser'): Promise<App.Locals> {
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
async function list(locals: App.Locals, status = '') {
	return load({
		locals,
		url: new URL('http://localhost/leads?status=' + encodeURIComponent(status))
	} as Parameters<typeof load>[0]);
}
async function act(
	locals: App.Locals,
	values: Record<string, string> | FormData,
	name = 'createStaffLead'
) {
	const action = actions[name]!;
	return action({
		locals,
		url: new URL('http://localhost/leads?/' + name),
		request: new Request('http://localhost/leads?/' + name, {
			method: 'POST',
			body: values instanceof FormData ? values : new URLSearchParams(values)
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
async function read(locals: App.Locals, id: string) {
	return detail({ locals, params: { id } } as Parameters<typeof detail>[0]);
}
async function change(
	locals: App.Locals,
	id: string,
	values: Record<string, string> | FormData,
	fromList = false
) {
	if (fromList && !(values instanceof FormData))
		return act(locals, { leadId: id, ...values }, 'updateStatus');
	const action = detailActions.updateStatus!;
	return action({
		locals,
		params: { id },
		request: new Request('http://localhost/leads/' + id + '?/updateStatus', {
			method: 'POST',
			body: values instanceof FormData ? values : new URLSearchParams(values)
		})
	} as Parameters<typeof action>[0]);
}
async function formScope(locals: App.Locals, id: string): Promise<string> {
	const result = await read(locals, id);
	return (result as unknown as { statusScope: string }).statusScope;
}
const dummy = 'a'.repeat(64);
describe('R36 persisted lead detail and ordinary status changes', () => {
	it('reads selected tenant detail and valid linked history, hides corrupt links, and admits exact staff route', async () => {
		const actor = await context();
		expect(await read(actor, 'r35-local')).toMatchObject({
			lead: { id: 'r35-local', phone: '01000000042', memo: 'R35 branch memo', status: 'new' },
			statusScope: expect.stringMatching(/^[a-f0-9]{64}$/),
			statusOptions: ['new', 'contacted', 'waitlisted', 'closed']
		});
		expect(await read(actor, 'r35-local-linked')).toMatchObject({
			lead: {
				studentIdHex: 'r35-local-student',
				status: 'converted',
				convertedAt: null,
				enrolledAt: null
			},
			statusScope: null
		});
		for (const id of [
			'r35-foreign',
			'missing',
			'r35-corrupt',
			'r36-dangling',
			'r36-unlinked-converted'
		])
			await expect(read(actor, id)).rejects.toMatchObject({ status: 404 });
		expect(simulationRouteAllowed(branch, 'office', '/leads/[id]')).toBe(true);
		for (const role of ['teacher', 'parent', 'super_admin'] as const)
			expect(simulationRouteAllowed(demo, role, '/leads/[id]')).toBe(false);
		expect(await list(actor)).toMatchObject({
			statusForms: { 'r35-local': expect.any(String) },
			detailIds: expect.arrayContaining(['r35-local', 'r35-local-linked'])
		});
		const l = (await list(actor)) as unknown as {
			statusForms: Record<string, string | null>;
			detailIds: string[];
		};
		expect(l.statusForms['r35-local-linked']).toBeNull();
		expect(l.statusForms['r35-corrupt']).toBeNull();
		expect(l.detailIds).not.toContain('r35-corrupt');
	});
	it('updates ordinary status atomically from detail and list, preserves every other row/table', async () => {
		const actor = await context();
		const before = snapshot();
		const initial = await formScope(actor, 'r35-local');
		expect(
			await change(actor, 'r35-local', { status: 'contacted', statusScope: initial })
		).toMatchObject({ success: true });
		expect(await read(actor, 'r35-local')).toMatchObject({ lead: { status: 'contacted' } });
		expect(
			await change(actor, 'r35-local', { status: 'closed', statusScope: initial })
		).toMatchObject({ status: 409 });
		const l = (await list(actor)) as unknown as { statusForms: Record<string, string> };
		expect(
			await change(
				actor,
				'r35-local',
				{ status: 'closed', statusScope: l.statusForms['r35-local']! },
				true
			)
		).toMatchObject({ success: true });
		const after = snapshot();
		expect(after.leads).toEqual(
			before.leads.map((row) =>
				(row as Record<string, unknown>).id === 'r35-local' ? { ...row, status: 'closed' } : row
			)
		);
		expect(Object.fromEntries(Object.entries(after).filter(([k]) => k !== 'leads'))).toEqual(
			Object.fromEntries(Object.entries(before).filter(([k]) => k !== 'leads'))
		);
		expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
		const admin = await context(demo, 'r35-admin');
		expect(
			await change(admin, 'r35-foreign', {
				status: 'waitlisted',
				statusScope: await formScope(admin, 'r35-foreign')
			})
		).toMatchObject({ success: true });
		expect(await read(admin, 'r35-foreign')).toMatchObject({ lead: { status: 'waitlisted' } });
	});
	it('rejects foreign/missing, forged, invalid, duplicate, stale actor and unsupported fields', async () => {
		const actor = await context();
		const before = snapshot();
		for (const id of [
			'r35-foreign',
			'missing',
			'r35-corrupt',
			'r36-dangling',
			'r36-unlinked-converted'
		]) {
			expect(await change(actor, id, { status: 'new', statusScope: dummy })).toMatchObject({
				status: 404
			});
		}
		const scope = await formScope(actor, 'r35-local');
		for (const patch of [
			{ status: 'converted' },
			{ status: ' new' },
			{ status: 'enrolled' },
			{ statusScope: 'bad' },
			{ studentId: 'r35-foreign-student' },
			{ academyId: demo },
			{ userId: 'r35-admin' },
			{ closeReason: 'unsupported' },
			{ memo: 'changed' }
		] as Record<string, string>[]) {
			expect(
				await change(actor, 'r35-local', { status: 'new', statusScope: scope, ...patch })
			).toMatchObject({ status: 400 });
		}
		const dup = new FormData();
		dup.append('status', 'new');
		dup.append('status', 'closed');
		dup.append('statusScope', scope);
		expect(await change(actor, 'r35-local', dup)).toMatchObject({ status: 400 });
		const blob = new FormData();
		blob.append('status', new Blob(['new']), 'synthetic.txt');
		blob.append('statusScope', scope);
		expect(await change(actor, 'r35-local', blob)).toMatchObject({ status: 400 });
		expect(await change(actor, 'r35-local', { status: 'new', statusScope: dummy })).toMatchObject({
			status: 409
		});
		const switched = await context(demo);
		expect(
			await change(switched, 'r35-foreign', { status: 'new', statusScope: scope }, true)
		).toMatchObject({ status: 409 });
		const admin = await context(demo, 'r35-admin');
		expect(await change(admin, 'r35-foreign', { status: 'new', statusScope: scope })).toMatchObject(
			{ status: 409 }
		);
		expect(snapshot()).toEqual(before);
	});
	it('rechecks persisted role and selection for detail and both actions', async () => {
		const before = snapshot();
		for (const [id, academy] of [
			['teacher-demo', branch],
			['parent-kim', branch],
			['superadmin', demo],
			['r35-admin', branch],
			['testuser', 'unknown']
		] as const) {
			const actor = await context(academy, id);
			actor.academyMembership = { role: 'academy_admin', linkedTeacherId: null };
			actor.simulationAcademyId = academy;
			await expect(read(actor, 'r35-local')).rejects.toMatchObject({ status: 403 });
			expect(await change(actor, 'r35-local', { status: 'new', statusScope: dummy })).toMatchObject(
				{ status: 403 }
			);
			expect(
				await change(actor, 'r35-local', { status: 'new', statusScope: dummy }, true)
			).toMatchObject({ status: 403 });
		}
		const stale = await context();
		db.exec("DELETE FROM memberships WHERE user_id='testuser' AND academy_id='r35-branch'");
		try {
			await expect(read(stale, 'r35-local')).rejects.toMatchObject({ status: 403 });
			expect(await change(stale, 'r35-local', { status: 'new', statusScope: dummy })).toMatchObject(
				{ status: 403 }
			);
		} finally {
			db.exec(
				"INSERT INTO memberships(user_id,academy_id,role) VALUES ('testuser','r35-branch','office')"
			);
		}
		expect(snapshot().leads).toEqual(before.leads);
	});
	it('preserves converted and linked records and rolls back a failed status write', async () => {
		const actor = await context();
		const before = snapshot();
		for (const id of ['r35-local-linked', 'r36-linked-ordinary']) {
			expect(await read(actor, id)).toMatchObject({ statusScope: null });
			expect(await change(actor, id, { status: 'closed', statusScope: dummy })).toMatchObject({
				status: 409
			});
		}
		const scope = await formScope(actor, 'r35-local-wait');
		db.exec(
			"CREATE TRIGGER r36_abort BEFORE UPDATE ON leads WHEN NEW.id='r35-local-wait' BEGIN SELECT RAISE(ABORT,'fixture failure'); END"
		);
		try {
			expect(
				await change(actor, 'r35-local-wait', { status: 'contacted', statusScope: scope })
			).toMatchObject({ status: 503 });
		} finally {
			db.exec('DROP TRIGGER r36_abort');
		}
		expect(snapshot()).toEqual(before);
		expect(await read(actor, 'r35-local-wait')).toMatchObject({ lead: { status: 'waitlisted' } });
	});
});
