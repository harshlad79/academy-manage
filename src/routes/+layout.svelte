<script lang="ts">
	import '../app.css';
	import Navigation from '$lib/components/Navigation.svelte';

	let { data, children } = $props();
</script>

<div class="flex min-h-screen flex-col bg-gray-50 md:flex-row">
	<Navigation
		user={data.user}
		links={data.navLinks}
		brand={data.portalBrand ?? '학원 관리'}
		academySwitcher={data.academySwitcher}
	/>
	<main class="flex-1 p-4 md:p-8">
		{@render children()}
	</main>
</div>
