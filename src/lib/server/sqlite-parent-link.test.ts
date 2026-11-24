import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ensureSimulationSeed } from '$lib/simulation/sqlite';
import { resolveActiveAcademyContext } from '$lib/server/active-academy';
import { actions } from '../../routes/students/+page.server';
import { load as detail, actions as edits } from '../../routes/students/[id]/edit/+page.server';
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
const dir = mkdtempSync(join(tmpdir(), 'academy-parent-link-'));
const path = join(dir, 'fixture.sqlite');
const original = process.env.SIMULATION_DB_PATH;
let db: DatabaseSync;
const foreign = '507f1f77bcf86cd799439099';
beforeAll(() => {
	process.env.SIMULATION_DB_PATH = path;
	ensureSimulationSeed();
	db = new DatabaseSync(path);
	db.exec(`
 INSERT INTO academies(id,name,status) VALUES ('branch-students','Branch students','active'),('other-students','Other students','active');
 INSERT INTO memberships(user_id,academy_id,role) VALUES ('testuser','branch-students','office'),('teacher-demo','branch-students','teacher'),('parent-kim','branch-students','parent');
 INSERT INTO students(id,academy_id,name,grade,guardian_name,guardian_phone) VALUES
 ('branch-a','branch-students','Branch Alpha','중1','Fixture guardian','01000000000'),
 ('branch-enrolled','branch-students','Branch enrolled',NULL,NULL,NULL),
 ('branch-invoiced','branch-students','Branch invoiced',NULL,NULL,NULL),
 ('branch-lead','branch-students','Branch lead',NULL,NULL,NULL),
 ('${foreign}','other-students','Foreign private','고3','Foreign guardian','01011111111');
 INSERT INTO users(id,name,email) VALUES ('other-parent','Other parent','other@example.test'),('second-parent','Second parent','second@example.test');
 INSERT INTO memberships(user_id,academy_id,role) VALUES ('other-parent','other-students','parent'),('second-parent','branch-students','parent'),('missing-user','branch-students','parent');
 INSERT INTO students(id,academy_id,name) VALUES ('branch-child2','branch-students','Second child'),('branch-revoke','branch-students','Revoke child');
 INSERT INTO courses(id,academy_id,name) VALUES ('branch-course','branch-students','Branch course');
 INSERT INTO enrollments(id,academy_id,student_id,course_id) VALUES ('branch-enrollment','branch-students','branch-enrolled','branch-course');
 INSERT INTO attendance(enrollment_id,session_date,status) VALUES ('branch-enrollment','2026-01-01','present');
 INSERT INTO makeup_sessions(id,enrollment_id,session_date,description) VALUES ('branch-makeup','branch-enrollment','2026-01-02','fixture');
 INSERT INTO invoices(id,academy_id,student_id,amount_krw,status) VALUES ('branch-invoice','branch-students','branch-invoiced',10000,'paid');
 INSERT INTO payments(id,academy_id,invoice_id,amount_krw,paid_at,method,recorded_by_user_id) VALUES ('branch-receipt','branch-students','branch-invoice',10000,'2026-01-01','manual','testuser');
 INSERT INTO leads(id,academy_id,student_name,guardian_name,phone,source,status,student_id,created_at) VALUES ('branch-lead-ref','branch-students','Fixture','Guardian','01000000000','manual','converted','branch-lead','2026-01-01');
 `);
});
afterAll(() => {
	db?.close();
	if (original === undefined) delete process.env.SIMULATION_DB_PATH;
	else process.env.SIMULATION_DB_PATH = original;
	rmSync(dir, { recursive: true, force: true });
});
async function context(academy = 'branch-students', id = 'testuser'): Promise<App.Locals> {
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
async function read(locals: App.Locals, id: string) {
	return detail({
		locals,
		params: { id },
		url: new URL('http://localhost/students/' + id + '/edit')
	} as Parameters<typeof detail>[0]);
}
async function act(locals: App.Locals, name: string, fields: Record<string, string>, id?: string) {
	const event = {
		locals,
		params: { id },
		url: new URL('http://localhost/students'),
		request: new Request('http://localhost/students?/' + name, {
			method: 'POST',
			body: new URLSearchParams(fields)
		})
	};
	if (id === undefined) {
		const action = actions[name]!;
		return action(event as unknown as Parameters<typeof action>[0]);
	}
	const action = edits[name]!;
	return action(event as unknown as Parameters<typeof action>[0]);
}
function row(id: string) {
	return db.prepare('SELECT * FROM students WHERE id=?').get(id);
}

function links() {
	return db
		.prepare(
			'SELECT academy_id,parent_user_id,student_id FROM parent_student_links ORDER BY academy_id,parent_user_id,student_id'
		)
		.all();
}
describe('SQLite persisted parent account linkage', () => {
	it('lists only existing parent identities in the selected academy; never derives relationships from contact', async () => {
		const actor = await context();
		expect(await read(actor, 'branch-a')).toMatchObject({
			parentManagementSupported: true,
			parentInviteSupported: false,
			linkedParents: [],
			candidateParents: [{ parentUserId: 'parent-kim' }, { parentUserId: 'second-parent' }]
		});
		await expect(read(actor, foreign)).rejects.toMatchObject({ status: 404 });
	});
	it('links existing accounts, preserves siblings and memberships, rejects duplicate, and unlinks only exact association', async () => {
		const actor = await context();
		const members = db.prepare('SELECT * FROM memberships ORDER BY academy_id,user_id').all();
		const student = row('branch-a');
		await expect(
			act(actor, 'linkParent', { parentUserId: 'parent-kim' }, 'branch-a')
		).rejects.toMatchObject({ status: 303 });
		await expect(
			act(actor, 'linkParent', { parentUserId: 'parent-kim' }, 'branch-child2')
		).rejects.toMatchObject({ status: 303 });
		expect(await read(actor, 'branch-a')).toMatchObject({
			linkedParents: [{ parentUserId: 'parent-kim' }],
			candidateParents: [{ parentUserId: 'second-parent' }]
		});
		expect(
			await act(actor, 'linkParent', { parentUserId: 'parent-kim' }, 'branch-a')
		).toMatchObject({ status: 400 });
		expect(await act(actor, 'delete', { id: 'branch-a' })).toMatchObject({ status: 400 });
		await expect(
			act(actor, 'unlinkParent', { parentUserId: 'parent-kim' }, 'branch-a')
		).rejects.toMatchObject({ status: 303 });
		expect(
			await act(actor, 'unlinkParent', { parentUserId: 'parent-kim' }, 'branch-a')
		).toMatchObject({ status: 404 });
		expect(links()).toEqual([
			{ academy_id: 'branch-students', parent_user_id: 'parent-kim', student_id: 'branch-child2' }
		]);
		expect(row('branch-a')).toEqual(student);
		expect(db.prepare('SELECT * FROM memberships ORDER BY academy_id,user_id').all()).toEqual(
			members
		);
	});
	it('rejects foreign, missing, non-parent and phantom identities, forged fields and duplicate values', async () => {
		const actor = await context();
		for (const id of ['other-parent', 'missing', 'teacher-demo', 'testuser', 'missing-user']) {
			expect(await act(actor, 'linkParent', { parentUserId: id }, 'branch-a')).toMatchObject({
				status: 400
			});
			expect(await act(actor, 'unlinkParent', { parentUserId: id }, 'branch-a')).toMatchObject({
				status: 404
			});
		}
		for (const id of [foreign, 'missing', 'student-1']) {
			expect(await act(actor, 'linkParent', { parentUserId: 'parent-kim' }, id)).toMatchObject({
				status: 404
			});
			expect(await act(actor, 'unlinkParent', { parentUserId: 'parent-kim' }, id)).toMatchObject({
				status: 404
			});
		}
		expect(
			await act(
				actor,
				'linkParent',
				{ parentUserId: 'parent-kim', academyId: 'other-students' },
				'branch-a'
			)
		).toMatchObject({ status: 400 });
		const body = new URLSearchParams([
			['parentUserId', 'parent-kim'],
			['parentUserId', 'second-parent']
		]);
		const event = {
			locals: actor,
			params: { id: 'branch-a' },
			request: new Request('http://localhost/students?/linkParent', { method: 'POST', body })
		};
		expect(
			await edits.linkParent!(
				event as unknown as Parameters<NonNullable<typeof edits.linkParent>>[0]
			)
		).toMatchObject({ status: 400 });
		expect(links().filter((r) => r.student_id === 'branch-a')).toEqual([]);
	});
	it('denies stale or forged actors and keeps invitation effects closed', async () => {
		for (const id of ['teacher-demo', 'parent-kim']) {
			const actor = await context('branch-students', id);
			actor.academyMembership = { role: 'academy_admin', linkedTeacherId: null };
			expect(
				await act(actor, 'linkParent', { parentUserId: 'second-parent' }, 'branch-a')
			).toMatchObject({ status: 403 });
			expect(
				await act(actor, 'unlinkParent', { parentUserId: 'parent-kim' }, 'branch-child2')
			).toMatchObject({ status: 403 });
		}
		const forged = await context();
		forged.academyMembership = { role: 'academy_admin', linkedTeacherId: null };
		await expect(read(forged, 'branch-a')).rejects.toMatchObject({ status: 403 });
		await expect(read(forged, foreign)).rejects.toMatchObject({ status: 403 });
		expect(
			await act(forged, 'linkParent', { parentUserId: 'second-parent' }, 'branch-a')
		).toMatchObject({ status: 403 });
		const stale = await context();
		db.exec("DELETE FROM memberships WHERE user_id='testuser' AND academy_id='branch-students'");
		try {
			expect(
				await act(stale, 'linkParent', { parentUserId: 'second-parent' }, 'branch-a')
			).toMatchObject({ status: 403 });
			expect(
				await act(stale, 'unlinkParent', { parentUserId: 'parent-kim' }, 'branch-child2')
			).toMatchObject({ status: 403 });
		} finally {
			db.exec(
				"INSERT INTO memberships(user_id,academy_id,role) VALUES ('testuser','branch-students','office')"
			);
		}
		for (const name of ['createParentSmsInvite', 'resendParentSmsInvite']) {
			expect(await act(stale, name, { phone: '01000000000' }, 'branch-a')).toMatchObject({
				status: 403
			});
		}
		expect(db.prepare('SELECT count(*) AS n FROM payments').get()).toEqual({ n: 1 });
	});
	it('revoking and readding membership cannot revive old child links; demo and other membership survive', async () => {
		const actor = await context();
		await expect(
			act(actor, 'linkParent', { parentUserId: 'second-parent' }, 'branch-revoke')
		).rejects.toMatchObject({ status: 303 });
		db.exec(
			"DELETE FROM memberships WHERE user_id='second-parent' AND academy_id='branch-students'"
		);
		db.exec(
			"INSERT INTO memberships(user_id,academy_id,role) VALUES ('second-parent','branch-students','parent')"
		);
		expect(await read(actor, 'branch-revoke')).toMatchObject({ linkedParents: [] });
		await expect(
			act(actor, 'linkParent', { parentUserId: 'second-parent' }, 'branch-revoke')
		).rejects.toMatchObject({ status: 303 });
		db.exec(
			"UPDATE memberships SET role='office' WHERE user_id='second-parent' AND academy_id='branch-students'"
		);
		db.exec(
			"UPDATE memberships SET role='parent' WHERE user_id='second-parent' AND academy_id='branch-students'"
		);
		expect(await read(actor, 'branch-revoke')).toMatchObject({ linkedParents: [] });
		const demo = await context('academy-demo');
		await expect(
			act(demo, 'linkParent', { parentUserId: 'parent-kim' }, 'student-2')
		).rejects.toMatchObject({ status: 303 });
		expect(await read(demo, 'student-2')).toMatchObject({
			linkedParents: [{ parentUserId: 'parent-kim' }]
		});
		expect(await read(actor, 'branch-child2')).toMatchObject({
			linkedParents: [{ parentUserId: 'parent-kim' }]
		});
		db.exec("DELETE FROM memberships WHERE user_id='parent-kim' AND academy_id='branch-students'");
		db.exec(
			"INSERT INTO memberships(user_id,academy_id,role) VALUES ('parent-kim','branch-students','parent')"
		);
		expect(await read(actor, 'branch-child2')).toMatchObject({ linkedParents: [] });
		expect(await read(demo, 'student-2')).toMatchObject({
			linkedParents: [{ parentUserId: 'parent-kim' }]
		});
		await expect(
			act(demo, 'unlinkParent', { parentUserId: 'parent-kim' }, 'student-2')
		).rejects.toMatchObject({ status: 303 });
	});
	it('enforces tenant, role, identity and immutable relationship keys at the database boundary', async () => {
		db.exec('PRAGMA foreign_keys=ON');
		const insert = db.prepare(
			'INSERT INTO parent_student_links(academy_id,parent_user_id,student_id) VALUES (?,?,?)'
		);
		const before = links();
		for (const [parent, student] of [
			['teacher-demo', 'branch-a'],
			['missing-user', 'branch-a'],
			['other-parent', 'branch-a'],
			['parent-kim', foreign]
		]) {
			expect(() => insert.run('branch-students', parent, student)).toThrow();
		}
		expect(links()).toEqual(before);
		const actor = await context();
		await expect(
			act(actor, 'linkParent', { parentUserId: 'parent-kim' }, 'branch-a')
		).rejects.toMatchObject({ status: 303 });
		expect(() =>
			db
				.prepare(
					"UPDATE parent_student_links SET parent_user_id='teacher-demo' WHERE academy_id='branch-students' AND student_id='branch-a'"
				)
				.run()
		).toThrow();
		expect(await read(actor, 'branch-a')).toMatchObject({
			linkedParents: [{ parentUserId: 'parent-kim' }]
		});
		await expect(
			act(actor, 'unlinkParent', { parentUserId: 'parent-kim' }, 'branch-a')
		).rejects.toMatchObject({ status: 303 });
		expect(links()).toEqual(before);
	});
});
