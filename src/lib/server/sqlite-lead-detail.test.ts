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
	const old = new DatabaseSync(path);
	old.exec(`PRAGMA foreign_keys=OFF;
 CREATE TABLE leads(id TEXT PRIMARY KEY,academy_id TEXT NOT NULL REFERENCES academies(id),student_name TEXT NOT NULL,guardian_name TEXT NOT NULL,phone TEXT NOT NULL,memo TEXT,source TEXT NOT NULL,status TEXT NOT NULL,student_id TEXT,created_at TEXT NOT NULL,converted_at TEXT,enrolled_at TEXT);
 INSERT INTO leads VALUES ('r40-legacy','academy-demo','Legacy','Guardian','01000000050',NULL,'staff','closed',NULL,'2026-10-01T00:00:00Z',NULL,NULL);`);
	old.close();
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
			{ closeReason: 'x'.repeat(201) },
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

describe('R40 scoped closure reason', () => {
	it('migrates a legacy closed Lead without fabricating a reason', async () => {
		const actor = await context(demo, 'r35-admin');
		expect(db.prepare('PRAGMA table_info(leads)').all()).toEqual(
			expect.arrayContaining([expect.objectContaining({ name: 'close_reason', notnull: 0 })])
		);
		expect(await read(actor, 'r40-legacy')).toMatchObject({
			lead: { status: 'closed', closeReason: null }
		});
	});
	it('closes with a trimmed reason, projects it only in the selected academy, and clears it on reopen or reasonless closure', async () => {
		const actor = await context();
		const id = 'r35-local-wait';
		const before = snapshot();
		const scope = await formScope(actor, id);
		expect(
			await change(actor, id, {
				status: 'closed',
				statusScope: scope,
				closeReason: '  Fixture withdrawal  '
			})
		).toMatchObject({ success: true });
		expect(await read(actor, id)).toMatchObject({
			lead: { status: 'closed', closeReason: 'Fixture withdrawal' }
		});
		expect(await list(actor, 'closed')).toMatchObject({
			leads: expect.arrayContaining([
				expect.objectContaining({ id, closeReason: 'Fixture withdrawal' })
			])
		});
		const after = snapshot();
		expect(after.leads).toEqual(
			before.leads.map((row) =>
				(row as Record<string, unknown>).id === id
					? { ...row, status: 'closed', close_reason: 'Fixture withdrawal' }
					: row
			)
		);
		expect({ ...after, leads: before.leads }).toEqual(before);
		const admin = await context(demo, 'r35-admin');
		expect(JSON.stringify(await list(admin))).not.toContain('Fixture withdrawal');
		await expect(read(admin, id)).rejects.toMatchObject({ status: 404 });
		const stale = await formScope(actor, id);
		const l = (await list(actor)) as unknown as { statusForms: Record<string, string> };
		expect(
			await change(
				actor,
				id,
				{ status: 'closed', statusScope: l.statusForms[id]!, closeReason: 'Duplicate' },
				true
			)
		).toMatchObject({ success: true });
		expect(await read(actor, id)).toMatchObject({ lead: { closeReason: 'Duplicate' } });
		const changed = snapshot();
		expect(
			await change(actor, id, { status: 'closed', statusScope: stale, closeReason: 'Old reason' })
		).toMatchObject({ status: 409 });
		expect(snapshot()).toEqual(changed);
		expect(
			await change(actor, id, {
				status: 'contacted',
				statusScope: await formScope(actor, id),
				closeReason: 'Duplicate'
			})
		).toMatchObject({ success: true });
		expect(await read(actor, id)).toMatchObject({
			lead: { status: 'contacted', closeReason: null }
		});
		expect(
			await change(actor, id, { status: 'closed', statusScope: await formScope(actor, id) })
		).toMatchObject({ success: true });
		expect(await read(actor, id)).toMatchObject({ lead: { status: 'closed', closeReason: null } });
		expect(
			await change(
				admin,
				'r35-foreign',
				{
					status: 'closed',
					statusScope: await formScope(admin, 'r35-foreign'),
					closeReason: 'x'.repeat(200)
				},
				true
			)
		).toMatchObject({ success: true });
		expect(await read(admin, 'r35-foreign')).toMatchObject({
			lead: { closeReason: 'x'.repeat(200) }
		});
	});
	it('rejects malformed, forged, cross-tenant, revoked and historical writes without effects', async () => {
		const actor = await context();
		const id = 'r35-local';
		const scope = await formScope(actor, id);
		const before = snapshot();
		for (const patch of [
			{ closeReason: 'x'.repeat(201) },
			{ closeReason: 'bad\u0000reason' },
			{ academyId: demo },
			{ studentId: 'forged' },
			{ memo: 'forged' }
		] as Record<string, string>[]) {
			expect(
				await change(actor, id, {
					status: 'closed',
					statusScope: scope,
					closeReason: 'Fixture',
					...patch
				})
			).toMatchObject({ status: 400 });
		}
		const dup = new FormData();
		dup.append('status', 'closed');
		dup.append('statusScope', scope);
		dup.append('closeReason', 'one');
		dup.append('closeReason', 'two');
		expect(await change(actor, id, dup)).toMatchObject({ status: 400 });
		dup.delete('closeReason');
		dup.append('closeReason', new Blob(['fixture']), 'fixture.txt');
		expect(await change(actor, id, dup)).toMatchObject({ status: 400 });
		expect(
			await change(actor, 'r35-foreign', {
				status: 'closed',
				statusScope: scope,
				closeReason: 'Fixture'
			})
		).toMatchObject({ status: 404 });
		const switched = await context(demo);
		expect(
			await change(
				switched,
				'r35-foreign',
				{ status: 'closed', statusScope: scope, closeReason: 'Fixture' },
				true
			)
		).toMatchObject({ status: 409 });
		for (const linked of ['r35-local-linked', 'r36-linked-ordinary']) {
			expect(
				await change(actor, linked, {
					status: 'closed',
					statusScope: dummy,
					closeReason: 'Fixture'
				})
			).toMatchObject({ status: 409 });
		}
		expect(
			await change(actor, 'r35-corrupt', {
				status: 'closed',
				statusScope: dummy,
				closeReason: 'Fixture'
			})
		).toMatchObject({ status: 404 });
		const revoked = await context();
		db.exec(
			"UPDATE memberships SET role='teacher' WHERE user_id='testuser' AND academy_id='r35-branch'"
		);
		try {
			expect(
				await change(revoked, id, { status: 'closed', statusScope: scope, closeReason: 'Fixture' })
			).toMatchObject({ status: 403 });
			await expect(read(revoked, id)).rejects.toMatchObject({ status: 403 });
		} finally {
			db.exec(
				"UPDATE memberships SET role='office' WHERE user_id='testuser' AND academy_id='r35-branch'"
			);
		}
		expect(snapshot()).toEqual(before);
	});
	it('protects orphaned historical timestamps and rolls back status and reason together', async () => {
		const actor = await context();
		const id = 'r35-local';
		db.exec("UPDATE leads SET converted_at='2026-10-01T00:00:00Z' WHERE id='r35-local'");
		try {
			expect(await read(actor, id)).toMatchObject({ statusScope: null });
			const before = snapshot();
			expect(
				await change(actor, id, { status: 'closed', statusScope: dummy, closeReason: 'Fixture' })
			).toMatchObject({ status: 409 });
			expect(snapshot()).toEqual(before);
		} finally {
			db.exec("UPDATE leads SET converted_at=NULL WHERE id='r35-local'");
		}
		const scope = await formScope(actor, id);
		const before = snapshot();
		db.exec(
			"CREATE TRIGGER r40_abort BEFORE UPDATE ON leads WHEN NEW.id='r35-local' BEGIN SELECT RAISE(ABORT,'fixture failure'); END"
		);
		try {
			expect(
				await change(actor, id, { status: 'closed', statusScope: scope, closeReason: 'Fixture' })
			).toMatchObject({ status: 503 });
			expect(snapshot()).toEqual(before);
		} finally {
			db.exec('DROP TRIGGER r40_abort');
		}
		expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
	});
});

async function memoScope(locals: App.Locals, id: string): Promise<string> {
	const result = (await read(locals, id)) as unknown as { memoScope: string };
	expect(result.memoScope).toMatch(/^[a-f0-9]{64}$/);
	return result.memoScope;
}
async function editMemo(locals: App.Locals, id: string, values: Record<string, string> | FormData) {
	const action = detailActions.updateMemo!;
	expect(action).toBeTypeOf('function');
	return action({
		locals,
		params: { id },
		request: new Request('http://localhost/leads/' + id + '?/updateMemo', {
			method: 'POST',
			body: values instanceof FormData ? values : new URLSearchParams(values)
		})
	} as Parameters<typeof action>[0]);
}
describe('R41 scoped memo editing', () => {
	it('office edits and clears the existing memo, admin edits own academy, with list/detail readback and only memo changed', async () => {
		const office = await context();
		const id = 'r35-local';
		const before = snapshot();
		const scope = await memoScope(office, id);
		expect(
			await editMemo(office, id, { memoScope: scope, memo: '  Fixture revised memo  ' })
		).toMatchObject({ success: true });
		expect(await read(office, id)).toMatchObject({ lead: { memo: 'Fixture revised memo' } });
		expect(await list(office)).toMatchObject({
			leads: expect.arrayContaining([expect.objectContaining({ id, memo: 'Fixture revised memo' })])
		});
		const after = snapshot();
		expect(after.leads).toEqual(
			before.leads.map((row) =>
				(row as Record<string, unknown>).id === id ? { ...row, memo: 'Fixture revised memo' } : row
			)
		);
		expect({ ...after, leads: before.leads }).toEqual(before);
		const admin = await context(demo, 'r35-admin');
		expect(JSON.stringify(await list(admin))).not.toContain('Fixture revised memo');
		expect(
			await editMemo(office, id, { memoScope: await memoScope(office, id), memo: '  ' })
		).toMatchObject({ success: true });
		expect(await read(office, id)).toMatchObject({ lead: { memo: null } });
		expect(
			await editMemo(admin, 'r35-foreign', {
				memoScope: await memoScope(admin, 'r35-foreign'),
				memo: 'x'.repeat(500)
			})
		).toMatchObject({ success: true });
		expect(await read(admin, 'r35-foreign')).toMatchObject({ lead: { memo: 'x'.repeat(500) } });
	});
	it('rejects invalid, extra, missing, duplicate and file fields and cross-tenant, corrupt or unauthorized requests', async () => {
		const actor = await context();
		const id = 'r35-local';
		const scope = await memoScope(actor, id);
		const before = snapshot();
		for (const patch of [
			{ memo: 'x'.repeat(501) },
			{ memo: 'bad\u0000memo' },
			{ academyId: demo },
			{ studentName: 'forged' },
			{ guardianName: 'forged' },
			{ phone: 'forged' },
			{ status: 'closed' },
			{ closeReason: 'forged' },
			{ studentId: 'forged' },
			{ convertedAt: 'forged' },
			{ enrolledAt: 'forged' },
			{ leadId: id },
			{ memoScope: 'bad' }
		] as Record<string, string>[]) {
			expect(
				await editMemo(actor, id, { memoScope: scope, memo: 'fixture', ...patch })
			).toMatchObject({ status: 400 });
		}
		expect(await editMemo(actor, id, { memoScope: scope })).toMatchObject({ status: 400 });
		const duplicate = new FormData();
		duplicate.append('memoScope', scope);
		duplicate.append('memo', 'first');
		duplicate.append('memo', 'second');
		expect(await editMemo(actor, id, duplicate)).toMatchObject({ status: 400 });
		duplicate.delete('memo');
		duplicate.append('memo', new Blob(['fixture']), 'fixture.txt');
		expect(await editMemo(actor, id, duplicate)).toMatchObject({ status: 400 });
		for (const foreign of [
			'r35-foreign',
			'r35-corrupt',
			'r36-dangling',
			'r36-unlinked-converted',
			'missing'
		])
			expect(await editMemo(actor, foreign, { memoScope: scope, memo: 'fixture' })).toMatchObject({
				status: 404
			});
		for (const role of ['teacher-demo', 'parent-kim'])
			expect(
				await editMemo(await context(branch, role), id, { memoScope: scope, memo: 'fixture' })
			).toMatchObject({ status: 403 });
		expect(
			await editMemo(await context(demo), 'r35-foreign', { memoScope: scope, memo: 'fixture' })
		).toMatchObject({ status: 409 });
		expect(await editMemo(actor, id, { memoScope: dummy, memo: 'fixture' })).toMatchObject({
			status: 409
		});
		expect(snapshot()).toEqual(before);
	});
	it('rejects stale memo and revoked persisted membership without writes', async () => {
		const actor = await context();
		const id = 'r35-local';
		const stale = await memoScope(actor, id);
		expect(await editMemo(actor, id, { memoScope: stale, memo: 'new fixture memo' })).toMatchObject(
			{ success: true }
		);
		const before = snapshot();
		expect(await editMemo(actor, id, { memoScope: stale, memo: 'stale fixture' })).toMatchObject({
			status: 409
		});
		const current = await memoScope(actor, id);
		db.exec(
			"UPDATE memberships SET role='teacher' WHERE user_id='testuser' AND academy_id='r35-branch'"
		);
		try {
			expect(await editMemo(actor, id, { memoScope: current, memo: 'revoked' })).toMatchObject({
				status: 403
			});
			await expect(read(actor, id)).rejects.toMatchObject({ status: 403 });
		} finally {
			db.exec(
				"UPDATE memberships SET role='office' WHERE user_id='testuser' AND academy_id='r35-branch'"
			);
		}
		expect(snapshot()).toEqual(before);
	});
	it('edits valid closed and converted history without altering status, reason, links or milestones, and rolls back on failure', async () => {
		const actor = await context();
		const id = 'r35-local-linked';
		db.exec(
			"UPDATE leads SET converted_at='2026-10-30T00:00:00Z',enrolled_at='2026-10-31T00:00:00Z' WHERE id='r35-local-linked'"
		);
		const admin = await context(demo, 'r35-admin');
		const before = snapshot();
		expect(
			await editMemo(actor, id, {
				memoScope: await memoScope(actor, id),
				memo: 'converted fixture'
			})
		).toMatchObject({ success: true });
		expect(
			await editMemo(admin, 'r35-foreign', {
				memoScope: await memoScope(admin, 'r35-foreign'),
				memo: 'closed fixture'
			})
		).toMatchObject({ success: true });
		const after = snapshot();
		expect(after.leads).toEqual(
			before.leads.map((row) => {
				const key = (row as Record<string, unknown>).id;
				return key === id
					? { ...row, memo: 'converted fixture' }
					: key === 'r35-foreign'
						? { ...row, memo: 'closed fixture' }
						: row;
			})
		);
		expect({ ...after, leads: before.leads }).toEqual(before);
		const scope = await memoScope(actor, id);
		db.exec(
			"CREATE TRIGGER r41_abort BEFORE UPDATE ON leads WHEN NEW.id='r35-local-linked' BEGIN SELECT RAISE(ABORT,'fixture failure'); END"
		);
		try {
			expect(
				await editMemo(actor, id, { memoScope: scope, memo: 'rollback fixture' })
			).toMatchObject({ status: 503 });
			expect(snapshot()).toEqual(after);
		} finally {
			db.exec('DROP TRIGGER r41_abort');
		}
	});
});
