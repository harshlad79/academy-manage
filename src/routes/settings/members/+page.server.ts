import { error, fail } from '@sveltejs/kit';
import {
	createAcademyInvite,
	loadMembersPageData,
	resendAcademyInvite,
	type InviteRole
} from '$lib/server/academy-members-invite';
import { ensureAcademySettingsAccess } from '$lib/server/rbac';
import type { Actions, PageServerLoad } from './$types';
import { isSqliteSimulationMode } from '$lib/server/simulation-mode';
import { simulationSettingsData, simulationCreateLocalInvite } from '$lib/simulation/sqlite';

const SETTINGS_INVITE_ROLES: InviteRole[] = ['office', 'teacher', 'parent'];

const REDIRECT_PATH = '/settings/members';

export const load: PageServerLoad = async ({ locals, url }) => {
	const member = ensureAcademySettingsAccess(locals);
	if (isSqliteSimulationMode()) {
		const data = simulationSettingsData(
			locals.user?.id ?? '',
			locals.simulationAcademyId,
			member.role
		);
		if (!data) error(403, '선택한 학원의 멤버 정보를 이용할 수 없습니다.');
		return {
			...data,
			localOnly: true,
			inviteRoles: data.localInviteScope ? SETTINGS_INVITE_ROLES : [],
			localReadOnly: !data.localInviteScope
		};
	}
	const academyId = locals.activeAcademyId;
	if (!academyId) {
		error(403, '활성 학원이 없습니다. 학원을 선택한 뒤 다시 시도하세요.');
	}
	const data = await loadMembersPageData(academyId, url);
	return {
		...data,
		localReadOnly: false,
		localOnly: false,
		localInviteScope: null,
		localInviteRows: [],
		inviteRoles: SETTINGS_INVITE_ROLES
	};
};

export const actions: Actions = {
	createInvite: async ({ request, locals, url }) => {
		const member = ensureAcademySettingsAccess(locals);
		if (isSqliteSimulationMode()) {
			if (member.role !== 'academy_admin')
				return fail(403, { error: '학원 관리자만 로컬 초대를 생성할 수 있습니다.' });
			let fd: FormData;
			try {
				fd = await request.formData();
			} catch {
				return fail(400, { error: '잘못된 초대 요청입니다.' });
			}
			const result = simulationCreateLocalInvite(
				locals.user?.id ?? '',
				locals.simulationAcademyId,
				member.role,
				fd
			);
			if (result === 'forbidden')
				return fail(403, { error: '선택한 학원에서 초대를 생성할 권한이 없습니다.' });
			if (result === 'invalid')
				return fail(400, { error: '초대 역할, 연락처 또는 강사 연결을 확인하세요.' });
			if (result === 'conflict')
				return fail(409, {
					error: '이미 존재하는 초대이거나 학원 선택이 변경되었습니다. 새로고침 후 확인하세요.'
				});
			return { localInviteCreated: true };
		}
		const fd = await request.formData();
		const roleRaw = fd.get('role')?.toString()?.trim() ?? '';
		if (!SETTINGS_INVITE_ROLES.includes(roleRaw as InviteRole)) {
			return fail(400, { error: '허용되지 않은 초대 역할입니다.' });
		}

		const academyId = locals.activeAcademyId;
		if (!academyId) return error(403, '활성 학원이 없습니다.');
		return createAcademyInvite({
			academyId,
			localsUserId: locals.user?.id,
			formData: fd,
			urlOrigin: url.origin,
			redirectPath: REDIRECT_PATH
		});
	},
	resendInvite: async ({ request, locals, url }) => {
		ensureAcademySettingsAccess(locals);
		if (isSqliteSimulationMode())
			return fail(403, {
				error: 'SQLite 로컬 초대는 외부 발송 및 재발송을 지원하지 않습니다.'
			});
		const academyId = locals.activeAcademyId;
		if (!academyId) return error(403, '활성 학원이 없습니다.');
		return resendAcademyInvite({
			academyId,
			formData: await request.formData(),
			urlOrigin: url.origin,
			redirectPath: REDIRECT_PATH
		});
	}
};
