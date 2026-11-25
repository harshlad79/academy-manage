import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ensureSimulationSeed } from '$lib/simulation/sqlite';
import { resolveActiveAcademyContext } from '$lib/server/active-academy';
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

const dir = mkdtempSync(join(tmpdir(), 'academy-r37-leads-'));
const path = join(dir, 'fixture.sqlite');
const original = process.env.SIMULATION_DB_PATH;
let db: DatabaseSync;
const branch = 'r37-branch';
const demo = 'academy-demo';
beforeAll(() => {
	process.env.SIMULATION_DB_PATH = path;
	const old = new DatabaseSync(path);
	old.exec(`PRAGMA foreign_keys=OFF;
 CREATE TABLE leads(id TEXT PRIMARY KEY,academy_id TEXT NOT NULL REFERENCES academies(id),student_name TEXT NOT NULL,guardian_name TEXT NOT NULL,phone TEXT NOT NULL,memo TEXT,source TEXT NOT NULL,status TEXT NOT NULL,student_id TEXT,created_at TEXT NOT NULL);
 INSERT INTO leads VALUES ('r37-legacy','academy-demo','Legacy','Guardian','01000000050',NULL,'staff','converted','student-1','2026-10-01T00:00:00Z');`);
	old.close();
	ensureSimulationSeed();
	db = new DatabaseSync(path);
	db.exec(`
 INSERT INTO academies(id,name,status) VALUES ('r37-branch','R37 Branch','active');
 INSERT INTO memberships(user_id,academy_id,role) VALUES ('testuser','r37-branch','office'),('teacher-demo','r37-branch','teacher'),('parent-kim','r37-branch','parent');
 INSERT INTO users(id,name,email) VALUES ('r37-admin','R37 admin','r37-admin@example.test');
 INSERT INTO memberships(user_id,academy_id,role) VALUES ('r37-admin','academy-demo','academy_admin');
 INSERT INTO students(id,academy_id,name) VALUES ('r37-local-student','r37-branch','R37 local linked'),('r37-foreign-student','academy-demo','R37 foreign linked');
 INSERT INTO leads(id,academy_id,student_name,guardian_name,phone,memo,source,status,student_id,created_at) VALUES
 ('r37-local','r37-branch','R37 branch only','R37 local guardian','01000000042','R37 branch memo','staff','new',NULL,'2026-11-02T00:00:00Z'),
 ('r37-local-wait','r37-branch','R37 waiting','R37 wait guardian','01000000043',NULL,'web','waitlisted',NULL,'2026-11-01T00:00:00Z'),
 ('r37-local-linked','r37-branch','R37 linked','R37 linked guardian','01000000044',NULL,'staff','converted','r37-local-student','2026-10-30T00:00:00Z'),
 ('r37-corrupt','r37-branch','R37 corrupt link','R37 guardian','01000000045',NULL,'staff','converted','r37-foreign-student','2026-10-29T00:00:00Z'),
 ('r37-foreign','academy-demo','R37 FOREIGN SECRET','R37 FOREIGN GUARDIAN','01000000046','R37 FOREIGN MEMO','staff','new',NULL,'2026-11-03T00:00:00Z'),
 ('r37-dangling','r37-branch','Fixture','Guardian','01000000047',NULL,'staff','converted','missing-student','2026-11-03T00:00:00Z'),
 ('r37-unlinked-converted','r37-branch','Fixture','Guardian','01000000048',NULL,'staff','converted',NULL,'2026-11-03T00:00:00Z'),
 ('r37-linked-ordinary','r37-branch','Fixture','Guardian','01000000049',NULL,'staff','contacted','r37-local-student','2026-11-03T00:00:00Z'),
 ('r37-closed','r37-branch','Closed','Guardian','01000000051',NULL,'staff','closed',NULL,'2026-11-03T00:00:00Z'),
 ('r37-bad-phone','r37-branch','Bad','Guardian','bad',NULL,'staff','new',NULL,'2026-11-03T00:00:00Z');
 INSERT INTO students(id,academy_id,name) VALUES ('r37-same-name','academy-demo','R37 FOREIGN SECRET');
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

async function convert(
	locals: App.Locals,
	id: string,
	scope: string,
	fromList = true,
	extra: Record<string, string> = {}
) {
	if (fromList) return act(locals, { leadId: id, conversionScope: scope, ...extra }, 'convertLead');
	const action = detailActions.convertLead!;
	return action({
		locals,
		params: { id },
		request: new Request('http://localhost/leads/' + id + '?/convertLead', {
			method: 'POST',
			body: new URLSearchParams({ conversionScope: scope, ...extra })
		})
	} as Parameters<typeof action>[0]);
}
async function scope(locals: App.Locals, id: string) {
	const result = await read(locals, id);
	return (result as unknown as { conversionScope: string | null }).conversionScope;
}
const dummy = 'a'.repeat(64);
function row(id: string) {
	return db.prepare('SELECT * FROM leads WHERE id=?').get(id) as Record<string, unknown>;
}
function protectedTables(s: ReturnType<typeof snapshot>) {
	return Object.fromEntries(Object.entries(s).filter(([k]) => k !== 'leads' && k !== 'students'));
}
describe('R37 atomic tenant-scoped lead conversion', () => {
	it('migrates a legacy lead without fabricating a timestamp and exposes only eligible controls', async () => {
		const actor = await context();
		expect(db.prepare('PRAGMA table_info(leads)').all()).toEqual(
			expect.arrayContaining([expect.objectContaining({ name: 'converted_at', notnull: 0 })])
		);
		expect(row('r37-legacy')).toMatchObject({
			status: 'converted',
			student_id: 'student-1',
			converted_at: null
		});
		expect(await read(await context(demo, 'r37-admin'), 'r37-legacy')).toMatchObject({
			lead: { convertedAt: null, studentIdHex: 'student-1' },
			conversionScope: null
		});
		expect(await scope(actor, 'r37-local')).toMatch(/^[a-f0-9]{64}$/);
		expect(await scope(actor, 'r37-local-wait')).toMatch(/^[a-f0-9]{64}$/);
		for (const id of ['r37-local-linked', 'r37-linked-ordinary', 'r37-closed', 'r37-bad-phone'])
			expect(await scope(actor, id)).toBeNull();
		expect(await list(actor)).toMatchObject({
			conversionForms: {
				'r37-local': expect.any(String),
				'r37-local-linked': null,
				'r37-corrupt': null,
				'r37-closed': null
			}
		});
	});
	it('converts one canonical lead through the list, preserves all other data, and returns same student on retry', async () => {
		const actor = await context();
		const before = snapshot();
		const token = (await scope(actor, 'r37-local'))!;
		const result = await convert(actor, 'r37-local', token);
		expect(result).toMatchObject({ success: true, studentId: expect.stringMatching(/^student-/) });
		const id = (result as { studentId: string }).studentId;
		const lead = row('r37-local');
		expect(lead).toMatchObject({
			status: 'converted',
			student_id: id,
			converted_at: expect.any(String)
		});
		expect(Number.isFinite(Date.parse(String(lead.converted_at)))).toBe(true);
		const after = snapshot();
		expect(after.students).toEqual([
			...before.students,
			expect.objectContaining({
				id,
				academy_id: branch,
				name: 'R37 branch only',
				grade: null,
				guardian_name: 'R37 local guardian',
				guardian_phone: '01000000042'
			})
		]);
		expect(after.leads).toEqual(
			before.leads.map((r) =>
				r.id === 'r37-local'
					? { ...r, status: 'converted', student_id: id, converted_at: lead.converted_at }
					: r
			)
		);
		expect(protectedTables(after)).toEqual(protectedTables(before));
		expect(await read(actor, 'r37-local')).toMatchObject({
			lead: { studentIdHex: id, convertedAt: lead.converted_at, enrolledAt: null },
			conversionScope: null,
			statusScope: null
		});
		expect(await convert(actor, 'r37-local', token)).toMatchObject({
			success: true,
			studentId: id
		});
		expect(await convert(actor, 'r37-local', dummy)).toMatchObject({ status: 409 });
		expect(snapshot()).toEqual(after);
		expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
	});
	it('converts via detail for persisted admin and does not merge duplicate names', async () => {
		const admin = await context(demo, 'r37-admin');
		const before = snapshot();
		const token = (await scope(admin, 'r37-foreign'))!;
		const redirect = await convert(admin, 'r37-foreign', token, false).catch((e) => e);
		const lead = row('r37-foreign');
		expect(redirect).toMatchObject({
			status: 303,
			location: '/students/' + lead.student_id + '/edit'
		});
		expect(lead).toMatchObject({ status: 'converted', converted_at: expect.any(String) });
		expect(snapshot().students).toHaveLength(before.students.length + 1);
		expect(
			db.prepare('SELECT * FROM students WHERE id=?').get(lead.student_id as string)
		).toMatchObject({
			academy_id: demo,
			name: 'R37 FOREIGN SECRET',
			guardian_name: 'R37 FOREIGN GUARDIAN',
			guardian_phone: '01000000046'
		});
		expect(protectedTables(snapshot())).toEqual(protectedTables(before));
		expect(snapshot().leads.filter((r) => r.id !== 'r37-foreign')).toEqual(
			before.leads.filter((r) => r.id !== 'r37-foreign')
		);
		expect(await convert(admin, 'r37-foreign', token, false).catch((e) => e)).toMatchObject({
			status: 303,
			location: redirect.location
		});
		expect(snapshot().students).toHaveLength(before.students.length + 1);
	});
	it('rejects missing/foreign/corrupt, closed, malformed and stale forms without any write', async () => {
		const actor = await context();
		const before = snapshot();
		for (const id of [
			'r37-foreign',
			'missing',
			'r37-corrupt',
			'r37-dangling',
			'r37-unlinked-converted'
		]) {
			expect(await convert(actor, id, dummy)).toMatchObject({ status: 404 });
			expect(await convert(actor, id, dummy, false)).toMatchObject({ status: 404 });
		}
		for (const id of ['r37-closed', 'r37-linked-ordinary', 'r37-bad-phone', 'r37-local-linked'])
			expect(await convert(actor, id, dummy)).toMatchObject({ status: 409 });
		const token = (await scope(actor, 'r37-local-wait'))!;
		for (const extra of [
			{ studentId: 'r37-foreign-student' },
			{ academyId: demo },
			{ studentName: 'forged' },
			{ guardianName: 'forged' },
			{ phone: '01000000000' },
			{ status: 'converted' },
			{ conversionScope: 'bad' }
		] as Record<string, string>[])
			expect(await convert(actor, 'r37-local-wait', token, true, extra)).toMatchObject({
				status: 400
			});
		const duplicate = new FormData();
		duplicate.append('leadId', 'r37-local-wait');
		duplicate.append('conversionScope', token);
		duplicate.append('conversionScope', token);
		expect(await act(actor, duplicate, 'convertLead')).toMatchObject({ status: 400 });
		const blob = new FormData();
		blob.append('leadId', 'r37-local-wait');
		blob.append('conversionScope', new Blob(['x']), 'fixture.txt');
		expect(await act(actor, blob, 'convertLead')).toMatchObject({ status: 400 });
		expect(await convert(actor, 'r37-local-wait', dummy)).toMatchObject({ status: 409 });
		expect(await convert(await context(demo), 'r37-legacy', token)).toMatchObject({ status: 409 });
		expect(snapshot()).toEqual(before);
		db.exec("UPDATE leads SET status='contacted' WHERE id='r37-local-wait'");
		const changed = snapshot();
		expect(await convert(actor, 'r37-local-wait', token)).toMatchObject({ status: 409 });
		expect(snapshot()).toEqual(changed);
		const changedScope = (await scope(actor, 'r37-local-wait'))!;
		db.exec("UPDATE leads SET guardian_name='Changed' WHERE id='r37-local-wait'");
		const changedFields = snapshot();
		expect(await convert(actor, 'r37-local-wait', changedScope)).toMatchObject({ status: 409 });
		expect(snapshot()).toEqual(changedFields);
	});
	it('rechecks persisted actor and rolls back Student insert when Lead update fails', async () => {
		const actor = await context();
		const token = (await scope(actor, 'r37-local-wait'))!;
		const before = snapshot();
		for (const [id, academy] of [
			['teacher-demo', branch],
			['parent-kim', branch],
			['superadmin', demo],
			['r37-admin', branch],
			['testuser', 'unknown']
		] as const) {
			const forged = await context(academy, id);
			forged.academyMembership = { role: 'academy_admin', linkedTeacherId: null };
			forged.simulationAcademyId = academy;
			expect(await convert(forged, 'r37-local-wait', token)).toMatchObject({ status: 403 });
			expect(await convert(forged, 'r37-local-wait', token, false)).toMatchObject({ status: 403 });
		}
		db.exec("DELETE FROM memberships WHERE user_id='testuser' AND academy_id='r37-branch'");
		try {
			expect(await convert(actor, 'r37-local-wait', token)).toMatchObject({ status: 403 });
		} finally {
			db.exec(
				"INSERT INTO memberships(user_id,academy_id,role) VALUES ('testuser','r37-branch','office')"
			);
		}
		expect(snapshot().leads).toEqual(before.leads);
		expect(snapshot().students).toEqual(before.students);
		db.exec(
			"CREATE TRIGGER r37_abort BEFORE UPDATE ON leads WHEN NEW.id='r37-local-wait' BEGIN SELECT RAISE(ABORT,'fixture failure'); END"
		);
		const pre = snapshot();
		try {
			expect(await convert(actor, 'r37-local-wait', token)).toMatchObject({ status: 503 });
		} finally {
			db.exec('DROP TRIGGER r37_abort');
		}
		expect(snapshot()).toEqual(pre);
		expect(await convert(actor, 'r37-local-wait', token)).toMatchObject({ success: true });
		expect(snapshot().students).toHaveLength(pre.students.length + 1);
	});
});
