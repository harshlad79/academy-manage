import { simulationMemberships } from '$lib/simulation/sqlite';

export function sqliteDirectoryScope(locals: App.Locals) {
	if (!locals.user?.id || !locals.simulationAcademyId) return null;
	const member = simulationMemberships(locals.user.id).find(
		(row) => row.academyId === locals.simulationAcademyId
	);
	if (!member || !['academy_admin', 'office', 'super_admin'].includes(member.role)) return null;
	return member;
}

export function validDirectoryFields(data: FormData, allowed: readonly string[]): boolean {
	return [...data.entries()].every(
		([name, value]) =>
			allowed.includes(name) && typeof value === 'string' && data.getAll(name).length === 1
	);
}

// R12 callers retain their existing contract. Both directories use the same persisted guard.
export const sqliteStudentScope = sqliteDirectoryScope;
export const validStudentFields = validDirectoryFields;
