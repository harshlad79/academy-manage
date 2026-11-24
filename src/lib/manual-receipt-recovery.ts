export type ReceiptIntent = { scope: string; id: string; amountKrw: number; requestId: string };
export type ReceiptStatus = 'completed' | 'not-found' | 'rejected' | 'conflict' | 'unknown';
type StoragePort = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

function storageKey(scope: string) {
	if (!/^[a-f0-9]{64}$/.test(scope)) throw new Error('Invalid receipt scope');
	return 'academy:manual-receipt:v1:' + scope;
}

export function validReceiptIntent(value: unknown, scope: string): value is ReceiptIntent {
	if (!value || typeof value !== 'object') return false;
	const r = value as Partial<ReceiptIntent>;
	return (
		r.scope === scope &&
		/^[a-f0-9]{64}$/.test(scope) &&
		typeof r.id === 'string' &&
		r.id.length > 0 &&
		r.id.length <= 256 &&
		typeof r.amountKrw === 'number' &&
		Number.isSafeInteger(r.amountKrw) &&
		r.amountKrw >= 1 &&
		r.amountKrw <= 1_000_000_000 &&
		typeof r.requestId === 'string' &&
		/^[a-f0-9]{64}_[a-f0-9-]{36}$/.test(r.requestId) &&
		r.requestId.startsWith(scope + '_')
	);
}

export function readReceiptIntent(storage: StoragePort, scope: string): ReceiptIntent | null {
	const raw = storage.getItem(storageKey(scope));
	if (raw === null) return null;
	const value: unknown = JSON.parse(raw);
	if (!validReceiptIntent(value, scope)) throw new Error('Invalid saved receipt intent');
	return {
		scope: value.scope,
		id: value.id,
		amountKrw: value.amountKrw,
		requestId: value.requestId
	};
}
function same(a: ReceiptIntent, b: ReceiptIntent) {
	return (
		a.scope === b.scope &&
		a.id === b.id &&
		a.amountKrw === b.amountKrw &&
		a.requestId === b.requestId
	);
}
export function saveReceiptIntent(storage: StoragePort, intent: ReceiptIntent) {
	if (!validReceiptIntent(intent, intent.scope)) throw new Error('Invalid receipt intent');
	const prior = readReceiptIntent(storage, intent.scope);
	if (prior && !same(prior, intent)) throw new Error('Unresolved receipt intent');
	storage.setItem(
		storageKey(intent.scope),
		JSON.stringify({
			scope: intent.scope,
			id: intent.id,
			amountKrw: intent.amountKrw,
			requestId: intent.requestId
		})
	);
}
export function clearReceiptIntent(storage: StoragePort, intent: ReceiptIntent) {
	const prior = readReceiptIntent(storage, intent.scope);
	if (!prior || !same(prior, intent)) throw new Error('Receipt intent changed');
	storage.removeItem(storageKey(intent.scope));
}
export function receiptIntentBody(intent: ReceiptIntent) {
	return new URLSearchParams({
		scope: intent.scope,
		id: intent.id,
		amountKrw: String(intent.amountKrw),
		requestId: intent.requestId
	});
}
export async function reconcileReceiptIntent(
	intent: ReceiptIntent,
	lookup: (body: URLSearchParams) => Promise<unknown>
): Promise<ReceiptStatus> {
	try {
		if (!validReceiptIntent(intent, intent.scope)) return 'unknown';
		const result = await lookup(receiptIntentBody(intent));
		if (result && typeof result === 'object' && 'receiptStatus' in result) {
			const status = result.receiptStatus;
			if (
				status === 'completed' ||
				status === 'not-found' ||
				status === 'rejected' ||
				status === 'conflict'
			)
				return status;
		}
	} catch {
		/* retain saved intent when delivery or status is unknown */
	}
	return 'unknown';
}
