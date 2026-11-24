<script lang="ts">
	import { resolve } from '$app/paths';
	import type { PageData, ActionData } from './$types';
	let { data, form }: { data: PageData; form: ActionData } = $props();
</script>

<section class="max-w-2xl">
	<a class="text-sm text-indigo-600" href={resolve('/attendance')}>출결로 돌아가기</a>
	<h1 class="mt-4 text-2xl font-semibold text-gray-900">학부모 계정 연결</h1>
	<p class="mt-2 text-sm text-gray-700">{data.courseName} · {data.studentName}</p>
	<p class="mt-2 text-sm text-gray-600">
		담당 수강생에게 이미 등록된 학부모 계정을 지정합니다. 연결하면 해당 계정에서 자녀 정보를 볼 수
		있습니다. 실제 학부모 계정인지 확인 후 선택하세요. 연결 해제와 초대는 관리자에게 문의하세요.
	</p>
	{#if form?.error}<p role="alert" class="mt-3 text-red-700">{form.error}</p>{/if}
	{#if form?.success}<p role="status" class="mt-3 text-green-700">연결했습니다.</p>{/if}
	<h2 class="mt-6 font-semibold">연결된 계정</h2>
	{#if data.linkedParents.length === 0}<p class="mt-2 text-sm text-gray-600">
			연결된 계정이 없습니다.
		</p>
	{:else}<ul class="mt-2 list-disc pl-5 text-sm">
			{#each data.linkedParents as parent (parent.parentUserId)}<li>
					{parent.parentUserId}
				</li>{/each}
		</ul>{/if}
	{#if data.candidateParents.length > 0}
		<form method="POST" action="?/linkParent" class="mt-6 space-y-3">
			<label for="parentUserId" class="block text-sm font-medium">학부모 계정</label>
			<select
				id="parentUserId"
				name="parentUserId"
				required
				class="rounded border border-gray-300 px-3 py-2"
			>
				<option value="" selected disabled>계정 선택</option>
				{#each data.candidateParents as parent (parent.parentUserId)}<option
						value={parent.parentUserId}>{parent.parentUserId}</option
					>{/each}
			</select>
			<button type="submit" class="rounded bg-indigo-600 px-4 py-2 text-sm text-white">연결</button>
		</form>
	{:else}<p class="mt-6 text-sm text-gray-600">연결할 수 있는 기존 계정이 없습니다.</p>{/if}
</section>
