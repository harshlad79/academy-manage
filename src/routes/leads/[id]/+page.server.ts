import { error, fail, redirect } from '@sveltejs/kit';
import { Types } from 'mongoose';

import { withAcademyScope } from '$lib/server/academy-scope';
import { convertLead, LeadConvertError } from '$lib/server/lead-convert';
import { Lead, LEAD_STATUSES, type LeadStatus } from '$lib/server/models/lead';
import {
	ensureStaffAcademyMember,
	failFromGate,
	gateDirectoryAction,
	isElevatedStaffRole
} from '$lib/server/rbac';
import type { Actions, PageServerLoad } from './$types';
import { isSqliteSimulationMode } from '$lib/server/simulation-mode';
import {
	simulationLeadDetail,
	simulationUpdateLeadMemo,
	SIMULATION_ORDINARY_LEAD_STATUSES
} from '$lib/simulation/sqlite';
import { validDirectoryFields } from '$lib/server/sqlite-student-scope';
import { sqliteLeadStatusAction } from '$lib/server/sqlite-lead-status';
import { sqliteLeadConvertAction } from '$lib/server/sqlite-lead-convert';

function ensureLeadsPageAccess(locals: App.Locals): void {
	const m = ensureStaffAcademyMember(locals);
	if (!isElevatedStaffRole(m.role)) {
		error(403, '상담·대기 큐는 관리자·행정만 이용할 수 있습니다.');
	}
}

function parseObjectId(raw: string | null | undefined): Types.ObjectId | null {
	const v = raw?.trim() ?? '';
	if (!/^[a-f\d]{24}$/i.test(v)) return null;
	return new Types.ObjectId(v);
}

function parseLeadStatus(raw: FormDataEntryValue | null): LeadStatus | null {
	const s = raw?.toString()?.trim() ?? '';
	if (!s || !LEAD_STATUSES.includes(s as LeadStatus)) return null;
	return s as LeadStatus;
}

export const load: PageServerLoad = async ({ locals, params }) => {
	ensureLeadsPageAccess(locals);
	if (isSqliteSimulationMode()) {
		const result = simulationLeadDetail(
			locals.user?.id ?? '',
			locals.simulationAcademyId,
			params.id ?? ''
		);
		if (result.status === 'forbidden') error(403, '상담 조회 권한이 없습니다.');
		if (result.status === 'missing') error(404, '해당 학원에서 상담·대기 건을 찾지 못했습니다.');
		return {
			statusOptions: [...SIMULATION_ORDINARY_LEAD_STATUSES] as LeadStatus[],
			lead: result.lead,
			statusScope: result.statusScope,
			memoScope: result.memoScope,
			conversionScope: result.conversionScope,
			localStatusOnly: true,
			dbError: null as string | null
		};
	}

	const leadId = parseObjectId(params.id);
	if (!leadId) {
		error(404, '잘못된 상담·대기 ID입니다.');
	}

	try {
		const { academyId } = await withAcademyScope();
		const doc = await Lead.findOne({ _id: leadId, academyId }).lean();
		if (!doc) {
			error(404, '해당 학원에서 상담·대기 건을 찾지 못했습니다.');
		}

		return {
			statusOptions: [...LEAD_STATUSES],
			localStatusOnly: false,
			statusScope: null as string | null,
			memoScope: null as string | null,
			conversionScope: null as string | null,
			lead: {
				id: doc!._id.toString(),
				studentName: doc!.studentName,
				guardianName: doc!.guardianName,
				phone: doc!.phone,
				memo: doc!.memo ?? null,
				source: doc!.source,
				status: doc!.status as LeadStatus,
				studentIdHex: doc!.studentId?.toString() ?? null,
				convertedAt: doc!.convertedAt?.toISOString() ?? null,
				enrolledAt: doc!.enrolledAt?.toISOString() ?? null,
				createdAt: doc!.createdAt.toISOString()
			},
			dbError: null as string | null
		};
	} catch (e) {
		console.error('[lead detail load]', e);
		return {
			statusOptions: [...LEAD_STATUSES],
			localStatusOnly: false,
			statusScope: null as string | null,
			memoScope: null as string | null,
			conversionScope: null as string | null,
			lead: null as never,
			dbError: 'MongoDB에 연결할 수 없습니다. DB를 띄우고 시드한 뒤 다시 시도하세요.'
		};
	}
};

export const actions: Actions = {
	updateMemo: async ({ locals, params, request }) => {
		const rg = gateDirectoryAction(locals);
		if (!rg.ok) return failFromGate(rg);
		if (!isSqliteSimulationMode())
			return fail(400, { error: '이 환경에서는 상담 메모 변경을 지원하지 않습니다.' });
		const fd = await request.formData();
		const memo = fd.get('memo');
		const scope = fd.get('memoScope');
		if (
			!validDirectoryFields(fd, ['memo', 'memoScope']) ||
			typeof memo !== 'string' ||
			typeof scope !== 'string'
		)
			return fail(400, { error: '잘못된 상담 메모 변경 요청입니다.' });
		try {
			const result = simulationUpdateLeadMemo(
				locals.user?.id ?? '',
				locals.simulationAcademyId,
				params.id ?? '',
				scope,
				memo.trim()
			);
			if (result === 'ok') return { success: true as const };
			if (result === 'forbidden') return fail(403, { error: '상담 메모 변경 권한이 없습니다.' });
			if (result === 'missing')
				return fail(404, { error: '해당 학원에서 상담·대기 건을 찾지 못했습니다.' });
			if (result === 'conflict')
				return fail(409, {
					error: '상담 메모 또는 학원 선택이 변경되었습니다. 새로고침해 주세요.'
				});
			return fail(400, { error: '메모는 500자 이하의 유효한 텍스트로 입력하세요.' });
		} catch {
			return fail(503, { error: '상담 메모 변경을 완료하지 못했습니다.' });
		}
	},

	updateStatus: async ({ locals, params, request }) => {
		const rg = gateDirectoryAction(locals);
		if (!rg.ok) return failFromGate(rg);
		const fd = await request.formData();
		const status = parseLeadStatus(fd.get('status'));
		if (isSqliteSimulationMode()) return sqliteLeadStatusAction(locals, fd, params.id ?? '');

		const leadId = parseObjectId(params.id);
		if (!leadId) {
			return fail(400, { error: '잘못된 상담·대기 ID입니다.' });
		}

		let academyId: Types.ObjectId;
		try {
			({ academyId } = await withAcademyScope());
		} catch {
			return fail(503, { error: 'DB에 연결할 수 없습니다.' });
		}

		if (!status) {
			return fail(400, { error: '잘못된 상태 값입니다.' });
		}

		const closeReason = fd.get('closeReason')?.toString()?.trim() ?? '';
		if (closeReason.length > 200) {
			return fail(400, { error: '종료 사유는 200자 이하로 입력하세요.' });
		}

		const lead = await Lead.findOne({ _id: leadId, academyId });
		if (!lead) {
			return fail(404, { error: '해당 학원에서 상담·대기 건을 찾지 못했습니다.' });
		}

		lead.status = status;
		if (status === 'closed') {
			lead.closeReason = closeReason || undefined;
		} else {
			lead.closeReason = undefined;
		}
		await lead.save();

		return { success: true as const };
	},

	convertLead: async ({ locals, params, request }) => {
		const rg = gateDirectoryAction(locals);
		if (!rg.ok) return failFromGate(rg);

		if (isSqliteSimulationMode()) {
			const result = sqliteLeadConvertAction(locals, await request.formData(), params.id ?? '');
			if ('studentId' in result) redirect(303, `/students/${result.studentId}/edit`);
			return result;
		}

		const leadId = parseObjectId(params.id);
		if (!leadId) {
			return fail(400, { error: '잘못된 상담·대기 ID입니다.' });
		}

		let academyId: Types.ObjectId;
		try {
			({ academyId } = await withAcademyScope());
		} catch {
			return fail(503, { error: 'DB에 연결할 수 없습니다.' });
		}

		try {
			const { student } = await convertLead({ leadId, academyId });
			throw redirect(303, `/students/${student._id.toString()}/edit`);
		} catch (err) {
			if (err instanceof LeadConvertError) {
				return fail(400, { error: err.message });
			}
			console.error('[lead detail convertLead]', err);
			return fail(500, { error: '학생 전환 중 오류가 발생했습니다.' });
		}
	}
};
