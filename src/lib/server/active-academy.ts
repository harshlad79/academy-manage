import { Types } from 'mongoose';
import { isTrialExpired } from '$lib/server/academy-trial';
import connectDB from '$lib/server/db';
import { getDefaultAcademyId } from '$lib/server/dev-academy';
import { Academy } from '$lib/server/models/academy';
import type { AcademyStatus } from '$lib/server/models/academy';
import { AcademyMembership } from '$lib/server/models/academy-membership';
import type { AcademyMembershipLocals, AcademyRole } from '$lib/server/rbac';
import { isSqliteSimulationMode } from '$lib/server/simulation-mode';
import { simulationMemberships } from '$lib/simulation/sqlite';

export type AcademyOperationalStatus = 'active' | 'inactive' | 'trial_locked';

export type AcademyStatusMapEntry = {
	status: AcademyStatus;
	trialEndsAt?: Date | null;
};

/** 브라우저에 저장하는 활성 학원 ObjectId(hex). httpOnly 쿠키. */
export const ACTIVE_ACADEMY_COOKIE = 'active_academy_id';

export function isOidHex(s: string): boolean {
	return /^[a-f\d]{24}$/i.test(s.trim());
}

/** 비활성·trial 만료 학원은 `super_admin` 멤버십만 업무 맥락으로 사용. */
export function academyAllowsStaffContext(
	academyStatus: AcademyStatus | undefined,
	role: AcademyRole,
	trialEndsAt?: Date | null,
	now?: Date
): boolean {
	if (!academyStatus) return false;
	if (academyStatus === 'active') return true;
	if (academyStatus === 'trial') {
		if (isTrialExpired('trial', trialEndsAt, now)) return role === 'super_admin';
		return true;
	}
	return role === 'super_admin';
}

/**
 * 쿠키·기본 학원 해석 및 전환에 사용.
 * 비활성·trial 만료 학원은 `super_admin`(업무) 또는 `parent`(포털 열람)만 허용.
 */
export function academyAllowsResolvedContext(
	academyStatus: AcademyStatus | undefined,
	role: AcademyRole,
	trialEndsAt?: Date | null,
	now?: Date
): boolean {
	if (!academyStatus) return false;
	if (academyStatus === 'active') return true;
	if (academyStatus === 'trial') {
		if (isTrialExpired('trial', trialEndsAt, now)) {
			return role === 'super_admin' || role === 'parent';
		}
		return true;
	}
	return role === 'super_admin' || role === 'parent';
}

/** 스태프 레이아웃 가드·배너용 운영 상태 */
export function deriveAcademyOperationalStatus(
	academyStatus: AcademyStatus | undefined,
	trialEndsAt?: Date | null,
	now?: Date
): AcademyOperationalStatus {
	if (academyStatus === 'inactive') return 'inactive';
	if (academyStatus === 'trial' && isTrialExpired('trial', trialEndsAt, now)) {
		return 'trial_locked';
	}
	return 'active';
}

export type ResolvedAcademyContext = {
	academyId?: Types.ObjectId;
	simulationAcademyId?: string;
	membership: AcademyMembershipLocals;
	/** 스태프 레이아웃 가드·배너용 */
	academyOperationalStatus: AcademyOperationalStatus;
};

type MemRow = {
	academyId: Types.ObjectId;
	role: AcademyRole;
	linkedTeacherId?: Types.ObjectId;
};

async function loadAcademyStatusMap(
	academyIds: Types.ObjectId[]
): Promise<Map<string, AcademyStatusMapEntry>> {
	if (academyIds.length === 0) return new Map();
	const docs = await Academy.find({ _id: { $in: academyIds } })
		.select('status trialEndsAt')
		.lean();
	const m = new Map<string, AcademyStatusMapEntry>();
	for (const d of docs) {
		m.set(d._id.toString(), { status: d.status, trialEndsAt: d.trialEndsAt });
	}
	return m;
}

async function rowUsable(
	row: MemRow,
	statusMap: Map<string, AcademyStatusMapEntry>
): Promise<boolean> {
	const entry = statusMap.get(row.academyId.toString());
	return academyAllowsResolvedContext(entry?.status, row.role, entry?.trialEndsAt);
}

function toContext(
	row: MemRow,
	statusMap: Map<string, AcademyStatusMapEntry>
): ResolvedAcademyContext {
	const entry = statusMap.get(row.academyId.toString());
	const academyOperationalStatus = deriveAcademyOperationalStatus(
		entry?.status,
		entry?.trialEndsAt
	);
	return {
		academyId: row.academyId,
		membership: {
			role: row.role,
			linkedTeacherId: row.linkedTeacherId?.toString() ?? null
		},
		academyOperationalStatus
	};
}

/**
 * 쿠키(유효·멤버십·학원 상태) → 기본 학원 → 그 외 멤버십 순으로,
 * **비활성 학원은 super_admin 또는 parent 만** 선택된다.
 */
export async function resolveActiveAcademyContext(
	userId: string,
	cookieAcademyIdHex: string | undefined
): Promise<ResolvedAcademyContext | null> {
	if (isSqliteSimulationMode()) {
		const rows = simulationMemberships(userId);
		// A stale explicit selection must not fall back to a different tenant.
		const row =
			cookieAcademyIdHex === undefined
				? (rows.find((r) => r.academyId === 'academy-demo') ?? rows[0])
				: rows.find((r) => r.academyId === cookieAcademyIdHex);
		if (!row) return null;
		return {
			simulationAcademyId: row.academyId,
			membership: { role: row.role, linkedTeacherId: row.linkedTeacherId },
			academyOperationalStatus:
				row.status === 'inactive'
					? 'inactive'
					: row.status === 'trial' &&
						  row.trialEndsAt !== null &&
						  (!Number.isFinite(Date.parse(row.trialEndsAt)) ||
								Date.parse(row.trialEndsAt) < Date.now())
						? 'trial_locked'
						: 'active'
		};
	}
	await connectDB();
	const defaultId = getDefaultAcademyId();
	const cookieTrim = cookieAcademyIdHex?.trim();

	const allRows = await AcademyMembership.find({ userId }).sort({ createdAt: 1 }).lean();
	if (allRows.length === 0) return null;

	const ids = [...new Set(allRows.map((r) => r.academyId.toString()))].map(
		(s) => new Types.ObjectId(s)
	);
	const statusMap = await loadAcademyStatusMap(ids);

	const tryIds: Types.ObjectId[] = [];
	const seen = new Set<string>();
	const push = (id: Types.ObjectId) => {
		const k = id.toString();
		if (seen.has(k)) return;
		seen.add(k);
		tryIds.push(id);
	};
	if (cookieTrim && isOidHex(cookieTrim)) push(new Types.ObjectId(cookieTrim));
	push(defaultId);

	for (const aid of tryIds) {
		const raw = await AcademyMembership.findOne({ userId, academyId: aid }).lean();
		if (!raw) continue;
		const row: MemRow = {
			academyId: raw.academyId,
			role: raw.role as AcademyRole,
			linkedTeacherId: raw.linkedTeacherId
		};
		if (await rowUsable(row, statusMap)) return toContext(row, statusMap);
	}

	for (const raw of allRows) {
		const row: MemRow = {
			academyId: raw.academyId,
			role: raw.role as AcademyRole,
			linkedTeacherId: raw.linkedTeacherId
		};
		if (await rowUsable(row, statusMap)) return toContext(row, statusMap);
	}

	return null;
}

export type AcademySwitcherItem = { id: string; name: string; status: string };

export type AcademySwitcherData = {
	formAction: string;
	currentId: string;
	items: AcademySwitcherItem[];
};

export async function buildAcademySwitcherData(options: {
	userId: string;
	activeAcademyId: Types.ObjectId;
	formAction: string;
}): Promise<AcademySwitcherData | null> {
	const { userId, activeAcademyId, formAction } = options;
	await connectDB();
	const mems = await AcademyMembership.find({ userId }).lean();
	if (mems.length === 0) return null;
	const ids = [...new Set(mems.map((m) => m.academyId.toString()))].map(
		(s) => new Types.ObjectId(s)
	);
	const statusMap = await loadAcademyStatusMap(ids);
	const usable = new Set<string>();
	for (const m of mems) {
		const entry = statusMap.get(m.academyId.toString());
		if (academyAllowsResolvedContext(entry?.status, m.role as AcademyRole, entry?.trialEndsAt)) {
			usable.add(m.academyId.toString());
		}
	}
	if (usable.size < 2) return null;
	const docs = await Academy.find({
		_id: { $in: [...usable].map((s) => new Types.ObjectId(s)) }
	})
		.select('name status')
		.sort({ name: 1 })
		.lean();
	return {
		formAction,
		currentId: activeAcademyId.toString(),
		items: docs.map((d) => ({
			id: d._id.toString(),
			name: d.name,
			status: d.status
		}))
	};
}

/** Non-demo simulation paths are admitted only where tenant scope has been implemented. */
export function simulationRouteAllowed(
	academyId: string | null | undefined,
	role: AcademyRole | null,
	route: string | null
): boolean {
	if (route === '/invite/accept') return false;
	if (route === '/academy-inquiry' || route === '/academy-inquiry/success') return true;
	if (route === '/' || route === '/apply' || route === '/apply/success') return true;
	if (!academyId || !role) return false;
	if (route === '/p' || route === '/p/settings' || route === '/p/receipt/[id]')
		return role === 'parent';
	if (route === '/platform' || route?.startsWith('/platform/'))
		return academyId === 'academy-demo' && role === 'super_admin';
	if (route === '/settings/academy') return role === 'academy_admin';
	if (route === '/settings/members')
		return role === 'academy_admin' || (role === 'super_admin' && academyId === 'academy-demo');
	if (route === '/communications' || route === '/leads' || route === '/leads/[id]')
		return role === 'academy_admin' || role === 'office';
	if (route === '/attendance/parent-links/[id]') return role === 'teacher';
	if (role === 'parent' || route?.startsWith('/p/')) return false;
	if (route === '/attendance' || route === '/makeups')
		return ['academy_admin', 'office', 'super_admin', 'teacher'].includes(role);
	if (academyId === 'academy-demo') return true;
	if (
		route === '/reports' ||
		route === '/reports/course-revenue' ||
		route === '/reports/course-revenue/export'
	)
		return true;
	return (
		(route === '/payments' ||
			route === '/students' ||
			route === '/students/[id]/edit' ||
			route === '/teachers' ||
			route === '/teachers/[id]/edit' ||
			route === '/courses' ||
			route === '/courses/[id]/edit' ||
			route === '/enrollments') &&
		['academy_admin', 'office', 'super_admin'].includes(role)
	);
}

export function buildSimulationAcademySwitcher(
	userId: string,
	currentId: string | null | undefined,
	formAction: string
): AcademySwitcherData | null {
	const rows = simulationMemberships(userId);
	if (rows.length === 0 || (currentId && rows.length < 2)) return null;
	return {
		formAction,
		currentId: currentId ?? '',
		items: rows.map((row) => ({ id: row.academyId, name: row.academyName, status: row.status }))
	};
}
