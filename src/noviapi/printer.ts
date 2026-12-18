// Stan i rozkazy emulowanej drukarki Novitus w protokole NoviAPI 1.0.4 (REST/JSON).
// Źródło: specs/noviapi.json — w komentarzach nazwa ścieżki, schematu albo przykładu
// („info.description” to opis ogólny dokumentu). Gdzie dokument milczy albo sam sobie
// przeczy, decyzja emulatora stoi w komentarzu „wybór” i jest wypisana w docs/noviapi.md.
//
// Kody błędów WYKONANIA rozkazu (`request.error.code`) dokument podaje tylko w jednym
// przykładzie: 1521 „Długość ID transakcji niepoprawna” (przykład `error`). Ten sam numer
// i ten sam tekst ma tabela błędów protokołu klasycznego Novitus (novitus-113-online.pdf,
// s. 297–300). wybór: emulator bierze numery błędów wykonania z tej tabeli.
import { createHmac, randomBytes } from 'node:crypto';
import { EDOC_CONTROLS, EDOC_FAULT_TYPES, EDOC_SEND_TIMEOUT_S, NO_EDOC_FAULTS, edocFaultsOf, edocTapeLines, edocWaitSeconds, reach, type EdocFaults } from '../core/edoc.ts';
import { Journal, type JournalEntry } from '../core/journal.ts';
import { BANNER, DIVIDER, Tape, center, fmtDate, fmtDateTime, lr, money, pad2, type TapeDoc } from '../core/tape.ts';
import {
	EXEMPT,
	INACTIVE,
	LETTERS,
	SLOTS,
	addTotals,
	defaultVat,
	emptyTotals,
	parseVatInputs,
	rateText,
	receiptCounters,
	saleLabel,
	salesBlock,
	taxOf,
	vatLabel,
	type Totals
} from '../core/vat.ts';
import { pickTyped, type Control, type Device, type DeviceView } from '../core/web.ts';
import { sequence, splitCommand, verifyChecksum } from '../thermal/protocol.ts';
import type { HttpRequest } from './http.ts';
import { validate } from './schema.ts';
import { REQUEST_SCHEMAS, type Kind } from './schemas.ts';

export type RecordStatus = 'STORED' | 'QUEUED' | 'PENDING' | 'DONE' | 'ERROR' | 'UNKNOWN';

export type Faults = {
	noPaper: boolean;
	/** wybór: dokument nie mówi, co robi rozkaz bez papieru — emulator ma oba warianty. */
	noPaperMode: 'error' | 'wait';
	printDelaySeconds: number;
	responseDelaySeconds: number;
	dropAfterPost: boolean;
	dropAfterPut: boolean;
	error500: 'off' | 'post' | 'put' | 'get';
	noSpace: boolean;
	offline: boolean;
	/** Tryb szkoleniowy (pole „Fiskalizacja” = 0 w odpowiedzi `23#s`, PDF 1.13 s. 14–15 i 19). */
	training: boolean;
	/**
	 * wybór: DELETE /api/v1/queue — opis mówi „nieprzetworzone”, odpowiedź 200 „niepotwierdzone”
	 * (dokument sam sobie przeczy). `unconfirmed` kasuje STORED, `unprocessed` też QUEUED.
	 */
	queueDelete: 'unconfirmed' | 'unprocessed';
	/** wybór: czy 409 kod 10 na POST raportu dobowego liczy też niepotwierdzone (STORED). */
	dailyCountsStored: boolean;
	/**
	 * wybór: ile sekund e-paragon czeka na wynik wysyłki (rozkaz w PENDING) przed wykonaniem; protokół klasyczny podaje limit do 30 s (odpowiedź `?EPAR`, s. 63–64).
	 * Domyślnie 30 s dla serwera bez odpowiedzi, dla osiągalnego najwyżej `EDOC_REACHABLE_WAIT_S`, wyłączona usługa nie czeka (`edocWaitSeconds`).
	 */
	edocSendDelaySeconds: number;
	/** wybór: drukarka odrzuca ID transakcji błędem 1521 (długość) albo 1523 (suma kontrolna) — dokument nie mówi, kiedy (tabela błędów, s. 300). */
	edocIdError: 'off' | '1521' | '1523';
	/** Protokół, gdy żądanie nie ma pola `protocol` („domyślny protokół z konfiguracji drukarki”, noviapi.json); wartości konfiguracji dokument nie podaje. */
	edocDefaultProtocol: 'NOVITUS' | 'MF';
} & EdocFaults;

export const NO_FAULTS: Faults = {
	noPaper: false,
	noPaperMode: 'error',
	printDelaySeconds: 0,
	responseDelaySeconds: 0,
	dropAfterPost: false,
	dropAfterPut: false,
	error500: 'off',
	noSpace: false,
	offline: false,
	training: false,
	queueDelete: 'unconfirmed',
	dailyCountsStored: true,
	edocSendDelaySeconds: EDOC_SEND_TIMEOUT_S,
	edocIdError: 'off',
	edocDefaultProtocol: 'NOVITUS',
	...NO_EDOC_FAULTS
};

/** Odpowiedź dla gniazda: HTTP, zerwanie bez odpowiedzi albo cisza. */
export type Reply = { status: number; json?: unknown } | { drop: true } | { silent: true };

type ErrorBody = { code: number; description: string };
type Rec = {
	id: string;
	/** Serwer NoviAPI (stanowisko POS, port 8888 + n − 1), który przyjął rozkaz. */
	server: number;
	kind: Kind;
	status: RecordStatus;
	body: any;
	/** Liczba raportów dobowych w chwili zapisu — do kasowania starych rozkazów. */
	reportsBefore: number;
	lastSent: RecordStatus | null;
	jpkid?: number;
	response?: unknown;
	error?: ErrorBody;
	/** `request.e_document` odpowiedzi GET (schemat `definitions-e_document_obj`). */
	eDocument?: { status: EdocStatus; code: number };
};

/** Statusy e-dokumentu (`definitions-e_document_obj.status`). */
export type EdocStatus = 'printed_and_invalid_kid' | 'not_printed_and_sent' | 'not_printed_and_added_to_db' | 'printed_and_sent' | 'printed_and_added_to_db' | 'printed';
type PrintSendMode = 'print_no_send' | 'no_print_send_later' | 'print_send_later' | 'always_print_and_send_later';
type EdocPlan = { status: EdocStatus; code: number; paper: boolean; queued: boolean };
/** E-dokument odłożony „do późniejszego wysłania” (status `…added_to_db`) i jego wpis na taśmie. */
type EdocItem = { jpkid: number; id: string; protocol: string; mode: PrintSendMode; status: EdocStatus; paper: boolean; queued: boolean; body: string[]; doc: TapeDoc | null };

class Fail extends Error {
	constructor(
		public code: number,
		public text: string = DEVICE_ERRORS[code] ?? 'Błąd'
	) {
		super(`${code} ${text}`);
	}
}

/** Teksty błędów wykonania z tabeli protokołu klasycznego (s. 297–300) i opisu `#r` (s. 134). */
const DEVICE_ERRORS: Record<number, string> = {
	2: 'Nieprawidłowy bajt kontrolny',
	4: 'Nieprawidłowy parametr',
	7: 'Nieprawidłowa data',
	16: 'Nieprawidłowa nazwa towaru',
	17: 'Nieprawidłowa ilość',
	18: 'Nieprawidłowa stawka PTU towaru',
	19: 'Nieprawidłowa cena towaru',
	20: 'Nieprawidłowa wartość towaru',
	26: 'Nieprawidłowa wartość płatności',
	27: 'Nieprawidłowa wartość całkowita',
	36: 'Już istnieje zapis o tej dacie (gdy totalizery są zerowe)',
	1004: 'Nieprawidłowy rabat',
	1005: 'Nieprawidłowe dane',
	1037: 'Brak papieru',
	// novitus-113-online.pdf, tabela błędów (s. 299–300); 1504 i 1521–1523 dotyczą e-paragonu.
	1504: 'Obsługa e-paragonu nie jest aktywna',
	1521: 'Długość ID transakcji niepoprawna',
	1522: 'ID transakcji nie jest liczbą',
	1523: 'Błędna suma kontrolna ID transakcji'
};
export const E = { CHECKSUM: 2, PARAM: 4, DATE: 7, NAME: 16, QUANTITY: 17, VAT: 18, PRICE: 19, VALUE: 20, PAYMENT: 26, TOTAL: 27, ZERO_DAILY: 36, DISCOUNT: 1004, DATA: 1005, NO_PAPER: 1037, EDOC_OFF: 1504, EDOC_ID_LENGTH: 1521, EDOC_NOT_NUMBER: 1522, EDOC_ID_CHECKSUM: 1523 } as const;
/** wybór: kod 0 = „emulator tego nie umie” (prawdziwa drukarka zrobiłaby to albo odmówiła własnym kodem). */
const NOT_EMULATED = 0;

/** Kody `exception.code` z przykładów noviapi.json (components/examples). */
const X = {
	notFound: { code: 1, description: 'Not found' }, // przykład not_found
	tooMany: 2, // przykład too_many_token_requests
	// wybór: kod 4 dokument podaje tylko dla „Token incorrect”; „Token expired” i „Token not
	// found” emulator odsyła z tym samym kodem — sterownik rozróżnia je wyłącznie po HTTP 401.
	token: 4,
	multipleAccess: { code: 6, description: 'Multiple access denied. Token has been deleted, download a new one.' },
	parse: 7,
	validation: 8,
	deletion: { code: 9, description: 'Deletion not allowed.' },
	storedInQueue: { code: 10, description: 'Stored requests in queue' },
	waitingDaily: { code: 11, description: 'Waiting for execute daily report' },
	internal: { code: 13, description: 'Internal server error' },
	noSpace: { code: 14, description: 'No space in protected memory' }
} as const;

// GET /api/v1/token i info.description „Ograniczenia”: domyślnie 20 minut, 10 pobrań na godzinę.
const TOKEN_MINUTES = 20;
const TOKEN_LIMIT = 10;
const TOKEN_WINDOW_MS = 3600 * 1000;
/** wybór: dokument nie podaje górnej granicy parametru `timeout` (GET …/{id}). */
const MAX_POLL_MS = 30_000;
const UNIQUE = 'EMU0000000001'; // fiscal_memory_obj.unique_number: 13 znaków
const DEVICE_NAME = 'EMULATOR NOVIAPI';
const VERSION = '1.0.4'; // wersja dokumentu, na którym oparto emulację
const PAYMENT_LABELS: Record<string, string> = {
	cash: 'GOTÓWKA',
	card: 'KARTA',
	cheque: 'CZEK',
	coupon: 'BON',
	other: 'INNA',
	credit: 'KREDYT',
	account: 'KONTO KLIENTA',
	transfer: 'PRZELEW',
	mobile: 'MOBILNA',
	voucher: 'VOUCHER'
};
const ACTIVE: RecordStatus[] = ['STORED', 'QUEUED', 'PENDING'];
const PRINTING: Kind[] = ['receipt', 'daily_report', 'direct_io'];

const sumOf = (xs: number[]) => xs.reduce((s, x) => s + x, 0);
const isoSeconds = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
const b64url = (data: string | Buffer) => Buffer.from(data).toString('base64url');
/** Kwota „złote z kropką” (wzorzec AMOUNT) → grosze; `null`, gdy nie ma ani jednej cyfry. */
export function amount(text: unknown): number | null {
	const m = typeof text === 'string' ? /^(\d{0,9})(?:\.(\d{0,2}))?$/.exec(text) : null;
	if (!m || (m[1] + (m[2] ?? '')).length === 0) return null;
	return Number(m[1] || '0') * 100 + Number((m[2] ?? '').padEnd(2, '0'));
}
/** Grosze → `12.34` (format kwot z przykładów, np. `"1.00"`). */
export const zloty = (minor: number) => `${Math.trunc(minor / 100)}.${pad2(minor % 100)}`;
type Quantity = { digits: bigint; scale: number; text: string };
function quantity(text: string): Quantity | null {
	const m = /^(\d{0,9})(?:\.(\d{0,6}))?$/.exec(text);
	if (!m || (m[1] + (m[2] ?? '')).length === 0) return null;
	const [whole, frac] = [m[1] || '0', m[2] ?? ''];
	return { digits: BigInt(whole + frac), scale: frac.length, text: frac ? `${whole},${frac}` : whole };
}
/**
 * cena × ilość do grosza. article.value: „Metoda zaokrąglania wartości towaru opisana jest
 * w protokole komunikacyjnym Novitus” — tam (s. 93) „zaokrągla do dwóch miejsc”; wybór
 * (jak src/thermal): połówka w górę.
 */
const lineValue = (price: number, q: Quantity) => {
	const scale = 10n ** BigInt(q.scale);
	return Number((BigInt(price) * q.digits * 2n + scale) / (2n * scale));
};
const percentOf = (base: number, hundredths: number) => Math.floor((base * hundredths * 2 + 10000) / 20000);
/** Nazwa fiskalna (article_obj.name): bez wielkości liter, spacji i znaków specjalnych. */
const fiscalName = (name: string) => name.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');

type Line = { name: string; qty: Quantity; unit: string; slot: number; price: number; gross: number; discount: number; discountName: string; value: number; extra: string[] };
type DailyEntry = { no: number; date: string; at: string; totals: Totals };

export class Printer implements Device {
	readonly id = 'noviapi';
	readonly title = 'Novitus NoviAPI';
	faults: Faults = { ...NO_FAULTS };
	vat: number[] = [];
	totals: Totals = emptyTotals();
	dailyReports: DailyEntry[] = [];
	receiptNo = 0;
	printNo = 0;
	/** Numer JPKID ostatniego dokumentu (protected_memory_obj.last_jpkid). */
	jpkid = 0;
	startedAt = '';
	sleep: (ms: number) => Promise<void> = (ms) => Bun.sleep(ms);
	/** Skala czasu oczekiwania na wysyłkę e-dokumentu (`--time-scale`, testy); nie dotyczy pozostałych opóźnień awarii. */
	edocTimeScale = 1;
	private db = new Map<string, Rec>();
	/** E-dokumenty z jednego żądania paragonu — także po skasowaniu rozkazu z bazy NoviAPI. */
	edocs: EdocItem[] = [];
	/** Token i pobrania liczone osobno dla każdego serwera („Dla każdego z POS”, „Ograniczenia”). */
	private tokens = new Map<number, { value: string; exp: number }>();
	private tokenGets = new Map<number, number[]>();
	private secret = randomBytes(32);
	private config = new Map<number, string>();
	private products = new Map<string, { rate: number; lowered: boolean }>();
	private journal_: Journal;
	private tape_ = new Tape();
	private running = false;
	private waiters: (() => void)[] = [];

	constructor(
		readonly now: () => Date = () => new Date(),
		public info: { host: string; port: number } = { host: '127.0.0.1', port: 0 }
	) {
		this.journal_ = new Journal(now);
		this.reset();
	}

	get journal(): JournalEntry[] {
		return this.journal_.entries;
	}

	get tape(): TapeDoc[] {
		return this.tape_.docs;
	}

	log(conn: number, kind: JournalEntry['kind'], text: string) {
		this.journal_.log(conn, kind, text);
	}

	/** Stan „nowej” drukarki: czyści bazę rozkazów, token, liczniki i taśmę; awarie zostają. */
	reset() {
		this.vat = defaultVat();
		this.totals = emptyTotals();
		this.dailyReports = [];
		this.receiptNo = 0;
		this.printNo = 0;
		this.jpkid = 0;
		this.db.clear();
		this.edocs = [];
		this.tokens.clear();
		this.tokenGets.clear();
		this.config.clear();
		this.products.clear();
		this.tape_.clear();
		this.startedAt = fmtDateTime(this.now());
		this.changed();
		this.log(0, 'info', 'Stan drukarki zresetowany.');
	}

	/**
	 * Restart (zasilanie). GET /api/v1/token: „Przy uruchamianiu serwera NoviApi token
	 * ustawiany jest jako pusty”. wybór: baza rozkazów zostaje (tag „Wykonywanie rozkazów”:
	 * żądanie „zapisane do bazy”; kasują ją tylko fiskalizacja i zerowanie RAM), a rozkaz
	 * przerwany w trakcie wykonania dostaje UNKNOWN i niczego nie drukuje.
	 */
	restart() {
		this.tokens.clear();
		for (const r of this.db.values()) if (r.status === 'PENDING') r.status = 'UNKNOWN';
		this.changed();
		this.log(0, 'info', 'Restart drukarki: token skasowany, przerwany rozkaz → UNKNOWN.');
		void this.pump();
	}

	setVat(inputs: string[]) {
		this.vat = parseVatInputs(inputs);
		this.log(0, 'info', `Stawki zmienione: ${this.vat.map((v, i) => `${LETTERS[i]}=${vatLabel(v)}`).join(' ')}`);
	}

	setFaults(input: Partial<Faults>) {
		const next = { ...this.faults, ...input };
		if (!['error', 'wait'].includes(next.noPaperMode)) throw new Error('Brak papieru: error albo wait.');
		if (!['off', 'post', 'put', 'get'].includes(next.error500)) throw new Error('Błąd 500: off, post, put albo get.');
		if (!['unconfirmed', 'unprocessed'].includes(next.queueDelete)) throw new Error('DELETE /queue: unconfirmed albo unprocessed.');
		if (!['off', '1521', '1523'].includes(next.edocIdError)) throw new Error('Błąd ID e-paragonu: off, 1521 albo 1523.');
		if (!['NOVITUS', 'MF'].includes(next.edocDefaultProtocol)) throw new Error('Domyślny protokół e-paragonu: NOVITUS albo MF.');
		for (const key of ['printDelaySeconds', 'responseDelaySeconds', 'edocSendDelaySeconds'] as const) {
			if (!(next[key] >= 0 && next[key] <= 120)) throw new Error('Opóźnienie: 0–120 s.');
		}
		this.faults = {
			noPaper: !!next.noPaper,
			noPaperMode: next.noPaperMode,
			printDelaySeconds: next.printDelaySeconds,
			responseDelaySeconds: next.responseDelaySeconds,
			dropAfterPost: !!next.dropAfterPost,
			dropAfterPut: !!next.dropAfterPut,
			error500: next.error500,
			noSpace: !!next.noSpace,
			offline: !!next.offline,
			training: !!next.training,
			queueDelete: next.queueDelete,
			dailyCountsStored: !!next.dailyCountsStored,
			edocSendDelaySeconds: next.edocSendDelaySeconds,
			edocIdError: next.edocIdError,
			edocDefaultProtocol: next.edocDefaultProtocol,
			...edocFaultsOf(next)
		};
		this.log(0, 'info', `Awarie: ${JSON.stringify(this.faults)}`);
		this.changed();
	}

	applySettings(body: Record<string, unknown>) {
		const typed = pickTyped<Faults & { restart: boolean; expireToken: boolean; menuDailyReport: boolean; menuQueueReset: boolean; edocRetry: boolean }>(body, {
			noPaper: 'boolean',
			noPaperMode: 'string',
			printDelaySeconds: 'number',
			responseDelaySeconds: 'number',
			dropAfterPost: 'boolean',
			dropAfterPut: 'boolean',
			error500: 'string',
			noSpace: 'boolean',
			offline: 'boolean',
			training: 'boolean',
			queueDelete: 'string',
			dailyCountsStored: 'boolean',
			edocSendDelaySeconds: 'number',
			edocIdError: 'string',
			edocDefaultProtocol: 'string',
			restart: 'boolean',
			expireToken: 'boolean',
			menuDailyReport: 'boolean',
			menuQueueReset: 'boolean',
			...EDOC_FAULT_TYPES
		});
		const { restart, expireToken, menuDailyReport, menuQueueReset, edocRetry, ...faults } = typed;
		this.setFaults(faults);
		if (expireToken) {
			for (const t of this.tokens.values()) t.exp = this.now().getTime() - 1000;
			this.log(0, 'info', 'Tokeny unieważnione (termin minął).');
		}
		if (restart) this.restart();
		if (menuDailyReport) this.menuDailyReport();
		if (menuQueueReset) this.menuQueueReset();
		if (edocRetry) this.retryEdocuments();
	}

	/**
	 * Wysyła odłożone e-dokumenty (`…added_to_db`), gdy serwer znów odpowiada. Dokument nie opisuje terminu
	 * ani harmonogramu ponowień dla NoviAPI (tylko tryb działania w protokole klasycznym) — próbę uruchamia
	 * strona albo test. Status w odpowiedzi GET rozkazu zostaje taki, jak w chwili wykonania. Zwraca liczbę
	 * e-dokumentów, które zmieniły stan.
	 */
	retryEdocuments(): number {
		const r = reach(this.faults);
		let n = 0;
		for (const item of this.edocs) {
			if (!item.queued || r === 'serviceOff' || r === 'serverDown') continue;
			item.queued = false;
			// wybór: dokument nie mówi, co dzieje się z paragonem odłożonym bez papieru, gdy serwer później odrzuci ID. Emulator
			// nie drukuje go wtedy (status `printed_and_invalid_kid` jest tylko etykietą wpisu na taśmie), a `status` rozkazu w odpowiedzi
			// GET zostaje z chwili wykonania — sterownik nie ma skąd się dowiedzieć, że klient został bez paragonu.
			if (r === 'badId') item.status = 'printed_and_invalid_kid';
			if (item.doc) item.doc.lines = this.edocLines(item, r === 'badId' ? `ODRZUCONY PÓŹNIEJ — ZŁY IDENTYFIKATOR${item.paper ? '' : ' (papier nie wyszedł)'}` : 'WYSŁANY PÓŹNIEJ');
			n++;
		}
		this.log(0, 'info', `E-dokumenty: ponowiono wysyłkę, zmienionych ${n}.`);
		this.changed();
		return n;
	}

	/**
	 * Raport dobowy z menu drukarki, wymuszony mimo ostrzeżenia. info.description „Ograniczenia”:
	 * drukarka „umożliwia wymuszenie raportu i kasuje niepotwierdzone rozkazy” — rozkaz STORED
	 * znika (następny PUT/GET dostaje 404). Błąd wykonania (data, drugi zerowy) tylko w dzienniku.
	 */
	menuDailyReport() {
		const now = this.now();
		const date = `${pad2(now.getDate())}/${pad2(now.getMonth() + 1)}/${now.getFullYear()}`;
		const rec: Rec = { id: 'menu', server: 0, kind: 'daily_report', status: 'PENDING', body: { daily_report: { date } }, reportsBefore: this.dailyReports.length, lastSent: null };
		this.execute(rec);
		this.changed();
	}

	/** Menu [9 ZERUJ NOVIAPI]/[1 ZERUJ KOLEJKĘ NOVIAPI] („Ograniczenia”): kasuje każdy rozkaz z bazy. */
	menuQueueReset() {
		this.db.clear();
		this.changed();
		this.log(0, 'info', 'Kolejka NoviAPI wyzerowana z menu — baza rozkazów pusta.');
	}

	press(key: string) {
		throw new Error(`NoviAPI nie ma klawiatury w emulacji (${key}).`);
	}

	view(): DeviceView {
		const count = (s: RecordStatus) => [...this.db.values()].filter((r) => r.status === s).length;
		const t1 = this.tokens.get(1);
		const token = t1 ? (t1.exp > this.now().getTime() ? `ważny do ${isoSeconds(t1.exp)}` : 'po terminie') : 'brak';
		return {
			id: this.id,
			title: this.title,
			endpoint: `${this.info.host}:${this.info.port} (HTTP)`,
			startedAt: this.startedAt,
			counters:
				`Paragony: ${this.receiptNo} · wydruki: ${this.printNo} · ostatni JPKID: ${this.jpkid} · raporty dobowe: ${this.dailyReports.length}` +
				` · kolejka STORED ${count('STORED')} / QUEUED ${count('QUEUED')} / PENDING ${count('PENDING')} · token serwera 1: ${token}` +
				` · e-dokumenty: ${this.edocs.length}, odłożone do późniejszego wysłania ${this.edocs.filter((e) => e.queued).length}`,
			vat: this.vat.map(vatLabel),
			controls: NOVIAPI_CONTROLS,
			values: { ...this.faults, restart: false, expireToken: false, menuDailyReport: false, menuQueueReset: false, edocRetry: false },
			faultDefaults: { ...NO_FAULTS, restart: false, expireToken: false, menuDailyReport: false, menuQueueReset: false, edocRetry: false },
			resetHint:
				'Reset = nowa drukarka: czyści bazę rozkazów NoviAPI, token, liczniki, raporty i taśmę; stawki A 23 / B 8 / C 5 / D 0 / G zw. Restart (zasilanie) jest w awariach: kasuje tylko token, baza rozkazów zostaje.',
			keys: [],
			prompt: null,
			tape: [...this.tape].reverse(),
			journal: [...this.journal].reverse()
		};
	}

	// ─── HTTP ───────────────────────────────────────────────────────────────

	/** Jedno żądanie HTTP → odpowiedź. Opóźnienie odpowiedzi działa na każde żądanie. */
	async handle(req: HttpRequest, conn: number, server = 1): Promise<Reply> {
		const text = new TextDecoder().decode(req.body);
		this.log(conn, 'rx', `${req.method} ${req.path}${req.query.size ? `?${req.query}` : ''}${text ? ` ${text.slice(0, 400)}` : ''}`);
		if (this.faults.offline) {
			this.log(conn, 'info', 'Awaria „nie odpowiada”: cisza.');
			return { silent: true };
		}
		const reply = await this.route(req, text, conn, server);
		if (this.faults.responseDelaySeconds) await this.sleep(this.faults.responseDelaySeconds * 1000);
		if ('status' in reply) this.log(conn, 'tx', `${reply.status}${reply.json === undefined ? '' : ` ${JSON.stringify(reply.json).slice(0, 400)}`}`);
		return reply;
	}

	private async route(req: HttpRequest, text: string, conn: number, srv: number): Promise<Reply> {
		const parts = req.path.split('/').filter(Boolean);
		if (parts[0] !== 'api' || parts[1] !== 'v1') return this.notFound(conn, req);
		const [name, id] = parts.slice(2);
		const m = req.method;
		// GET /api/v1: „Jeśli komunikacja jest poprawna to w odpowiedzi drukarka zwróci status 200 OK”.
		// wybór: puste ciało — dokument go nie opisuje.
		if (name === undefined && m === 'GET') return { status: 200 };
		if (name === 'token' && id === undefined && m === 'GET') return this.newToken(conn, srv);
		if (name === 'token' && id === undefined && m === 'PATCH') return this.refreshToken(req, conn, srv);
		if (name === 'queue' && id === undefined && (m === 'GET' || m === 'DELETE')) {
			const denied = this.authorize(req, conn, srv);
			if (denied) return denied;
			// wybór: kolejka wspólna dla wszystkich serwerów (dokument milczy; „Ogólne informacje”
			// mówią o kilku stanowiskach POS przy jednej drukarce).
			if (m === 'GET') return { status: 200, json: { requests_in_queue: [...this.db.values()].filter((r) => ACTIVE.includes(r.status)).length } };
			// DELETE /api/v1/queue: opis „nieprzetworzone”, odpowiedź „niepotwierdzone” — oba warianty.
			const gone: RecordStatus[] = this.faults.queueDelete === 'unprocessed' ? ['STORED', 'QUEUED'] : ['STORED'];
			for (const r of [...this.db.values()]) if (gone.includes(r.status)) this.db.delete(r.id);
			this.changed();
			return { status: 200, json: { status: 'DELETED' } };
		}
		if (!(name in REQUEST_SCHEMAS) || parts.length > 4) return this.notFound(conn, req);
		const kind = name as Kind;
		if (id === undefined) return m === 'POST' ? this.post(kind, req, text, conn, srv) : this.notFound(conn, req);
		if (m === 'PUT') return this.put(kind, id, req, conn, srv);
		if (m === 'GET') return this.get(kind, id, req, conn, srv);
		if (m === 'DELETE') return this.remove(kind, id, req, conn, srv);
		return this.notFound(conn, req);
	}

	/**
	 * wybór: dokument nie mówi, co odsyła nieznana ścieżka. Emulator: 404 z treścią jak
	 * przy nieznanym identyfikatorze. Nieemulowane endpointy (invoice, nf_printout, eft,
	 * graphic, lock) też tu trafiają — sterownik ich nie używa.
	 */
	private notFound(conn: number, req: HttpRequest): Reply {
		this.log(conn, 'info', `Nieznana albo nieemulowana ścieżka: ${req.method} ${req.path}.`);
		return { status: 404, json: { exception: X.notFound } };
	}

	// ─── Token (GET/PATCH /api/v1/token, components.securitySchemes.bearerAuth) ──

	private issue(conn: number, srv: number) {
		const exp = this.now().getTime() + TOKEN_MINUTES * 60_000;
		const jti = randomBytes(16).toString('hex');
		// bearerAuth: nagłówek typ JWT / alg HS256; ładunek iss (numer unikatowy), sub NoviApi, exp (UTC), jti.
		const head = `${b64url(JSON.stringify({ typ: 'JWT', alg: 'HS256' }))}.${b64url(JSON.stringify({ iss: UNIQUE, sub: 'NoviApi', exp: isoSeconds(exp), jti }))}`;
		const value = `${head}.${createHmac('sha256', this.secret).update(head).digest('base64url')}`;
		this.tokens.set(srv, { value, exp });
		this.log(conn, 'info', `Nowy token serwera ${srv} (jti ${jti}), ważny do ${isoSeconds(exp)}.`);
		// schemat token-2: token, expiration_date ('yyyy-MM-ddThh:mm:ssZ').
		return { status: 200, json: { expiration_date: isoSeconds(exp), token: value } };
	}

	private newToken(conn: number, srv: number): Reply {
		const now = this.now().getTime();
		const gets = (this.tokenGets.get(srv) ?? []).filter((t) => t > now - TOKEN_WINDOW_MS);
		this.tokenGets.set(srv, gets);
		if (gets.length >= TOKEN_LIMIT) {
			// „Próba pobrania większej ilości tokenów w danym czasie skutkuje skasowaniem aktualnego tokena.”
			this.tokens.delete(srv);
			this.log(conn, 'info', 'Za dużo pobrań tokena: 429, aktualny token skasowany.');
			// wybór: allowed_refresh_date = chwila, w której najstarsze pobranie wypada z okna.
			return { status: 429, json: { exception: { allowed_refresh_date: isoSeconds(gets[0] + TOKEN_WINDOW_MS), code: X.tooMany, description: 'Too many token requests' } } };
		}
		gets.push(now);
		return this.issue(conn, srv);
	}

	/**
	 * PATCH /api/v1/token: w nagłówku „ostatnio wygenerowany token (może być po upływie
	 * terminu ważności)”, ciało wymagane, „może być puste”; nie liczy się do limitu pobrań.
	 */
	private refreshToken(req: HttpRequest, conn: number, srv: number): Reply {
		if (!req.hasLength) {
			// wybór: dokument nie mówi, co się dzieje bez ciała; emulator odsyła 400 jak błąd JSON.
			this.log(conn, 'info', 'PATCH /token bez ciała (brak Content-Length) — dokument wymaga ciała.');
			return { status: 400, json: { exception: { code: X.parse, description: 'JSON Parse Error' } } };
		}
		const given = bearer(req);
		const token = this.tokens.get(srv);
		if (!token) return tokenError('Token not found');
		if (given !== token.value) return tokenError('Token incorrect');
		return this.issue(conn, srv);
	}

	/** null = przepuszczony; inaczej 401 (schemat `token`). */
	private authorize(req: HttpRequest, conn: number, srv: number): Reply | null {
		const given = bearer(req);
		const token = this.tokens.get(srv);
		let reason: string | null = null;
		if (!token) reason = 'Token not found';
		else if (given !== token.value) reason = 'Token incorrect';
		else if (this.now().getTime() >= token.exp) reason = 'Token expired';
		if (!reason) return null;
		this.log(conn, 'info', `401 ${reason}.`);
		return tokenError(reason);
	}

	// ─── Rozkazy: POST → STORED, PUT → potwierdzenie, GET → status, DELETE ──

	private active(): Rec[] {
		return [...this.db.values()].filter((r) => ACTIVE.includes(r.status));
	}

	/** 409 (components.responses.409): raport dobowy potwierdzony i czeka na wykonanie. */
	private waitingDaily(except?: string): Reply | null {
		const daily = this.active().find((r) => r.kind === 'daily_report' && r.status !== 'STORED' && r.id !== except);
		return daily ? { status: 409, json: { daily_report_id: daily.id, exception: X.waitingDaily } } : null;
	}

	private post(kind: Kind, req: HttpRequest, text: string, conn: number, srv: number): Reply {
		const denied = this.authorize(req, conn, srv);
		if (denied) return denied;
		if (this.faults.error500 === 'post') return { status: 500, json: { exception: X.internal } };
		if (this.faults.noSpace) return { status: 507, json: { exception: X.noSpace } };
		let body: unknown;
		try {
			body = JSON.parse(text);
		} catch (e) {
			// schemat `parse`: parse_error niesie kod i opis biblioteki JSON drukarki — emulator
			// podaje tylko opis swojego parsera (wybór).
			return { status: 400, json: { exception: { code: X.parse, description: 'JSON Parse Error', parse_error: { description: (e as Error).message } } } };
		}
		const errors = validate(REQUEST_SCHEMAS[kind], body);
		if (errors.length) return { status: 400, json: { exception: { code: X.validation, description: 'JSON Validation Error', errors } } };
		if (kind === 'daily_report') {
			// POST /api/v1/daily_report 409: „W kolejce są rozkazy, które muszą zostać wykonane
			// przed wykonaniem raportu.” wybór: liczą się QUEUED i PENDING, a STORED — w zależności od
			// ustawienia `dailyCountsStored` (domyślnie tak).
			if (this.active().some((r) => r.status !== 'STORED' || this.faults.dailyCountsStored)) return { status: 409, json: { exception: X.storedInQueue } };
		} else {
			const busy = this.waitingDaily();
			if (busy) return busy;
		}
		const id = randomBytes(16).toString('hex'); // created.request.id: 32 znaki
		this.db.set(id, { id, server: srv, kind, status: 'STORED', body, reportsBefore: this.dailyReports.length, lastSent: null });
		this.changed();
		if (this.faults.dropAfterPost) {
			this.log(conn, 'info', `Awaria: zerwanie po POST (rozkaz ${id} zapisany jako STORED).`);
			return { drop: true };
		}
		return { status: 201, json: { request: { id, status: 'STORED' } } };
	}

	private find(kind: Kind, id: string): Rec | null {
		const r = this.db.get(id);
		return r && r.kind === kind ? r : null;
	}

	private put(kind: Kind, id: string, req: HttpRequest, conn: number, srv: number): Reply {
		const denied = this.authorize(req, conn, srv);
		if (denied) return denied;
		const rec = this.find(kind, id);
		if (!rec) return { status: 404, json: { exception: X.notFound } };
		const busy = this.waitingDaily(id);
		if (busy) return busy;
		if (rec.status === 'STORED') {
			// 403: „jednocześnie dla konkretnego serwera może być potwierdzony wyłącznie jeden
			// rozkaz”; schemat multiple_access_denied: „Token jest kasowany”.
			if (this.active().some((r) => r.status !== 'STORED' && r.server === srv)) {
				this.tokens.delete(srv);
				this.log(conn, 'info', '403 wielodostęp: inny rozkaz potwierdzony i niewykonany — token skasowany.');
				return { status: 403, json: { exception: X.multipleAccess } };
			}
			rec.status = 'QUEUED';
			this.changed();
			void this.pump();
		} else {
			// wybór: dokument nie mówi, co daje ponowne potwierdzenie — emulator nic nie robi.
			this.log(conn, 'info', `PUT ${id} w stanie ${rec.status} — bez skutku.`);
		}
		if (this.faults.error500 === 'put') {
			this.log(conn, 'info', 'Awaria: 500 po PUT (rozkaz potwierdzony mimo błędu).');
			return { status: 500, json: { exception: X.internal } };
		}
		if (this.faults.dropAfterPut) {
			this.log(conn, 'info', `Awaria: zerwanie po PUT (rozkaz ${id} potwierdzony).`);
			return { drop: true };
		}
		return { status: 200, json: { request: { id, status: 'CONFIRMED' } } };
	}

	private async get(kind: Kind, id: string, req: HttpRequest, conn: number, srv: number): Promise<Reply> {
		const denied = this.authorize(req, conn, srv);
		if (denied) return denied;
		let rec = this.find(kind, id);
		if (!rec) return { status: 404, json: { exception: X.notFound } };
		if (this.faults.error500 === 'get') return { status: 500, json: { exception: X.internal } };
		// GET …/{id}?timeout=ms: serwer czeka, aż status różni się od ostatnio odesłanego.
		const timeout = Number(req.query.get('timeout') ?? 0);
		if (Number.isInteger(timeout) && timeout > 0) {
			const end = Date.now() + Math.min(timeout, MAX_POLL_MS);
			while (rec.status === rec.lastSent && Date.now() < end) await this.waitChange(end - Date.now());
			rec = this.find(kind, id);
			if (!rec) return { status: 404, json: { exception: X.notFound } };
		}
		rec.lastSent = rec.status;
		return { status: 200, json: this.statusBody(rec) };
	}

	private remove(kind: Kind, id: string, req: HttpRequest, conn: number, srv: number): Reply {
		const denied = this.authorize(req, conn, srv);
		if (denied) return denied;
		const rec = this.find(kind, id);
		if (!rec) return { status: 404, json: { exception: X.notFound } };
		// DELETE …/{id}: „wyłącznie w sytuacji gdy rozkaz … status to STORED lub QUEUED”.
		if (rec.status !== 'STORED' && rec.status !== 'QUEUED') return { status: 400, json: { exception: X.deletion } };
		this.db.delete(id);
		this.changed();
		this.log(conn, 'info', `Rozkaz ${id} usunięty (był ${rec.status}).`);
		return { status: 200, json: { request: { status: 'DELETED' } } };
	}

	/** Treść GET …/{id}; kształt `request` różni się między endpointami (schematy get-2…get-8). */
	private statusBody(r: Rec) {
		const device = this.faults.noPaper ? { status: 'ERROR', error: { code: E.NO_PAPER, description: DEVICE_ERRORS[E.NO_PAPER] } } : { status: 'OK' };
		const request: Record<string, unknown> = { status: r.status };
		// definitions-request_obj (raport dobowy) nie ma pola `id`; pozostałe je mają.
		if (r.kind !== 'daily_report') request.id = r.id;
		if (r.jpkid !== undefined && (r.kind === 'receipt' || r.kind === 'daily_report')) request.jpkid = r.jpkid;
		// definitions-e_document_obj: pole `e_document` jest w odpowiedzi tylko dla rozkazu, który zamawiał e-dokument (przy ERROR dokument milczy — wybór: brak pola).
		if (r.eDocument && r.status === 'DONE') request.e_document = r.eDocument;
		if (r.response !== undefined) request.response = r.response;
		// get_definitions-request_obj-4 (status) nie ma pola `error`.
		if (r.error && r.kind !== 'status') request.error = r.error;
		return { device, request };
	}

	// ─── Wykonanie ───────────────────────────────────────────────────────────

	private changed() {
		const w = this.waiters;
		this.waiters = [];
		for (const wake of w) wake();
	}

	private waitChange(ms: number): Promise<void> {
		return new Promise((resolve) => {
			const timer = setTimeout(resolve, Math.max(0, ms));
			this.waiters.push(() => {
				clearTimeout(timer);
				resolve();
			});
		});
	}

	/**
	 * Wykonuje potwierdzone rozkazy po kolei (FIFO). Bez opóźnienia wykonanie kończy się,
	 * zanim gniazdo dostanie odpowiedź na PUT — sterownik i tak musi pytać o status.
	 */
	private async pump() {
		if (this.running) return;
		this.running = true;
		try {
			for (;;) {
				const rec = [...this.db.values()].find((r) => r.status === 'QUEUED');
				if (!rec) break;
				rec.status = 'PENDING';
				this.changed();
				const prints = PRINTING.includes(rec.kind);
				if (prints && this.faults.printDelaySeconds) await this.sleep(this.faults.printDelaySeconds * 1000);
				// próba wysyłki e-dokumentu trwa (serwer odpowiada do 30 s, odpowiedź `?EPAR`, s. 63–64); usługa wyłączona kończy się od razu błędem 1504
				if (rec.kind === 'receipt' && rec.body.receipt?.buyer?.e_document) {
					const wait = edocWaitSeconds(this.faults.edocSendDelaySeconds, reach(this.faults)) * this.edocTimeScale;
					if (wait) await this.sleep(wait * 1000);
				}
				while (prints && rec.status === 'PENDING' && this.faults.noPaper && this.faults.noPaperMode === 'wait') await this.waitChange(60_000);
				if (rec.status !== 'PENDING' || !this.db.has(rec.id)) continue; // restart w trakcie
				this.execute(rec);
				this.changed();
			}
		} finally {
			this.running = false;
		}
	}

	private execute(rec: Rec) {
		try {
			if (rec.kind === 'receipt') this.receipt(rec);
			else if (rec.kind === 'daily_report') this.daily(rec);
			else if (rec.kind === 'status') rec.response = { status: this.statusOf(rec.body.status.type) };
			else if (rec.kind === 'direct_io') this.directIo(rec);
			else this.configuration(rec);
			rec.status = 'DONE';
		} catch (e) {
			if (!(e instanceof Fail)) throw e;
			rec.status = 'ERROR';
			rec.error = { code: e.code, description: e.text };
		}
		this.log(0, 'info', `Rozkaz ${rec.kind} ${rec.id}: ${rec.status}${rec.error ? ` ${rec.error.code} ${rec.error.description}` : ''}.`);
	}

	/** wybór: w trybie `error` brak papieru kończy rozkaz drukujący błędem 1037 (numer z tabeli s. 299). */
	private requirePaper() {
		if (this.faults.noPaper) throw new Fail(E.NO_PAPER);
	}

	private slotOf(ptu: string): number {
		const slot = LETTERS.indexOf(ptu);
		// ptu: „może przyjąć wartości stawek od A do G” — schemat sprawdza tylko długość 1.
		if (ptu.length !== 1 || slot < 0 || this.vat[slot] === INACTIVE) throw new Fail(E.VAT);
		return slot;
	}

	/** Zasada schodka podatkowego (article_obj.name): po obniżeniu stawki nie wolno jej podwyższyć. */
	private checkProduct(name: string, slot: number, apply: boolean) {
		const key = fiscalName(name);
		const rate = this.vat[slot];
		const seen = this.products.get(key);
		if (seen && seen.lowered && rate > seen.rate) throw new Fail(E.VAT);
		if (apply) this.products.set(key, { rate, lowered: (seen?.lowered ?? false) || (!!seen && rate < seen.rate) });
	}

	/** discount_markup_obj: „Procent musi być z zakresu 0,01...99.99. Rabat kwotowy nie może doprowadzić do ujemnego wyniku.” */
	private discountOf(d: any, base: number): { delta: number; name: string } {
		if (!d) return { delta: 0, name: '' };
		const v = amount(d.value);
		if (v === null || v === 0) throw new Fail(E.DISCOUNT);
		const percent = d.type === 'percent_discount' || d.type === 'percent_markup';
		if (percent && v > 9999) throw new Fail(E.DISCOUNT);
		// wybór: procent zaokrąglany do grosza połówką w górę (dokument nie podaje).
		const size = percent ? percentOf(base, v) : v;
		const minus = d.type.endsWith('discount');
		if (minus && size > base) throw new Fail(E.DISCOUNT);
		return { delta: minus ? -size : size, name: d.name ?? (minus ? 'rabat' : 'narzut') };
	}

	private article(item: any): Line {
		const kinds = Object.keys(item);
		// items_array_item_obj: gałęzie anyOf bez `required`, więc `{}` przechodzi schemat.
		if (kinds.length !== 1) throw new Fail(E.DATA);
		if (kinds[0] !== 'article') throw new Fail(NOT_EMULATED, `Emulator: pozycja ${kinds[0]} (zaliczka/kaucja) nie jest emulowana`);
		const a = item.article;
		if (!a.name.trim()) throw new Fail(E.NAME);
		const slot = this.slotOf(a.ptu);
		const qty = quantity(a.quantity);
		if (!qty || qty.digits === 0n) throw new Fail(E.QUANTITY);
		const price = amount(a.price);
		if (price === null || price === 0) throw new Fail(E.PRICE);
		const gross = lineValue(price, qty);
		// value: „Wartość kontrolna równa quantity x price”.
		if (amount(a.value) !== gross) throw new Fail(E.VALUE);
		this.checkProduct(a.name, slot, false);
		const d = this.discountOf(a.discount_markup, gross);
		const extra: string[] = [];
		if (a.description) extra.push(`  Opis: ${a.description}`);
		if (a.code) extra.push(`  Kod (${a.code.print_as}): ${a.code.value}`);
		return { name: a.name, qty, unit: a.unit ?? '', slot, price, gross, discount: d.delta, discountName: d.name, value: gross + d.delta, extra };
	}

	/**
	 * Rabat/narzut na cały paragon rozłożony na stawki. wybór: dokument nie mówi, czy
	 * summary.total jest przed nim, czy po nim — emulator: total = suma pozycji (opis pola
	 * wymienia tylko rabaty „do pozycji”), do zapłaty = total ± rabat; procent osobno
	 * w każdej stawce, kwota proporcjonalnie, reszta groszy w największej.
	 */
	private spread(groups: number[], d: any): { groups: number[]; name: string } {
		if (!d) return { groups, name: '' };
		const total = sumOf(groups);
		const { delta, name } = this.discountOf(d, total);
		const percent = d.type.startsWith('percent');
		const share = percent
			? groups.map((g) => (d.type.endsWith('discount') ? -1 : 1) * percentOf(g, amount(d.value)!))
			: groups.map((g) => (total ? Math.trunc((g * delta) / total) : 0));
		if (!percent) share[groups.indexOf(Math.max(...groups))] += delta - sumOf(share);
		return { groups: groups.map((g, i) => g + share[i]), name };
	}

	private receipt(rec: Rec) {
		const r = rec.body.receipt;
		const lines: Line[] = r.items.map((item: any) => this.article(item));
		const total = sumOf(lines.map((l) => l.value));
		// summary.total: „Kontrolna wartość paragonu zawierająca wartość wszystkich pozycji”.
		if (amount(r.summary.total) !== total) throw new Fail(E.TOTAL);
		const raw = Array(SLOTS).fill(0);
		for (const l of lines) raw[l.slot] += l.value;
		const { groups, name: discountName } = this.spread(raw, r.summary.discount_markup);
		const due = sumOf(groups);
		const payIn = amount(r.summary.pay_in);
		if (payIn === null || payIn < due) throw new Fail(E.PAYMENT);
		// wybór: bez `payments` cała wpłata to gotówka; z `payments` ich suma = pay_in, reszta
		// (pay_in − do zapłaty) tylko z gotówki, a podane `change` musi się z nią zgadzać.
		const payments: { label: string; value: number; cash: boolean }[] = [];
		for (const p of r.payments ?? [{ cash: { value: r.summary.pay_in } }]) {
			const [key, v] = Object.entries(p)[0] ?? [];
			if (!key) throw new Fail(E.PAYMENT);
			if (key === 'currency') throw new Fail(NOT_EMULATED, 'Emulator: płatność w walucie obcej nie jest emulowana');
			const value = amount((v as any).value);
			if (value === null) throw new Fail(E.PAYMENT);
			payments.push({ label: (v as any).name ?? PAYMENT_LABELS[key], value, cash: key === 'cash' });
		}
		const change = payIn - due;
		if (sumOf(payments.map((p) => p.value)) !== payIn) throw new Fail(E.PAYMENT);
		if (change > sumOf(payments.filter((p) => p.cash).map((p) => p.value))) throw new Fail(E.PAYMENT);
		if (r.summary.change !== undefined && amount(r.summary.change) !== change) throw new Fail(E.PAYMENT);
		for (const l of lines) this.checkProduct(l.name, l.slot, false);
		const edoc = r.buyer?.e_document ? this.edocPlan(r.buyer.e_document) : null;
		// e-dokument wysłany bez papieru (`not_printed_and_sent`) nie potrzebuje mechanizmu drukującego
		if (!edoc || edoc.paper) this.requirePaper();

		for (const l of lines) this.checkProduct(l.name, l.slot, true);
		const tax = groups.map((g, i) => taxOf(g, this.vat[i]));
		for (let i = 0; i < SLOTS; i++) {
			this.totals.gross[i] += groups[i];
			this.totals.tax[i] += tax[i];
		}
		this.totals.receipts += 1;
		const number = ++this.receiptNo;
		rec.jpkid = ++this.jpkid;
		const info = r.system_info ?? {};
		const body = [
			...(r.buyer?.nip ? [lr('NIP NABYWCY', r.buyer.nip)] : []),
			...lines.flatMap((l) => [
				lr(l.name, `${l.qty.text}${l.unit ? ` ${l.unit}` : ''} x${money(l.price)} ${money(l.gross)}${LETTERS[l.slot]}`),
				...l.extra,
				...(l.discount ? [lr(`  ${l.discountName}`, money(l.discount))] : [])
			]),
			DIVIDER,
			...(due !== total ? [lr('SUMA', money(total)), lr(discountName, money(due - total))] : []),
			...groups.flatMap((g, i) => (g ? [lr(saleLabel(this.vat, i, ''), money(g))] : [])),
			...groups.flatMap((g, i) => (g && this.vat[i] < EXEMPT ? [lr(`PTU ${LETTERS[i]} ${rateText(this.vat[i])} %`, money(tax[i]))] : [])),
			lr('SUMA PTU', money(sumOf(tax))),
			lr('SUMA PLN', money(due)),
			DIVIDER,
			...payments.map((p) => lr(p.label, money(p.value))),
			...(change ? [lr('RESZTA', money(change))] : []),
			...this.printout(r.printout_lines ?? []),
			...(info.system_number ? [lr('Nr sys.', info.system_number.value)] : []),
			lr(`#${number} ${info.cashier_name ?? 'KASA'} ${info.cash_number ?? '1'}`, fmtDateTime(this.now()))
		];
		if (!edoc || edoc.paper) this.print('receipt', 'PARAGON FISKALNY', body);
		if (edoc) {
			rec.eDocument = { status: edoc.status, code: edoc.code };
			this.registerEdoc(rec.jpkid, r.buyer.e_document, edoc, edoc.paper ? [] : this.sheet('PARAGON FISKALNY', body, null));
		}
		if (r.device_control) this.log(0, 'info', `device_control: ${JSON.stringify(r.device_control)} — emulator tylko zapisuje.`);
	}

	/** printout_lines: część niefiskalna pod paragonem (kody i grafika jako opis w nawiasie). */
	private printout(list: any[]): string[] {
		if (!list.length) return [];
		return [
			DIVIDER,
			...list.map((l) => {
				const [key, v] = Object.entries(l)[0] ?? ['', {}];
				const o = v as any;
				if (key === 'textline' || key === 'ascii_art') return o.center ? center(o.text) : o.text;
				if (key === 'barcode') return `[KOD KRESKOWY] ${o.text}`;
				if (key === 'qrcode') return `[KOD QR] ${o.text}`;
				if (key === 'graphic') return `[GRAFIKA ${o.number}]`;
				if (key === 'special_line') return o.type === 'underline' ? '_'.repeat(40) : o.type === 'last_receipt_number' ? `Nr paragonu: ${this.receiptNo}` : '';
				return '';
			})
		];
	}

	/**
	 * Raport dobowy. Dokument opisuje tylko pole `date`. wybór (jak `#r` protokołu
	 * klasycznego, s. 134–135): data ≠ zegar drukarki → 7, drugi raport zerowy tego dnia → 36.
	 */
	private daily(rec: Rec) {
		const now = this.now();
		const m = /([0-9]{2})[:/\-.]([0-9]{2})[:/\-.]([0-9]{4})$/.exec(rec.body.daily_report.date)!;
		const date = `${m[3]}-${m[2]}-${m[1]}`;
		if (date !== fmtDate(now)) throw new Fail(E.DATE);
		const zero = this.totals.gross.every((g) => g === 0);
		if (zero && this.dailyReports.some((d) => d.date === date)) throw new Fail(E.ZERO_DAILY);
		this.requirePaper();
		const entry: DailyEntry = { no: this.dailyReports.length + 1, date, at: `${fmtDateTime(now)}:${pad2(now.getSeconds())}`, totals: this.totals };
		this.dailyReports.push(entry);
		rec.jpkid = ++this.jpkid;
		const info = rec.body.daily_report.system_info ?? {};
		this.print('daily', `RAPORT FISKALNY DOBOWY NR ${entry.no}`, [
			lr('DATA', date),
			DIVIDER,
			...salesBlock(this.vat, entry.totals),
			DIVIDER,
			...receiptCounters(entry.totals),
			...(info.cashier_name || info.cash_number ? [lr(info.cashier_name ?? '', `KASA ${info.cash_number ?? ''}`)] : [])
		]);
		this.totals = emptyTotals();
		// info.description „Ograniczenia”: po raporcie dobowym kasowane są rozkazy „zapisane
		// w bazie przed poprzednim raportem”. wybór (tag „Raport dobowy” mówi tak o raporcie
		// pakietem NOVITUS/XML): niepotwierdzone (STORED) też.
		for (const r of [...this.db.values()]) {
			if (r !== rec && (r.reportsBefore < this.dailyReports.length - 1 || r.status === 'STORED')) this.db.delete(r.id);
		}
	}

	/** POST /api/v1/status: odczyty fiscal_memory, device, protected_memory (schemat definitions-status_obj). */
	private statusOf(type: string) {
		if (type === 'device') {
			// wybór: przykład device_response wymienia tylko część liter — emulator podaje
			// wyłącznie stawki aktywne; brak litery = stawka nieaktywna. Zwolniona: 'ZW'.
			const active = [...Array(SLOTS).keys()].filter((i) => this.vat[i] !== INACTIVE);
			return {
				device: {
					characters_per_line: 40,
					name: DEVICE_NAME,
					tax_rates: active.map((i) => ({ name: LETTERS[i], value: this.vat[i] === EXEMPT ? 'ZW' : zloty(this.vat[i]) })),
					totals: active.map((i) => ({ invoice: '0.00', receipt: zloty(this.totals.gross[i]), tax_rate: LETTERS[i] })),
					version: VERSION
				}
			};
		}
		if (type === 'fiscal_memory') {
			const last = this.dailyReports.at(-1);
			return {
				fiscal_memory: {
					daily_reports_count: this.dailyReports.length,
					// wybór: bez raportu pole jest pominięte (dokument nie mówi, co wtedy).
					...(last ? { last_daily_report_date: last.at } : {}),
					max_daily_reports: 2195,
					size: 130023424,
					start_fiscal_date: `${this.startedAt}:00`,
					tax_id: '0000000000',
					unique_number: UNIQUE
				}
			};
		}
		return { protected_memory: { free: 1024 * 1024, label: `${UNIQUE}.0001`, last_jpkid: String(this.jpkid), number: 1, size: 1024 * 1024 } };
	}

	/**
	 * direct_io: pakiet protokołu NOVITUS „łącznie z sumą kontrolną i znacznikami otwarcia
	 * i zamknięcia” w base64 (nov_cmd.base64). Emulator zna trzy: `#v` (przykład `novitus`
	 * w dokumencie), `23#s` (informacje kasowe, s. 13–19 protokołu klasycznego) i `#o`
	 * (raport okresowy/miesięczny, s. 135–136).
	 * wybór: odpowiedź `packet.value` to bajty odpowiedzi rozkazu; `#o` jej nie ma, więc "".
	 */
	private directIo(rec: Rec) {
		const d = rec.body.direct_io;
		if (d.xml_cmd) throw new Fail(NOT_EMULATED, 'Emulator: protokół XML w direct_io nie jest emulowany');
		const bytes = Uint8Array.from(Buffer.from(d.nov_cmd.base64, 'base64'));
		const n = bytes.length;
		if (n < 6 || bytes[0] !== 0x1b || bytes[1] !== 0x50 || bytes[n - 2] !== 0x1b || bytes[n - 1] !== 0x5c) {
			throw new Fail(NOT_EMULATED, 'Emulator: pakiet nie jest sekwencją ESC P … ESC \\');
		}
		const body = bytes.subarray(2, n - 2);
		const cmd = splitCommand(body);
		const packet = (value: Uint8Array) => ({ packet: { protocol: 'NOVITUS', value: Buffer.from(value).toString('base64') } });
		if (cmd?.mnemonic === '#v' && !cmd.params.length) {
			rec.response = packet(sequence(`1#R${DEVICE_NAME}/${VERSION}`, false)); // `1#R` typ `/` wersja (s. 20)
			return;
		}
		if (cmd?.mnemonic === '#s' && cmd.params.length === 1 && cmd.params[0] === '23' && !cmd.rest.length) {
			rec.response = packet(sequence(this.cashInfo(), true));
			return;
		}
		if (cmd?.mnemonic !== '#o') throw new Fail(NOT_EMULATED, `Emulator: rozkaz ${cmd?.mnemonic ?? '?'} w direct_io nie jest emulowany`);
		if (!verifyChecksum(body)) throw new Fail(E.CHECKSUM);
		const p = cmd.params;
		if (p.length !== 6 && p.length !== 7) throw new Fail(E.PARAM);
		const kind = p.length === 7 && p[6] !== '' ? Number(p[6]) : 0;
		if (kind !== 0 && kind !== 6) throw new Fail(E.PARAM); // wybór: tylko okresowy (0) i miesięczny (6)
		const date = (y: string, mo: string, day: string) => {
			const dt = new Date(2000 + Number(y), Number(mo) - 1, Number(day));
			if (![y, mo, day].every((x) => /^\d{1,2}$/.test(x)) || dt.getDate() !== Number(day) || dt.getMonth() !== Number(mo) - 1) throw new Fail(E.PARAM);
			return fmtDate(dt);
		};
		const [from, to] = [date(p[0], p[1], p[2]), date(p[3], p[4], p[5])];
		const reports = this.dailyReports.filter((x) => x.date >= from && x.date <= to);
		if (to < from || !reports.length) throw new Fail(E.PARAM); // s. 136, błąd 4
		this.requirePaper();
		const sum = emptyTotals();
		for (const x of reports) addTotals(sum, x.totals);
		this.jpkid += 1;
		this.print('periodic', kind === 6 ? 'RAPORT FISKALNY MIESIĘCZNY' : 'RAPORT FISKALNY OKRESOWY', [
			lr('ZAKRES', `${from} – ${to}`),
			DIVIDER,
			...reports.flatMap((x) => [lr(`RAPORT DOBOWY NR ${x.no}`, x.date), ...salesBlock(this.vat, x.totals), DIVIDER]),
			center('PODSUMOWANIE'),
			...salesBlock(this.vat, sum),
			DIVIDER,
			...receiptCounters(sum)
		]);
		rec.response = packet(new Uint8Array(0));
	}

	/**
	 * Odpowiedź `2#X` na `23#s` (s. 14–15, opis pól s. 19): ostatni błąd; fiskalizacja (0 szkoleniowy, 1 fiskalny);
	 * transakcja; transakcja OK; 1; zerowania; data ostatniego zapisu do pamięci fiskalnej; PTU A–G
	 * (zwolniona 98.99, nieużywana 99.99); paragony; totalizery A–G od raportu dobowego; opakowania;
	 * numer unikatowy; bajt kontrolny. wybór: zerowań 0, data = ostatni raport albo dziś.
	 */
	private cashInfo(): string {
		const last = this.dailyReports.at(-1)?.date ?? fmtDate(this.now());
		const [y, m, d] = last.split('-').map(Number);
		const ptu = this.vat.map((v) => (v === EXEMPT ? '98.99' : v === INACTIVE ? '99.99' : zloty(v)));
		return `2#X0;${this.faults.training ? 0 : 1};0;1;1;0;${y % 100};${m};${d}/${ptu.join('/')}/${this.receiptNo}/${this.totals.gross.map(zloty).join('/')}/0.00/${UNIQUE}`;
	}

	/**
	 * configuration: dokument nie opisuje znaczenia numerów opcji (option_obj.key), więc
	 * sterownik go nie używa. wybór: emulator to magazyn klucz → wartość; odczyt zwraca
	 * tylko klucze wcześniej zaprogramowane.
	 */
	private configuration(rec: Rec) {
		const c = rec.body.configuration;
		if (c.operation === 'program') {
			for (const o of c.options) this.config.set(o.key, o.value);
			return;
		}
		const keys = [...this.config.keys()].sort((a, b) => a - b);
		const picked =
			c.operation === 'read_all'
				? keys
				: c.operation === 'read_array'
					? keys.filter((k) => c.to_read.includes(k))
					: keys.filter((k) => k >= (c.range.from ?? -Infinity) && k <= (c.range.to ?? Infinity));
		rec.response = { configuration: picked.map((key) => ({ key, value: this.config.get(key)! })) };
	}

	/** Treść wydruku: nagłówek, [lines], stopka z JPKID. [printNo] `null` — dokument bez papieru. */
	private sheet(title: string, lines: string[], printNo: number | null): string[] {
		return [
			BANNER,
			center('NoviAPI — EMULACJA'),
			lr('NIP 0000000000', printNo === null ? 'bez wydruku' : `nr wydr.:${printNo}`),
			center(title),
			...lines,
			lr(`JPKID ${this.jpkid}`, fmtDateTime(this.now())),
			center(`{PL} ${UNIQUE}`),
			BANNER
		];
	}

	private print(kind: string, title: string, lines: string[]) {
		const printNo = ++this.printNo;
		this.tape_.print(printNo, kind, this.now(), this.sheet(title, lines, printNo));
	}

	// ─── E-dokument (buyer.e_document) ──────────────────────────────────────

	/**
	 * Wynik wysyłki e-dokumentu dla bieżących awarii. `print_send_mode` opisuje wprost schemat `e_document_obj`:
	 * przy nieudanej wysyłce `print_no_send` drukuje i nie ponawia, `no_print_send_later` nie drukuje i wysyła
	 * później, `print_send_later` drukuje i wysyła później, `always_print_and_send_later` drukuje zawsze. Dokument
	 * nie mówi, który status odpowiada któremu trybowi ani co przy udanej wysyłce — emulator bierze zestaw
	 * z `definitions-e_document_obj` i protokołu klasycznego (`@e`, tryb działania 0–3, novitus-113-online.pdf s. 59–61, 116):
	 * udana wysyłka w trybach bez „always” = `not_printed_and_sent` (bez papieru), w „always” = `printed_and_sent`.
	 * wybór: brak `print_send_mode` = `print_no_send` (dokument nie podaje wartości domyślnej); `code` 0 przy udanej
	 * wysyłce (przykład `done`), 1 w pozostałych statusach (dokument nie podaje kodów); zły identyfikator →
	 * `printed_and_invalid_kid` w każdym trybie (papier, bez wysyłki później).
	 */
	private edocPlan(ed: { transaction_id: string; protocol?: string; print_send_mode?: PrintSendMode }): EdocPlan {
		const mode = ed.print_send_mode ?? 'print_no_send';
		const outcome = reach(this.faults);
		// PDF 1.13, `@e`: 1504 (obsługa e-paragonu wyłączona); wybór: żaden e-dokument ani paragon nie powstaje.
		if (outcome === 'serviceOff') throw new Fail(E.EDOC_OFF);
		// 1522 (ID transakcji nie jest liczbą) — wybór: dotyczy protokołu MF (kod klienta MF); brak pola `protocol` = protokół
		// z konfiguracji drukarki (`edocDefaultProtocol`, noviapi.json). Ścisłej długości i sumy (1521, 1523) dokument nie podaje,
		// więc emulator zgłasza je tylko na żądanie (`edocIdError`).
		if (this.protocolOf(ed) === 'MF' && !/^\d+$/.test(ed.transaction_id)) throw new Fail(E.EDOC_NOT_NUMBER);
		if (this.faults.edocIdError !== 'off') throw new Fail(this.faults.edocIdError === '1521' ? E.EDOC_ID_LENGTH : E.EDOC_ID_CHECKSUM);
		if (outcome === 'ok') return mode === 'always_print_and_send_later' ? { status: 'printed_and_sent', code: 0, paper: true, queued: false } : { status: 'not_printed_and_sent', code: 0, paper: false, queued: false };
		if (outcome === 'badId') return { status: 'printed_and_invalid_kid', code: 1, paper: true, queued: false };
		if (mode === 'print_no_send') return { status: 'printed', code: 1, paper: true, queued: false };
		if (mode === 'no_print_send_later') return { status: 'not_printed_and_added_to_db', code: 1, paper: false, queued: true };
		return { status: 'printed_and_added_to_db', code: 1, paper: true, queued: true };
	}

	private protocolOf(ed: { protocol?: string }): string {
		return ed.protocol ?? this.faults.edocDefaultProtocol;
	}

	private registerEdoc(jpkid: number, ed: { transaction_id: string; protocol?: string; print_send_mode?: PrintSendMode }, plan: EdocPlan, body: string[]) {
		const item: EdocItem = { jpkid, id: ed.transaction_id, protocol: this.protocolOf(ed), mode: ed.print_send_mode ?? 'print_no_send', status: plan.status, paper: plan.paper, queued: plan.queued, body, doc: null };
		item.doc = this.tape_.print(jpkid, 'edoc', this.now(), this.edocLines(item, plan.queued ? 'W BAZIE — WYSŁANY PÓŹNIEJ' : plan.status.endsWith('sent') ? 'WYSŁANY' : 'NIEWYSŁANY'));
		this.edocs.push(item);
	}

	private edocLines(item: EdocItem, state: string): string[] {
		return edocTapeLines({
			protocol: `NoviAPI/${item.protocol}`,
			idLabel: 'transaction_id',
			id: item.id,
			ref: `JPKID ${item.jpkid}`,
			paper: item.paper,
			state,
			extra: [lr('print_send_mode', item.mode.slice(0, 22)), `status: ${item.status}`],
			body: item.body
		});
	}
}

function bearer(req: HttpRequest): string | null {
	const h = req.headers.authorization ?? '';
	return h.startsWith('Bearer ') ? h.slice(7).trim() : null;
}

function tokenError(description: string): Reply {
	return { status: 401, json: { exception: { code: X.token, description } } };
}

const NOVIAPI_CONTROLS: Control[] = [
	{ key: 'noPaper', label: 'Brak papieru (device: ERROR 1037)', type: 'checkbox', group: 'fault' },
	{
		key: 'noPaperMode',
		label: 'Rozkaz drukujący bez papieru (dokument milczy — oba warianty)',
		type: 'select',
		group: 'setting',
		options: [
			['error', 'kończy się ERROR 1037, nic nie drukuje'],
			['wait', 'czeka w PENDING, drukuje po włożeniu papieru']
		]
	},
	{ key: 'printDelaySeconds', label: 'Opóźniony druk — PENDING przez [s]', type: 'number', group: 'fault', min: 0, max: 120, step: 0.5 },
	{ key: 'responseDelaySeconds', label: 'Opóźnienie każdej odpowiedzi HTTP [s]', type: 'number', group: 'fault', min: 0, max: 120, step: 0.5 },
	{ key: 'dropAfterPost', label: 'Zerwanie po POST (rozkaz zapisany jako STORED, brak odpowiedzi)', type: 'checkbox', group: 'fault' },
	{ key: 'dropAfterPut', label: 'Zerwanie po PUT (rozkaz potwierdzony i wykonany, brak odpowiedzi)', type: 'checkbox', group: 'fault' },
	{
		key: 'error500',
		label: 'Błąd 500 „Internal server error”',
		type: 'select',
		group: 'fault',
		options: [
			['off', 'wyłączony'],
			['post', 'na POST (nic nie zapisane)'],
			['put', 'na PUT (rozkaz mimo to potwierdzony)'],
			['get', 'na GET statusu']
		]
	},
	{ key: 'noSpace', label: 'Brak miejsca w pamięci chronionej (507 na POST)', type: 'checkbox', group: 'fault' },
	{ key: 'offline', label: 'Nie odpowiada (połączenie przyjęte, cisza)', type: 'checkbox', group: 'fault' },
	{ key: 'training', label: 'Tryb szkoleniowy (23#s: Fiskalizacja = 0)', type: 'checkbox', group: 'fault' },
	{
		key: 'queueDelete',
		label: 'DELETE /api/v1/queue (dokument sobie przeczy — oba warianty)',
		type: 'select',
		group: 'setting',
		options: [
			['unconfirmed', 'kasuje niepotwierdzone (STORED)'],
			['unprocessed', 'kasuje nieprzetworzone (STORED i QUEUED, także cudze)']
		]
	},
	{ key: 'dailyCountsStored', label: 'POST raportu dobowego: 409 kod 10 także przy STORED', type: 'checkbox', group: 'setting' },
	{ key: 'menuDailyReport', label: 'Raport dobowy z menu, wymuszony (kasuje niepotwierdzone)', type: 'checkbox', group: 'fault' },
	{ key: 'menuQueueReset', label: 'Zeruj kolejkę NoviAPI z menu (kasuje każdy rozkaz)', type: 'checkbox', group: 'fault' },
	{ key: 'expireToken', label: 'Unieważnij token teraz (termin minął)', type: 'checkbox', group: 'fault' },
	{ key: 'restart', label: 'Restart drukarki (token pusty, baza rozkazów zostaje)', type: 'checkbox', group: 'fault' },
	...EDOC_CONTROLS,
	{ key: 'edocSendDelaySeconds', label: 'E-paragon: oczekiwanie na wynik wysyłki — rozkaz w PENDING przez [s] (serwer bez odpowiedzi: tyle, domyślnie 30 s jak w protokole klasycznym; serwer osiągalny: najwyżej 2 s)', type: 'number', group: 'fault', min: 0, max: 120, step: 0.5 },
	{
		key: 'edocIdError',
		label: 'E-paragon: drukarka odrzuca ID transakcji błędem (kiedy — dokument milczy)',
		type: 'select',
		group: 'fault',
		options: [
			['off', 'wyłączone'],
			['1521', '1521 długość ID niepoprawna'],
			['1523', '1523 błędna suma kontrolna ID']
		]
	},
	{
		key: 'edocDefaultProtocol',
		label: 'E-paragon: protokół drukarki, gdy żądanie nie ma pola protocol (konfiguracja drukarki)',
		type: 'select',
		group: 'setting',
		options: [
			['NOVITUS', 'NOVITUS (ID: dowolne znaki)'],
			['MF', 'MF (ID: same cyfry, inaczej 1522)']
		]
	}
];
