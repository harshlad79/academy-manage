<script lang="ts">
	import { enhance } from '$app/forms';
	import type { SubmitFunction } from '@sveltejs/kit';
	import { tick } from 'svelte';

	type Retry = { id: string; amountKrw: string; requestId: string };
	let {
		invoiceId,
		remainingKrw,
		requestId,
		retry,
		scope,
		blocked,
		onStart,
		onFinish
	}: {
		invoiceId: string;
		remainingKrw: number;
		requestId: string;
		retry?: Retry;
		scope: string;
		blocked: boolean;
		onStart: (id: string, amountKrw: number, requestId: string) => boolean;
		onFinish: (id: string, requestId: string, confirmed: boolean) => void;
	} = $props();

	let intent = $state<{ amountKrw: string; requestId: string } | null>(null);
	let pending = $state(false);
	let uncertain = $state(false);
	let localError = $state('');
	let submittedRetry = $derived(retry?.id === invoiceId ? retry : undefined);
	let token = $derived(intent?.requestId ?? submittedRetry?.requestId ?? requestId);
	let amount = $derived(intent?.amountKrw ?? submittedRetry?.amountKrw ?? '');
	let maximum = $derived(Math.min(remainingKrw, 1_000_000_000));
	$effect(() => {
		if (!blocked && !pending && intent) {
			intent = null;
			uncertain = false;
			localError = '';
		}
	});

	const submitReceipt: SubmitFunction = ({ formData, cancel }) => {
		if (pending || blocked) {
			cancel();
			return;
		}
		const next = { amountKrw: String(formData.get('amountKrw') ?? ''), requestId: token };
		if (uncertain && intent && next.amountKrw !== intent.amountKrw) {
			cancel();
			return;
		}
		if (!onStart(invoiceId, Number(next.amountKrw), next.requestId)) {
			cancel();
			return;
		}
		intent = next;
		formData.set('scope', scope);
		formData.set('requestId', next.requestId);
		pending = true;
		localError = '';
		return async ({ result, update }) => {
			let confirmed = false;
			try {
				if (result.type === 'error') {
					uncertain = true;
					localError = '수납 응답을 확인하지 못했습니다. 같은 금액과 요청으로 다시 시도하세요.';
					return;
				}
				if (result.type === 'success') {
					await update({ reset: false });
					await tick();
					if (requestId === next.requestId) {
						uncertain = true;
						localError =
							'수납은 확인됐지만 화면 갱신이 완료되지 않았습니다. 같은 요청으로 다시 확인하세요.';
						return;
					}
					intent = null;
					uncertain = false;
					confirmed = true;
				} else if (result.type === 'failure') {
					await update({ reset: false, invalidateAll: false });
					// Server failure retains the same intent. Do not silently mint a new key.
					uncertain = result.status >= 500;
				} else {
					await update();
				}
			} catch {
				uncertain = true;
				localError = '수납 결과를 확인하지 못했습니다. 같은 요청으로 다시 시도하세요.';
			} finally {
				pending = false;
				onFinish(invoiceId, next.requestId, confirmed);
			}
		};
	};

	const settle: SubmitFunction = ({ cancel }) => {
		if (pending || uncertain || blocked) {
			cancel();
			return;
		}
		pending = true;
		return async ({ update }) => {
			try {
				await update();
			} finally {
				pending = false;
			}
		};
	};
</script>

<div class="flex min-w-44 flex-col gap-2">
	<form method="POST" action="?/markPaid" use:enhance={submitReceipt} class="space-y-1">
		<input type="hidden" name="id" value={invoiceId} />
		<input type="hidden" name="requestId" value={token} />
		<input type="hidden" name="scope" value={scope} />
		<label for={'receipt-amount-' + invoiceId} class="block text-xs font-medium text-gray-700"
			>수납 금액 (원)</label
		>
		<input
			id={'receipt-amount-' + invoiceId}
			name="amountKrw"
			type="number"
			min="1"
			max={maximum}
			step="1"
			required
			value={amount}
			readonly={pending || uncertain || blocked}
			aria-describedby={'receipt-help-' + invoiceId}
			class="w-40 rounded border border-gray-300 px-2 py-1 text-sm"
		/>
		<p id={'receipt-help-' + invoiceId} class="text-xs text-gray-500">
			1원부터 {maximum.toLocaleString('ko-KR')}원까지 입력
		</p>
		<button
			type="submit"
			disabled={pending || blocked}
			class="rounded bg-indigo-600 px-3 py-1 text-sm text-white disabled:opacity-50"
		>
			{pending ? '처리 중…' : uncertain ? '같은 요청 재시도' : '수납 기록'}
		</button>
		{#if localError}<p role="alert" class="text-xs text-red-700">{localError}</p>{/if}
	</form>
	<form method="POST" action="?/markPaid" use:enhance={settle}>
		<input type="hidden" name="id" value={invoiceId} />
		<button
			type="submit"
			disabled={pending || uncertain || blocked}
			class="text-sm font-medium text-indigo-600 hover:text-indigo-800 disabled:opacity-50"
			>잔액 완납</button
		>
	</form>
</div>
