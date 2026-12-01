import { error, fail, redirect } from '@sveltejs/kit';
import { Types } from 'mongoose';
import { isOidHex } from '$lib/server/active-academy';
import { isMockAuthMode, liveBetterAuthUserExists } from '$lib/server/auth';
import connectDB from '$lib/server/db';
import { AcademyMembership } from '$lib/server/models/academy-membership';
import { AcademyInvite } from '$lib/server/models/academy-invite';
import { assertTeacherLinkValid } from '$lib/server/teacher-membership-link';
import { ensurePlatformSuperAdmin, type AcademyRole } from '$lib/server/rbac';
import {
	createAcademyInvite,
	type InviteRole,
	INVITE_ROLES,
	loadMembersPageData,
	parseAcademyIdParam,
	resendAcademyInvite
} from '$lib/server/academy-members-invite';
import type { Actions, PageServerLoad } from './$types';
import { isSqliteSimulationMode } from '$lib/server/simulation-mode';
import { validDirectoryFields } from '$lib/server/sqlite-student-scope';
import { simulationAcademyMembersData, simulationMutateMember } from '$lib/simulation/sqlite';

async function mutateSimulationMember(
	request: Request,
	locals: App.Locals,
	membership: ReturnType<typeof ensurePlatformSuperAdmin>,
	academyId: string,
	action: 'add' | 'remove' | 'link'
) {
	let fd: FormData;
	try {
		fd = await request.formData();
	} catch {
		return fail(400, { error: '잘못된 멤버 입력입니다.' });
	}
	const fields =
		action === 'add'
			? ['userId', 'role', 'linkedTeacherId']
			: action === 'remove'
				? ['userId', 'role']
				: ['userId', 'linkedTeacherId'];
	if (!validDirectoryFields(fd, fields)) return fail(400, { error: '잘못된 멤버 입력입니다.' });
	let result: ReturnType<typeof simulationMutateMember>;
	try {
		result = simulationMutateMember(
			locals.user!.id,
			locals.simulationAcademyId,
			membership.role,
			academyId,
			action,
			fd.get('userId')?.toString().trim() ?? '',
			fd.get('role')?.toString().trim() ?? '',
			fd.get('linkedTeacherId')?.toString().trim() ?? ''
		);
	} catch {
		return fail(500, { error: '멤버 정보를 변경하지 못했습니다.' });
	}
	if (result) return fail(result.status, { error: result.error });
	redirect(303, `/platform/academies/${academyId}/members`);
}

export const load: PageServerLoad = async ({ params, locals, url }) => {
	const membership = ensurePlatformSuperAdmin(locals);
	if (isSqliteSimulationMode()) {
		const data = simulationAcademyMembersData(
			locals.user!.id,
			locals.simulationAcademyId,
			membership.role,
			params.academyId
		);
		if (data === null) error(403, '플랫폼 멤버 조회 권한이 없습니다.');
		if (!data) error(404, '학원을 찾을 수 없습니다.');
		return data;
	}
	const academyId = parseAcademyIdParam(params.academyId);
	if (!academyId) redirect(303, '/platform/academies');
	return loadMembersPageData(academyId, url);
};

export const actions: Actions = {
	addMember: async ({ request, locals, params }) => {
		const membership = ensurePlatformSuperAdmin(locals);
		if (isSqliteSimulationMode())
			return mutateSimulationMember(request, locals, membership, params.academyId, 'add');
		const academyId = parseAcademyIdParam(params.academyId);
		if (!academyId) return fail(400, { error: '잘못된 학원 ID입니다.' });
		const fd = await request.formData();
		const userId = fd.get('userId')?.toString()?.trim() ?? '';
		const roleRaw = fd.get('role')?.toString()?.trim() ?? '';
		if (!userId || userId.length > 128) {
			return fail(400, { error: 'Better Auth 사용자 ID(128자 이내)를 입력하세요.' });
		}
		if (!isMockAuthMode()) {
			const exists = await liveBetterAuthUserExists(userId);
			if (!exists) {
				return fail(400, {
					error: 'Better Auth에 등록된 사용자 ID가 아닙니다. 먼저 계정을 생성하세요.'
				});
			}
		}
		if (!INVITE_ROLES.includes(roleRaw as InviteRole)) {
			return fail(400, { error: '허용되지 않은 역할입니다.' });
		}
		await connectDB();
		const dup = await AcademyMembership.exists({ userId, academyId });
		if (dup) {
			return fail(400, { error: '이미 이 학원에 대한 멤버십이 있습니다.' });
		}
		let linkedTeacherId: Types.ObjectId | undefined;
		if (roleRaw === 'teacher') {
			const ltRaw = fd.get('linkedTeacherId')?.toString()?.trim() ?? '';
			if (ltRaw && isOidHex(ltRaw)) {
				const tid = new Types.ObjectId(ltRaw);
				const chk = await assertTeacherLinkValid(academyId, tid, userId);
				if (!chk.ok) return fail(400, { error: chk.error });
				linkedTeacherId = tid;
			}
		}
		await AcademyMembership.create({
			userId,
			academyId,
			role: roleRaw as InviteRole,
			...(linkedTeacherId ? { linkedTeacherId } : {})
		});
		redirect(303, `/platform/academies/${academyId.toHexString()}/members`);
	},
	updateLinkedTeacher: async ({ request, locals, params }) => {
		const membership = ensurePlatformSuperAdmin(locals);
		if (isSqliteSimulationMode())
			return mutateSimulationMember(request, locals, membership, params.academyId, 'link');
		const academyId = parseAcademyIdParam(params.academyId);
		if (!academyId) return fail(400, { error: '잘못된 학원 ID입니다.' });
		const fd = await request.formData();
		const userId = fd.get('userId')?.toString()?.trim() ?? '';
		if (!userId) {
			return fail(400, { error: '사용자 ID가 필요합니다.' });
		}
		const ltRaw = fd.get('linkedTeacherId')?.toString()?.trim() ?? '';
		await connectDB();
		const mem = await AcademyMembership.findOne({ userId, academyId }).lean();
		if (!mem) {
			return fail(404, { error: '멤버십을 찾을 수 없습니다.' });
		}
		if ((mem.role as AcademyRole) !== 'teacher') {
			return fail(400, { error: '강사(teacher) 멤버십만 강사 프로필을 연결할 수 있습니다.' });
		}
		if (!ltRaw) {
			await AcademyMembership.updateOne({ userId, academyId }, { $unset: { linkedTeacherId: 1 } });
			redirect(303, `/platform/academies/${academyId.toHexString()}/members`);
		}
		if (!isOidHex(ltRaw)) {
			return fail(400, { error: '강사 ID 형식이 올바르지 않습니다.' });
		}
		const tid = new Types.ObjectId(ltRaw);
		const chk = await assertTeacherLinkValid(academyId, tid, userId);
		if (!chk.ok) return fail(400, { error: chk.error });
		await AcademyMembership.updateOne({ userId, academyId }, { $set: { linkedTeacherId: tid } });
		redirect(303, `/platform/academies/${academyId.toHexString()}/members`);
	},
	removeMember: async ({ request, locals, params }) => {
		const membership = ensurePlatformSuperAdmin(locals);
		if (isSqliteSimulationMode())
			return mutateSimulationMember(request, locals, membership, params.academyId, 'remove');
		const academyId = parseAcademyIdParam(params.academyId);
		if (!academyId) return fail(400, { error: '잘못된 학원 ID입니다.' });
		const fd = await request.formData();
		const userId = fd.get('userId')?.toString()?.trim() ?? '';
		const roleRaw = fd.get('role')?.toString()?.trim() ?? '';
		if (!userId || !roleRaw) {
			return fail(400, { error: '삭제 대상이 올바르지 않습니다.' });
		}
		await connectDB();
		if (roleRaw === 'super_admin') {
			const n = await AcademyMembership.countDocuments({ academyId, role: 'super_admin' });
			if (n <= 1) {
				return fail(400, {
					error: '이 학원의 마지막 전체관리자(super_admin) 멤버십은 삭제할 수 없습니다.'
				});
			}
		}
		const del = await AcademyMembership.deleteOne({ userId, academyId });
		if (del.deletedCount === 0) {
			return fail(404, { error: '멤버십을 찾을 수 없습니다.' });
		}
		redirect(303, `/platform/academies/${academyId.toHexString()}/members`);
	},
	createInvite: async ({ request, locals, params, url }) => {
		ensurePlatformSuperAdmin(locals);
		if (isSqliteSimulationMode())
			return fail(403, { error: 'SQLite 시뮬레이션에서 플랫폼 초대는 지원하지 않습니다.' });
		const academyId = parseAcademyIdParam(params.academyId);
		if (!academyId) return fail(400, { error: '잘못된 학원 ID입니다.' });
		const fd = await request.formData();
		return createAcademyInvite({
			academyId,
			localsUserId: locals.user?.id,
			formData: fd,
			urlOrigin: url.origin,
			redirectPath: `/platform/academies/${academyId.toHexString()}/members`
		});
	},
	resendInvite: async ({ request, locals, params, url }) => {
		ensurePlatformSuperAdmin(locals);
		if (isSqliteSimulationMode())
			return fail(403, { error: 'SQLite 시뮬레이션에서 플랫폼 초대는 지원하지 않습니다.' });
		const academyId = parseAcademyIdParam(params.academyId);
		if (!academyId) return fail(400, { error: '잘못된 학원 ID입니다.' });
		const fd = await request.formData();
		return resendAcademyInvite({
			academyId,
			formData: fd,
			urlOrigin: url.origin,
			redirectPath: `/platform/academies/${academyId.toHexString()}/members`
		});
	},
	revokeInvite: async ({ request, locals, params }) => {
		ensurePlatformSuperAdmin(locals);
		if (isSqliteSimulationMode())
			return fail(403, { error: 'SQLite 시뮬레이션에서 플랫폼 초대는 지원하지 않습니다.' });
		const academyId = parseAcademyIdParam(params.academyId);
		if (!academyId) return fail(400, { error: '잘못된 학원 ID입니다.' });
		const fd = await request.formData();
		const idRaw = fd.get('inviteId')?.toString()?.trim() ?? '';
		if (!isOidHex(idRaw)) {
			return fail(400, { error: '잘못된 초대 ID입니다.' });
		}
		await connectDB();
		const oid = new Types.ObjectId(idRaw);
		const del = await AcademyInvite.deleteOne({ _id: oid, academyId });
		if (del.deletedCount === 0) {
			return fail(404, { error: '초대를 찾을 수 없습니다.' });
		}
		redirect(303, `/platform/academies/${academyId.toHexString()}/members`);
	}
};
