import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { render } from 'svelte/server';
import { ensureSimulationSeed, simulationDashboard } from '$lib/simulation/sqlite';
import { resolveActiveAcademyContext } from '$lib/server/active-academy';
import { load, actions } from '../../routes/+page.server';
import { load as layout } from '../../routes/+layout.server';
import Page from '../../routes/+page.svelte';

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

const dir = mkdtempSync(join(tmpdir(), 'academy-teacher-dashboard-'));
const path = join(dir, 'fixture.sqlite');
const original = process.env.SIMULATION_DB_PATH;
let db: DatabaseSync;
beforeAll(() => {
	process.env.SIMULATION_DB_PATH = path;
	ensureSimulationSeed();
	db = new DatabaseSync(path);
	db.exec(`
	INSERT INTO academies(id,name,status) VALUES ('branch','Branch','active'),('foreign','Foreign','active');
	INSERT INTO teachers(id,academy_id,name) VALUES ('demo-other','academy-demo','Other teacher'),('branch-linked','branch','Branch linked'),('branch-other','branch','Branch other'),('foreign-teacher','foreign','Foreign teacher');
	INSERT INTO users(id,name,email) VALUES ('office-dash','Office','office@example.test'),('unlinked-dash','Unlinked','unlinked@example.test');
	INSERT INTO memberships(user_id,academy_id,role,linked_teacher_id) VALUES ('teacher-demo','branch','teacher','branch-linked'),('unlinked-dash','academy-demo','teacher',NULL),('office-dash','academy-demo','office',NULL),('testuser','branch','academy_admin',NULL),('office-dash','branch','office',NULL),('superadmin','branch','super_admin',NULL);
	INSERT INTO students(id,academy_id,name) VALUES ('demo-extra','academy-demo','Demo other student'),('branch-a','branch','Branch A'),('branch-b','branch','Branch B'),('branch-c','branch','Branch C'),('foreign-student','foreign','Foreign student');
	INSERT INTO courses(id,academy_id,name,teacher_id) VALUES ('demo-second','academy-demo','Demo second','teacher-demo'),('demo-empty','academy-demo','Demo empty','teacher-demo'),('demo-other-class','academy-demo','Demo other','demo-other'),('demo-unassigned','academy-demo','Demo free',NULL),('demo-cross-teacher','academy-demo','Corrupt teacher','branch-linked'),('branch-course','branch','Branch assigned','branch-linked'),('branch-other-course','branch','Branch other','branch-other'),('foreign-course','foreign','Foreign','foreign-teacher'),('branch-cross-teacher','branch','Corrupt teacher','teacher-demo');
	INSERT INTO enrollments(id,academy_id,student_id,course_id) VALUES ('demo-repeat','academy-demo','student-1','demo-second'),('demo-other-enroll','academy-demo','demo-extra','demo-other-class'),('demo-unassigned-enroll','academy-demo','demo-extra','demo-unassigned'),('demo-cross-student','academy-demo','branch-a','course-1'),('demo-cross-course','academy-demo','student-1','branch-course'),('demo-cross-teacher-enroll','academy-demo','student-1','demo-cross-teacher'),('branch-a-enroll','branch','branch-a','branch-course'),('branch-b-enroll','branch','branch-b','branch-course'),('branch-c-enroll','branch','branch-c','branch-other-course'),('branch-cross-student','branch','student-1','branch-course'),('branch-cross-course','branch','branch-a','course-1'),('branch-cross-teacher-enroll','branch','branch-a','branch-cross-teacher'),('foreign-enroll','foreign','foreign-student','foreign-course');
	INSERT INTO makeup_sessions(id,enrollment_id,session_date,description) VALUES ('demo-own','enrollment-1','2026-01-01','Own'),('demo-repeat-makeup','demo-repeat','2026-01-02','Own'),('demo-other-makeup','demo-other-enroll','2026-01-01','Other'),('demo-bad-student','demo-cross-student','2026-01-01','Corrupt'),('demo-bad-course','demo-cross-course','2026-01-01','Corrupt'),('demo-bad-teacher','demo-cross-teacher-enroll','2026-01-01','Corrupt'),('branch-own','branch-a-enroll','2026-01-01','Own'),('branch-other-makeup','branch-c-enroll','2026-01-01','Other'),('branch-bad-student','branch-cross-student','2026-01-01','Corrupt'),('branch-bad-course','branch-cross-course','2026-01-01','Corrupt'),('branch-bad-teacher','branch-cross-teacher-enroll','2026-01-01','Corrupt'),('foreign-makeup','foreign-enroll','2026-01-01','Foreign'),('orphan-makeup','unknown','2026-01-01','Orphan');
	INSERT INTO invoices(id,academy_id,enrollment_id,student_id,amount_krw,status) VALUES ('branch-invoice','branch','branch-a-enroll','branch-a',987654,'open'),('foreign-invoice','foreign','foreign-enroll','foreign-student',123456,'open');
	INSERT INTO deposits(id,academy_id,amount_krw,deposited_at,status) VALUES ('demo-deposit','academy-demo',222222,'2026-01-01','unmatched');
	INSERT INTO academies(id,name,status) VALUES ('empty-dash','Empty dashboard','active');
	INSERT INTO memberships(user_id,academy_id,role) VALUES ('testuser','empty-dash','academy_admin'),('office-dash','empty-dash','office'),('superadmin','empty-dash','super_admin');
	INSERT INTO deposits(id,academy_id,amount_krw,deposited_at,status) VALUES ('demo-matched','academy-demo',200,'2026-01-01','matched'),('branch-pending1','branch',300,'2026-01-01','unmatched'),('branch-pending2','branch',400,'2026-01-02','unmatched'),('branch-matched','branch',500,'2026-01-01','matched'),('foreign-pending','foreign',600,'2026-01-01','unmatched');
	INSERT INTO makeup_sessions(id,enrollment_id,session_date,description) VALUES ('demo-unassigned-makeup','demo-unassigned-enroll','2026-01-01','Unassigned valid');

	`);
});
afterAll(() => {
	db?.close();
	if (original === undefined) delete process.env.SIMULATION_DB_PATH;
	else process.env.SIMULATION_DB_PATH = original;
	rmSync(dir, { recursive: true, force: true });
});
async function context(id: string, academy?: string): Promise<App.Locals> {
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
async function dashboard(locals: App.Locals) {
	return load({ locals } as Parameters<typeof load>[0]);
}
async function html(locals: App.Locals) {
	const layoutData = await layout({ locals, url: new URL('http://localhost/') } as Parameters<
		typeof layout
	>[0]);
	return render(Page, { props: { data: { ...layoutData, ...(await dashboard(locals)) } } as never })
		.body;
}
function snapshot() {
	const tables = db
		.prepare(
			"SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name"
		)
		.all() as { name: string }[];
	return tables.map(({ name }) => [
		name,
		db
			.prepare(
				'SELECT * FROM "' +
					name +
					'" ORDER BY ' +
					(name === 'memberships' ? 'user_id,academy_id' : 'rowid')
			)
			.all()
	]);
}
const noFinance = {
	openInvoiceCount: 0,
	openInvoiceTotalKrw: 0,
	unmatchedDepositCount: 0,
	teacherCount: 0
};
const empty = {
	studentCount: 0,
	courseCount: 0,
	enrollmentCount: 0,
	makeupSessionCount: 0,
	...noFinance
};
describe('SQLite assigned teacher dashboard', () => {
	it('counts distinct students, empty assigned classes and only valid scoped enrollments and makeups in both academies', async () => {
		const before = snapshot();
		const demo = await context('teacher-demo', 'academy-demo');
		const branch = await context('teacher-demo', 'branch');
		expect(await dashboard(demo)).toEqual({
			...noFinance,
			studentCount: 1,
			courseCount: 3,
			enrollmentCount: 2,
			makeupSessionCount: 2,
			sqliteTeacherDashboard: true,
			dbError: null
		});
		expect(await dashboard(branch)).toEqual({
			...noFinance,
			studentCount: 2,
			courseCount: 1,
			enrollmentCount: 2,
			makeupSessionCount: 1,
			sqliteTeacherDashboard: true,
			dbError: null
		});
		expect(snapshot()).toEqual(before);
	});
	it('renders only assigned-class counts and admitted links, never financial or whole-academy cards', async () => {
		for (const academy of ['academy-demo', 'branch']) {
			const body = await html(await context('teacher-demo', academy));
			for (const label of [
				'담당 반 학생',
				'담당 반 수강',
				'담당 반 보강 기록',
				'href="/attendance"',
				'href="/makeups"'
			])
				expect(body).toContain(label);
			expect(body).not.toMatch(
				/미납 청구|미매칭 입금|합계|href="\/(payments|students|teachers|courses|enrollments)"|987654|180000/
			);
		}
	});
	it('denies missing, mismatched, stale or revoked membership and foreign or unlinked teacher profiles without leaking counts', async () => {
		const before = snapshot(),
			demo = await context('teacher-demo', 'academy-demo');
		for (const locals of [
			{ ...demo, user: null },
			{ ...demo, simulationAcademyId: null },
			{ ...demo, simulationAcademyId: undefined },
			{ ...demo, simulationAcademyId: 'foreign' },
			{ ...demo, academyMembership: { role: 'teacher' as const, linkedTeacherId: 'demo-other' } },
			{ ...demo, academyMembership: { role: 'academy_admin' as const, linkedTeacherId: null } }
		]) {
			expect(await dashboard(locals)).toMatchObject(empty);
		}
		expect(await dashboard(await context('unlinked-dash', 'academy-demo'))).toMatchObject(empty);
		db.exec(
			"UPDATE memberships SET linked_teacher_id='branch-linked' WHERE user_id='teacher-demo' AND academy_id='academy-demo'"
		);
		try {
			expect(await dashboard(demo)).toMatchObject(empty);
			expect(await dashboard(await context('teacher-demo', 'academy-demo'))).toMatchObject(empty);
		} finally {
			db.exec(
				"UPDATE memberships SET linked_teacher_id='teacher-demo' WHERE user_id='teacher-demo' AND academy_id='academy-demo'"
			);
		}
		db.exec("DELETE FROM memberships WHERE user_id='teacher-demo' AND academy_id='branch'");
		try {
			const revoked = snapshot();
			expect(
				await dashboard({
					...demo,
					simulationAcademyId: 'branch',
					academyMembership: { role: 'teacher', linkedTeacherId: 'branch-linked' }
				})
			).toMatchObject(empty);
			expect(snapshot()).toEqual(revoked);
		} finally {
			db.exec(
				"INSERT INTO memberships(user_id,academy_id,role,linked_teacher_id) VALUES ('teacher-demo','branch','teacher','branch-linked')"
			);
		}
		expect(snapshot()).toEqual(before);
	});
	it('revalidates assignment changes and trial expiry; restores only eligible scope after reactivation', async () => {
		const before = snapshot(),
			branch = await context('teacher-demo', 'branch');
		db.exec("UPDATE courses SET teacher_id='branch-other' WHERE id='branch-course'");
		try {
			expect(await dashboard(branch)).toMatchObject(empty);
		} finally {
			db.exec("UPDATE courses SET teacher_id='branch-linked' WHERE id='branch-course'");
		}
		db.exec(
			"UPDATE academies SET status='trial',trial_ends_at='2000-01-01T00:00:00Z' WHERE id='branch'"
		);
		try {
			expect(await dashboard(branch)).toMatchObject(empty);
			expect(await dashboard(await context('teacher-demo', 'branch'))).toMatchObject(empty);
		} finally {
			db.exec("UPDATE academies SET status='active',trial_ends_at=NULL WHERE id='branch'");
		}
		expect(await dashboard(branch)).toMatchObject({
			studentCount: 2,
			courseCount: 1,
			enrollmentCount: 2,
			makeupSessionCount: 1
		});
		expect(snapshot()).toEqual(before);
	});
	it('preserves elevated role counts and selected academy switch without permission expansion', async () => {
		const before = snapshot();
		for (const academy of ['academy-demo', 'branch']) {
			for (const id of ['testuser', 'office-dash', 'superadmin']) {
				const actor = await context(id, academy);
				expect(await dashboard(actor)).toEqual({
					...simulationDashboard(academy),
					sqliteTeacherDashboard: false
				});
			}
			expect(await dashboard(await context('parent-kim', academy))).toMatchObject(empty);
		}
		expect(await dashboard(await context('testuser', 'branch'))).toMatchObject({
			openInvoiceCount: 1,
			openInvoiceTotalKrw: 987654
		});
		const set = vi.fn(),
			action = actions.setActiveAcademy!;
		await expect(
			action({
				locals: await context('teacher-demo', 'academy-demo'),
				request: new Request('http://localhost/?/setActiveAcademy', {
					method: 'POST',
					body: new URLSearchParams({ academyId: 'branch' })
				}),
				cookies: { set },
				url: new URL('http://localhost/')
			} as unknown as Parameters<typeof action>[0])
		).rejects.toMatchObject({ status: 303 });
		expect(set).toHaveBeenCalledWith(
			'active_academy_id',
			'branch',
			expect.objectContaining({ httpOnly: true })
		);
		expect(await dashboard(await context('teacher-demo', 'branch'))).toMatchObject({
			studentCount: 2,
			courseCount: 1
		});
		expect(snapshot()).toEqual(before);
	});
});

describe('SQLite elevated staff dashboard aggregate counts', () => {
	it('counts only unmatched deposits and valid makeup chains in the selected academy for each elevated role', async () => {
		const before = snapshot();
		for (const [academy, deposits, makeups, amount] of [
			['academy-demo', 1, 4, 180000],
			['branch', 2, 2, 987654],
			['empty-dash', 0, 0, 0]
		] as const) {
			for (const id of ['testuser', 'office-dash', 'superadmin']) {
				expect(await dashboard(await context(id, academy))).toMatchObject({
					unmatchedDepositCount: deposits,
					makeupSessionCount: makeups,
					openInvoiceCount: amount ? 1 : 0,
					openInvoiceTotalKrw: amount,
					sqliteTeacherDashboard: false,
					dbError: null
				});
			}
		}
		expect(snapshot()).toEqual(before);
	});
	it('uses current deposit status without modifying any data during dashboard reads', async () => {
		db.exec("UPDATE deposits SET status='matched' WHERE id='branch-pending1'");
		try {
			const before = snapshot();
			expect(await dashboard(await context('testuser', 'branch'))).toMatchObject({
				unmatchedDepositCount: 1,
				makeupSessionCount: 2
			});
			expect(await dashboard(await context('testuser', 'academy-demo'))).toMatchObject({
				unmatchedDepositCount: 1,
				makeupSessionCount: 4
			});
			expect(snapshot()).toEqual(before);
		} finally {
			db.exec("UPDATE deposits SET status='unmatched' WHERE id='branch-pending1'");
		}
	});
	it('renders existing widgets for elevated staff in both academies and leaves teacher and parent finance hidden', async () => {
		const before = snapshot();
		for (const id of ['testuser', 'office-dash', 'superadmin']) {
			const demo = await html(await context(id, 'academy-demo'));
			expect(demo).toContain('미매칭 입금 1건');
			expect(demo).toMatch(/보강 기록<\/p>\s*<p[^>]*>\s*4\s*<\/p>/);
			const branch = await html(await context(id, 'branch'));
			expect(branch).toContain('미매칭 입금 2건');
			expect(branch).toContain('보강 기록 2건');
			const blank = await html(await context(id, 'empty-dash'));
			expect(blank).not.toContain('미매칭 입금');
			expect(blank).toContain('보강 기록 0건');
		}
		for (const academy of ['academy-demo', 'branch']) {
			const teacher = await context('teacher-demo', academy);
			expect(await dashboard(teacher)).toMatchObject({
				unmatchedDepositCount: 0,
				makeupSessionCount: academy === 'academy-demo' ? 2 : 1
			});
			expect(await html(teacher)).not.toContain('미매칭 입금');
			expect(await dashboard(await context('parent-kim', academy))).toMatchObject(empty);
		}
		expect(snapshot()).toEqual(before);
	});
	it('denies stale role, foreign selection and expired staff while retaining existing super-admin exception', async () => {
		const before = snapshot();
		const admin = await context('testuser', 'branch');
		const office = await context('office-dash', 'branch');
		const superadmin = await context('superadmin', 'branch');
		for (const locals of [
			{ ...admin, user: null },
			{ ...admin, simulationAcademyId: null },
			{ ...admin, simulationAcademyId: 'foreign' },
			{ ...admin, academyMembership: { role: 'office' as const, linkedTeacherId: null } },
			{ ...admin, user: { ...admin.user!, id: 'teacher-demo' } }
		]) {
			expect(await dashboard(locals)).toMatchObject(empty);
		}
		db.exec(
			"UPDATE academies SET status='trial',trial_ends_at='2000-01-01T00:00:00Z' WHERE id='branch'"
		);
		try {
			const expired = snapshot();
			for (const locals of [
				admin,
				office,
				await context('testuser', 'branch'),
				await context('office-dash', 'branch')
			]) {
				expect(await dashboard(locals)).toMatchObject(empty);
			}
			expect(await dashboard(superadmin)).toMatchObject({
				unmatchedDepositCount: 2,
				makeupSessionCount: 2
			});
			expect(snapshot()).toEqual(expired);
		} finally {
			db.exec("UPDATE academies SET status='active',trial_ends_at=NULL WHERE id='branch'");
		}
		expect(snapshot()).toEqual(before);
	});
});
