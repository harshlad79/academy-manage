<script lang="ts">
	import type { PageData, ActionData } from './$types';
	let { data, form }: { data: PageData; form: ActionData } = $props();
</script>

<section class="max-w-2xl">
	<h1 class="text-2xl font-semibold text-gray-900">학원 설정</h1>
	<p class="mt-2 text-sm text-gray-700">{data.academyName}</p>
	<p class="mt-2 text-sm text-gray-600">
		학부모 포털을 비활성화하면 연결된 학부모에게 자녀 정보가 표시되지 않습니다. 연결 관계와 기록은
		유지됩니다.
	</p>
	{#if form?.error}<p role="alert" class="mt-3 text-red-700">{form.error}</p>{/if}
	{#if form?.success}<p role="status" class="mt-3 text-green-700">저장했습니다.</p>{/if}
	<form method="POST" action="?/save" class="mt-6 space-y-3">
		<input type="hidden" name="academyId" value={data.academyId} />
		<input
			type="hidden"
			name="expectedParentPortalEnabled"
			value={String(data.parentPortalEnabled)}
		/>
		<label for="parentPortalEnabled" class="block text-sm font-medium">학부모 포털</label>
		<select
			id="parentPortalEnabled"
			name="parentPortalEnabled"
			value={String(data.parentPortalEnabled)}
			class="rounded border border-gray-300 px-3 py-2"
		>
			<option value="true">활성화</option>
			<option value="false">비활성화</option>
		</select>
		<button type="submit" class="rounded bg-indigo-600 px-4 py-2 text-sm text-white">저장</button>
	</form>
	<p class="mt-6 text-sm text-gray-600">
		SQLite에서는 은행 자동 조회, 소통·공지, 계정 초대 설정을 지원하지 않습니다.
	</p>
</section>
