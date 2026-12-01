import { randomUUID } from 'node:crypto';
import { error, fail, redirect } from '@sveltejs/kit';
import { withAcademyScope } from '$lib/server/academy-scope';
import {
	formatSeoulDateString,
	formatSeoulYearMonth,
	isYmdSeoulCalendarDate,
	seoulMonthRange
} from '$lib/server/date-seoul';
import {
	fetchOpenBankingStubTransactions,
	isOpenBankingConfigured,
	type OpenBankingTransaction
} from '$lib/server/banking/open-banking-stub';
import { BankDeposit } from '$lib/server/models/bank-deposit';
import { Academy } from '$lib/server/models/academy';
import {
	suggestDepositMatches,
	type DepositMatchSuggestion
} from '$lib/server/banking/deposit-matching';
import { Enrollment } from '$lib/server/models/enrollment';
import { InvoiceLine, type InvoiceLineStatus } from '$lib/server/models/invoice-line';
import { Payment, type PaymentMethod } from '$lib/server/models/payment';
import { isPopulatedIdName } from '$lib/server/mongo-populate-guards';
import {
	loadPaymentDueNotifyInput,
	notifyParentsPaymentDueEmail,
	notifyParentsPaymentDuePush,
	notifyParentsPaymentDueSms,
	type ParentPaymentNotifyOutcome,
	type PaymentDueNotifyInput
} from '$lib/server/parent-payment-notify';
import { shouldSendParentNotifyEmail } from '$lib/server/parent-notify-email';
import { parentNotifyNoticeMessage } from '$lib/server/parent-notify-notices';
import { shouldSendParentNotifyPush } from '$lib/server/parent-notify-push';
import { shouldSendParentNotifySms } from '$lib/server/parent-notify-sms';
import { ensureFinanceAccess, failFromGate, gateFinanceAction } from '$lib/server/rbac';
import mongoose, { type Types } from 'mongoose';
import type { Actions, PageServerLoad } from './$types';
import { isSqliteSimulationMode } from '$lib/server/simulation-mode';
import {
	simulationCreateDeposit,
	simulationManualDepositScope,
	simulationDepositPreview,
	simulationDepositMatchScope,
	simulationConfirmDeposit,
	simulationStubImportScope,
	simulationStageStubDeposit,
	simulationCreateInvoice,
	simulationDeleteUnpaidInvoice,
	simulationFinanceActor,
	simulationReceiptScope,
	simulationReceiptStatus,
	simulationMarkInvoicePaid,
	simulationPaymentsData
} from '$lib/simulation/sqlite';

function paymentsRedirect(notice?: string): never {
	const q = notice ? `?notice=${encodeURIComponent(notice)}` : '';
	redirect(303, `/payments${q}`);
}

function isOid(id: string) {
	return /^[a-f\d]{24}$/i.test(id);
}

const RECENT_PAYMENTS_LIMIT = 30;
const PENDING_DEPOSITS_LIMIT = 50;
const MAX_MEMO = 200;
const MAX_EXT_REF = 128;

export type OpenBankingPreviewRow = {
	externalId: string;
	amountKrw: number;
	depositedAt: string;
	memo: string | null;
};

export type OpenBankingPreview = {
	enabled: boolean;
	configured: boolean;
	monthLabel: string;
	rows: OpenBankingPreviewRow[];
};

export type PaymentsInvoiceRow = {
	id: string;
	enrollmentId: string;
	studentName: string;
	courseName: string;
	amountKrw: number;
	description: string;
	dueDate: string;
	status: InvoiceLineStatus;
	paidAt: string | null;
};

async function invoiceLinesEnrichedRows(
	academyId: Types.ObjectId,
	status?: InvoiceLineStatus
): Promise<PaymentsInvoiceRow[]> {
	const lineQuery: Record<string, unknown> = { academyId };
	if (status) lineQuery.status = status;
	const lines = await InvoiceLine.find(lineQuery).sort({ dueDate: 1, createdAt: -1 }).lean();
	const eids = [...new Set(lines.map((l) => l.enrollmentId.toString()))];
	const enrs =
		eids.length > 0
			? await Enrollment.find({ _id: { $in: eids }, academyId })
					.populate('studentId')
					.populate('courseId')
					.lean()
			: [];
	const enrMap = new Map(enrs.map((e) => [e._id.toString(), e]));

	return lines.map((line) => {
		const en = enrMap.get(line.enrollmentId.toString());
		const st = en && isPopulatedIdName(en.studentId) ? en.studentId : null;
		const co = en && isPopulatedIdName(en.courseId) ? en.courseId : null;
		return {
			id: line._id.toString(),
			enrollmentId: line.enrollmentId.toString(),
			studentName: st?.name ?? '—',
			courseName: co?.name ?? '—',
			amountKrw: line.amountKrw,
			description: line.description,
			dueDate: line.dueDate,
			status: line.status,
			paidAt: line.paidAt ? line.paidAt.toISOString() : null
		};
	});
}

/** `Payment` 조회 후 `populate`된 `invoiceLineId` 트리에서 학생·클래스 라벨 */
function labelsFromInvoiceLinePop(raw: unknown): {
	studentName: string;
	courseName: string;
	description: string;
} {
	if (typeof raw !== 'object' || raw === null) {
		return { studentName: '—', courseName: '—', description: '—' };
	}
	const line = raw as { description?: unknown; enrollmentId?: unknown };
	const description =
		typeof line.description === 'string' && line.description ? line.description : '—';
	const en = line.enrollmentId;
	if (typeof en !== 'object' || en === null) {
		return { studentName: '—', courseName: '—', description };
	}
	const e = en as { studentId?: unknown; courseId?: unknown };
	const st = isPopulatedIdName(e.studentId) ? e.studentId : null;
	const co = isPopulatedIdName(e.courseId) ? e.courseId : null;
	return {
		studentName: st?.name ?? '—',
		courseName: co?.name ?? '—',
		description
	};
}

const MAX_DESC = 500;
const MAX_AMOUNT = 1_000_000_000;

/** Same window as load: current Seoul calendar month. */
function stubTransactionsForPreviewMonth(): OpenBankingTransaction[] {
	const month = formatSeoulYearMonth();
	const range = seoulMonthRange(month);
	if (!range) return [];
	const toInclusive = new Date(range.endExclusive.getTime() - 1);
	return fetchOpenBankingStubTransactions({
		from: range.start,
		to: toInclusive
	});
}

const STUB_DEPOSITED_AT_TOLERANCE_MS = 1000;

function findMatchingStubTransaction(
	stubs: OpenBankingTransaction[],
	externalIdTrimmed: string,
	amountKrw: number,
	depositedAtMs: number
): OpenBankingTransaction | undefined {
	return stubs.find(
		(t) =>
			t.externalId === externalIdTrimmed &&
			t.amountKrw === amountKrw &&
			Math.abs(t.depositedAt.getTime() - depositedAtMs) <= STUB_DEPOSITED_AT_TOLERANCE_MS
	);
}

export const load: PageServerLoad = async ({ url, locals }) => {
	ensureFinanceAccess(locals);
	const statusFilter = url.searchParams.get('status')?.trim() ?? '';
	if (isSqliteSimulationMode()) {
		if (!locals.simulationAcademyId) error(403, '수납 권한이 없습니다.');
		const actor = simulationFinanceActor(locals.user?.id ?? '', locals.simulationAcademyId);
		if (!actor || actor.role !== locals.academyMembership?.role)
			error(403, '수납 권한이 없습니다.');
		const simulation = simulationPaymentsData(statusFilter, actor.academyId);
		const stubRows = stubTransactionsForPreviewMonth().map((t) => ({
			externalId: t.externalId,
			amountKrw: t.amountKrw,
			depositedAt: t.depositedAt.toISOString(),
			memo: t.memo ?? null
		}));
		const preview = simulationDepositPreview(
			locals.user?.id ?? '',
			locals.simulationAcademyId,
			stubRows
		);
		const partialReceiptScope =
			actor.role === 'academy_admin' || actor.role === 'office'
				? simulationReceiptScope(locals.user!.id, actor.academyId)
				: null;
		return {
			...simulation,
			partialReceiptScope,
			manualDepositKey:
				partialReceiptScope && locals.simulationAcademyId === actor.academyId
					? simulationManualDepositScope(locals.user!.id, actor.academyId) + '_' + randomUUID()
					: null,
			partialReceiptKeys: partialReceiptScope
				? Object.fromEntries(
						simulation.rows
							.filter((row) => row.status === 'open' && row.remainingKrw > 0)
							.map((row) => [row.id, partialReceiptScope + '_' + randomUUID()])
					)
				: null,
			statusFilter,
			defaultDueDate: formatSeoulDateString(),
			dbError: null as string | null,
			billingAutoImport: preview.enabled,
			localDepositPreview: {
				enabled: preview.enabled,
				rows: preview.rows,
				matchScope:
					preview.enabled && locals.simulationAcademyId === actor.academyId
						? simulationDepositMatchScope(locals.user!.id, actor.academyId)
						: null,
				importScope:
					preview.enabled &&
					process.env.OPEN_BANKING_ENABLED === 'true' &&
					locals.simulationAcademyId === actor.academyId
						? simulationStubImportScope(locals.user!.id, actor.academyId)
						: null
			},
			matchingLines: preview.matchingLines,
			pendingDeposits: preview.pendingDeposits,
			autoMatchSuggestions: preview.suggestions,
			openBankingPreview: {
				enabled: preview.enabled && process.env.OPEN_BANKING_ENABLED === 'true',
				configured: false,
				monthLabel: formatSeoulYearMonth(),
				rows: preview.stubRows
			},
			notice: url.searchParams.get('notice'),
			noticeMessage: parentNotifyNoticeMessage(url.searchParams.get('notice')),
			parentNotifySmsEnabled: false,
			parentNotifyEmailEnabled: false,
			parentNotifyPushEnabled: false
		};
	}
	try {
		const { academyId } = await withAcademyScope();
		const academyDoc = await Academy.findById(academyId).select('billingAutoImport').lean();
		const billingAutoImport = academyDoc?.billingAutoImport === true;
		const enrollmentRows = await Enrollment.find({ academyId })
			.populate('studentId')
			.populate('courseId')
			.sort({ createdAt: 1 })
			.lean();
		const enrollments = enrollmentRows.map((row) => {
			const st = isPopulatedIdName(row.studentId) ? row.studentId : null;
			const co = isPopulatedIdName(row.courseId) ? row.courseId : null;
			const label =
				st && co ? `${st.name} · ${co.name}` : (st?.name ?? co?.name ?? row._id.toString());
			return { id: row._id.toString(), label };
		});

		const rowsStatus: InvoiceLineStatus | undefined =
			statusFilter === 'open' || statusFilter === 'paid' ? statusFilter : undefined;

		const rows = await invoiceLinesEnrichedRows(academyId, rowsStatus);
		const matchingLines = await invoiceLinesEnrichedRows(academyId, 'open');

		const pendingDepositRows = await BankDeposit.find({ academyId, status: 'unmatched' })
			.sort({ depositedAt: -1 })
			.limit(PENDING_DEPOSITS_LIMIT)
			.lean();

		const pendingDeposits = pendingDepositRows.map((d) => ({
			id: d._id.toString(),
			amountKrw: d.amountKrw,
			depositedAt: d.depositedAt.toISOString(),
			memo: d.memo ?? null,
			externalRef: d.externalRef ?? null
		}));

		const paymentRows = await Payment.find({ academyId })
			.sort({ paidAt: -1 })
			.limit(RECENT_PAYMENTS_LIMIT)
			.populate({
				path: 'invoiceLineId',
				populate: {
					path: 'enrollmentId',
					populate: [
						{ path: 'studentId', select: 'name' },
						{ path: 'courseId', select: 'name' }
					]
				}
			})
			.lean();

		const recentPayments = paymentRows.map((p) => {
			const lbl = labelsFromInvoiceLinePop(p.invoiceLineId);
			return {
				id: p._id.toString(),
				amountKrw: p.amountKrw,
				method: p.method,
				paidAt: p.paidAt.toISOString(),
				recordedByUserId: p.recordedByUserId,
				studentName: lbl.studentName,
				courseName: lbl.courseName,
				description: lbl.description,
				externalRef: p.externalRef ?? null
			};
		});

		const defaultMonth = formatSeoulYearMonth();
		const openBankingEnabled = process.env.OPEN_BANKING_ENABLED === 'true';
		const openBankingConfigured = isOpenBankingConfigured();
		let openBankingPreview: OpenBankingPreview = {
			enabled: openBankingEnabled,
			configured: openBankingConfigured,
			monthLabel: defaultMonth,
			rows: []
		};
		if (openBankingEnabled) {
			const stubRows = stubTransactionsForPreviewMonth();
			openBankingPreview = {
				enabled: true,
				configured: openBankingConfigured,
				monthLabel: defaultMonth,
				rows: stubRows.map((t) => ({
					externalId: t.externalId,
					amountKrw: t.amountKrw,
					depositedAt: t.depositedAt.toISOString(),
					memo: t.memo ?? null
				}))
			};
		}

		const notice = url.searchParams.get('notice');
		const autoMatchSuggestions: DepositMatchSuggestion[] = billingAutoImport
			? suggestDepositMatches(pendingDeposits, matchingLines)
			: [];
		return {
			rows,
			partialReceiptScope: null,
			manualDepositKey: null,
			partialReceiptKeys: null,
			matchingLines,
			pendingDeposits,
			recentPayments,
			enrollments,
			statusFilter,
			defaultDueDate: formatSeoulDateString(),
			dbError: null as string | null,
			billingAutoImport,
			localDepositPreview: null,
			autoMatchSuggestions,
			openBankingPreview,
			notice,
			noticeMessage: parentNotifyNoticeMessage(notice),
			parentNotifySmsEnabled: shouldSendParentNotifySms(),
			parentNotifyEmailEnabled: shouldSendParentNotifyEmail(),
			parentNotifyPushEnabled: shouldSendParentNotifyPush()
		};
	} catch (e) {
		console.error('[payments load]', e);
		const defaultMonthCatch = formatSeoulYearMonth();
		return {
			rows: [] as PaymentsInvoiceRow[],
			partialReceiptScope: null,
			manualDepositKey: null,
			partialReceiptKeys: null,
			matchingLines: [] as PaymentsInvoiceRow[],
			pendingDeposits: [] as {
				id: string;
				amountKrw: number;
				depositedAt: string;
				memo: string | null;
				externalRef: string | null;
			}[],
			recentPayments: [] as {
				id: string;
				amountKrw: number;
				method: PaymentMethod;
				paidAt: string;
				recordedByUserId: string;
				studentName: string;
				courseName: string;
				description: string;
				externalRef: string | null;
			}[],
			enrollments: [] as { id: string; label: string }[],
			statusFilter,
			defaultDueDate: formatSeoulDateString(),
			dbError: 'MongoDB에 연결할 수 없습니다. DB를 띄우고 시드한 뒤 다시 시도하세요.',
			billingAutoImport: false,
			localDepositPreview: null,
			autoMatchSuggestions: [] as DepositMatchSuggestion[],
			openBankingPreview: {
				enabled: process.env.OPEN_BANKING_ENABLED === 'true',
				configured: isOpenBankingConfigured(),
				monthLabel: defaultMonthCatch,
				rows: [] as OpenBankingPreviewRow[]
			} satisfies OpenBankingPreview,
			notice: url.searchParams.get('notice'),
			noticeMessage: parentNotifyNoticeMessage(url.searchParams.get('notice')),
			parentNotifySmsEnabled: shouldSendParentNotifySms(),
			parentNotifyEmailEnabled: shouldSendParentNotifyEmail(),
			parentNotifyPushEnabled: shouldSendParentNotifyPush()
		};
	}
};

async function runPaymentDueNotifyAction(
	request: Request,
	locals: App.Locals,
	notify: (input: PaymentDueNotifyInput) => Promise<ParentPaymentNotifyOutcome>
): Promise<{ notice: string } | { fail: ReturnType<typeof fail> }> {
	const rg = gateFinanceAction(locals);
	if (!rg.ok) return { fail: failFromGate(rg) };
	let academyId: Types.ObjectId;
	try {
		({ academyId } = await withAcademyScope());
	} catch {
		return { fail: fail(503, { error: 'DB에 연결할 수 없습니다.' }) };
	}
	const data = await request.formData();
	const id = String(data.get('id') ?? '');
	const loaded = await loadPaymentDueNotifyInput(academyId, id);
	if ('error' in loaded) {
		const code = loaded.error.includes('찾지') ? 404 : 400;
		return { fail: fail(code, { error: loaded.error }) };
	}
	const outcome = await notify(loaded.input);
	return { notice: outcome.notice };
}

function parseAmount(raw: string): { error: string } | { value: number } {
	const s = raw.trim().replace(/,/g, '');
	if (!s) return { error: '금액을 입력하세요.' };
	const n = Number(s);
	if (!Number.isFinite(n) || !Number.isInteger(n) || n < 1)
		return { error: '금액은 1원 이상의 정수로 입력하세요.' };
	if (n > MAX_AMOUNT) return { error: '금액이 너무 큽니다.' };
	return { value: n };
}

export const actions: Actions = {
	create: async ({ request, locals }) => {
		const rg = gateFinanceAction(locals);
		if (!rg.ok) return failFromGate(rg);
		const data = await request.formData();
		const enrollmentId = String(data.get('enrollmentId') ?? '');
		const amount = parseAmount(String(data.get('amountKrw') ?? ''));
		const description = String(data.get('description') ?? '').trim() || '수강료';
		if (isSqliteSimulationMode()) {
			if (
				[...data.entries()].some(
					([key, value]) =>
						!['enrollmentId', 'amountKrw', 'dueDate', 'description'].includes(key) ||
						typeof value !== 'string' ||
						data.getAll(key).length !== 1
				)
			)
				return fail(400, { error: '청구 입력이 올바르지 않습니다.' });
			if ('error' in amount) return fail(400, { error: amount.error });
			if (description.length > MAX_DESC)
				return fail(400, { error: `설명은 ${MAX_DESC}자 이하로 입력하세요.` });
			const dueDate = String(data.get('dueDate') ?? '').trim();
			if (!isYmdSeoulCalendarDate(dueDate))
				return fail(400, { error: '납부기한 날짜가 올바르지 않습니다.' });
			try {
				const result = simulationCreateInvoice(
					locals.user!.id,
					locals.simulationAcademyId,
					rg.membership.role,
					enrollmentId,
					amount.value,
					dueDate,
					description
				);
				if (result === 'forbidden') return fail(403, { error: '수납 권한이 없습니다.' });
				if (result === 'invalid') return fail(400, { error: '청구 입력이 올바르지 않습니다.' });
				if (result === 'missing') return fail(400, { error: '선택한 수강이 없습니다.' });
				return { success: true as const };
			} catch {
				return fail(500, { error: '청구를 저장하지 못했습니다.' });
			}
		}
		let academyId;
		try {
			({ academyId } = await withAcademyScope());
		} catch {
			return fail(503, { error: 'DB에 연결할 수 없습니다.' });
		}
		if (!isOid(enrollmentId)) return fail(400, { error: '수강을 선택하세요.' });
		const ens = await Enrollment.exists({ _id: enrollmentId, academyId });
		if (!ens) return fail(400, { error: '선택한 수강이 이 학원에 없습니다.' });
		if ('error' in amount) return fail(400, { error: amount.error });
		if (description.length > MAX_DESC)
			return fail(400, { error: `설명은 ${MAX_DESC}자 이하로 입력하세요.` });
		const dueDate = String(data.get('dueDate') ?? '').trim();
		if (!isYmdSeoulCalendarDate(dueDate))
			return fail(400, { error: '납부기한 날짜가 올바르지 않습니다.' });

		await InvoiceLine.create({
			academyId,
			enrollmentId,
			amountKrw: amount.value,
			description,
			dueDate,
			status: 'open'
		});
		return { success: true as const };
	},

	reconcileReceipt: async ({ request, locals }) => {
		const rg = gateFinanceAction(locals);
		if (!rg.ok) return failFromGate(rg);
		if (!isSqliteSimulationMode() || !locals.user?.id)
			return fail(403, { error: '수납 확인 권한이 없습니다.' });
		const data = await request.formData();
		const id = data.get('id'),
			amount = data.get('amountKrw'),
			key = data.get('requestId'),
			scope = data.get('scope');
		if (
			['id', 'amountKrw', 'requestId', 'scope'].some((name) => data.getAll(name).length !== 1) ||
			typeof id !== 'string' ||
			typeof amount !== 'string' ||
			!/^[0-9]{1,10}$/.test(amount) ||
			typeof key !== 'string' ||
			typeof scope !== 'string' ||
			!/^[a-f0-9]{64}$/.test(scope)
		)
			return fail(400, { error: '수납 확인 요청이 올바르지 않습니다.' });
		try {
			const receiptStatus = simulationReceiptStatus(
				locals.user.id,
				scope,
				id,
				Number(amount),
				key,
				locals.simulationAcademyId
			);
			if (receiptStatus === 'forbidden') return fail(403, { error: '수납 확인 권한이 없습니다.' });
			if (receiptStatus === 'invalid')
				return fail(400, { error: '수납 확인 요청이 올바르지 않습니다.' });
			return { receiptStatus };
		} catch {
			return fail(503, { error: '수납 상태를 확인하지 못했습니다.' });
		}
	},

	markPaid: async ({ request, locals }) => {
		const rg = gateFinanceAction(locals);
		if (!rg.ok) return failFromGate(rg);
		const data = await request.formData();
		const id = String(data.get('id') ?? '');
		const uid = locals.user?.id;
		if (isSqliteSimulationMode()) {
			if (!uid) return fail(401, { error: '로그인이 필요합니다.' });
			const raw = data.get('amountKrw');
			const key = data.get('requestId');
			const recoveryScope = data.get('scope');
			// Echo only bounded submitted values, never a lookup result. The page renders
			// a retry only for a currently visible, authorized open invoice.
			const retry =
				typeof raw === 'string' &&
				raw.length <= 32 &&
				typeof key === 'string' &&
				/^[A-Za-z0-9_-]{1,128}$/.test(key) &&
				id.length <= 256 &&
				data.getAll('id').length === 1 &&
				data.getAll('amountKrw').length === 1 &&
				data.getAll('requestId').length === 1
					? { partialReceiptRetry: { id, amountKrw: raw, requestId: key } }
					: {};

			if (
				data.getAll('amountKrw').length > 1 ||
				data.getAll('requestId').length > 1 ||
				data.getAll('scope').length > 1 ||
				(recoveryScope !== null &&
					(typeof recoveryScope !== 'string' || !/^[a-f0-9]{64}$/.test(recoveryScope))) ||
				data.getAll('id').length !== 1 ||
				typeof data.get('id') !== 'string' ||
				(raw !== null && (typeof raw !== 'string' || !/^[0-9]+$/.test(raw))) ||
				(key !== null && typeof key !== 'string')
			)
				return fail(400, { error: '수납 입력이 올바르지 않습니다.', ...retry });
			try {
				const result = simulationMarkInvoicePaid(
					id,
					uid,
					raw === null ? undefined : Number(raw),
					key ?? undefined,
					recoveryScope ?? undefined,
					locals.simulationAcademyId
				);
				if (result === 'forbidden') return fail(403, { error: '수납 권한이 없습니다.' });
				if (result === 'missing') return fail(404, { error: '청구를 찾지 못했습니다.' });
				if (result === 'paid') return fail(400, { error: '이미 처리된 청구입니다.' });
				if (result === 'invalid')
					return fail(400, { error: '수납 금액 또는 요청이 올바르지 않습니다.', ...retry });
				if (result === 'conflict')
					return fail(409, {
						error: '이미 사용한 수납 요청입니다. 수납 이력을 확인한 뒤 새 요청을 시작하세요.',
						...retry
					});
				return { success: true as const };
			} catch {
				return fail(500, {
					error: '수납 기록 저장에 실패했습니다. 같은 요청으로 다시 시도하세요.',
					...retry
				});
			}
		}
		if (data.has('amountKrw') || data.has('requestId') || data.has('scope'))
			return fail(400, { error: '부분 수납은 SQLite 시뮬레이션에서만 지원합니다.' });
		if (!uid) return fail(401, { error: '로그인이 필요합니다.' });
		let academyId;
		try {
			({ academyId } = await withAcademyScope());
		} catch {
			return fail(503, { error: 'DB에 연결할 수 없습니다.' });
		}
		if (!isOid(id)) return fail(400, { error: '잘못된 청구 ID입니다.' });
		const paidAt = new Date();
		const updated = await InvoiceLine.findOneAndUpdate(
			{ _id: id, academyId, status: 'open' },
			{ $set: { status: 'paid', paidAt } },
			{ new: true, lean: true }
		);
		if (!updated) {
			const exists = await InvoiceLine.exists({ _id: id, academyId });
			if (!exists) return fail(404, { error: '청구를 찾지 못했습니다.' });
			return fail(400, { error: '이미 처리된 청구입니다.' });
		}
		try {
			await Payment.create({
				academyId,
				invoiceLineId: updated._id,
				amountKrw: updated.amountKrw,
				method: 'manual',
				recordedByUserId: uid,
				paidAt
			});
		} catch (e) {
			console.error('[payments markPaid] Payment.create', e);
			await InvoiceLine.updateOne(
				{ _id: id, academyId },
				{ $set: { status: 'open' }, $unset: { paidAt: 1 } }
			);
			return fail(500, { error: '수납 기록 저장에 실패했습니다. 다시 시도하세요.' });
		}
		return { success: true as const };
	},

	notifyPaymentDue: async ({ request, locals }) => {
		if (isSqliteSimulationMode())
			return fail(400, { error: 'SQLite 시뮬레이션에서 아직 지원하지 않는 작업입니다.' });
		const outcome = await runPaymentDueNotifyAction(request, locals, notifyParentsPaymentDueSms);
		if ('fail' in outcome) return outcome.fail;
		paymentsRedirect(outcome.notice);
	},

	notifyPaymentDueEmail: async ({ request, locals }) => {
		if (isSqliteSimulationMode())
			return fail(400, { error: 'SQLite 시뮬레이션에서 아직 지원하지 않는 작업입니다.' });
		const outcome = await runPaymentDueNotifyAction(request, locals, notifyParentsPaymentDueEmail);
		if ('fail' in outcome) return outcome.fail;
		paymentsRedirect(outcome.notice);
	},

	notifyPaymentDuePush: async ({ request, locals }) => {
		if (isSqliteSimulationMode())
			return fail(400, { error: 'SQLite 시뮬레이션에서 아직 지원하지 않는 작업입니다.' });
		const outcome = await runPaymentDueNotifyAction(request, locals, notifyParentsPaymentDuePush);
		if ('fail' in outcome) return outcome.fail;
		paymentsRedirect(outcome.notice);
	},

	registerInboundDeposit: async ({ request, locals }) => {
		const rg = gateFinanceAction(locals);
		if (!rg.ok) return failFromGate(rg);
		const data = await request.formData();
		if (isSqliteSimulationMode()) {
			const required = ['amountKrw', 'depositedAt', 'manualDepositKey'];
			const optional = ['memo', 'externalRef'];
			if (
				Array.from(data.keys()).some((key) => ![...required, ...optional].includes(key)) ||
				required.some(
					(key) => data.getAll(key).length !== 1 || typeof data.get(key) !== 'string'
				) ||
				optional.some(
					(key) =>
						data.getAll(key).length > 1 || (data.has(key) && typeof data.get(key) !== 'string')
				)
			)
				return fail(400, { error: '입금 등록 요청이 올바르지 않습니다.' });
			const raw = data.get('amountKrw') as string;
			const depositedAt = data.get('depositedAt') as string;
			const key = data.get('manualDepositKey') as string;
			const memo = (data.get('memo') as string | null) ?? '';
			const externalRef = (data.get('externalRef') as string | null) ?? '';
			if (
				!/^[1-9][0-9]{0,9}$/.test(raw) ||
				Number(raw) > MAX_AMOUNT ||
				!isYmdSeoulCalendarDate(depositedAt) ||
				!/^[a-f0-9]{64}_[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(
					key
				) ||
				memo.length > MAX_MEMO ||
				externalRef.length > MAX_EXT_REF ||
				Array.from(memo + externalRef).some((ch) => {
					const code = ch.charCodeAt(0);
					return code < 32 || (code >= 127 && code <= 159);
				})
			)
				return fail(400, { error: '입금 등록 요청이 올바르지 않습니다.' });
			try {
				const result = simulationCreateDeposit(
					locals.user?.id ?? '',
					locals.simulationAcademyId,
					key,
					Number(raw),
					depositedAt + 'T12:00:00+09:00',
					memo.trim(),
					externalRef.trim()
				);
				if (result === 'forbidden')
					return fail(403, { error: '입금 등록 권한이 없거나 학원 선택이 변경되었습니다.' });
				if (result === 'invalid')
					return fail(400, { error: '입금 등록 요청이 올바르지 않습니다.' });
				if (result === 'conflict')
					return fail(409, { error: '이미 등록된 요청 또는 거래 참조와 충돌합니다.' });
				return { success: true as const };
			} catch {
				return fail(503, { error: '입금 등록을 완료하지 못했습니다.' });
			}
		}
		let academyId;
		try {
			({ academyId } = await withAcademyScope());
		} catch {
			return fail(503, { error: 'DB에 연결할 수 없습니다.' });
		}
		const amount = parseAmount(String(data.get('amountKrw') ?? ''));
		if ('error' in amount) return fail(400, { error: amount.error });

		const depositedAtRaw = String(data.get('depositedAt') ?? '').trim();
		if (!isYmdSeoulCalendarDate(depositedAtRaw))
			return fail(400, { error: '입금일이 올바르지 않습니다.' });
		const depositedAt = new Date(`${depositedAtRaw}T12:00:00+09:00`);

		const memo = String(data.get('memo') ?? '').trim();
		if (memo.length > MAX_MEMO)
			return fail(400, { error: `입금 비고는 ${MAX_MEMO}자 이하로 입력하세요.` });

		const externalRef = String(data.get('externalRef') ?? '').trim();
		if (externalRef.length > MAX_EXT_REF)
			return fail(400, { error: `거래 참조값은 ${MAX_EXT_REF}자 이하로 입력하세요.` });

		await BankDeposit.create({
			academyId,
			amountKrw: amount.value,
			depositedAt,
			memo: memo || undefined,
			externalRef: externalRef || undefined,
			status: 'unmatched'
		});
		return { success: true as const };
	},

	importOpenBankingStubDeposit: async ({ request, locals }) => {
		if (isSqliteSimulationMode()) {
			const rg = gateFinanceAction(locals);
			if (!rg.ok) return failFromGate(rg);
			if (process.env.OPEN_BANKING_ENABLED !== 'true')
				return fail(400, { error: '오픈뱅킹 스텁이 비활성화되어 있습니다.' });
			const data = await request.formData();
			const fields = ['externalId', 'amountKrw', 'depositedAt', 'importScope'];
			if (
				Array.from(data.keys()).some((key) => !fields.includes(key)) ||
				fields.some((key) => data.getAll(key).length !== 1 || typeof data.get(key) !== 'string')
			)
				return fail(400, { error: '입금 등록 요청이 올바르지 않습니다.' });
			const externalId = data.get('externalId') as string;
			const amount = data.get('amountKrw') as string;
			const date = data.get('depositedAt') as string;
			const scope = data.get('importScope') as string;
			if (
				!/^stub-[0-9]+-[0-9]+$/.test(externalId) ||
				externalId.length > MAX_EXT_REF ||
				!/^([1-9][0-9]{0,9})$/.test(amount) ||
				Number(amount) > MAX_AMOUNT ||
				!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(date) ||
				!/^[a-f0-9]{64}$/.test(scope)
			)
				return fail(400, { error: '입금 등록 요청이 올바르지 않습니다.' });
			const stub = stubTransactionsForPreviewMonth().find(
				(row) =>
					row.externalId === externalId &&
					String(row.amountKrw) === amount &&
					row.depositedAt.toISOString() === date
			);
			if (!stub) return fail(400, { error: '스텁과 일치하지 않습니다.' });
			try {
				const result = simulationStageStubDeposit(
					locals.user?.id ?? '',
					locals.simulationAcademyId,
					scope,
					{
						externalId: stub.externalId,
						amountKrw: stub.amountKrw,
						depositedAt: stub.depositedAt.toISOString(),
						memo: stub.memo ?? null
					}
				);
				if (result === 'forbidden') return fail(403, { error: '입금 등록 권한이 없습니다.' });
				if (result === 'invalid')
					return fail(400, { error: '입금 등록 요청이 올바르지 않습니다.' });
				if (result === 'conflict')
					return fail(409, { error: '기존 거래 참조와 일치하지 않습니다.' });
				return { success: true as const };
			} catch {
				return fail(503, { error: '입금 등록을 완료하지 못했습니다.' });
			}
		}
		const rg = gateFinanceAction(locals);
		if (!rg.ok) return failFromGate(rg);
		if (process.env.OPEN_BANKING_ENABLED !== 'true') {
			return fail(400, { error: '오픈뱅킹 스텁이 비활성화되어 있습니다.' });
		}
		let academyId;
		try {
			({ academyId } = await withAcademyScope());
		} catch {
			return fail(503, { error: 'DB에 연결할 수 없습니다.' });
		}
		const data = await request.formData();
		const externalIdRaw = String(data.get('externalId') ?? '');
		const externalId = externalIdRaw.trim();
		if (!externalId) return fail(400, { error: '외부 ID가 필요합니다.' });
		if (externalId.length > MAX_EXT_REF)
			return fail(400, { error: `거래 참조값은 ${MAX_EXT_REF}자 이하로 입력하세요.` });

		const amount = parseAmount(String(data.get('amountKrw') ?? ''));
		if ('error' in amount) return fail(400, { error: amount.error });

		const depositedAtRaw = String(data.get('depositedAt') ?? '').trim();
		const depositedAtParsed = new Date(depositedAtRaw);
		if (!Number.isFinite(depositedAtParsed.getTime()))
			return fail(400, { error: '입금일시가 올바르지 않습니다.' });
		const depositedAtMs = depositedAtParsed.getTime();

		const stubs = stubTransactionsForPreviewMonth();
		const stub = findMatchingStubTransaction(stubs, externalId, amount.value, depositedAtMs);
		if (!stub) return fail(400, { error: '스텁과 일치하지 않습니다.' });

		const dup = await BankDeposit.exists({
			academyId,
			externalRef: externalId
		});
		if (dup) return fail(400, { error: '이미 등록된 스텁 입금입니다.' });

		const memoFromStub = stub.memo?.trim();
		await BankDeposit.create({
			academyId,
			amountKrw: stub.amountKrw,
			depositedAt: stub.depositedAt,
			memo: memoFromStub || 'open-banking stub',
			externalRef: externalId,
			status: 'unmatched'
		});
		return { success: true as const };
	},

	matchDeposit: async ({ request, locals }) => {
		if (isSqliteSimulationMode()) {
			const rg = gateFinanceAction(locals);
			if (!rg.ok) return failFromGate(rg);
			const data = await request.formData();
			const fields = ['depositId', 'invoiceLineId', 'matchScope', 'matchToken', 'confirm'];
			if (
				Array.from(data.keys()).some((key) => !fields.includes(key)) ||
				fields.some((key) => data.getAll(key).length !== 1 || typeof data.get(key) !== 'string')
			)
				return fail(400, { error: '입금 확정 요청이 올바르지 않습니다.' });
			const depositId = data.get('depositId') as string;
			const invoiceId = data.get('invoiceLineId') as string;
			const scope = data.get('matchScope') as string;
			const token = data.get('matchToken') as string;
			if (
				!/^[A-Za-z0-9_-]{1,256}$/.test(depositId) ||
				!/^[A-Za-z0-9_-]{1,256}$/.test(invoiceId) ||
				!/^[a-f0-9]{64}$/.test(scope) ||
				!/^[a-f0-9]{64}$/.test(token) ||
				data.get('confirm') !== 'yes'
			)
				return fail(400, { error: '입금 확정 요청이 올바르지 않습니다.' });
			try {
				const stubs = stubTransactionsForPreviewMonth().map((t) => ({
					externalId: t.externalId,
					amountKrw: t.amountKrw,
					depositedAt: t.depositedAt.toISOString(),
					memo: t.memo ?? null
				}));
				const result = simulationConfirmDeposit(
					locals.user?.id ?? '',
					locals.simulationAcademyId,
					scope,
					token,
					depositId,
					invoiceId,
					stubs
				);
				if (result === 'forbidden') return fail(403, { error: '입금 확정 권한이 없습니다.' });
				if (result === 'conflict')
					return fail(409, { error: '입금 또는 청구 상태를 다시 확인하세요.' });
				return { success: true as const };
			} catch {
				return fail(503, { error: '입금 확정을 완료하지 못했습니다.' });
			}
		}
		const rg = gateFinanceAction(locals);
		if (!rg.ok) return failFromGate(rg);
		const uid = locals.user?.id;
		if (!uid) return fail(401, { error: '로그인이 필요합니다.' });
		let academyId;
		try {
			({ academyId } = await withAcademyScope());
		} catch {
			return fail(503, { error: 'DB에 연결할 수 없습니다.' });
		}
		const data = await request.formData();
		const depositId = String(data.get('depositId') ?? '');
		const invoiceLineId = String(data.get('invoiceLineId') ?? '');
		if (!isOid(depositId) || !isOid(invoiceLineId))
			return fail(400, { error: '항목 선택이 올바르지 않습니다.' });

		const deposit = await BankDeposit.findOne({
			_id: depositId,
			academyId,
			status: 'unmatched'
		}).lean();
		if (!deposit) return fail(400, { error: '미매칭 입금을 찾을 수 없습니다.' });

		const openLine = await InvoiceLine.findOne({
			_id: invoiceLineId,
			academyId,
			status: 'open'
		}).lean();
		if (!openLine) return fail(400, { error: '미납 청구를 찾을 수 없습니다.' });

		if (openLine.amountKrw !== deposit.amountKrw)
			return fail(400, { error: '입금 금액과 청구 금액이 같을 때만 매칭할 수 있습니다.' });

		const paidAt = deposit.depositedAt;

		const updated = await InvoiceLine.findOneAndUpdate(
			{
				_id: invoiceLineId,
				academyId,
				status: 'open',
				amountKrw: deposit.amountKrw
			},
			{ $set: { status: 'paid', paidAt } },
			{ new: true, lean: true }
		);

		if (!updated) return fail(400, { error: '청구 상태가 바뀌었습니다. 다시 시도하세요.' });

		let paymentDocId!: mongoose.Types.ObjectId;
		try {
			const paymentDoc = await Payment.create({
				academyId,
				invoiceLineId: updated._id,
				amountKrw: updated.amountKrw,
				method: 'bank_import',
				recordedByUserId: uid,
				paidAt,
				externalRef: deposit.externalRef,
				note: deposit.memo && deposit.memo.trim() ? `입금표시: ${deposit.memo.trim()}` : undefined
			});
			paymentDocId = paymentDoc._id;
		} catch (e) {
			console.error('[payments matchDeposit] Payment.create', e);
			await InvoiceLine.updateOne(
				{ _id: invoiceLineId, academyId },
				{ $set: { status: 'open' }, $unset: { paidAt: 1 } }
			);
			return fail(500, { error: '수납 기록 저장에 실패했습니다. 다시 시도하세요.' });
		}

		const matched = await BankDeposit.updateOne(
			{ _id: depositId, academyId, status: 'unmatched' },
			{
				$set: {
					status: 'matched',
					matchedInvoiceLineId: updated._id,
					matchedPaymentId: paymentDocId,
					matchedByUserId: uid,
					matchedAt: new Date()
				}
			}
		);

		if (matched.modifiedCount === 0 && paymentDocId) {
			await Payment.deleteOne({ _id: paymentDocId, academyId });
			await InvoiceLine.updateOne(
				{ _id: invoiceLineId, academyId },
				{ $set: { status: 'open' }, $unset: { paidAt: 1 } }
			);
			return fail(409, { error: '다른 사용자가 처리한 입금입니다. 새로고침 후 확인하세요.' });
		}

		return { success: true as const };
	},

	delete: async ({ request, locals }) => {
		const rg = gateFinanceAction(locals);
		if (!rg.ok) return failFromGate(rg);
		if (isSqliteSimulationMode()) {
			let data: FormData;
			try {
				data = await request.formData();
			} catch {
				return fail(400, { error: '잘못된 청구 ID입니다.' });
			}
			const id = data.get('id');
			if (typeof id !== 'string' || [...data.entries()].length !== 1)
				return fail(400, { error: '잘못된 청구 ID입니다.' });
			try {
				const result = simulationDeleteUnpaidInvoice(
					locals.user!.id,
					locals.simulationAcademyId,
					rg.membership.role,
					id
				);
				if (result === 'forbidden') return fail(403, { error: '수납 권한이 없습니다.' });
				if (result === 'invalid') return fail(400, { error: '잘못된 청구 ID입니다.' });
				if (result === 'missing') return fail(404, { error: '청구를 찾지 못했습니다.' });
				if (result === 'conflict')
					return fail(400, { error: '수납·입금 매칭 기록이 없는 미납 청구만 삭제할 수 있습니다.' });
				return { success: true as const };
			} catch {
				return fail(500, { error: '청구를 삭제하지 못했습니다.' });
			}
		}
		let academyId;
		try {
			({ academyId } = await withAcademyScope());
		} catch {
			return fail(503, { error: 'DB에 연결할 수 없습니다.' });
		}
		const data = await request.formData();
		const id = String(data.get('id') ?? '');
		if (!isOid(id)) return fail(400, { error: '잘못된 청구 ID입니다.' });
		const result = await InvoiceLine.deleteOne({ _id: id, academyId, status: 'open' });
		if (result.deletedCount === 0)
			return fail(400, { error: '미납 청구만 삭제할 수 있거나 항목을 찾지 못했습니다.' });
		return { success: true as const };
	}
};
