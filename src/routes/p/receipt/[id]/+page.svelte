<script lang="ts">
	import { onMount, tick } from 'svelte';
	import { resolve } from '$app/paths';
	import type { PageData } from './$types';
	let { data }: { data: PageData } = $props();
	onMount(() => {
		// The print form forces a fresh authorized server load, not a cached history row.
		if (data.printRequested) void tick().then(() => window.print());
	});
</script>

<section
	class="mx-auto max-w-lg rounded-lg border border-gray-200 bg-white p-6 text-gray-900 print:border-0 print:p-0"
>
	<h1 class="text-xl font-semibold">{data.academyDisplayName}</h1>
	<h2 class="mt-2 text-lg font-semibold">납부 영수증</h2>
	<p class="mt-2 text-sm text-gray-600">
		시뮬레이션 수납 기록 확인용 · 세금계산서 또는 법정 증빙 발행이 아닙니다.
	</p>
	<dl class="mt-6 space-y-3 text-sm">
		<div class="flex justify-between gap-4 border-b pb-2">
			<dt>납부일시 (서울)</dt>
			<dd>{data.receipt.paidAtLabel}</dd>
		</div>
		<div class="flex justify-between gap-4 border-b pb-2">
			<dt>학생</dt>
			<dd>{data.receipt.studentName}</dd>
		</div>
		<div class="flex justify-between gap-4 border-b pb-2">
			<dt>클래스</dt>
			<dd>{data.receipt.courseName}</dd>
		</div>
		<div class="flex justify-between gap-4 border-b pb-2">
			<dt>청구 항목</dt>
			<dd>{data.receipt.description}</dd>
		</div>
		<div class="flex justify-between gap-4 border-b pb-2">
			<dt>이번 수납 금액</dt>
			<dd class="font-semibold">
				{data.receipt.amountKrw.toLocaleString('ko-KR', { style: 'currency', currency: 'KRW' })}
			</dd>
		</div>
		<div class="flex justify-between gap-4 border-b pb-2">
			<dt>납부 방식</dt>
			<dd>{data.receipt.method === 'manual' ? '수기 등록' : '은행 거래'}</dd>
		</div>
		<div class="flex justify-between gap-4 pb-2">
			<dt>수납 기록 ID</dt>
			<dd class="font-mono break-all">{data.receipt.id}</dd>
		</div>
	</dl>
	<p class="mt-4 text-xs text-gray-500">
		한 건의 실제 등록된 수납 내역입니다. 청구액·누적 납부액·잔액과 다를 수 있습니다.
	</p>
	<div class="mt-6 flex gap-4 print:hidden">
		<a href={resolve('/p')} class="text-indigo-700">납부 이력으로</a>
		<form
			method="GET"
			action={resolve('/p/receipt/[id]', { id: data.receipt.id })}
			data-sveltekit-reload
		>
			<input type="hidden" name="print" value="1" />
			<button type="submit" class="font-medium text-indigo-700">영수증 인쇄</button>
		</form>
	</div>
</section>

<style>
	@media print {
		:global(.min-h-screen > details),
		:global(aside.w-64.shrink-0) {
			display: none !important;
		}
		:global(main.flex-1) {
			padding: 0 !important;
			background: white !important;
		}
		:global(.min-h-screen.bg-gray-50) {
			min-height: auto !important;
			background: white !important;
		}
	}
</style>
