import { isSqliteSimulationMode } from '$lib/server/simulation-mode';
import { building } from '$app/environment';
import { svelteKitHandler } from 'better-auth/svelte-kit';
import { betterAuth } from 'better-auth';
import { getAuth, isMockAuthMode } from '$lib/server/auth';
import {
	ACTIVE_ACADEMY_COOKIE,
	resolveActiveAcademyContext,
	simulationRouteAllowed
} from '$lib/server/active-academy';
import { simulationExpiredStaffRole } from '$lib/simulation/sqlite';
import { isTrialExpiredRedirectExcluded } from '$lib/server/academy-trial';
import { needsTermsAcceptance, shouldSkipTermsGate } from '$lib/server/terms-gate';
import { error, redirect, type Handle } from '@sveltejs/kit';

type AuthInstance = ReturnType<typeof betterAuth>;

async function attachAcademyMembership(event: Parameters<Handle>[0]['event']) {
	event.locals.academyMembership = null;
	event.locals.activeAcademyId = undefined;
	event.locals.simulationAcademyId = isSqliteSimulationMode() ? null : undefined;
	event.locals.academyOperationalStatus = undefined;
	const uid = event.locals.user?.id;
	if (!uid) return;

	try {
		const cookieHex = event.cookies.get(ACTIVE_ACADEMY_COOKIE);
		const resolved = await resolveActiveAcademyContext(uid, cookieHex);
		if (!resolved) return;
		event.locals.academyMembership = resolved.membership;
		event.locals.activeAcademyId = resolved.academyId;
		event.locals.simulationAcademyId = resolved.simulationAcademyId;
		event.locals.academyOperationalStatus = resolved.academyOperationalStatus;
	} catch (e) {
		console.warn('[hooks] academyMembership resolve skipped', e);
	}
}

function enforceSimulationRoute(locals: App.Locals, route: string | null) {
	if (
		isSqliteSimulationMode() &&
		!simulationRouteAllowed(
			locals.simulationAcademyId,
			locals.academyMembership?.role ?? null,
			route
		)
	)
		error(
			403,
			'선택한 학원에서 아직 지원하지 않는 시뮬레이션 경로입니다. 대시보드에서 학원을 전환하세요.'
		);
}

function hasAcademyAdminRole(locals: App.Locals): boolean {
	return locals.academyMembership?.role === 'academy_admin';
}

export const handle: Handle = async ({ event, resolve }) => {
	event.locals.user = null;
	event.locals.session = null;
	event.locals.academyMembership = null;
	event.locals.activeAcademyId = undefined;
	event.locals.academyOperationalStatus = undefined;

	if (isMockAuthMode()) {
		const bundle = (await getAuth().api.getSession({
			headers: event.request.headers
		})) as { user: App.Locals['user']; session: App.Locals['session'] };
		event.locals.user = bundle.user;
		event.locals.session = bundle.session;
		await attachAcademyMembership(event);
		// Expired staff are excluded from the working membership context.
		// Identify only the persisted, explicitly selected expired membership for the notice.
		if (isSqliteSimulationMode() && !event.locals.academyMembership && event.locals.user) {
			const selected = event.cookies.get(ACTIVE_ACADEMY_COOKIE);
			const expiredRole = selected
				? simulationExpiredStaffRole(event.locals.user.id, selected)
				: null;
			if (selected && expiredRole) {
				const read = ['GET', 'HEAD'].includes(event.request.method);
				if (event.route.id === '/trial-expired' && event.url.pathname === '/trial-expired' && read)
					return resolve(event);
				if (
					simulationRouteAllowed(selected, expiredRole, event.route.id) &&
					!isTrialExpiredRedirectExcluded(event.url.pathname) &&
					!(
						event.route.id === '/' &&
						event.request.method === 'POST' &&
						event.url.search === '?/setActiveAcademy'
					)
				) {
					if (read) redirect(303, '/trial-expired');
					error(403, '체험 기간이 종료되어 스태프 업무를 이용할 수 없습니다.');
				}
			}
		}
		enforceSimulationRoute(event.locals, event.route.id);
		if (
			isSqliteSimulationMode() &&
			event.route.id === '/platform/inquiries' &&
			!['GET', 'HEAD'].includes(event.request.method) &&
			!(
				event.request.method === 'POST' &&
				['?/markContacted', '?/reject', '?/approveActive', '?/approveTrial'].includes(
					event.url.search
				)
			)
		)
			error(
				405,
				'SQLite 학원 등록 문의는 조회, 연락 완료 표시, 거절, 체험 승인과 정식 승인만 지원합니다.'
			);
		if (
			isSqliteSimulationMode() &&
			event.route.id === '/settings/members' &&
			!['GET', 'HEAD'].includes(event.request.method) &&
			!(
				event.request.method === 'POST' &&
				event.url.search === '?/createInvite' &&
				hasAcademyAdminRole(event.locals)
			)
		)
			error(405, 'SQLite 학원 멤버 화면은 조회와 로컬 초대 생성만 지원합니다.');
		return resolve(event);
	}

	const auth = getAuth() as AuthInstance;
	const bundle = await auth.api.getSession({ headers: event.request.headers });
	if (bundle) {
		event.locals.user = bundle.user;
		event.locals.session = bundle.session;

		if (
			!isMockAuthMode() &&
			event.locals.user &&
			needsTermsAcceptance(event.locals.user as { termsAcceptedAt?: Date | null })
		) {
			const path = event.url.pathname;
			if (!shouldSkipTermsGate(path)) {
				const next = `${path}${event.url.search}`;
				redirect(303, `/auth/accept-terms?next=${encodeURIComponent(next)}`);
			}
		}

		await attachAcademyMembership(event);
	}
	return svelteKitHandler({ event, resolve, auth, building });
};
