import { fail, redirect } from '@sveltejs/kit';

import connectDB from '$lib/server/db';
import { isSqliteSimulationMode } from '$lib/server/simulation-mode';
import { validDirectoryFields } from '$lib/server/sqlite-student-scope';
import { simulationCreateAcademyInquiry } from '$lib/simulation/sqlite';
import {
	AcademyInquiry,
	validateAcademyInquiryCreateInput,
	type AcademyInquiryCreateInput
} from '$lib/server/models/academy-inquiry';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async () => ({});

function formStr(fd: FormData, key: string): string {
	return fd.get(key)?.toString().trim() ?? '';
}

function readFormInput(fd: FormData): AcademyInquiryCreateInput {
	return {
		academyName: formStr(fd, 'academyName'),
		contactName: formStr(fd, 'contactName'),
		phone: formStr(fd, 'phone'),
		email: formStr(fd, 'email'),
		region: formStr(fd, 'region'),
		memo: formStr(fd, 'memo')
	};
}

export const actions: Actions = {
	default: async ({ request }) => {
		if (isSqliteSimulationMode()) {
			let fd: FormData;
			try {
				fd = await request.formData();
			} catch {
				return fail(400, { error: '문의 입력 항목이 올바르지 않습니다.' });
			}
			if (
				!validDirectoryFields(fd, [
					'academyName',
					'contactName',
					'phone',
					'email',
					'region',
					'memo'
				])
			)
				return fail(400, { error: '문의 입력 항목이 올바르지 않습니다.' });
			const input = readFormInput(fd);
			const validated = validateAcademyInquiryCreateInput(input);
			if (!validated.ok) return fail(400, { error: validated.error, values: input });
			try {
				if (simulationCreateAcademyInquiry(validated.fields) !== 'ok')
					return fail(400, { error: '문의 입력 항목이 올바르지 않습니다.', values: input });
			} catch {
				return fail(500, {
					error: '문의 접수에 실패했습니다. 잠시 후 다시 시도해 주세요.',
					values: input
				});
			}
			redirect(303, '/academy-inquiry/success');
		}
		const input = readFormInput(await request.formData());
		const validated = validateAcademyInquiryCreateInput(input);
		if (!validated.ok) {
			return fail(400, { error: validated.error, values: input });
		}

		try {
			await connectDB();
			await AcademyInquiry.create({
				...validated.fields,
				status: 'new'
			});
		} catch (e) {
			console.error('[academy-inquiry]', e);
			return fail(500, {
				error: '문의 접수에 실패했습니다. 잠시 후 다시 시도해 주세요.',
				values: input
			});
		}

		redirect(303, '/academy-inquiry/success');
	}
};
