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
import { simulationSettingsData } from '$lib/simulation/sqlite';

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
		return { ...data, inviteRoles: [] as InviteRole[], localReadOnly: true };
	}
	const academyId = locals.activeAcademyId;
	if (!academyId) {
		error(403, '활성 학원이 없습니다. 학원을 선택한 뒤 다시 시도하세요.');
	}
	const data = await loadMembersPageData(academyId, url);
	return {
		...data,
		localReadOnly: false,
		inviteRoles: SETTINGS_INVITE_ROLES
	};
};

export const actions: Actions = {
	createInvite: async ({ request, locals, url }) => {
		ensureAcademySettingsAccess(locals);
		if (isSqliteSimulationMode())
			return fail(403, {
				error: 'SQLite에서는 멤버 조회만 지원하며 초대 생성은 사용할 수 없습니다.'
			});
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
				error: 'SQLite에서는 멤버 조회만 지원하며 초대 재발송은 사용할 수 없습니다.'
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
