import { isSqliteSimulationMode } from '$lib/server/simulation-mode';
import { simulationParentSettings, simulationSaveParentSettings } from '$lib/simulation/sqlite';
import { error, fail, redirect } from '@sveltejs/kit';
import { betterAuth } from 'better-auth';
import { env } from '$env/dynamic/private';
import { MongoClient } from 'mongodb';
import { getAuth, isMockAuthMode } from '$lib/server/auth';
import { normalizeInvitePhone } from '$lib/server/models/academy-invite';
import { readUserProfileNotifyFields } from '$lib/server/user-profile-read';
import type { Actions, PageServerLoad } from './$types';

type ProfileFields = {
	phone?: string | null;
	smsMarketingConsentAt?: Date | null;
	emailNotifyConsentAt?: Date | null;
	pushNotifyConsentAt?: Date | null;
	pushSubscriptionEndpoint?: string | null;
	pushSubscription?: { endpoint: string; keys: { p256dh: string; auth: string } } | null;
};

async function writeProfileLive(userId: string, fields: ProfileFields): Promise<void> {
	const url = env.DB_URL?.trim();
	if (!url) throw new Error('DB_URL required');
	const client = new MongoClient(url);
	try {
		const result = await client
			.db('academy-db')
			.collection('user')
			.updateOne(
				{ $or: [{ id: userId }, { userId }] },
				{ $set: { ...fields, updatedAt: new Date() } }
			);
		if (result.matchedCount === 0) throw new Error('user not found');
	} finally {
		await client.close();
	}
}

async function saveProfile(
	headers: Headers,
	userId: string,
	body: Record<string, unknown>
): Promise<void> {
	const auth = getAuth() as ReturnType<typeof betterAuth>;
	const updateUser = auth.api.updateUser as (opts: {
		body: Record<string, unknown>;
		headers: Headers;
	}) => Promise<unknown>;
	try {
		await updateUser({ body, headers });
	} catch {
		await writeProfileLive(userId, body as ProfileFields);
	}
}

function localParentScope(locals: App.Locals) {
	if (
		!locals.user?.id ||
		!locals.simulationAcademyId ||
		locals.academyMembership?.role !== 'parent' ||
		locals.academyMembership.linkedTeacherId !== null
	)
		return null;
	return { userId: locals.user.id, academyId: locals.simulationAcademyId };
}

export const load: PageServerLoad = async ({ locals, setHeaders }) => {
	if (isSqliteSimulationMode()) {
		if (!locals.user?.id) error(401, '로그인이 필요합니다.');
		const scope = localParentScope(locals);
		if (!scope) error(403, '접근 권한이 없습니다.');
		const data = simulationParentSettings(scope.userId, scope.academyId);
		if (!data) error(403, '접근 권한이 없습니다.');
		setHeaders({ 'cache-control': 'private, no-store' });
		return {
			...data,
			localPreferenceOnly: true,
			phone: '',
			smsConsent: false,
			pushConsent: false,
			pushSubscriptionEndpoint: '',
			pushConfigured: false,
			vapidPublicKey: '',
			isMockAuth: true
		};
	}
	if (!locals.user) error(401, '로그인이 필요합니다.');
	if (locals.academyMembership?.role !== 'parent') {
		error(403, '학부모 계정만 이용할 수 있습니다.');
	}
	let phone = '';
	let smsConsent = false;
	let emailConsent = false;
	let pushConsent = false;
	let pushSubscriptionEndpoint = '';
	let accountEmail = locals.user.email ?? '';
	if (!isMockAuthMode()) {
		const profile = await readUserProfileNotifyFields(locals.user.id);
		phone = profile.phone ?? '';
		smsConsent = profile.smsMarketingConsentAt != null;
		emailConsent = profile.emailNotifyConsentAt != null;
		pushConsent = profile.pushNotifyConsentAt != null;
		pushSubscriptionEndpoint = profile.pushSubscriptionEndpoint ?? '';
		if (profile.email?.trim()) accountEmail = profile.email.trim();
	}
	return {
		localPreferenceOnly: false,
		preferenceVersion: '',
		phone,
		smsConsent,
		emailConsent,
		pushConsent,
		pushSubscriptionEndpoint,
		pushConfigured: Boolean(
			env.PUSH_VAPID_PUBLIC_KEY?.trim() && env.PUSH_VAPID_PRIVATE_KEY?.trim()
		),
		vapidPublicKey: env.PUSH_VAPID_PUBLIC_KEY?.trim() ?? '',
		accountEmail,
		isMockAuth: isMockAuthMode()
	};
};

export const actions: Actions = {
	save: async ({ request, locals }) => {
		if (isSqliteSimulationMode()) {
			if (!locals.user?.id) return fail(401, { error: '로그인이 필요합니다.' });
			const scope = localParentScope(locals);
			if (!scope) return fail(403, { error: '접근 권한이 없습니다.' });
			const fd = await request.formData();
			const version = fd.get('preferenceVersion');
			const next = fd.get('emailNotifyConsent');
			if (
				[...fd.keys()].length !== 2 ||
				typeof version !== 'string' ||
				!/^[a-f0-9]{64}$/.test(version) ||
				(next !== 'true' && next !== 'false')
			)
				return fail(400, { error: '지원되는 설정 값을 입력하세요.' });
			const result = simulationSaveParentSettings(
				scope.userId,
				scope.academyId,
				version,
				next === 'true'
			);
			if (result === 'denied') return fail(403, { error: '접근 권한이 없습니다.' });
			if (result === 'stale')
				return fail(409, {
					error: '설정 또는 계정이 변경되었습니다. 새로고침 후 다시 시도하세요.'
				});
			return { success: true };
		}
		if (locals.academyMembership?.role !== 'parent') {
			return fail(403, { error: '학부모 계정만 저장할 수 있습니다.' });
		}
		const uid = locals.user?.id;
		if (!uid) return fail(401, { error: '로그인이 필요합니다.' });
		const fd = await request.formData();
		const phoneRaw = fd.get('phone')?.toString() ?? '';
		const smsAgree = fd.get('smsMarketingConsent') === 'on';
		const emailAgree = fd.get('emailNotifyConsent') === 'on';
		const pushAgree = fd.get('pushNotifyConsent') === 'on';
		const pushSubRaw = fd.get('pushSubscriptionEndpoint')?.toString() ?? '';
		const pushSubTrim = pushSubRaw.trim();
		const pushSubJsonRaw = fd.get('pushSubscriptionJson')?.toString() ?? '';
		let pushSubscription: ProfileFields['pushSubscription'] = null;
		if (pushSubJsonRaw.trim()) {
			try {
				const parsed = JSON.parse(pushSubJsonRaw) as {
					endpoint?: unknown;
					keys?: { p256dh?: unknown; auth?: unknown };
				};
				const endpoint = typeof parsed.endpoint === 'string' ? parsed.endpoint.trim() : '';
				const p256dh = typeof parsed.keys?.p256dh === 'string' ? parsed.keys.p256dh : '';
				const auth = typeof parsed.keys?.auth === 'string' ? parsed.keys.auth : '';
				if (!endpoint.startsWith('https://') || !p256dh || !auth) {
					return fail(400, { error: '푸시 구독 정보 형식이 올바르지 않습니다.' });
				}
				pushSubscription = { endpoint, keys: { p256dh, auth } };
			} catch {
				return fail(400, { error: '푸시 구독 정보를 해석할 수 없습니다.' });
			}
		}
		const pushSubFinal = pushSubscription?.endpoint ?? pushSubTrim;
		const phone = phoneRaw.trim() ? normalizeInvitePhone(phoneRaw) : null;
		if (phoneRaw.trim() && !phone) {
			return fail(400, { error: '휴대번호 형식이 올바르지 않습니다(010).' });
		}
		if (
			pushAgree &&
			pushSubscription === null &&
			pushSubFinal.length > 0 &&
			pushSubFinal.length < 8
		) {
			return fail(400, { error: '푸시 구독 ID는 8자 이상이어야 합니다(스텁·개발용).' });
		}
		if (isMockAuthMode()) {
			return fail(400, { error: '목업 모드에서는 프로필을 저장할 수 없습니다.' });
		}
		try {
			await saveProfile(request.headers, uid, {
				phone: phone ?? null,
				smsMarketingConsentAt: smsAgree ? new Date() : null,
				emailNotifyConsentAt: emailAgree ? new Date() : null,
				pushNotifyConsentAt: pushAgree ? new Date() : null,
				pushSubscriptionEndpoint: pushSubFinal.length > 0 ? pushSubFinal : null,
				pushSubscription
			});
		} catch (e) {
			console.error('[p/settings]', e);
			return fail(500, { error: '저장에 실패했습니다.' });
		}
		redirect(303, '/p/settings?saved=1');
	}
};
