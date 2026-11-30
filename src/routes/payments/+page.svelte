<script lang="ts">
	import { deserialize, enhance } from '$app/forms';
	import { invalidateAll } from '$app/navigation';
	import { untrack } from 'svelte';
	import {
		readReceiptIntent,
		saveReceiptIntent,
		clearReceiptIntent,
		receiptIntentBody,
		reconcileReceiptIntent,
		type ReceiptIntent,
		type ReceiptStatus
	} from '$lib/manual-receipt-recovery';
	import { resolve } from '$app/paths';
	import ManualReceiptForm from '$lib/components/ManualReceiptForm.svelte';
	import type { PageData } from './$types';

	type FormFlash = {
		error?: string;
		success?: boolean;
		partialReceiptRetry?: { id: string; amountKrw: string; requestId: string };
	};

	let { data, form }: { data: PageData; form?: FormFlash } = $props();

	let readyScope = $state<string | null>(null);
	let initializedScope: string | null | undefined;
	let savedIntent = $state<ReceiptIntent | null>(null);
	let recoveryStatus = $state<ReceiptStatus>('unknown');
	let recoveryBusy = $state(false);
	let recoveryError = $state('');
	let recoveryNotice = $state('');
	let recoveryBlocked = $derived(
		!!data.partialReceiptScope &&
			(readyScope !== data.partialReceiptScope || !!savedIntent || !!recoveryError || recoveryBusy)
	);

	async function actionResult(action: 'markPaid' | 'reconcileReceipt', body: URLSearchParams) {
		const response = await fetch('?/' + action, {
			method: 'POST',
			headers: { accept: 'application/json', 'x-sveltekit-action': 'true' },
			body
		});
		const result = deserialize(await response.text());
		return result.type === 'success' ? result.data : null;
	}
	function current(intent: ReceiptIntent) {
		return (
			data.partialReceiptScope === intent.scope &&
			savedIntent?.requestId === intent.requestId &&
			savedIntent.id === intent.id &&
			savedIntent.amountKrw === intent.amountKrw
		);
	}
	function finishResolved(intent: ReceiptIntent, message: string) {
		if (!current(intent)) return;
		try {
			clearReceiptIntent(sessionStorage, intent);
			savedIntent = null;
			recoveryNotice = message;
			recoveryError = '';
		} catch {
			recoveryError = '저장된 수납 요청을 정리하지 못했습니다. 새 수납을 중단합니다.';
		}
	}
	async function checkSaved(intent: ReceiptIntent, retry = false) {
		if (!current(intent) || recoveryBusy || (retry && recoveryStatus !== 'not-found')) return;
		recoveryBusy = true;
		try {
			if (retry) {
				try {
					await actionResult('markPaid', receiptIntentBody(intent));
				} catch {
					/* uncertain delivery: read-only lookup follows */
				}
			}
			const status = await reconcileReceiptIntent(intent, (body) =>
				actionResult('reconcileReceipt', body)
			);
			if (!current(intent)) return;
			recoveryStatus = status;
			if (status === 'completed') {
				await invalidateAll();
				if (current(intent) && data.partialReceiptKeys?.[intent.id] !== intent.requestId)
					finishResolved(intent, '이전 수납 요청의 기록 완료를 확인했습니다.');
			}
		} catch {
			if (current(intent)) recoveryStatus = 'unknown';
		} finally {
			if (data.partialReceiptScope === intent.scope) recoveryBusy = false;
		}
	}
	$effect(() => {
		const scope = data.partialReceiptScope;
		untrack(() => {
			if (scope === initializedScope) return;
			initializedScope = scope;
			readyScope = null;
			savedIntent = null;
			recoveryBusy = false;
			recoveryStatus = 'unknown';
			recoveryError = '';
			recoveryNotice = '';
			if (!scope) return;
			try {
				savedIntent = readReceiptIntent(sessionStorage, scope);
				readyScope = scope;
				if (savedIntent) void checkSaved(savedIntent);
			} catch {
				recoveryError =
					'저장된 수납 요청을 안전하게 읽지 못했습니다. 수납 이력을 확인하기 전에는 새 수납을 할 수 없습니다.';
			}
		});
	});
	function startReceipt(id: string, amountKrw: number, requestId: string) {
		const scope = data.partialReceiptScope;
		if (!scope || recoveryBlocked) return false;
		const intent: ReceiptIntent = { scope, id, amountKrw, requestId };
		try {
			saveReceiptIntent(sessionStorage, intent);
			savedIntent = intent;
			recoveryBusy = true;
			recoveryStatus = 'unknown';
			recoveryNotice = '';
			return true;
		} catch {
			recoveryError = '수납 요청을 안전하게 보존하지 못했습니다. 수납을 전송하지 않았습니다.';
			return false;
		}
	}
	function finishReceipt(id: string, requestId: string, confirmed: boolean) {
		const intent = savedIntent;
		if (!intent || !current(intent) || intent.id !== id || intent.requestId !== requestId) return;
		recoveryBusy = false;
		if (confirmed && data.partialReceiptKeys?.[id] !== requestId)
			finishResolved(intent, '수납 기록 완료를 확인했습니다.');
		else void checkSaved(intent);
	}
	async function dismissRejected() {
		const intent = savedIntent;
		if (!intent || recoveryBusy || (recoveryStatus !== 'rejected' && recoveryStatus !== 'conflict'))
			return;
		recoveryBusy = true;
		try {
			await invalidateAll();
			if (current(intent) && data.partialReceiptKeys?.[intent.id] !== intent.requestId)
				finishResolved(
					intent,
					'확인된 거부 또는 충돌 요청을 종료했습니다. 새 수납은 별도 요청입니다.'
				);
		} catch {
			recoveryStatus = 'unknown';
		} finally {
			if (data.partialReceiptScope === intent.scope) recoveryBusy = false;
		}
	}
	function won(n: number) {
		return n.toLocaleString('ko-KR', { style: 'currency', currency: 'KRW' });
	}

	function linesForDeposit(dep: PageData['pendingDeposits'][number]) {
		return data.matchingLines.filter((l) => l.amountKrw === dep.amountKrw);
	}
</script>

<section>
	<h1 class="text-2xl font-semibold text-gray-900">수납 · 청구</h1>
	<p class="mt-1 text-sm text-gray-500">
		PRD 기준 청구 단위는 <span class="font-medium text-gray-700">학생 × 수강(Enrollment)</span
		>입니다. 은행 오픈뱅킹 API 연동 전에는
		<span class="font-medium text-gray-700">입금 내역을 수기 등록한 뒤 미납 청구와 매칭</span
		>합니다.
	</p>

	{#if data.dbError}
		<p class="mt-4 rounded-md border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900">
			{data.dbError}
		</p>
	{:else}
		{#if form?.error}
			<p
				class="mt-4 rounded-md border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800"
				role="alert"
			>
				{form.error}
			</p>
		{/if}
		{#if form?.success}
			<p
				class="mt-4 rounded-md border border-green-200 bg-green-50 px-4 py-3 text-sm text-green-900"
				role="status"
			>
				반영했습니다.
			</p>
		{/if}
		{#if recoveryError}
			<p role="alert" class="mt-4 rounded border border-red-200 bg-red-50 p-3 text-sm text-red-800">
				{recoveryError}
			</p>
		{/if}
		{#if recoveryNotice}
			<p
				role="status"
				class="mt-4 rounded border border-green-200 bg-green-50 p-3 text-sm text-green-900"
			>
				{recoveryNotice}
			</p>
		{/if}
		{#if savedIntent}
			<section
				aria-label="미확정 수납 요청"
				class="mt-4 rounded border border-amber-200 bg-amber-50 p-3 text-sm"
			>
				<p role="status">
					이전 수납 요청 {won(savedIntent.amountKrw)}:
					{recoveryBusy
						? '처리 또는 확인 중'
						: recoveryStatus === 'completed'
							? '기록 완료'
							: recoveryStatus === 'not-found'
								? '기록을 찾지 못함'
								: recoveryStatus === 'rejected'
									? '현재 청구 상태에서 거부됨'
									: recoveryStatus === 'conflict'
										? '요청 키 충돌'
										: '확인되지 않음'}
				</p>
				<p>
					청구 ID {savedIntent.id} · 새 수납 전에 기존 요청을 확인하세요. 기록이 없더라도 처리 중일 수
					있습니다.
				</p>
				<button
					type="button"
					disabled={recoveryBusy}
					onclick={() => savedIntent && checkSaved(savedIntent)}
					class="mt-2 rounded border px-2 py-1 disabled:opacity-50">수납 상태 확인</button
				>
				{#if recoveryStatus === 'not-found'}
					<button
						type="button"
						disabled={recoveryBusy}
						onclick={() => savedIntent && checkSaved(savedIntent, true)}
						class="mt-2 rounded bg-indigo-600 px-2 py-1 text-white disabled:opacity-50"
						>같은 요청 재시도</button
					>
				{:else if recoveryStatus === 'rejected' || recoveryStatus === 'conflict'}
					<button
						type="button"
						disabled={recoveryBusy}
						onclick={dismissRejected}
						class="mt-2 rounded border px-2 py-1 disabled:opacity-50"
						>수납 이력 확인 후 이 요청 종료</button
					>
				{/if}
			</section>
		{/if}
		{#if data.noticeMessage}
			<p
				class="mt-4 rounded-md border border-indigo-200 bg-indigo-50 px-4 py-3 text-sm text-indigo-950"
				role="status"
			>
				{data.noticeMessage}
			</p>
		{/if}

		<form method="GET" class="mt-6 flex flex-wrap items-end gap-3">
			<div>
				<label for="status" class="block text-xs font-medium text-gray-600">상태</label>
				<select
					id="status"
					name="status"
					class="mt-1 min-w-[10rem] rounded-md border border-gray-300 px-3 py-2 text-sm shadow-sm focus:border-indigo-500 focus:ring-1 focus:ring-indigo-500"
				>
					<option value="" selected={data.statusFilter === ''}>전체</option>
					<option value="open" selected={data.statusFilter === 'open'}>미납</option>
					<option value="paid" selected={data.statusFilter === 'paid'}>납부완료</option>
				</select>
			</div>
			<button
				type="submit"
				class="rounded-md bg-gray-900 px-4 py-2 text-sm font-medium text-white hover:bg-gray-800"
			>
				필터
			</button>
			{#if data.statusFilter}
				<a href={resolve('/payments')} class="text-sm text-indigo-600 hover:text-indigo-800">
					필터 초기화
				</a>
			{/if}
		</form>

		{#if data.localDepositPreview !== null}
			<section
				class="mt-6 rounded-lg border border-gray-200 bg-white p-4 shadow-sm"
				aria-labelledby="local-deposit-preview"
			>
				<h2 id="local-deposit-preview" class="text-lg font-semibold text-gray-900">
					입금 매칭 미리보기
				</h2>
				<p class="mt-1 text-sm text-gray-600">
					SQLite 시뮬레이션 · 저장된 미매칭 입금 및 합성 오픈뱅킹 입금의 조회 전용 제안입니다. 합성
					입금과 수기 입력을 미매칭으로 등록할 수 있습니다. 저장된 입금의 단일 후보만 직원이
					명시적으로 수납 확정할 수 있습니다. 실제 은행 연결이나 송금은 지원하지 않습니다.
				</p>
				{#if !data.localDepositPreview.enabled}
					<p class="mt-3 text-sm text-gray-600" role="status">
						자동 입금 매칭이 비활성화되어 있거나 사용 권한이 없습니다. 수기 수납을 이용하세요.
					</p>
				{:else if data.localDepositPreview.rows.length === 0}
					<p class="mt-3 text-sm text-gray-600">미리볼 입금이 없습니다.</p>
				{:else}
					<ul class="mt-4 space-y-3">
						{#each data.localDepositPreview.rows as row, i (i)}
							<li class="rounded-md border border-gray-200 p-3 text-sm">
								<p class="font-medium">
									{row.source === 'stub' ? '합성 입금' : '저장된 미매칭 입금'} · {row.id ||
										'잘못된 ID'} · {row.amountKrw === null ? '잘못된 금액' : won(row.amountKrw)}
								</p>
								<p class="text-gray-600">
									{row.depositedAt ?? '잘못된 입금일시'}{row.memo
										? ' · ' + row.memo
										: ''}{row.externalRef ? ' · 참조 ' + row.externalRef : ''}
								</p>
								{#if row.status === 'suggested' && row.suggestion}
									<p class="mt-1">
										제안 ({row.suggestion.confidence === 'high' ? '높음' : '보통'}): {row.suggestion
											.studentName} · {row.suggestion.courseName} · 청구 {row.suggestion
											.invoiceLineId} · 후보 {row.candidateCount}개
									</p>
								{:else if row.status === 'ambiguous'}
									<p class="mt-1">
										매칭 불명확 — 복수 후보 또는 동일 청구에 복수 입금 (후보 {row.candidateCount}개)
									</p>
								{:else if row.status === 'duplicate'}
									<p class="mt-1">중복 거래 참조 — 제안 없음</p>
								{:else if row.status === 'invalid'}
									<p class="mt-1">잘못된 입금 정보 — 제안 없음</p>
								{:else}
									<p class="mt-1">동일 금액의 매칭 가능한 미납 청구가 없습니다.</p>
								{/if}
								{#if data.localDepositPreview.matchScope && row.matchToken && row.source === 'stored' && row.status === 'suggested' && row.candidateCount === 1 && row.suggestion}
									<form method="POST" action="?/matchDeposit" class="mt-2">
										<input type="hidden" name="depositId" value={row.id} />
										<input
											type="hidden"
											name="invoiceLineId"
											value={row.suggestion.invoiceLineId}
										/>
										<input
											type="hidden"
											name="matchScope"
											value={data.localDepositPreview.matchScope}
										/>
										<input type="hidden" name="matchToken" value={row.matchToken} />
										<button
											type="submit"
											name="confirm"
											value="yes"
											class="rounded border px-2 py-1 text-xs"
											>이 입금으로 청구 전액 수납 확정</button
										>
									</form>
								{/if}
								{#if data.localDepositPreview.importScope && row.source === 'stub' && row.status !== 'invalid' && row.status !== 'duplicate' && row.amountKrw !== null && row.depositedAt}
									<form method="POST" action="?/importOpenBankingStubDeposit" class="mt-2">
										<input type="hidden" name="externalId" value={row.id} />
										<input type="hidden" name="amountKrw" value={String(row.amountKrw)} />
										<input type="hidden" name="depositedAt" value={row.depositedAt} />
										<input
											type="hidden"
											name="importScope"
											value={data.localDepositPreview.importScope}
										/>
										<button type="submit" class="rounded border px-2 py-1 text-xs"
											>합성 입금 미매칭 등록</button
										>
									</form>
								{/if}
							</li>
						{/each}
					</ul>
				{/if}
			</section>
		{:else if data.openBankingPreview.enabled}
			<div
				class="mt-6 rounded-lg border border-gray-200 bg-white p-4 shadow-sm"
				aria-labelledby="open-banking-stub-heading"
			>
				<h2 id="open-banking-stub-heading" class="text-lg font-semibold text-gray-900">
					오픈뱅킹(스텁) 입금 미리보기
				</h2>
				<p class="mt-1 text-sm text-gray-500">
					서울 달력 기준 <span class="font-medium text-gray-700"
						>{data.openBankingPreview.monthLabel}</span
					> 입금 스텁입니다.
				</p>
				{#if !data.openBankingPreview.configured}
					<p
						class="mt-3 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900"
						role="status"
					>
						<code class="rounded bg-amber-100/80 px-1 font-mono text-xs"
							>OPEN_BANKING_CLIENT_ID</code
						>를 설정해야 오픈뱅킹 구성이 완료됩니다.
					</p>
				{/if}
				{#if data.openBankingPreview.rows.length === 0}
					<p class="mt-4 text-sm text-gray-600">이번 달 범위에 표시할 스텁 입금이 없습니다.</p>
				{:else}
					<div class="mt-4 overflow-x-auto">
						<table class="min-w-full divide-y divide-gray-200 text-left text-sm">
							<thead class="bg-gray-50">
								<tr>
									<th class="px-3 py-2 font-medium text-gray-700">입금일시</th>
									<th class="px-3 py-2 font-medium text-gray-700">금액</th>
									<th class="px-3 py-2 font-medium text-gray-700">외부ID</th>
									<th class="px-3 py-2 font-medium text-gray-700">메모</th>
									<th class="px-3 py-2 font-medium text-gray-700">등록</th>
								</tr>
							</thead>
							<tbody class="divide-y divide-gray-100">
								{#each data.openBankingPreview.rows as row (row.externalId)}
									<tr class="hover:bg-gray-50">
										<td class="px-3 py-2 whitespace-nowrap text-gray-900"
											>{row.depositedAt.slice(0, 19).replace('T', ' ')}</td
										>
										<td class="px-3 py-2 font-medium text-gray-900">{won(row.amountKrw)}</td>
										<td class="px-3 py-2 font-mono text-xs text-gray-700">{row.externalId}</td>
										<td class="max-w-[16rem] px-3 py-2 text-gray-600">{row.memo ?? '—'}</td>
										<td class="px-3 py-2">
											<form method="POST" action="?/importOpenBankingStubDeposit" class="inline">
												<input type="hidden" name="externalId" value={row.externalId} />
												<input type="hidden" name="amountKrw" value={String(row.amountKrw)} />
												<input type="hidden" name="depositedAt" value={row.depositedAt} />
												<button
													type="submit"
													class="rounded-md border border-slate-300 bg-white px-2.5 py-1 text-xs font-medium whitespace-nowrap text-slate-800 shadow-sm hover:bg-slate-50"
												>
													미매칭 입금으로 등록
												</button>
											</form>
										</td>
									</tr>
								{/each}
							</tbody>
						</table>
					</div>
				{/if}
			</div>
		{:else}
			<p class="mt-6 text-sm text-gray-500">
				스텁은 <code class="rounded bg-gray-100 px-1 font-mono text-xs text-gray-800"
					>OPEN_BANKING_ENABLED=true</code
				> 일 때 표시됩니다.
			</p>
		{/if}

		{#if data.enrollments.length === 0}
			<p class="mt-6 text-sm text-gray-600">
				청구를 만들 수강이 없습니다.
				<a class="text-indigo-600 hover:text-indigo-800" href={resolve('/enrollments')}>수강 관리</a
				>에서 먼저 등록하세요.
			</p>
		{:else}
			<form
				method="POST"
				action="?/create"
				class="mt-6 flex flex-wrap items-end gap-3 border-t border-gray-200 pt-6"
			>
				<div>
					<label for="enrollmentId" class="block text-xs font-medium text-gray-600">수강</label>
					<select
						id="enrollmentId"
						name="enrollmentId"
						required
						class="mt-1 max-w-[24rem] min-w-[16rem] rounded-md border border-gray-300 px-3 py-2 text-sm shadow-sm focus:border-indigo-500 focus:ring-1 focus:ring-indigo-500"
					>
						<option value="" disabled selected>선택</option>
						{#each data.enrollments as e (e.id)}
							<option value={e.id}>{e.label}</option>
						{/each}
					</select>
				</div>
				<div>
					<label for="amountKrw" class="block text-xs font-medium text-gray-600">금액(원)</label>
					<input
						id="amountKrw"
						name="amountKrw"
						type="text"
						inputmode="numeric"
						required
						placeholder="120000"
						class="mt-1 w-32 rounded-md border border-gray-300 px-3 py-2 text-sm shadow-sm focus:border-indigo-500 focus:ring-1 focus:ring-indigo-500"
					/>
				</div>
				<div>
					<label for="dueDate" class="block text-xs font-medium text-gray-600">납부기한</label>
					<input
						id="dueDate"
						name="dueDate"
						type="date"
						required
						value={data.defaultDueDate}
						class="mt-1 rounded-md border border-gray-300 px-3 py-2 text-sm shadow-sm focus:border-indigo-500 focus:ring-1 focus:ring-indigo-500"
					/>
				</div>
				<div>
					<label for="description" class="block text-xs font-medium text-gray-600">설명</label>
					<input
						id="description"
						name="description"
						type="text"
						maxlength="500"
						placeholder="기본: 수강료"
						class="mt-1 min-w-[12rem] rounded-md border border-gray-300 px-3 py-2 text-sm shadow-sm focus:border-indigo-500 focus:ring-1 focus:ring-indigo-500"
					/>
				</div>
				<button
					type="submit"
					class="rounded-md bg-indigo-600 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-500"
				>
					청구 추가
				</button>
			</form>
		{/if}

		{#if data.localDepositPreview === null || data.manualDepositKey}
			<form
				method="POST"
				action="?/registerInboundDeposit"
				class="mt-8 flex flex-wrap items-end gap-3 border-t border-gray-200 pt-6"
			>
				{#if data.manualDepositKey}<input
						type="hidden"
						name="manualDepositKey"
						value={data.manualDepositKey}
					/>{/if}
				<p class="w-full text-sm font-medium text-gray-900">미매칭 입금 등록(MVP)</p>
				<p class="w-full text-xs text-gray-500">
					{#if data.localDepositPreview !== null}
						SQLite 시뮬레이션용 미매칭 입금만 등록합니다. 청구나 수납 기록은 변경하지 않습니다.
					{:else}
						오픈뱅킹 피드를 받기 전까지 실제 계좌 입금을 여기에 수기로 적습니다. 금액이 같은 미납
						청구만 매칭할 수 있습니다.
					{/if}
				</p>
				<div>
					<label for="depAmountKrw" class="block text-xs font-medium text-gray-600">금액(원)</label>
					<input
						id="depAmountKrw"
						name="amountKrw"
						type="text"
						inputmode="numeric"
						required
						placeholder="120000"
						class="mt-1 w-32 rounded-md border border-gray-300 px-3 py-2 text-sm shadow-sm focus:border-indigo-500 focus:ring-1 focus:ring-indigo-500"
					/>
				</div>
				<div>
					<label for="depositedAt" class="block text-xs font-medium text-gray-600">입금일</label>
					<input
						id="depositedAt"
						name="depositedAt"
						type="date"
						required
						value={data.defaultDueDate}
						class="mt-1 rounded-md border border-gray-300 px-3 py-2 text-sm shadow-sm focus:border-indigo-500 focus:ring-1 focus:ring-indigo-500"
					/>
				</div>
				<div>
					<label for="externalRef" class="block text-xs font-medium text-gray-600"
						>거래 참조(선택)</label
					>
					<input
						id="externalRef"
						name="externalRef"
						type="text"
						maxlength="128"
						placeholder="은행 거래번호 등"
						class="mt-1 min-w-[10rem] rounded-md border border-gray-300 px-3 py-2 text-sm shadow-sm focus:border-indigo-500 focus:ring-1 focus:ring-indigo-500"
					/>
				</div>
				<div>
					<label for="depMemo" class="block text-xs font-medium text-gray-600"
						>입금 표시(선택)</label
					>
					<input
						id="depMemo"
						name="memo"
						type="text"
						maxlength="200"
						placeholder="입금자 표시 이름"
						class="mt-1 min-w-[12rem] rounded-md border border-gray-300 px-3 py-2 text-sm shadow-sm focus:border-indigo-500 focus:ring-1 focus:ring-indigo-500"
					/>
				</div>
				<button
					type="submit"
					class="rounded-md bg-slate-700 px-4 py-2 text-sm font-medium text-white hover:bg-slate-600"
				>
					입금 줄 추가
				</button>
			</form>
		{/if}

		{#if data.localDepositPreview === null && data.pendingDeposits.length > 0}
			<div class="mt-8 rounded-lg border border-gray-200 bg-white p-4 shadow-sm">
				<h2 class="text-lg font-semibold text-gray-900">미매칭 입금</h2>
				<p class="mt-1 text-sm text-gray-500">
					금액이 일치하는 미납 청구가 있어야 「청구 매칭」이 가능합니다. 매칭 시 수납 방식은
					<code class="rounded bg-gray-100 px-1 text-xs text-gray-800">은행 거래(bank_import)</code> 로
					기록되고 입금 표시 내용은 수납 비고에 포함됩니다.
				</p>
				<div class="mt-4 space-y-4">
					{#each data.pendingDeposits as dep (dep.id)}
						{@const cand = linesForDeposit(dep)}
						{@const suggestion = data.autoMatchSuggestions.find((s) => s.depositId === dep.id)}
						<div class="rounded-md border border-amber-100 bg-amber-50/80 p-3 text-sm">
							<p class="font-medium text-gray-900">
								{won(dep.amountKrw)}
								<span class="font-normal text-gray-600">&nbsp;·&nbsp;</span>
								{dep.depositedAt.slice(0, 10)}
								{#if dep.externalRef}<span class="font-normal text-gray-600"
										>&nbsp;·&nbsp;참조 {dep.externalRef}</span
									>{/if}
								{#if dep.memo}<span class="font-normal text-gray-600"
										>&nbsp;·&nbsp;표시 {dep.memo}</span
									>{/if}
							</p>
							{#if cand.length === 0}
								<p class="mt-2 text-amber-900">동일 금액의 미납 청구가 없습니다.</p>
							{:else}
								{#if suggestion}
									<p class="mt-2 text-xs">
										<span
											class="inline-flex rounded-full px-2 py-0.5 font-medium {suggestion.confidence ===
											'high'
												? 'bg-emerald-100 text-emerald-800'
												: 'bg-gray-200 text-gray-700'}"
										>
											자동 제안 ({suggestion.confidence === 'high' ? '높음' : '보통'})
										</span>
										<span class="ml-1 text-gray-500">
											입금 표시·금액 기준 제안 — 매칭 전 내용을 확인하세요.
										</span>
									</p>
								{/if}
								<form
									method="POST"
									action="?/matchDeposit"
									class="mt-3 flex flex-wrap items-center gap-2"
								>
									<input type="hidden" name="depositId" value={dep.id} />
									<label for={`match-${dep.id}`} class="sr-only">매칭할 청구</label>
									<select
										id={`match-${dep.id}`}
										name="invoiceLineId"
										required
										autocomplete="off"
										class="max-w-full min-w-[14rem] rounded-md border border-gray-300 bg-white px-3 py-2 text-sm shadow-sm focus:border-indigo-500 focus:ring-1 focus:ring-indigo-500"
									>
										{#each cand as line (line.id)}
											<option value={line.id} selected={suggestion?.invoiceLineId === line.id}>
												{line.studentName}
												&nbsp;·&nbsp;
												{line.courseName}
												&nbsp;·&nbsp;
												{line.description}
												&nbsp;·&nbsp;기한&nbsp;{line.dueDate || '—'}
											</option>
										{/each}
									</select>
									<button
										type="submit"
										class="rounded-md bg-emerald-600 px-3 py-2 text-sm font-medium text-white hover:bg-emerald-500"
									>
										{suggestion ? '제안 매칭' : '청구 매칭'}
									</button>
								</form>
							{/if}
						</div>
					{/each}
				</div>
			</div>
		{/if}

		<div class="mt-6 overflow-x-auto rounded-lg border border-gray-200 bg-white shadow-sm">
			<table class="min-w-full divide-y divide-gray-200 text-left text-sm">
				<thead class="bg-gray-50">
					<tr>
						<th class="px-4 py-3 font-medium text-gray-700">학생</th>
						<th class="px-4 py-3 font-medium text-gray-700">클래스</th>
						<th class="px-4 py-3 font-medium text-gray-700">설명</th>
						<th class="px-4 py-3 font-medium text-gray-700">금액</th>
						<th class="px-4 py-3 font-medium text-gray-700">기한</th>
						<th class="px-4 py-3 font-medium text-gray-700">상태</th>
						<th class="min-w-[11rem] px-4 py-3 font-medium text-gray-700">작업</th>
					</tr>
				</thead>
				<tbody class="divide-y divide-gray-100">
					{#each data.rows as row (row.id)}
						<tr class="hover:bg-gray-50">
							<td class="px-4 py-3 text-gray-900">{row.studentName}</td>
							<td class="px-4 py-3 text-gray-600">{row.courseName}</td>
							<td class="px-4 py-3 text-gray-600">{row.description}</td>
							<td class="px-4 py-3 font-medium text-gray-900">
								{won(row.amountKrw)}
								{#if 'receivedKrw' in row && 'remainingKrw' in row}
									<div class="mt-1 text-xs font-normal text-gray-600">
										누적 수납 {won(row.receivedKrw)}
									</div>
									<div class="text-xs font-normal text-gray-600">
										남은 금액 {won(row.remainingKrw)}
									</div>
								{/if}
							</td>
							<td class="px-4 py-3 text-gray-600">{row.dueDate ?? '—'}</td>
							<td class="px-4 py-3">
								{#if row.status === 'open'}
									<span
										class="rounded-full bg-amber-100 px-2 py-0.5 text-xs font-medium text-amber-900"
										>{'receivedKrw' in row && row.receivedKrw > 0 ? '부분 수납' : '미납'}</span
									>
								{:else}
									<span
										class="rounded-full bg-green-100 px-2 py-0.5 text-xs font-medium text-green-900"
										>납부완료</span
									>
									{#if row.paidAt}
										<div class="mt-1 text-xs text-gray-500">{row.paidAt.slice(0, 10)}</div>
									{/if}
								{/if}
							</td>
							<td class="px-4 py-3">
								<div class="flex flex-wrap items-center gap-2">
									{#if row.status === 'open'}
										{#if data.partialReceiptKeys?.[row.id] && 'remainingKrw' in row && row.remainingKrw > 0}
											<ManualReceiptForm
												invoiceId={row.id}
												remainingKrw={row.remainingKrw}
												requestId={data.partialReceiptKeys[row.id]}
												retry={readyScope ? undefined : form?.partialReceiptRetry}
												scope={data.partialReceiptScope ?? ''}
												blocked={recoveryBlocked}
												onStart={startReceipt}
												onFinish={finishReceipt}
											/>
										{:else}
											<form
												method="POST"
												action="?/markPaid"
												use:enhance={({ cancel }) => {
													if (recoveryBlocked) cancel();
												}}
											>
												<input type="hidden" name="id" value={row.id} />
												<button
													type="submit"
													disabled={recoveryBlocked}
													class="text-sm font-medium text-indigo-600 hover:text-indigo-800 disabled:opacity-50"
												>
													{'receivedKrw' in row && row.receivedKrw > 0 ? '잔액 완납' : '납부 처리'}
												</button>
											</form>
										{/if}
										<form method="POST" action="?/notifyPaymentDue">
											<input type="hidden" name="id" value={row.id} />
											<button
												type="submit"
												class="text-sm font-medium text-violet-700 hover:text-violet-900"
												title={data.parentNotifySmsEnabled
													? '연결·동의한 학부모에게 납부 안내 SMS(스텁) 발송'
													: 'PARENT_NOTIFY_SMS_ENABLED=true 로 스텁 발송 테스트'}
											>
												SMS
											</button>
										</form>
										<form method="POST" action="?/notifyPaymentDueEmail">
											<input type="hidden" name="id" value={row.id} />
											<button
												type="submit"
												class="text-sm font-medium text-sky-700 hover:text-sky-900"
												title={data.parentNotifyEmailEnabled
													? '이메일 동의 학부모에게 발송(SMTP 있으면 실발송)'
													: 'PARENT_NOTIFY_EMAIL_ENABLED=true'}
											>
												이메일
											</button>
										</form>
										<form method="POST" action="?/notifyPaymentDuePush">
											<input type="hidden" name="id" value={row.id} />
											<button
												type="submit"
												class="text-sm font-medium text-teal-700 hover:text-teal-900"
												title={data.parentNotifyPushEnabled
													? '푸시 동의·구독 ID 학부모에게 스텁 발송'
													: 'PARENT_NOTIFY_PUSH_ENABLED=true'}
											>
												푸시
											</button>
										</form>
										{#if !('canDelete' in row) || row.canDelete === 1}
											<form
												method="POST"
												action="?/delete"
												use:enhance={({ cancel }) => {
													if (recoveryBlocked || !confirm('미납 청구를 삭제할까요?')) cancel();
												}}
											>
												<input type="hidden" name="id" value={row.id} />
												<button
													type="submit"
													disabled={recoveryBlocked}
													class="text-sm font-medium text-red-600 hover:text-red-800 disabled:opacity-50"
												>
													삭제
												</button>
											</form>
										{/if}
									{:else}
										<span class="text-xs text-gray-400">—</span>
									{/if}
								</div>
							</td>
						</tr>
					{:else}
						<tr>
							<td colspan="7" class="px-4 py-8 text-center text-gray-500">
								{#if data.statusFilter}
									조건에 맞는 청구가 없습니다.
								{:else}
									등록된 청구가 없습니다.
								{/if}
							</td>
						</tr>
					{/each}
				</tbody>
			</table>
		</div>

		<div class="mt-8 rounded-lg border border-gray-200 bg-white p-4 shadow-sm">
			<h2 class="text-lg font-semibold text-gray-900">최근 수납 이력</h2>
			<p class="mt-1 text-sm text-gray-500">
				미납 청구의 「납부 처리」 또는 입금의 「청구 매칭」 시 기록입니다. 최대 30건.
			</p>
			{#if data.recentPayments.length === 0}
				<p class="mt-4 text-sm text-gray-600">등록된 수납 이력이 없습니다.</p>
			{:else}
				<div class="mt-4 overflow-x-auto">
					<table class="min-w-full divide-y divide-gray-200 text-left text-sm">
						<thead class="bg-gray-50">
							<tr>
								<th class="px-3 py-2 font-medium text-gray-700">일시</th>
								<th class="px-3 py-2 font-medium text-gray-700">학생</th>
								<th class="px-3 py-2 font-medium text-gray-700">클래스</th>
								<th class="px-3 py-2 font-medium text-gray-700">청구 설명</th>
								<th class="px-3 py-2 font-medium text-gray-700">금액</th>
								<th class="px-3 py-2 font-medium text-gray-700">방식</th>
								<th class="px-3 py-2 font-medium text-gray-700">거래 참조</th>
								<th class="px-3 py-2 font-medium text-gray-700">기록 사용자</th>
							</tr>
						</thead>
						<tbody class="divide-y divide-gray-100">
							{#each data.recentPayments as pmt (pmt.id)}
								<tr class="hover:bg-gray-50">
									<td class="px-3 py-2 text-gray-900"
										>{pmt.paidAt.slice(0, 16).replace('T', ' ')}</td
									>
									<td class="px-3 py-2 text-gray-900">{pmt.studentName}</td>
									<td class="px-3 py-2 text-gray-600">{pmt.courseName}</td>
									<td class="px-3 py-2 text-gray-600">{pmt.description}</td>
									<td class="px-3 py-2 font-medium text-gray-900">{won(pmt.amountKrw)}</td>
									<td class="px-3 py-2 text-gray-600">
										{#if pmt.method === 'manual'}수기{:else}은행 거래{/if}
									</td>
									<td
										class="max-w-[10rem] truncate px-3 py-2 font-mono text-xs text-gray-500"
										title={pmt.externalRef ?? ''}>{pmt.externalRef ?? '—'}</td
									>
									<td class="px-3 py-2 font-mono text-xs text-gray-500">{pmt.recordedByUserId}</td>
								</tr>
							{/each}
						</tbody>
					</table>
				</div>
			{/if}
		</div>
	{/if}
</section>
