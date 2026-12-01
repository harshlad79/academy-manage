import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import * as sim from '$lib/simulation/sqlite';
import { actions, load } from '../../routes/payments/+page.server';
import { load as reportLoad } from '../../routes/reports/course-revenue/+page.server';
import { GET as reportExport } from '../../routes/reports/course-revenue/export/+server';
import { load as dashboardLoad } from '../../routes/+page.server';
import { formatSeoulYearMonth } from '$lib/server/date-seoul';

vi.mock('$lib/server/simulation-mode', () => ({ isSqliteSimulationMode: () => true }));
vi.mock('$lib/server/academy-scope', () => ({
	withAcademyScope: () => {
		throw new Error('MongoDB forbidden in SQLite fixture');
	}
}));

const directory = mkdtempSync(join(tmpdir(), 'academy-manual-payment-'));
const path = join(directory, 'test.sqlite');
const originalPath = process.env.SIMULATION_DB_PATH;
let db: DatabaseSync;

beforeAll(() => {
	process.env.SIMULATION_DB_PATH = path;
	const legacy = new DatabaseSync(path);
	legacy.exec(`
		CREATE TABLE academies (id TEXT PRIMARY KEY,name TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'active',trial_ends_at TEXT);
		CREATE TABLE invoices (id TEXT PRIMARY KEY,academy_id TEXT NOT NULL REFERENCES academies(id),enrollment_id TEXT,student_id TEXT NOT NULL,amount_krw INTEGER NOT NULL,status TEXT NOT NULL);
		INSERT INTO academies(id,name) VALUES ('r5-legacy','Legacy fixture');
		INSERT INTO invoices(id,academy_id,enrollment_id,student_id,amount_krw,status) VALUES ('r5-legacy-invoice','r5-legacy','legacy-enrollment','legacy-student',1234,'open');
	`);
	legacy.close();
	sim.ensureSimulationSeed();
	db = new DatabaseSync(path);
	db.exec(`
		INSERT INTO academies (id,name,status) VALUES ('academy-foreign','Fixture foreign','active');
		INSERT INTO users (id,name,email) VALUES ('office-test','Office','office@example.test'), ('foreign-admin','Foreign','foreign@example.test');
		INSERT INTO memberships (user_id,academy_id,role) VALUES ('office-test','academy-demo','office'), ('foreign-admin','academy-foreign','academy_admin');
		INSERT INTO students (id,academy_id,name) VALUES ('foreign-student','academy-foreign','Foreign fixture');
		INSERT INTO courses (id,academy_id,name) VALUES ('foreign-course','academy-foreign','Foreign course');
		INSERT INTO enrollments (id,academy_id,student_id,course_id) VALUES ('foreign-enrollment','academy-foreign','foreign-student','foreign-course');
	`);
});
afterAll(() => {
	db?.close();
	if (originalPath === undefined) delete process.env.SIMULATION_DB_PATH;
	else process.env.SIMULATION_DB_PATH = originalPath;
	rmSync(directory, { recursive: true, force: true });
});
function invoice(id: string, foreign = false) {
	db.prepare(
		'INSERT INTO invoices (id,academy_id,enrollment_id,student_id,amount_krw,status) VALUES (?,?,?,?,?,?)'
	).run(
		id,
		foreign ? 'academy-foreign' : 'academy-demo',
		foreign ? 'foreign-enrollment' : 'enrollment-1',
		foreign ? 'foreign-student' : 'student-1',
		10000,
		'open'
	);
}
function state(id: string) {
	return {
		invoice: db.prepare('SELECT status,amount_krw FROM invoices WHERE id=?').get(id),
		receipts: db
			.prepare(
				'SELECT id,amount_krw,recorded_by_user_id,academy_id FROM payments WHERE invoice_id=? ORDER BY rowid'
			)
			.all(id)
	};
}
function locals(actorId: string | null, spoof = false): App.Locals {
	const actor = actorId ? sim.simulationUser(actorId) : null;
	return {
		user: actorId
			? {
					id: actorId,
					name: 'Fixture',
					email: 'fixture@example.test',
					emailVerified: true,
					createdAt: new Date(0),
					updatedAt: new Date(0)
				}
			: null,
		session: null,
		simulationAcademyId: actor?.academyId ?? null,
		academyMembership: spoof
			? { role: 'academy_admin', linkedTeacherId: null }
			: actor
				? { role: actor.role, linkedTeacherId: actor.linkedTeacherId }
				: null
	};
}
async function pay(actor: string | null, id: string, amount?: string, key?: string, spoof = false) {
	const body = new URLSearchParams({ id });
	if (amount !== undefined) body.set('amountKrw', amount);
	if (key !== undefined) body.set('requestId', key);
	const action = actions.markPaid!;
	return action({
		request: new Request('http://localhost/payments?/markPaid', { method: 'POST', body }),
		locals: locals(actor, spoof)
	} as Parameters<typeof action>[0]);
}
async function read(actor: string) {
	return load({ url: new URL('http://localhost/payments'), locals: locals(actor) } as Parameters<
		typeof load
	>[0]);
}
describe('SQLite manual receipt (PRD §7.3, owner-authorized partial extension)', () => {
	it('records two partial receipts, replay is a no-op and legacy full payment settles only remaining balance', async () => {
		invoice('partial');
		expect(await pay('testuser', 'partial', '3000', 'key-a')).toMatchObject({ success: true });
		expect(state('partial')).toMatchObject({
			invoice: { status: 'open', amount_krw: 10000 },
			receipts: [{ amount_krw: 3000, recorded_by_user_id: 'testuser' }]
		});
		const first = state('partial');
		expect(await pay('testuser', 'partial', '3000', 'key-a')).toMatchObject({ success: true });
		expect(state('partial')).toEqual(first);
		expect(await pay('testuser', 'partial', '2000', 'key-a')).toMatchObject({ status: 409 });
		expect(state('partial')).toEqual(first);
		expect(await pay('office-test', 'partial', '2000', 'key-b')).toMatchObject({ success: true });
		const data = await read('testuser');
		expect(data?.rows.find((r: { id: string }) => r.id === 'partial')).toMatchObject({
			status: 'open',
			receivedKrw: 5000,
			remainingKrw: 5000
		});
		expect(await pay('testuser', 'partial')).toMatchObject({ success: true });
		expect(state('partial')).toMatchObject({
			invoice: { status: 'paid' },
			receipts: [{ amount_krw: 3000 }, { amount_krw: 2000 }, { amount_krw: 5000 }]
		});
		expect(await pay('testuser', 'partial')).toMatchObject({ status: 400 });
		expect(await pay('testuser', 'partial', '3000', 'key-a')).toMatchObject({ success: true });
		expect(state('partial').receipts).toHaveLength(3);
	});
	it('preserves full-only legacy behavior', async () => {
		invoice('full');
		expect(await pay('testuser', 'full')).toMatchObject({ success: true });
		expect(state('full')).toMatchObject({
			invoice: { status: 'paid' },
			receipts: [{ amount_krw: 10000 }]
		});
		expect(await pay('testuser', 'full')).toMatchObject({ status: 400 });
	});
	it('rejects overpayment, malformed amount and missing key without writes', async () => {
		invoice('invalid');
		const before = state('invalid');
		for (const [amount, key] of [
			['10001', 'over'],
			['0', 'zero'],
			['-1', 'negative'],
			['1.5', 'fraction'],
			['0x10', 'hex'],
			['1e2', 'exp'],
			['', 'empty'],
			['1000', '']
		] as const) {
			expect(await pay('testuser', 'invalid', amount, key)).toMatchObject({ status: 400 });
			expect(state('invalid')).toEqual(before);
		}
		expect(await pay('testuser', 'invalid', '1000')).toMatchObject({ status: 400 });
		expect(state('invalid')).toEqual(before);
	});
	it.each(['teacher-demo', 'parent-kim', 'unknown-user', 'superadmin'] as const)(
		'denies partial receipt for %s even with forged elevated locals',
		async (actor) => {
			const id = 'deny-' + actor;
			invoice(id);
			const before = state(id);
			expect(await pay(actor, id, '1000', 'deny', true)).toMatchObject({ status: 403 });
			expect(state(id)).toEqual(before);
		}
	);
	it('denies signed out and cross-tenant without revealing invoice existence; allows own tenant', async () => {
		invoice('foreign', true);
		invoice('demo');
		const before = state('foreign'),
			demo = state('demo');
		expect(await pay(null, 'foreign', '1000', 'x')).toMatchObject({ status: 401 });
		expect(await pay('testuser', 'foreign', '1000', 'x')).toEqual(
			await pay('testuser', 'absent', '1000', 'x')
		);
		expect(await pay('testuser', 'foreign', '1000', 'x')).toMatchObject({ status: 404 });
		expect(await pay('foreign-admin', 'demo')).toMatchObject({ status: 404 });
		expect(state('foreign')).toEqual(before);
		expect(state('demo')).toEqual(demo);
		expect(await pay('foreign-admin', 'foreign', '1000', 'own')).toMatchObject({ success: true });
		expect(state('foreign')).toMatchObject({
			invoice: { status: 'open' },
			receipts: [{ amount_krw: 1000, academy_id: 'academy-foreign' }]
		});
		const data = await read('foreign-admin');
		expect(data?.rows.map((r: { id: string }) => r.id)).toEqual(['foreign']);
	});
	it('rolls back receipt and invoice when SQLite write fails', async () => {
		invoice('rollback');
		const before = state('rollback');
		db.exec(
			"CREATE TRIGGER fixture_fail_receipt BEFORE INSERT ON payments WHEN NEW.invoice_id='rollback' BEGIN SELECT RAISE(ABORT,'fixture failure'); END"
		);
		try {
			expect(await pay('testuser', 'rollback', '10000', 'fail')).toMatchObject({ status: 500 });
			expect(state('rollback')).toEqual(before);
		} finally {
			db.exec('DROP TRIGGER fixture_fail_receipt');
		}
	});
});

describe('partial receipt aggregate and transaction boundaries', () => {
	it('rejects key reuse for another invoice and excess after a partial receipt, including direct boundary', async () => {
		invoice('key-first');
		invoice('key-second');
		expect(await pay('testuser', 'key-first', '3000', 'shared')).toMatchObject({ success: true });
		const before = state('key-second');
		expect(await pay('testuser', 'key-second', '3000', 'shared')).toMatchObject({ status: 409 });
		expect(state('key-second')).toEqual(before);
		const first = state('key-first');
		expect(await pay('testuser', 'key-first', '7001', 'excess')).toMatchObject({ status: 400 });
		expect(sim.simulationMarkInvoicePaid('key-first', 'teacher-demo', 100, 'direct')).toBe(
			'forbidden'
		);
		expect(sim.simulationMarkInvoicePaid('key-first', 'testuser', Infinity, 'direct')).toBe(
			'invalid'
		);
		expect(state('key-first')).toEqual(first);
	});

	it('rolls back an inserted receipt when final invoice update fails, then permits retry', async () => {
		invoice('update-rollback');
		expect(await pay('testuser', 'update-rollback', '3000', 'first')).toMatchObject({
			success: true
		});
		const before = state('update-rollback');
		db.exec(
			"CREATE TRIGGER fixture_fail_update BEFORE UPDATE ON invoices WHEN OLD.id='update-rollback' BEGIN SELECT RAISE(ABORT,'fixture failure'); END"
		);
		try {
			expect(await pay('testuser', 'update-rollback', '7000', 'last')).toMatchObject({
				status: 500
			});
			expect(state('update-rollback')).toEqual(before);
		} finally {
			db.exec('DROP TRIGGER fixture_fail_update');
		}
		expect(await pay('testuser', 'update-rollback', '7000', 'last')).toMatchObject({
			success: true
		});
		expect(state('update-rollback')).toMatchObject({
			invoice: { status: 'paid' },
			receipts: [{ amount_krw: 3000 }, { amount_krw: 7000 }]
		});
	});

	it('counts outstanding invoices once and scopes payment page, dashboard, revenue and CSV to persisted tenant', async () => {
		const month = formatSeoulYearMonth();
		// Foreign fixture already has one 1000 receipt against a 10000 invoice.
		expect(await pay('foreign-admin', 'foreign', '2000', 'second')).toMatchObject({
			success: true
		});
		const page = await read('foreign-admin');
		expect(page?.rows).toHaveLength(1);
		expect(page?.rows[0]).toMatchObject({ receivedKrw: 3000, remainingKrw: 7000, status: 'open' });
		expect(page?.matchingLines).toHaveLength(0);
		expect(page?.recentPayments.map((r: { amountKrw: number }) => r.amountKrw).sort()).toEqual([
			1000, 2000
		]);
		const actor = locals('foreign-admin');
		const reportActor = { ...actor, simulationAcademyId: 'academy-foreign' };
		const report = await reportLoad({
			url: new URL('http://localhost/reports/course-revenue?month=' + month),
			locals: reportActor
		} as Parameters<typeof reportLoad>[0]);
		expect(report?.rows).toMatchObject([
			{
				courseId: 'foreign-course',
				paidCount: 2,
				paidTotalKrw: 3000,
				openCount: 1,
				openTotalKrw: 7000
			}
		]);
		const csv = await reportExport({
			url: new URL('http://localhost/reports/course-revenue/export?month=' + month),
			locals: reportActor
		} as Parameters<typeof reportExport>[0]);
		expect(csv.status).toBe(200);
		const body = await csv.text();
		expect(body).toContain('Foreign course,—,2,3000,1,7000');
		expect(body).not.toContain('중등 수학');
		expect(
			await dashboardLoad({ locals: actor } as Parameters<typeof dashboardLoad>[0])
		).toMatchObject({ openInvoiceCount: 1, openInvoiceTotalKrw: 7000 });
		await expect(
			reportLoad({
				url: new URL('http://localhost/reports/course-revenue'),
				locals: locals('unknown-user', true)
			} as Parameters<typeof reportLoad>[0])
		).rejects.toMatchObject({ status: 403 });
		const denied = await reportExport({
			url: new URL('http://localhost/reports/course-revenue/export'),
			locals: locals('unknown-user', true)
		} as Parameters<typeof reportExport>[0]);
		expect(denied.status).toBe(403);
	});
});

describe('SQLite invoice creation and unpaid deletion', () => {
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
	function remove(actor: App.Locals, fields: Record<string, string> | URLSearchParams) {
		const action = actions.delete!;
		return action({
			locals: actor,
			request: new Request('http://localhost/payments?/delete', {
				method: 'POST',
				body: new URLSearchParams(fields)
			})
		} as Parameters<typeof action>[0]);
	}
	function selected(id: string | null, academy: string | null = 'academy-demo') {
		return { ...locals(id), simulationAcademyId: academy };
	}
	it('deletes only the selected unpaid invoice for authorized finance roles', async () => {
		for (const actor of ['testuser', 'office-test', 'superadmin']) {
			const id = 'r4-delete-' + actor;
			invoice(id);
			const before = snapshot();
			expect((await read(actor))?.rows.find((r: { id: string }) => r.id === id)).toMatchObject({
				canDelete: 1
			});
			expect(await remove(selected(actor), { id })).toMatchObject({ success: true });
			expect(snapshot()).toEqual({
				...before,
				invoices: before.invoices.filter((r) => r.id !== id)
			});
			expect(await remove(selected(actor), { id })).toMatchObject({ status: 404 });
		}
	});
	it('denies missing, foreign, forged, revoked or stale actor scope without writes', async () => {
		invoice('r4-local');
		invoice('r4-foreign', true);
		const before = snapshot();
		expect(await remove(selected(null), { id: 'r4-local' })).toMatchObject({ status: 401 });
		for (const actor of [
			selected('teacher-demo'),
			selected('parent-kim'),
			{
				...selected('teacher-demo'),
				academyMembership: { role: 'academy_admin' as const, linkedTeacherId: null }
			},
			{
				...selected('office-test'),
				academyMembership: { role: 'super_admin' as const, linkedTeacherId: null }
			},
			selected('testuser', null),
			selected('testuser', 'academy-foreign')
		]) {
			expect(await remove(actor, { id: 'r4-local' })).toMatchObject({ status: 403 });
		}
		expect(await remove(selected('testuser'), { id: 'r4-foreign' })).toEqual(
			await remove(selected('testuser'), { id: 'r4-absent' })
		);
		expect(
			await remove(selected('foreign-admin', 'academy-foreign'), { id: 'r4-local' })
		).toMatchObject({ status: 404 });
		const stale = selected('office-test');
		db.exec(
			"UPDATE memberships SET role='teacher' WHERE user_id='office-test' AND academy_id='academy-demo'"
		);
		try {
			expect(await remove(stale, { id: 'r4-local' })).toMatchObject({ status: 403 });
		} finally {
			db.exec(
				"UPDATE memberships SET role='office' WHERE user_id='office-test' AND academy_id='academy-demo'"
			);
		}
		expect(snapshot()).toEqual(before);
	});
	it('preserves paid, partially received and inconsistent referenced invoices', async () => {
		for (const id of ['r4-paid', 'r4-partial', 'r4-foreign-ref', 'r4-match']) invoice(id);
		expect(await pay('testuser', 'r4-paid')).toMatchObject({ success: true });
		expect(await pay('testuser', 'r4-partial', '1000', 'r4-partial-key')).toMatchObject({
			success: true
		});
		db.prepare(
			"INSERT INTO payments(id,academy_id,invoice_id,amount_krw,paid_at,method,recorded_by_user_id) VALUES (?,?,?,0,?,'manual',?)"
		).run('r4-ref', 'academy-foreign', 'r4-foreign-ref', '2026-01-01', 'foreign-admin');
		db.prepare(
			"INSERT INTO deposits(id,academy_id,amount_krw,deposited_at,status) VALUES (?,?,1,?,'matched')"
		).run('r4-deposit', 'academy-demo', '2026-01-01');
		db.prepare(
			'INSERT INTO deposit_matches(deposit_id,academy_id,invoice_id,payment_id,match_token,matched_by_user_id,matched_at) VALUES (?,?,?,?,?,?,?)'
		).run('r4-deposit', 'academy-demo', 'r4-match', 'r4-ref', 'fixture', 'testuser', '2026-01-01');
		const before = snapshot();
		const data = await read('testuser');
		for (const id of ['r4-paid', 'r4-partial', 'r4-foreign-ref', 'r4-match']) {
			expect(data?.rows.find((r: { id: string }) => r.id === id)).toMatchObject({ canDelete: 0 });
			expect(await remove(selected('testuser'), { id })).toMatchObject({ status: 400 });
			expect(snapshot()).toEqual(before);
		}
	});
	it('rejects malformed or duplicated form input without writes', async () => {
		invoice('r4-invalid');
		const before = snapshot();
		const invalidFields: (Record<string, string> | URLSearchParams)[] = [
			{},
			{ id: '' },
			{ id: 'x'.repeat(257) },
			{ id: ' r4-invalid' },
			{ id: 'r4-invalid', academyId: 'academy-demo' },
			new URLSearchParams([
				['id', 'r4-invalid'],
				['id', 'r4-local']
			])
		];
		for (const fields of invalidFields) {
			expect(await remove(selected('testuser'), fields)).toMatchObject({ status: 400 });
		}
		expect(snapshot()).toEqual(before);
	});
	it('rolls back on a failed delete trigger', async () => {
		invoice('r4-rollback');
		const before = snapshot();
		db.exec(
			"CREATE TRIGGER r4_fail_delete AFTER DELETE ON invoices WHEN OLD.id='r4-rollback' BEGIN SELECT RAISE(ABORT,'fixture rollback'); END"
		);
		try {
			expect(await remove(selected('testuser'), { id: 'r4-rollback' })).toMatchObject({
				status: 500
			});
			expect(snapshot()).toEqual(before);
		} finally {
			db.exec('DROP TRIGGER r4_fail_delete');
		}
	});

	function create(actor: App.Locals, fields: Record<string, string> | URLSearchParams) {
		const action = actions.create!;
		return action({
			locals: actor,
			request: new Request('http://localhost/payments?/create', {
				method: 'POST',
				body: new URLSearchParams(fields)
			})
		} as Parameters<typeof action>[0]);
	}
	const invoiceFields = {
		enrollmentId: 'enrollment-1',
		amountKrw: '43210',
		dueDate: '2028-02-29',
		description: ''
	};
	it('preserves legacy invoice data without inventing due dates', async () => {
		expect(db.prepare("SELECT * FROM invoices WHERE id='r5-legacy-invoice'").get()).toEqual({
			id: 'r5-legacy-invoice',
			academy_id: 'r5-legacy',
			enrollment_id: 'legacy-enrollment',
			student_id: 'legacy-student',
			amount_krw: 1234,
			status: 'open',
			due_date: null,
			description: '수강료'
		});
		expect(
			(await read('testuser'))?.rows.find((r: { id: string }) => r.id === 'invoice-1')
		).toMatchObject({ dueDate: null, description: '수강료' });
	});
	it('persists valid date for existing authorized roles and only the selected tenant', async () => {
		for (const [actor, academy, enrollment, student] of [
			['testuser', 'academy-demo', 'enrollment-1', 'student-1'],
			['office-test', 'academy-demo', 'enrollment-1', 'student-1'],
			['superadmin', 'academy-demo', 'enrollment-1', 'student-1'],
			['foreign-admin', 'academy-foreign', 'foreign-enrollment', 'foreign-student']
		]) {
			const before = snapshot();
			const who = selected(actor, academy);
			const description = '교재비 ' + actor;
			expect(
				await create(who, {
					...invoiceFields,
					enrollmentId: enrollment,
					description: '  ' + description + '  '
				})
			).toMatchObject({
				success: true
			});
			const after = snapshot();
			const added = after.invoices.filter(
				(row) => !before.invoices.some((old) => old.id === row.id)
			);
			expect(added).toEqual([
				{
					id: expect.any(String),
					academy_id: academy,
					enrollment_id: enrollment,
					student_id: student,
					amount_krw: 43210,
					status: 'open',
					due_date: '2028-02-29',
					description
				}
			]);
			const id = String(added[0].id);
			expect({ ...after, invoices: after.invoices.filter((row) => row.id !== id) }).toEqual(before);
			expect((await read(actor))?.rows.find((r: { id: string }) => r.id === id)).toMatchObject({
				dueDate: '2028-02-29',
				description,
				amountKrw: 43210,
				receivedKrw: 0,
				remainingKrw: 43210
			});
			if (actor !== 'superadmin')
				expect(
					(await read(actor))?.matchingLines.find((r: { id: string }) => r.id === id)
				).toMatchObject({ dueDate: '2028-02-29', description });
			expect(
				(await read(actor === 'foreign-admin' ? 'testuser' : 'foreign-admin'))?.rows.some(
					(r: { id: string }) => r.id === id
				)
			).toBe(false);
			expect(await remove(who, { id })).toMatchObject({ success: true });
			expect(snapshot()).toEqual(before);
		}
	});
	it('rejects invalid calendar dates, missing date, duplicate fields and foreign enrollment without writes', async () => {
		const before = snapshot(),
			actor = selected('testuser');
		for (const dueDate of [
			'',
			'2027-02-29',
			'2028-02-30',
			'2028-2-29',
			'0000-01-01',
			'2028-01-01T00:00:00Z'
		]) {
			expect(await create(actor, { ...invoiceFields, dueDate })).toMatchObject({ status: 400 });
		}
		const missing = new URLSearchParams(invoiceFields);
		missing.delete('dueDate');
		const duplicate = new URLSearchParams(invoiceFields);
		duplicate.append('dueDate', '2028-03-01');
		for (const fields of [
			missing,
			duplicate,
			new URLSearchParams({ ...invoiceFields, academyId: 'academy-foreign' }),
			new URLSearchParams({ ...invoiceFields, enrollmentId: 'foreign-enrollment' }),
			new URLSearchParams({ ...invoiceFields, amountKrw: '0' })
		]) {
			expect(await create(actor, fields)).toMatchObject({ status: 400 });
		}
		expect(snapshot()).toEqual(before);
	});
	it('revalidates role and academy on date-bearing creation', async () => {
		const before = snapshot();
		expect(
			await create(selected(null), { ...invoiceFields, description: '권한 검증 설명' })
		).toMatchObject({ status: 401 });
		for (const actor of [
			selected('teacher-demo'),
			selected('parent-kim'),
			selected('testuser', null),
			selected('testuser', 'academy-foreign'),
			{
				...selected('teacher-demo'),
				academyMembership: { role: 'academy_admin' as const, linkedTeacherId: null }
			},
			{
				...selected('office-test'),
				academyMembership: { role: 'super_admin' as const, linkedTeacherId: null }
			}
		]) {
			expect(
				await create(actor, { ...invoiceFields, description: '권한 검증 설명' })
			).toMatchObject({ status: 403 });
		}
		const stale = selected('office-test');
		db.exec(
			"UPDATE memberships SET role='teacher' WHERE user_id='office-test' AND academy_id='academy-demo'"
		);
		try {
			expect(
				await create(stale, { ...invoiceFields, description: '권한 검증 설명' })
			).toMatchObject({ status: 403 });
		} finally {
			db.exec(
				"UPDATE memberships SET role='office' WHERE user_id='office-test' AND academy_id='academy-demo'"
			);
		}
		expect(snapshot()).toEqual(before);
	});
	it('rolls back a failed date-bearing invoice insert', async () => {
		const before = snapshot();
		db.exec(
			"CREATE TRIGGER r5_fail_insert AFTER INSERT ON invoices WHEN NEW.due_date='2028-02-29' BEGIN SELECT RAISE(ABORT,'fixture rollback'); END"
		);
		try {
			expect(
				await create(selected('testuser'), { ...invoiceFields, description: '롤백 대상 설명' })
			).toMatchObject({ status: 500 });
			expect(snapshot()).toEqual(before);
		} finally {
			db.exec('DROP TRIGGER r5_fail_insert');
		}
	});

	it('applies the existing description default and 500-character limit', async () => {
		const who = selected('testuser');
		const before = snapshot();
		for (const [raw, expected] of [
			[undefined, '수강료'],
			['', '수강료'],
			['  \t ', '수강료'],
			['가'.repeat(500), '가'.repeat(500)]
		] as const) {
			const fields = new URLSearchParams(invoiceFields);
			if (raw === undefined) fields.delete('description');
			else fields.set('description', raw);
			expect(await create(who, fields)).toMatchObject({ success: true });
			const after = snapshot();
			const added = after.invoices.filter(
				(row) => !before.invoices.some((old) => old.id === row.id)
			);
			expect(added).toHaveLength(1);
			expect(added[0]).toMatchObject({
				description: expected,
				due_date: '2028-02-29',
				amount_krw: 43210
			});
			expect(await remove(who, { id: String(added[0].id) })).toMatchObject({ success: true });
			expect(snapshot()).toEqual(before);
		}
		const duplicate = new URLSearchParams(invoiceFields);
		duplicate.append('description', 'duplicate');
		for (const fields of [
			new URLSearchParams({ ...invoiceFields, description: '가'.repeat(501) }),
			duplicate
		]) {
			expect(await create(who, fields)).toMatchObject({ status: 400 });
			expect(snapshot()).toEqual(before);
		}
	});
	it('preserves the saved description in payment history and partial receipts without altering amounts', async () => {
		const who = selected('testuser');
		const before = snapshot();
		const description = '12월 교재비';
		expect(await create(who, { ...invoiceFields, description })).toMatchObject({ success: true });
		const added = snapshot().invoices.filter(
			(row) => !before.invoices.some((old) => old.id === row.id)
		);
		expect(added).toHaveLength(1);
		const id = String(added[0].id);
		try {
			expect(await pay('testuser', id, '1234', 'r6-description-key')).toMatchObject({
				success: true
			});
			const data = await read('testuser');
			expect(data?.rows.find((r: { id: string }) => r.id === id)).toMatchObject({
				description,
				dueDate: '2028-02-29',
				amountKrw: 43210,
				receivedKrw: 1234,
				remainingKrw: 41976
			});
			expect(data?.recentPayments).toEqual(
				expect.arrayContaining([expect.objectContaining({ description, amountKrw: 1234 })])
			);
			expect(
				(await read('foreign-admin'))?.recentPayments.some(
					(r: { description: string }) => r.description === description
				)
			).toBe(false);
			expect(await remove(who, { id })).toMatchObject({ status: 400 });
		} finally {
			db.prepare('DELETE FROM payments WHERE invoice_id=?').run(id);
			db.prepare('DELETE FROM invoices WHERE id=?').run(id);
		}
		expect(snapshot()).toEqual(before);
	});
});
