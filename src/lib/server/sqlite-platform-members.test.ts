import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ensureSimulationSeed } from '$lib/simulation/sqlite';
import { resolveActiveAcademyContext } from '$lib/server/active-academy';
import { actions } from '../../routes/platform/academies/[academyId]/members/+page.server';

const mocks = vi.hoisted(() => ({ connect: vi.fn(), liveUser: vi.fn() }));
vi.mock('$lib/server/simulation-mode', () => ({ isSqliteSimulationMode: () => true }));
vi.mock('$lib/server/db', () => ({ default: mocks.connect }));
vi.mock('$lib/server/auth', () => ({
	isMockAuthMode: () => true,
	liveBetterAuthUserExists: mocks.liveUser
}));

const dir = mkdtempSync(join(tmpdir(), 'academy-r11-members-'));
const path = join(dir, 'fixture.sqlite'),
	prior = process.env.SIMULATION_DB_PATH;
const demo = 'academy-demo',
	target = 'r11-a',
	other = 'r11-b';
const route = '/platform/academies/' + target + '/members';
const url = new URL('http://localhost' + route);
const names = ['addMember', 'removeMember', 'updateLinkedTeacher'] as const;
type Mutation = (typeof names)[number];
let db: DatabaseSync;
beforeAll(() => {
	process.env.SIMULATION_DB_PATH = path;
	ensureSimulationSeed();
	db = new DatabaseSync(path);
	db.exec(`
	INSERT INTO academies(id,name,status) VALUES ('r11-a','Fixture A','inactive'),('r11-b','Fixture B','active');
	INSERT INTO users(id,name,email) VALUES ('r11-actor','Actor','actor@example.test'),('r11-office','Office','office@example.test'),('r11-new','Existing identity','new@example.test'),('r11-teacher','Teacher','teacher@example.test'),('r11-parent','Parent','parent@example.test'),('r11-admin','Admin','admin@example.test');
	INSERT INTO teachers(id,academy_id,name) VALUES ('r11-local','r11-a','Local'),('r11-unused','r11-a','Unused'),('r11-foreign','r11-b','Foreign');
	INSERT INTO students(id,academy_id,name) VALUES ('r11-student-a','r11-a','Student A'),('r11-student-b','r11-b','Student B');
	INSERT INTO memberships(user_id,academy_id,role) VALUES ('r11-actor','academy-demo','super_admin'),('r11-actor','r11-b','super_admin'),('r11-office','academy-demo','office'),('r11-parent','r11-b','parent');
	INSERT INTO parent_student_links VALUES ('r11-b','r11-parent','r11-student-b');
	`);
});
afterAll(() => {
	db?.close();
	if (prior === undefined) delete process.env.SIMULATION_DB_PATH;
	else process.env.SIMULATION_DB_PATH = prior;
	rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => {
	vi.resetAllMocks();
	for (const fn of Object.values(mocks))
		fn.mockImplementation(() => {
			throw Error('External provider forbidden in fixture');
		});
	db.exec(`
	DELETE FROM parent_student_links WHERE academy_id='r11-a';
	DELETE FROM memberships WHERE academy_id='r11-a';
	UPDATE memberships SET role='super_admin' WHERE academy_id='academy-demo' AND user_id='r11-actor';
	INSERT INTO memberships(user_id,academy_id,role,linked_teacher_id) VALUES ('r11-admin','r11-a','super_admin',NULL),('r11-teacher','r11-a','teacher','r11-local'),('r11-parent','r11-a','parent',NULL);
	INSERT INTO parent_student_links VALUES ('r11-a','r11-parent','r11-student-a');
	`);
});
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
function noExternal() {
	for (const fn of Object.values(mocks)) expect(fn).not.toHaveBeenCalled();
}
async function context(id = 'r11-actor', selected = demo): Promise<App.Locals> {
	const ctx = await resolveActiveAcademyContext(id, selected);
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
const fields: Record<Mutation, Record<string, string>> = {
	addMember: { userId: 'r11-new', role: 'office' },
	removeMember: { userId: 'r11-parent', role: 'parent' },
	updateLinkedTeacher: { userId: 'r11-teacher', linkedTeacherId: 'r11-unused' }
};
async function submit(
	name: Mutation,
	locals: App.Locals,
	body: Record<string, string> | URLSearchParams | FormData | Request = fields[name],
	academyId = target
) {
	const action = actions[name]!;
	const request =
		body instanceof Request
			? body
			: new Request(url, {
					method: 'POST',
					body:
						body instanceof FormData || body instanceof URLSearchParams
							? body
							: new URLSearchParams(body)
				});
	return action({ locals, params: { academyId }, url, request } as Parameters<typeof action>[0]);
}
describe('R11 existing platform membership mutations', () => {
	it.each(names)('%s denies forged local authority', async (name) => {
		const actor = await context(),
			office = await context('r11-office'),
			before = snapshot();
		expect(
			await submit(name, { ...office, academyMembership: actor.academyMembership })
		).toMatchObject({ status: 403 });
		expect(snapshot()).toEqual(before);
		noExternal();
	});
	it.each(names)('%s denies stale authority after form parse', async (name) => {
		const actor = await context(),
			request = new Request(url, { method: 'POST', body: new URLSearchParams(fields[name]) });
		const parse = request.formData.bind(request);
		vi.spyOn(request, 'formData').mockImplementation(async () => {
			const fd = await parse();
			db.exec(
				"UPDATE memberships SET role='office' WHERE user_id='r11-actor' AND academy_id='academy-demo'"
			);
			return fd;
		});
		const before = snapshot();
		expect(await submit(name, actor, request)).toMatchObject({ status: 403 });
		expect(snapshot().memberships.filter((r) => r.user_id !== 'r11-actor')).toEqual(
			before.memberships.filter((r) => r.user_id !== 'r11-actor')
		);
		expect(snapshot().parent_student_links).toEqual(before.parent_student_links);
		noExternal();
	});
	it.each(names)('%s rejects non-demo selection', async (name) => {
		const before = snapshot();
		expect(await submit(name, await context('r11-actor', other))).toMatchObject({ status: 403 });
		expect(snapshot()).toEqual(before);
		noExternal();
	});
	it.each(names)('%s rejects duplicate form identity', async (name) => {
		const before = snapshot();
		const form = new URLSearchParams(fields[name]);
		form.append('userId', 'r11-admin');
		expect(await submit(name, await context(), form)).toMatchObject({ status: 400 });
		expect(snapshot()).toEqual(before);
		noExternal();
	});
	it('does not create membership for nonexistent user', async () => {
		const before = snapshot();
		expect(
			await submit('addMember', await context(), { userId: 'r11-nonexistent', role: 'office' })
		).toMatchObject({ status: 400 });
		expect(snapshot()).toEqual(before);
		noExternal();
	});
	it('orphan super_admin cannot count as remaining actual admin', async () => {
		db.exec(
			"INSERT INTO memberships(user_id,academy_id,role) VALUES ('r11-ghost','r11-a','super_admin')"
		);
		const before = snapshot();
		expect(
			await submit('removeMember', await context(), { userId: 'r11-admin', role: 'office' })
		).toMatchObject({ status: 400 });
		expect(snapshot()).toEqual(before);
		noExternal();
	});
	it('cannot attach a teacher profile to orphan identity', async () => {
		db.exec(
			"INSERT INTO memberships(user_id,academy_id,role) VALUES ('r11-ghost','r11-a','teacher')"
		);
		const before = snapshot();
		expect(
			await submit('updateLinkedTeacher', await context(), {
				userId: 'r11-ghost',
				linkedTeacherId: 'r11-unused'
			})
		).toMatchObject({ status: 400 });
		expect(snapshot()).toEqual(before);
		noExternal();
	});
	it.each(names)('%s rolls back post-write trigger failure', async (name) => {
		const event = name === 'addMember' ? 'INSERT' : name === 'removeMember' ? 'DELETE' : 'UPDATE';
		const row = name === 'removeMember' ? 'OLD' : 'NEW';
		const body =
			name === 'removeMember' ? { userId: 'r11-teacher', role: 'teacher' } : fields[name];
		db.exec(
			`CREATE TRIGGER r11_fail AFTER ${event} ON memberships WHEN ${row}.academy_id='r11-a' BEGIN SELECT RAISE(FAIL,'synthetic post-write failure'); END`
		);
		const before = snapshot();
		try {
			const result = await submit(name, await context(), body).catch((error: unknown) => error);
			expect(snapshot()).toEqual(before);
			expect(result).toMatchObject({ status: 500 });
			noExternal();
		} finally {
			db.exec('DROP TRIGGER r11_fail');
		}
		await expect(submit(name, await context(), body)).rejects.toMatchObject({
			status: 303,
			location: route
		});
		noExternal();
	});

	it.each(names)('%s rejects actual actor membership revocation', async (name) => {
		const actor = await context();
		db.exec("DELETE FROM memberships WHERE user_id='r11-actor' AND academy_id='academy-demo'");
		try {
			const before = snapshot();
			expect(await submit(name, actor)).toMatchObject({ status: 403 });
			expect(snapshot()).toEqual(before);
			noExternal();
		} finally {
			db.exec(
				"INSERT INTO memberships(user_id,academy_id,role) VALUES ('r11-actor','academy-demo','super_admin')"
			);
		}
	});
	it('allows deletion of one actual super_admin only if another remains', async () => {
		db.exec(
			"INSERT INTO memberships(user_id,academy_id,role) VALUES ('r11-actor','r11-a','super_admin')"
		);
		const actor = await context();
		await expect(
			submit('removeMember', actor, { userId: 'r11-admin', role: 'office' })
		).rejects.toMatchObject({ status: 303 });
		expect(
			db
				.prepare("SELECT user_id FROM memberships WHERE academy_id=? AND role='super_admin'")
				.all(target)
		).toEqual([{ user_id: 'r11-actor' }]);
		const before = snapshot();
		expect(
			await submit('removeMember', actor, { userId: 'r11-actor', role: 'office' })
		).toMatchObject({ status: 400 });
		expect(snapshot()).toEqual(before);
		noExternal();
	});
	it('rolls back membership and dependent parent links on link deletion failure', async () => {
		const actor = await context(),
			before = snapshot();
		db.exec(
			"CREATE TRIGGER r11_parent_fail AFTER DELETE ON parent_student_links WHEN OLD.academy_id='r11-a' BEGIN SELECT RAISE(FAIL,'synthetic link deletion failure'); END"
		);
		try {
			expect(await submit('removeMember', actor)).toMatchObject({ status: 500 });
			expect(snapshot()).toEqual(before);
			noExternal();
		} finally {
			db.exec('DROP TRIGGER r11_parent_fail');
		}
		await expect(submit('removeMember', actor)).rejects.toMatchObject({ status: 303 });
		expect(snapshot().parent_student_links).toEqual(
			before.parent_student_links.filter((r) => r.academy_id !== target)
		);
		noExternal();
	});

	it('preserves existing account roles, uniqueness, teacher scope and parent cleanup', async () => {
		const actor = await context(),
			before = snapshot();
		for (const [name, body] of [
			['addMember', { userId: 'r11-new', role: 'super_admin' }],
			['addMember', { userId: 'r11-teacher', role: 'teacher' }],
			['addMember', { userId: 'r11-new', role: 'teacher', linkedTeacherId: 'r11-foreign' }],
			['addMember', { userId: 'r11-new', role: 'teacher', linkedTeacherId: 'r11-local' }],
			['updateLinkedTeacher', { userId: 'r11-teacher', linkedTeacherId: 'r11-foreign' }],
			['updateLinkedTeacher', { userId: 'r11-parent', linkedTeacherId: 'r11-unused' }],
			['removeMember', { userId: 'r11-admin', role: 'office' }]
		] as [Mutation, Record<string, string>][]) {
			expect(await submit(name, actor, body)).toMatchObject({ status: 400 });
			expect(snapshot()).toEqual(before);
		}
		await expect(
			submit('addMember', actor, {
				userId: 'r11-new',
				role: 'teacher',
				linkedTeacherId: 'r11-unused'
			})
		).rejects.toMatchObject({ status: 303 });
		await expect(
			submit('updateLinkedTeacher', actor, { userId: 'r11-new', linkedTeacherId: '' })
		).rejects.toMatchObject({ status: 303 });
		await expect(submit('removeMember', actor)).rejects.toMatchObject({ status: 303 });
		const after = snapshot();
		expect(after.users).toEqual(before.users);
		expect(after.academies).toEqual(before.academies);
		expect(after.memberships.filter((r) => r.academy_id !== target)).toEqual(
			before.memberships.filter((r) => r.academy_id !== target)
		);
		expect(after.parent_student_links).toEqual(
			before.parent_student_links.filter((r) => r.academy_id !== target)
		);
		noExternal();
	});
});
