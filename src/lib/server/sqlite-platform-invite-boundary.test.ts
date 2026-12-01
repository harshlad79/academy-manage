import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ensureSimulationSeed } from '$lib/simulation/sqlite';
import { resolveActiveAcademyContext } from '$lib/server/active-academy';
import type { AcademyRole } from '$lib/server/rbac';
import { actions } from '../../routes/platform/academies/[academyId]/members/+page.server';
import { handle } from '../../hooks.server';
import {
	load as settingsLoad,
	actions as settingsActions
} from '../../routes/settings/members/+page.server';
import { actions as studentActions } from '../../routes/students/[id]/edit/+page.server';
import {
	load as acceptLoad,
	actions as acceptActions
} from '../../routes/invite/accept/+page.server';

const mocks = vi.hoisted(() => ({
	user: null as App.Locals['user'],
	external: {
		connect: vi.fn(),
		create: vi.fn(),
		resend: vi.fn(),
		deleteInvite: vi.fn(),
		liveUser: vi.fn(),
		sendMail: vi.fn(),
		dispatchSms: vi.fn(),
		sendSms: vi.fn(),
		generate: vi.fn(),
		loadMembers: vi.fn(),
		consume: vi.fn(),
		scope: vi.fn(),
		findInvite: vi.fn(),
		createInviteDoc: vi.fn(),
		deleteInvites: vi.fn()
	}
}));
vi.mock('$lib/server/simulation-mode', () => ({ isSqliteSimulationMode: () => true }));
vi.mock('$lib/server/auth', () => ({
	isMockAuthMode: () => true,
	getAuth: () => ({ api: { getSession: async () => ({ user: mocks.user, session: null }) } }),
	liveBetterAuthUserExists: mocks.external.liveUser
}));
vi.mock('$lib/server/db', () => ({ default: mocks.external.connect }));
vi.mock('$lib/server/academy-members-invite', async (original) => ({
	...(await original<typeof import('$lib/server/academy-members-invite')>()),
	createAcademyInvite: mocks.external.create,
	resendAcademyInvite: mocks.external.resend,
	loadMembersPageData: mocks.external.loadMembers
}));
vi.mock('$lib/server/models/academy-invite', async (original) => ({
	...(await original<typeof import('$lib/server/models/academy-invite')>()),
	AcademyInvite: {
		deleteOne: mocks.external.deleteInvite,
		findOne: mocks.external.findInvite,
		create: mocks.external.createInviteDoc,
		deleteMany: mocks.external.deleteInvites
	},
	generateInviteToken: mocks.external.generate
}));
vi.mock('$lib/server/invite-mail', async (original) => ({
	...(await original<typeof import('$lib/server/invite-mail')>()),
	sendAcademyInviteEmail: mocks.external.sendMail
}));
vi.mock('$lib/server/invite-sms', async (original) => ({
	...(await original<typeof import('$lib/server/invite-sms')>()),
	dispatchInviteSms: mocks.external.dispatchSms,
	sendAcademyInviteSms: mocks.external.sendSms
}));

vi.mock('$lib/server/academy-scope', () => ({ withAcademyScope: mocks.external.scope }));
vi.mock('$lib/server/invite-consume', () => ({
	consumeAcademyInviteForLoggedInUser: mocks.external.consume,
	consumeInviteFailureMessage: () => 'fixture denied',
	invitePhoneLast4: () => null,
	resolveInviteAcceptUi: () => 'need_login'
}));

const demo = 'academy-demo',
	branch = 'r15-branch';
const oid = '151515151515151515151515',
	inviteId = '161616161616161616161616';
const route = '/platform/academies/[academyId]/members';
const roles = ['super_admin', 'academy_admin', 'office', 'teacher', 'parent'] as const;
const names = ['createInvite', 'resendInvite', 'revokeInvite'] as const;
type Name = (typeof names)[number];
const dir = mkdtempSync(join(tmpdir(), 'academy-r15-invites-'));
const prior = process.env.SIMULATION_DB_PATH;
let db: DatabaseSync;
beforeAll(() => {
	process.env.SIMULATION_DB_PATH = join(dir, 'fixture.sqlite');
	ensureSimulationSeed();
	db = new DatabaseSync(process.env.SIMULATION_DB_PATH);
	for (const academy of [branch, oid])
		db.prepare("INSERT INTO academies(id,name,status) VALUES (?,?,'active')").run(
			academy,
			'Synthetic academy'
		);
	for (const role of roles) {
		const id = 'r15-' + role;
		db.prepare('INSERT INTO users(id,name,email) VALUES (?,?,?)').run(id, id, id + '@example.test');
		for (const academy of [demo, branch])
			db.prepare('INSERT INTO memberships(user_id,academy_id,role) VALUES (?,?,?)').run(
				id,
				academy,
				role
			);
	}
	db.prepare(
		"INSERT INTO local_academy_invites(id,academy_id,email,role,created_by_user_id,created_at,expires_at,status) VALUES (?,?,?,'office',?,?,?,'local_only')"
	).run(
		inviteId,
		oid,
		'r15-existing@example.test',
		'r15-academy_admin',
		'2026-01-01T00:00:00Z',
		'2999-01-01T00:00:00Z'
	);
});
afterAll(() => {
	db?.close();
	if (prior === undefined) delete process.env.SIMULATION_DB_PATH;
	else process.env.SIMULATION_DB_PATH = prior;
	rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => {
	mocks.user = null;
	for (const fn of Object.values(mocks.external))
		fn.mockReset().mockImplementation(() => {
			throw Error('External path blocked by fixture');
		});
});
afterEach(() => {
	for (const fn of Object.values(mocks.external)) expect(fn).not.toHaveBeenCalled();
});
function snapshot() {
	const tables = db
		.prepare(
			"SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name"
		)
		.all() as { name: string }[];
	return tables.map(({ name }) =>
		db
			.prepare('SELECT * FROM "' + name + '"')
			.all()
			.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))
	);
}
function user(role: AcademyRole | null): App.Locals['user'] {
	return role
		? {
				id: 'r15-' + role,
				name: 'Synthetic',
				email: 'fixture@example.test',
				emailVerified: true,
				createdAt: new Date(0),
				updatedAt: new Date(0)
			}
		: null;
}
async function context(role: AcademyRole | null, selected?: string): Promise<App.Locals> {
	const u = user(role),
		ctx = u ? await resolveActiveAcademyContext(u.id, selected) : null;
	return {
		user: u,
		session: null,
		academyMembership: ctx?.membership ?? null,
		simulationAcademyId: ctx?.simulationAcademyId ?? null
	};
}
function post(name: Name, academyId = oid, inv = inviteId) {
	const url = new URL(
		'http://localhost' +
			route.replace('[academyId]', encodeURIComponent(academyId || 'missing')) +
			'?/' +
			name
	);
	return new Request(url, {
		method: 'POST',
		body: new URLSearchParams({ role: 'office', email: 'r15-new@example.test', inviteId: inv })
	});
}
async function submit(
	name: Name,
	locals: App.Locals,
	academyId = oid,
	request = post(name, academyId)
) {
	const action = actions[name]!;
	return action({ locals, params: { academyId }, request, url: new URL(request.url) } as Parameters<
		typeof action
	>[0]);
}
function hooked(
	name: Name,
	role: AcademyRole | null,
	selected: string | undefined,
	academyId = oid
) {
	mocks.user = user(role);
	const locals: App.Locals = { user: null, session: null, academyMembership: null };
	const request = post(name, academyId),
		url = new URL(request.url);
	const event = {
		locals,
		request,
		url,
		params: { academyId },
		route: { id: route },
		cookies: { get: () => selected }
	};
	const resolve = vi.fn(async () => {
		const result = await submit(name, locals, academyId, request);
		return Response.json(result ?? {}, {
			status:
				result && 'status' in result && typeof result.status === 'number' ? result.status : 200
		});
	});
	return {
		resolve,
		run: () => handle({ event, resolve } as unknown as Parameters<typeof handle>[0])
	};
}
describe('R15 SQLite unsupported platform invite boundary', () => {
	it.each(names)('%s blocks valid ObjectId before external processing', async (name) => {
		const before = snapshot(),
			locals = await context('super_admin', demo);
		await expect(submit(name, locals)).resolves.toMatchObject({
			status: 403,
			data: { error: expect.any(String) }
		});
		expect(snapshot()).toEqual(before);
	});
	it.each(names)('%s denies malformed identifiers and never parses request body', async (name) => {
		const before = snapshot(),
			locals = await context('super_admin', demo);
		for (const id of ['', demo, branch, 'bad-id', 'z'.repeat(24), oid]) {
			const request = post(name, id, 'invalid-invite');
			const parse = vi.spyOn(request, 'formData').mockImplementation(() => {
				throw Error('Unexpected body parse');
			});
			await expect.soft(submit(name, locals, id, request)).resolves.toMatchObject({ status: 403 });
			expect.soft(parse).not.toHaveBeenCalled();
		}
		expect(snapshot()).toEqual(before);
	});
	it.each(names)(
		'%s retains direct role/auth checks and rejects forged or stale scope',
		async (name) => {
			const before = snapshot();
			for (const role of ['academy_admin', 'office', 'teacher', 'parent'] as const)
				await expect(submit(name, await context(role, demo))).rejects.toMatchObject({
					status: 403
				});
			await expect(submit(name, await context(null, demo))).rejects.toMatchObject({ status: 401 });
			const valid = await context('super_admin', demo);
			for (const locals of [
				await context('super_admin', branch),
				{ ...valid, simulationAcademyId: undefined },
				{ ...valid, user: user('office') }
			])
				await expect.soft(submit(name, locals)).resolves.toMatchObject({ status: 403 });
			db.exec(
				"DELETE FROM memberships WHERE user_id='r15-super_admin' AND academy_id='academy-demo'"
			);
			try {
				await expect.soft(submit(name, valid)).resolves.toMatchObject({ status: 403 });
			} finally {
				db.exec(
					"INSERT INTO memberships(user_id,academy_id,role) VALUES ('r15-super_admin','academy-demo','super_admin')"
				);
			}
			expect(snapshot()).toEqual(before);
		}
	);
	it.each(names)(
		'%s actual hook rejects forbidden selection and allows no external execution for demo super_admin',
		async (name) => {
			const before = snapshot();
			for (const role of [...roles, null]) {
				for (const selected of [demo, branch, 'r15-unknown']) {
					const attempt = hooked(name, role, selected);
					if (role === 'super_admin' && selected === demo) {
						await expect.soft(attempt.run()).resolves.toMatchObject({ status: 403 });
						expect.soft(attempt.resolve).toHaveBeenCalledTimes(1);
					} else {
						await expect(attempt.run()).rejects.toMatchObject({ status: 403 });
						expect(attempt.resolve).not.toHaveBeenCalled();
					}
				}
			}
			expect(snapshot()).toEqual(before);
		}
	);
	it('preserves approved settings local_only create and denies student invites and acceptance with all external paths mocked', async () => {
		const before = snapshot(),
			locals = await context('academy_admin', branch);
		const url = new URL('http://localhost/settings/members');
		const data = await settingsLoad({ locals, url } as Parameters<typeof settingsLoad>[0]);
		if (!data || !data.localInviteScope) throw Error('Missing approved local invite scope');
		const create = settingsActions.createInvite!;
		try {
			const request = new Request(url, {
				method: 'POST',
				body: new URLSearchParams({
					role: 'office',
					email: 'r15-local@example.test',
					inviteScope: data.localInviteScope
				})
			});
			expect(await create({ locals, url, request } as Parameters<typeof create>[0])).toMatchObject({
				localInviteCreated: true
			});
			const stored = db
				.prepare('SELECT * FROM local_academy_invites WHERE academy_id=? AND email=?')
				.get(branch, 'r15-local@example.test');
			expect(stored).toMatchObject({
				status: 'local_only',
				role: 'office',
				created_by_user_id: 'r15-academy_admin'
			});
			expect(stored).not.toHaveProperty('token');
			const withInvite = snapshot();
			const resend = settingsActions.resendInvite!;
			expect(
				await resend({ locals, url, request: post('resendInvite') } as Parameters<typeof resend>[0])
			).toMatchObject({ status: 403 });
			for (const name of ['createParentSmsInvite', 'resendParentSmsInvite']) {
				const action = studentActions[name]!;
				expect(
					await action({
						locals,
						url,
						params: { id: oid },
						request: post('createInvite')
					} as Parameters<typeof action>[0])
				).toMatchObject({ status: 403 });
			}
			const accept = acceptActions.acceptInvite!;
			const acceptUrl = new URL('http://localhost/invite/accept');
			await expect(
				acceptLoad({ locals, url: acceptUrl } as Parameters<typeof acceptLoad>[0])
			).rejects.toMatchObject({ status: 403 });
			await expect(
				accept({ locals, request: post('createInvite') } as Parameters<typeof accept>[0])
			).rejects.toMatchObject({ status: 403 });
			const platform = await context('super_admin', demo);
			for (const name of names)
				expect(await submit(name, platform, oid)).toMatchObject({ status: 403 });
			expect(snapshot()).toEqual(withInvite);
		} finally {
			db.prepare('DELETE FROM local_academy_invites WHERE academy_id=? AND email=?').run(
				branch,
				'r15-local@example.test'
			);
		}
		expect(snapshot()).toEqual(before);
	});

	it('revoked demo membership prevents fresh hook requests, including absent cookie', async () => {
		db.exec(
			"DELETE FROM memberships WHERE user_id='r15-super_admin' AND academy_id='academy-demo'"
		);
		try {
			const before = snapshot();
			for (const name of names)
				for (const selected of [demo, undefined]) {
					const attempt = hooked(name, 'super_admin', selected);
					await expect(attempt.run()).rejects.toMatchObject({ status: 403 });
					expect(attempt.resolve).not.toHaveBeenCalled();
				}
			expect(snapshot()).toEqual(before);
		} finally {
			db.exec(
				"INSERT INTO memberships(user_id,academy_id,role) VALUES ('r15-super_admin','academy-demo','super_admin')"
			);
		}
	});
});
