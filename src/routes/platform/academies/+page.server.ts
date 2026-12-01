import { error, fail, redirect } from '@sveltejs/kit';
import { Types } from 'mongoose';
import { isOidHex } from '$lib/server/active-academy';
import connectDB from '$lib/server/db';
import { getDefaultAcademyId } from '$lib/server/dev-academy';
import { Academy } from '$lib/server/models/academy';
import { AcademyMembership } from '$lib/server/models/academy-membership';
import { ensurePlatformSuperAdmin } from '$lib/server/rbac';
import type { Actions, PageServerLoad } from './$types';
import { isSqliteSimulationMode } from '$lib/server/simulation-mode';
import { validDirectoryFields } from '$lib/server/sqlite-student-scope';
import {
	simulationAcademiesData,
	simulationCreateAcademy,
	simulationUpdateAcademyFlags,
	simulationUpdateAcademyStatus
} from '$lib/simulation/sqlite';

const MAX_ACADEMY_NAME = 120;

export const load: PageServerLoad = async ({ locals }) => {
	const membership = ensurePlatformSuperAdmin(locals);
	const defaultAcademyIdHex = getDefaultAcademyId().toHexString();
	if (isSqliteSimulationMode()) {
		const data = simulationAcademiesData(
			locals.user!.id,
			locals.simulationAcademyId,
			membership.role
		);
		if (!data) error(403, '플랫폼 학원 조회 권한이 없습니다.');
		return data;
	}

	try {
		await connectDB();
		const rows = await Academy.find({}).sort({ name: 1 }).limit(200).lean();
		return {
			defaultAcademyIdHex,
			rows: rows.map((r) => ({
				id: r._id.toString(),
				name: r.name,
				status: r.status,
				trialEndsAt: r.trialEndsAt ? r.trialEndsAt.toISOString() : null,
				billingAutoImport: r.billingAutoImport === true,
				parentPortalEnabled: r.parentPortalEnabled !== false,
				communicationsEnabled: r.communicationsEnabled !== false
			})),
			dbError: null as string | null
		};
	} catch (e) {
		console.error('[platform/academies load]', e);
		return {
			defaultAcademyIdHex,
			rows: [] as {
				id: string;
				name: string;
				status: string;
				trialEndsAt: string | null;
				billingAutoImport: boolean;
				parentPortalEnabled: boolean;
				communicationsEnabled: boolean;
			}[],
			dbError: '학원 목록을 불러오지 못했습니다.'
		};
	}
};

const flagFields = ['billingAutoImport', 'parentPortalEnabled', 'communicationsEnabled'] as const;

async function mutateSqliteAcademy(
	request: Request,
	locals: App.Locals,
	membership: ReturnType<typeof ensurePlatformSuperAdmin>,
	action: 'active' | 'inactive' | 'flags'
) {
	let fd: FormData;
	try {
		fd = await request.formData();
	} catch {
		return fail(400, { error: '잘못된 학원 입력입니다.' });
	}
	const raw = fd.get('academyId');
	if (
		!validDirectoryFields(fd, action === 'flags' ? ['academyId', ...flagFields] : ['academyId']) ||
		typeof raw !== 'string' ||
		!raw.trim() ||
		(action === 'flags' && flagFields.some((field) => fd.has(field) && fd.get(field) !== 'on'))
	)
		return fail(400, { error: '잘못된 학원 입력입니다.' });
	const id = raw.trim();
	const actor = locals.user!.id;
	let result;
	try {
		result =
			action === 'flags'
				? simulationUpdateAcademyFlags(
						actor,
						locals.simulationAcademyId,
						membership.role,
						id,
						fd.get('billingAutoImport') === 'on',
						fd.get('parentPortalEnabled') === 'on',
						fd.get('communicationsEnabled') === 'on'
					)
				: simulationUpdateAcademyStatus(
						actor,
						locals.simulationAcademyId,
						membership.role,
						id,
						action
					);
	} catch {
		return fail(500, { error: '학원 정보를 변경하지 못했습니다.' });
	}
	if (result === 'forbidden') return fail(403, { error: '학원 변경 권한이 없습니다.' });
	if (result === 'missing') return fail(404, { error: '학원을 찾을 수 없습니다.' });
	if (result === 'conflict')
		return fail(400, { error: '비활성(inactive) 학원만 다시 활성화할 수 있습니다.' });
	if (result === 'invalid')
		return fail(400, {
			error:
				action === 'inactive' && id === 'academy-demo'
					? '개발 기본 학원(DEV_ACADEMY_ID)은 비활성화할 수 없습니다.'
					: '잘못된 학원 입력입니다.'
		});
	redirect(303, '/platform/academies');
}

export const actions: Actions = {
	createAcademy: async ({ request, locals }) => {
		const membership = ensurePlatformSuperAdmin(locals);
		if (isSqliteSimulationMode()) {
			let fd: FormData;
			try {
				fd = await request.formData();
			} catch {
				return fail(400, { error: '잘못된 학원 입력입니다.' });
			}
			const name = fd.get('name');
			if (
				!validDirectoryFields(fd, ['name']) ||
				typeof name !== 'string' ||
				!name.trim() ||
				name.trim().length > MAX_ACADEMY_NAME
			)
				return fail(400, { error: '학원 이름을 1~120자로 입력하세요.' });
			let result: ReturnType<typeof simulationCreateAcademy>;
			try {
				result = simulationCreateAcademy(
					locals.user!.id,
					locals.simulationAcademyId,
					membership.role,
					name
				);
			} catch {
				return fail(500, { error: '학원을 생성하지 못했습니다.' });
			}
			if (result === 'forbidden') return fail(403, { error: '학원 생성 권한이 없습니다.' });
			if (result === 'invalid') return fail(400, { error: '학원 이름을 1~120자로 입력하세요.' });
			redirect(303, '/platform/academies');
		}
		const fd = await request.formData();
		const name = fd.get('name')?.toString()?.trim() ?? '';
		if (!name || name.length > MAX_ACADEMY_NAME) {
			return fail(400, { error: '학원 이름을 1~120자로 입력하세요.' });
		}
		await connectDB();
		const doc = await Academy.create({ name, status: 'active' });
		await AcademyMembership.create({
			userId: locals.user!.id,
			academyId: doc._id,
			role: 'super_admin'
		});
		redirect(303, '/platform/academies');
	},
	deactivateAcademy: async ({ request, locals }) => {
		const membership = ensurePlatformSuperAdmin(locals);
		if (isSqliteSimulationMode())
			return mutateSqliteAcademy(request, locals, membership, 'inactive');
		const fd = await request.formData();
		const idRaw = fd.get('academyId')?.toString()?.trim();
		if (!idRaw || !isOidHex(idRaw)) return fail(400, { error: '잘못된 학원 ID입니다.' });
		const id = new Types.ObjectId(idRaw);
		if (id.equals(getDefaultAcademyId())) {
			return fail(400, { error: '개발 기본 학원(DEV_ACADEMY_ID)은 비활성화할 수 없습니다.' });
		}
		await connectDB();
		await Academy.updateOne({ _id: id }, { $set: { status: 'inactive' } });
		redirect(303, '/platform/academies');
	},
	updateFlags: async ({ request, locals }) => {
		const membership = ensurePlatformSuperAdmin(locals);
		if (isSqliteSimulationMode()) return mutateSqliteAcademy(request, locals, membership, 'flags');
		const fd = await request.formData();
		const idRaw = fd.get('academyId')?.toString()?.trim();
		if (!idRaw || !isOidHex(idRaw)) return fail(400, { error: '잘못된 학원 ID입니다.' });
		const id = new Types.ObjectId(idRaw);
		await connectDB();
		await Academy.updateOne(
			{ _id: id },
			{
				$set: {
					billingAutoImport: fd.get('billingAutoImport') === 'on',
					parentPortalEnabled: fd.get('parentPortalEnabled') === 'on',
					communicationsEnabled: fd.get('communicationsEnabled') === 'on'
				}
			}
		);
		redirect(303, '/platform/academies');
	},
	reactivateAcademy: async ({ request, locals }) => {
		const membership = ensurePlatformSuperAdmin(locals);
		if (isSqliteSimulationMode()) return mutateSqliteAcademy(request, locals, membership, 'active');
		const fd = await request.formData();
		const idRaw = fd.get('academyId')?.toString()?.trim();
		if (!idRaw || !isOidHex(idRaw)) return fail(400, { error: '잘못된 학원 ID입니다.' });
		const id = new Types.ObjectId(idRaw);
		await connectDB();
		const academy = await Academy.findById(id).select('status').lean();
		if (!academy) return fail(404, { error: '학원을 찾을 수 없습니다.' });
		if (academy.status !== 'inactive') {
			return fail(400, {
				error:
					'비활성(inactive) 학원만 다시 활성화할 수 있습니다. 체험(trial) 학원은 문의 큐에서 정식 전환하세요.'
			});
		}
		await Academy.updateOne({ _id: id }, { $set: { status: 'active' } });
		redirect(303, '/platform/academies');
	}
};
