import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
	ensureSimulationSeed,
	simulationPaymentsData,
	simulationDashboard
} from '$lib/simulation/sqlite';
import { resolveActiveAcademyContext } from '$lib/server/active-academy';
import { load } from '../../routes/payments/+page.server';
import { load as dashboard } from '../../routes/+page.server';

vi.mock('$lib/server/simulation-mode', () => ({ isSqliteSimulationMode: () => true }));
vi.mock('$lib/server/academy-scope', () => ({
	withAcademyScope: () => {
		throw Error('Mongo forbidden in fixture');
	}
}));
const dir = mkdtempSync(join(tmpdir(), 'academy-r13-finance-'));
const path = join(dir, 'fixture.sqlite'),
	prior = process.env.SIMULATION_DB_PATH;
const a = 'r13-a',
	b = 'r13-b';
let db: DatabaseSync;
beforeAll(() => {
	process.env.SIMULATION_DB_PATH = path;
	ensureSimulationSeed();
	db = new DatabaseSync(path);
	db.exec(`
	INSERT INTO academies(id,name,status) VALUES ('r13-a','A','active'),('r13-b','B','active');
	INSERT INTO users(id,name,email) VALUES ('r13-admin','Admin','a@example.test'),('r13-office','Office','o@example.test'),('r13-teacher','Teacher','t@example.test');
	INSERT INTO memberships(user_id,academy_id,role) VALUES ('r13-admin','r13-a','academy_admin'),('r13-office','r13-a','office'),('r13-admin','r13-b','academy_admin'),('superadmin','r13-a','super_admin'),('r13-teacher','r13-a','teacher');
	INSERT INTO students(id,academy_id,name) VALUES ('r13-student','r13-a','Own student'),('r13-other-student','r13-a','Other student'),('r13-foreign-student','r13-b','Foreign student');
	INSERT INTO courses(id,academy_id,name) VALUES ('r13-course','r13-a','Own class'),('r13-other-course','r13-a','Other class'),('r13-foreign-course','r13-b','Foreign class');
	INSERT INTO enrollments(id,academy_id,student_id,course_id) VALUES ('r13-en','r13-a','r13-student','r13-course'),('r13-other-en','r13-a','r13-other-student','r13-other-course'),('r13-cross-student','r13-a','r13-foreign-student','r13-other-course'),('r13-cross-course','r13-a','r13-student','r13-foreign-course'),('r13-ben','r13-b','r13-foreign-student','r13-foreign-course');
	INSERT INTO invoices(id,academy_id,enrollment_id,student_id,amount_krw,status,description) VALUES
	('r13-normal','r13-a','r13-en','r13-student',10000,'open','Normal partial'),
	('r13-paid','r13-a','r13-en','r13-student',20000,'paid','Matched receipt'),
	('r13-mismatch','r13-a','r13-other-en','r13-student',30000,'open','Mismatch preserved'),
	('r13-orphan-en','r13-a','r13-gone-en','r13-student',40000,'open','Legacy enrollment missing'),
	('r13-cross-st','r13-a','r13-cross-student','r13-student',50000,'open','Wrong student academy'),
	('r13-cross-co','r13-a','r13-cross-course','r13-student',60000,'open','Wrong course academy'),
	('r13-cross-en','r13-a','r13-ben','r13-student',70000,'open','Wrong enrollment academy'),
	('r13-foreign','r13-b','r13-ben','r13-foreign-student',80000,'open','Foreign'),
	('r13-orphan-st','r13-a','r13-en','r13-gone-student',90000,'open','Missing student'),
	('r13-invalid','r13-a','r13-en','r13-student',100000,'open','Unresolved invalid history');
	INSERT INTO payments(id,academy_id,invoice_id,amount_krw,paid_at,method,recorded_by_user_id) VALUES
	('r13-old','r13-a','r13-normal',1000,'2025-08-01T00:00:00.000Z','manual','former-staff'),
	('r13-partial','r13-a','r13-normal',2000,'2026-11-01T00:00:00.000Z','manual','r13-admin'),
	('r13-match-p','r13-a','r13-paid',20000,'2026-11-02T03:00:00.000Z','bank_import','r13-admin'),
	('r13-mismatch-p','r13-a','r13-mismatch',5000,'2026-11-03T00:00:00.000Z','manual','r13-admin'),
	('r13-orphan-en-p','r13-a','r13-orphan-en',6000,'2025-01-01T00:00:00.000Z','manual','former-staff'),
	('r13-foreign-p','r13-b','r13-normal',99999,'2026-11-03T00:00:00.000Z','manual','r13-admin'),
	('r13-orphan-p','r13-a','r13-gone-invoice',7000,'2026-11-03T00:00:00.000Z','manual','r13-admin'),
	('r13-invalid-p','r13-a','r13-invalid',-1000,'invalid-date','legacy_unknown','former-staff');
	INSERT INTO deposits(id,academy_id,amount_krw,deposited_at,status,external_ref) VALUES ('r13-match-d','r13-a',20000,'2026-11-02T03:00:00.000Z','matched','R13-verified-reference'),('r13-pending','r13-a',60000,'2026-11-02T03:00:00.000Z','unmatched','R13-pending-ref');
	INSERT INTO deposit_matches(deposit_id,academy_id,invoice_id,payment_id,match_token,matched_by_user_id,matched_at) VALUES ('r13-match-d','r13-a','r13-paid','r13-match-p','r13-fixture','r13-admin','2026-11-03T00:00:00.000Z');
	`);
});
afterAll(() => {
	db?.close();
	if (prior === undefined) delete process.env.SIMULATION_DB_PATH;
	else process.env.SIMULATION_DB_PATH = prior;
	rmSync(dir, { recursive: true, force: true });
});
async function context(id = 'r13-admin', academy = a): Promise<App.Locals> {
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
async function page(locals: App.Locals, status = '') {
	return load({ locals, url: new URL('http://localhost/payments?status=' + status) } as Parameters<
		typeof load
	>[0]);
}
async function dash(locals: App.Locals) {
	return dashboard({ locals } as Parameters<typeof dashboard>[0]);
}
function snapshot() {
	const tables = db
		.prepare(
			"SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name"
		)
		.all() as { name: string }[];
	return tables.map(({ name }) => db.prepare('SELECT * FROM "' + name + '" ORDER BY rowid').all());
}
describe('R13 general financial reads', () => {
	it('retains owned invoice without attributing another student enrollment', () => {
		const before = snapshot(),
			data = simulationPaymentsData('', a);
		expect(data.rows.find((r) => r.id === 'r13-mismatch')).toMatchObject({
			studentName: 'Own student',
			courseName: null,
			receivedKrw: 5000,
			remainingKrw: 25000
		});
		expect(snapshot()).toEqual(before);
	});
	it('retains owned receipt history without attributing another student enrollment', () => {
		const before = snapshot(),
			data = simulationPaymentsData('', a);
		expect(data.recentPayments.find((r) => r.id === 'r13-mismatch-p')).toMatchObject({
			studentName: 'Own student',
			courseName: null,
			amountKrw: 5000,
			description: 'Mismatch preserved'
		});
		expect(snapshot()).toEqual(before);
	});
	it('does not attribute a foreign student enrollment to an owned invoice', () => {
		const before = snapshot(),
			data = simulationPaymentsData('', a);
		expect(data.rows.find((r) => r.id === 'r13-cross-st')).toMatchObject({ courseName: null });
		expect(snapshot()).toEqual(before);
	});
	it('preserves same-academy historical and orphan-enrollment records, partial receipts and proven bank reference', () => {
		const before = snapshot(),
			data = simulationPaymentsData('', a);
		expect(data.rows.find((r) => r.id === 'r13-normal')).toMatchObject({
			courseName: 'Own class',
			receivedKrw: 3000,
			remainingKrw: 7000
		});
		expect(data.rows.find((r) => r.id === 'r13-orphan-en')).toMatchObject({
			courseName: null,
			receivedKrw: 6000,
			remainingKrw: 34000
		});
		expect(data.recentPayments.find((r) => r.id === 'r13-old')).toMatchObject({
			recordedByUserId: 'former-staff',
			amountKrw: 1000,
			courseName: 'Own class'
		});
		expect(data.recentPayments.find((r) => r.id === 'r13-orphan-en-p')).toMatchObject({
			amountKrw: 6000,
			courseName: null
		});
		expect(data.recentPayments.find((r) => r.id === 'r13-match-p')).toMatchObject({
			externalRef: 'R13-verified-reference',
			method: 'bank_import',
			amountKrw: 20000
		});
		expect(data.rows.find((r) => r.id === 'r13-cross-co')).toMatchObject({ courseName: null });
		expect(data.rows.find((r) => r.id === 'r13-cross-en')).toMatchObject({ courseName: null });
		expect(data.rows.some((r) => r.id === 'r13-foreign')).toBe(false);
		expect(data.recentPayments.some((r) => r.id === 'r13-foreign-p')).toBe(false);
		expect(snapshot()).toEqual(before);
	});
	it('rejects stale elevated role instead of inheriting newly persisted permissions', async () => {
		const actor = await context();
		db.exec(
			"UPDATE memberships SET role='office' WHERE user_id='r13-admin' AND academy_id='r13-a'"
		);
		try {
			await expect(page(actor)).rejects.toMatchObject({ status: 403 });
			expect(await dash(actor)).toMatchObject({ openInvoiceCount: 0, openInvoiceTotalKrw: 0 });
		} finally {
			db.exec(
				"UPDATE memberships SET role='academy_admin' WHERE user_id='r13-admin' AND academy_id='r13-a'"
			);
		}
	});
	it('does not fall back to another academy if explicit resolved selection is absent', async () => {
		const actor = await context('r13-admin', b);
		await expect(page({ ...actor, simulationAcademyId: undefined })).rejects.toMatchObject({
			status: 403
		});
	});
	it('dashboard does not fall back to another academy on missing resolved selection', async () => {
		const actor = await context('r13-admin', b);
		expect(await dash({ ...actor, simulationAcademyId: undefined })).toMatchObject({
			openInvoiceCount: 0,
			openInvoiceTotalKrw: 0
		});
	});
	it('denies revoked finance member and teacher without altering data', async () => {
		const actor = await context();
		db.exec("DELETE FROM memberships WHERE user_id='r13-admin' AND academy_id='r13-a'");
		try {
			const before = snapshot();
			await expect(page(actor)).rejects.toMatchObject({ status: 403 });
			expect(await dash(actor)).toMatchObject({ openInvoiceCount: 0, openInvoiceTotalKrw: 0 });
			await expect(page(await context('r13-teacher'))).rejects.toMatchObject({ status: 403 });
			expect(snapshot()).toEqual(before);
		} finally {
			db.exec(
				"INSERT INTO memberships(user_id,academy_id,role) VALUES ('r13-admin','r13-a','academy_admin')"
			);
		}
	});
	it('characterizes unresolved legacy history policy without changing stored data', () => {
		const before = snapshot(),
			data = simulationPaymentsData('', a),
			stats = simulationDashboard(a);
		const displayedOpen = data.rows.filter((r) => r.status === 'open');
		// Existing behavior, not a proposed accounting policy.
		expect(data.rows.find((r) => r.id === 'r13-invalid')).toMatchObject({
			receivedKrw: -1000,
			remainingKrw: 101000
		});
		expect(data.recentPayments.find((r) => r.id === 'r13-invalid-p')).toMatchObject({
			amountKrw: -1000,
			method: 'legacy_unknown',
			paidAt: 'invalid-date'
		});
		expect(data.rows.some((r) => r.id === 'r13-orphan-st')).toBe(false);
		expect(data.recentPayments.some((r) => r.id === 'r13-orphan-p')).toBe(false);
		expect(stats.openInvoiceCount - displayedOpen.length).toBe(1);
		expect(
			stats.openInvoiceTotalKrw - displayedOpen.reduce((sum, r) => sum + r.remainingKrw, 0)
		).toBe(90000);
		expect(snapshot()).toEqual(before);
	});
});
