import { error, fail } from '@sveltejs/kit';
import { withAcademyScope } from '$lib/server/academy-scope';
import { formatSeoulDateString, isYmdSeoulCalendarDate } from '$lib/server/date-seoul';
import { Course } from '$lib/server/models/course';
import { Enrollment } from '$lib/server/models/enrollment';
import { MakeupSession } from '$lib/server/models/makeup-session';
import { isPopulatedIdName } from '$lib/server/mongo-populate-guards';
import {
	ensureStaffAcademyMember,
	failFromGate,
	gateAttendanceWriteAction,
	isElevatedStaffRole
} from '$lib/server/rbac';
import type { Actions, PageServerLoad } from './$types';
import { isSqliteSimulationMode } from '$lib/server/simulation-mode';
import { Types } from 'mongoose';
import {
	simulationCreateMakeup,
	simulationDeleteMakeup,
	simulationMakeupData,
	type SimulationMakeupScope
} from '$lib/simulation/sqlite';

function isOid(id: string) {
	return /^[a-f\d]{24}$/i.test(id);
}

const MAX_DESC = 2000;

function validOptionalTime(s: string): boolean {
	const t = s.trim();
	if (!t) return true;
	const m = t.match(/^(\d{1,2}):(\d{2})$/);
	if (!m) return false;
	const h = Number(m[1]);
	const min = Number(m[2]);
	return h >= 0 && h <= 23 && min >= 0 && min <= 59;
}

function sqliteMakeupScope(locals: App.Locals): SimulationMakeupScope | null {
	const member = locals.academyMembership;
	if (!locals.user?.id || !locals.simulationAcademyId || !member) return null;
	return {
		userId: locals.user.id,
		academyId: locals.simulationAcademyId,
		role: member.role,
		linkedTeacherId: member.linkedTeacherId
	};
}

function validMakeupFields(data: FormData, allowed: string[]): boolean {
	return [...data.entries()].every(
		([key, value]) =>
			allowed.includes(key) && typeof value === 'string' && data.getAll(key).length === 1
	);
}

export const load: PageServerLoad = async ({ url, locals }) => {
	const membership = ensureStaffAcademyMember(locals);
	const today = formatSeoulDateString();
	const courseFilterParam = url.searchParams.get('courseId')?.trim() ?? '';
	if (isSqliteSimulationMode()) {
		const scope = sqliteMakeupScope(locals);
		if (!scope) error(403, '접근 권한이 없습니다.');
		const result = simulationMakeupData(courseFilterParam, scope);
		if (!result) error(403, '접근 권한이 없습니다.');
		return { ...result, today };
	}

	try {
		const { academyId } = await withAcademyScope();
		const elevated = isElevatedStaffRole(membership.role);
		// Use the same academy/teacher course scope for options and all student data.
		const courseRows = elevated
			? await Course.find({ academyId }).sort({ name: 1 }).lean()
			: membership.linkedTeacherId && isOid(membership.linkedTeacherId)
				? await Course.find({
						academyId,
						teacherId: new Types.ObjectId(membership.linkedTeacherId)
					})
						.sort({ name: 1 })
						.lean()
				: [];
		const courses = courseRows.map((c) => ({ id: c._id.toString(), name: c.name }));
		const selected = isOid(courseFilterParam)
			? courseRows.find((c) => c._id.toString() === courseFilterParam.toLowerCase())
			: undefined;

		// A teacher's explicit unknown/unauthorized course is denied, as in SQLite.
		// A valid foreign/unknown course ID is also denied for elevated staff.
		// Preserve the existing elevated malformed-filter fallback.
		if (courseFilterParam && !selected && (!elevated || isOid(courseFilterParam))) {
			return {
				today,
				rows: [],
				courses: [],
				courseFilterId: courseFilterParam,
				enrollmentOptions: [],
				dbError: '접근 권한이 없습니다.'
			};
		}

		const courseIds = selected ? [selected._id] : courseRows.map((c) => c._id);
		const empty = {
			today,
			rows: [],
			courses,
			courseFilterId: courseFilterParam,
			enrollmentOptions: [],
			dbError: null
		};
		if (courseIds.length === 0) return empty;
		const enrollmentIds = (
			await Enrollment.find({ academyId, courseId: { $in: courseIds } })
				.select('_id')
				.lean()
		).map((e) => e._id);
		if (enrollmentIds.length === 0) return empty;
		const listFilter = { academyId, enrollmentId: { $in: enrollmentIds } };

		const makeupRows = await MakeupSession.find(listFilter)
			.sort({ sessionDate: -1, sessionTime: -1, createdAt: -1 })
			.populate({
				path: 'enrollmentId',
				populate: [
					{ path: 'studentId', select: 'name' },
					{ path: 'courseId', select: 'name' }
				]
			})
			.limit(200)
			.lean();

		const rows = makeupRows.map((m) => {
			const en = m.enrollmentId;
			let studentName = '—';
			let courseName = '—';
			if (en && typeof en === 'object' && 'studentId' in en && 'courseId' in en) {
				const st = (en as { studentId: unknown }).studentId;
				const co = (en as { courseId: unknown }).courseId;
				if (isPopulatedIdName(st)) studentName = st.name;
				if (isPopulatedIdName(co)) courseName = co.name;
			}
			return {
				id: m._id.toString(),
				studentName,
				courseName,
				sessionDate: m.sessionDate,
				sessionTime: m.sessionTime?.trim() || '',
				description: m.description,
				createdAt: m.createdAt?.toISOString() ?? ''
			};
		});

		const enrs = await Enrollment.find({ academyId, _id: { $in: enrollmentIds } })
			.populate('studentId')
			.populate('courseId')
			.sort({ createdAt: -1 })
			.limit(500)
			.lean();
		const enrollmentOptions = enrs.map((row) => {
			const st = isPopulatedIdName(row.studentId) ? row.studentId : null;
			const co = isPopulatedIdName(row.courseId) ? row.courseId : null;
			const label =
				st && co ? `${st.name} · ${co.name}` : (st?.name ?? co?.name ?? row._id.toString());
			return { id: row._id.toString(), label };
		});

		return {
			today,
			rows,
			courses,
			courseFilterId: courseFilterParam,
			enrollmentOptions,
			dbError: null as string | null
		};
	} catch (e) {
		console.error('[makeups load]', e);
		return {
			today,
			rows: [] as {
				id: string;
				studentName: string;
				courseName: string;
				sessionDate: string;
				sessionTime: string;
				description: string;
				createdAt: string;
			}[],
			courses: [] as { id: string; name: string }[],
			courseFilterId: courseFilterParam,
			enrollmentOptions: [] as { id: string; label: string }[],
			dbError: 'MongoDB에 연결할 수 없습니다. DB를 띄우고 시드한 뒤 다시 시도하세요.'
		};
	}
};

async function loadCourseTeacherForEnrollment(
	academyId: Types.ObjectId,
	enrollmentId: string
): Promise<{ teacherId: Types.ObjectId } | null> {
	const en = await Enrollment.findOne({ _id: enrollmentId, academyId }).lean();
	if (!en) return null;
	const co = await Course.findOne({ _id: en.courseId, academyId }).select('teacherId').lean();
	if (!co) return null;
	return { teacherId: co.teacherId };
}

export const actions: Actions = {
	create: async ({ request, locals }) => {
		let academyId;
		if (isSqliteSimulationMode()) {
			const scope = sqliteMakeupScope(locals);
			if (!scope) return fail(403, { error: '담당 수강만 처리할 수 있습니다.' });
			const data = await request.formData();
			if (!validMakeupFields(data, ['enrollmentId', 'sessionDate', 'sessionTime', 'description']))
				return fail(400, { error: '보강 입력이 올바르지 않습니다.' });
			const enrollmentId = String(data.get('enrollmentId') ?? '').trim();
			const sessionDate = String(data.get('sessionDate') ?? '').trim();
			const sessionTime = String(data.get('sessionTime') ?? '').trim();
			const description = String(data.get('description') ?? '').trim();
			if (!enrollmentId) return fail(400, { error: '수강을 선택하세요.' });
			if (!isYmdSeoulCalendarDate(sessionDate))
				return fail(400, { error: '보강일(날짜)가 올바르지 않습니다.' });
			if (!validOptionalTime(sessionTime))
				return fail(400, { error: '시간은 HH:mm 형식이거나 비워 두세요.' });
			if (!description) return fail(400, { error: '설명을 입력하세요.' });
			if (description.length > MAX_DESC)
				return fail(400, { error: `설명은 ${MAX_DESC}자 이하로 입력하세요.` });
			try {
				const result = simulationCreateMakeup(
					scope,
					enrollmentId,
					sessionDate,
					sessionTime,
					description
				);
				if (result === 'forbidden') return fail(403, { error: '담당 수강만 처리할 수 있습니다.' });
				if (result === 'invalid') return fail(400, { error: '보강 입력이 올바르지 않습니다.' });
				return { success: true as const };
			} catch {
				return fail(500, { error: '보강 일정을 저장하지 못했습니다.' });
			}
		}
		try {
			({ academyId } = await withAcademyScope());
		} catch {
			return fail(503, { error: 'DB에 연결할 수 없습니다.' });
		}
		const data = await request.formData();
		const enrollmentId = String(data.get('enrollmentId') ?? '');
		const sessionDate = String(data.get('sessionDate') ?? '').trim();
		const sessionTimeRaw = String(data.get('sessionTime') ?? '').trim();
		const description = String(data.get('description') ?? '').trim();
		if (!isOid(enrollmentId)) return fail(400, { error: '수강을 선택하세요.' });
		if (!isYmdSeoulCalendarDate(sessionDate))
			return fail(400, { error: '보강일(날짜)가 올바르지 않습니다.' });
		if (!validOptionalTime(sessionTimeRaw))
			return fail(400, { error: '시간은 HH:mm 형식이거나 비워 두세요.' });
		if (!description) return fail(400, { error: '설명을 입력하세요.' });
		if (description.length > MAX_DESC)
			return fail(400, { error: `설명은 ${MAX_DESC}자 이하로 입력하세요.` });

		const enExists = await Enrollment.exists({ _id: enrollmentId, academyId });
		if (!enExists) return fail(400, { error: '선택한 수강이 이 학원에 없습니다.' });

		const ct = await loadCourseTeacherForEnrollment(academyId, enrollmentId);
		if (!ct) return fail(400, { error: '수강 또는 클래스를 찾을 수 없습니다.' });
		const gate = gateAttendanceWriteAction(locals, ct.teacherId);
		if (!gate.ok) return failFromGate(gate);

		await MakeupSession.create({
			academyId,
			enrollmentId,
			sessionDate,
			sessionTime: sessionTimeRaw || undefined,
			description
		});
		return { success: true as const };
	},

	delete: async ({ request, locals }) => {
		let academyId;
		if (isSqliteSimulationMode()) {
			if (!locals.user?.id) return fail(401, { error: '로그인이 필요합니다.' });
			const scope = sqliteMakeupScope(locals);
			if (!scope) return fail(403, { error: '담당 수강만 처리할 수 있습니다.' });
			const data = await request.formData();
			if (!validMakeupFields(data, ['id'])) return fail(400, { error: '잘못된 보강 ID입니다.' });
			const id = String(data.get('id') ?? '').trim();
			if (!id) return fail(400, { error: '잘못된 보강 ID입니다.' });
			try {
				const result = simulationDeleteMakeup(id, scope);
				if (result === 'forbidden') return fail(403, { error: '담당 수강만 처리할 수 있습니다.' });
				if (result === 'not_found') return fail(404, { error: '보강 일정을 찾지 못했습니다.' });
				return { success: true as const };
			} catch {
				return fail(500, { error: '보강 일정을 삭제하지 못했습니다.' });
			}
		}
		try {
			({ academyId } = await withAcademyScope());
		} catch {
			return fail(503, { error: 'DB에 연결할 수 없습니다.' });
		}
		const data = await request.formData();
		const id = String(data.get('id') ?? '');
		if (!isOid(id)) return fail(400, { error: '잘못된 보강 ID입니다.' });
		const doc = await MakeupSession.findOne({ _id: id, academyId }).lean();
		if (!doc) return fail(404, { error: '보강 일정을 찾지 못했습니다.' });
		const ct = await loadCourseTeacherForEnrollment(academyId, doc.enrollmentId.toString());
		if (!ct) return fail(400, { error: '연결 수강을 확인할 수 없습니다.' });
		const gate = gateAttendanceWriteAction(locals, ct.teacherId);
		if (!gate.ok) return failFromGate(gate);

		await MakeupSession.deleteOne({ _id: id, academyId });
		return { success: true as const };
	}
};
