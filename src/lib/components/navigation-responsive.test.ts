import { describe, expect, it, vi } from 'vitest';
import { render } from 'svelte/server';
import Navigation from './Navigation.svelte';

vi.mock('$app/paths', () => ({ resolve: (path: string) => path }));

describe('responsive navigation (PRD §11)', () => {
	it('renders a closed native mobile disclosure and the desktop navigation from the same supplied links', () => {
		const { body } = render(Navigation, {
			props: { user: null, links: [{ href: '/attendance', label: '출결' }] }
		});
		expect(body).toMatch(/<details[^>]*class="[^"]*md:hidden[^"]*"[^>]*>/);
		expect(body).toMatch(/<summary[^>]*>/);
		expect(body).not.toMatch(/<details[^>]*\sopen(?:[\s=>])/);
		expect(body).toMatch(/<aside[^>]*class="[^"]*hidden[^"]*md:block[^"]*"/);
		expect(body.match(/href="\/attendance"/g)).toHaveLength(2);
		expect(body).not.toContain('목업');
		expect(body).not.toContain('name="academyId"');
	});

	it('keeps real academy selection in both responsive views without adding other links', () => {
		const { body } = render(Navigation, {
			props: {
				user: null,
				links: [{ href: '/payments', label: '수납' }],
				academySwitcher: {
					formAction: '/academy?/switch',
					currentId: 'fixture-a',
					items: [
						{ id: 'fixture-a', name: 'A', status: 'active' },
						{ id: 'fixture-b', name: 'B', status: 'inactive' }
					]
				}
			}
		});
		expect(body.match(/action="\/academy\?\/switch"/g)).toHaveLength(2);
		expect(body.match(/name="academyId"/g)).toHaveLength(2);
		expect(body.match(/value="fixture-a" selected/g)).toHaveLength(2);
		expect(body).toContain('B (비활성)');
		expect(body).not.toContain('href="/attendance"');
		expect(body).not.toContain('목업');
	});
});
