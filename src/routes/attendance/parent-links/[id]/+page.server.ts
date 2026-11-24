import { error, fail } from '@sveltejs/kit';
import { isSqliteSimulationMode } from '$lib/server/simulation-mode';
import {
	simulationTeacherParentLinkData,
	simulationTeacherLinkParent,
	type SimulationAttendanceScope
} from '$lib/simulation/sqlite';
import type { Actions, PageServerLoad } from './$types';

function scopeFor(locals: App.Locals): SimulationAttendanceScope | null {
	const member = locals.academyMembership;
	if (
		!isSqliteSimulationMode() ||
		!locals.user?.id ||
		!locals.simulationAcademyId ||
		member?.role !== 'teacher' ||
		!member.linkedTeacherId
	)
		return null;
	return {
		userId: locals.user.id,
		academyId: locals.simulationAcademyId,
		role: member.role,
		linkedTeacherId: member.linkedTeacherId
	};
}
const DENIED = '접근 권한이 없습니다.';
export const load: PageServerLoad = async ({ locals, params, setHeaders }) => {
	const scope = scopeFor(locals);
	if (!scope) error(403, DENIED);
	const data = simulationTeacherParentLinkData(scope, params.id);
	if (!data) error(403, DENIED);
	setHeaders({ 'cache-control': 'private, no-store' });
	return data;
};
export const actions = {
	linkParent: async ({ locals, params, request }) => {
		const scope = scopeFor(locals);
		if (!scope) return fail(403, { error: DENIED });
		const data = await request.formData();
		const parentUserId = data.get('parentUserId');
		if (
			[...data.keys()].length !== 1 ||
			typeof parentUserId !== 'string' ||
			!/^[A-Za-z0-9._@:+-]{1,128}$/.test(parentUserId)
		)
			return fail(400, { error: '학부모 계정을 하나 선택하세요.' });
		const result = simulationTeacherLinkParent(scope, params.id, parentUserId);
		if (result === 'denied') return fail(403, { error: DENIED });
		if (result === 'duplicate') return fail(409, { error: '이미 연결된 계정입니다.' });
		return { success: true };
	}
} satisfies Actions;
