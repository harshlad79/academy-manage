import { error, fail } from '@sveltejs/kit';
import { isSqliteSimulationMode } from '$lib/server/simulation-mode';
import {
	simulationAcademyPortalSettings,
	simulationSaveAcademyPortalSettings,
	simulationSaveAcademyCommunicationsSettings
} from '$lib/simulation/sqlite';
import type { Actions, PageServerLoad } from './$types';

const DENIED = '접근 권한이 없습니다.';
function scopeFor(locals: App.Locals) {
	const m = locals.academyMembership;
	if (
		!isSqliteSimulationMode() ||
		!locals.user?.id ||
		!locals.simulationAcademyId ||
		m?.role !== 'academy_admin' ||
		m.linkedTeacherId !== null
	)
		return null;
	return { userId: locals.user.id, academyId: locals.simulationAcademyId };
}
export const load: PageServerLoad = async ({ locals, setHeaders }) => {
	const scope = scopeFor(locals);
	if (!scope) error(403, DENIED);
	const data = simulationAcademyPortalSettings(scope.userId, scope.academyId);
	if (!data) error(403, DENIED);
	setHeaders({ 'cache-control': 'private, no-store' });
	return data;
};
export const actions = {
	save: async ({ locals, request }) => {
		const scope = scopeFor(locals);
		if (!scope) return fail(403, { error: DENIED });
		const fd = await request.formData();
		const id = fd.get('academyId');
		const expected = fd.get('expectedParentPortalEnabled');
		const next = fd.get('parentPortalEnabled');
		if (
			[...fd.keys()].length !== 3 ||
			typeof id !== 'string' ||
			(expected !== 'true' && expected !== 'false') ||
			(next !== 'true' && next !== 'false')
		)
			return fail(400, { error: '지원되는 설정 값을 입력하세요.' });
		if (id !== scope.academyId) return fail(403, { error: DENIED });
		const result = simulationSaveAcademyPortalSettings(
			scope.userId,
			scope.academyId,
			expected === 'true',
			next === 'true'
		);
		if (result === 'denied') return fail(403, { error: DENIED });
		if (result === 'stale')
			return fail(409, { error: '설정이 변경되었습니다. 새로고침 후 다시 시도하세요.' });
		return { success: true };
	},
	saveCommunications: async ({ locals, request }) => {
		const scope = scopeFor(locals);
		if (!scope) return fail(403, { error: DENIED });
		const fd = await request.formData();
		const id = fd.get('academyId');
		const expected = fd.get('expectedCommunicationsEnabled');
		const next = fd.get('communicationsEnabled');
		if (
			[...fd.keys()].length !== 3 ||
			typeof id !== 'string' ||
			(expected !== 'true' && expected !== 'false') ||
			(next !== 'true' && next !== 'false')
		)
			return fail(400, { error: '지원되는 설정 값을 입력하세요.' });
		if (id !== scope.academyId) return fail(403, { error: DENIED });
		const result = simulationSaveAcademyCommunicationsSettings(
			scope.userId,
			scope.academyId,
			expected === 'true',
			next === 'true'
		);
		if (result === 'denied') return fail(403, { error: DENIED });
		if (result === 'stale')
			return fail(409, { error: '설정이 변경되었습니다. 새로고침 후 다시 시도하세요.' });
		return { success: true };
	}
} satisfies Actions;
