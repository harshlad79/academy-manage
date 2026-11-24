import { error } from '@sveltejs/kit';
import { isSqliteSimulationMode } from '$lib/server/simulation-mode';
import { simulationPortalReceipt } from '$lib/simulation/sqlite';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = ({ locals, params, url, setHeaders }) => {
	if (!isSqliteSimulationMode()) error(404, '영수증을 찾을 수 없습니다.');
	if (!locals.user) error(401, '로그인이 필요합니다.');
	if (locals.academyMembership?.role !== 'parent' || !locals.simulationAcademyId)
		error(403, '학부모 포털 접근 권한이 없습니다.');
	const result = simulationPortalReceipt(locals.user.id, locals.simulationAcademyId, params.id);
	if (result.status === 'denied') error(403, '학부모 포털 접근 권한이 없습니다.');
	if (result.status === 'missing') error(404, '영수증을 찾을 수 없습니다.');
	setHeaders({ 'cache-control': 'private, no-store' });
	const print = url.searchParams.getAll('print');
	return {
		academyDisplayName: result.academyDisplayName,
		receipt: result.receipt,
		printRequested: print.length === 1 && print[0] === '1'
	};
};
