import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { render } from 'svelte/server';
import {
	ensureSimulationSeed,
	simulationCommunicationsData,
	simulationLeadDetail,
	simulationConvertLead
} from '$lib/simulation/sqlite';
import { resolveActiveAcademyContext } from '$lib/server/active-academy';
import { navLinksForRole } from '$lib/server/rbac';
import { load } from '../../routes/communications/+page.server';
import Page from '../../routes/communications/+page.svelte';

const external = vi.hoisted(() =>
	vi.fn(() => {
		throw Error('Mongo forbidden in isolated fixture');
	})
);
vi.mock('$lib/server/simulation-mode', () => ({ isSqliteSimulationMode: () => true }));
vi.mock('$lib/server/db', () => ({ default: external }));
vi.mock('$lib/server/academy-scope', () => ({ withAcademyScope: external }));
vi.mock('$app/paths', () => ({ resolve: (path: string) => path }));
const a = 'r16-a',
	b = 'r16-b',
	empty = 'r16-empty';
const dir = mkdtempSync(join(tmpdir(), 'academy-r16-stats-'));
const prior = process.env.SIMULATION_DB_PATH;
let db: DatabaseSync;
beforeAll(() => {
	process.env.SIMULATION_DB_PATH = join(dir, 'fixture.sqlite');
	ensureSimulationSeed();
	db = new DatabaseSync(process.env.SIMULATION_DB_PATH);
	db.exec(`
	INSERT INTO academies(id,name,status) VALUES ('r16-a','A','active'),('r16-b','B','active'),('r16-empty','Empty','active');
	INSERT INTO users(id,name,email) VALUES ('r16-office','Office','office@example.test'),('r16-p1','Parent 1','r16-private-one@example.test'),('r16-p2','Parent 2','r16-private-two@example.test'),('r16-p3','Unlinked','r16-private-three@example.test'),('r16-orphan','Orphan','orphan@example.test'),('r16-other','Other','other@example.test');
	INSERT INTO memberships(user_id,academy_id,role) VALUES ('testuser','r16-a','academy_admin'),('testuser','r16-b','academy_admin'),('testuser','r16-empty','academy_admin'),('r16-office','r16-a','office'),('r16-p1','r16-a','parent'),('r16-p1','r16-b','parent'),('r16-p2','r16-a','parent'),('r16-p3','r16-a','parent'),('r16-orphan','r16-a','parent'),('r16-other','r16-b','parent'),('teacher-demo','r16-a','teacher'),('superadmin','r16-a','super_admin');
	INSERT INTO academy_flags VALUES ('r16-a',0,1,1),('r16-b',0,1,1);
	INSERT INTO students(id,academy_id,name,guardian_name,guardian_phone) VALUES ('r16-s1','r16-a','Student One','Private guardian','01012345678'),('r16-s2','r16-a','Student Two',NULL,NULL),('r16-s3','r16-a','Unlinked',NULL,NULL),('r16-sb','r16-b','Foreign student',NULL,NULL);
	INSERT INTO parent_student_links VALUES ('r16-a','r16-p1','r16-s1'),('r16-a','r16-p1','r16-s2'),('r16-a','r16-p2','r16-s1'),('r16-b','r16-p1','r16-sb'),('r16-a','r16-orphan','r16-s3');
	`);
	// Inject legacy corruption only in the isolated fixture; production constraints stay intact.
	db.exec(
		"PRAGMA foreign_keys=OFF; INSERT INTO parent_student_links VALUES ('r16-a','r16-p1','r16-sb'),('r16-a','r16-p2','r16-missing'); DELETE FROM users WHERE id='r16-orphan'; PRAGMA foreign_keys=ON;"
	);
	for (const [id, academy, status, studentId] of [
		['r16-new1', a, 'new', null],
		['r16-new2', a, 'new', null],
		['r16-wait', a, 'waitlisted', null],
		['r16-converted', a, 'converted', 'r16-s1'],
		['r16-legacy', a, 'converted', 'r16-sb'],
		['r16-contacted', a, 'contacted', null],
		['r16-closed', a, 'closed', null],
		['r16-bad', a, 'unknown', null],
		['r16-bnew', b, 'new', null],
		['r16-bwait', b, 'waitlisted', null],
		['r16-bconverted', b, 'converted', 'r16-sb']
	] as const)
		db.prepare(
			"INSERT INTO leads(id,academy_id,student_name,guardian_name,phone,source,status,student_id,created_at) VALUES (?,?,?,?,?,'staff',?,?,?)"
		).run(
			id,
			academy,
			'Synthetic lead',
			'Private lead guardian',
			'01087654321',
			status,
			studentId,
			'2026-01-01T00:00:00Z'
		);
});
afterAll(() => {
	db?.close();
	if (prior === undefined) delete process.env.SIMULATION_DB_PATH;
	else process.env.SIMULATION_DB_PATH = prior;
	rmSync(dir, { recursive: true, force: true });
});
async function context(academy = a, id = 'testuser'): Promise<App.Locals> {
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
async function read(locals: App.Locals) {
	const setHeaders = vi.fn();
	const data = await load({ locals, setHeaders } as unknown as Parameters<typeof load>[0]);
	if (!data) throw Error('Missing page data');
	expect(setHeaders).toHaveBeenCalledWith({ 'cache-control': 'private, no-store' });
	return data;
}
const metricsA = {
	parentStudentLinkCount: 3,
	parentMembershipCount: 3,
	studentCount: 3,
	leadNewCount: 2,
	leadWaitlistedCount: 1,
	leadConvertedCount: 2
};
const metricsB = {
	parentStudentLinkCount: 1,
	parentMembershipCount: 2,
	studentCount: 1,
	leadNewCount: 1,
	leadWaitlistedCount: 1,
	leadConvertedCount: 1
};
const zero = {
	parentStudentLinkCount: 0,
	parentMembershipCount: 0,
	studentCount: 0,
	leadNewCount: 0,
	leadWaitlistedCount: 0,
	leadConvertedCount: 0
};
function snapshot() {
	const tables = db
		.prepare(
			"SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name"
		)
		.all() as { name: string }[];
	return tables.map(({ name }) => db.prepare('SELECT * FROM "' + name + '" ORDER BY rowid').all());
}
function html(
	data: Awaited<ReturnType<typeof read>>,
	role: 'academy_admin' | 'office' = 'academy_admin'
) {
	return render(Page, { props: { data: { ...data, navLinks: navLinksForRole(role) } } as never })
		.body.replace(/<!--.*?-->/gs, '')
		.replace(/\s+/g, ' ');
}
describe('C01 selected academy communications statistics', () => {
	it('returns six exact counts for admin and office with invalid parent relations excluded and no contact projection', async () => {
		const before = snapshot();
		for (const id of ['testuser', 'r16-office']) {
			const data = await read(await context(a, id));
			expect(data).toMatchObject({
				...metricsA,
				localTargeting: true,
				communicationsEnabled: true,
				canManageCommunications: true
			});
			const json = JSON.stringify(data);
			for (const sensitive of [
				'r16-private-one@example.test',
				'01012345678',
				'01087654321',
				'Private guardian',
				'Private lead guardian',
				'Foreign student'
			])
				expect(json).not.toContain(sensitive);
		}
		expect(snapshot()).toEqual(before);
	});
	it('isolates other selected academy and zero-data academy', async () => {
		const before = snapshot();
		expect(await read(await context(b))).toMatchObject(metricsB);
		expect(await read(await context(empty))).toMatchObject(zero);
		expect(await read(await context(a))).toMatchObject(metricsA);
		expect(snapshot()).toEqual(before);
	});
	it('renders the existing cards for SQLite with actual counts and retains targeting controls', async () => {
		const data = await read(await context(a, 'r16-office'));
		const body = html(data, 'office');
		for (const heading of [
			'상담·대기 (Lead)',
			'학부모–자녀 연결',
			'학부모 계정(멤버십)',
			'학생 수'
		])
			expect(body).toContain(heading);
		expect(body).toMatch(/신규 2 · 대기 1 · 전환 2/);
		expect(body).toContain('name="target"');
		expect(body).toContain('name="scopeVersion"');
		expect(body).not.toContain('01012345678');
		expect(html(await read(await context(empty)))).toMatch(/신규 0 · 대기 0 · 전환 0/);
	});
	it('reflects actual conversion of a waitlisted lead without conflating converted with enrollment', async () => {
		const detail = simulationLeadDetail('testuser', a, 'r16-wait');
		if (detail.status !== 'ok' || !detail.conversionScope)
			throw Error('Fixture conversion scope missing');
		const result = simulationConvertLead('testuser', a, 'r16-wait', detail.conversionScope);
		if (result.status !== 'ok') throw Error('Fixture conversion failed: ' + result.status);
		try {
			expect(await read(await context(a))).toMatchObject({
				...metricsA,
				studentCount: 4,
				leadWaitlistedCount: 0,
				leadConvertedCount: 3
			});
			expect(await read(await context(b))).toMatchObject(metricsB);
		} finally {
			db.prepare(
				"UPDATE leads SET status='waitlisted',student_id=NULL,converted_at=NULL WHERE id='r16-wait'"
			).run();
			db.prepare('DELETE FROM students WHERE id=?').run(result.studentId);
		}
		expect(await read(await context(a))).toMatchObject(metricsA);
	});
	it('suppresses every count and existing cards when the communications flag is OFF, without changing other academy', async () => {
		db.exec("UPDATE academy_flags SET communications_enabled=0 WHERE academy_id='r16-a'");
		try {
			const before = snapshot(),
				data = await read(await context());
			expect(data).toMatchObject({
				...zero,
				communicationsEnabled: false,
				canManageCommunications: false,
				targetOptions: [],
				announcements: []
			});
			expect(
				simulationCommunicationsData({
					userId: 'testuser',
					academyId: a,
					role: 'academy_admin',
					linkedTeacherId: null
				})
			).toMatchObject(zero);
			const body = html(data);
			expect(body).toContain('비활성화');
			expect(body).not.toContain('학부모–자녀 연결');
			expect(body).not.toContain('상담·대기 (Lead)');
			expect(body).not.toContain('name="target"');
			expect(await read(await context(b))).toMatchObject(metricsB);
			expect(snapshot()).toEqual(before);
		} finally {
			db.exec("UPDATE academy_flags SET communications_enabled=1 WHERE academy_id='r16-a'");
		}
	});
	it('reflects removal of parent authority without removing students or counting orphan links', async () => {
		const before = await read(await context(a));
		expect(before).toMatchObject(metricsA);
		db.exec("UPDATE memberships SET role='office' WHERE academy_id='r16-a' AND user_id='r16-p2'");
		try {
			const snapshotBeforeRead = snapshot();
			// Membership changes remove existing links through the established SQLite trigger.
			expect(await read(await context(a))).toMatchObject({
				...metricsA,
				parentStudentLinkCount: 2,
				parentMembershipCount: 2
			});
			expect(await read(await context(b))).toMatchObject(metricsB);
			expect(snapshot()).toEqual(snapshotBeforeRead);
		} finally {
			db.exec("UPDATE memberships SET role='parent' WHERE academy_id='r16-a' AND user_id='r16-p2'");
			db.exec(
				"PRAGMA foreign_keys=OFF; INSERT INTO parent_student_links VALUES ('r16-a','r16-p2','r16-s1'),('r16-a','r16-p2','r16-missing'); PRAGMA foreign_keys=ON;"
			);
		}
		expect(await read(await context(a))).toMatchObject(metricsA);
	});

	it('rejects unauthorized, missing, forged and revoked actor without exposing statistics', async () => {
		for (const id of ['teacher-demo', 'superadmin', 'r16-p1'])
			await expect(read(await context(a, id))).rejects.toMatchObject({ status: 403 });
		const actor = await context(a, 'r16-office');
		for (const locals of [
			{ ...actor, simulationAcademyId: undefined },
			{ ...actor, simulationAcademyId: b },
			{ ...actor, academyMembership: { role: 'academy_admin' as const, linkedTeacherId: null } }
		])
			await expect(read(locals)).rejects.toMatchObject({ status: 403 });
		db.exec("DELETE FROM memberships WHERE academy_id='r16-a' AND user_id='r16-office'");
		try {
			const before = snapshot();
			await expect(read(actor)).rejects.toMatchObject({ status: 403 });
			expect(
				simulationCommunicationsData({
					userId: 'r16-office',
					academyId: a,
					role: 'office',
					linkedTeacherId: null
				})
			).toBeNull();
			expect(snapshot()).toEqual(before);
		} finally {
			db.exec(
				"INSERT INTO memberships(user_id,academy_id,role) VALUES ('r16-office','r16-a','office')"
			);
		}
		expect(external).not.toHaveBeenCalled();
	});
});
