import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ensureSimulationSeed } from '$lib/simulation/sqlite';
import { resolveActiveAcademyContext, simulationRouteAllowed } from '$lib/server/active-academy';
import { load } from '../../routes/p/+page.server';
import { load as receiptLoad } from '../../routes/p/receipt/[id]/+page.server';
import PortalPage from '../../routes/p/+page.svelte';
import ReceiptPage from '../../routes/p/receipt/[id]/+page.svelte';
import { render } from 'svelte/server';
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
const dir = mkdtempSync(join(tmpdir(), 'academy-parent-receipt-'));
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
	const tables = db
		.prepare(
			"SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name"
		)
		.all() as { name: string }[];
	return tables.map(({ name }) => [
		name,
		db.prepare('SELECT * FROM "' + name.replaceAll('"', '""') + '" ORDER BY rowid').all()
	]);
}
async function receipt(locals: App.Locals, id: string, query = '') {
	const headers = vi.fn();
	const data = await receiptLoad({
		locals,
		params: { id },
		url: new URL('http://localhost/p/receipt/' + encodeURIComponent(id) + query),
		setHeaders: headers
	} as unknown as Parameters<typeof receiptLoad>[0]);
	return { data, headers };
}
describe('SQLite parent recorded-payment receipt view', () => {
	it('enables only the exact parent receipt route and links from scoped history', async () => {
		expect(simulationRouteAllowed('portal-a', 'parent', '/p/receipt/[id]')).toBe(true);
		expect(simulationRouteAllowed('academy-demo', 'office', '/p/receipt/[id]')).toBe(false);
		expect(simulationRouteAllowed('portal-a', 'parent', '/p/receipt/[id]/other')).toBe(false);
		const portal = await read(await context());
		expect(portal).toMatchObject({
			receiptPrintSupported: true,
			receiptPrintViaRoute: true
		});
		const html = render(PortalPage, { props: { data: portal as never } }).body;
		expect(html).toContain('/p/receipt/pa1');
		expect(html).toContain('/p/receipt/pa2');
		expect(html).not.toMatch(/\/p\/receipt\/(?:pa3|pb1|bad-payment)/);
	});
	it('renders individual partial and full records, fresh print request, no unrelated or invented fields', async () => {
		db.exec(
			"INSERT INTO payments VALUES ('pa1-second','portal-a','ia1',1500,'2026-01-02T02:00:00.000Z','bank_import','testuser')"
		);
		const before = snapshot();
		const a = await context();
		const { data, headers } = await receipt(
			a,
			'pa1',
			'?print=1&amountKrw=99999&studentId=a3&academyId=portal-b'
		);
		expect(data).toMatchObject({
			academyDisplayName: 'Portal A',
			printRequested: true,
			receipt: {
				id: 'pa1',
				studentName: 'Alpha',
				courseName: 'A course',
				description: '수강료',
				amountKrw: 2500,
				method: 'manual',
				paidAtLabel: new Intl.DateTimeFormat('ko-KR', {
					timeZone: 'Asia/Seoul',
					year: 'numeric',
					month: '2-digit',
					day: '2-digit',
					hour: '2-digit',
					minute: '2-digit',
					hour12: false
				}).format(new Date('2026-01-02T01:00:00.000Z'))
			}
		});
		expect(headers).toHaveBeenCalledWith({ 'cache-control': 'private, no-store' });
		const html = render(ReceiptPage, { props: { data: data as never } }).body;
		expect(html).toContain('2,500');
		expect(html).toContain('Alpha');
		expect(html).toContain('A course');
		expect(html).toContain('수기 등록');
		expect(html).toContain('시뮬레이션');
		expect(html).toContain('인쇄');
		expect(html).toContain('action="/p/receipt/pa1"');
		expect(html).toContain('name="print"');
		expect(html).toContain('data-sveltekit-reload');
		expect(html).not.toMatch(/99999|4,000|6,000|10,000|Unlinked|Foreign|testuser|01000000000/);
		expect((await receipt(a, 'pa1-second')).data).toMatchObject({
			printRequested: false,
			receipt: { amountKrw: 1500, method: 'bank_import' }
		});
		expect((await receipt(a, 'pa2')).data).toMatchObject({
			receipt: { amountKrw: 20000, studentName: 'Beta' }
		});
		expect(snapshot()).toEqual(before);
	});
	it('denies unknown, unlinked, cross-tenant and inconsistent payment chains without writes', async () => {
		const a = await context(),
			other = await context('portal-a', 'portal-other'),
			b = await context('portal-b');
		const before = snapshot();
		for (const id of ['pa3', 'pb1', 'bad-payment-tenant', 'bad-payment-invoice', 'missing'])
			await expect(receipt(a, id)).rejects.toMatchObject({ status: 404 });
		await expect(receipt(other, 'pa1')).rejects.toMatchObject({ status: 404 });
		await expect(receipt(b, 'pa1')).rejects.toMatchObject({ status: 404 });
		expect((await receipt(other, 'pa3')).data).toMatchObject({
			receipt: { studentName: 'Unlinked', amountKrw: 1000 }
		});
		expect((await receipt(b, 'pb1')).data).toMatchObject({
			receipt: { studentName: 'Foreign', amountKrw: 1000 }
		});
		await expect(receipt({ ...a, user: null }, 'pa1')).rejects.toMatchObject({ status: 401 });
		await expect(receipt(await context('portal-a', 'testuser'), 'pa1')).rejects.toMatchObject({
			status: 403
		});
		await expect(receipt({ ...a, simulationAcademyId: null }, 'pa1')).rejects.toMatchObject({
			status: 403
		});
		expect(snapshot()).toEqual(before);
	});
	it('projects saved descriptions only through the existing linked invoice and receipt scope', async () => {
		db.exec(`UPDATE invoices SET description='12월 교재비 <기록>' WHERE id='ia1';
			UPDATE invoices SET description='완납 교재비' WHERE id='ia2';
			UPDATE invoices SET description='UNLINKED_DESCRIPTION' WHERE id='ia3';
			UPDATE invoices SET description='FOREIGN_DESCRIPTION' WHERE id='ib1';
			UPDATE invoices SET description='CORRUPT_DESCRIPTION' WHERE id LIKE 'bad-%';`);
		try {
			const before = snapshot();
			const a = await context();
			const portal = await read(a);
			expect(portal).toMatchObject({
				openInvoiceLines: [{ id: 'ia1', description: '12월 교재비 <기록>', amountKrw: 6000 }],
				paymentHistory: expect.arrayContaining([
					expect.objectContaining({
						id: 'pa1',
						description: '12월 교재비 <기록>',
						amountKrw: 2500
					}),
					expect.objectContaining({
						id: 'pa1-second',
						description: '12월 교재비 <기록>',
						amountKrw: 1500
					}),
					expect.objectContaining({ id: 'pa2', description: '완납 교재비', amountKrw: 20000 })
				])
			});
			expect(JSON.stringify(portal)).not.toMatch(
				/UNLINKED_DESCRIPTION|FOREIGN_DESCRIPTION|CORRUPT_DESCRIPTION/
			);
			const { data } = await receipt(a, 'pa1');
			expect(data).toMatchObject({
				receipt: { description: '12월 교재비 <기록>', amountKrw: 2500 }
			});
			const html = render(ReceiptPage, { props: { data: data as never } }).body;
			expect(html).toContain('12월 교재비 &lt;기록');
			expect(html).not.toContain('<기록>');
			expect((await receipt(await context('portal-b'), 'pb1')).data).toMatchObject({
				receipt: { description: 'FOREIGN_DESCRIPTION' }
			});
			await expect(receipt(a, 'pb1')).rejects.toMatchObject({ status: 404 });
			expect(snapshot()).toEqual(before);
		} finally {
			db.exec("UPDATE invoices SET description='수강료'");
		}
	});
	it('revalidates flags, membership and links, rejects corrupt payment values on direct request', async () => {
		const a = await context();
		db.exec(
			"INSERT INTO payments VALUES ('invalid-date','portal-a','ia1',100,'not-date','manual','testuser'),('invalid-method','portal-a','ia1',100,'2026-01-02T01:00:00.000Z','unknown','testuser'),('invalid-amount','portal-a','ia1',-1,'2026-01-02T01:00:00.000Z','manual','testuser'),('invalid-fraction','portal-a','ia1',1.5,'2026-01-02T01:00:00.000Z','manual','testuser'),('invalid-calendar','portal-a','ia1',100,'2026-02-30T01:00:00.000Z','manual','testuser'),('invalid-zone','portal-a','ia1',100,'2026-01-02T01:00:00','manual','testuser')"
		);
		for (const id of [
			'invalid-date',
			'invalid-method',
			'invalid-amount',
			'invalid-fraction',
			'invalid-calendar',
			'invalid-zone'
		])
			await expect(receipt(a, id)).rejects.toMatchObject({ status: 404 });
		const corrupted = await read(a);
		expect(JSON.stringify(corrupted)).not.toMatch(/invalid-calendar|invalid-zone|invalid-fraction/);
		db.exec("INSERT INTO academy_flags VALUES ('portal-a',0,0,1)");
		await expect(receipt(a, 'pa1', '?print=1')).rejects.toMatchObject({ status: 403 });
		db.exec("UPDATE academy_flags SET parent_portal_enabled=2 WHERE academy_id='portal-a'");
		await expect(receipt(a, 'pa1')).rejects.toMatchObject({ status: 403 });
		db.exec(
			"UPDATE academy_flags SET parent_portal_enabled=1,communications_enabled=0 WHERE academy_id='portal-a'"
		);
		expect((await receipt(a, 'pa1')).data).toMatchObject({ receipt: { id: 'pa1' } });
		db.exec(
			"DELETE FROM parent_student_links WHERE academy_id='portal-a' AND parent_user_id='parent-kim' AND student_id='a1'"
		);
		await expect(receipt(a, 'pa1', '?print=1')).rejects.toMatchObject({ status: 404 });
		db.exec(
			"UPDATE memberships SET role='office' WHERE user_id='parent-kim' AND academy_id='portal-a'"
		);
		await expect(receipt(a, 'pa2')).rejects.toMatchObject({ status: 403 });
		db.exec("DELETE FROM memberships WHERE user_id='parent-kim' AND academy_id='portal-a'");
		await expect(receipt(a, 'pa2')).rejects.toMatchObject({ status: 403 });
	});
});
