<script lang="ts">
	import { enhance } from '$app/forms';
	import { resolve } from '$app/paths';
	import type { PageData } from './$types';

	type FormFlash = {
		error?: string;
		success?: boolean;
		name?: string;
		grade?: string;
		guardianName?: string;
		guardianPhone?: string;
	};

	let { data, form }: { data: PageData; form?: FormFlash } = $props();
</script>

<section class="max-w-lg">
	<h1 class="text-2xl font-semibold text-gray-900">학생 수정</h1>
	<p class="mt-1 text-sm text-gray-500">학원 스코프 내에서만 수정됩니다.</p>

	{#if form?.error}
		<p
			class="mt-4 rounded-md border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800"
			role="alert"
		>
			{form.error}
		</p>
	{/if}

	{#if data.noticeMessage}
		<p
			class="mt-4 rounded-md border px-4 py-3 text-sm {data.noticeMessage.includes('실패')
				? 'border-amber-200 bg-amber-50 text-amber-950'
				: 'border-emerald-200 bg-emerald-50 text-emerald-950'}"
		>
			{data.noticeMessage}
		</p>
	{/if}

	<form method="POST" action="?/update" use:enhance class="mt-6 space-y-4">
		<div>
			<label for="name" class="block text-sm font-medium text-gray-700">이름</label>
			<input
				id="name"
				name="name"
				required
				maxlength="120"
				value={form?.name ?? data.student.name}
				class="mt-1 w-full rounded-md border border-gray-300 px-3 py-2 text-sm shadow-sm focus:border-indigo-500 focus:ring-1 focus:ring-indigo-500"
			/>
		</div>
		<div>
			<label for="grade" class="block text-sm font-medium text-gray-700">학년</label>
			<input
				id="grade"
				name="grade"
				maxlength="40"
				value={form?.grade ?? data.student.grade}
				class="mt-1 w-full rounded-md border border-gray-300 px-3 py-2 text-sm shadow-sm focus:border-indigo-500 focus:ring-1 focus:ring-indigo-500"
				placeholder="예: 고1"
			/>
		</div>
		<div>
			<label for="guardianName" class="block text-sm font-medium text-gray-700">보호자 이름</label>
			<input
				id="guardianName"
				name="guardianName"
				maxlength="80"
				value={form?.guardianName ?? data.student.guardianName}
				class="mt-1 w-full rounded-md border border-gray-300 px-3 py-2 text-sm shadow-sm focus:border-indigo-500 focus:ring-1 focus:ring-indigo-500"
				placeholder="선택"
			/>
		</div>
		<div>
			<label for="guardianPhone" class="block text-sm font-medium text-gray-700"
				>보호자 휴대번호</label
			>
			<input
				id="guardianPhone"
				name="guardianPhone"
				type="tel"
				maxlength="20"
				value={form?.guardianPhone ?? data.student.guardianPhone}
				class="mt-1 w-full rounded-md border border-gray-300 px-3 py-2 text-sm shadow-sm focus:border-indigo-500 focus:ring-1 focus:ring-indigo-500"
				placeholder="01012345678"
			/>
			<p class="mt-1 text-xs text-gray-500">상담·SMS 초대·추후 공지 연락에 사용합니다.</p>
		</div>
		<div class="flex gap-3 pt-2">
			<button
				type="submit"
				class="rounded-md bg-indigo-600 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-500"
			>
				저장
			</button>
			<a
				href={resolve('/students')}
				class="rounded-md border border-gray-300 bg-white px-4 py-2 text-sm font-medium text-gray-700 hover:bg-gray-50"
			>
				취소
			</a>
		</div>
	</form>
	{#if data.parentInviteSupported}
		<div class="mt-10 border-t border-gray-200 pt-6">
			<h2 class="text-lg font-semibold text-gray-900">학부모 SMS 초대</h2>
			<p class="mt-1 text-sm text-gray-500">
				보호자 번호로 학부모 포털 가입 링크를 보냅니다. 수락 후 아래에서 자녀와 연결하세요.
			</p>
			<form
				method="POST"
				action="?/createParentSmsInvite"
				class="mt-4 flex flex-wrap items-end gap-3"
			>
				<input
					type="hidden"
					name="guardianPhone"
					value={form?.guardianPhone ?? data.student.guardianPhone}
				/>
				<button
					type="submit"
					disabled={!data.student.guardianPhone}
					class="rounded-md bg-indigo-600 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-500 disabled:cursor-not-allowed disabled:bg-gray-300"
				>
					SMS 초대 보내기
				</button>
			</form>
			{#if !data.student.guardianPhone}
				<p class="mt-2 text-xs text-amber-800">보호자 휴대번호를 저장한 뒤 초대할 수 있습니다.</p>
			{/if}
			{#if data.pendingParentInvite}
				<div class="mt-4 rounded-lg border border-gray-200 bg-gray-50 p-4 text-sm">
					<p>
						대기 중 초대 · <span class="font-mono">{data.pendingParentInvite.phone}</span> · 만료
						{data.pendingParentInvite.expiresAt.slice(0, 10)}
					</p>
					<input
						readonly
						class="mt-2 w-full rounded border border-gray-200 bg-white px-2 py-1 font-mono text-[11px]"
						value={`${data.inviteAcceptOrigin}${resolve('/invite/accept')}?token=${encodeURIComponent(data.pendingParentInvite.token)}`}
					/>
					<form method="POST" action="?/resendParentSmsInvite" class="mt-2 inline">
						<input type="hidden" name="inviteId" value={data.pendingParentInvite.id} />
						<button type="submit" class="text-sm font-medium text-indigo-600 hover:text-indigo-800">
							SMS 재발송
						</button>
					</form>
				</div>
			{/if}
		</div>
	{:else}
		<p role="status" class="mt-6 text-sm text-gray-600">
			SQLite 시뮬레이션에서는 이미 등록된 계정만 연결할 수 있습니다. 학부모 초대와 포털의 자녀 정보
			조회는 아직 지원하지 않습니다.
		</p>
	{/if}
	{#if data.parentManagementSupported}
		<div class="mt-10 border-t border-gray-200 pt-6">
			<h2 class="text-lg font-semibold text-gray-900">학부모 연결</h2>
			<p class="mt-1 text-sm text-gray-500">
				학원의 기존 학부모 계정과 이 학생을 연결합니다. 보호자 연락처만으로는 계정이 연결되지
				않습니다.
			</p>

			<div class="mt-4 overflow-hidden rounded-lg border border-gray-200 bg-white shadow-sm">
				<table class="min-w-full divide-y divide-gray-200 text-left text-sm">
					<thead class="bg-gray-50">
						<tr>
							<th class="px-4 py-3 font-medium text-gray-700">학부모 계정</th>
							<th class="w-28 px-4 py-3 font-medium text-gray-700">작업</th>
						</tr>
					</thead>
					<tbody class="divide-y divide-gray-100">
						{#each data.linkedParents as p (p.parentUserId)}
							<tr class="hover:bg-gray-50">
								<td class="px-4 py-3 font-mono text-xs text-gray-700">{p.parentUserId}</td>
								<td class="px-4 py-3">
									<form
										method="POST"
										action="?/unlinkParent"
										class="inline"
										use:enhance={({ cancel }) => {
											if (!confirm(`「${p.parentUserId}」 연결을 해제할까요?`)) cancel();
										}}
									>
										<input type="hidden" name="parentUserId" value={p.parentUserId} />
										<button
											type="submit"
											class="text-sm font-medium text-red-600 hover:text-red-800"
										>
											연결 해제
										</button>
									</form>
								</td>
							</tr>
						{:else}
							<tr>
								<td colspan="2" class="px-4 py-6 text-center text-sm text-gray-500">
									연결된 학부모가 없습니다.
								</td>
							</tr>
						{/each}
					</tbody>
				</table>
			</div>

			<form method="POST" action="?/linkParent" class="mt-4 flex flex-wrap items-end gap-3">
				<div class="flex-1">
					<label for="parent-select" class="block text-xs font-medium text-gray-600">
						새 학부모 연결
					</label>
					<select
						id="parent-select"
						name="parentUserId"
						required
						class="mt-1 w-full rounded-md border border-gray-300 px-3 py-2 text-sm shadow-sm focus:border-indigo-500 focus:ring-1 focus:ring-indigo-500"
					>
						<option value="" disabled selected>학부모 계정을 선택하세요</option>
						{#each data.candidateParents as p (p.parentUserId)}
							<option value={p.parentUserId}>{p.parentUserId}</option>
						{/each}
					</select>
				</div>
				<button
					type="submit"
					disabled={data.candidateParents.length === 0}
					class="rounded-md bg-indigo-600 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-500 disabled:cursor-not-allowed disabled:bg-gray-300"
				>
					연결
				</button>
			</form>
			{#if data.candidateParents.length === 0}
				<p class="mt-2 text-xs text-gray-500">
					연결 가능한 학부모 계정이 없습니다. 학원의 학부모 멤버십을 먼저 추가하세요.
				</p>
			{/if}
		</div>
	{:else}
		<p role="status" class="mt-6 text-sm text-gray-600">학부모 계정 연결은 지원하지 않습니다.</p>
	{/if}
</section>
