import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
	ensureSimulationSeed,
	simulationCreateLead,
	simulationLeadDetail,
	simulationUpdateLeadMemo,
	simulationUpdateLeadStatus,
	simulationConvertLead,
	simulationCreateEnrollment
} from '$lib/simulation/sqlite';
import { resolveActiveAcademyContext } from '$lib/server/active-academy';
import { actions } from '../../routes/leads/+page.server';
import { actions as applyActions } from '../../routes/apply/+page.server';

const mongo = vi.hoisted(() =>
	vi.fn(() => {
		throw Error('Mongo forbidden in fixture');
	})
);
vi.mock('$lib/server/simulation-mode', () => ({ isSqliteSimulationMode: () => true }));
vi.mock('$lib/server/db', () => ({ default: mongo }));
vi.mock('$lib/server/academy-scope', () => ({ withAcademyScope: mongo }));
const dir = mkdtempSync(join(tmpdir(), 'academy-r17-provenance-'));
const path = join(dir, 'fixture.sqlite');
const prior = process.env.SIMULATION_DB_PATH;
const a = 'r17-a',
	b = 'r17-b';
let db: DatabaseSync;
let legacy: Record<string, unknown>[];
beforeAll(() => {
	process.env.SIMULATION_DB_PATH = path;
	const old = new DatabaseSync(path);
	old.exec('PRAGMA foreign_keys=OFF');
	old.exec(`CREATE TABLE leads(id TEXT PRIMARY KEY,academy_id TEXT NOT NULL REFERENCES academies(id),student_name TEXT NOT NULL,guardian_name TEXT NOT NULL,phone TEXT NOT NULL,memo TEXT,source TEXT NOT NULL,status TEXT NOT NULL,student_id TEXT,created_at TEXT NOT NULL,converted_at TEXT,enrolled_at TEXT,close_reason TEXT);
	INSERT INTO leads VALUES ('r17-legacy-staff','academy-demo','Historical staff','Guardian','01000000051','Old memo','staff','converted','student-1','2026-01-01T00:00:00Z','2026-01-02T00:00:00Z','2026-01-03T00:00:00Z',NULL),
	('r17-legacy-web','academy-demo','Historical web','Guardian','01000000052',NULL,'web','closed',NULL,'2026-02-01T00:00:00Z',NULL,NULL,'Old reason');`);
	legacy = old.prepare('SELECT * FROM leads ORDER BY id').all();
	old.close();
	ensureSimulationSeed();
	db = new DatabaseSync(path);
	db.exec(`INSERT INTO academies(id,name,status) VALUES ('r17-a','A','active'),('r17-b','B','active');
	INSERT INTO users(id,name,email) VALUES ('r17-admin','Admin','admin@example.test'),('r17-office','Office','office@example.test'),('r17-other','Other','other@example.test');
	INSERT INTO memberships(user_id,academy_id,role) VALUES ('r17-admin','r17-a','academy_admin'),('r17-office','r17-a','office'),('r17-other','r17-b','academy_admin'),('teacher-demo','r17-a','teacher'),('parent-kim','r17-a','parent'),('superadmin','r17-a','super_admin'),('r17-missing-user','r17-a','office');`);
});
afterAll(() => {
	db?.close();
	if (prior === undefined) delete process.env.SIMULATION_DB_PATH;
	else process.env.SIMULATION_DB_PATH = prior;
	rmSync(dir, { recursive: true, force: true });
});
const fields = {
	studentName: 'Synthetic student',
	guardianName: 'Synthetic guardian',
	phone: '01000000017',
	memo: 'Fixture memo'
};
async function context(id = 'r17-admin', academy = a): Promise<App.Locals> {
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
async function staff(locals: App.Locals, body: Record<string, string> = { ...fields }) {
	const action = actions.createStaffLead!;
	return action({
		locals,
		request: new Request('http://localhost/leads?/createStaffLead', {
			method: 'POST',
			body: new URLSearchParams(body)
		})
	} as Parameters<typeof action>[0]);
}
async function apply(body: Record<string, string>) {
	const action = applyActions.default!,
		url = new URL('http://localhost/apply?a=' + a);
	return action({
		url,
		request: new Request(url, { method: 'POST', body: new URLSearchParams(body) })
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
function row(name: string) {
	return db.prepare('SELECT * FROM leads WHERE student_name=?').get(name);
}
describe('C02 persisted staff creator', () => {
	it('adds a nullable column without changing or attributing historical rows', () => {
		expect(db.prepare('PRAGMA table_info(leads)').all()).toContainEqual(
			expect.objectContaining({
				name: 'created_by_user_id',
				type: 'TEXT',
				notnull: 0,
				dflt_value: null
			})
		);
		const migrated = db
			.prepare("SELECT * FROM leads WHERE id IN ('r17-legacy-staff','r17-legacy-web') ORDER BY id")
			.all();
		expect(migrated).toEqual(legacy.map((r) => ({ ...r, created_by_user_id: null })));
		ensureSimulationSeed();
		expect(
			db
				.prepare(
					"SELECT * FROM leads WHERE id IN ('r17-legacy-staff','r17-legacy-web') ORDER BY id"
				)
				.all()
		).toEqual(migrated);
	});
	it('records actual validated admin and office IDs in the selected academy, and independent other academy actor', async () => {
		const before = snapshot();
		for (const [id, academy, name] of [
			['r17-admin', a, 'R17 admin registration'],
			['r17-office', a, 'R17 office registration'],
			['r17-other', b, 'R17 other registration']
		]) {
			expect(
				await staff(await context(id, academy), { ...fields, studentName: name })
			).toMatchObject({ success: true });
			expect(row(name)).toMatchObject({
				academy_id: academy,
				created_by_user_id: id,
				source: 'staff',
				status: 'new',
				student_id: null,
				converted_at: null,
				enrolled_at: null
			});
		}
		const after = snapshot();
		expect(after.leads).toHaveLength(before.leads.length + 3);
		expect(after.leads.filter((r) => !String(r.student_name).startsWith('R17 '))).toEqual(
			before.leads
		);
		expect(Object.fromEntries(Object.entries(after).filter(([k]) => k !== 'leads'))).toEqual(
			Object.fromEntries(Object.entries(before).filter(([k]) => k !== 'leads'))
		);
	});
	it('public application leaves creator null and rejects creator injection', async () => {
		const before = snapshot();
		const body = { ...fields, academyId: a, studentName: 'R17 public application' };
		for (const key of ['createdByUserId', 'created_by_user_id', 'assignedToUserId'])
			expect(await apply({ ...body, [key]: 'r17-admin' })).toMatchObject({ status: 400 });
		expect(snapshot()).toEqual(before);
		await expect(apply(body)).rejects.toMatchObject({ status: 303, location: '/apply/success' });
		expect(row(body.studentName)).toMatchObject({
			academy_id: a,
			source: 'web',
			created_by_user_id: null,
			status: 'new'
		});
	});
	it('rejects forged form fields, foreign academy, missing user and unauthorized roles', async () => {
		const before = snapshot(),
			actor = await context();
		for (const key of [
			'createdByUserId',
			'created_by_user_id',
			'assignedToUserId',
			'academyId',
			'userId'
		])
			expect(await staff(actor, { ...fields, [key]: 'r17-other' })).toMatchObject({ status: 400 });
		for (const locals of [
			{ ...actor, simulationAcademyId: b },
			{ ...actor, simulationAcademyId: null },
			{ ...actor, simulationAcademyId: undefined },
			{ ...actor, user: { ...actor.user!, id: 'r17-missing-user' } },
			{ ...actor, user: { ...actor.user!, id: 'r17-other' } }
		])
			expect(await staff(locals)).toMatchObject({ status: 403 });
		for (const id of ['teacher-demo', 'parent-kim', 'superadmin'])
			expect(await staff(await context(id))).toMatchObject({ status: 403 });
		expect(snapshot()).toEqual(before);
	});
	it('rejects stale authorization after revocation and preserves creator history', async () => {
		const actor = await context('r17-office');
		expect(
			await staff(actor, { ...fields, studentName: 'R17 revoked creator history' })
		).toMatchObject({ success: true });
		db.exec("DELETE FROM memberships WHERE user_id='r17-office' AND academy_id='r17-a'");
		try {
			const before = snapshot();
			expect(await staff(actor)).toMatchObject({ status: 403 });
			expect(simulationCreateLead('r17-office', a, 'Blocked', 'Guardian', '01000000017', '')).toBe(
				'forbidden'
			);
			expect(snapshot()).toEqual(before);
			expect(row('R17 revoked creator history')).toMatchObject({
				created_by_user_id: 'r17-office'
			});
		} finally {
			db.exec(
				"INSERT INTO memberships(user_id,academy_id,role) VALUES ('r17-office','r17-a','office')"
			);
		}
	});
	it('rolls back the entire registration on an AFTER INSERT failure and allows the next valid request', async () => {
		const before = snapshot(),
			actor = await context();
		db.exec(
			"CREATE TRIGGER r17_fail AFTER INSERT ON leads WHEN NEW.student_name='R17 failed insert' BEGIN SELECT RAISE(FAIL,'Synthetic after-insert failure'); END;"
		);
		try {
			expect(await staff(actor, { ...fields, studentName: 'R17 failed insert' })).toMatchObject({
				status: 503
			});
			expect(snapshot()).toEqual(before);
		} finally {
			db.exec('DROP TRIGGER r17_fail');
		}
		expect(await staff(actor, { ...fields, studentName: 'R17 recovered insert' })).toMatchObject({
			success: true
		});
		expect(row('R17 recovered insert')).toMatchObject({ created_by_user_id: 'r17-admin' });
	});
	it('retains original creator through memo, status, conversion and first enrollment by another verified staff member', async () => {
		expect(await staff(await context(), { ...fields, studentName: 'R17 lifecycle' })).toMatchObject(
			{ success: true }
		);
		const original = row('R17 lifecycle');
		if (!original || typeof original.id !== 'string') throw Error('Missing created lead');
		const id = original.id,
			user = 'r17-office';
		let detail = simulationLeadDetail(user, a, id);
		if (detail.status !== 'ok' || !detail.memoScope) throw Error('Missing memo scope');
		expect(simulationUpdateLeadMemo(user, a, id, detail.memoScope, 'Updated memo')).toBe('ok');
		detail = simulationLeadDetail(user, a, id);
		if (detail.status !== 'ok' || !detail.statusScope) throw Error('Missing status scope');
		expect(simulationUpdateLeadStatus(user, a, id, 'waitlisted', detail.statusScope, '')).toBe(
			'ok'
		);
		detail = simulationLeadDetail(user, a, id);
		if (detail.status !== 'ok' || !detail.conversionScope) throw Error('Missing conversion scope');
		const result = simulationConvertLead(user, a, id, detail.conversionScope);
		expect(result).toMatchObject({ status: 'ok' });
		expect(row('R17 lifecycle')).toMatchObject({
			created_by_user_id: 'r17-admin',
			memo: 'Updated memo',
			status: 'converted',
			student_id: expect.any(String),
			converted_at: expect.any(String),
			enrolled_at: null
		});
		if (result.status !== 'ok') throw Error('Conversion failed');
		db.exec(
			"INSERT INTO courses(id,academy_id,name) VALUES ('r17-course1','r17-a','First course'),('r17-course2','r17-a','Second course')"
		);
		expect(simulationCreateEnrollment(user, a, result.studentId, 'r17-course1')).toBe('ok');
		const enrolled = row('R17 lifecycle');
		expect(enrolled).toMatchObject({
			created_by_user_id: 'r17-admin',
			status: 'converted',
			enrolled_at: expect.any(String)
		});
		expect(simulationCreateEnrollment(user, a, result.studentId, 'r17-course2')).toBe('ok');
		expect(row('R17 lifecycle')).toEqual(enrolled);
		expect(mongo).not.toHaveBeenCalled();
	});
});
