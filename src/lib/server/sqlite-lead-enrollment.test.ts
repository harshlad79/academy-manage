import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ensureSimulationSeed } from '$lib/simulation/sqlite';
import { resolveActiveAcademyContext } from '$lib/server/active-academy';
import { actions } from '../../routes/enrollments/+page.server';
import { load as list } from '../../routes/leads/+page.server';
import { load as detail } from '../../routes/leads/[id]/+page.server';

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

const dir = mkdtempSync(join(tmpdir(), 'academy-r38-milestone-'));
const path = join(dir, 'fixture.sqlite');
const original = process.env.SIMULATION_DB_PATH;
const branch = 'r38-branch';
const demo = 'academy-demo';
let db: DatabaseSync;
beforeAll(() => {
	process.env.SIMULATION_DB_PATH = path;
	const old = new DatabaseSync(path);
	old.exec(`PRAGMA foreign_keys=OFF; CREATE TABLE leads(id TEXT PRIMARY KEY,academy_id TEXT NOT NULL REFERENCES academies(id),student_name TEXT NOT NULL,guardian_name TEXT NOT NULL,phone TEXT NOT NULL,memo TEXT,source TEXT NOT NULL,status TEXT NOT NULL,student_id TEXT,created_at TEXT NOT NULL,converted_at TEXT);
 INSERT INTO leads VALUES ('r38-legacy','academy-demo','Legacy','Guardian','01000000050',NULL,'staff','converted','student-1','2026-10-01T00:00:00Z',NULL);`);
	old.close();
	ensureSimulationSeed();
	db = new DatabaseSync(path);
	db.exec(`
 INSERT INTO academies(id,name,status) VALUES ('r38-branch','R38 Branch','active');
 INSERT INTO memberships(user_id,academy_id,role) VALUES ('testuser','r38-branch','office'),('teacher-demo','r38-branch','teacher'),('parent-kim','r38-branch','parent');
 INSERT INTO students(id,academy_id,name) VALUES ('r38-first','r38-branch','First'),('r38-rollback','r38-branch','Rollback'),('r38-unlinked','r38-branch','Unlinked'),('r38-admin-student','academy-demo','Admin');
 INSERT INTO courses(id,academy_id,name) VALUES ('r38-c1','r38-branch','First course'),('r38-c2','r38-branch','Second course'),('r38-demo-course','academy-demo','Demo course');
 INSERT INTO leads(id,academy_id,student_name,guardian_name,phone,source,status,student_id,created_at,converted_at) VALUES
 ('r38-lead','r38-branch','First','Guardian','01000000001','staff','converted','r38-first','2026-10-01T00:00:00Z','2026-10-02T00:00:00Z'),
 ('r38-rollback-lead','r38-branch','Rollback','Guardian','01000000002','staff','converted','r38-rollback','2026-10-01T00:00:00Z','2026-10-02T00:00:00Z'),
 ('r38-foreign-link','academy-demo','Foreign','Guardian','01000000003','staff','converted','r38-first','2026-10-01T00:00:00Z',NULL),
 ('r38-ordinary','r38-branch','Ordinary','Guardian','01000000004','staff','contacted','r38-first','2026-10-01T00:00:00Z',NULL),
 ('r38-dangling','r38-branch','Dangling','Guardian','01000000005','staff','converted','missing','2026-10-01T00:00:00Z',NULL),
 ('r38-no-link','r38-branch','No link','Guardian','01000000006','staff','converted',NULL,'2026-10-01T00:00:00Z',NULL),
 ('r38-admin-lead','academy-demo','Admin','Guardian','01000000007','staff','converted','r38-admin-student','2026-10-01T00:00:00Z','2026-10-02T00:00:00Z');`);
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
async function create(
	locals: App.Locals,
	studentId: string,
	courseId: string,
	extra: Record<string, string> = {}
) {
	const action = actions.create!;
	return action({
		locals,
		request: new Request('http://localhost/enrollments?/create', {
			method: 'POST',
			body: new URLSearchParams({ studentId, courseId, ...extra })
		})
	} as Parameters<typeof action>[0]);
}
async function read(locals: App.Locals, id: string) {
	return detail({ locals, params: { id } } as Parameters<typeof detail>[0]);
}
async function rows(locals: App.Locals) {
	return list({ locals, url: new URL('http://localhost/leads?status=converted') } as Parameters<
		typeof list
	>[0]);
}
function row(id: string) {
	return db.prepare('SELECT * FROM leads WHERE id=?').get(id)!;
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
function protectedRows(s: ReturnType<typeof snapshot>) {
	return Object.fromEntries(
		Object.entries(s).filter(([k]) => k !== 'leads' && k !== 'enrollments')
	);
}
describe('R38 first enrollment milestone', () => {
	it('migrates old leads without fabricated timestamp; existing enrollment date remains unknown', async () => {
		expect(db.prepare('PRAGMA table_info(leads)').all()).toEqual(
			expect.arrayContaining([expect.objectContaining({ name: 'enrolled_at', notnull: 0 })])
		);
		expect(row('r38-legacy')).toMatchObject({ enrolled_at: null, converted_at: null });
		const actor = await context(demo);
		expect(await read(actor, 'r38-legacy')).toMatchObject({
			lead: { enrolledAt: null, enrollmentDateUnknown: true }
		});
		expect(await create(actor, 'student-1', 'r38-demo-course')).toMatchObject({ success: true });
		expect(row('r38-legacy')).toMatchObject({ enrolled_at: null });
		expect(await rows(actor)).toMatchObject({
			leads: expect.arrayContaining([
				expect.objectContaining({ id: 'r38-legacy', enrollmentDateUnknown: true, enrolledAt: null })
			])
		});
	});
	it('first and second legitimate enrollments preserve one milestone and all unrelated data', async () => {
		const actor = await context();
		expect(await read(actor, 'r38-lead')).toMatchObject({
			lead: { enrolledAt: null, enrollmentDateUnknown: false }
		});
		const before = snapshot();
		const start = Date.now();
		expect(await create(actor, 'r38-first', 'r38-c1')).toMatchObject({ success: true });
		const marker = row('r38-lead').enrolled_at;
		expect(typeof marker).toBe('string');
		expect(Date.parse(String(marker))).toBeGreaterThanOrEqual(start);
		expect(Date.parse(String(marker))).toBeLessThanOrEqual(Date.now());
		const after = snapshot();
		expect(after.enrollments).toEqual([
			...before.enrollments,
			expect.objectContaining({ academy_id: branch, student_id: 'r38-first', course_id: 'r38-c1' })
		]);
		expect(after.leads).toEqual(
			before.leads.map((r) => (r.id === 'r38-lead' ? { ...r, enrolled_at: marker } : r))
		);
		expect(protectedRows(after)).toEqual(protectedRows(before));
		expect(await read(actor, 'r38-lead')).toMatchObject({
			lead: { status: 'converted', enrolledAt: marker, enrollmentDateUnknown: false }
		});
		expect(await rows(actor)).toMatchObject({
			leads: expect.arrayContaining([
				expect.objectContaining({ id: 'r38-lead', enrolledAt: marker })
			])
		});
		expect(await create(actor, 'r38-first', 'r38-c1')).toMatchObject({ status: 400 });
		expect(snapshot()).toEqual(after);
		expect(await create(actor, 'r38-first', 'r38-c2')).toMatchObject({ success: true });
		expect(row('r38-lead').enrolled_at).toBe(marker);
		expect(snapshot().leads).toEqual(after.leads);
	});
	it('admin enrollment works; ordinary, foreign and unlinked leads remain unchanged', async () => {
		const before = snapshot();
		expect(await create(await context(demo), 'r38-admin-student', 'r38-demo-course')).toMatchObject(
			{ success: true }
		);
		expect(row('r38-admin-lead')).toMatchObject({ enrolled_at: expect.any(String) });
		expect(await create(await context(), 'r38-unlinked', 'r38-c1')).toMatchObject({
			success: true
		});
		expect(snapshot().leads.filter((r) => r.id !== 'r38-admin-lead')).toEqual(
			before.leads.filter((r) => r.id !== 'r38-admin-lead')
		);
		expect(protectedRows(snapshot())).toEqual(protectedRows(before));
	});
	it('denies foreign or forged enrollment and rolls back on marker write error', async () => {
		const actor = await context();
		const before = snapshot();
		for (const id of ['teacher-demo', 'parent-kim']) {
			const forged = await context(branch, id);
			forged.academyMembership = { role: 'academy_admin', linkedTeacherId: null };
			expect(await create(forged, 'r38-rollback', 'r38-c1')).toMatchObject({ status: 403 });
		}
		expect(await create(actor, 'r38-admin-student', 'r38-c1')).toMatchObject({ status: 400 });
		expect(await create(actor, 'r38-rollback', 'r38-demo-course')).toMatchObject({ status: 400 });
		expect(
			await create(actor, 'r38-rollback', 'r38-c1', { enrolledAt: '2020-01-01' })
		).toMatchObject({ status: 400 });
		expect(
			await create({ ...actor, simulationAcademyId: null }, 'r38-rollback', 'r38-c1')
		).toMatchObject({ status: 403 });
		expect(snapshot()).toEqual(before);
		db.exec(
			"CREATE TRIGGER r38_abort BEFORE UPDATE ON leads WHEN NEW.id='r38-rollback-lead' BEGIN SELECT RAISE(ABORT,'fixture failure'); END"
		);
		try {
			expect(await create(actor, 'r38-rollback', 'r38-c1')).toMatchObject({ status: 503 });
		} finally {
			db.exec('DROP TRIGGER r38_abort');
		}
		expect(snapshot()).toEqual(before);
		expect(await create(actor, 'r38-rollback', 'r38-c1')).toMatchObject({ success: true });
		expect(row('r38-rollback-lead')).toMatchObject({ enrolled_at: expect.any(String) });
	});
	it('both staff views consume milestone and explicitly label unknown dates', () => {
		for (const f of ['src/routes/leads/+page.svelte', 'src/routes/leads/[id]/+page.svelte']) {
			const src = readFileSync(f, 'utf8');
			expect(src).toContain('enrollmentDateUnknown');
			expect(src).toContain('수강 등록일 미확인');
			expect(src).toContain('등록됨·수강 미배정');
			expect(src).not.toContain('수강 등록 정보 미지원');
		}
	});
});
