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
		expect(html).not.toContain('action="?/matchDeposit"');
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
	it('rejects malformed or forged staging and keeps confirmation closed', async () => {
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
});
