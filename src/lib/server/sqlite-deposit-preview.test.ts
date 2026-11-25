import { createHash } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { render } from 'svelte/server';
import * as sim from '$lib/simulation/sqlite';
import { actions, load, type OpenBankingPreviewRow } from '../../routes/payments/+page.server';
import Page from '../../routes/payments/+page.svelte';

vi.mock('$lib/server/simulation-mode', () => ({ isSqliteSimulationMode: () => true }));
vi.mock('$lib/server/academy-scope', () => ({
	withAcademyScope: () => {
		throw new Error('Mongo forbidden in fixture');
	}
}));
vi.mock('$app/paths', () => ({ resolve: (path: string) => path }));
vi.mock('$app/forms', () => ({ enhance: () => ({ destroy() {} }) }));
const dir = mkdtempSync(join(tmpdir(), 'academy-r28-'));
const path = join(dir, 'fixture.sqlite');
const originalPath = process.env.SIMULATION_DB_PATH;
let db: DatabaseSync;
const a = 'academy-demo';
const b = 'r28-b';
const date = '2026-11-02T12:00:00+09:00';

function invoice(
	id: string,
	amount: number,
	academy = a,
	enrollment = 'enrollment-1',
	student = 'student-1',
	status = 'open'
) {
	db.prepare(
		'INSERT INTO invoices (id,academy_id,enrollment_id,student_id,amount_krw,status) VALUES (?,?,?,?,?,?)'
	).run(id, academy, enrollment, student, amount, status);
}
function deposit(
	id: string,
	amount: number,
	ref: string | null = null,
	academy = a,
	timestamp = date,
	memo: string | null = null,
	status = 'unmatched'
) {
	db.prepare(
		'INSERT INTO deposits (id,academy_id,amount_krw,deposited_at,memo,external_ref,status) VALUES (?,?,?,?,?,?,?)'
	).run(id, academy, amount, timestamp, memo, ref, status);
}
beforeAll(() => {
	process.env.SIMULATION_DB_PATH = path;
	vi.stubEnv('OPEN_BANKING_ENABLED', 'true');
	vi.useFakeTimers({ toFake: ['Date'] });
	vi.setSystemTime(new Date('2026-11-15T00:00:00.000Z'));
	sim.ensureSimulationSeed();
	db = new DatabaseSync(path);
	db.exec(`
 INSERT INTO academies(id,name,status) VALUES ('r28-b','Foreign fixture','active');
 INSERT INTO users(id,name,email) VALUES ('r28-office','Office','office-r28@example.test'),('r28-foreign','Foreign','foreign-r28@example.test'),('r28-teacher','Teacher','teacher-r28@example.test');
 INSERT INTO memberships(user_id,academy_id,role) VALUES ('r28-office','academy-demo','office'),('r28-foreign','r28-b','academy_admin'),('r28-teacher','academy-demo','teacher');
 INSERT INTO students(id,academy_id,name) VALUES ('r28-s2','academy-demo','합성학생둘'),('r28-sb','r28-b','Foreign secret');
 INSERT INTO courses(id,academy_id,name) VALUES ('r28-cb','r28-b','Foreign course');
 INSERT INTO enrollments(id,academy_id,student_id,course_id) VALUES ('r28-eb','r28-b','r28-sb','r28-cb'),('r28-e2','academy-demo','r28-s2','course-1');
 INSERT INTO academy_flags VALUES ('academy-demo',1,0,1),('r28-b',1,1,0) ON CONFLICT(academy_id) DO UPDATE SET billing_auto_import=excluded.billing_auto_import,parent_portal_enabled=excluded.parent_portal_enabled,communications_enabled=excluded.communications_enabled;
 `);
	invoice('r28-unique', 51001);
	invoice('r28-a1', 51002);
	invoice('r28-a2', 51002, a, 'r28-e2', 'r28-s2');
	invoice('r28-foreign-inv', 51003, b, 'r28-eb', 'r28-sb');
	invoice('r28-corrupt', 51006, a, 'r28-eb', 'student-1');
	invoice('r28-partial', 51007);
	invoice('r28-competing', 51008);
	invoice('r28-stub-target', 43004);
	invoice('r28-high-other', 51009);
	invoice('r28-high-target', 51009, a, 'r28-e2', 'r28-s2');
	invoice('r28-paid', 51010, a, 'enrollment-1', 'student-1', 'paid');
	db.exec(
		"INSERT INTO payments VALUES ('r28-payment','academy-demo','r28-partial',1000,'2026-11-02T00:00:00.000Z','manual','testuser')"
	);
	deposit('r28-d-unique', 51001);
	deposit('r28-d-high', 51009, null, a, date, '합성학생둘 11월');
	deposit(' ', 51001);
	deposit('r28-d-invalid-memo', 51001, null, a, date, 'x'.repeat(201));
	deposit('r28-d-invalid-ref', 51001, 'x'.repeat(129));
	deposit('r28-d-ambiguous', 51002);
	deposit('r28-d-foreignonly', 51003);
	deposit('r28-d-corrupt', 51006);
	deposit('r28-d-partial', 51007);
	deposit('r28-d-paid', 51010);
	deposit('r28-d-dup1', 51001, 'r28-ref');
	deposit('r28-d-dup2', 51001, 'r28-ref', a, date, null, 'matched');
	deposit('r28-d-invalid', 0);
	deposit('r28-d-invalid-date', 51001, null, a, '2026-02-31T12:00:00+09:00');
	deposit('r28-d-comp1', 51008);
	deposit('r28-d-comp2', 51008);
	deposit('r28-d-foreign', 51003, 'r28-ref', b);
	deposit('r28-stub-imported', 42987, 'stub-1474242986-0', a, date, null, 'matched');
});
afterAll(() => {
	db?.close();
	vi.useRealTimers();
	vi.unstubAllEnvs();
	if (originalPath === undefined) delete process.env.SIMULATION_DB_PATH;
	else process.env.SIMULATION_DB_PATH = originalPath;
	rmSync(dir, { recursive: true, force: true });
});
function locals(id = 'testuser', academy = a, spoof = false): App.Locals {
	const actor = sim.simulationUser(id, academy);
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
		simulationAcademyId: academy,
		academyMembership: spoof
			? { role: 'academy_admin', linkedTeacherId: null }
			: actor
				? { role: actor.role, linkedTeacherId: actor.linkedTeacherId }
				: null
	};
}
async function page(l = locals(), status = '') {
	return load({ locals: l, url: new URL('http://localhost/payments' + status) } as Parameters<
		typeof load
	>[0]);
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
			db.prepare('SELECT * FROM "' + name.replaceAll('"', '""') + '" ORDER BY rowid').all()
		])
	);
}
describe('SQLite scoped bank deposit reconciliation preview', () => {
	it('uses actual stub and existing pending records, without importing or paying', async () => {
		const before = snapshot();
		const data = await page(locals(), '?status=paid');
		expect(data).toMatchObject({
			billingAutoImport: true,
			localDepositPreview: {
				enabled: true,
				rows: expect.arrayContaining([
					expect.objectContaining({
						id: 'r28-d-unique',
						source: 'stored',
						status: 'suggested',
						suggestion: {
							invoiceLineId: 'r28-unique',
							confidence: 'medium',
							studentName: expect.any(String),
							courseName: expect.any(String)
						}
					}),
					expect.objectContaining({ id: 'stub-1474242986-0', source: 'stub', status: 'duplicate' }),
					expect.objectContaining({
						id: 'stub-1474242986-1',
						source: 'stub',
						status: 'suggested',
						suggestion: expect.objectContaining({ invoiceLineId: 'r28-stub-target' })
					})
				])
			}
		});
		expect(data?.openBankingPreview.rows).toHaveLength(2);
		expect(JSON.stringify(data)).not.toContain('Foreign secret');
		expect(snapshot()).toEqual(before);
		const html = render(Page, { props: { data } as never }).body;
		expect(html).toContain('입금 매칭 미리보기');
		expect(html).toContain('action="?/matchDeposit"');
		expect(html).toContain('action="?/importOpenBankingStubDeposit"');
	});
	it('makes ambiguous, duplicate, invalid and unmatched cases explicit; excludes partial, paid and corrupt or foreign relationships', async () => {
		const before = snapshot();
		const data = await page();
		expect(data).toMatchObject({
			localDepositPreview: {
				rows: expect.arrayContaining([
					expect.objectContaining({
						id: 'r28-d-ambiguous',
						status: 'ambiguous',
						candidateCount: 2,
						suggestion: null
					}),
					expect.objectContaining({
						id: 'r28-d-high',
						status: 'suggested',
						candidateCount: 2,
						suggestion: expect.objectContaining({
							invoiceLineId: 'r28-high-target',
							confidence: 'high'
						})
					}),
					expect.objectContaining({ id: '', status: 'invalid', suggestion: null }),
					expect.objectContaining({
						id: 'r28-d-invalid-memo',
						status: 'invalid',
						suggestion: null
					}),
					expect.objectContaining({ id: 'r28-d-invalid-ref', status: 'invalid', suggestion: null }),
					expect.objectContaining({ id: 'r28-d-dup1', status: 'duplicate', suggestion: null }),
					expect.objectContaining({ id: 'r28-d-invalid', status: 'invalid', suggestion: null }),
					expect.objectContaining({
						id: 'r28-d-invalid-date',
						status: 'invalid',
						suggestion: null
					}),
					...['foreignonly', 'corrupt', 'partial', 'paid'].map((id) =>
						expect.objectContaining({
							id: 'r28-d-' + id,
							status: 'unmatched',
							candidateCount: 0,
							suggestion: null
						})
					),
					...['comp1', 'comp2'].map((id) =>
						expect.objectContaining({ id: 'r28-d-' + id, status: 'ambiguous', suggestion: null })
					)
				])
			}
		});
		expect(snapshot()).toEqual(before);
	});
	it('revalidates persisted selected membership and billing flag and never exposes another academy preview', async () => {
		const office = locals('r28-office');
		expect(await page(office)).toMatchObject({ localDepositPreview: { enabled: true } });
		const foreign = await page(locals('r28-foreign', b));
		expect(foreign).toMatchObject({
			localDepositPreview: {
				enabled: true,
				rows: expect.arrayContaining([
					expect.objectContaining({ id: 'r28-d-foreign', status: 'suggested' })
				])
			}
		});
		expect(JSON.stringify(foreign)).not.toContain('r28-d-unique');
		await expect(page(locals('testuser', b, true))).rejects.toMatchObject({ status: 403 });
		await expect(page(locals('r28-teacher', a, true))).rejects.toMatchObject({ status: 403 });
		db.exec("DELETE FROM memberships WHERE user_id='r28-office'");
		try {
			await expect(page(office)).rejects.toMatchObject({ status: 403 });
		} finally {
			db.exec(
				"INSERT INTO memberships(user_id,academy_id,role) VALUES ('r28-office','academy-demo','office')"
			);
		}
		try {
			for (const flag of [0, 2]) {
				db.prepare('UPDATE academy_flags SET billing_auto_import=? WHERE academy_id=?').run(
					flag,
					a
				);
				const before = snapshot();
				expect(await page()).toMatchObject({
					billingAutoImport: false,
					localDepositPreview: { enabled: false, rows: [] },
					autoMatchSuggestions: [],
					matchingLines: [],
					openBankingPreview: { enabled: false, rows: [] }
				});
				expect(snapshot()).toEqual(before);
			}
		} finally {
			db.exec("UPDATE academy_flags SET billing_auto_import=1 WHERE academy_id='academy-demo'");
		}
	});
	it('uses missing-row flag default and supports stored preview without a synthetic feed', async () => {
		db.exec("DELETE FROM academy_flags WHERE academy_id='academy-demo'");
		vi.stubEnv('OPEN_BANKING_ENABLED', 'false');
		try {
			const before = snapshot();
			const data = await page();
			expect(data).toMatchObject({
				billingAutoImport: true,
				localDepositPreview: {
					enabled: true,
					rows: expect.arrayContaining([
						expect.objectContaining({ id: 'r28-d-unique', status: 'suggested' })
					])
				},
				openBankingPreview: { enabled: false, rows: [] }
			});
			expect(JSON.stringify(data)).not.toContain('stub-1474242986-1');
			expect(snapshot()).toEqual(before);
		} finally {
			vi.stubEnv('OPEN_BANKING_ENABLED', 'true');
			db.exec("INSERT INTO academy_flags VALUES ('academy-demo',1,0,1)");
		}
	});
	it('rejects malformed or forged staging and confirmation', async () => {
		const before = snapshot();
		for (const action of [actions.importOpenBankingStubDeposit!, actions.matchDeposit!]) {
			const body = new URLSearchParams({
				externalId: 'stub-1474242986-1',
				amountKrw: '43004',
				depositedAt: 'bad',
				depositId: 'r28-d-unique',
				invoiceLineId: 'r28-unique',
				academyId: b
			});
			expect(
				await action({
					locals: locals(),
					request: new Request('http://localhost/payments', { method: 'POST', body })
				} as Parameters<typeof action>[0])
			).toMatchObject({ status: 400 });
		}
		expect(snapshot()).toEqual(before);
	});
	it('stages only a current server-generated stub, retries without writes and previews stored row', async () => {
		const data = await page();
		const row = data!.openBankingPreview.rows.find(
			(r: OpenBankingPreviewRow) => r.externalId === 'stub-1474242986-1'
		)!;
		expect(row).toBeDefined();
		const scope = (user: string, academy: string) =>
			createHash('sha256')
				.update(JSON.stringify(['stub-import-v1', academy, user]))
				.digest('hex');
		const body = {
			externalId: row.externalId,
			amountKrw: String(row.amountKrw),
			depositedAt: row.depositedAt,
			importScope: scope('testuser', a)
		};
		const submit = (fields = body, l = locals()) =>
			actions.importOpenBankingStubDeposit!({
				locals: l,
				request: new Request('http://localhost/payments', {
					method: 'POST',
					body: new URLSearchParams(fields)
				})
			} as Parameters<NonNullable<typeof actions.importOpenBankingStubDeposit>>[0]);
		const before = snapshot();
		try {
			expect(await submit()).toMatchObject({ success: true });
			const after = snapshot();
			expect(after.deposits).toHaveLength(before.deposits.length + 1);
			expect(after.deposits).toEqual(
				expect.arrayContaining([
					expect.objectContaining({
						academy_id: a,
						external_ref: row.externalId,
						amount_krw: row.amountKrw,
						deposited_at: row.depositedAt,
						status: 'unmatched'
					})
				])
			);
			expect({ ...after, deposits: before.deposits }).toEqual(before);
			expect(await submit()).toMatchObject({ success: true });
			expect(snapshot()).toEqual(after);
			expect(
				await submit({ ...body, importScope: scope('r28-office', a) }, locals('r28-office'))
			).toMatchObject({ success: true });
			expect(snapshot()).toEqual(after);
			expect(await page()).toMatchObject({
				localDepositPreview: {
					rows: expect.arrayContaining([
						expect.objectContaining({
							source: 'stored',
							externalRef: row.externalId,
							status: 'suggested'
						}),
						expect.objectContaining({ source: 'stub', id: row.externalId, status: 'duplicate' })
					])
				}
			});
			expect(await submit({ ...body, amountKrw: '1' })).toMatchObject({ status: 400 });
			expect(snapshot()).toEqual(after);
			expect(
				await submit({ ...body, importScope: scope('r28-foreign', b) }, locals('r28-foreign', b))
			).toMatchObject({ success: true });
			expect(
				db.prepare('SELECT COUNT(*) AS n FROM deposits WHERE external_ref=?').get(row.externalId)
			).toMatchObject({ n: 2 });
			db.prepare("UPDATE deposits SET status='matched' WHERE academy_id=? AND external_ref=?").run(
				a,
				row.externalId
			);
			const matched = snapshot();
			expect(await submit()).toMatchObject({ success: true });
			expect(snapshot()).toEqual(matched);
		} finally {
			db.prepare('DELETE FROM deposits WHERE external_ref=?').run(row.externalId);
		}
	});
	it('denies stale scope, revoked membership, disabled flags and conflicting existing records atomically', async () => {
		const row = (await page())!.openBankingPreview.rows.find(
			(r: OpenBankingPreviewRow) => r.externalId === 'stub-1474242986-1'
		)!;
		const scope = (user: string, academy: string) =>
			createHash('sha256')
				.update(JSON.stringify(['stub-import-v1', academy, user]))
				.digest('hex');
		const body = {
			externalId: row.externalId,
			amountKrw: String(row.amountKrw),
			depositedAt: row.depositedAt,
			importScope: scope('testuser', a)
		};
		const submit = (fields = body, l = locals()) =>
			actions.importOpenBankingStubDeposit!({
				locals: l,
				request: new Request('http://localhost/payments', {
					method: 'POST',
					body: new URLSearchParams(fields)
				})
			} as Parameters<NonNullable<typeof actions.importOpenBankingStubDeposit>>[0]);
		const before = snapshot();
		expect(await submit({ ...body, importScope: scope('testuser', b) })).toMatchObject({
			status: 403
		});
		expect(await submit(body, locals('testuser', b, true))).toMatchObject({ status: 403 });
		expect(await submit(body, locals('r28-teacher', a, true))).toMatchObject({ status: 403 });
		expect(await submit({ ...body, externalId: 'forged' })).toMatchObject({ status: 400 });
		expect(await submit({ ...body, depositedAt: '2026-02-31T12:00:00.000Z' })).toMatchObject({
			status: 400
		});
		expect(await submit({ ...body, amountKrw: '1e3' })).toMatchObject({ status: 400 });
		expect(snapshot()).toEqual(before);
		db.exec(
			"INSERT INTO memberships(user_id,academy_id,role) VALUES ('testuser','r28-b','academy_admin')"
		);
		try {
			const dual = snapshot();
			expect(await submit(body, locals('testuser', b))).toMatchObject({ status: 403 });
			expect(snapshot()).toEqual(dual);
		} finally {
			db.exec("DELETE FROM memberships WHERE user_id='testuser' AND academy_id='r28-b'");
		}
		const office = locals('r28-office');
		db.exec("DELETE FROM memberships WHERE user_id='r28-office'");
		try {
			expect(await submit({ ...body, importScope: scope('r28-office', a) }, office)).toMatchObject({
				status: 403
			});
		} finally {
			db.exec(
				"INSERT INTO memberships(user_id,academy_id,role) VALUES ('r28-office','academy-demo','office')"
			);
		}
		try {
			for (const flag of [0, 2]) {
				db.prepare('UPDATE academy_flags SET billing_auto_import=? WHERE academy_id=?').run(
					flag,
					a
				);
				const blocked = snapshot();
				expect(await submit()).toMatchObject({ status: 403 });
				expect(snapshot()).toEqual(blocked);
			}
		} finally {
			db.exec("UPDATE academy_flags SET billing_auto_import=1 WHERE academy_id='academy-demo'");
		}
		vi.stubEnv('OPEN_BANKING_ENABLED', 'false');
		try {
			expect(await submit()).toMatchObject({ status: 400 });
		} finally {
			vi.stubEnv('OPEN_BANKING_ENABLED', 'true');
		}
		const first = (await page())!.openBankingPreview.rows.find(
			(r: OpenBankingPreviewRow) => r.externalId === 'stub-1474242986-0'
		)!;
		const conflict = snapshot();
		expect(
			await submit({
				...body,
				externalId: first.externalId,
				amountKrw: String(first.amountKrw),
				depositedAt: first.depositedAt
			})
		).toMatchObject({ status: 409 });
		expect(snapshot()).toEqual(conflict);
		db.exec(
			"CREATE TRIGGER r30_abort BEFORE INSERT ON deposits BEGIN SELECT RAISE(ABORT,'fixture failure'); END"
		);
		try {
			expect(await submit()).toMatchObject({ status: 503 });
			expect(snapshot()).toEqual(conflict);
		} finally {
			db.exec('DROP TRIGGER r30_abort');
		}
	});
	it('explicitly confirms a staged stub once and persists exact durable receipt linkage', async () => {
		const data = await page();
		const stub = data!.openBankingPreview.rows.find(
			(r: OpenBankingPreviewRow) => r.externalId === 'stub-1474242986-1'
		)!;
		const importScope = createHash('sha256')
			.update(JSON.stringify(['stub-import-v1', a, 'testuser']))
			.digest('hex');
		const staged = await actions.importOpenBankingStubDeposit!({
			locals: locals(),
			request: new Request('http://localhost/payments', {
				method: 'POST',
				body: new URLSearchParams({
					externalId: stub.externalId,
					amountKrw: String(stub.amountKrw),
					depositedAt: stub.depositedAt,
					importScope
				})
			})
		} as Parameters<NonNullable<typeof actions.importOpenBankingStubDeposit>>[0]);
		expect(staged).toMatchObject({ success: true });
		const loaded = await page();
		const row = loaded!.localDepositPreview!.rows.find(
			(r: sim.LocalDepositPreviewRow) => r.source === 'stored' && r.externalRef === stub.externalId
		) as sim.LocalDepositPreviewRow & { matchToken?: string };
		expect(row).toMatchObject({
			status: 'suggested',
			candidateCount: 1,
			matchToken: expect.stringMatching(/^[a-f0-9]{64}$/)
		});
		const body = {
			depositId: row.id,
			invoiceLineId: 'r28-stub-target',
			matchScope: createHash('sha256')
				.update(JSON.stringify(['deposit-match-v1', a, 'testuser']))
				.digest('hex'),
			matchToken: row.matchToken!,
			confirm: 'yes'
		};
		const submit = (fields = body, l = locals()) =>
			actions.matchDeposit!({
				locals: l,
				request: new Request('http://localhost/payments', {
					method: 'POST',
					body: new URLSearchParams(fields)
				})
			} as Parameters<NonNullable<typeof actions.matchDeposit>>[0]);
		const before = snapshot();
		expect(await submit({ ...body, confirm: 'no' })).toMatchObject({ status: 400 });
		expect(snapshot()).toEqual(before);
		expect(await submit()).toMatchObject({ success: true });
		const after = snapshot();
		const payment = db.prepare('SELECT * FROM payments WHERE invoice_id=?').get(body.invoiceLineId);
		expect(payment).toMatchObject({
			academy_id: a,
			amount_krw: 43004,
			method: 'bank_import',
			recorded_by_user_id: 'testuser',
			paid_at: stub.depositedAt
		});
		expect(
			db.prepare('SELECT status FROM invoices WHERE id=?').get(body.invoiceLineId)
		).toMatchObject({ status: 'paid' });
		expect(db.prepare('SELECT status FROM deposits WHERE id=?').get(body.depositId)).toMatchObject({
			status: 'matched'
		});
		expect(
			db.prepare('SELECT * FROM deposit_matches WHERE deposit_id=?').get(body.depositId)
		).toMatchObject({
			academy_id: a,
			invoice_id: body.invoiceLineId,
			payment_id: payment!.id,
			match_token: body.matchToken,
			matched_by_user_id: 'testuser'
		});
		for (const [table, records] of Object.entries(before))
			if (!['deposits', 'invoices', 'payments', 'deposit_matches'].includes(table))
				expect(after[table]).toEqual(records);
		expect(after.payments).toHaveLength(before.payments.length + 1);
		expect(after.deposits).toHaveLength(before.deposits.length);
		expect(after.invoices).toHaveLength(before.invoices.length);
		expect(await submit()).toMatchObject({ success: true });
		expect(await submit({ ...body, invoiceLineId: 'r28-unique' })).toMatchObject({ status: 409 });
		expect(snapshot()).toEqual(after);
		expect((await page())!.localDepositPreview!.rows).not.toEqual(
			expect.arrayContaining([expect.objectContaining({ id: body.depositId })])
		);
	});
	it('denies stale previews, ambiguous or duplicate candidates, foreign and revoked actors, flags and rolls back late failure', async () => {
		const row = (await page())!.localDepositPreview!.rows.find(
			(r: sim.LocalDepositPreviewRow) => r.id === 'r28-d-unique'
		) as sim.LocalDepositPreviewRow & { matchToken?: string };
		const scope = (user: string, academy: string) =>
			createHash('sha256')
				.update(JSON.stringify(['deposit-match-v1', academy, user]))
				.digest('hex');
		const body = {
			depositId: row.id,
			invoiceLineId: 'r28-unique',
			matchScope: scope('testuser', a),
			matchToken: row.matchToken ?? '0'.repeat(64),
			confirm: 'yes'
		};
		const submit = (fields = body, l = locals()) =>
			actions.matchDeposit!({
				locals: l,
				request: new Request('http://localhost/payments', {
					method: 'POST',
					body: new URLSearchParams(fields)
				})
			} as Parameters<NonNullable<typeof actions.matchDeposit>>[0]);
		const before = snapshot();
		expect(await submit({ ...body, matchScope: scope('testuser', b) })).toMatchObject({
			status: 403
		});
		expect(await submit(body, locals('testuser', b, true))).toMatchObject({ status: 403 });
		expect(await submit(body, locals('r28-teacher', a, true))).toMatchObject({ status: 403 });
		for (const [depositId, invoiceLineId] of [
			['r28-d-high', 'r28-high-target'],
			['r28-d-ambiguous', 'r28-a1'],
			['r28-d-dup1', 'r28-unique'],
			['r28-d-foreign', 'r28-foreign-inv'],
			['r28-d-corrupt', 'r28-corrupt'],
			['r28-d-partial', 'r28-partial'],
			['r28-d-paid', 'r28-paid'],
			['r28-d-comp1', 'r28-competing']
		]) {
			expect(await submit({ ...body, depositId, invoiceLineId })).toMatchObject({ status: 409 });
		}
		expect(snapshot()).toEqual(before);
		const office = locals('r28-office');
		db.exec("DELETE FROM memberships WHERE user_id='r28-office'");
		try {
			expect(await submit({ ...body, matchScope: scope('r28-office', a) }, office)).toMatchObject({
				status: 403
			});
		} finally {
			db.exec(
				"INSERT INTO memberships(user_id,academy_id,role) VALUES ('r28-office','academy-demo','office')"
			);
		}
		db.exec("UPDATE academy_flags SET billing_auto_import=0 WHERE academy_id='academy-demo'");
		try {
			expect(await submit()).toMatchObject({ status: 403 });
		} finally {
			db.exec("UPDATE academy_flags SET billing_auto_import=1 WHERE academy_id='academy-demo'");
		}
		db.exec("UPDATE deposits SET memo='changed after preview' WHERE id='r28-d-unique'");
		try {
			const stale = snapshot();
			expect(await submit()).toMatchObject({ status: 409 });
			expect(snapshot()).toEqual(stale);
		} finally {
			db.exec("UPDATE deposits SET memo=NULL WHERE id='r28-d-unique'");
		}
		db.exec(
			"CREATE TRIGGER r31_abort BEFORE UPDATE ON deposits WHEN NEW.status='matched' BEGIN SELECT RAISE(ABORT,'fixture failure'); END"
		);
		try {
			const rollback = snapshot();
			expect(await submit()).toMatchObject({ status: 503 });
			expect(snapshot()).toEqual(rollback);
		} finally {
			db.exec('DROP TRIGGER r31_abort');
		}
	});
	it('confirms as persisted office staff only after current-state and competing-candidate checks', async () => {
		invoice('r31-office-invoice', 61131);
		deposit('r31-office-deposit', 61131, 'r31-office-ref');
		deposit('r31-office-foreign', 61131, 'r31-office-ref', b);
		const office = locals('r28-office');
		const row = (await page(office))!.localDepositPreview!.rows.find(
			(r: sim.LocalDepositPreviewRow) => r.id === 'r31-office-deposit'
		)!;
		expect(row).toMatchObject({
			candidateCount: 1,
			matchToken: expect.stringMatching(/^[a-f0-9]{64}$/)
		});
		const scope = (user: string, academy: string) =>
			createHash('sha256')
				.update(JSON.stringify(['deposit-match-v1', academy, user]))
				.digest('hex');
		const body = {
			depositId: row.id,
			invoiceLineId: 'r31-office-invoice',
			matchScope: scope('r28-office', a),
			matchToken: row.matchToken!,
			confirm: 'yes'
		};
		const submit = (fields: Record<string, string> = body, l = office) =>
			actions.matchDeposit!({
				locals: l,
				request: new Request('http://localhost/payments', {
					method: 'POST',
					body: new URLSearchParams(fields)
				})
			} as Parameters<NonNullable<typeof actions.matchDeposit>>[0]);
		const before = snapshot();
		expect(await submit({ ...body, amountKrw: '1' })).toMatchObject({ status: 400 });
		expect(await submit({ ...body, depositId: ' bad ' })).toMatchObject({ status: 400 });
		expect(await submit({ ...body, matchToken: '0'.repeat(64) })).toMatchObject({ status: 409 });
		expect(await submit({ ...body, matchScope: scope('testuser', a) }, locals())).toMatchObject({
			status: 409
		});
		expect(snapshot()).toEqual(before);
		db.exec(
			"UPDATE invoices SET enrollment_id='r28-e2',student_id='r28-s2' WHERE id='r31-office-invoice'"
		);
		try {
			const changed = snapshot();
			expect(await submit()).toMatchObject({ status: 409 });
			expect(snapshot()).toEqual(changed);
		} finally {
			db.exec(
				"UPDATE invoices SET enrollment_id='enrollment-1',student_id='student-1' WHERE id='r31-office-invoice'"
			);
		}
		invoice('r31-competing-invoice', 61131);
		try {
			const changed = snapshot();
			expect(await submit()).toMatchObject({ status: 409 });
			expect(snapshot()).toEqual(changed);
		} finally {
			db.exec("DELETE FROM invoices WHERE id='r31-competing-invoice'");
		}
		deposit('r31-duplicate-ref', 61131, 'r31-office-ref', a, date, null, 'matched');
		try {
			const changed = snapshot();
			expect(await submit()).toMatchObject({ status: 409 });
			expect(snapshot()).toEqual(changed);
		} finally {
			db.exec("DELETE FROM deposits WHERE id='r31-duplicate-ref'");
		}
		db.exec("UPDATE academy_flags SET billing_auto_import=2 WHERE academy_id='academy-demo'");
		try {
			expect(await submit()).toMatchObject({ status: 403 });
		} finally {
			db.exec("UPDATE academy_flags SET billing_auto_import=1 WHERE academy_id='academy-demo'");
		}
		db.exec(
			"CREATE TRIGGER r31_link_abort BEFORE INSERT ON deposit_matches BEGIN SELECT RAISE(ABORT,'fixture link failure'); END"
		);
		try {
			const changed = snapshot();
			expect(await submit()).toMatchObject({ status: 503 });
			expect(snapshot()).toEqual(changed);
		} finally {
			db.exec('DROP TRIGGER r31_link_abort');
		}
		expect(await submit()).toMatchObject({ success: true });
		const after = snapshot();
		expect(
			db.prepare("SELECT * FROM payments WHERE invoice_id='r31-office-invoice'").get()
		).toMatchObject({
			recorded_by_user_id: 'r28-office',
			amount_krw: 61131,
			method: 'bank_import',
			paid_at: '2026-11-02T03:00:00.000Z'
		});
		expect(
			db.prepare("SELECT status FROM deposits WHERE id='r31-office-foreign'").get()
		).toMatchObject({ status: 'unmatched' });
		expect(await submit()).toMatchObject({ success: true });
		expect(snapshot()).toEqual(after);
		expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
	});
	it('shows the persisted R31 reference in admin and office history even with import disabled', async () => {
		invoice('r32-good-i', 63201, a, 'enrollment-1', 'student-1', 'paid');
		deposit('r32-good-d', 63201, 'R32-Exact.Reference/01', a, date, 'Synthetic memo', 'matched');
		deposit('r32-good-foreign-d', 63201, 'R32-Exact.Reference/01', b, date, null, 'matched');
		db.prepare('INSERT INTO payments VALUES (?,?,?,?,?,?,?)').run(
			'r32-good-p',
			a,
			'r32-good-i',
			63201,
			'2026-11-02T03:00:00.000Z',
			'bank_import',
			'testuser'
		);
		db.prepare('INSERT INTO deposit_matches VALUES (?,?,?,?,?,?,?)').run(
			'r32-good-d',
			a,
			'r32-good-i',
			'r32-good-p',
			'a'.repeat(64),
			'testuser',
			'2026-11-15T00:00:00.000Z'
		);
		for (const flag of [1, 0]) {
			db.prepare('UPDATE academy_flags SET billing_auto_import=? WHERE academy_id=?').run(flag, a);
			const before = snapshot();
			try {
				for (const actor of [locals(), locals('r28-office')]) {
					const data = (await page(actor))!;
					expect(data.recentPayments).toEqual(
						expect.arrayContaining([
							expect.objectContaining({
								id: 'r32-good-p',
								externalRef: 'R32-Exact.Reference/01',
								amountKrw: 63201,
								method: 'bank_import'
							})
						])
					);
					expect(render(Page, { props: { data } as never }).body).toContain(
						'title="R32-Exact.Reference/01"'
					);
				}
				expect(snapshot()).toEqual(before);
			} finally {
				db.prepare('UPDATE academy_flags SET billing_auto_import=1 WHERE academy_id=?').run(a);
			}
		}
	});
	it('keeps manual, unlinked and corrupt history references blank and never crosses academy scope', async () => {
		const add = (
			key: string,
			opts: {
				depAcademy?: string;
				linkAcademy?: string;
				invoiceLink?: string;
				method?: string;
				ref?: string;
				status?: string;
				amount?: number;
				paidAt?: string;
				actor?: string;
				enrollment?: string;
				linked?: boolean;
			} = {}
		) => {
			const id = 'r32-' + key;
			invoice(id + '-i', 63202, a, opts.enrollment ?? 'enrollment-1', 'student-1', 'paid');
			deposit(
				id + '-d',
				opts.amount ?? 63202,
				opts.ref ?? id + '-secret',
				opts.depAcademy ?? a,
				date,
				null,
				opts.status ?? 'matched'
			);
			db.prepare('INSERT INTO payments VALUES (?,?,?,?,?,?,?)').run(
				id + '-p',
				a,
				id + '-i',
				63202,
				opts.paidAt ?? '2026-11-02T03:00:00.000Z',
				opts.method ?? 'bank_import',
				'testuser'
			);
			if (opts.linked !== false)
				db.prepare('INSERT INTO deposit_matches VALUES (?,?,?,?,?,?,?)').run(
					id + '-d',
					opts.linkAcademy ?? a,
					opts.invoiceLink ?? id + '-i',
					id + '-p',
					'b'.repeat(64),
					opts.actor ?? 'testuser',
					'2026-11-15T00:00:00.000Z'
				);
			return id + '-p';
		};
		invoice('r32-wrong-invoice', 63202);
		const ids = [
			add('manual', { method: 'manual' }),
			add('unlinked', { linked: false }),
			add('foreign-deposit', { depAcademy: b }),
			add('foreign-link', { linkAcademy: b }),
			add('wrong-invoice', { invoiceLink: 'r32-wrong-invoice' }),
			add('unmatched', { status: 'unmatched' }),
			add('amount', { amount: 1 }),
			add('date', { paidAt: '2026-11-03T03:00:00.000Z' }),
			add('actor', { actor: 'r28-office' }),
			add('bad-ref', { ref: ' invalid reference ' }),
			add('bad-enrollment', { enrollment: 'r28-e2' }),
			add('duplicate-ref', { ref: 'r32-duplicate-secret' })
		];
		deposit('r32-duplicate-extra', 63202, 'r32-duplicate-secret', a, date, null, 'matched');
		invoice('r32-foreign-i', 63202, b, 'r28-eb', 'r28-sb', 'paid');
		deposit('r32-foreign-d', 63202, 'R32-foreign-only-reference', b, date, null, 'matched');
		db.prepare('INSERT INTO payments VALUES (?,?,?,?,?,?,?)').run(
			'r32-foreign-p',
			b,
			'r32-foreign-i',
			63202,
			'2026-11-02T03:00:00.000Z',
			'bank_import',
			'r28-foreign'
		);
		db.prepare('INSERT INTO deposit_matches VALUES (?,?,?,?,?,?,?)').run(
			'r32-foreign-d',
			b,
			'r32-foreign-i',
			'r32-foreign-p',
			'c'.repeat(64),
			'r28-foreign',
			'2026-11-15T00:00:00.000Z'
		);
		const before = snapshot();
		const data = (await page())!;
		for (const id of ids)
			expect(data.recentPayments).toEqual(
				expect.arrayContaining([expect.objectContaining({ id, externalRef: null })])
			);
		expect(data.recentPayments.some((r: { id: string }) => r.id === 'r32-foreign-p')).toBe(false);
		expect(JSON.stringify(data.recentPayments)).not.toContain('R32-foreign-only-reference');
		await expect(page(locals('r28-teacher', a, true))).rejects.toMatchObject({ status: 403 });
		await expect(page(locals('r28-foreign', a, true))).rejects.toMatchObject({ status: 403 });
		expect(snapshot()).toEqual(before);
	});
	it('R33 stages a manual pending deposit with exact reference, safe retry and distinct no-reference intents', async () => {
		const action = actions.registerInboundDeposit!;
		const key = (id: string, academy: string, uuid: string) =>
			createHash('sha256')
				.update(JSON.stringify(['manual-deposit-v1', academy, id]))
				.digest('hex') +
			'_' +
			uuid;
		const body = {
			amountKrw: '73301',
			depositedAt: '2026-11-02',
			memo: 'R33 synthetic',
			externalRef: 'R33-Exact/01',
			manualDepositKey: key('testuser', a, '11111111-1111-4111-8111-111111111111')
		};
		const submit = (fields = body, l = locals()) =>
			action({
				locals: l,
				request: new Request('http://localhost/payments', {
					method: 'POST',
					body: new URLSearchParams(fields)
				})
			} as Parameters<typeof action>[0]);
		deposit('r33-foreign', 73301, body.externalRef, b);
		db.prepare('UPDATE academy_flags SET billing_auto_import=0 WHERE academy_id=?').run(a);
		try {
			const loaded = (await page())!;
			const formKey = loaded.manualDepositKey!;
			expect(formKey).toMatch(/^[a-f0-9]{64}_[a-f0-9-]{36}$/);
			expect(render(Page, { props: { data: loaded } as never }).body).toContain(
				'name="manualDepositKey" value="' + formKey + '"'
			);
			body.manualDepositKey = formKey;
			const before = snapshot();
			expect(await submit()).toMatchObject({ success: true });
			const after = snapshot();
			expect(after.deposits).toHaveLength(before.deposits.length + 1);
			expect(after.deposits).toEqual(
				expect.arrayContaining([
					expect.objectContaining({
						academy_id: a,
						amount_krw: 73301,
						deposited_at: date,
						memo: body.memo,
						external_ref: body.externalRef,
						status: 'unmatched'
					})
				])
			);
			expect({ ...after, deposits: before.deposits }).toEqual(before);
			expect(await submit()).toMatchObject({ success: true });
			expect(await submit({ ...body, amountKrw: '73302' })).toMatchObject({ status: 409 });
			expect(
				await submit(
					{
						...body,
						manualDepositKey: key('r28-office', a, '22222222-2222-4222-8222-222222222222')
					},
					locals('r28-office')
				)
			).toMatchObject({ status: 409 });
			expect(snapshot()).toEqual(after);
			for (const uuid of [
				'33333333-3333-4333-8333-333333333333',
				'44444444-4444-4444-8444-444444444444'
			]) {
				const noRef = { ...body, externalRef: '', manualDepositKey: key('r28-office', a, uuid) };
				expect(await submit(noRef, locals('r28-office'))).toMatchObject({ success: true });
				expect(await submit(noRef, locals('r28-office'))).toMatchObject({ success: true });
			}
			expect(snapshot().deposits).toHaveLength(after.deposits.length + 2);
			expect({ ...snapshot(), deposits: before.deposits }).toEqual(before);
			const data = await page();
			expect(render(Page, { props: { data } as never }).body).toMatch(
				/name="manualDepositKey" value="[a-f0-9]{64}_[a-f0-9-]{36}"/
			);
		} finally {
			db.prepare('UPDATE academy_flags SET billing_auto_import=1 WHERE academy_id=?').run(a);
		}
	});
	it('R33 rejects malformed, stale, unauthorized, duplicate and failed manual deposits without writes', async () => {
		const action = actions.registerInboundDeposit!;
		const key =
			createHash('sha256')
				.update(JSON.stringify(['manual-deposit-v1', a, 'testuser']))
				.digest('hex') + '_55555555-5555-4555-8555-555555555555';
		const body = {
			amountKrw: '73303',
			depositedAt: '2026-11-02',
			memo: 'R33 invalid fixture',
			externalRef: 'R33-denied',
			manualDepositKey: key
		};
		const submit = (fields: Record<string, string> = body, l = locals()) =>
			action({
				locals: l,
				request: new Request('http://localhost/payments', {
					method: 'POST',
					body: new URLSearchParams(fields)
				})
			} as Parameters<typeof action>[0]);
		const before = snapshot();
		const malformed: Record<string, string>[] = [
			{ amountKrw: '1e3' },
			{ amountKrw: '1,2' },
			{ amountKrw: '0' },
			{ amountKrw: '1000000001' },
			{ depositedAt: '2026-02-31' },
			{ memo: 'x'.repeat(201) },
			{ externalRef: 'x'.repeat(129) },
			{ externalRef: 'a\n b' },
			{ academyId: b },
			{ manualDepositKey: '' }
		];
		for (const fields of malformed) {
			expect(await submit({ ...body, ...fields })).toMatchObject({ status: 400 });
		}
		expect(await submit(body, locals('r28-teacher', a, true))).toMatchObject({ status: 403 });
		expect(await submit(body, locals('r28-foreign', a, true))).toMatchObject({ status: 403 });
		expect(await submit(body, locals('r28-office', a))).toMatchObject({ status: 403 });
		expect(await submit(body, locals('r28-foreign', b))).toMatchObject({ status: 403 });
		expect(await submit({ ...body, externalRef: 'r28-ref' })).toMatchObject({ status: 409 });
		expect(snapshot()).toEqual(before);
		const duplicate = new URLSearchParams(body);
		duplicate.append('amountKrw', '73303');
		expect(
			await action({
				locals: locals(),
				request: new Request('http://localhost/payments', { method: 'POST', body: duplicate })
			} as Parameters<typeof action>[0])
		).toMatchObject({ status: 400 });
		expect(snapshot()).toEqual(before);
		db.exec(
			"INSERT INTO memberships(user_id,academy_id,role) VALUES ('testuser','r28-b','academy_admin')"
		);
		try {
			const dual = snapshot();
			expect(await submit(body, locals('testuser', b))).toMatchObject({ status: 403 });
			expect(snapshot()).toEqual(dual);
		} finally {
			db.exec("DELETE FROM memberships WHERE user_id='testuser' AND academy_id='r28-b'");
		}
		db.exec(
			"INSERT INTO users(id,name,email) VALUES ('r33-parent','Parent fixture','r33-parent@example.test'); INSERT INTO memberships(user_id,academy_id,role) VALUES ('r33-parent','academy-demo','parent')"
		);
		try {
			const protectedRows = snapshot();
			const parentKey =
				createHash('sha256')
					.update(JSON.stringify(['manual-deposit-v1', a, 'r33-parent']))
					.digest('hex') + '_66666666-6666-4666-8666-666666666666';
			expect(
				await submit({ ...body, manualDepositKey: parentKey }, locals('r33-parent', a, true))
			).toMatchObject({ status: 403 });
			expect(snapshot()).toEqual(protectedRows);
		} finally {
			db.exec(
				"DELETE FROM memberships WHERE user_id='r33-parent'; DELETE FROM users WHERE id='r33-parent'"
			);
		}
		const stale = locals('r28-office');
		const officeKey = (await page(stale))!.manualDepositKey!;
		expect(officeKey).toBeTruthy();
		db.exec("DELETE FROM memberships WHERE user_id='r28-office' AND academy_id='academy-demo'");
		try {
			const revoked = snapshot();
			expect(await submit({ ...body, manualDepositKey: officeKey }, stale)).toMatchObject({
				status: 403
			});
			expect(snapshot()).toEqual(revoked);
		} finally {
			db.exec(
				"INSERT INTO memberships(user_id,academy_id,role) VALUES ('r28-office','academy-demo','office')"
			);
		}
		db.exec(
			"CREATE TRIGGER r33_abort BEFORE INSERT ON deposits WHEN NEW.external_ref='R33-denied' BEGIN SELECT RAISE(ABORT,'synthetic failure'); END"
		);
		try {
			const pre = snapshot();
			expect(await submit()).toMatchObject({ status: 503 });
			expect(snapshot()).toEqual(pre);
		} finally {
			db.exec('DROP TRIGGER r33_abort');
		}
	});
});
