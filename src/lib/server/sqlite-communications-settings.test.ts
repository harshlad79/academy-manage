import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ensureSimulationSeed } from '$lib/simulation/sqlite';
import { resolveActiveAcademyContext } from '$lib/server/active-academy';
import { load, actions } from '../../routes/communications/+page.server';
import {
	load as settings,
	actions as settingActions
} from '../../routes/settings/academy/+page.server';
import { load as layout } from '../../routes/+layout.server';
import { load as portal } from '../../routes/p/+page.server';
vi.mock('$lib/server/simulation-mode', () => ({ isSqliteSimulationMode: () => true }));
vi.mock('$lib/server/db', () => ({
	default: () => {
		throw Error('Mongo forbidden');
	}
}));
vi.mock('$lib/server/academy-scope', () => ({
	withAcademyScope: () => {
		throw Error('Mongo forbidden');
	}
}));
const dir = mkdtempSync(join(tmpdir(), 'academy-r27-'));
const path = join(dir, 'fixture.sqlite');
const original = process.env.SIMULATION_DB_PATH;
let db: DatabaseSync;
beforeAll(() => {
	process.env.SIMULATION_DB_PATH = path;
	ensureSimulationSeed();
	db = new DatabaseSync(path);
	db.exec(`
 INSERT INTO academies(id,name,status) VALUES ('r24-a','A','active'),('r24-b','B','active');
 INSERT INTO users(id,name,email) VALUES ('r24-office','Office','office@example.test'),('r24-parent','Parent','p@example.test'),('r24-other','Other','o@example.test'),('r24-empty','Empty','e@example.test');
 INSERT INTO memberships(user_id,academy_id,role,linked_teacher_id) VALUES ('testuser','r24-a','academy_admin',NULL),('testuser','r24-b','academy_admin',NULL),('r24-office','r24-a','office',NULL),('r24-parent','r24-a','parent',NULL),('r24-parent','r24-b','parent',NULL),('r24-other','r24-a','parent',NULL),('r24-empty','r24-a','parent',NULL),('teacher-demo','r24-a','teacher','teacher-demo'),('superadmin','r24-a','super_admin',NULL);
 INSERT INTO academy_flags VALUES ('r24-a',0,1,1),('r24-b',0,1,1);
 INSERT INTO students(id,academy_id,name) VALUES ('r24-s1','r24-a','One'),('r24-s2','r24-a','Two'),('r24-s3','r24-a','Unlinked'),('r24-sb','r24-b','Foreign');
 INSERT INTO courses(id,academy_id,name) VALUES ('r24-c1','r24-a','Class One'),('r24-c2','r24-a','Class Two'),('r24-cb','r24-b','Foreign Class');
 INSERT INTO enrollments VALUES ('r24-e1','r24-a','r24-s1','r24-c1'),('r24-e2','r24-a','r24-s2','r24-c2'),('r24-eb','r24-b','r24-sb','r24-cb'),('r24-corrupt','r24-a','r24-s2','r24-cb');
 INSERT INTO parent_student_links VALUES ('r24-a','r24-parent','r24-s1'),('r24-a','r24-other','r24-s2'),('r24-b','r24-parent','r24-sb');
 INSERT INTO announcements VALUES ('r24-old','r24-a','Legacy secret','Legacy body','testuser','2026-01-01'),('r24-foreign','r24-b','Foreign legacy','Foreign body','testuser','2026-01-01');
 `);
});
afterAll(() => {
	db?.close();
	if (original === undefined) delete process.env.SIMULATION_DB_PATH;
	else process.env.SIMULATION_DB_PATH = original;
	rmSync(dir, { recursive: true, force: true });
});
async function context(academy = 'r24-a', id = 'testuser'): Promise<App.Locals> {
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
async function staff(locals: App.Locals) {
	return (await load({ locals, setHeaders: vi.fn() } as unknown as Parameters<typeof load>[0])) as {
		scopeVersion: string;
		announcements: { id: string; title: string }[];
	};
}
async function parent(locals: App.Locals) {
	return (await portal({ locals, setHeaders: vi.fn() } as unknown as Parameters<
		typeof portal
	>[0])) as { announcements: { id: string; title: string }[] };
}
async function act(
	locals: App.Locals,
	body: Record<string, string> | URLSearchParams,
	kind: 'createAnnouncement' | 'deleteAnnouncement' = 'createAnnouncement'
) {
	return actions[kind]!({
		locals,
		request: new Request('http://localhost/communications?/' + kind, {
			method: 'POST',
			body: new URLSearchParams(body)
		})
	} as Parameters<NonNullable<typeof actions.createAnnouncement>>[0]);
}
async function form(locals: App.Locals, target: string, title = 'Target notice') {
	const d = (await staff(locals)) as { scopeVersion?: string };
	return { scopeVersion: d.scopeVersion ?? '', target, title, body: 'Fixture body' };
}

async function readSettings(locals: App.Locals) {
	return settings({ locals, setHeaders: vi.fn() } as unknown as Parameters<typeof settings>[0]);
}
async function saveComm(
	locals: App.Locals,
	fields: Record<string, string> | URLSearchParams = {
		academyId: 'r24-a',
		expectedCommunicationsEnabled: 'true',
		communicationsEnabled: 'false'
	}
) {
	const action = settingActions.saveCommunications;
	expect(typeof action).toBe('function');
	return action({
		locals,
		request: new Request('http://localhost/settings/academy?/saveCommunications', {
			method: 'POST',
			body: new URLSearchParams(fields)
		})
	} as Parameters<typeof action>[0]);
}
async function savePortal(locals: App.Locals, expected: string, next: string) {
	return settingActions.save({
		locals,
		request: new Request('http://localhost/settings/academy?/save', {
			method: 'POST',
			body: new URLSearchParams({
				academyId: 'r24-a',
				expectedParentPortalEnabled: expected,
				parentPortalEnabled: next
			})
		})
	} as Parameters<typeof settingActions.save>[0]);
}
function snapshot(excludeFlags = false) {
	return (
		db
			.prepare(
				"SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name"
			)
			.all() as { name: string }[]
	)
		.filter(({ name }) => !excludeFlags || name !== 'academy_flags')
		.map(({ name }) => [name, db.prepare('SELECT * FROM "' + name + '" ORDER BY rowid').all()]);
}
function flags(id = 'r24-a') {
	return db.prepare('SELECT * FROM academy_flags WHERE academy_id=?').get(id);
}
async function nav(locals: App.Locals) {
	const data = await layout({
		locals,
		url: new URL('http://localhost/settings/academy')
	} as Parameters<typeof layout>[0]);
	if (!data) throw new Error('Missing layout data');
	return data;
}
describe('SQLite local academy communications settings', () => {
	it('exposes the selected flag and preserves role-based navigation', async () => {
		const a = await context();
		const before = snapshot();
		expect(await readSettings(a)).toMatchObject({
			academyId: 'r24-a',
			parentPortalEnabled: true,
			communicationsEnabled: true
		});
		expect(await readSettings(await context('r24-b'))).toMatchObject({
			academyId: 'r24-b',
			communicationsEnabled: true
		});
		expect((await nav(a)).navLinks).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ href: '/settings/academy' }),
				expect.objectContaining({ href: '/communications' })
			])
		);
		expect((await nav(await context('r24-a', 'r24-office'))).navLinks).not.toEqual(
			expect.arrayContaining([expect.objectContaining({ href: '/settings/academy' })])
		);
		expect(snapshot()).toEqual(before);
	});
	it('disables and restores actual targeted publication, deletion and recipient reads without deleting data', async () => {
		const a = await context(),
			b = await context('r24-b'),
			pa = await context('r24-a', 'r24-parent'),
			pb = await context('r24-b', 'r24-parent'),
			other = await context('r24-a', 'r24-other');
		const v = await form(a, 'student:r24-s1', 'R27 targeted'),
			vb = await form(b, 'student:r24-sb', 'R27 foreign');
		expect(await act(a, v)).toMatchObject({ success: true });
		expect(await act(b, vb)).toMatchObject({ success: true });
		const id = (await staff(a)).announcements.find((x) => x.title === 'R27 targeted')!.id;
		const before = snapshot(true),
			otherFlags = flags('r24-b');
		expect(await saveComm(a)).toMatchObject({ success: true });
		expect(flags()).toMatchObject({
			billing_auto_import: 0,
			parent_portal_enabled: 1,
			communications_enabled: 0
		});
		expect(flags('r24-b')).toEqual(otherFlags);
		expect(await readSettings(a)).toMatchObject({ communicationsEnabled: false });
		expect(await staff(a)).toMatchObject({
			communicationsEnabled: false,
			canManageCommunications: false,
			announcements: [],
			targetOptions: []
		});
		expect(await parent(pa)).toMatchObject({ communicationsEnabled: false, announcements: [] });
		expect((await parent(pb)).announcements.map((x) => x.title)).toEqual(['R27 foreign']);
		expect(await act(a, v)).toMatchObject({ status: 403 });
		expect(await act(a, { scopeVersion: v.scopeVersion, id }, 'deleteAnnouncement')).toMatchObject({
			status: 403
		});
		expect((await nav(a)).navLinks).toEqual(
			expect.arrayContaining([expect.objectContaining({ href: '/communications' })])
		);
		expect(snapshot(true)).toEqual(before);
		expect(
			await saveComm(a, {
				academyId: 'r24-a',
				expectedCommunicationsEnabled: 'false',
				communicationsEnabled: 'true'
			})
		).toMatchObject({ success: true });
		expect((await parent(pa)).announcements.map((x) => x.title)).toEqual(['R27 targeted']);
		expect((await parent(other)).announcements).toEqual([]);
		expect(snapshot(true)).toEqual(before);
		expect(await act(a, { scopeVersion: v.scopeVersion, id }, 'deleteAnnouncement')).toMatchObject({
			success: true
		});
		expect((await parent(pa)).announcements).toEqual([]);
		expect(await act(a, v)).toMatchObject({ success: true });
	});
	it('keeps unrelated flags under concurrent independent settings and rejects stale values, roles and malformed forms', async () => {
		const a = await context();
		const before = snapshot(true);
		const stale = {
			academyId: 'r24-a',
			expectedCommunicationsEnabled: 'true',
			communicationsEnabled: 'false'
		};
		expect(await savePortal(a, 'true', 'false')).toMatchObject({ success: true });
		expect(await saveComm(a, stale)).toMatchObject({ success: true });
		expect(flags()).toMatchObject({
			parent_portal_enabled: 0,
			billing_auto_import: 0,
			communications_enabled: 0
		});
		const stopped = snapshot();
		expect(await saveComm(a, stale)).toMatchObject({ status: 409 });
		expect(await saveComm(await context('r24-b'), stale)).toMatchObject({ status: 403 });
		for (const id of [
			'r24-office',
			'r24-parent',
			'teacher-demo',
			'superadmin',
			'r24-other',
			'missing-user'
		]) {
			const l = await context('r24-a', id);
			expect(await saveComm(l, stale)).toMatchObject({ status: 403 });
			expect(
				await saveComm(
					{ ...l, academyMembership: a.academyMembership, simulationAcademyId: 'r24-a' },
					stale
				)
			).toMatchObject({ status: 403 });
		}
		for (const fields of [
			{ ...stale, communicationsEnabled: '1' },
			{ ...stale, billingAutoImport: 'true' },
			{ ...stale, parentPortalEnabled: 'true' },
			{ academyId: 'r24-a', communicationsEnabled: 'true' }
		])
			expect(await saveComm(a, fields)).toMatchObject({ status: 400 });
		const duplicate = new URLSearchParams(stale);
		duplicate.append('communicationsEnabled', 'true');
		expect(await saveComm(a, duplicate)).toMatchObject({ status: 400 });
		expect(snapshot()).toEqual(stopped);
		db.exec("UPDATE memberships SET role='office' WHERE user_id='testuser' AND academy_id='r24-a'");
		const revoked = snapshot();
		expect(await saveComm(a, stale)).toMatchObject({ status: 403 });
		expect(snapshot()).toEqual(revoked);
		db.exec(
			"UPDATE memberships SET role='academy_admin' WHERE user_id='testuser' AND academy_id='r24-a'"
		);
		expect(
			await saveComm(a, {
				academyId: 'r24-a',
				expectedCommunicationsEnabled: 'false',
				communicationsEnabled: 'true'
			})
		).toMatchObject({ success: true });
		expect(await savePortal(a, 'false', 'true')).toMatchObject({ success: true });
		expect(snapshot(true)).toEqual(before);
	});
	it('honors missing-row defaults and rejects corrupt persisted flags', async () => {
		const b = await context('r24-b');
		const a = await context();
		const before = snapshot(true);
		db.exec("DELETE FROM academy_flags WHERE academy_id='r24-b'");
		expect(await readSettings(b)).toMatchObject({
			communicationsEnabled: true,
			parentPortalEnabled: true
		});
		expect(
			await saveComm(b, {
				academyId: 'r24-b',
				expectedCommunicationsEnabled: 'true',
				communicationsEnabled: 'false'
			})
		).toMatchObject({ success: true });
		expect(flags('r24-b')).toMatchObject({
			billing_auto_import: 1,
			parent_portal_enabled: 1,
			communications_enabled: 0
		});
		for (const col of ['billing_auto_import', 'parent_portal_enabled', 'communications_enabled']) {
			db.exec('UPDATE academy_flags SET ' + col + "=2 WHERE academy_id='r24-a'");
			const corrupt = snapshot();
			expect(await saveComm(a)).toMatchObject({ status: 403 });
			expect(snapshot()).toEqual(corrupt);
			db.exec(
				'UPDATE academy_flags SET ' +
					col +
					'=' +
					(col === 'billing_auto_import' ? 0 : 1) +
					" WHERE academy_id='r24-a'"
			);
		}
		expect(snapshot(true)).toEqual(before);
	});
});
