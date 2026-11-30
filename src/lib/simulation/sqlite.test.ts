import { beforeAll, afterAll, expect, test } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as sim from './sqlite';
const directory = mkdtempSync(join(tmpdir(), 'academy-review-'));
beforeAll(() => {
	process.env.SIMULATION_DB_PATH = join(directory, 'test.sqlite');
});
afterAll(() => {
	delete process.env.SIMULATION_DB_PATH;
	rmSync(directory, { recursive: true, force: true });
});

test('conversion returns the existing student on retry', () => {
	sim.ensureSimulationSeed();
	expect(
		sim.simulationCreateLead('testuser', 'academy-demo', 'Retry', 'Guardian', '01012345678', '')
	).toBe('ok');
	const lead = sim
		.simulationLeads('testuser', 'academy-demo')!
		.leads.find((l) => l.studentName === 'Retry')!;
	const scope = sim.simulationLeadDetail('testuser', 'academy-demo', lead.id);
	if (scope.status !== 'ok' || !scope.conversionScope) throw Error('missing conversion form');
	const result = sim.simulationConvertLead(
		'testuser',
		'academy-demo',
		lead.id,
		scope.conversionScope
	);
	expect(result).toMatchObject({ status: 'ok', studentId: expect.any(String) });
	expect(
		sim.simulationConvertLead('testuser', 'academy-demo', lead.id, scope.conversionScope)
	).toEqual(result);
});
test('portal does not disclose announcements without a targeted source', () => {
	sim.simulationCreateAnnouncement('Published', 'Body', 'testuser');
	expect(sim.simulationPortalData('parent-kim', 'academy-demo')?.announcements).toEqual([]);
	sim.simulationDeleteAnnouncement(sim.simulationAnnouncements()[0].id);
	expect(sim.simulationPortalData('parent-kim', 'academy-demo')?.announcements).toEqual([]);
});
test('invoice revenue belongs only to the purchased course', () => {
	sim.simulationCreateCourse('academy-demo', 'Other course', 'teacher-demo');
	const course = sim.simulationCourses('academy-demo').find((c) => c.name === 'Other course')!;
	sim.simulationCreateEnrollment('testuser', 'academy-demo', 'student-1', course.id);
	const enrollment = sim.simulationEnrollments('academy-demo', 'student-1', course.id)
		.enrollments[0];
	expect(
		sim.simulationCreateInvoice(
			'testuser',
			'academy-demo',
			'academy_admin',
			enrollment.id,
			12345,
			'2026-09-30',
			'수강료'
		)
	).toBe('ok');
	const invoice = sim.simulationPaymentsData().rows.find((i) => i.amountKrw === 12345)!;
	expect(invoice.courseName).toBe('Other course');
	const report = sim.simulationCourseRevenueData('2026-09', {
		userId: 'testuser',
		academyId: 'academy-demo',
		role: 'academy_admin',
		linkedTeacherId: null
	})!;
	expect(report.rows.find((r) => r.courseId === course.id)?.openTotalKrw).toBe(12345);
	expect(report.rows.find((r) => r.courseId === 'course-1')?.openTotalKrw).toBe(180000);
});
