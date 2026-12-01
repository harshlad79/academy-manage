import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { render } from 'svelte/server';
import * as sim from '$lib/simulation/sqlite';
import { actions, load } from '../../routes/payments/+page.server';
import Page from '../../routes/payments/+page.svelte';
import {
	readReceiptIntent,
	saveReceiptIntent,
	clearReceiptIntent,
	receiptIntentBody,
	reconcileReceiptIntent,
	type ReceiptIntent
} from '$lib/manual-receipt-recovery';

const mode = vi.hoisted(() => ({ sqlite: true }));
vi.mock('$lib/server/simulation-mode', () => ({ isSqliteSimulationMode: () => mode.sqlite }));
vi.mock('$lib/server/academy-scope', () => ({
	withAcademyScope: () => {
		throw new Error('Mongo forbidden in fixture');
	}
}));
vi.mock('$app/paths', () => ({ resolve: (path: string) => path }));
vi.mock('$app/forms', () => ({ enhance: () => ({ destroy() {} }) }));

const directory = mkdtempSync(join(tmpdir(), 'academy-payment-ui-'));
const path = join(directory, 'test.sqlite');
const originalPath = process.env.SIMULATION_DB_PATH;
let db: DatabaseSync;
beforeAll(() => {
	process.env.SIMULATION_DB_PATH = path;
	sim.ensureSimulationSeed();
	db = new DatabaseSync(path);
	db.exec(`
		INSERT INTO users (id,name,email) VALUES ('office-ui','Office','office@example.test');
		INSERT INTO memberships (user_id,academy_id,role) VALUES ('office-ui','academy-demo','office');
		INSERT INTO invoices (id,academy_id,enrollment_id,student_id,amount_krw,status)
		VALUES ('ui-invoice','academy-demo','enrollment-1','student-1',10000,'open'),
			('ui-office','academy-demo','enrollment-1','student-1',5000,'open');
	`);
});
afterAll(() => {
	db?.close();
	if (originalPath === undefined) delete process.env.SIMULATION_DB_PATH;
	else process.env.SIMULATION_DB_PATH = originalPath;
	rmSync(directory, { recursive: true, force: true });
});
function locals(id: string): App.Locals {
	const actor = sim.simulationUser(id)!;
	return {
		user: {
			id,
			name: actor.name,
			email: actor.email,
			emailVerified: true,
			createdAt: new Date(0),
			updatedAt: new Date(0)
		},
		session: null,
		simulationAcademyId: actor?.academyId ?? null,
		academyMembership: { role: actor.role, linkedTeacherId: actor.linkedTeacherId }
	};
}
async function page(id = 'testuser', form?: Record<string, unknown>) {
	const data = await load({
		url: new URL('http://localhost/payments'),
		locals: locals(id)
	} as Parameters<typeof load>[0]);
	return render(Page, { props: { data, form } as never }).body;
}
function partial(html: string, id: string) {
	const form = [...html.matchAll(/<form\b[^>]*>[\s\S]*?<\/form>/g)]
		.map((m) => m[0])
		.find((s) => s.includes('name="requestId"') && s.includes('name="id" value="' + id + '"'));
	expect(form, 'rendered partial receipt form').toBeDefined();
	return form!;
}
function key(html: string, id: string) {
	const m = partial(html, id).match(/name="requestId" value="([A-Za-z0-9_-]+)"/);
	expect(m).not.toBeNull();
	return m![1];
}
async function post(id: string, amount: string, requestId: string, actor = 'testuser') {
	const action = actions.markPaid!;
	return action({
		request: new Request('http://localhost/payments?/markPaid', {
			method: 'POST',
			body: new URLSearchParams({ id, amountKrw: amount, requestId })
		}),
		locals: locals(actor)
	} as Parameters<typeof action>[0]);
}
function receipts(id: string) {
	return db.prepare('SELECT amount_krw FROM payments WHERE invoice_id=? ORDER BY rowid').all(id);
}
describe('staff partial receipt UI / actual SQLite action', () => {
	it('renders real partial form, accessible bounds and totals, submits rendered intent, replays safely, and renews after success', async () => {
		const html = await page();
		const form = partial(html, 'ui-invoice');
		expect(form).toContain('action="?/markPaid"');
		expect(form).toContain('name="amountKrw"');
		expect(form).toContain('min="1"');
		expect(form).toContain('max="10000"');
		expect(form).toContain('step="1"');
		expect(form).toContain('required');
		expect(form).toContain('aria-describedby');
		expect(html).toContain('누적 수납');
		expect(html).toContain('남은 금액');
		const token = key(html, 'ui-invoice');
		expect(await post('ui-invoice', '3000', token)).toMatchObject({ success: true });
		expect(await post('ui-invoice', '3000', token)).toMatchObject({ success: true });
		expect(receipts('ui-invoice')).toEqual([{ amount_krw: 3000 }]);
		const next = await page();
		expect(next).toContain('부분 수납');
		expect(partial(next, 'ui-invoice')).toContain('max="7000"');
		expect(key(next, 'ui-invoice')).not.toBe(token);
		expect(next).toContain('잔액 완납');
		expect(next).toContain('최근 수납 이력');
		expect(next).toContain('누적 수납 ₩3,000');
		expect(next).toContain('남은 금액 ₩7,000');
		const fullForm = [...next.matchAll(/<form\b[^>]*>[\s\S]*?<\/form>/g)]
			.map((m) => m[0])
			.find(
				(s) =>
					s.includes('action="?/markPaid"') &&
					s.includes('name="id" value="ui-invoice"') &&
					!s.includes('name="requestId"')
			);
		expect(fullForm).toContain('잔액 완납');
		const action = actions.markPaid!;
		const result = await action({
			request: new Request('http://localhost/payments?/markPaid', {
				method: 'POST',
				body: new URLSearchParams({ id: 'ui-invoice' })
			}),
			locals: locals('testuser')
		} as Parameters<typeof action>[0]);
		expect(result).toMatchObject({ success: true });
		expect(receipts('ui-invoice')).toEqual([{ amount_krw: 3000 }, { amount_krw: 7000 }]);
		const completed = await page('testuser', result as Record<string, unknown>);
		expect(completed).toContain('누적 수납 ₩10,000');
		expect(completed).toContain('남은 금액 ₩0');
		expect(completed).toContain('role="status"');
		expect(completed).not.toContain('id="receipt-amount-ui-invoice"');
	});
	it('keeps the submitted token and amount on a rejected intent, with accessible error', async () => {
		const token = key(await page('office-ui'), 'ui-office');
		const rejected = await post('ui-office', '6000', token, 'office-ui');
		expect(rejected).toMatchObject({ status: 400 });
		expect(receipts('ui-office')).toEqual([]);
		const html = await page('office-ui', (rejected as { data: Record<string, unknown> }).data);
		expect(key(html, 'ui-office')).toBe(token);
		expect(partial(html, 'ui-office')).toContain('value="6000"');
		expect(html).toContain('role="alert"');
		expect(await post('ui-office', '1000', key(html, 'ui-office'), 'office-ui')).toMatchObject({
			success: true
		});
		expect(receipts('ui-office')).toEqual([{ amount_krw: 1000 }]);
		const next = await page('office-ui');
		expect(key(next, 'ui-office')).not.toBe(token);
		expect(partial(next, 'ui-office')).toContain('max="4000"');
	});
	it('preserves the rendered request through a real write failure and retry', async () => {
		const token = key(await page('office-ui'), 'ui-office');
		const before = receipts('ui-office');
		db.exec(
			"CREATE TRIGGER fixture_ui_fail BEFORE INSERT ON payments WHEN NEW.invoice_id='ui-office' BEGIN SELECT RAISE(ABORT,'fixture failure'); END"
		);
		try {
			const failed = await post('ui-office', '500', token, 'office-ui');
			expect(failed).toMatchObject({ status: 500 });
			expect(receipts('ui-office')).toEqual(before);
			const html = await page('office-ui', (failed as { data: Record<string, unknown> }).data);
			expect(key(html, 'ui-office')).toBe(token);
			expect(partial(html, 'ui-office')).toContain('value="500"');
		} finally {
			db.exec('DROP TRIGGER fixture_ui_fail');
		}
		expect(await post('ui-office', '500', token, 'office-ui')).toMatchObject({ success: true });
		expect(await post('ui-office', '500', token, 'office-ui')).toMatchObject({ success: true });
		expect(receipts('ui-office')).toEqual([...before, { amount_krw: 500 }]);
	});
	it('hides explicit receipt form from superadmin and unsupported mode, rejects unauthorized load', async () => {
		expect(await page('superadmin')).not.toContain('name="requestId"');
		await expect(page('teacher-demo')).rejects.toMatchObject({ status: 403 });
		const data = await load({
			url: new URL('http://localhost/payments'),
			locals: locals('testuser')
		} as Parameters<typeof load>[0]);
		const unsupported = render(Page, {
			props: { data: { ...data, partialReceiptKeys: null } } as never
		}).body;
		expect(unsupported).not.toContain('name="requestId"');
		expect(unsupported).toContain('action="?/markPaid"');
		mode.sqlite = false;
		try {
			expect(await page()).not.toContain('name="requestId"');
		} finally {
			mode.sqlite = true;
		}
	});
});

describe('reload recovery of an uncertain manual receipt', () => {
	function storage() {
		const values = new Map<string, string>();
		return {
			getItem: (k: string) => values.get(k) ?? null,
			setItem: (k: string, v: string) => {
				values.set(k, v);
			},
			removeItem: (k: string) => {
				values.delete(k);
			},
			values
		};
	}
	function newInvoice(id: string) {
		db.prepare(
			"INSERT INTO invoices (id,academy_id,enrollment_id,student_id,amount_krw,status) VALUES (?,'academy-demo','enrollment-1','student-1',10000,'open')"
		).run(id);
	}
	async function reloadData(actor = 'testuser') {
		return await load({
			url: new URL('http://localhost/payments?status=open'),
			locals: locals(actor)
		} as Parameters<typeof load>[0]);
	}
	async function recover(
		record: { id: string; amountKrw: number; requestId: string; scope: string },
		actor = 'testuser'
	) {
		expect(actions.reconcileReceipt, 'read-only recovery action').toBeTypeOf('function');
		const action = actions.reconcileReceipt!;
		return await action({
			request: new Request('http://localhost/payments?/reconcileReceipt', {
				method: 'POST',
				body: new URLSearchParams({
					id: record.id,
					amountKrw: String(record.amountKrw),
					requestId: record.requestId,
					scope: record.scope
				})
			}),
			locals: locals(actor)
		} as Parameters<typeof action>[0]);
	}
	it('recovers a committed final receipt after discarded response and reload, without another write', async () => {
		newInvoice('reload-committed');
		const first = await reloadData();
		const token = key(await page(), 'reload-committed');
		const saved = storage();
		const scope = first!.partialReceiptScope!;
		const record = { id: 'reload-committed', amountKrw: 10000, requestId: token, scope };
		saveReceiptIntent(saved, record);
		const action = actions.markPaid!;
		await action({
			request: new Request('http://localhost/payments?/markPaid', {
				method: 'POST',
				body: receiptIntentBody(record)
			}),
			locals: locals('testuser')
		} as Parameters<typeof action>[0]); // client deliberately discards response
		expect(receipts('reload-committed')).toEqual([{ amount_krw: 10000 }]);
		const after = await reloadData();
		expect(after?.rows.some((r: { id: string }) => r.id === 'reload-committed')).toBe(false);
		expect(first?.partialReceiptScope).toMatch(/^[a-f0-9]{64}$/);
		expect(after?.partialReceiptScope).toBe(first?.partialReceiptScope);
		const restored = readReceiptIntent(saved, after!.partialReceiptScope!)!;
		expect(restored).toEqual(record);
		expect(
			await reconcileReceiptIntent(restored, async (body) => {
				expect(body.toString()).toBe(receiptIntentBody(record).toString());
				return recover(restored);
			})
		).toBe('completed');
		clearReceiptIntent(saved, restored);
		expect(readReceiptIntent(saved, scope)).toBeNull();
		expect(receipts('reload-committed')).toEqual([{ amount_krw: 10000 }]);
	});
	it('recovers a request never committed, retries the identical key, and resolves without duplicate', async () => {
		newInvoice('reload-not-sent');
		const first = await reloadData();
		const token = key(await page(), 'reload-not-sent');
		const saved = storage();
		const record = {
			id: 'reload-not-sent',
			amountKrw: 3000,
			requestId: token,
			scope: first!.partialReceiptScope!
		};
		saveReceiptIntent(saved, record);
		expect(receipts('reload-not-sent')).toEqual([]);
		const after = await reloadData();
		const differentKey = key(await page(), 'reload-not-sent');
		expect(differentKey).not.toBe(token);
		expect(first?.partialReceiptScope).toMatch(/^[a-f0-9]{64}$/);
		expect(after?.partialReceiptScope).toBe(first?.partialReceiptScope);
		const restored = readReceiptIntent(saved, after!.partialReceiptScope!)!;
		expect(restored).toEqual(record);
		expect(await reconcileReceiptIntent(restored, async () => recover(restored))).toBe('not-found');
		expect(readReceiptIntent(saved, record.scope)).toEqual(record);
		expect(() => saveReceiptIntent(saved, { ...record, requestId: differentKey })).toThrow();
		expect(receipts('reload-not-sent')).toEqual([]);
		const action = actions.markPaid!;
		expect(
			await action({
				request: new Request('http://localhost/payments?/markPaid', {
					method: 'POST',
					body: receiptIntentBody(restored)
				}),
				locals: locals('testuser')
			} as Parameters<typeof action>[0])
		).toMatchObject({ success: true });
		expect(await reconcileReceiptIntent(restored, async () => recover(restored))).toBe('completed');
		clearReceiptIntent(saved, restored);
		const fresh = { ...record, requestId: key(await page(), 'reload-not-sent'), amountKrw: 1000 };
		expect(fresh.requestId).not.toBe(record.requestId);
		saveReceiptIntent(saved, fresh);
		expect(readReceiptIntent(saved, record.scope)).toEqual(fresh);
		expect(await post(record.id, String(record.amountKrw), record.requestId)).toMatchObject({
			success: true
		});
		expect(receipts('reload-not-sent')).toEqual([{ amount_krw: 3000 }]);
		expect(
			await action({
				request: new Request('http://localhost/payments?/markPaid', {
					method: 'POST',
					body: receiptIntentBody(fresh)
				}),
				locals: locals('testuser')
			} as Parameters<typeof action>[0])
		).toMatchObject({ success: true });
		expect(await recover(fresh)).toMatchObject({ receiptStatus: 'completed' });
		expect(receipts('reload-not-sent')).toEqual([{ amount_krw: 3000 }, { amount_krw: 1000 }]);
	});

	it('fails closed on scope, corruption, conflicts, changed balance and unknown status', async () => {
		newInvoice('reload-scope');
		const scope = (await reloadData())!.partialReceiptScope!;
		const officeScope = (await reloadData('office-ui'))!.partialReceiptScope!;
		expect(officeScope).not.toBe(scope);
		const record: ReceiptIntent = {
			scope,
			id: 'reload-scope',
			amountKrw: 3000,
			requestId: key(await page(), 'reload-scope')
		};
		const saved = storage();
		saveReceiptIntent(saved, record);
		expect(readReceiptIntent(saved, officeScope)).toBeNull();
		expect(await recover(record, 'office-ui')).toMatchObject({ status: 403 });
		expect(await recover({ ...record, scope: officeScope }, 'office-ui')).toMatchObject({
			status: 403
		});
		expect(await post(record.id, '3000', record.requestId, 'office-ui')).toMatchObject({
			status: 403
		});
		expect(() => saveReceiptIntent(saved, { ...record, scope: officeScope })).toThrow();
		const action = actions.markPaid!;
		expect(
			await action({
				request: new Request('http://localhost/payments?/markPaid', {
					method: 'POST',
					body: receiptIntentBody(record)
				}),
				locals: locals('office-ui')
			} as Parameters<typeof action>[0])
		).toMatchObject({ status: 403 });
		expect(await recover({ ...record, requestId: 'bad key' })).toMatchObject({ status: 400 });
		expect(await recover({ ...record, id: 'foreign-or-absent' })).toMatchObject({ status: 403 });
		expect(receipts(record.id)).toEqual([]);
		expect(
			await reconcileReceiptIntent(record, async () => {
				throw Error('lost lookup response');
			})
		).toBe('unknown');
		expect(readReceiptIntent(saved, scope)).toEqual(record);
		expect(() => clearReceiptIntent(saved, { ...record, amountKrw: 1 })).toThrow();
		expect(await post(record.id, '3000', record.requestId)).toMatchObject({ success: true });
		expect(await recover({ ...record, amountKrw: 2000 })).toMatchObject({
			receiptStatus: 'conflict'
		});
		expect(
			await recover({ ...record, requestId: key(await page(), 'reload-scope'), amountKrw: 8000 })
		).toMatchObject({
			receiptStatus: 'rejected'
		});
		expect(await recover(record)).toMatchObject({ receiptStatus: 'completed' });
		expect(receipts(record.id)).toEqual([{ amount_krw: 3000 }]);
		const storageKey = [...saved.values.keys()][0];
		saved.setItem(storageKey, JSON.stringify({ ...record, scope: officeScope }));
		expect(() => readReceiptIntent(saved, scope)).toThrow();
		expect(() => saveReceiptIntent(saved, record)).toThrow();
	});
});
