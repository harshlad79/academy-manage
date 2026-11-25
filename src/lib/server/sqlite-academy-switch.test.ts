import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import * as sim from '$lib/simulation/sqlite';
import { handle } from '../../hooks.server';
import { load as settingsLoad } from '../../routes/settings/members/+page.server';
import { ACTIVE_ACADEMY_COOKIE, resolveActiveAcademyContext } from '$lib/server/active-academy';
import { actions as rootActions, load as dashboardLoad } from '../../routes/+page.server';
import { load as layoutLoad } from '../../routes/+layout.server';
import { actions, load } from '../../routes/payments/+page.server';
import {
	saveReceiptIntent,
	readReceiptIntent,
	receiptIntentBody
} from '$lib/manual-receipt-recovery';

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
vi.mock('$lib/server/auth', () => ({
	isMockAuthMode: () => true,
	getAuth: () => ({
		api: {
			getSession: async () => ({
				user: { id: 'testuser', name: 'Fixture', email: 'fixture@example.test' },
				session: null
			})
		}
	})
}));

const dir = mkdtempSync(join(tmpdir(), 'academy-switch-'));
const path = join(dir, 'test.sqlite');
const prior = process.env.SIMULATION_DB_PATH;
let db: DatabaseSync;
beforeAll(() => {
	process.env.SIMULATION_DB_PATH = path;
	sim.ensureSimulationSeed();
	db = new DatabaseSync(path);
	db.exec(`
		INSERT INTO academies(id,name,status) VALUES ('academy-branch','Branch fixture','active'),('academy-other','Other fixture','active'),('academy-inactive','Inactive fixture','inactive');
		INSERT INTO memberships(user_id,academy_id,role) VALUES ('testuser','academy-branch','office'),('testuser','academy-inactive','academy_admin');
		INSERT INTO students(id,academy_id,name) VALUES ('branch-student','academy-branch','Branch student');
		INSERT INTO courses(id,academy_id,name) VALUES ('branch-course','academy-branch','Branch course');
		INSERT INTO enrollments(id,academy_id,student_id,course_id) VALUES ('branch-enrollment','academy-branch','branch-student','branch-course');
		INSERT INTO invoices(id,academy_id,enrollment_id,student_id,amount_krw,status) VALUES ('branch-invoice','academy-branch','branch-enrollment','branch-student',10000,'open');
	`);
});
afterAll(() => {
	db?.close();
	if (prior === undefined) delete process.env.SIMULATION_DB_PATH;
	else process.env.SIMULATION_DB_PATH = prior;
	rmSync(dir, { recursive: true, force: true });
});
const user = {
	id: 'testuser',
	name: 'Fixture',
	email: 'fixture@example.test',
	emailVerified: true,
	createdAt: new Date(0),
	updatedAt: new Date(0)
};
async function context(cookie?: string, id = 'testuser'): Promise<App.Locals> {
	const ctx = await resolveActiveAcademyContext(id, cookie);
	return {
		user: { ...user, id },
		session: null,
		academyMembership: ctx?.membership ?? null,
		activeAcademyId: ctx?.academyId,
		simulationAcademyId: ctx?.simulationAcademyId ?? null,
		academyOperationalStatus: ctx?.academyOperationalStatus
	};
}
async function switchTo(id: string, locals: App.Locals) {
	const set = vi.fn();
	const action = rootActions.setActiveAcademy!;
	const event = {
		request: new Request('http://localhost/?/setActiveAcademy', {
			method: 'POST',
			body: new URLSearchParams({ academyId: id })
		}),
		cookies: { set },
		locals,
		url: new URL('http://localhost/')
	};
	return { run: () => action(event as unknown as Parameters<typeof action>[0]), set };
}
async function layout(locals: App.Locals) {
	return layoutLoad({ locals, url: new URL('http://localhost/') } as Parameters<
		typeof layoutLoad
	>[0]);
}
async function payments(locals: App.Locals) {
	return load({ locals, url: new URL('http://localhost/payments') } as Parameters<typeof load>[0]);
}
async function pay(locals: App.Locals, id: string, amount: string, key: string, scope: string) {
	const action = actions.markPaid!;
	return action({
		locals,
		request: new Request('http://localhost/payments?/markPaid', {
			method: 'POST',
			body: new URLSearchParams({ id, amountKrw: amount, requestId: key, scope })
		})
	} as Parameters<typeof action>[0]);
}
describe('SQLite selected academy session', () => {
	it('lists only available memberships, explicitly switches and derives selected role and data', async () => {
		const first = await context('academy-demo');
		const menu = await layout(first);
		expect(menu?.academySwitcher).toMatchObject({
			currentId: 'academy-demo',
			items: expect.arrayContaining([
				{ id: 'academy-branch', name: 'Branch fixture', status: 'active' },
				{ id: 'academy-demo', name: '시뮬레이션 학원', status: 'active' }
			])
		});
		expect(menu?.academySwitcher?.items).toHaveLength(2);
		const change = await switchTo('academy-branch', first);
		await expect(change.run()).rejects.toMatchObject({ status: 303 });
		expect(change.set).toHaveBeenCalledWith(
			ACTIVE_ACADEMY_COOKIE,
			'academy-branch',
			expect.objectContaining({ httpOnly: true, sameSite: 'lax', path: '/' })
		);
		const branch = await context('academy-branch');
		expect(branch.simulationAcademyId).toBe('academy-branch');
		expect(branch.academyMembership?.role).toBe('office');
		expect((await layout(branch))?.academySwitcher?.currentId).toBe('academy-branch');
		expect((await payments(branch))?.rows.map((r: { id: string }) => r.id)).toEqual([
			'branch-invoice'
		]);
		expect(
			await dashboardLoad({ locals: branch } as Parameters<typeof dashboardLoad>[0])
		).toMatchObject({ openInvoiceTotalKrw: 10000 });
	});
	it('denies unknown, nonmember, inactive and revoked selection without changing the cookie', async () => {
		const current = await context('academy-demo');
		for (const id of ['academy-other', 'unknown', 'academy-inactive']) {
			const change = await switchTo(id, current);
			expect(await change.run()).toMatchObject({ status: 403 });
			expect(change.set).not.toHaveBeenCalled();
		}
		expect((await context('academy-other')).academyMembership).toBeNull();
		const stale = await context('academy-branch');
		db.exec("DELETE FROM memberships WHERE user_id='testuser' AND academy_id='academy-branch'");
		try {
			expect((await context('academy-branch')).academyMembership).toBeNull();
			await expect(payments(stale)).rejects.toMatchObject({ status: 403 });
		} finally {
			db.exec(
				"INSERT INTO memberships(user_id,academy_id,role) VALUES ('testuser','academy-branch','office')"
			);
		}
	});
	it('keeps uncertain receipt scoped, denies old key after switching and reconciles after switching back', async () => {
		const first = await context('academy-demo');
		const a = await payments(first);
		const intent = {
			scope: a!.partialReceiptScope!,
			id: 'invoice-1',
			amountKrw: 3000,
			requestId: a!.partialReceiptKeys!['invoice-1']
		};
		const values = new Map<string, string>();
		const store = {
			getItem: (k: string) => values.get(k) ?? null,
			setItem: (k: string, v: string) => {
				values.set(k, v);
			},
			removeItem: (k: string) => {
				values.delete(k);
			}
		};
		saveReceiptIntent(store, intent);
		const branch = await context('academy-branch');
		const b = await payments(branch);
		expect(b?.partialReceiptScope).not.toBe(intent.scope);
		expect(readReceiptIntent(store, b!.partialReceiptScope!)).toBeNull();
		expect(await pay(branch, intent.id, '3000', intent.requestId, intent.scope)).toMatchObject({
			status: 403
		});
		expect(
			await pay(
				branch,
				'branch-invoice',
				'2000',
				b!.partialReceiptKeys!['branch-invoice'],
				b!.partialReceiptScope!
			)
		).toMatchObject({ success: true });
		const action = actions.reconcileReceipt!;
		const recover = (locals: App.Locals) =>
			action({
				locals,
				request: new Request('http://localhost/payments?/reconcileReceipt', {
					method: 'POST',
					body: receiptIntentBody(intent)
				})
			} as Parameters<typeof action>[0]);
		expect(await recover(branch)).toMatchObject({ status: 403 });
		expect(readReceiptIntent(store, intent.scope)).toEqual(intent);
		expect(await recover(await context('academy-demo'))).toMatchObject({
			receiptStatus: 'not-found'
		});
		expect(db.prepare('SELECT academy_id,amount_krw FROM payments').all()).toEqual([
			{ academy_id: 'academy-branch', amount_krw: 2000 }
		]);
	});

	it('enforces the actual request boundary before resolving unscoped routes or stale cookies', async () => {
		async function request(route: string, cookie: string | undefined, method = 'GET') {
			const locals: App.Locals = { user: null, session: null, academyMembership: null };
			const resolve = vi.fn(async () => new Response('fixture'));
			const event = {
				locals,
				cookies: { get: () => cookie },
				route: { id: route },
				request: new Request('http://localhost' + route, { method }),
				url: new URL('http://localhost' + route)
			};
			const run = () => handle({ event, resolve } as unknown as Parameters<typeof handle>[0]);
			return { run, resolve, locals };
		}
		for (const route of [
			'/students/[id]',
			'/teachers/[id]',
			'/courses/[id]',
			'/enrollments/[id]',
			'/attendance/[id]',
			'/settings/members',
			'/p',
			'/platform/academies'
		]) {
			const attempt = await request(route, 'academy-branch', 'POST');
			await expect(attempt.run()).rejects.toMatchObject({ status: 403 });
			expect(attempt.resolve).not.toHaveBeenCalled();
		}
		for (const route of [
			'/students',
			'/students/[id]/edit',
			'/teachers',
			'/teachers/[id]/edit',
			'/courses',
			'/courses/[id]/edit',
			'/enrollments'
		]) {
			const student = await request(route, 'academy-branch');
			expect((await student.run()).status).toBe(200);
			expect(student.locals.simulationAcademyId).toBe('academy-branch');
		}
		const allowed = await request('/payments', 'academy-branch');
		expect((await allowed.run()).status).toBe(200);
		expect(allowed.locals.simulationAcademyId).toBe('academy-branch');
		expect(allowed.locals.academyMembership?.role).toBe('office');
		const stale = await request('/payments', 'academy-other');
		await expect(stale.run()).rejects.toMatchObject({ status: 403 });
		expect(stale.locals.simulationAcademyId).toBeNull();
		expect(stale.resolve).not.toHaveBeenCalled();
		const recovery = await request('/', 'academy-other');
		expect((await recovery.run()).status).toBe(200);
		expect((await layout(recovery.locals))?.academySwitcher?.currentId).toBe('');
		const legacy = await request('/students', undefined);
		expect((await legacy.run()).status).toBe(200);
		expect(legacy.locals.simulationAcademyId).toBe('academy-demo');
	});
	it('preserves demo settings, single membership and trial policy, without restoring a revoked superadmin', async () => {
		const demo = await context('academy-demo');
		expect(demo.activeAcademyId).toBeUndefined();
		expect(
			await settingsLoad({
				locals: demo,
				url: new URL('http://localhost/settings/members')
			} as Parameters<typeof settingsLoad>[0])
		).toMatchObject({ inviteRoles: ['office', 'teacher', 'parent'], localReadOnly: false });
		const teacher = await context(undefined, 'teacher-demo');
		expect(teacher.simulationAcademyId).toBe('academy-demo');
		expect((await layout(teacher))?.academySwitcher).toBeNull();
		db.exec("UPDATE academies SET status='trial',trial_ends_at=NULL WHERE id='academy-branch'");
		try {
			expect((await context('academy-branch')).academyOperationalStatus).toBe('active');
			db.exec(
				"UPDATE academies SET trial_ends_at='2000-01-01T00:00:00.000Z' WHERE id='academy-branch'"
			);
			expect((await context('academy-branch')).academyMembership).toBeNull();
		} finally {
			db.exec("UPDATE academies SET status='active',trial_ends_at=NULL WHERE id='academy-branch'");
		}
		db.exec("DELETE FROM memberships WHERE user_id='superadmin' AND academy_id='academy-demo'");
		try {
			expect((await context('academy-demo', 'superadmin')).academyMembership).toBeNull();
			expect(
				db.prepare("SELECT count(*) AS n FROM memberships WHERE user_id='superadmin'").get()
			).toEqual({ n: 0 });
		} finally {
			db.exec(
				"INSERT INTO memberships(user_id,academy_id,role) VALUES ('superadmin','academy-demo','super_admin')"
			);
		}
	});
});
