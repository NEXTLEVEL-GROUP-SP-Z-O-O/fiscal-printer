// Klient NoviAPI dla wspólnych scenariuszy (src/core/scenarios.test.ts) i testów
// noviapi.test.ts. Mówi z emulatorem przez prawdziwe gniazdo TCP, jedno połączenie na
// żądanie. Paragon idzie w całości jednym dokumentem: POST → id (STORED) → PUT
// (potwierdzenie) → GET ?timeout aż do DONE/ERROR — tak, jak opisuje docs/noviapi.md.
// open()/line() tylko budują koszyk po stronie klienta: drukarka NoviAPI nie zna otwartej
// transakcji, więc scenariusze na niej oparte są zadeklarowane w `unsupported`.
import type { CreateRig, Delivery, ESale, Item, Res, ScenarioClient } from '../core/scenario.ts';
import { Wire } from '../core/wire.ts';
import { sequence } from '../thermal/protocol.ts';
import { rawRequest, responseParser, type HttpResponse } from './http.ts';
import { Printer, zloty } from './printer.ts';
import { startNoviapi } from './server.ts';

/** Jedno żądanie na osobnym połączeniu; `null` = brak odpowiedzi (zerwanie, cisza). */
export async function call(
	port: number,
	method: string,
	path: string,
	opts: { token?: string; body?: unknown; headers?: Record<string, string>; wait?: number } = {}
): Promise<HttpResponse | null> {
	const wire = await Wire.open(port, responseParser());
	const body = opts.body === undefined ? undefined : typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body);
	wire.write(rawRequest(method, path, { token: opts.token, body, headers: { connection: 'close', ...opts.headers } }));
	const [res] = (await wire.take(1, opts.wait ?? 1500)) ?? [];
	wire.end();
	return res ?? null;
}

export type Outcome = { id: string | null; post: HttpResponse | null; put: HttpResponse | null; final: HttpResponse | null };

const TERMINAL = ['DONE', 'ERROR', 'UNKNOWN'];

/** Klient z tokenem: PATCH przed GET (odświeżenie nie liczy się do limitu pobrań). */
export class NoviClient {
	token = '';
	constructor(public port: number) {}

	async auth(): Promise<boolean> {
		if (this.token) {
			const r = await call(this.port, 'PATCH', '/api/v1/token', { token: this.token, body: '', headers: { 'content-type': 'text/plain' } });
			if (r?.status === 200) {
				this.token = r.json.token;
				return true;
			}
		}
		const r = await call(this.port, 'GET', '/api/v1/token');
		this.token = r?.status === 200 ? r.json.token : '';
		return !!this.token;
	}

	/** Żądanie z tokenem; po 401 jedno odświeżenie tokena i powtórka. */
	async req(method: string, path: string, body?: unknown, wait?: number): Promise<HttpResponse | null> {
		let r = await call(this.port, method, path, { token: this.token, body, wait });
		if (r?.status === 401 && (await this.auth())) r = await call(this.port, method, path, { token: this.token, body, wait });
		return r;
	}

	/** Czeka na stan końcowy rozkazu (długie odpytywanie, dokument: GET …/{id}?timeout). */
	async settle(kind: string, id: string, limitMs = 3000): Promise<HttpResponse | null> {
		const end = Date.now() + limitMs;
		let r: HttpResponse | null = null;
		while (Date.now() < end) {
			r = await this.req('GET', `/api/v1/${kind}/${id}?timeout=500`, undefined, 2000);
			if (!r || r.status !== 200 || TERMINAL.includes(r.json.request.status)) return r;
		}
		return r;
	}

	async document(kind: string, body: unknown): Promise<Outcome> {
		const post = await this.req('POST', `/api/v1/${kind}`, body);
		const id: string | null = post?.status === 201 ? post.json.request.id : null;
		if (!id) return { id, post, put: null, final: null };
		const put = await this.req('PUT', `/api/v1/${kind}/${id}`);
		if (put?.status !== 200) return { id, post, put, final: null };
		return { id, post, put, final: await this.settle(kind, id) };
	}
}

/** Wynik rozkazu dla scenariusza: DONE = przyjęty, ERROR = kod błędu wykonania, HTTP ≠ 2xx = kod wyjątku. */
export function resultOf(o: Outcome): Res {
	const steps: [HttpResponse | null, number][] = [
		[o.post, 201],
		[o.put, 200],
		[o.final, 200]
	];
	for (const [r, expected] of steps) {
		if (r === null) return { ok: false, noReply: true };
		if (r.status !== expected) return { ok: false, code: String(r.json?.exception?.code ?? r.status) };
	}
	const req = o.final!.json.request;
	if (req.status === 'DONE') return { ok: true };
	return { ok: false, code: req.error ? String(req.error.code) : req.status };
}

/** Pozycja scenariusza → article_obj (kwoty w złotych z kropką, rabat procentowy). */
export function articleOf(item: Item) {
	const [whole, frac = ''] = item.qty.split('.');
	const scale = 10 ** frac.length;
	const gross = Math.floor((item.price * Number(whole + frac) * 2 + scale) / (2 * scale));
	const article: Record<string, unknown> = { name: item.name, ptu: 'ABCDEFG'[item.slot], quantity: item.qty, price: zloty(item.price), value: zloty(gross) };
	if (item.discount) article.discount_markup = { type: 'percent_discount', value: zloty(item.discount) };
	return { article };
}

/** `request.e_document.status` → los e-dokumentu według odpowiedzi drukarki. */
function edocOf(r: HttpResponse | null): { delivery: Delivery } {
	const status: string | undefined = r?.json?.request?.e_document?.status;
	if (!status) return { delivery: 'unknown' };
	if (status.endsWith('_sent')) return { delivery: 'sent' };
	if (status.endsWith('_added_to_db')) return { delivery: 'pending' };
	return { delivery: 'failed' };
}

const dmy = (d: Date) => `${String(d.getDate()).padStart(2, '0')}/${String(d.getMonth() + 1).padStart(2, '0')}/${d.getFullYear()}`;

export const createRig: CreateRig = async (start) => {
	let t = start.getTime();
	const printer = new Printer(() => new Date(t));
	// Oczekiwanie na wysyłkę e-paragonu (domyślnie do 30 s) skrócone 100×; stany (PENDING) bez zmian.
	const tcp = startNoviapi({ host: '127.0.0.1', port: 0, printer, timeScale: 0.01 });
	const novi = new NoviClient(tcp.port);
	let basket: Item[] | null = null;
	let lastEdocId: string | null = null;

	const status = async (type: string) => {
		const o = await novi.document('status', { status: { type } });
		return o.final?.json.request.response.status[type];
	};
	const ping = async (raw: Uint8Array, n: number): Promise<Res[]> => {
		const wire = await Wire.open(tcp.port, responseParser());
		wire.write(raw);
		const replies = await wire.take(n);
		wire.end();
		return replies ? replies.map((r) => (r.status === 200 ? { ok: true } : { ok: false, code: String(r.status) })) : [{ ok: false, noReply: true }];
	};

	const client: ScenarioClient = {
		async connect() {
			await novi.auth();
		},
		async disconnect() {
			// Każde żądanie ma własne połączenie — nie ma czego zamykać.
		},
		async open() {
			basket = [];
			return { ok: true };
		},
		async line(item) {
			if (!basket) return { ok: false, code: 'brak koszyka' };
			basket.push(item);
			return { ok: true };
		},
		async commit(total, payment) {
			const items = basket ?? [];
			const payments = [
				...(payment?.card ? [{ card: { value: zloty(payment.card) } }] : []),
				...(payment?.cash || !payment?.card ? [{ cash: { value: zloty(payment?.cash ?? total) } }] : [])
			];
			const payIn = payments.reduce((s, p) => s + Math.round(Number(Object.values(p)[0].value) * 100), 0);
			const res = resultOf(await novi.document('receipt', { receipt: { items: items.map(articleOf), payments, summary: { total: zloty(total), pay_in: zloty(payIn) } } }));
			if (res.ok) basket = null;
			return res;
		},
		async cancel() {
			basket = null;
			return { ok: true };
		},
		daily: async () => resultOf(await novi.document('daily_report', { daily_report: { date: dmy(new Date(t)) } })),
		async monthly(month) {
			const [y, m] = month.split('-').map(Number);
			const last = new Date(y, m, 0).getDate();
			// direct_io + `#o` protokołu klasycznego (kasjer CR, kasa CR, suma) — docs/thermal.md.
			const packet = sequence(`${y % 100};${m};1;${y % 100};${m};${last};6#o\r\r`, true);
			return resultOf(await novi.document('direct_io', { direct_io: { nov_cmd: { base64: Buffer.from(packet).toString('base64') } } }));
		},
		async lastDocument() {
			return Number((await status('protected_memory'))?.last_jpkid ?? NaN);
		},
		async inTransaction() {
			const r = await novi.req('GET', '/api/v1/queue');
			return (r?.json.requests_in_queue ?? 0) > 0;
		},
		async vat() {
			const rates: { name: string; value: string }[] = (await status('device'))?.tax_rates ?? [];
			return [...'ABCDEFG'].map((letter) => {
				const v = rates.find((r) => r.name === letter)?.value;
				return v === undefined ? '-' : v === 'ZW' ? 'zw' : v;
			});
		},
		async unknownCommand() {
			const r = await novi.req('POST', '/api/v1/unknown_command', {});
			return r ? { ok: r.status < 300, code: String(r.status) } : { ok: false, noReply: true };
		},
		// NoviAPI nie ma sumy kontrolnej — odpowiednikiem uszkodzonego rozkazu jest uszkodzony JSON.
		async badChecksum() {
			const r = await novi.req('POST', '/api/v1/receipt', '{"receipt": {"items": [');
			return r ? { ok: r.status < 300, code: String(r.json?.exception?.code ?? r.status) } : { ok: false, noReply: true };
		},
		async chunked() {
			const wire = await Wire.open(tcp.port, responseParser());
			const raw = rawRequest('GET', '/api/v1', { headers: { connection: 'close' } });
			wire.write(raw.slice(0, 7));
			await Bun.sleep(20);
			wire.write(raw.slice(7));
			const [r] = (await wire.take(1)) ?? [];
			wire.end();
			return r ? { ok: r.status === 200 } : { ok: false, noReply: true };
		},
		glued: () => ping(Uint8Array.from([...rawRequest('GET', '/api/v1'), ...rawRequest('GET', '/api/v1', { headers: { connection: 'close' } })]), 2),
		ping: async () => (await ping(rawRequest('GET', '/api/v1', { headers: { connection: 'close' } }), 1))[0],
		// `protocol` zawsze jawnie (jak klient referencyjny): bez pola drukarka bierze protokół ze swojej konfiguracji, której sterownik nie czyta,
		// a przy `MF` identyfikator spoza cyfr kończy się błędem 1522 (docs/noviapi.md). Identyfikator z liter celowo: bez jawnego `protocol` scenariusz pada na drukarce skonfigurowanej na MF.
		// noviapi.json, e_document_obj: tryb wysyłki wybiera klient. Wariant „tylko elektroniczny, a przy awarii
		// serwera do bufora” = no_print_send_later; z papierem zawsze = always_print_and_send_later.
		async eSale(total, paperToo): Promise<ESale> {
			const body = { receipt: { items: [articleOf({ name: 'Mleko', qty: '1', slot: 0, price: 349 })], payments: [{ cash: { value: zloty(total) } }], summary: { total: zloty(total), pay_in: zloty(total) }, buyer: { e_document: { transaction_id: 'scenariusz-1', protocol: 'NOVITUS', print_send_mode: paperToo ? 'always_print_and_send_later' : 'no_print_send_later' } } } };
			const o = await novi.document('receipt', body);
			lastEdocId = o.id;
			return { res: resultOf(o), ...edocOf(o.final) };
		},
		async eLookup() {
			const r = lastEdocId ? await novi.settle('receipt', lastEdocId) : null;
			return edocOf(r).delivery;
		}
	};

	return {
		client,
		setFault(fault, on) {
			if (fault === 'noPaper') printer.setFaults({ noPaper: on, noPaperMode: 'error' });
			else if (fault === 'dropAfterCommit') printer.setFaults({ dropAfterPut: on });
			else printer.setFaults({ responseDelaySeconds: on ? 0.3 : 0 });
		},
		setEdocFault: (fault, on) => printer.setFaults({ [fault]: on }),
		edocConfigs: { 'protokół drukarki MF': () => printer.setFaults({ edocDefaultProtocol: 'MF' }) },
		retryEdocs: () => void printer.retryEdocuments(),
		tape: () => printer.tape,
		totals: () => printer.totals,
		setVat: (values) => printer.setVat(values),
		advance: (ms) => (t += ms),
		codes: {
			inactiveRate: '18',
			badTotal: '27',
			zeroPrice: '19',
			wrongState: 'brak koszyka', // NoviAPI nie ma stanu transakcji — scenariusz w `unsupported`
			unknown: '404',
			badChecksum: '7',
			zeroDailyRepeat: '36',
			noPaper: '1037'
		},
		unsupported: {
			openTransaction:
				'noviapi.json, info.description „Ogólne informacje”: do drukarki nie są przesyłane pojedyncze rozkazy otwarcia paragonu ani dodania pozycji, tylko cały dokument JSON — drukarka nie ma otwartej transakcji. Odpowiedniki (odmowa przy wykonaniu, DELETE rozkazu STORED, zgubiona odpowiedź) sprawdza src/noviapi/noviapi.test.ts.'
		},
		stop: () => tcp.stop()
	};
};
