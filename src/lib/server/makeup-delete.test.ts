import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import * as sim from '$lib/simulation/sqlite';
import { actions } from '../../routes/makeups/+page.server';

vi.mock('$lib/server/simulation-mode', () => ({ isSqliteSimulationMode: () => true }));
vi.mock('$lib/server/academy-scope', () => ({
	withAcademyScope: () => {
		throw new Error('MongoDB must not be accessed in SQLite makeup delete tests');
	}
}));

const directory = mkdtempSync(join(tmpdir(), 'academy-makeup-delete-'));
const databasePath = join(directory, 'test.sqlite');
const originalDbPath = process.env.SIMULATION_DB_PATH;

beforeAll(() => {
	process.env.SIMULATION_DB_PATH = databasePath;
	sim.ensureSimulationSeed();
	const db = new DatabaseSync(databasePath);
	try {
		db.exec(`
			INSERT INTO teachers (id, academy_id, name) VALUES
				('teacher-other', 'academy-demo', 'Other teacher');
			INSERT INTO courses (id, academy_id, name, teacher_id) VALUES
				('course-other', 'academy-demo', 'Other class', 'teacher-other');
			INSERT INTO enrollments (id, academy_id, student_id, course_id) VALUES
				('enrollment-other', 'academy-demo', 'student-2', 'course-other');
		`);
	} finally {
		db.close();
	}
});

afterAll(() => {
	if (originalDbPath === undefined) delete process.env.SIMULATION_DB_PATH;
	else process.env.SIMULATION_DB_PATH = originalDbPath;
	rmSync(directory, { recursive: true, force: true });
});

function localsFor(actorId: string | null): App.Locals {
	const actor = actorId ? sim.simulationUser(actorId) : null;
	const fallback = sim.simulationUser('teacher-demo')!;
	return {
		user: actorId
			? {
					id: actorId,
					name: actor?.name ?? fallback.name,
					email: actor?.email ?? fallback.email,
					emailVerified: true,
					createdAt: new Date(0),
					updatedAt: new Date(0)
				}
			: null,
		session: null,
		simulationAcademyId: actor?.academyId ?? null,
		academyMembership: actor ? { role: actor.role, linkedTeacherId: actor.linkedTeacherId } : null
	};
}

describe('SQLite makeup deletion authorization (PRD §6.1 and §6.5)', () => {
	it.each([
		['teacher-demo', 403],
		['parent-kim', 403],
		['unknown-login', 403],
		[null, 401]
	] as const)(
		'actor %s cannot delete another teacher class makeup (expected HTTP %s)',
		async (actorId, expectedStatus) => {
			const id = `makeup-delete-protected-${actorId ?? 'signed-out'}`;
			const db = new DatabaseSync(databasePath);
			try {
				db.prepare(
					'INSERT INTO makeup_sessions (id, enrollment_id, session_date, description) VALUES (?, ?, ?, ?)'
				).run(id, 'enrollment-other', '2026-11-18', 'Must be preserved');
				expect(db.prepare('SELECT id FROM makeup_sessions WHERE id = ?').get(id)).toBeDefined();
				if (actorId) {
					expect(sim.simulationCanAccessEnrollment(actorId, 'enrollment-other')).toBe(false);
				}
				const request = new Request('http://localhost/makeups?/delete', {
					method: 'POST',
					body: new URLSearchParams({ id })
				});
				const action = actions.delete;
				if (!action) throw new Error('makeup delete action missing');
				const result = await action({
					request,
					locals: localsFor(actorId)
				} as Parameters<typeof action>[0]);
				expect.soft(result).toMatchObject({ status: expectedStatus });
				expect
					.soft(db.prepare('SELECT id FROM makeup_sessions WHERE id = ?').get(id))
					.toBeDefined();
			} finally {
				db.prepare('DELETE FROM makeup_sessions WHERE id = ?').run(id);
				db.close();
			}
		}
	);
});
// R3: additional synthetic academies and users live only in this isolated test SQLite file.
beforeAll(() => {
	const db = new DatabaseSync(databasePath);
	try {
		db.exec(
			"INSERT INTO academies (id, name, status) VALUES ('academy-foreign', 'Foreign synthetic academy', 'active');" +
				"INSERT INTO teachers (id, academy_id, name) VALUES ('teacher-foreign', 'academy-foreign', 'Foreign teacher');" +
				"INSERT INTO students (id, academy_id, name) VALUES ('student-foreign', 'academy-foreign', 'Foreign student');" +
				"INSERT INTO courses (id, academy_id, name, teacher_id) VALUES ('course-foreign', 'academy-foreign', 'Foreign course', 'teacher-foreign');" +
				"INSERT INTO enrollments (id, academy_id, student_id, course_id) VALUES ('enrollment-foreign', 'academy-foreign', 'student-foreign', 'course-foreign');" +
				"INSERT INTO users (id, name, email) VALUES ('office-demo', 'Demo office', 'office-demo@example.test')," +
				"('teacher-foreign-user', 'Foreign teacher', 'foreign-teacher@example.test')," +
				"('office-foreign', 'Foreign office', 'foreign-office@example.test')," +
				"('admin-foreign', 'Foreign admin', 'foreign-admin@example.test');" +
				'INSERT INTO memberships (user_id, academy_id, role, linked_teacher_id) VALUES' +
				"('office-demo', 'academy-demo', 'office', NULL)," +
				"('teacher-foreign-user', 'academy-foreign', 'teacher', 'teacher-foreign')," +
				"('office-foreign', 'academy-foreign', 'office', NULL)," +
				"('admin-foreign', 'academy-foreign', 'academy_admin', NULL);"
		);
	} finally {
		db.close();
	}
});

function scopeFor(actorId: string): sim.SimulationMakeupScope | null {
	const actor = sim.simulationUser(actorId);
	return actor
		? {
				userId: actor.id,
				academyId: actor.academyId,
				role: actor.role,
				linkedTeacherId: actor.linkedTeacherId
			}
		: null;
}

function makeupRow(db: DatabaseSync, id: string) {
	return db
		.prepare('SELECT id, enrollment_id, description FROM makeup_sessions WHERE id = ?')
		.get(id);
}

async function withMakeup(
	id: string,
	enrollmentId: string,
	assertions: (db: DatabaseSync) => Promise<void>
) {
	const db = new DatabaseSync(databasePath);
	try {
		db.prepare(
			'INSERT INTO makeup_sessions (id, enrollment_id, session_date, description) VALUES (?, ?, ?, ?)'
		).run(id, enrollmentId, '2026-11-19', 'Synthetic protected record');
		await assertions(db);
	} finally {
		db.prepare('DELETE FROM makeup_sessions WHERE id = ?').run(id);
		db.close();
	}
}

async function deleteAs(actorId: string | null, id: string) {
	const action = actions.delete;
	if (!action) throw new Error('makeup delete action missing');
	const request = new Request('http://localhost/makeups?/delete', {
		method: 'POST',
		body: new URLSearchParams({ id })
	});
	return action({ request, locals: localsFor(actorId) } as Parameters<typeof action>[0]);
}

describe('R3 SQLite makeup delete positive and tenant boundaries', () => {
	it('allows assigned teacher to delete own-class makeup', async () => {
		await withMakeup('r3-teacher-owned', 'enrollment-1', async (db) => {
			expect(sim.simulationCanAccessEnrollment('teacher-demo', 'enrollment-1')).toBe(true);
			expect(await deleteAs('teacher-demo', 'r3-teacher-owned')).toMatchObject({
				success: true
			});
			expect(makeupRow(db, 'r3-teacher-owned')).toBeUndefined();
		});
	});

	it.each(['testuser', 'office-demo', 'superadmin'] as const)(
		'allows elevated same-academy staff %s to delete another teacher class makeup',
		async (actorId) => {
			const id = 'r3-elevated-' + actorId;
			await withMakeup(id, 'enrollment-other', async (db) => {
				expect(sim.simulationCanAccessEnrollment(actorId, 'enrollment-other')).toBe(true);
				expect(await deleteAs(actorId, id)).toMatchObject({ success: true });
				expect(makeupRow(db, id)).toBeUndefined();
			});
		}
	);

	it.each(['teacher-demo', 'testuser'] as const)(
		'returns 404 for unknown ID to authorized actor %s without deleting other rows',
		async (actorId) => {
			const id = 'r3-sentinel-' + actorId;
			await withMakeup(id, 'enrollment-1', async (db) => {
				const before = makeupRow(db, id);
				expect(await deleteAs(actorId, 'r3-does-not-exist')).toMatchObject({
					status: 404,
					data: { error: '보강 일정을 찾지 못했습니다.' }
				});
				expect(makeupRow(db, id)).toEqual(before);
			});
		}
	);

	it.each([
		['teacher-demo', 'enrollment-foreign'],
		['testuser', 'enrollment-foreign'],
		['office-demo', 'enrollment-foreign'],
		['teacher-foreign-user', 'enrollment-1'],
		['office-foreign', 'enrollment-1'],
		['admin-foreign', 'enrollment-1']
	] as const)(
		'does not reveal or delete foreign academy data for %s',
		async (actorId, enrollmentId) => {
			const id = 'r3-cross-' + actorId;
			await withMakeup(id, enrollmentId, async (db) => {
				expect(sim.simulationCanAccessEnrollment(actorId, enrollmentId)).toBe(false);
				const before = makeupRow(db, id);
				const denied = await deleteAs(actorId, id);
				const absent = await deleteAs(actorId, 'r3-does-not-exist');
				expect(denied).toEqual(absent);
				expect(denied).toMatchObject({
					status: 404,
					data: { error: '보강 일정을 찾지 못했습니다.' }
				});
				expect(makeupRow(db, id)).toEqual(before);
			});
		}
	);

	it.each(['teacher-demo', 'parent-kim', 'unknown-login'] as const)(
		'denies direct SQLite boundary deletion for disallowed actor %s',
		async (actorId) => {
			const id = 'r3-direct-' + actorId;
			await withMakeup(id, 'enrollment-other', async (db) => {
				const before = makeupRow(db, id);
				expect(sim.simulationDeleteMakeup(id, scopeFor(actorId))).toBe('forbidden');
				expect(makeupRow(db, id)).toEqual(before);
			});
		}
	);

	it('fails closed when direct SQLite boundary caller omits actor identity', async () => {
		await withMakeup('r3-direct-no-actor', 'enrollment-1', async (db) => {
			const before = makeupRow(db, 'r3-direct-no-actor');
			expect(Reflect.apply(sim.simulationDeleteMakeup, null, ['r3-direct-no-actor'])).toBe(
				'forbidden'
			);
			expect(makeupRow(db, 'r3-direct-no-actor')).toEqual(before);
		});
	});

	it('permits direct SQLite boundary deletion for an authorized actor only', async () => {
		await withMakeup('r3-direct-allowed', 'enrollment-1', async (db) => {
			expect(sim.simulationDeleteMakeup('r3-direct-allowed', scopeFor('teacher-demo'))).toBe(
				'deleted'
			);
			expect(makeupRow(db, 'r3-direct-allowed')).toBeUndefined();
		});
	});

	it('rejects malformed same-academy enrollment pointing to a foreign academy course', async () => {
		const db = new DatabaseSync(databasePath);
		try {
			// This synthetic cross-academy course uses the actor's teacher ID.
			// Existing enrollment helper checks e.academy_id but not c.academy_id.
			db.prepare('INSERT INTO courses (id, academy_id, name, teacher_id) VALUES (?, ?, ?, ?)').run(
				'r4-foreign-spoof-course',
				'academy-foreign',
				'Foreign scope mismatch',
				'teacher-demo'
			);
			db.prepare(
				'INSERT INTO enrollments (id, academy_id, student_id, course_id) VALUES (?, ?, ?, ?)'
			).run('r4-mismatched-enrollment', 'academy-demo', 'student-1', 'r4-foreign-spoof-course');
			await withMakeup('r4-cross-course-target', 'r4-mismatched-enrollment', async (lookup) => {
				const before = makeupRow(lookup, 'r4-cross-course-target');
				expect(await deleteAs('teacher-demo', 'r4-cross-course-target')).toMatchObject({
					status: 403
				});
				expect(makeupRow(lookup, 'r4-cross-course-target')).toEqual(before);
			});
		} finally {
			db.prepare('DELETE FROM enrollments WHERE id = ?').run('r4-mismatched-enrollment');
			db.prepare('DELETE FROM courses WHERE id = ?').run('r4-foreign-spoof-course');
			db.close();
		}
	});
});
