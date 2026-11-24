import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ensureSimulationSeed } from '$lib/simulation/sqlite';
import { resolveActiveAcademyContext, simulationRouteAllowed } from '$lib/server/active-academy';
import { load, actions } from '../../routes/p/settings/+page.server';
import { load as portalLoad } from '../../routes/p/+page.server';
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
vi.mock('$lib/server/auth', () => ({
	isMockAuthMode: () => true,
	getAuth: () => {
		throw Error('auth write forbidden');
	}
}));
vi.mock('$lib/server/user-profile-read', () => ({
	readUserProfileNotifyFields: () => {
		throw Error('live profile forbidden');
	}
}));
const dir = mkdtempSync(join(tmpdir(), 'academy-parent-settings-'));
const path = join(dir, 'fixture.sqlite');
const original = process.env.SIMULATION_DB_PATH;
let db: DatabaseSync;
beforeAll(() => {
	process.env.SIMULATION_DB_PATH = path;
	ensureSimulationSeed();
	db = new DatabaseSync(path);
	db.exec(`
 INSERT INTO academies(id,name,status) VALUES ('r23-a','A','active'),('r23-b','B','active');
 INSERT INTO users(id,name,email) VALUES ('r23-parent','Parent A','a@example.test'),('r23-other','Parent B','b@example.test');
 INSERT INTO memberships(user_id,academy_id,role) VALUES ('r23-parent','r23-a','parent'),('r23-parent','r23-b','parent'),('r23-other','r23-b','parent'),('testuser','r23-a','office'),('r23-phantom','r23-a','parent');
 INSERT INTO academy_flags VALUES ('r23-a',0,1,0),('r23-b',1,1,1);
 `);
});
afterAll(() => {
	db?.close();
	if (original === undefined) delete process.env.SIMULATION_DB_PATH;
	else process.env.SIMULATION_DB_PATH = original;
	rmSync(dir, { recursive: true, force: true });
});
async function context(academy = 'r23-a', id = 'r23-parent'): Promise<App.Locals> {
	const ctx = await resolveActiveAcademyContext(id, academy);
	return {
		user: {
			id,
			name: 'Untrusted local label',
			email: 'untrusted@example.test',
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
async function read(locals: App.Locals, query = '') {
	return load({
		locals,
		url: new URL('http://localhost/p/settings' + query),
		setHeaders: vi.fn()
	} as unknown as Parameters<typeof load>[0]);
}
async function act(locals: App.Locals, body: Record<string, string> | URLSearchParams) {
	return actions.save!({
		locals,
		request: new Request('http://localhost/p/settings?/save', {
			method: 'POST',
			body: new URLSearchParams(body)
		})
	} as Parameters<NonNullable<typeof actions.save>>[0]);
}
function protectedSnapshot() {
	return (
		db
			.prepare(
				"SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name<>'user_notification_preferences' ORDER BY name"
			)
			.all() as { name: string }[]
	).map(({ name }) => [name, db.prepare('SELECT * FROM "' + name + '" ORDER BY rowid').all()]);
}
function preferenceSnapshot() {
	return db.prepare('SELECT * FROM user_notification_preferences ORDER BY user_id').all();
}
async function form(locals: App.Locals, next: string) {
	const d = (await read(locals)) as { preferenceVersion?: string };
	expect(d.preferenceVersion).toMatch(/^[a-f0-9]{64}$/);
	return { preferenceVersion: d.preferenceVersion!, emailNotifyConsent: next };
}
describe('SQLite authenticated parent email notification preference', () => {
	it('reads own persisted account and default, ignores caller supplied IDs and admits only exact route', async () => {
		const a = await context();
		const before = protectedSnapshot();
		expect(await read(a, '?userId=r23-other&academyId=r23-b')).toMatchObject({
			accountEmail: 'a@example.test',
			emailConsent: false,
			localPreferenceOnly: true,
			pushConfigured: false
		});
		expect(await read(await context('r23-b', 'r23-other'))).toMatchObject({
			accountEmail: 'b@example.test',
			emailConsent: false
		});
		expect(simulationRouteAllowed('r23-a', 'parent', '/p/settings')).toBe(true);
		expect(simulationRouteAllowed('academy-demo', 'office', '/p/settings')).toBe(false);
		expect(simulationRouteAllowed('r23-a', 'parent', '/p/other')).toBe(false);
		expect(
			await portalLoad({ locals: a, setHeaders: vi.fn() } as unknown as Parameters<
				typeof portalLoad
			>[0])
		).toMatchObject({ settingsSupported: true });
		expect(protectedSnapshot()).toEqual(before);
	});
	it('persists own account-wide preference and preserves unrelated rows, supports opt-out', async () => {
		const a = await context();
		const b = await context('r23-b');
		const other = await context('r23-b', 'r23-other');
		const before = protectedSnapshot();
		expect(await act(a, await form(a, 'true'))).toMatchObject({ success: true });
		expect(await read(a)).toMatchObject({ emailConsent: true });
		expect(await read(b)).toMatchObject({ emailConsent: true });
		expect(await read(other)).toMatchObject({ emailConsent: false });
		const row = db
			.prepare("SELECT * FROM user_notification_preferences WHERE user_id='r23-parent'")
			.get() as { email_notify_consent_at: string };
		expect(Number.isFinite(Date.parse(row.email_notify_consent_at))).toBe(true);
		expect(await act(b, await form(b, 'false'))).toMatchObject({ success: true });
		expect(await read(a)).toMatchObject({ emailConsent: false });
		expect(protectedSnapshot()).toEqual(before);
	});
	it('denies stale account/academy form, invalid, duplicate, contact and credential fields without write', async () => {
		const a = await context();
		const b = await context('r23-b');
		const other = await context('r23-b', 'r23-other');
		const valid = await form(a, 'true');
		const before = protectedSnapshot();
		const beforePreferences = preferenceSnapshot();
		expect(await act(b, valid)).toMatchObject({ status: 409 });
		expect(await act(other, valid)).toMatchObject({ status: 409 });
		for (const fields of [
			{ ...valid, userId: 'r23-other' },
			{ ...valid, academyId: 'r23-b' },
			{ ...valid, phone: '01000000000' },
			{ ...valid, email: 'other@example.test' },
			{ ...valid, pushNotifyConsent: 'true' },
			{ ...valid, emailNotifyConsent: 'on' },
			{ ...valid, password: 'x' },
			{ emailNotifyConsent: 'true' }
		])
			expect(await act(a, fields)).toMatchObject({ status: 400 });
		const dup = new URLSearchParams(valid);
		dup.append('emailNotifyConsent', 'false');
		expect(await act(a, dup)).toMatchObject({ status: 400 });
		expect(preferenceSnapshot()).toEqual(beforePreferences);
		expect(await act(a, valid)).toMatchObject({ success: true });
		const saved = preferenceSnapshot();
		expect(await act(a, valid)).toMatchObject({ status: 409 });
		expect(preferenceSnapshot()).toEqual(saved);
		expect(await act(a, await form(a, 'false'))).toMatchObject({ success: true });
		expect(protectedSnapshot()).toEqual(before);
	});
	it('denies missing, forged, foreign and stale membership and disabled or corrupt flag', async () => {
		const a = await context();
		const valid = await form(a, 'true');
		const before = protectedSnapshot();
		const beforePreferences = preferenceSnapshot();
		for (const l of [
			{ ...a, simulationAcademyId: null },
			{ ...a, simulationAcademyId: 'unknown' },
			{ ...a, user: { ...a.user!, id: 'r23-other' } },
			{ ...a, user: { ...a.user!, id: 'r23-phantom' } },
			{ ...a, user: { ...a.user!, id: 'testuser' } },
			{ ...a, academyMembership: { role: 'office' as const, linkedTeacherId: null } },
			{ ...a, academyMembership: { role: 'parent' as const, linkedTeacherId: 'teacher-demo' } }
		]) {
			await expect(read(l)).rejects.toMatchObject({ status: 403 });
			expect(await act(l, valid)).toMatchObject({ status: 403 });
		}
		await expect(read({ ...a, user: null })).rejects.toMatchObject({ status: 401 });
		expect(await act({ ...a, user: null }, valid)).toMatchObject({ status: 401 });
		for (const flag of [0, 2]) {
			db.prepare("UPDATE academy_flags SET parent_portal_enabled=? WHERE academy_id='r23-a'").run(
				flag
			);
			await expect(read(a)).rejects.toMatchObject({ status: 403 });
			expect(await act(a, valid)).toMatchObject({ status: 403 });
			expect(
				await portalLoad({ locals: a, setHeaders: vi.fn() } as unknown as Parameters<
					typeof portalLoad
				>[0])
			).toMatchObject({ settingsSupported: false });
		}
		db.exec(
			"UPDATE academy_flags SET parent_portal_enabled=1 WHERE academy_id='r23-a'; UPDATE memberships SET role='office' WHERE user_id='r23-parent' AND academy_id='r23-a'"
		);
		await expect(read(a)).rejects.toMatchObject({ status: 403 });
		expect(await act(a, valid)).toMatchObject({ status: 403 });
		db.exec(
			"UPDATE memberships SET role='parent' WHERE user_id='r23-parent' AND academy_id='r23-a'"
		);
		expect(protectedSnapshot()).toEqual(before);
		db.exec("DELETE FROM memberships WHERE user_id='r23-parent' AND academy_id='r23-a'");
		await expect(read(a)).rejects.toMatchObject({ status: 403 });
		expect(await act(a, valid)).toMatchObject({ status: 403 });
		expect(await read(await context('r23-b'))).toMatchObject({ emailConsent: false });
		expect(preferenceSnapshot()).toEqual(beforePreferences);
	});
});
