import type { AcademyStatus } from '$lib/server/models/academy';

export function isTrialExpired(
	status: AcademyStatus,
	trialEndsAt: Date | undefined | null,
	now: Date = new Date()
): boolean {
	if (status !== 'trial') return false;
	if (trialEndsAt == null) return false;
	return now.getTime() > trialEndsAt.getTime();
}

export function academyBlocksStaffApp(
	status: AcademyStatus,
	trialEndsAt: Date | undefined | null,
	now?: Date
): boolean {
	return isTrialExpired(status, trialEndsAt, now);
}

export function academyBlocksExternalComms(status: AcademyStatus): boolean {
	return status === 'trial';
}

/** Task 4: trial 만료 시 staff 차단 redirect 제외 경로 */
export function isTrialExpiredRedirectExcluded(path: string): boolean {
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
