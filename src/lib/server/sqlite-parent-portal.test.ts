import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ensureSimulationSeed } from '$lib/simulation/sqlite';
import { resolveActiveAcademyContext, simulationRouteAllowed } from '$lib/server/active-academy';
import { load } from '../../routes/p/+page.server';
import {
	load as settingsLoad,
	actions as settingsActions
} from '../../routes/p/settings/+page.server';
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
vi.mock('$lib/server/auth', () => ({
	isMockAuthMode: () => true,
	getAuth: () => {
		throw Error('auth write forbidden');
	}
}));
const dir = mkdtempSync(join(tmpdir(), 'academy-parent-portal-'));
const path = join(dir, 'fixture.sqlite');
const original = process.env.SIMULATION_DB_PATH;
let db: DatabaseSync;
beforeAll(() => {
	process.env.SIMULATION_DB_PATH = path;
	ensureSimulationSeed();
	db = new DatabaseSync(path);
	db.exec(`
 INSERT INTO academies(id,name,status) VALUES ('portal-a','Portal A','active'),('portal-b','Portal B','active');
 INSERT INTO users(id,name,email) VALUES ('portal-other','Other parent','other@example.test'),('portal-empty','Empty parent','empty@example.test');
 INSERT INTO memberships(user_id,academy_id,role) VALUES ('parent-kim','portal-a','parent'),('parent-kim','portal-b','parent'),('portal-other','portal-a','parent'),('portal-empty','portal-a','parent'),('phantom','portal-a','parent'),('testuser','portal-a','office');
 INSERT INTO students(id,academy_id,name,grade,guardian_name,guardian_phone) VALUES
 ('a1','portal-a','Alpha','중1','Private guardian','01000000000'),('a2','portal-a','Beta','초6',NULL,NULL),('a3','portal-a','Unlinked',NULL,'Kim','01000000000'),('b1','portal-b','Foreign',NULL,NULL,NULL);
 INSERT INTO parent_student_links VALUES ('portal-a','parent-kim','a1'),('portal-a','parent-kim','a2'),('portal-a','portal-other','a3'),('portal-b','parent-kim','b1');
 INSERT INTO courses(id,academy_id,name) VALUES ('ca','portal-a','A course'),('cb','portal-b','B course');
 INSERT INTO enrollments VALUES ('ea1','portal-a','a1','ca'),('ea2','portal-a','a2','ca'),('ea3','portal-a','a3','ca'),('eb1','portal-b','b1','cb'),('bad-course','portal-a','a1','cb'),('bad-student','portal-a','b1','ca'),('bad-tenant','portal-b','a1','cb');
 INSERT INTO invoices(id,academy_id,enrollment_id,student_id,amount_krw,status) VALUES
 ('ia1','portal-a','ea1','a1',10000,'open'),('ia2','portal-a','ea2','a2',20000,'paid'),('ia3','portal-a','ea3','a3',30000,'open'),('ib1','portal-b','eb1','b1',40000,'open'),
 ('bad-mismatch','portal-a','ea1','a3',99999,'open'),('bad-enrollment','portal-a','ea3','a1',99999,'open'),('bad-cross-course','portal-a','bad-course','a1',99999,'open'),('bad-invoice-tenant','portal-b','ea1','a1',99999,'open'),('bad-null','portal-a',NULL,'a1',99999,'open');
 INSERT INTO payments(id,academy_id,invoice_id,amount_krw,paid_at,method,recorded_by_user_id) VALUES
 ('pa1','portal-a','ia1',2500,'2026-01-02T01:00:00.000Z','manual','testuser'),('pa2','portal-a','ia2',20000,'2026-01-03T01:00:00.000Z','manual','testuser'),('pa3','portal-a','ia3',1000,'2026-01-04T01:00:00.000Z','manual','testuser'),('pb1','portal-b','ib1',1000,'2026-01-05T01:00:00.000Z','manual','testuser'),
 ('bad-payment-tenant','portal-b','ia1',9999,'2026-01-06T01:00:00.000Z','manual','testuser'),('bad-payment-invoice','portal-a','bad-mismatch',9999,'2026-01-06T01:00:00.000Z','manual','testuser');
 INSERT INTO attendance(enrollment_id,session_date,status) VALUES ('ea1','2026-01-01','present'),('ea2','2026-01-02','late'),('ea3','2026-01-03','absent'),('eb1','2026-01-04','present'),('bad-course','2026-01-05','present'),('bad-student','2026-01-05','present'),('bad-tenant','2026-01-05','present');
 INSERT INTO announcements VALUES ('demo-ann','academy-demo','Demo private','Demo body','testuser','2026-01-01'),('a-ann','portal-a','Untargeted','Private body','testuser','2026-01-01');
 `);
});
afterAll(() => {
	db?.close();
	if (original === undefined) delete process.env.SIMULATION_DB_PATH;
	else process.env.SIMULATION_DB_PATH = original;
	rmSync(dir, { recursive: true, force: true });
});
async function context(
	academy: string | undefined = 'portal-a',
	id = 'parent-kim'
): Promise<App.Locals> {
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
async function read(locals: App.Locals, query = '') {
	return load({
		locals,
		url: new URL('http://localhost/p' + query),
		setHeaders: vi.fn()
	} as unknown as Parameters<typeof load>[0]);
}
function snapshot() {
	return [
		'academies',
		'academy_flags',
		'users',
		'memberships',
		'parent_student_links',
		'students',
		'courses',
		'enrollments',
		'invoices',
		'payments',
		'attendance',
		'announcements'
	].map((t) => db.prepare('SELECT * FROM ' + t + ' ORDER BY rowid').all());
}
describe('SQLite authenticated linked parent portal', () => {
	it('reads only linked children, valid enrollments, unpaid balance, history and attendance; no mutation', async () => {
		const before = snapshot();
		const data = await read(await context());
		expect(data).toMatchObject({
			academyDisplayName: 'Portal A',
			parentPortalEnabled: true,
			communicationsEnabled: true,
			announcements: [],
			students: [
				{
					id: 'a1',
					name: 'Alpha',
					grade: '중1',
					enrollments: [{ id: 'ea1', courseName: 'A course' }]
				},
				{ id: 'a2', name: 'Beta', enrollments: [{ id: 'ea2', courseName: 'A course' }] }
			],
			openInvoiceLines: [{ id: 'ia1', amountKrw: 7500, dueDate: null }],
			earliestOpenDueDate: null,
			paymentHistory: [
				{ id: 'pa2', amountKrw: 20000 },
				{ id: 'pa1', amountKrw: 2500 }
			],
			recentAttendance: [
				{ studentName: 'Beta', status: 'late' },
				{ studentName: 'Alpha', status: 'present' }
			]
		});
		expect(JSON.stringify(data)).not.toMatch(
			/Private guardian|01000000000|Unlinked|Foreign|bad-course|99999|Demo private|testuser/
		);
		expect(snapshot()).toEqual(before);
	});
	it('selects exact academy, ignores unsupported caller-supplied child and academy IDs, isolates other parent and empty state', async () => {
		const a = await context();
		expect(await read(a, '?studentId=a3&academyId=portal-b&parentUserId=portal-other')).toEqual(
			await read(a)
		);
		expect(await read(await context('portal-b'))).toMatchObject({
			academyDisplayName: 'Portal B',
			students: [{ id: 'b1' }],
			openInvoiceLines: [{ id: 'ib1', amountKrw: 39000 }],
			paymentHistory: [{ id: 'pb1' }]
		});
		expect(await read(await context('portal-a', 'portal-other'))).toMatchObject({
			students: [{ id: 'a3' }],
			paymentHistory: [{ id: 'pa3' }]
		});
		expect(await read(await context('portal-a', 'portal-empty'))).toMatchObject({
			students: [],
			openInvoiceLines: [],
			paymentHistory: [],
			recentAttendance: [],
			announcements: []
		});
		expect(await read(await context('academy-demo'))).toMatchObject({
			students: [],
			openInvoiceLines: [],
			paymentHistory: [],
			recentAttendance: [],
			announcements: []
		});
	});
	it('denies missing, forged, foreign, stale scope and staff role', async () => {
		const a = await context();
		for (const id of ['portal-bogus', 'academy-demo-unknown', null, undefined])
			await expect(read({ ...a, simulationAcademyId: id })).rejects.toMatchObject({ status: 403 });
		await expect(read({ ...a, user: null })).rejects.toMatchObject({ status: 401 });
		await expect(read({ ...a, user: { ...a.user!, id: 'phantom' } })).rejects.toMatchObject({
			status: 403
		});
		await expect(read({ ...a, user: { ...a.user!, id: 'testuser' } })).rejects.toMatchObject({
			status: 403
		});
		await expect(read(await context('portal-b', 'portal-other'))).rejects.toMatchObject({
			status: 403
		});
	});
	it('shows only persisted linked open invoice dates and derives earliest known date', async () => {
		db.exec(`
			UPDATE invoices SET due_date='2028-05-20' WHERE id='ia1';
			UPDATE invoices SET due_date='2028-01-01' WHERE id='ia2';
			UPDATE invoices SET due_date='2028-02-01' WHERE id='ia3';
			UPDATE invoices SET due_date='2028-03-01' WHERE id='ib1';
			UPDATE invoices SET due_date='2027-01-01' WHERE id LIKE 'bad-%';
			INSERT INTO invoices(id,academy_id,enrollment_id,student_id,amount_krw,status,due_date) VALUES
			('r5-parent-earlier','portal-a','ea2','a2',1234,'open','2028-04-20'),
			('r5-parent-unknown','portal-a','ea1','a1',2345,'open',NULL);
		`);
		try {
			const before = snapshot();
			const a = await read(await context());
			expect(a).toMatchObject({
				earliestOpenDueDate: '2028-04-20',
				openInvoiceLines: expect.arrayContaining([
					{
						id: 'ia1',
						studentName: 'Alpha',
						courseName: 'A course',
						description: '수강료',
						amountKrw: 7500,
						dueDate: '2028-05-20'
					},
					expect.objectContaining({ id: 'r5-parent-earlier', dueDate: '2028-04-20' }),
					expect.objectContaining({ id: 'r5-parent-unknown', dueDate: null })
				])
			});
			expect(a?.openInvoiceLines).toHaveLength(3);
			expect(await read(await context('portal-b'))).toMatchObject({
				earliestOpenDueDate: '2028-03-01'
			});
			expect(await read(await context('portal-a', 'portal-other'))).toMatchObject({
				earliestOpenDueDate: '2028-02-01'
			});
			expect(await read(await context('portal-a', 'portal-empty'))).toMatchObject({
				earliestOpenDueDate: null,
				openInvoiceLines: []
			});
			expect(snapshot()).toEqual(before);
		} finally {
			db.exec(
				"DELETE FROM invoices WHERE id IN ('r5-parent-earlier','r5-parent-unknown'); UPDATE invoices SET due_date=NULL"
			);
		}
	});
	it('revalidates link and membership on each load; no resurrection, flag honored', async () => {
		const a = await context();
		db.exec(
			"DELETE FROM parent_student_links WHERE academy_id='portal-a' AND parent_user_id='parent-kim' AND student_id='a2'"
		);
		expect(await read(a)).toMatchObject({
			students: [{ id: 'a1' }],
			paymentHistory: [{ id: 'pa1' }]
		});
		db.exec("INSERT INTO academy_flags VALUES ('portal-a',0,0,1)");
		expect(await read(a)).toMatchObject({
			parentPortalEnabled: false,
			students: [],
			paymentHistory: [],
			recentAttendance: [],
			announcements: []
		});
		db.exec("UPDATE academy_flags SET parent_portal_enabled=1 WHERE academy_id='portal-a'");
		db.exec(
			"UPDATE memberships SET role='office' WHERE user_id='parent-kim' AND academy_id='portal-a'"
		);
		await expect(read(a)).rejects.toMatchObject({ status: 403 });
		db.exec(
			"UPDATE memberships SET role='parent' WHERE user_id='parent-kim' AND academy_id='portal-a'"
		);
		expect(await read(a)).toMatchObject({ students: [], paymentHistory: [] });
		db.exec("DELETE FROM memberships WHERE user_id='parent-kim' AND academy_id='portal-a'");
		await expect(read(a)).rejects.toMatchObject({ status: 403 });
		expect(await read(await context('portal-b'))).toMatchObject({ students: [{ id: 'b1' }] });
	});
	it('permits exact parent portal and local preference route, closes unsupported routes and fields', async () => {
		expect(simulationRouteAllowed('portal-a', 'parent', '/p')).toBe(true);
		expect(simulationRouteAllowed('academy-demo', 'office', '/p')).toBe(false);
		expect(simulationRouteAllowed('academy-demo', 'parent', '/p/settings')).toBe(true);
		expect(simulationRouteAllowed('academy-demo', 'parent', '/p/receipt/[id]')).toBe(true);
		for (const route of ['/p/child/[id]', '/payments'])
			expect(simulationRouteAllowed('academy-demo', 'parent', route)).toBe(false);
		const a = await context('academy-demo');
		expect(
			await settingsLoad({ locals: a, setHeaders: vi.fn() } as unknown as Parameters<
				typeof settingsLoad
			>[0])
		).toMatchObject({ localPreferenceOnly: true, emailConsent: false });
		expect(
			await settingsActions.save!({
				locals: a,
				request: new Request('http://localhost/p/settings?/save', {
					method: 'POST',
					body: new URLSearchParams()
				})
			} as Parameters<NonNullable<typeof settingsActions.save>>[0])
		).toMatchObject({ status: 400 });
	});
});
