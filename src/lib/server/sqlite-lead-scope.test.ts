import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ensureSimulationSeed } from '$lib/simulation/sqlite';
import { resolveActiveAcademyContext, simulationRouteAllowed } from '$lib/server/active-academy';
import { load, actions } from '../../routes/leads/+page.server';
import { load as detail, actions as detailActions } from '../../routes/leads/[id]/+page.server';
import { load as applyLoad, actions as applyActions } from '../../routes/apply/+page.server';
import { handle } from '../../hooks.server';
import { load as layout } from '../../routes/+layout.server';

vi.mock('$lib/server/auth', () => ({
	isMockAuthMode: () => true,
	getAuth: () => ({ api: { getSession: async () => ({ user: null, session: null }) } })
}));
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

const dir = mkdtempSync(join(tmpdir(), 'academy-r35-leads-'));
const path = join(dir, 'fixture.sqlite');
const original = process.env.SIMULATION_DB_PATH;
let db: DatabaseSync;
const branch = 'r35-branch';
const demo = 'academy-demo';
const fields = {
	studentName: ' R35 synthetic student ',
	guardianName: ' R35 synthetic guardian ',
	phone: '010-0000-0041',
	memo: ' R35 synthetic memo '
};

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
 ('r35-foreign','academy-demo','R35 FOREIGN SECRET','R35 FOREIGN GUARDIAN','01000000046','R35 FOREIGN MEMO','staff','new',NULL,'2026-11-03T00:00:00Z');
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
describe('SQLite scoped consultation listing and staff registration', () => {
	it('lists and filters only the selected academy, masks corrupt student links, admits only the scoped route', async () => {
		const actor = await context();
		expect(await list(actor, 'new')).toMatchObject({
			academyIdHex: branch,
			localRegistrationOnly: true,
			applyUrl: 'http://localhost/apply?a=r35-branch',
			leads: [
				{
					id: 'r35-local',
					studentName: 'R35 branch only',
					guardianName: 'R35 local guardian',
					phone: '01000000042'
				}
			]
		});
		expect(await list(actor, 'waitlisted')).toMatchObject({
			leads: [{ id: 'r35-local-wait', source: 'web' }]
		});
		expect(await list(actor, 'converted')).toMatchObject({
			leads: [
				{
					id: 'r35-local-linked',
					studentIdHex: 'r35-local-student',
					convertedAt: null,
					enrolledAt: null
				},
				{ id: 'r35-corrupt', studentIdHex: null, convertedAt: null, enrolledAt: null }
			]
		});
		expect(JSON.stringify(await list(actor))).not.toContain('R35 FOREIGN');
		expect(await list(await context(demo, 'r35-admin'), 'new')).toMatchObject({
			leads: [{ id: 'r35-foreign' }]
		});
		expect(simulationRouteAllowed(branch, 'office', '/leads')).toBe(true);
		expect(simulationRouteAllowed(branch, 'academy_admin', '/leads')).toBe(true);
		expect(simulationRouteAllowed(demo, 'teacher', '/leads')).toBe(false);
		expect(simulationRouteAllowed(demo, 'super_admin', '/leads')).toBe(false);
		expect(simulationRouteAllowed(branch, 'parent', '/leads')).toBe(false);
		const menu = await layout({
			locals: actor,
			url: new URL('http://localhost/leads')
		} as Parameters<typeof layout>[0]);
		expect(menu?.navLinks.some((l: { href: string }) => l.href === '/leads')).toBe(true);
		const platformMenu = await layout({
			locals: await context(demo, 'superadmin'),
			url: new URL('http://localhost/')
		} as Parameters<typeof layout>[0]);
		expect(platformMenu?.navLinks.some((l: { href: string }) => l.href === '/leads')).toBe(false);
	});
	it('creates exactly one staff lead in the selected academy with canonical fields, no enrollment or account creation', async () => {
		const actor = await context();
		const before = snapshot();
		expect(await act(actor, fields)).toMatchObject({ success: true });
		const row = db.prepare("SELECT * FROM leads WHERE student_name='R35 synthetic student'").get();
		expect(row).toMatchObject({
			academy_id: branch,
			student_name: 'R35 synthetic student',
			guardian_name: 'R35 synthetic guardian',
			phone: '01000000041',
			memo: 'R35 synthetic memo',
			source: 'staff',
			status: 'new',
			student_id: null
		});
		expect(await list(actor, 'new')).toMatchObject({
			leads: expect.arrayContaining([
				expect.objectContaining({ studentName: 'R35 synthetic student' })
			])
		});
		expect(JSON.stringify(await list(await context(demo, 'r35-admin')))).not.toContain(
			'R35 synthetic student'
		);
		const after = snapshot();
		expect(after.leads).toHaveLength(before.leads.length + 1);
		expect(
			after.leads.filter(
				(r) => (r as Record<string, unknown>).id !== (row as Record<string, unknown>).id
			)
		).toEqual(before.leads);
		expect(Object.fromEntries(Object.entries(after).filter(([key]) => key !== 'leads'))).toEqual(
			Object.fromEntries(Object.entries(before).filter(([key]) => key !== 'leads'))
		);
		expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
	});
	it('rejects invalid, duplicate and forged submitted fields without effects', async () => {
		const actor = await context();
		const before = snapshot();
		const patches: Record<string, string>[] = [
			{ studentName: '' },
			{ guardianName: ' ' },
			{ studentName: 'x'.repeat(121) },
			{ studentName: 'invalid\u0000name' },
			{ guardianName: 'x'.repeat(121) },
			{ phone: '123' },
			{ memo: 'x'.repeat(501) },
			{ academyId: demo },
			{ createdByUserId: 'r35-admin' },
			{ studentId: 'r35-foreign-student' },
			{ status: 'converted' },
			{ source: 'web' }
		];
		for (const patch of patches) {
			expect(await act(actor, { ...fields, ...patch })).toMatchObject({ status: 400 });
		}
		const duplicate = new FormData();
		for (const [key, value] of Object.entries(fields)) duplicate.append(key, value);
		duplicate.append('studentName', 'Duplicate');
		expect(await act(actor, duplicate)).toMatchObject({ status: 400 });
		const file = new FormData();
		for (const [key, value] of Object.entries(fields)) file.append(key, value);
		file.set('memo', new Blob(['fixture']), 'synthetic.txt');
		expect(await act(actor, file)).toMatchObject({ status: 400 });
		expect(snapshot()).toEqual(before);
	});
	it('revalidates persisted membership, selected academy and role for reads and writes', async () => {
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
			await expect(list(actor)).rejects.toMatchObject({ status: 403 });
			expect(await act(actor, fields)).toMatchObject({ status: 403 });
		}
		const missing = await context();
		missing.simulationAcademyId = null;
		await expect(list(missing)).rejects.toMatchObject({ status: 403 });
		expect(await act(missing, fields)).toMatchObject({ status: 403 });
		const stale = await context();
		db.exec("DELETE FROM memberships WHERE user_id='testuser' AND academy_id='r35-branch'");
		try {
			await expect(list(stale)).rejects.toMatchObject({ status: 403 });
			expect(await act(stale, fields)).toMatchObject({ status: 403 });
		} finally {
			db.exec(
				"INSERT INTO memberships(user_id,academy_id,role) VALUES ('testuser','r35-branch','office')"
			);
		}
		const after = snapshot();
		expect(after.leads).toEqual(before.leads);
		expect(after.students).toEqual(before.students);
		expect(after.enrollments).toEqual(before.enrollments);
		expect(after.users).toEqual(before.users);
	});
	it('permits persisted academy admin registration, denies inactive selection and rolls back failed writes', async () => {
		const admin = await context(demo, 'r35-admin');
		const before = snapshot();
		expect(await act(admin, { ...fields, studentName: 'R35 admin only', memo: '' })).toMatchObject({
			success: true
		});
		const row = db.prepare("SELECT * FROM leads WHERE student_name='R35 admin only'").get();
		expect(row).toMatchObject({
			academy_id: demo,
			source: 'staff',
			status: 'new',
			memo: null,
			student_id: null
		});
		const after = snapshot();
		expect(after.leads).toHaveLength(before.leads.length + 1);
		expect(
			after.leads.filter(
				(r) => (r as Record<string, unknown>).id !== (row as Record<string, unknown>).id
			)
		).toEqual(before.leads);
		expect(Object.fromEntries(Object.entries(after).filter(([key]) => key !== 'leads'))).toEqual(
			Object.fromEntries(Object.entries(before).filter(([key]) => key !== 'leads'))
		);
		expect(JSON.stringify(await list(await context()))).not.toContain('R35 admin only');
		const actor = await context();
		db.exec("UPDATE academies SET status='inactive' WHERE id='r35-branch'");
		try {
			await expect(list(actor)).rejects.toMatchObject({ status: 403 });
			expect(await act(actor, fields)).toMatchObject({ status: 403 });
		} finally {
			db.exec("UPDATE academies SET status='active' WHERE id='r35-branch'");
		}
		expect(snapshot()).toEqual(after);
		db.exec(
			"CREATE TRIGGER r35_failure BEFORE INSERT ON leads WHEN NEW.student_name='R35 rollback' BEGIN SELECT RAISE(ABORT,'fixture rejection'); END"
		);
		try {
			expect(await act(actor, { ...fields, studentName: 'R35 rollback' })).toMatchObject({
				status: 503
			});
			expect(snapshot()).toEqual(after);
		} finally {
			db.exec('DROP TRIGGER r35_failure');
		}
		expect(await list(actor, 'new')).toMatchObject({ leads: expect.any(Array) });
		expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
	});
	it('denies malformed conversion and status requests and missing public target', async () => {
		const actor = await context();
		const before = snapshot();
		expect(simulationRouteAllowed(demo, 'academy_admin', '/leads/[id]')).toBe(true);
		expect(simulationRouteAllowed(null, null, '/apply')).toBe(true);
		await expect(
			detail({ locals: actor, params: { id: 'r35-foreign' } } as Parameters<typeof detail>[0])
		).rejects.toMatchObject({ status: 404 });
		expect(
			await act(actor, { leadId: 'r35-foreign', status: 'closed' }, 'updateStatus')
		).toMatchObject({ status: 400 });
		expect(await act(actor, { leadId: 'r35-foreign' }, 'convertLead')).toMatchObject({
			status: 400
		});
		for (const name of ['updateStatus', 'convertLead']) {
			const action = detailActions[name]!;
			expect(
				await action({
					locals: actor,
					params: { id: 'r35-foreign' },
					request: new Request('http://localhost/leads/r35-foreign?/' + name, {
						method: 'POST',
						body: new URLSearchParams({ status: 'closed' })
					})
				} as Parameters<typeof action>[0])
			).toMatchObject({ status: 400 });
		}
		await expect(
			applyLoad({ url: new URL('http://localhost/apply?a=missing') } as Parameters<
				typeof applyLoad
			>[0])
		).rejects.toMatchObject({ status: 404 });
		const apply = applyActions.default!;
		expect(
			await apply({
				url: new URL('http://localhost/apply'),
				request: new Request('http://localhost/apply', {
					method: 'POST',
					body: new URLSearchParams({ ...fields, academyId: branch })
				})
			} as Parameters<typeof apply>[0])
		).toMatchObject({ status: 400 });
		expect(snapshot()).toEqual(before);
	});
});

const anonymous: App.Locals = {
	user: null,
	session: null,
	academyMembership: null,
	simulationAcademyId: null
};
async function publicLoad(target: string) {
	return applyLoad({ url: new URL('http://localhost/apply' + target) } as Parameters<
		typeof applyLoad
	>[0]);
}
async function publicAct(
	target: string,
	values: Record<string, string> | FormData,
	locals = anonymous
) {
	const url = new URL('http://localhost/apply' + target);
	const action = applyActions.default!;
	return action({
		url,
		locals,
		request: new Request(url, {
			method: 'POST',
			body: values instanceof FormData ? values : new URLSearchParams(values)
		})
	} as Parameters<typeof action>[0]);
}
describe('R39 public application', () => {
	it('admits only the exact public form and success through the anonymous hook; no private navigation', async () => {
		for (const route of [
			'/apply',
			'/apply/success',
			'/leads',
			'/leads/[id]',
			'/apply/other',
			'/students'
		]) {
			const event = {
				locals: {},
				route: { id: route },
				url: new URL('http://localhost' + route),
				request: new Request('http://localhost' + route),
				cookies: { get: () => undefined }
			};
			const resolve = vi.fn(async () => new Response('fixture'));
			const invocation = handle({ event, resolve } as unknown as Parameters<typeof handle>[0]);
			if (route === '/apply' || route === '/apply/success') {
				expect((await invocation).status).toBe(200);
				expect(resolve).toHaveBeenCalledTimes(1);
			} else {
				await expect(invocation).rejects.toMatchObject({ status: 403 });
				expect(resolve).not.toHaveBeenCalled();
			}
		}
		const actor = await context(branch, 'parent-kim');
		for (const path of ['/apply', '/apply/success']) {
			expect(
				await layout({ locals: actor, url: new URL('http://localhost' + path) } as Parameters<
					typeof layout
				>[0])
			).toMatchObject({ user: null, academyRole: null, navLinks: [], academySwitcher: null });
		}
		await expect(list(anonymous)).rejects.toMatchObject({ status: 401 });
	});
	it('resolves only the public target and creates one web/new Lead, independent of actor selection', async () => {
		expect(await publicLoad('?a=' + branch)).toEqual({
			academyId: branch,
			academyName: 'R35 Branch'
		});
		const actor = await context(demo, 'r35-admin');
		const before = snapshot();
		await expect(
			publicAct(
				'?a=' + branch,
				{ ...fields, academyId: branch, studentName: 'R39 synthetic applicant' },
				actor
			)
		).rejects.toMatchObject({ status: 303, location: '/apply/success' });
		const after = snapshot();
		const row = db
			.prepare("SELECT * FROM leads WHERE student_name='R39 synthetic applicant'")
			.get();
		expect(row).toMatchObject({
			academy_id: branch,
			source: 'web',
			status: 'new',
			student_id: null,
			converted_at: null,
			enrolled_at: null,
			phone: '01000000041',
			guardian_name: 'R35 synthetic guardian',
			memo: 'R35 synthetic memo'
		});
		expect(after.leads).toHaveLength(before.leads.length + 1);
		expect(
			after.leads.filter(
				(r) => (r as Record<string, unknown>).id !== (row as Record<string, unknown>).id
			)
		).toEqual(before.leads);
		expect({ ...after, leads: before.leads }).toEqual(before);
		expect(JSON.stringify(await list(actor))).not.toContain('R39 synthetic applicant');
		expect(JSON.stringify(await list(await context()))).toContain('R39 synthetic applicant');
		expect(await list(actor)).toMatchObject({ applyUrl: 'http://localhost/apply?a=academy-demo' });
		const b = snapshot();
		await expect(
			publicAct('?a=' + demo, {
				...fields,
				academyId: demo,
				studentName: 'R39 anonymous applicant',
				memo: ''
			})
		).rejects.toMatchObject({ status: 303 });
		expect(
			db
				.prepare(
					"SELECT academy_id,source,status,memo FROM leads WHERE student_name='R39 anonymous applicant'"
				)
				.get()
		).toMatchObject({ academy_id: demo, source: 'web', status: 'new', memo: null });
		expect(snapshot().leads).toHaveLength(b.leads.length + 1);
		expect({ ...snapshot(), leads: b.leads }).toEqual(b);
	});
	it('rejects missing, duplicate, forged, invalid and inactive targets and invalid fields without writes', async () => {
		db.exec("UPDATE academies SET status='inactive' WHERE id='r35-branch'");
		try {
			const before = snapshot();
			await expect(publicLoad('?a=' + branch)).rejects.toMatchObject({ status: 404 });
			expect(await publicAct('?a=' + branch, { ...fields, academyId: branch })).toMatchObject({
				status: 400
			});
			expect(snapshot()).toEqual(before);
		} finally {
			db.exec("UPDATE academies SET status='active' WHERE id='r35-branch'");
		}
		const before = snapshot();
		for (const query of ['', '?a=missing', '?a=%20' + branch, '?a=' + branch + '&a=' + demo]) {
			await expect(publicLoad(query)).rejects.toMatchObject({ status: 404 });
			expect(await publicAct(query, { ...fields, academyId: branch })).toMatchObject({
				status: 400
			});
		}
		const valid = { ...fields, academyId: branch };
		const patches: Record<string, string>[] = [
			{ academyId: demo },
			{ academyId: '' },
			{ studentName: '' },
			{ guardianName: ' ' },
			{ studentName: 'x'.repeat(121) },
			{ guardianName: 'x'.repeat(121) },
			{ phone: '123' },
			{ memo: 'x'.repeat(501) },
			{ status: 'converted' },
			{ source: 'staff' },
			{ studentId: 'forged' },
			{ leadId: 'forged' },
			{ createdByUserId: 'forged' }
		];
		for (const patch of patches)
			expect(await publicAct('?a=' + branch, { ...valid, ...patch })).toMatchObject({
				status: 400
			});
		const duplicate = new FormData();
		for (const [k, v] of Object.entries(valid)) duplicate.append(k, v);
		duplicate.append('academyId', branch);
		expect(await publicAct('?a=' + branch, duplicate)).toMatchObject({ status: 400 });
		duplicate.delete('academyId');
		duplicate.append('academyId', branch);
		duplicate.set('memo', new Blob(['fixture']), 'fixture.txt');
		expect(await publicAct('?a=' + branch, duplicate)).toMatchObject({ status: 400 });
		expect(snapshot()).toEqual(before);
	});
	it('preserves existing public trial eligibility and rolls back failed inserts', async () => {
		db.exec("UPDATE academies SET status='trial' WHERE id='r35-branch'");
		try {
			expect(await publicLoad('?a=' + branch)).toEqual({
				academyId: branch,
				academyName: 'R35 Branch'
			});
		} finally {
			db.exec("UPDATE academies SET status='active' WHERE id='r35-branch'");
		}
		const before = snapshot();
		db.exec(
			"CREATE TRIGGER r39_failure BEFORE INSERT ON leads BEGIN SELECT RAISE(ABORT,'fixture rejection'); END"
		);
		try {
			expect(await publicAct('?a=' + branch, { ...fields, academyId: branch })).toMatchObject({
				status: 500
			});
			expect(snapshot()).toEqual(before);
		} finally {
			db.exec('DROP TRIGGER r39_failure');
		}
		expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
	});
});
