import { afterAll, beforeAll, expect, test } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as sim from './sqlite';

const directory = mkdtempSync(join(tmpdir(), 'academy-platform-'));
beforeAll(() => {
	process.env.SIMULATION_DB_PATH = join(directory, 'test.sqlite');
});
afterAll(() => {
	delete process.env.SIMULATION_DB_PATH;
	rmSync(directory, { recursive: true, force: true });
});

test('new academy member view reflects its own name, state and memberships', () => {
	sim.ensureSimulationSeed();
	expect(
		sim.simulationCreateAcademy(
			'superadmin',
			'academy-demo',
			'super_admin',
			'Platform verification'
		)
	).toBe('ok');
	const academy = sim
		.simulationAcademiesData('superadmin', 'academy-demo', 'super_admin')!
		.rows.find((r) => r.name === 'Platform verification')!;
	expect(
		sim.simulationUpdateAcademyStatus(
			'superadmin',
			'academy-demo',
			'super_admin',
			academy.id,
			'inactive'
		)
	).toBe('ok');
	const data = sim.simulationAcademyMembersData(
		'superadmin',
		'academy-demo',
		'super_admin',
		academy.id
	)!;
	expect(data.academyName).toBe('Platform verification');
	expect(data.academyStatus).toBe('inactive');
	expect(data.rows.map((r) => r.userId)).toEqual(['superadmin']);
	expect(data.teacherOptions).toEqual([]);
});

test('saving flags survives reload without reactivating an inactive academy', () => {
	const academy = sim
		.simulationAcademiesData('superadmin', 'academy-demo', 'super_admin')!
		.rows.find((r) => r.name === 'Platform verification')!;
	expect(
		sim.simulationUpdateAcademyFlags(
			'superadmin',
			'academy-demo',
			'super_admin',
			academy.id,
			false,
			true,
			false
		)
	).toBe('ok');
	expect(
		sim
			.simulationAcademiesData('superadmin', 'academy-demo', 'super_admin')!
			.rows.find((r) => r.id === academy.id)
	).toMatchObject({
		status: 'inactive',
		billingAutoImport: false,
		parentPortalEnabled: true,
		communicationsEnabled: false
	});
	expect(
		sim.simulationUpdateAcademyFlags(
			'superadmin',
			'academy-demo',
			'super_admin',
			'missing',
			true,
			true,
			true
		)
	).toBe('missing');
});

test('member mutations stay within the selected academy and protect its last superadmin', () => {
	const academy = sim
		.simulationAcademiesData('superadmin', 'academy-demo', 'super_admin')!
		.rows.find((r) => r.name === 'Platform verification')!;
	expect(
		sim.simulationMutateMember(
			'superadmin',
			'academy-demo',
			'super_admin',
			academy.id,
			'add',
			'testuser',
			'office',
			''
		)
	).toBeNull();
	expect(
		sim
			.simulationAcademyMembersData('superadmin', 'academy-demo', 'super_admin', academy.id)!
			.rows.map((r) => r.userId)
	).toContain('testuser');
	expect(
		sim
			.simulationAcademyMembersData('superadmin', 'academy-demo', 'super_admin', 'academy-demo')!
			.rows.find((r) => r.userId === 'testuser')?.role
	).toBe('academy_admin');
	expect(
		sim.simulationMutateMember(
			'superadmin',
			'academy-demo',
			'super_admin',
			academy.id,
			'add',
			'testuser',
			'office',
			''
		)
	).toBeTruthy();
	expect(
		sim.simulationMutateMember(
			'superadmin',
			'academy-demo',
			'super_admin',
			academy.id,
			'remove',
			'superadmin',
			'office',
			''
		)
	).toBeTruthy();
	expect(
		sim.simulationMutateMember(
			'superadmin',
			'academy-demo',
			'super_admin',
			academy.id,
			'link',
			'testuser',
			'',
			'teacher-demo'
		)
	).toBeTruthy();
	expect(
		sim.simulationMutateMember(
			'superadmin',
			'academy-demo',
			'super_admin',
			academy.id,
			'remove',
			'testuser',
			'office',
			''
		)
	).toBeNull();
	expect(
		sim
			.simulationAcademyMembersData('superadmin', 'academy-demo', 'super_admin', academy.id)!
			.rows.map((r) => r.userId)
	).toEqual(['superadmin']);
});
