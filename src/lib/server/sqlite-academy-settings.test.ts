import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ensureSimulationSeed } from '$lib/simulation/sqlite';
import { resolveActiveAcademyContext, simulationRouteAllowed } from '$lib/server/active-academy';
import { load, actions } from '../../routes/settings/academy/+page.server';
import { load as portal } from '../../routes/p/+page.server';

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

const dir = mkdtempSync(join(tmpdir(), 'academy-r22-settings-'));
const path = join(dir, 'fixture.sqlite');
const original = process.env.SIMULATION_DB_PATH;
let db: DatabaseSync;
beforeAll(() => {
	process.env.SIMULATION_DB_PATH = path;
	ensureSimulationSeed();
	db = new DatabaseSync(path);
	db.exec(`
 INSERT INTO academies(id,name,status) VALUES ('r22-a','Settings A','active'),('r22-b','Settings B','active');
 INSERT INTO users(id,name,email) VALUES ('r22-office','Office','office@example.test'),('r22-admin','Other admin','admin@example.test');
 INSERT INTO memberships(user_id,academy_id,role) VALUES ('testuser','r22-a','academy_admin'),('testuser','r22-b','academy_admin'),('r22-admin','r22-b','academy_admin'),('r22-office','r22-a','office'),('superadmin','r22-a','super_admin'),('parent-kim','r22-a','parent'),('parent-kim','r22-b','parent'),('teacher-demo','r22-a','teacher');
 INSERT INTO academy_flags VALUES ('r22-a',0,1,0);
 INSERT INTO students(id,academy_id,name) VALUES ('r22-child-a','r22-a','Child A'),('r22-child-b','r22-b','Child B');
 INSERT INTO parent_student_links VALUES ('r22-a','parent-kim','r22-child-a'),('r22-b','parent-kim','r22-child-b');
 `);
});
afterAll(() => {
	db?.close();
	if (original === undefined) delete process.env.SIMULATION_DB_PATH;
	else process.env.SIMULATION_DB_PATH = original;
	rmSync(dir, { recursive: true, force: true });
});
async function context(academy = 'r22-a', id = 'testuser'): Promise<App.Locals> {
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
async function read(locals: App.Locals) {
	return load({ locals, setHeaders: vi.fn() } as unknown as Parameters<typeof load>[0]);
}
async function act(
	locals: App.Locals,
	fields: Record<string, string> = {
		academyId: 'r22-a',
		expectedParentPortalEnabled: 'true',
		parentPortalEnabled: 'false'
	}
) {
	const fd = new FormData();
	for (const [k, v] of Object.entries(fields)) fd.append(k, v);
	return actions.save({
		locals,
		request: new Request('http://localhost/settings/academy', { method: 'POST', body: fd })
	} as Parameters<typeof actions.save>[0]);
}
async function parentRead(academy: string) {
	return portal({
		locals: await context(academy, 'parent-kim'),
		url: new URL('http://localhost/p'),
		setHeaders: vi.fn()
	} as unknown as Parameters<typeof portal>[0]);
}
function snapshot() {
	return [
		'academies',
		'academy_flags',
		'users',
		'memberships',
		'students',
		'parent_student_links',
		'invoices',
		'payments',
		'attendance'
	].map((t) => db.prepare('SELECT * FROM ' + t + ' ORDER BY rowid').all());
}
describe('SQLite academy portal settings', () => {
	it('reads selected academy only and respects missing-row default', async () => {
		const before = snapshot();
		expect(await read(await context())).toEqual({
			academyId: 'r22-a',
			academyName: 'Settings A',
			parentPortalEnabled: true,
			communicationsEnabled: false
		});
		expect(await read(await context('r22-b'))).toEqual({
			academyId: 'r22-b',
			academyName: 'Settings B',
			parentPortalEnabled: true,
			communicationsEnabled: true
		});
		expect(snapshot()).toEqual(before);
	});
	it('changes only selected flag and affects actual linked parent portal; re-enables', async () => {
		const before = snapshot();
		expect(await parentRead('r22-a')).toMatchObject({
			parentPortalEnabled: true,
			students: [{ id: 'r22-child-a' }]
		});
		expect(await act(await context())).toMatchObject({ success: true });
		expect(db.prepare("SELECT * FROM academy_flags WHERE academy_id='r22-a'").get()).toEqual({
			academy_id: 'r22-a',
			billing_auto_import: 0,
			parent_portal_enabled: 0,
			communications_enabled: 0
		});
		expect(await parentRead('r22-a')).toMatchObject({
			parentPortalEnabled: false,
			students: [],
			openInvoiceLines: [],
			paymentHistory: [],
			recentAttendance: []
		});
		expect(await parentRead('r22-b')).toMatchObject({
			parentPortalEnabled: true,
			students: [{ id: 'r22-child-b' }]
		});
		expect(
			await act(await context(), {
				academyId: 'r22-a',
				expectedParentPortalEnabled: 'false',
				parentPortalEnabled: 'true'
			})
		).toMatchObject({ success: true });
		expect(snapshot()).toEqual(before);
	});
	it('denies wrong roles, forged or stale membership, foreign and missing selection', async () => {
		const before = snapshot();
		const a = await context();
		for (const id of [
			'r22-office',
			'superadmin',
			'parent-kim',
			'teacher-demo',
			'r22-admin',
			'phantom'
		]) {
			const l = await context('r22-a', id);
			await expect(read(l)).rejects.toMatchObject({ status: 403 });
			expect(await act(l)).toMatchObject({ status: 403 });
			const forged = { ...l, academyMembership: a.academyMembership, simulationAcademyId: 'r22-a' };
			await expect(read(forged)).rejects.toMatchObject({ status: 403 });
			expect(await act(forged)).toMatchObject({ status: 403 });
		}
		for (const l of [
			{ ...a, simulationAcademyId: null },
			{ ...a, simulationAcademyId: 'missing' },
			{ ...a, academyMembership: { role: 'academy_admin' as const, linkedTeacherId: 'forged' } }
		]) {
			await expect(read(l)).rejects.toMatchObject({ status: 403 });
			expect(await act(l)).toMatchObject({ status: 403 });
		}
		expect(snapshot()).toEqual(before);
		db.exec("UPDATE memberships SET role='office' WHERE user_id='testuser' AND academy_id='r22-a'");
		const changed = snapshot();
		await expect(read(a)).rejects.toMatchObject({ status: 403 });
		expect(await act(a)).toMatchObject({ status: 403 });
		expect(snapshot()).toEqual(changed);
		db.exec(
			"UPDATE memberships SET role='academy_admin' WHERE user_id='testuser' AND academy_id='r22-a'"
		);
	});
	it('rejects stale form tenant or value and malformed/unsupported fields without mutation', async () => {
		const a = await context();
		const before = snapshot();
		expect(await act(await context('r22-b'))).toMatchObject({ status: 403 });
		expect(
			await act(a, {
				academyId: 'r22-a',
				expectedParentPortalEnabled: 'false',
				parentPortalEnabled: 'true'
			})
		).toMatchObject({ status: 409 });
		const malformed: Record<string, string>[] = [
			{ academyId: 'r22-a', expectedParentPortalEnabled: 'true', parentPortalEnabled: '1' },
			{
				academyId: 'r22-a',
				expectedParentPortalEnabled: 'true',
				parentPortalEnabled: 'false',
				billingAutoImport: 'true'
			},
			{
				academyId: 'r22-a',
				expectedParentPortalEnabled: 'true',
				parentPortalEnabled: 'false',
				role: 'super_admin'
			},
			{ academyId: 'r22-a', expectedParentPortalEnabled: 'true' }
		];
		for (const fields of malformed) expect(await act(a, fields)).toMatchObject({ status: 400 });
		expect(snapshot()).toEqual(before);
	});
	it('initializes absent flag row preserving existing platform defaults, exact route only', async () => {
		const before = snapshot();
		const b = await context('r22-b');
		expect(
			await act(b, {
				academyId: 'r22-b',
				expectedParentPortalEnabled: 'true',
				parentPortalEnabled: 'false'
			})
		).toMatchObject({ success: true });
		expect(db.prepare("SELECT * FROM academy_flags WHERE academy_id='r22-b'").get()).toEqual({
			academy_id: 'r22-b',
			billing_auto_import: 1,
			parent_portal_enabled: 0,
			communications_enabled: 1
		});
		expect(await parentRead('r22-b')).toMatchObject({ parentPortalEnabled: false, students: [] });
		expect(await parentRead('r22-a')).toMatchObject({
			parentPortalEnabled: true,
			students: [{ id: 'r22-child-a' }]
		});
		for (const role of ['office', 'teacher', 'parent', 'super_admin'] as const)
			expect(simulationRouteAllowed('academy-demo', role, '/settings/academy')).toBe(false);
		expect(simulationRouteAllowed('r22-b', 'academy_admin', '/settings/academy')).toBe(true);
		expect(simulationRouteAllowed('r22-b', 'academy_admin', '/settings/members')).toBe(false);
		db.exec("DELETE FROM academy_flags WHERE academy_id='r22-b'");
		expect(snapshot()).toEqual(before);
	});
});
