import { fail } from '@sveltejs/kit';
import { validDirectoryFields } from '$lib/server/sqlite-student-scope';
import { simulationConvertLead } from '$lib/simulation/sqlite';

export function sqliteLeadConvertAction(locals: App.Locals, fd: FormData, routeId?: string) {
	if (
		!validDirectoryFields(
			fd,
			routeId === undefined ? ['leadId', 'conversionScope'] : ['conversionScope']
		)
	)
		return fail(400, { error: '허용하지 않는 학생 전환 항목입니다.' });
	const id = routeId ?? fd.get('leadId');
	const scope = fd.get('conversionScope');
	if (typeof id !== 'string' || typeof scope !== 'string')
		return fail(400, { error: '잘못된 학생 전환 요청입니다.' });
	try {
		const result = simulationConvertLead(
			locals.user?.id ?? '',
			locals.simulationAcademyId,
			id,
			scope
		);
		if (result.status === 'ok') return { success: true as const, studentId: result.studentId };
		if (result.status === 'forbidden') return fail(403, { error: '학생 전환 권한이 없습니다.' });
		if (result.status === 'missing')
			return fail(404, { error: '해당 학원에서 상담·대기 건을 찾지 못했습니다.' });
		if (result.status === 'conflict')
			return fail(409, {
				error:
					'상담 상태 또는 학원 선택이 변경되었거나 전환할 수 없는 상담입니다. 새로고침해 주세요.'
			});
		return fail(400, { error: '잘못된 학생 전환 요청입니다.' });
	} catch {
		return fail(503, { error: '학생 전환을 완료하지 못했습니다.' });
	}
}
