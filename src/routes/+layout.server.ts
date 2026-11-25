import { resolve } from '$app/paths';
import { error, redirect } from '@sveltejs/kit';
import {
	buildAcademySwitcherData,
	buildSimulationAcademySwitcher,
	simulationRouteAllowed,
	type AcademySwitcherData
} from '$lib/server/active-academy';
import { navLinksForRole, NAV_LINK_SQLITE_ACADEMY_SETTINGS } from '$lib/server/rbac';
import type { LayoutServerLoad } from './$types';
import { isSqliteSimulationMode } from '$lib/server/simulation-mode';

export type { AcademySwitcherData };

/** Task 4: trial 만료 시 staff 차단 redirect 제외 경로 */
function isTrialExpiredRedirectExcluded(path: string): boolean {
	if (path === '/trial-expired') return true;
	if (path === '/academy-inquiry' || path.startsWith('/academy-inquiry/')) return true;
	if (path === '/apply' || path.startsWith('/apply/')) return true;
	if (path.startsWith('/auth/')) return true;
	if (path.startsWith('/invite/')) return true;
	if (path === '/platform' || path.startsWith('/platform/')) return true;
	if (path === '/p' || path.startsWith('/p/')) return true;
	if (path === '/settings' || path.startsWith('/settings/')) return true;
	return false;
}

async function loadAcademySwitcher(locals: App.Locals): Promise<AcademySwitcherData | null> {
	if (!locals.user) return null;
	if (isSqliteSimulationMode())
		return buildSimulationAcademySwitcher(
			locals.user.id,
			locals.simulationAcademyId,
			`${resolve('/')}?/setActiveAcademy`
		);
	if (!locals.activeAcademyId) return null;
	return buildAcademySwitcherData({
		userId: locals.user.id,
		activeAcademyId: locals.activeAcademyId,
		formAction: `${resolve('/')}?/setActiveAcademy`
	});
}

export const load: LayoutServerLoad = async ({ locals, url }) => {
	const path = url.pathname;
	// Public intake must not expose a logged-in user's staff context or redirect a parent.
	if (
		isSqliteSimulationMode() &&
		(path === '/apply' ||
			path === '/apply/success' ||
			path === '/academy-inquiry' ||
			path === '/academy-inquiry/success')
	)
		return {
			user: null,
			academyRole: null,
			navLinks: [],
			portalBrand: null,
			academySwitcher: null,
			simulationScopeLimited: false
		};
	const portal = path === '/p' || path.startsWith('/p/');
	const membership = locals.academyMembership ?? null;
	const academySwitcher = await loadAcademySwitcher(locals);
	const limitedSimulation =
		isSqliteSimulationMode() && locals.simulationAcademyId !== 'academy-demo';
	const links = [...navLinksForRole(membership?.role ?? null)].filter(
		(link) =>
			(!limitedSimulation &&
				!(
					isSqliteSimulationMode() &&
					(link.href === '/communications' || link.href === '/leads')
				)) ||
			simulationRouteAllowed(locals.simulationAcademyId, membership?.role ?? null, link.href)
	);
	if (
		isSqliteSimulationMode() &&
		membership?.role === 'academy_admin' &&
		locals.simulationAcademyId
	)
		links.push(NAV_LINK_SQLITE_ACADEMY_SETTINGS);
	if (limitedSimulation && path === '/')
		return {
			user: locals.user,
			academyRole: membership?.role ?? null,
			navLinks: links,
			portalBrand: null,
			academySwitcher,
			simulationScopeLimited: true
		};

	if (portal) {
		if (!locals.user) {
			error(401, '로그인이 필요합니다.');
		}
		if (!membership) {
			error(403, '이 학원에 등록된 멤버십이 없습니다. 관리자에게 문의하세요.');
		}
		if (membership.role !== 'parent') {
			redirect(303, '/');
		}
		return {
			user: locals.user,
			academyRole: membership.role,
			navLinks: [...navLinksForRole('parent')],
			portalBrand: '학부모 포털' as const,
			simulationScopeLimited: false,
			academySwitcher
		};
	}

	if (membership?.role === 'parent') {
		redirect(303, '/p');
	}

	if (
		!portal &&
		membership &&
		locals.academyOperationalStatus === 'trial_locked' &&
		membership.role !== 'super_admin' &&
		!isTrialExpiredRedirectExcluded(path)
	) {
		redirect(303, '/trial-expired');
	}

	if (
		!portal &&
		membership &&
		locals.academyOperationalStatus === 'inactive' &&
		membership.role !== 'super_admin'
	) {
		error(
			403,
			'비활성 학원에서는 전체관리자만 스태프 메뉴를 이용할 수 있습니다. 내비에서 활성 학원으로 전환해 주세요.'
		);
	}

	return {
		user: locals.user,
		academyRole: membership?.role ?? null,
		navLinks: links,
		simulationScopeLimited: limitedSimulation,
		portalBrand: null,
		academySwitcher
	};
};
