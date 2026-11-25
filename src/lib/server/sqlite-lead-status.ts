import { fail } from '@sveltejs/kit';
import { validDirectoryFields } from '$lib/server/sqlite-student-scope';
import { simulationUpdateLeadStatus } from '$lib/simulation/sqlite';

export function sqliteLeadStatusAction(locals: App.Locals, fd: FormData, routeId?: string) {
	if (
		!validDirectoryFields(
			fd,
			routeId === undefined
				? ['leadId', 'status', 'statusScope', 'closeReason']
				: ['status', 'statusScope', 'closeReason']
		)
	)
		return fail(400, { error: '허용하지 않는 상담 상태 변경 항목입니다.' });
	const id = routeId ?? fd.get('leadId');
	const status = fd.get('status');
	const scope = fd.get('statusScope');
	const closeReason = fd.get('closeReason');
	if (typeof id !== 'string' || typeof status !== 'string' || typeof scope !== 'string')
		return fail(400, { error: '잘못된 상담 상태 변경 요청입니다.' });
	try {
		const result = simulationUpdateLeadStatus(
			locals.user?.id ?? '',
			locals.simulationAcademyId,
			id,
			status,
			scope,
			typeof closeReason === 'string' ? closeReason.trim() : ''
		);
		if (result === 'ok') return { success: true as const };
		if (result === 'forbidden') return fail(403, { error: '상담 상태 변경 권한이 없습니다.' });
		if (result === 'missing')
			return fail(404, { error: '해당 학원에서 상담·대기 건을 찾지 못했습니다.' });
		if (result === 'conflict')
			return fail(409, {
				error:
					'상담 상태 또는 학원 선택이 변경되었거나 변경할 수 없는 상담입니다. 새로고침해 주세요.'
			});
		return fail(400, { error: '잘못된 상담 상태 변경 요청입니다.' });
	} catch {
		return fail(503, { error: '상담 상태 변경을 완료하지 못했습니다.' });
	}
}
