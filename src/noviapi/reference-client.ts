// Klient referencyjny Novitus NoviAPI 1.0.4 — wzór 1:1 dla sterownika Front Desku (Dart).
// Trzy kroki: `check` przed pobraniem pieniędzy (odczyty, własna walidacja i POST — rozkaz STORED
// nie drukuje się bez PUT), `print` po płatności (PUT tylko dla id tej próby) i rozstrzygnięcie.
// Wynik to „wyszedł”, „nie wyszedł” (każdy z dowodem z odpowiedzi drukarki) albo „do sprawdzenia
// ręcznie”. Klient nigdy sam nie ponawia paragonu: niepewny wynik to zawsze „manual”.
// Źródło: specs/noviapi.json (ścieżki i schematy w komentarzach), a dla `direct_io` protokół
// klasyczny novitus-113-online.pdf („s.”). Audyt: docs/zgodnosc-noviapi.md (S1–S15).
import { lineValue, sequence, verifyChecksum } from '../thermal/protocol.ts';
import { responseParser } from './http.ts';

/** Pozycja: nazwa, stawka jako WARTOŚĆ (`23.00`, `ZW`), ilość z kropką, cena i rabat kwotowy w groszach. */
export type Line = { name: string; vat: string; qty: string; price: number; discount?: number };
/** Klucze `payments_array_item_obj` bez `currency` (waluty obcej sterownik nie obsługuje). */
export const PAYMENT_KINDS = ['cash', 'card', 'cheque', 'coupon', 'other', 'credit', 'account', 'transfer', 'mobile', 'voucher'] as const;
export type Payment = { kind: (typeof PAYMENT_KINDS)[number]; amount: number; name?: string };
/** Tryby wysyłki e-dokumentu (`e_document_obj.print_send_mode`, noviapi.json). */
export const PRINT_SEND_MODES = ['print_no_send', 'no_print_send_later', 'print_send_later', 'always_print_and_send_later'] as const;
export type PrintSendMode = (typeof PRINT_SEND_MODES)[number];
/**
 * E-paragon (`buyer.e_document`). [transactionId] — identyfikator klienta, 1–100 znaków (przy `MF` same cyfry).
 * [mode] domyślnie `print_no_send`: przy nieudanej wysyłce drukarka drukuje papier i niczego nie odkłada na później
 * — jedyny tryb, w którym klient nigdy nie zostaje bez dokumentu. `no_print_send_later` wolno wybrać świadomie
 * (e-paragon dojdzie później, papieru nie będzie). [protocol] domyślnie `NOVITUS` i jest wysyłany ZAWSZE: bez pola drukarka
 * użyłaby protokołu z własnej konfiguracji (opis pola `protocol` w noviapi.json), a jawne pole to wybór projektu zamiast odczytu `?EPAR` przez `direct_io`.
 */
export type EDocumentRequest = { transactionId: string; mode?: PrintSendMode; protocol?: 'NOVITUS' | 'MF' };
/** Paragon. [nip] — NIP nabywcy, 10 cyfr (`buyer.nip`). [eDocument] — e-paragon. */
export type Receipt = { lines: Line[]; payments: Payment[]; nip?: string; eDocument?: EDocumentRequest };

/** Los e-dokumentu: `sent` — serwer przyjął, `queued` — drukarka wyśle później, `none` — nie wysłany i nie będzie. */
export type EDocumentOutcome = { status: string; paper: boolean; delivery: 'sent' | 'queued' | 'none' };
export type Outcome =
	| { result: 'printed'; jpkid: number | null; eDocument?: EDocumentOutcome }
	| { result: 'not_printed'; reason: string }
	| { result: 'manual'; reason: string };
/** Rozstrzygnięcie rozkazu z poprzedniej próby (po awarii POS albo porzuconej sprzedaży). */
export type Settled = { saleId: string; outcome: Outcome };
export type Check = ({ ok: true } | { ok: false; reason: string }) & { previous: Settled[] };
/** Raport miesięczny: DONE znaczy „przyjęty” — dokument nie mówi, że wydrukowany. */
export type ReportOutcome = { result: 'accepted' } | { result: 'manual'; reason: string };

/**
 * Rozkaz paragonu zapisany trwale (Dart: plik albo baza) od odpowiedzi 201 na POST do
 * rozstrzygnięcia. [mayBeConfirmed] — wysłano PUT, którego odmowy nie widzieliśmy (zapis
 * PRZED wysłaniem). [before] — totalizery z odczytu tuż przed POST.
 */
export type Saved = { id: string; saleId: string; mayBeConfirmed: boolean; before: string; eDocument?: { mode: PrintSendMode } };
export interface IdStore {
	list(): Promise<Saved[]>;
	save(entry: Saved): Promise<void>;
	remove(id: string): Promise<void>;
}
export class MemoryStore implements IdStore {
	readonly map = new Map<string, Saved>();
	async list() {
		return [...this.map.values()].map((e) => ({ ...e }));
	}
	async save(e: Saved) {
		this.map.set(e.id, { ...e });
	}
	async remove(id: string) {
		this.map.delete(id);
	}
}

/** Odpowiedź HTTP. `status: 0` — żądanie niewysłane, bo nie ma ważnego tokenu. */
export type Reply = { status: number; json: any };
export type Send = (method: string, path: string, opts: { token?: string; body?: string; waitMs: number }) => Promise<Reply | null>;

/**
 * Bajty żądania. `User-Agent: NoviApi` jak w przykładach cURL i Python (`x-codeSamples`);
 * `Content-Length` zawsze przy ciele (PATCH /token wymaga ciała, choćby pustego).
 */
export function encodeRequest(host: string, method: string, path: string, token?: string, body?: string): Uint8Array {
	const bytes = body === undefined ? null : new TextEncoder().encode(body);
	let head = `${method} ${path} HTTP/1.1\r\nHost: ${host}\r\nUser-Agent: NoviApi\r\n`;
	if (token) head += `Authorization: Bearer ${token}\r\n`;
	if (bytes) head += `Content-Type: application/json\r\nContent-Length: ${bytes.length}\r\n`;
	head += 'Connection: close\r\n\r\n';
	const head8 = new TextEncoder().encode(head);
	const out = new Uint8Array(head8.length + (bytes?.length ?? 0));
	out.set(head8);
	if (bytes) out.set(bytes, head8.length);
	return out;
}

/** HTTP po TCP, jedno połączenie na żądanie; `null` — brak odpowiedzi w [waitMs] albo zerwanie. */
export function http(host: string, port: number): Send {
	return (method, path, { token, body, waitMs }) =>
		new Promise((resolve) => {
			const parse = responseParser();
			let sock: { end(): void } | null = null;
			let done = false;
			const finish = (r: Reply | null) => {
				if (done) return;
				done = true;
				clearTimeout(timer);
				sock?.end();
				resolve(r);
			};
			const timer = setTimeout(() => finish(null), waitMs);
			Bun.connect({
				hostname: host,
				port,
				socket: {
					open(s) {
						sock = s;
						if (done) return void s.end();
						s.write(encodeRequest(`${host}:${port}`, method, path, token, body));
					},
					data(_s, d) {
						const [r] = parse(Uint8Array.from(d));
						if (r) finish({ status: r.status, json: r.json });
					},
					close: () => finish(null),
					error: () => finish(null)
				}
			}).catch(() => finish(null));
		});
}

const ESC = 0x1b;
/** `23#s` (s. 13–15): bez sumy kontrolnej; odpowiedź `2#X`, pole „Fiskalizacja” 0 szkoleniowy / 1 fiskalny (s. 19). */
export const CASH_INFO = Buffer.from(sequence('23#s', false)).toString('base64');
/** `#o` (s. 135): raport miesięczny pełny (rodzaj 6), kasjer i kasa puste, z sumą kontrolną. */
export function monthlyPacket(year: number, month: number): string {
	const last = new Date(year, month, 0).getDate();
	const yy = year % 100;
	return Buffer.from(sequence(`${yy};${month};1;${yy};${month};${last};6#o\r\r`, true)).toString('base64');
}

const zl = (minor: number) => `${Math.trunc(minor / 100)}.${String(minor % 100).padStart(2, '0')}`;
/** Wzorzec kwoty `^\d{0,9}(\.\d{0,2})?$` — najwyżej 9 cyfr złotych. */
const AMOUNT_MAX = 99_999_999_999;
const TERMINAL = ['DONE', 'ERROR', 'UNKNOWN'];
/** Odpowiedzi na PUT, które odmawiają potwierdzenia (401 token, 403 wielodostęp, 404, 409 raport). */
const REFUSED = [401, 403, 404, 409];
const HOUR = 3600_000;
/** Stawka jako klucz porównania: `ZW` albo setne procenta (`23.00` i `23` → `2300`). */
function rateKey(value: unknown): string | null {
	if (value === 'ZW') return 'ZW';
	const m = typeof value === 'string' ? /^(\d{1,2})(?:\.(\d{1,2}))?$/.exec(value) : null;
	return m ? String(Number(m[1]) * 100 + Number((m[2] ?? '').padEnd(2, '0'))) : null;
}
/** NIP: 10 cyfr, wagi 6 5 7 2 3 4 5 6 7, suma mod 11 = ostatnia cyfra. */
function nipOk(nip: string): boolean {
	if (!/^\d{10}$/.test(nip)) return false;
	const sum = [6, 5, 7, 2, 3, 4, 5, 6, 7].reduce((s, w, i) => s + w * Number(nip[i]), 0) % 11;
	return sum !== 10 && sum === Number(nip[9]);
}
const printable = (t: string, max: number) => t.trim() !== '' && [...t].length <= max && ![...t].some((c) => c.charCodeAt(0) < 0x20 || c.charCodeAt(0) === 0x7f);

/**
 * Treść POST /api/v1/receipt (schemat `post`) albo powód odmowy. [rates] — wartość stawki → litera
 * z `status device`. Kwoty liczy sterownik: `value` = ilość × cena do grosza (s. 93, 284), połówka
 * w górę (s. 288 podaje tę regułę przy podatku — dla pozycji wprost nie), rabat tylko kwotowy
 * w pozycji, `total` = suma po rabatach, `pay_in` = `total` = suma płatności, bez `change` i bez
 * `summary.discount_markup` (dokument milczy o ich związkach). Nazwa ≤ 40 znaków: Bono Online 1.10
 * i Deon Online 1.40 (s. 92) — część wspólna.
 */
export function receiptBody(r: Receipt, rates: Map<string, string>): { body: string } | { reason: string } {
	if (r.lines.length < 1 || r.lines.length > 255) return { reason: 'paragon: 1–255 pozycji' };
	let total = 0;
	const items = [];
	for (const l of r.lines) {
		if (!printable(l.name, 40)) return { reason: `nazwa „${l.name}”: 1–40 znaków drukowalnych` };
		const key = rateKey(l.vat);
		const letter = key === null ? undefined : rates.get(key);
		if (!letter) return { reason: `stawka ${l.vat}: brak tej wartości w drukarce (status device)` };
		const q = /^(\d{1,9})(?:\.(\d{1,6}))?$/.exec(l.qty);
		const digits = q ? BigInt(q[1] + (q[2] ?? '')) : 0n;
		if (!q || digits === 0n || !Number.isInteger(l.price) || l.price < 1 || l.price > AMOUNT_MAX) return { reason: `pozycja „${l.name}”: ilość albo cena` };
		const gross = lineValue(l.price, { digits, scale: (q[2] ?? '').length, text: l.qty });
		const discount = l.discount ?? 0;
		if (gross < 1 || gross > AMOUNT_MAX || !Number.isInteger(discount) || discount < 0 || discount >= gross) return { reason: `pozycja „${l.name}”: wartość albo rabat` };
		const article: Record<string, unknown> = { name: l.name, ptu: letter, quantity: l.qty, price: zl(l.price), value: zl(gross) };
		if (discount) article.discount_markup = { type: 'value_discount', value: zl(discount) };
		items.push({ article });
		total += gross - discount;
	}
	if (total > AMOUNT_MAX) return { reason: 'suma paragonu poza zakresem' };
	if (r.payments.length < 1 || r.payments.length > 16) return { reason: 'płatności: 1–16' };
	const payments = [];
	for (const p of r.payments) {
		if (!PAYMENT_KINDS.includes(p.kind) || !Number.isInteger(p.amount) || p.amount < 1 || p.amount > AMOUNT_MAX) return { reason: `płatność ${p.kind}` };
		if (p.name !== undefined && (p.kind === 'cash' || !printable(p.name, 24))) return { reason: `płatność ${p.kind}: nazwa 1–24 znaki, gotówka bez nazwy` };
		payments.push({ [p.kind]: p.name === undefined ? { value: zl(p.amount) } : { value: zl(p.amount), name: p.name } });
	}
	const paid = r.payments.reduce((s, p) => s + p.amount, 0);
	if (paid !== total) return { reason: `płatności ${zl(paid)} ≠ suma ${zl(total)}` };
	if (r.nip !== undefined && !nipOk(r.nip)) return { reason: `NIP nabywcy ${r.nip}: 10 cyfr z poprawną sumą kontrolną` };
	const e = r.eDocument;
	if (e) {
		if (!printable(e.transactionId, 100)) return { reason: 'e-paragon: transaction_id 1–100 znaków drukowalnych' };
		if (e.protocol === 'MF' && !/^\d+$/.test(e.transactionId)) return { reason: 'e-paragon: przy protokole MF transaction_id to same cyfry (błąd 1522 drukarki)' };
		if (e.mode !== undefined && !PRINT_SEND_MODES.includes(e.mode)) return { reason: `e-paragon: tryb ${e.mode}` };
	}
	const receipt: Record<string, unknown> = { items, payments, summary: { total: zl(total), pay_in: zl(total) } };
	if (r.nip !== undefined || e) {
		receipt.buyer = {
			...(r.nip !== undefined ? { nip: r.nip } : {}),
			...(e ? { e_document: { transaction_id: e.transactionId, print_send_mode: e.mode ?? 'print_no_send', protocol: e.protocol ?? 'NOVITUS' } } : {})
		};
	}
	return { body: JSON.stringify({ receipt }) };
}

export type ClientOptions = {
	/** `timeout` w GET …/{id} [ms]. Dokument nie podaje górnej granicy. */
	pollMs?: number;
	/** Limit odpowiedzi na zwykłe żądanie [ms]. */
	requestMs?: number;
	/** Ile czekać na wykonanie paragonu (QUEUED/PENDING) [ms], potem „manual”. */
	printTimeoutMs?: number;
	/** Ile czekać na odczyt stanu (`status`, `direct_io`) [ms]. */
	readTimeoutMs?: number;
	/** Pobrania tokenu (GET) na godzinę: domyślnie 10 (info.description „Ograniczenia”). */
	tokenBudget?: number;
	now?: () => number;
};

type Device = { ok: true; rates: Map<string, string>; totals: string; error: string | null } | { ok: false; reason: string };

export class NoviClient {
	private token: string | null = null;
	private tokenExp = 0;
	private gets: number[] = [];
	private blockedUntil = 0;
	private current: Saved | null = null;
	private chain: Promise<unknown> = Promise.resolve();
	readonly log: string[] = [];

	constructor(
		private send: Send,
		private store: IdStore,
		private opts: ClientOptions = {}
	) {}

	private get now() {
		return (this.opts.now ?? Date.now)();
	}

	/** Metody publiczne po kolei: najwyżej jeden potwierdzony rozkaz naraz (403 kasuje token). */
	private serial<T>(fn: () => Promise<T>): Promise<T> {
		const run = this.chain.then(fn, fn);
		this.chain = run.catch(() => undefined);
		return run;
	}

	/**
	 * Przed pobraniem pieniędzy: rozstrzyga zapisane id z poprzednich prób, potem GET /api/v1,
	 * token, `23#s` (tryb fiskalny), `status device` (stawki, totalizery, stan urządzenia),
	 * własna walidacja i POST. Rozkaz STORED nie drukuje się bez PUT („Ogólne informacje”).
	 */
	check(saleId: string, receipt: Receipt): Promise<Check> {
		return this.serial(async () => {
			this.current = null;
			const previous = await this.settlePrevious();
			const refuse = (reason: string): Check => ({ ok: false, reason, previous });
			if ((await this.store.list()).length) return refuse('poprzedni paragon nierozstrzygnięty — id zapamiętane, rozstrzygnie następna kontrola');
			const ping = await this.call('GET', '/api/v1');
			if (ping?.status !== 200) return refuse(`GET /api/v1: ${this.describe(ping)}`);
			if (!(await this.auth())) return refuse(`token: ${this.describe({ status: 0, json: null })}`);
			const fiscal = await this.fiscalMode();
			if (fiscal) return refuse(fiscal);
			const dev = await this.device();
			if (!dev.ok) return refuse(dev.reason);
			if (dev.error) return refuse(`urządzenie: ${dev.error}`);
			const doc = receiptBody(receipt, dev.rates);
			if ('reason' in doc) return refuse(doc.reason);
			const post = await this.req('POST', '/api/v1/receipt', doc.body);
			const id = post?.status === 201 ? post.json?.request?.id : undefined;
			if (typeof id !== 'string' || id.length !== 32) return refuse(this.postRefusal(post));
			const saved: Saved = { id, saleId, mayBeConfirmed: false, before: dev.totals, ...(receipt.eDocument ? { eDocument: { mode: receipt.eDocument.mode ?? 'print_no_send' } } : {}) };
			await this.store.save(saved);
			this.current = saved;
			return { ok: true, previous };
		});
	}

	/** Płatność się nie udała: DELETE rozkazu tej próby (STORED). Inaczej usunie go następna kontrola. */
	cancel(saleId: string): Promise<boolean> {
		return this.serial(async () => {
			const cur = this.current;
			if (!cur || cur.saleId !== saleId || cur.mayBeConfirmed) return false;
			const del = await this.req('DELETE', `/api/v1/receipt/${cur.id}`);
			if (del?.status !== 200 && del?.status !== 404) return false;
			await this.store.remove(cur.id);
			this.current = null;
			return true;
		});
	}

	/** Po płatności: PUT wyłącznie dla id tej próby i wyłącznie, gdy jest STORED. */
	print(saleId: string): Promise<Outcome> {
		return this.serial(async () => {
			const cur = this.current;
			if (!cur || cur.saleId !== saleId) return { result: 'not_printed', reason: 'brak przygotowanego paragonu tej sprzedaży (najpierw check)' };
			return this.confirm(cur);
		});
	}

	/**
	 * Rozstrzygnięcie zapisanych id bez nowej sprzedaży (start sterownika, odłożony odczyt).
	 * Kończy też bieżącą próbę: jej rozkaz STORED zostaje usunięty, nigdy potwierdzony.
	 */
	resolvePending(): Promise<Settled[]> {
		return this.serial(() => {
			this.current = null;
			return this.settlePrevious();
		});
	}

	/** Raport miesięczny przez `direct_io` z `#o` — w NoviAPI nie ma własnego rozkazu. */
	monthlyReport(year: number, month: number): Promise<ReportOutcome> {
		return this.serial(async () => {
			if (this.current || (await this.store.list()).length) return { result: 'manual', reason: 'najpierw rozstrzygnij paragony' };
			const r = await this.run('direct_io', { direct_io: { nov_cmd: { base64: monthlyPacket(year, month) } } }, this.opts.printTimeoutMs ?? 120_000);
			if (r?.status === 200 && r.json?.request?.status === 'DONE') return { result: 'accepted' };
			return { result: 'manual', reason: `#o: ${this.describe(r)} — sprawdź wydruk` };
		});
	}

	// ─── Paragon ─────────────────────────────────────────────────────────────

	private async confirm(cur: Saved): Promise<Outcome> {
		const path = `/api/v1/receipt/${cur.id}`;
		for (let puts = 1; ; puts++) {
			if (!(await this.auth())) return { result: 'manual', reason: `brak tokenu przed PUT (${this.describe({ status: 0, json: null })}); rozkaz czeka, odczyt odłożony` };
			cur.mayBeConfirmed = true;
			await this.store.save(cur); // trwale PRZED wysłaniem PUT
			const put = await this.req('PUT', path);
			const refused = put !== null && REFUSED.includes(put.status);
			if (refused) {
				// Odmowa z odpowiedzią = rozkaz nie potwierdzony tym żądaniem.
				cur.mayBeConfirmed = false;
				await this.store.save(cur);
			}
			if (put?.status === 404) return this.finish(cur, { result: 'not_printed', reason: 'PUT: 404 — rozkazu nie ma w bazie, nie był potwierdzony' });
			if (put?.status === 409 && put.json?.exception?.code === 11 && typeof put.json?.daily_report_id === 'string') {
				this.note(`PUT: 409 kod 11 — czekam na raport dobowy ${put.json.daily_report_id}`);
				await this.poll('daily_report', put.json.daily_report_id, this.opts.printTimeoutMs ?? 60_000);
			}
			const r = await this.poll('receipt', cur.id, this.opts.printTimeoutMs ?? 60_000);
			const state = r?.status === 200 ? r.json?.request?.status : undefined;
			if (state === 'STORED') {
				if (put?.status === 403) return { result: 'not_printed', reason: 'PUT: 403 — inny rozkaz potwierdzony na tym serwerze; ten zostaje STORED (usunie go następna kontrola)' };
				if (puts >= 3) return { result: 'not_printed', reason: `po ${puts} PUT dalej STORED — nie potwierdzony (usunie go następna kontrola)` };
				continue;
			}
			return this.judge(cur, r);
		}
	}

	/**
	 * Rozkaz z `buyer.e_document` zakończony DONE: status z `e_document` rozstrzyga, czy klient ma dokument.
	 * Dokument (noviapi.json) podaje tylko `not_printed_and_sent` z kodem 0; pozostałe statusy z listy `status`
	 * czytamy po nazwach. Sprzeczność z trybem (np. brak papieru w `always_print_and_send_later`) i każdy
	 * nieznany status to „ręcznie”.
	 */
	private judgeEDocument(mode: PrintSendMode, status: unknown, jpkid: number | null): Outcome {
		const known: Record<string, { paper: boolean; delivery: EDocumentOutcome['delivery'] }> = {
			printed: { paper: true, delivery: 'none' },
			printed_and_sent: { paper: true, delivery: 'sent' },
			printed_and_added_to_db: { paper: true, delivery: 'queued' },
			printed_and_invalid_kid: { paper: true, delivery: 'none' },
			not_printed_and_sent: { paper: false, delivery: 'sent' },
			not_printed_and_added_to_db: { paper: false, delivery: 'queued' }
		};
		const k = typeof status === 'string' ? known[status] : undefined;
		if (!k) return { result: 'manual', reason: `DONE, ale e_document ${status === undefined ? 'nie wrócił' : String(status)} — nieznany wynik e-paragonu` };
		if (mode === 'always_print_and_send_later' && !k.paper) return { result: 'manual', reason: `DONE, ale e_document ${status} przy trybie ${mode} — bez wydruku` };
		// Odłożona wysyłka bez papieru to zgoda na „dojdzie później” — wolno ją przyjąć tylko, gdy sterownik sam tego chciał.
		if (!k.paper && k.delivery === 'queued' && mode !== 'no_print_send_later') return { result: 'manual', reason: `DONE, ale e_document ${status} przy trybie ${mode} — klient bez dokumentu` };
		return { result: 'printed', jpkid, eDocument: { status: String(status), ...k } };
	}

	/** Wynik rozkazu z odpowiedzi GET; stan nierozstrzygnięty zostaje w magazynie. */
	private async judge(s: Saved, r: Reply | null): Promise<Outcome> {
		if (r?.status === 404) {
			return this.finish(s, s.mayBeConfirmed ? { result: 'manual', reason: '404 po PUT — rozkaz zniknął z bazy (raport dobowy, zerowanie kolejki?)' } : { result: 'not_printed', reason: '404 — rozkaz nigdy nie potwierdzony' });
		}
		const req = r?.status === 200 ? r.json?.request : undefined;
		if (!req) return { result: 'manual', reason: `brak odczytu stanu (${this.describe(r)}); id zapamiętane` };
		if (req.status === 'DONE') {
			const e = req.e_document?.status;
			const jpkid = Number.isInteger(req.jpkid) ? req.jpkid : null;
			if (s.eDocument) return this.finish(s, this.judgeEDocument(s.eDocument.mode, e, jpkid));
			if (e !== undefined && !String(e).startsWith('printed')) return this.finish(s, { result: 'manual', reason: `DONE, ale e_document ${e} — bez wydruku` });
			return this.finish(s, { result: 'printed', jpkid });
		}
		if (req.status === 'ERROR') {
			const err = `ERROR ${req.error?.code ?? '?'} ${req.error?.description ?? ''}`.trim();
			// Odczyt totalizerów sam jest rozkazem — wolno go wysłać, bo nasz rozkaz już się zakończył.
			const dev = await this.device();
			if (!dev.ok) return this.finish(s, { result: 'manual', reason: `${err}; brak odczytu totalizerów (${dev.reason})` });
			if (dev.totals !== s.before) return this.finish(s, { result: 'manual', reason: `${err}, ale totalizery się zmieniły` });
			return this.finish(s, { result: 'not_printed', reason: `${err} (totalizery bez zmian)` });
		}
		if (req.status === 'UNKNOWN') return this.finish(s, { result: 'manual', reason: 'UNKNOWN — dokument nie opisuje tego stanu' });
		const device = r!.json?.device?.status === 'ERROR' ? ` (urządzenie: ${r!.json.device.error?.description ?? 'ERROR'})` : '';
		return { result: 'manual', reason: `${req.status} po ${this.opts.printTimeoutMs ?? 60_000} ms — sprawdź papier i drukarkę${device}; id zapamiętane, kolejny odczyt może dać DONE` };
	}

	private async finish(s: Saved, o: Outcome): Promise<Outcome> {
		await this.store.remove(s.id);
		if (this.current?.id === s.id) this.current = null;
		return o;
	}

	/**
	 * Zapisane id spoza bieżącej próby: STORED → DELETE (nigdy PUT), pozostałe stany → wynik.
	 * Totalizery po ERROR czyta dopiero, gdy żaden nasz rozkaz nie jest QUEUED/PENDING.
	 */
	private async settlePrevious(): Promise<Settled[]> {
		const saved = (await this.store.list()).filter((s) => s.id !== this.current?.id);
		if (!saved.length) return [];
		const states: [Saved, Reply | null][] = [];
		for (const s of saved) states.push([s, await this.req('GET', `/api/v1/receipt/${s.id}`)]);
		const busy = states.some(([, r]) => r?.status === 200 && ['QUEUED', 'PENDING'].includes(r.json?.request?.status));
		const out: Settled[] = [];
		for (const [s, r] of states) {
			const state = r?.status === 200 ? r.json?.request?.status : undefined;
			let o: Outcome;
			if (state === 'STORED') {
				const del = await this.req('DELETE', `/api/v1/receipt/${s.id}`);
				o = del?.status === 200 ? await this.finish(s, { result: 'not_printed', reason: 'poprzednia próba: STORED usunięty (DELETE)' }) : del?.status === 404 ? await this.judge(s, del) : { result: 'manual', reason: `poprzednia próba: DELETE ${this.describe(del)}` };
			} else if (state === 'ERROR' && busy) o = { result: 'manual', reason: 'ERROR — totalizery po zakończeniu rozkazu w toku' };
			else o = await this.judge(s, r);
			out.push({ saleId: s.saleId, outcome: o });
		}
		return out;
	}

	private postRefusal(r: Reply | null): string {
		const code = r?.json?.exception?.code;
		if (r?.status === 400) return `dane paragonu odrzucone (400 kod ${code}): ${JSON.stringify(r.json?.exception?.errors ?? r.json?.exception?.parse_error ?? '')}`;
		if (r?.status === 409) return `raport dobowy w toku (409 kod ${code}) — spróbuj po jego zakończeniu`;
		if (r?.status === 507) return 'brak miejsca w pamięci chronionej (507)';
		// Rozkaz mógł zostać zapisany (dokument milczy) — bez PUT się nie wydrukuje.
		return `POST: ${this.describe(r)} — paragon nie przygotowany`;
	}

	// ─── Odczyty (też rozkazy z kolejki: POST → PUT → GET) ──────────────────

	/** `23#s` przez `direct_io`: null — tryb fiskalny; inaczej powód odmowy. */
	private async fiscalMode(): Promise<string | null> {
		const r = await this.run('direct_io', { direct_io: { nov_cmd: { base64: CASH_INFO } } }, this.opts.readTimeoutMs ?? 5000);
		const value = r?.status === 200 && r.json?.request?.status === 'DONE' ? r.json.request.response?.packet?.value : undefined;
		if (typeof value !== 'string') return `23#s: ${this.describe(r)} — nie da się potwierdzić trybu fiskalnego`;
		const bytes = Uint8Array.from(Buffer.from(value, 'base64'));
		const body = bytes.subarray(2, bytes.length - 2);
		const ok = bytes[0] === ESC && bytes[1] === 0x50 && bytes.at(-2) === ESC && bytes.at(-1) === 0x5c && verifyChecksum(body);
		const m = ok ? /^2#X\d+;([01]);/.exec(String.fromCharCode(...body)) : null;
		if (!m) return '23#s: odpowiedź nieczytelna — nie da się potwierdzić trybu fiskalnego';
		return m[1] === '1' ? null : 'tryb szkoleniowy (23#s: Fiskalizacja = 0)';
	}

	/** `status device`: wartość stawki → litera (pierwsza), totalizery do porównania, stan urządzenia. */
	private async device(): Promise<Device> {
		const r = await this.run('status', { status: { type: 'device' } }, this.opts.readTimeoutMs ?? 5000);
		const d = r?.status === 200 && r.json?.request?.status === 'DONE' ? r.json.request.response?.status?.device : undefined;
		if (!Array.isArray(d?.tax_rates) || !Array.isArray(d?.totals)) return { ok: false, reason: `status device: ${this.describe(r)}` };
		const rates = new Map<string, string>();
		for (const t of d.tax_rates) {
			const key = rateKey(t?.value);
			if (key !== null && typeof t.name === 'string' && /^[A-G]$/.test(t.name) && !rates.has(key)) rates.set(key, t.name);
		}
		const totals = JSON.stringify(d.totals.map((t: any) => [t?.tax_rate, t?.receipt, t?.invoice]).sort());
		const error = r!.json.device?.status === 'OK' ? null : `${r!.json.device?.error?.description ?? 'ERROR'} (${r!.json.device?.error?.code ?? '?'})`;
		return { ok: true, rates, totals, error };
	}

	/** Rozkaz bez skutku na paragonie. Niepotwierdzony zostaje usunięty, żeby nie wisiał w kolejce. */
	private async run(kind: string, body: unknown, limitMs: number): Promise<Reply | null> {
		const post = await this.req('POST', `/api/v1/${kind}`, JSON.stringify(body));
		const id = post?.status === 201 ? post.json?.request?.id : undefined;
		if (typeof id !== 'string') return post;
		const put = await this.req('PUT', `/api/v1/${kind}/${id}`);
		const r = put && REFUSED.includes(put.status) ? put : await this.poll(kind, id, limitMs);
		if (r === put || (r?.status === 200 && r.json?.request?.status === 'STORED')) {
			await this.req('DELETE', `/api/v1/${kind}/${id}`);
			return put;
		}
		return r;
	}

	/** GET ?timeout do stanu końcowego, STORED albo limitu; ostatnia odpowiedź (każdy status). */
	private async poll(kind: string, id: string, limitMs: number): Promise<Reply | null> {
		const pollMs = this.opts.pollMs ?? 1000;
		const end = this.now + limitMs;
		let last: Reply | null = null;
		let seen: Reply | null = null;
		for (;;) {
			const r = await this.req('GET', `/api/v1/${kind}/${id}?timeout=${pollMs}`, undefined, pollMs + (this.opts.requestMs ?? 3000));
			if (r) last = r;
			if (r?.status === 404) return r;
			if (r?.status === 200) {
				seen = r;
				if (TERMINAL.includes(r.json?.request?.status) || r.json?.request?.status === 'STORED') return r;
			} else await Bun.sleep(pollMs); // 500, brak odpowiedzi albo tokenu: odczyt ponawiany
			if (this.now >= end) return seen ?? last;
		}
	}

	// ─── Token i transport ───────────────────────────────────────────────────

	/**
	 * Ważny token: PATCH ostatniego (także po terminie — nie liczy się do limitu), GET tylko gdy
	 * PATCH nie przejdzie, najwyżej [tokenBudget] na godzinę. Po 429 do `allowed_refresh_date`
	 * żadnego GET. Termin z `expiration_date` (zegar drukarki), więc odświeżanie także po 401.
	 */
	private async auth(force = false): Promise<boolean> {
		if (this.token && !force && this.tokenExp - this.now > 60_000) return true;
		if (this.token) {
			const r = await this.call('PATCH', '/api/v1/token', '');
			if (this.takeToken(r)) return true;
			this.token = null;
		}
		if (this.now < this.blockedUntil) return false;
		this.gets = this.gets.filter((t) => t > this.now - HOUR);
		if (this.gets.length >= (this.opts.tokenBudget ?? 10)) {
			this.note('budżet pobrań tokenu wyczerpany');
			return false;
		}
		this.gets.push(this.now);
		const r = await this.call('GET', '/api/v1/token');
		if (this.takeToken(r)) return true;
		if (r?.status === 429) this.blockedUntil = Date.parse(r.json?.exception?.allowed_refresh_date) || this.now + HOUR;
		return false;
	}

	private takeToken(r: Reply | null): boolean {
		if (r?.status !== 200 || typeof r.json?.token !== 'string') return false;
		this.token = r.json.token;
		this.tokenExp = Date.parse(r.json.expiration_date) || 0;
		return true;
	}

	/** Żądanie z tokenem; po 401 jedno odświeżenie i powtórka. */
	private async req(method: string, path: string, body?: string, waitMs?: number): Promise<Reply | null> {
		if (!(await this.auth())) return { status: 0, json: null };
		let r = await this.call(method, path, body, waitMs);
		if (r?.status === 401 && (await this.auth(true))) r = await this.call(method, path, body, waitMs);
		return r;
	}

	private async call(method: string, path: string, body?: string, waitMs?: number): Promise<Reply | null> {
		const r = await this.send(method, path, { token: this.token ?? undefined, body, waitMs: waitMs ?? this.opts.requestMs ?? 3000 });
		this.note(`${method} ${path} → ${r ? r.status : 'brak odpowiedzi'}`);
		if (r?.status === 403 || r?.status === 429) this.token = null; // components.responses.403, too_many_token_requests: token skasowany
		return r;
	}

	private describe(r: Reply | null): string {
		if (!r) return 'brak odpowiedzi';
		if (r.status === 0) return this.now < this.blockedUntil ? `brak tokenu do ${new Date(this.blockedUntil).toISOString()} (429)` : 'brak tokenu';
		if (r.status !== 200) return `HTTP ${r.status}${r.json?.exception?.code !== undefined ? ` kod ${r.json.exception.code}` : ''}`;
		const q = r.json?.request;
		return `${q?.status ?? '?'}${q?.error ? ` ${q.error.code} ${q.error.description}` : ''}`;
	}

	private note(text: string) {
		this.log.push(text);
	}
}
