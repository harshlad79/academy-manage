import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ensureSimulationSeed, type SimulationCourseRevenueRow } from '$lib/simulation/sqlite';
import { resolveActiveAcademyContext } from '$lib/server/active-academy';
import { load } from '../../routes/reports/course-revenue/+page.server';
import { GET } from '../../routes/reports/course-revenue/export/+server';

const mocks = vi.hoisted(() => ({
	scope: vi.fn(() => {
		throw Error('Mongo forbidden in fixture');
	})
}));
vi.mock('$lib/server/simulation-mode', () => ({ isSqliteSimulationMode: () => true }));
vi.mock('$lib/server/academy-scope', () => ({ withAcademyScope: mocks.scope }));
const dir = mkdtempSync(join(tmpdir(), 'academy-r12-revenue-'));
const prior = process.env.SIMULATION_DB_PATH;
const a = 'r12-a',
	b = 'r12-b';
let db: DatabaseSync;
beforeAll(() => {
	process.env.SIMULATION_DB_PATH = join(dir, 'fixture.sqlite');
	ensureSimulationSeed();
	db = new DatabaseSync(process.env.SIMULATION_DB_PATH);
	db.exec(`
	INSERT INTO academies(id,name,status) VALUES ('r12-a','A','active'),('r12-b','B','active');
	INSERT INTO users(id,name,email) VALUES ('r12-admin','Admin','a@example.test'),('r12-teacher','Teacher','t@example.test'),('r12-office','Office','o@example.test'),('r12-unlinked','Unlinked','u@example.test');
	INSERT INTO memberships(user_id,academy_id,role,linked_teacher_id) VALUES ('r12-admin','r12-a','academy_admin',NULL),('r12-admin','r12-b','academy_admin',NULL),('r12-office','r12-a','office',NULL),('superadmin','r12-a','super_admin',NULL),('r12-teacher','r12-a','teacher','r12-local'),('r12-teacher','r12-b','teacher','r12-foreign'),('r12-unlinked','r12-a','teacher',NULL);
	INSERT INTO teachers(id,academy_id,name) VALUES ('r12-local','r12-a','Local'),('r12-other','r12-a','Other'),('r12-foreign','r12-b','Foreign');
	INSERT INTO students(id,academy_id,name) VALUES ('r12-student','r12-a','Student A'),('r12-second','r12-a','Student A2'),('r12-bstudent','r12-b','Student B');
	INSERT INTO courses(id,academy_id,name,teacher_id) VALUES ('r12-own','r12-a','Own','r12-local'),('r12-other-course','r12-a','Other','r12-other'),('r12-unassigned','r12-a','Unassigned',NULL),('r12-cross-teacher','r12-a','Bad foreign teacher','r12-foreign'),('r12-orphan-teacher','r12-a','Bad orphan teacher','r12-missing-teacher'),('r12-bcourse','r12-b','Foreign','r12-foreign');
	INSERT INTO enrollments(id,academy_id,student_id,course_id) VALUES ('r12-en','r12-a','r12-student','r12-own'),('r12-other-en','r12-a','r12-second','r12-other-course'),('r12-unassigned-en','r12-a','r12-second','r12-unassigned'),('r12-ben','r12-b','r12-bstudent','r12-bcourse'),('r12-cross-teacher-en','r12-a','r12-student','r12-cross-teacher'),('r12-orphan-teacher-en','r12-a','r12-student','r12-orphan-teacher'),('r12-cross-student','r12-a','r12-bstudent','r12-own'),('r12-orphan-student','r12-a','r12-missing-student','r12-own'),('r12-cross-course','r12-a','r12-student','r12-bcourse'),('r12-foreign-en','r12-b','r12-bstudent','r12-own');
	INSERT INTO invoices(id,academy_id,enrollment_id,student_id,amount_krw,status) VALUES ('r12-valid','r12-a','r12-en','r12-student',10000,'open'),('r12-other-inv','r12-a','r12-other-en','r12-second',20000,'open'),('r12-unassigned-inv','r12-a','r12-unassigned-en','r12-second',30000,'open'),('r12-binv','r12-b','r12-ben','r12-bstudent',40000,'open'),('r12-cross-teacher-inv','r12-a','r12-cross-teacher-en','r12-student',111111,'open'),('r12-orphan-teacher-inv','r12-a','r12-orphan-teacher-en','r12-student',222222,'open'),('r12-cross-student-inv','r12-a','r12-cross-student','r12-bstudent',333333,'open'),('r12-orphan-student-inv','r12-a','r12-orphan-student','r12-missing-student',444444,'open'),('r12-mismatch-inv','r12-a','r12-en','r12-second',555555,'open'),('r12-cross-course-inv','r12-a','r12-cross-course','r12-student',666666,'open'),('r12-orphan-en-inv','r12-a','r12-missing-en','r12-student',777777,'open'),('r12-cross-inv','r12-b','r12-en','r12-student',888888,'open'),('r12-foreign-en-inv','r12-a','r12-foreign-en','r12-bstudent',999999,'open');
	INSERT INTO payments(id,academy_id,invoice_id,amount_krw,paid_at,method,recorded_by_user_id) VALUES
	('r12-prev','r12-a','r12-valid',1000,'2026-08-31T14:59:59.999Z','manual','r12-admin'),
	('r12-start','r12-a','r12-valid',2000,'2026-08-31T15:00:00.000Z','manual','r12-admin'),
	('r12-last','r12-a','r12-valid',3000,'2026-09-30T14:59:59.999Z','manual','r12-admin'),
	('r12-next','r12-a','r12-valid',500,'2026-09-30T15:00:00.000Z','manual','r12-admin'),
	('r12-cross-pay','r12-b','r12-valid',99999,'2026-09-15T00:00:00.000Z','manual','r12-admin'),
	('r12-orphan-pay','r12-a','r12-missing-invoice',99999,'2026-09-15T00:00:00.000Z','manual','r12-admin'),
	('r12-bad-pay','r12-a','r12-mismatch-inv',555,'2026-09-15T00:00:00.000Z','manual','r12-admin');
	`);
});
afterAll(() => {
	db?.close();
	if (prior === undefined) delete process.env.SIMULATION_DB_PATH;
	else process.env.SIMULATION_DB_PATH = prior;
	rmSync(dir, { recursive: true, force: true });
});
async function context(id: string, academy = a): Promise<App.Locals> {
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
async function page(locals: App.Locals, month = '2026-09') {
	const result = await load({
		locals,
		url: new URL('http://localhost/reports/course-revenue?month=' + month)
	} as Parameters<typeof load>[0]);
	if (!result) throw Error('Missing report fixture result');
	return result as { rows: SimulationCourseRevenueRow[]; scopeWarning: string | null };
}
async function csv(locals: App.Locals, month = '2026-09') {
	return GET({
		locals,
		url: new URL('http://localhost/reports/course-revenue/export?month=' + month)
	} as Parameters<typeof GET>[0]);
}
async function denied(locals: App.Locals) {
	await expect(page(locals)).rejects.toMatchObject({ status: 403 });
	expect((await csv(locals)).status).toBe(403);
}
const own = {
	courseId: 'r12-own',
	courseName: 'Own',
	teacherName: 'Local',
	paidCount: 2,
	paidTotalKrw: 5000,
	openCount: 1,
	openTotalKrw: 3500
};
function snapshot() {
	return [
		'users',
		'memberships',
		'academies',
		'teachers',
		'students',
		'courses',
		'enrollments',
		'invoices',
		'payments'
	].map((t) => db.prepare('SELECT * FROM ' + t + ' ORDER BY rowid').all());
}
async function consistent(actor: App.Locals, expected: object[]) {
	const before = snapshot();
	const data = await page(actor);
	expect(data.rows).toEqual(expected);
	const response = await csv(actor);
	expect(response.status).toBe(200);
	expect((await response.text()).trim().split('\r\n').slice(1)).toEqual(
		data.rows.map((r) =>
			[r.courseName, r.teacherName, r.paidCount, r.paidTotalKrw, r.openCount, r.openTotalKrw].join(
				','
			)
		)
	);
	expect(snapshot()).toEqual(before);
	expect(mocks.scope).not.toHaveBeenCalled();
}
describe('R12 existing course revenue scope', () => {
	it('teacher report excludes mismatched students, orphan students and cross-tenant chains; preserves Seoul month and partial balance', async () => {
		await consistent(await context('r12-teacher'), [own]);
	});
	it('elevated report excludes invalid chains and retains unassigned class', async () => {
		const expected = [
			{
				courseId: 'r12-other-course',
				courseName: 'Other',
				teacherName: 'Other',
				paidCount: 0,
				paidTotalKrw: 0,
				openCount: 1,
				openTotalKrw: 20000
			},
			own,
			{
				courseId: 'r12-unassigned',
				courseName: 'Unassigned',
				teacherName: '—',
				paidCount: 0,
				paidTotalKrw: 0,
				openCount: 1,
				openTotalKrw: 30000
			}
		];
		for (const id of ['r12-admin', 'r12-office', 'superadmin'])
			await consistent(await context(id), expected);
	});
	it('preserves selected branch and assigned teacher scope', async () => {
		const expected = [
			{
				courseId: 'r12-bcourse',
				courseName: 'Foreign',
				teacherName: 'Foreign',
				paidCount: 0,
				paidTotalKrw: 0,
				openCount: 1,
				openTotalKrw: 40000
			}
		];
		for (const id of ['r12-admin', 'r12-teacher']) await consistent(await context(id, b), expected);
	});
	it('rejects stale role in both routes', async () => {
		const actor = await context('r12-teacher');
		db.exec(
			"UPDATE memberships SET role='office',linked_teacher_id=NULL WHERE user_id='r12-teacher' AND academy_id='r12-a'"
		);
		try {
			await denied(actor);
		} finally {
			db.exec(
				"UPDATE memberships SET role='teacher',linked_teacher_id='r12-local' WHERE user_id='r12-teacher' AND academy_id='r12-a'"
			);
		}
	});
	it('rejects stale linked profile in both routes', async () => {
		const actor = await context('r12-teacher');
		db.exec(
			"UPDATE memberships SET linked_teacher_id='r12-other' WHERE user_id='r12-teacher' AND academy_id='r12-a'"
		);
		try {
			await denied(actor);
		} finally {
			db.exec(
				"UPDATE memberships SET linked_teacher_id='r12-local' WHERE user_id='r12-teacher' AND academy_id='r12-a'"
			);
		}
	});
	it('rejects revoked membership and expired trial', async () => {
		const actor = await context('r12-teacher');
		db.exec("DELETE FROM memberships WHERE user_id='r12-teacher' AND academy_id='r12-a'");
		try {
			await denied(actor);
		} finally {
			db.exec("INSERT INTO memberships VALUES ('r12-teacher','r12-a','teacher','r12-local')");
		}
		db.exec(
			"UPDATE academies SET status='trial',trial_ends_at='2000-01-01T00:00:00Z' WHERE id='r12-a'"
		);
		try {
			await denied(
				await context('r12-teacher', b).then((x) => ({
					...x,
					simulationAcademyId: a,
					academyMembership: actor.academyMembership
				}))
			);
		} finally {
			db.exec("UPDATE academies SET status='active',trial_ends_at=NULL WHERE id='r12-a'");
		}
	});
	it('rejects implicit fallback and mismatched local role', async () => {
		const actor = await context('r12-admin');
		await denied({ ...actor, simulationAcademyId: undefined });
		await denied({
			...actor,
			academyMembership: { role: 'teacher', linkedTeacherId: 'r12-local' }
		});
	});
	it.each(['r12-foreign', 'r12-missing-teacher'])(
		'invalid persisted teacher link %s exposes no rows',
		async (link) => {
			db.prepare(
				"UPDATE memberships SET linked_teacher_id=? WHERE user_id='r12-teacher' AND academy_id='r12-a'"
			).run(link);
			try {
				const actor = await context('r12-teacher');
				await consistent(actor, []);
				expect((await page(actor)).scopeWarning).toBeTruthy();
			} finally {
				db.exec(
					"UPDATE memberships SET linked_teacher_id='r12-local' WHERE user_id='r12-teacher' AND academy_id='r12-a'"
				);
			}
		}
	);
	it('CSV independently excludes invalid financial chains', async () => {
		const actor = await context('r12-teacher');
		const response = await csv(actor);
		expect(response.status).toBe(200);
		expect((await response.text()).trim().split('\r\n').slice(1)).toEqual([
			'Own,Local,2,5000,1,3500'
		]);
	});
	it('CSV independently denies stale role and missing selection', async () => {
		const actor = await context('r12-admin');
		expect(
			(
				await csv({
					...actor,
					academyMembership: { role: 'teacher', linkedTeacherId: 'r12-local' }
				})
			).status
		).toBe(403);
		expect((await csv({ ...actor, simulationAcademyId: undefined })).status).toBe(403);
	});

	it('unlinked teacher retains empty result and warning', async () => {
		const actor = await context('r12-unlinked');
		await consistent(actor, []);
		expect((await page(actor)).scopeWarning).toBeTruthy();
	});
});
