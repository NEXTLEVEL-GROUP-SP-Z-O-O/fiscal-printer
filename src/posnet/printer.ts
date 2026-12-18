// Stan i rozkazy emulowanej drukarki POSNET Online. Zachowanie wynika ze
// specyfikacji POT-I-DEV-37 (numery stron w komentarzach), NIE ze sterownika Front
// Desku. Gdzie PDF nie wiąże rozkazu z konkretnym numerem błędu, wybór z tabeli
// „Opisy błędów" (s. 441–450) jest decyzją emulatora i stoi w komentarzu „wybór".
import {
	FieldError,
	PROTO,
	Refuse,
	corruptCrc,
	errFrame,
	okFrame,
	parseAmount,
	parseBool,
	parseDate,
	parseFrame,
	parseNum,
	refusalFrame,
	showBytes,
	type Parsed
} from './protocol.ts';
import { EDOC_CONTROLS, EDOC_FAULT_TYPES, NO_EDOC_FAULTS, edocFaultsOf, type EdocFaults } from '../core/edoc.ts';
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
import { EDOC_BUFFER, Edoc, POSNET_EDOC_DEFAULTS, POSNET_EDOC_CONTROLS, POSNET_EDOC_FAULT_TYPES, type PosnetEdocFaults } from './edoc.ts';

export type { JournalEntry, TapeDoc };

/** Numery błędów poleceń z tabeli „Błędy poleceń" (s. 441–450). */
const E = {
	UNKN: 50, // ERR_UNKN „Błąd wykonywania operacji przez kasę"
	RD_ZERO: 382, // ERR_RD_ZERO „Próba wykonania raportu zerowego" (dailyrep, uwaga 1, s. 211)
	RTC_BAD_FORMAT: 2024, // ERR_RTC_BAD_FORMAT „Zły format daty (np. 13 miesiąc)"
	TR_FLD_VAT: 2000, // ERR_TR_FLD_VAT „błędny numer stawki lub nieaktywna stawka"
	NO_VAT: 2004,
	NO_TRNS_MODE: 2005, // ERR_NO_TRNS_MODE „Brak trybu transakcji"
	TR_FLD_PRICE: 2006, // „cena <= 0"
	TR_FLD_QUANT: 2007, // „ilość <= 0"
	TR_FLD_TOTAL: 2008,
	TR_FLD_TOTAL_ZERO: 2009,
	TRNS_MODE: 2038, // ERR_TRNS_MODE „Urządzenie w trybie transakcji"
	TR_NO_MEM: 2052,
	TR_END_PAYMENT: 2054, // „Formy płatności nie pokrywają kwoty do zapłaty lub reszty"
	TR_BAD_STATE: 2060, // ERR_TR_BAD_STATE „Błędny stan transakcji"
	PF_OVR: 1951, // ERR_TR_PF_OVR „Wpłata formą płatności przekracza max. wpłatę"
	PF_SUM_OVR: 1952, // ERR_TR_PF_SUM_OVR
	PAYMENT_OVR: 1953, // ERR_PAYMENT_OVR „Formy płatności pokrywają już do zapłaty"
	CHANGE_OVR: 1954, // ERR_TR_CHANGE_OVR „Wpłata reszty przekracza max. wpłatę"
	PF_REST_TOO_BIG: 1961, // „Wpłata reszty zbyt duża"
	PF_ZERO: 1962, // „Wpłata formą płatności wartości 0"
	CHANGE_EXIST: 2094, // ERR_TR_CHANGE_EXIST „Występuje forma płatności jako reszta"
	PF_TYPE: 2705, // ERR_PF_TYPE „Błędny identyfikator typu formy płatności"
	ENDPAYMENT_VERIFY: 2808, // „Błąd weryfikacji wartości wpłaconych form płatności"
	ENDCHANGE_VERIFY: 2809, // „Błąd weryfikacji wartości reszt"
	PAR: 2063, // ERR_PAR „Błąd parametru"
	EMPTY_TXT: 2056,
	TR_TOT_OVR: 1957,
	TR_EMPTY: 1992, // ERR_TR_EMPTY „Brak pozycji na paragonie"
	LNTOT_VERIFY: 2802, // „Błąd weryfikacji wartości linii sprzedaży"
	ENDTOT_VERIFY: 2805, // „Błąd weryfikacji wartości fiskalnej" (trend: to ≠ suma)
	EC_DOC_TYPE: 2917 // ERR_EC_DOC_TYPE „Błędny typ dokumentu"
} as const;

/** Kody `pr` rozkazu sprn (s. 384): 0 brak błędu, reszta — stany mechanizmu. */
export const MECHANISM_CODES: Record<number, string> = {
	0: 'brak błędu',
	1: 'podniesiona dźwignia / otwarta pokrywa',
	2: 'brak dostępu do mechanizmu',
	3: 'podniesiona pokrywa',
	5: 'brak papieru – oryginał',
	6: 'nieodpowiednia temperatura lub zasilanie',
	7: 'chwilowy zanik zasilania',
	8: 'błąd obcinacza',
	9: 'błąd zasilacza',
	10: 'podniesiona pokrywa przy obcinaniu'
};

export type Faults = {
	mechanism: number;
	refuseCommand: string;
	refuseCode: number;
	delaySeconds: number;
	silentAfterTrend: boolean;
	dropAfterTrend: boolean;
	badCrc: 'off' | 'all' | 'trend';
	offline: boolean;
} & EdocFaults &
	PosnetEdocFaults;

export const NO_FAULTS: Faults = {
	mechanism: 0,
	refuseCommand: '',
	refuseCode: 50,
	delaySeconds: 0,
	silentAfterTrend: false,
	dropAfterTrend: false,
	badCrc: 'off',
	offline: false,
	...NO_EDOC_FAULTS,
	...POSNET_EDOC_DEFAULTS
};

const POSNET_CONTROLS: Control[] = [
	{
		key: 'mechanism',
		label: 'Mechanizm (sprn) — druk odmawia, gdy ≠ brak błędu',
		type: 'select',
		group: 'fault',
		numeric: true,
		options: Object.entries(MECHANISM_CODES).map(([code, label]) => [code, `${code} — ${label}`])
	},
	{ key: 'refuseCommand', label: 'Odmów rozkazu', type: 'text', group: 'fault', placeholder: 'np. trend' },
	{ key: 'refuseCode', label: 'Kodem', type: 'number', group: 'fault', min: 1, max: 9999 },
	{ key: 'delaySeconds', label: 'Opóźnienie [s]', type: 'number', group: 'fault', min: 0, max: 120, step: 0.5 },
	{ key: 'silentAfterTrend', label: 'Cisza po trend (paragon wydrukowany, brak odpowiedzi)', type: 'checkbox', group: 'fault' },
	{ key: 'dropAfterTrend', label: 'Zerwanie połączenia po trend', type: 'checkbox', group: 'fault' },
	{ key: 'offline', label: 'Nie mówi Online (cisza na każdą ramkę i OPS)', type: 'checkbox', group: 'fault' },
	{
		key: 'badCrc',
		label: 'Zły CRC w odpowiedzi',
		type: 'select',
		group: 'fault',
		options: [
			['off', 'wyłączony'],
			['all', 'każda odpowiedź'],
			['trend', 'tylko odpowiedź na trend']
		]
	},
	...EDOC_CONTROLS,
	...POSNET_EDOC_CONTROLS
];

/** [settleHa] — rekord bufora, którego wysyłka kończy się z tą odpowiedzią (po `delayMs` serwer woła `finishSend`). */
export type Reply = { frame: Uint8Array | null; delayMs: number; close: boolean; settleHa?: number };

type Line = { name: string; slot: number; price: number; qty: number; total: number };
/** Forma płatności z `trpayment` (s. 314); `change` = flaga `re` (wypłata reszty). */
type Payment = { ty: number; wa: number; na: string; change: boolean };
type Tx = { lines: Line[]; payments: Payment[] };
type DailyEntry = { no: number; date: string; from: string; to: string; totals: Totals };

// Bufor `rpt` (s. 93): 32 odpowiedzi i 1 KiB; wielkość liczona długością ramki,
// bo wewnętrznej reprezentacji urządzenia specyfikacja nie podaje.
const RPT_COUNT = 32;
const RPT_BYTES = 1024;
const MAX_LINES = 500; // trinit, uwaga 1 (s. 275)
// wybór: s. 441+ nazywa błędy „max. wpłata", ale limitu nie podaje; bierzemy ten sam co dla sumy paragonu.
const MAX_PAYMENT = 9_999_999_999;
// Typy z `trpayment` (s. 314); 1 (waluta) odpada — uwaga 1 tamże. Z wydruku (s. 315) pochodzą tylko
// „GOTÓWKA" i „KARTA", pozostałe nazwy to wybór emulatora.
const PAYMENT_LABELS: Record<number, string> = {
	0: 'GOTÓWKA',
	2: 'KARTA',
	3: 'CZEK',
	4: 'BON',
	5: 'KREDYT',
	6: 'INNA',
	7: 'VOUCHER',
	8: 'PRZELEW'
};


type Ok = Extract<Parsed, { ok: true }>;
type Exec = (p: Ok, now: Date) => string[] | Uint8Array;

export class Printer implements Device {
	readonly id = 'posnet';
	readonly title = 'POSNET Online';
	faults: Faults = { ...NO_FAULTS };
	private log_: Journal;
	private tape_ = new Tape();
	vat: number[] = [];
	tx: Tx | null = null;
	totals: Totals = emptyTotals();
	periodStart = '';
	dailyReports: DailyEntry[] = [];
	dailyCounter = 0;
	docSeq = 0;
	lastDocByType = new Map<number, number>();
	lastDocSeq = 0;
	lastDailyWasZero = false;
	startedAt = '';
	/** E-dokument (eParagon): usługa, bufor i rekordy — src/posnet/edoc.ts. Pole przed `commands`, które je czyta. */
	readonly edoc: Edoc = new Edoc({
		now: () => this.now(),
		faults: () => this.faults,
		tape: this.tape_,
		inTransaction: () => this.tx !== null,
		lastDocSeq: () => this.lastDocSeq,
		lastReceiptSeq: () => this.lastDocByType.get(0) ?? 0,
		timeScale: () => this.edocTimeScale
	});
	/** Skala czasu oczekiwania na wysyłkę e-dokumentu (`--time-scale`, testy); nie dotyczy pozostałych opóźnień awarii. */
	edocTimeScale = 1;
	/** Czas [ms], o który ostatni `trend` z deklaracją IDZ opóźnia odpowiedź (oczekiwanie na serwer e-dokumentu, s. 15 i 330). */
	private edocDelayMs = 0;
	/** Rekord, którego wysyłka kończy się odpowiedzią na ostatni `trend` (po opóźnieniu) — `Reply.settleHa`. */
	private edocSettleHa: number | undefined;
	private replies: { token: string; frame: Uint8Array }[] = [];

	constructor(
		private now: () => Date = () => new Date(),
		public info: { host: string; port: number } = { host: '127.0.0.1', port: 0 }
	) {
		this.log_ = new Journal(now);
		this.reset();
	}

	get journal(): JournalEntry[] {
		return this.log_.entries;
	}

	get tape(): TapeDoc[] {
		return this.tape_.docs;
	}

	/** Stan kasy jak po fabrycznym starcie; awarie i dziennik zostają. */
	reset() {
		this.vat = defaultVat();
		this.tx = null;
		this.totals = emptyTotals();
		this.dailyReports = [];
		this.dailyCounter = 0;
		this.docSeq = 0;
		this.lastDocByType = new Map();
		this.lastDocSeq = 0;
		this.lastDailyWasZero = false;
		this.tape_.clear();
		this.edoc.reset();
		this.replies = [];
		this.startedAt = fmtDateTime(this.now());
		this.periodStart = this.startedAt;
		this.log(0, 'info', 'Stan kasy zresetowany.');
	}

	log(conn: number, kind: JournalEntry['kind'], text: string) {
		this.log_.log(conn, kind, text);
	}

	/** Ustawia stawki z pól strony: liczba 0–99,99, `zw` (zwolniona) albo puste/`-` (nieaktywna). */
	setVat(inputs: string[]) {
		this.vat = parseVatInputs(inputs); // wszystkie nieaktywne odrzuca też vatset (s. 19)
		this.log(0, 'info', `Stawki zmienione: ${this.vat.map((v, i) => `${LETTERS[i]}=${vatLabel(v)}`).join(' ')}`);
	}

	setFaults(input: Partial<Faults>) {
		const next = { ...this.faults, ...input };
		if (!(next.mechanism in MECHANISM_CODES)) throw new Error('Nieznany kod mechanizmu (sprn, s. 384).');
		if (!/^!?[a-z0-9]{0,32}$/.test(next.refuseCommand)) throw new Error('Nazwa rozkazu: małe litery i cyfry.');
		if (!Number.isInteger(next.refuseCode) || next.refuseCode < 1 || next.refuseCode > 9999) {
			throw new Error('Kod odmowy: liczba całkowita 1–9999.');
		}
		if (!(next.delaySeconds >= 0 && next.delaySeconds <= 120)) throw new Error('Opóźnienie: 0–120 s.');
		if (!['off', 'all', 'trend'].includes(next.badCrc)) throw new Error('Zły CRC: off, all albo trend.');
		if (!(next.edocSendDelaySeconds >= 0 && next.edocSendDelaySeconds <= 120)) throw new Error('Oczekiwanie na serwer e-paragonu: 0–120 s.');
		if (![0, 4251, 4252, 4253, 4254].includes(next.edocTrendError)) throw new Error('Błąd trend e-paragonu: 0 albo 4251–4254.');
		if (!['after', 'before'].includes(next.edocTrendErrorWhen)) throw new Error('Błąd trend e-paragonu: after albo before.');
		if (!['digits', 'TN', 'YN', 'lower'].includes(next.edocBoolFormat)) throw new Error('Postać BOOL: digits, TN, YN albo lower.');
		this.faults = {
			mechanism: next.mechanism,
			refuseCommand: next.refuseCommand,
			refuseCode: next.refuseCode,
			delaySeconds: next.delaySeconds,
			silentAfterTrend: !!next.silentAfterTrend,
			dropAfterTrend: !!next.dropAfterTrend,
			badCrc: next.badCrc,
			offline: !!next.offline,
			...edocFaultsOf(next),
			edocSendDelaySeconds: next.edocSendDelaySeconds,
			edocTrendError: next.edocTrendError,
			edocTrendErrorWhen: next.edocTrendErrorWhen,
			edocBoolFormat: next.edocBoolFormat
		};
		this.log(0, 'info', `Awarie: ${JSON.stringify(this.faults)}`);
	}

	snapshot() {
		return {
			info: this.info,
			startedAt: this.startedAt,
			vat: this.vat.map(vatLabel),
			faults: this.faults,
			mechanismCodes: MECHANISM_CODES,
			transaction: this.tx
				? { lines: this.tx.lines.length, total: this.tx.lines.reduce((s, l) => s + l.total, 0) }
				: null,
			edoc: { on: this.edoc.on, ...this.edoc.counts() },
			counters: {
				receipts: this.totals.receipts,
				cancelled: this.totals.cancelledCount,
				dailyReports: this.dailyCounter,
				documents: this.docSeq
			},
			tape: [...this.tape].reverse(),
			journal: [...this.journal].reverse()
		};
	}

	// ─── Strona (core/web.ts) ───────────────────────────────────────────────

	view(): DeviceView {
		const s = this.snapshot();
		const c = s.counters;
		return {
			id: this.id,
			title: this.title,
			endpoint: `${this.info.host}:${this.info.port}`,
			startedAt: this.startedAt,
			counters:
				`Paragony: ${c.receipts} · anulowane: ${c.cancelled} · raporty dobowe: ${c.dailyReports}` +
				` · dokumenty w pamięci chronionej: ${c.documents}` +
				` · e-dokumenty: usługa ${s.edoc.on ? 'włączona' : 'wyłączona'}, wysłane ${s.edoc.ok}, do ponowienia ${s.edoc.fi}, niewysłane ${s.edoc.ft}, zarezerwowane ${s.edoc.re}` +
				(s.transaction ? ` · OTWARTA TRANSAKCJA (${s.transaction.lines} poz.)` : ''),
			vat: s.vat,
			controls: POSNET_CONTROLS,
			values: { ...this.faults, edocRetry: false },
			faultDefaults: { ...NO_FAULTS, edocRetry: false },
			resetHint:
				'Reset czyści taśmę, liczniki, raporty i transakcję, przywraca stawki A 23 / B 8 / C 5 / D 0 / G zw. Awarie i dziennik zostają.',
			keys: [],
			prompt: null,
			tape: s.tape,
			journal: s.journal
		};
	}

	/** Pola z formularza strony; typy sprawdza `pickTyped`, wartości `setFaults`. */
	applySettings(body: Record<string, unknown>) {
		const { edocRetry, ...faults } = pickTyped<Faults & { edocRetry: boolean }>(body, {
				mechanism: 'number',
				refuseCommand: 'string',
				refuseCode: 'number',
				delaySeconds: 'number',
				silentAfterTrend: 'boolean',
				dropAfterTrend: 'boolean',
				badCrc: 'string',
				offline: 'boolean',
				...EDOC_FAULT_TYPES,
				...POSNET_EDOC_FAULT_TYPES
			});
		this.setFaults(faults);
		if (edocRetry) this.retryEdocuments();
	}

	/** Ponawia wysyłkę rekordów bufora e-dokumentów o stanie 2 (strona, test); zwraca liczbę zmienionych. */
	retryEdocuments(): number {
		const n = this.edoc.retry(this.now());
		this.log(0, 'info', `E-dokumenty: ponowiono wysyłkę, zmienionych rekordów ${n}.`);
		return n;
	}

	press(): void {
		throw new Error('POSNET w emulacji nie ma klawiatury.');
	}

	/** Odpowiedź na `trend` z oczekiwaniem właśnie poszła: wysyłka tego rekordu ma wynik (`Reply.settleHa`). */
	finishSend(ha: number) {
		this.edoc.settle(this.now(), ha);
	}

	/** Obsługuje zawartość jednej ramki (bajty między STX i ETX) z połączenia [conn]. */
	handle(content: Uint8Array, conn: number): Reply {
		this.log(conn, 'rx', showBytes(content));
		if (this.faults.offline) {
			this.log(conn, 'info', 'Awaria „nie mówi Online": brak odpowiedzi.');
			return { frame: null, delayMs: 0, close: false };
		}

		// wysyłki e-dokumentów, których czas minął, kończą się przed każdym poleceniem (edocSendDelaySeconds)
		this.edoc.settle(this.now());
		this.edocDelayMs = 0;
		this.edocSettleHa = undefined;
		const parsed = parseFrame(content);
		let id = 'ERR';
		const token = parsed.token;
		let frame: Uint8Array;
		let trendExecuted = false;
		if (!parsed.ok) {
			frame = errFrame(parsed.token, parsed.code, parsed.id);
		} else {
			id = parsed.id;
			const command = this.commands[id];
			if (!command) {
				frame = errFrame(token, PROTO.CMD_UNKNOWN, id);
			} else if (this.faults.refuseCommand === id) {
				this.log(conn, 'info', `Awaria: odmowa ${id} kodem ${this.faults.refuseCode}.`);
				frame = refusalFrame(id, token, this.faults.refuseCode);
			} else {
				const unknown = parsed.order.filter((n) => !command.params.includes(n));
				if (unknown.length) this.log(conn, 'info', `Pola nieobsługiwane przez ${id}: ${unknown.join(', ')}.`);
				try {
					const result = command.run(parsed, this.now());
					frame = result instanceof Uint8Array ? result : okFrame(id, token, result);
					trendExecuted = id === 'trend';
				} catch (e) {
					if (e instanceof FieldError) frame = errFrame(token, e.code, id, e.fd);
					else if (e instanceof Refuse) frame = refusalFrame(id, token, e.code);
					else throw e;
				}
			}
		}
		if (token && id !== 'rpt') this.remember(token, frame);

		const f = this.faults;
		const delayMs = f.delaySeconds * 1000 + this.edocDelayMs;
		if (trendExecuted && f.dropAfterTrend) {
			this.log(conn, 'info', 'Awaria: zerwanie połączenia po trend (paragon wydrukowany).');
			return { frame: null, delayMs: 0, close: true };
		}
		if (trendExecuted && f.silentAfterTrend) {
			this.log(conn, 'info', 'Awaria: cisza po trend (paragon wydrukowany, brak odpowiedzi).');
			return { frame: null, delayMs: 0, close: false };
		}
		const out = f.badCrc === 'all' || (f.badCrc === 'trend' && id === 'trend') ? corruptCrc(frame) : frame;
		this.log(conn, 'tx', `${delayMs ? `[+${f.delaySeconds} s] ` : ''}${showBytes(out)}${out === frame ? '' : '   (zły CRC — awaria)'}`);
		return { frame: out, delayMs, close: false, settleHa: this.edocSettleHa };
	}

	private remember(token: string, frame: Uint8Array) {
		this.replies = this.replies.filter((r) => r.token !== token);
		this.replies.push({ token, frame });
		let bytes = this.replies.reduce((s, r) => s + r.frame.length, 0);
		while (this.replies.length > RPT_COUNT || (bytes > RPT_BYTES && this.replies.length > 1)) {
			bytes -= this.replies.shift()!.frame.length;
		}
	}

	// ─── Rozkazy ────────────────────────────────────────────────────────────

	private commands: Record<string, { params: string[]; run: Exec }> = {
		// s. 21: siedem stawek, przecinek dziesiętny, 100,00 zwolniona, 101,00 nieaktywna.
		vatget: {
			params: [],
			run: () => this.vat.map((v, i) => `v${LETTERS[i].toLowerCase()}${rateText(v)}`)
		},
		// s. 275: bm — tryb blokowy, domyślnie on-line.
		trinit: {
			params: ['bm'],
			run: (p) => {
				if (p.params.has('bm')) parseBool(p.params.get('bm')!, 'bm');
				if (this.tx) throw new Refuse(E.TRNS_MODE); // wybór: transakcja już otwarta
				if (this.vat.every((v) => v === INACTIVE)) throw new Refuse(E.NO_VAT);
				this.tx = { lines: [], payments: [] };
				return [];
			}
		},
		// s. 295
		trline: {
			params: ['na', 'vt', 'pr', 'st', 'wa', 'il', 'op', 'jm', 'rd', 'rn', 'rp', 'rw', 'np', 'nc'],
			run: (p) => this.trline(p)
		},
		// s. 314–316, 320: tylko w otwartej transakcji; trpaymentcurr (waluty) poza emulacją.
		trpayment: { params: ['ty', 'wa', 'na', 're'], run: (p) => this.trpayment(p) },
		trpaymentdelete: { params: ['ty', 'wa', 'na', 're'], run: (p) => this.trpaymentdelete(p) },
		trpaymentcanc: {
			params: [],
			run: () => {
				if (!this.tx) throw new Refuse(E.NO_TRNS_MODE);
				this.tx.payments = [];
				return [];
			}
		},
		// s. 325
		trend: { params: ['to', 'op', 'om', 'fp', 're', 'fe'], run: (p, now) => this.trend(p, now) },
		// s. 326: trcancel to synonim; s. 327: hardprncancel — to samo dla jednego interfejsu.
		prncancel: { params: [], run: (_p, now) => this.cancel(now) },
		trcancel: { params: [], run: (_p, now) => this.cancel(now) },
		hardprncancel: { params: [], run: (_p, now) => this.cancel(now) },
		// s. 100
		eclastdocnoget: {
			params: ['ty'],
			run: (p) => {
				const ty = p.params.get('ty');
				if (ty === undefined) return [`di${this.lastDocSeq}`];
				const n = parseNum(ty, 'ty');
				if (!Number.isInteger(n) || n < 0 || n > 13) throw new Refuse(E.EC_DOC_TYPE);
				return [`di${this.lastDocByType.get(n) ?? 0}`];
			}
		},
		// s. 93: odpowiedź na rozkaz o tokenie równym tokenowi `rpt`.
		rpt: {
			params: [],
			run: (p) => {
				if (!p.token) throw new FieldError(PROTO.TOKEN_INVALID, ''); // rpt bez tokenu nie ma czego powtórzyć
				const hit = this.replies.find((r) => r.token === p.token);
				return hit ? hit.frame : errFrame(p.token, PROTO.TOKEN_NOT_FOUND, 'rpt');
			}
		},
		// s. 211
		dailyrep: { params: ['da', 'up'], run: (p, now) => this.dailyrep(p, now) },
		// s. 216
		monthlyrep: { params: ['da', 'su'], run: (p, now) => this.monthlyrep(p, now) },
		// s. 221, s. 222 — oba rozkazy są rozkazami POSNET w tej specyfikacji.
		hardwarecfgrep: { params: [], run: (_p, now) => this.configReport('RAPORT KONFIGURACJI', now) },
		commcfgrep: { params: [], run: (_p, now) => this.configReport('RAPORT KONFIGURACJI WEJŚCIA/WYJŚCIA', now) },
		// s. 228: raport konfiguracji eDokumentu (niefiskalny wydruk).
		eparagonrep: { params: [], run: (_p, now) => this.edocReport(now) },
		...this.edoc.commands(),
		// s. 384: `!` przed identyfikatorem to tryb asynchroniczny (s. 15), parser go zdejmuje.
		sprn: { params: [], run: () => [`pr${this.faults.mechanism}`] },
		// s. 385: ds 0 gotowość / 3 błąd; tl 1 = transakcja zajęta przez PC1.
		sdev: {
			params: [],
			run: () => [
				`ds${this.faults.mechanism ? 3 : 0}`,
				'cp1',
				`qe1`,
				`pe${this.faults.mechanism === 5 ? 1 : 0}`,
				`tl${this.tx ? 1 : 0}`
			]
		}
	};

	private requireMechanism() {
		// wybór: PDF nie podaje odpowiedzi kasy na druk przy błędzie mechanizmu (tabela błędów
		// nie ma „brak papieru"), stan opisuje `sprn` (s. 384); druk odmawia ogólnym ERR_UNKN.
		if (this.faults.mechanism) throw new Refuse(E.UNKN);
	}

	private trline(p: Ok): string[] {
		const need = (n: string) => {
			const v = p.params.get(n);
			if (v === undefined) throw new FieldError(PROTO.MANDATORY_FIELDS, n);
			return v;
		};
		const name = need('na');
		const vt = parseNum(need('vt'), 'vt');
		const pr = parseAmount(need('pr'), 'pr');
		if (name.length > 80) throw new FieldError(PROTO.DATA_LENGTH, 'na'); // s. 295: do 80 znaków
		if (name.trim() === '') throw new Refuse(E.EMPTY_TXT);
		const qty = p.params.has('il') ? parseNum(p.params.get('il')!, 'il') : 1;
		const wa = p.params.has('wa') ? parseAmount(p.params.get('wa')!, 'wa') : null;
		if (p.params.has('st') && parseBool(p.params.get('st')!, 'st')) throw new Refuse(E.PAR);
		if (p.params.has('rp') || p.params.has('rw')) throw new Refuse(E.PAR); // rabaty: poza emulacją
		if (pr > 499_999_999_999) throw new FieldError(PROTO.DATA_CONVERSION, 'pr');
		if (qty > 9_999_999_999) throw new FieldError(PROTO.DATA_CONVERSION, 'il');
		if (!this.tx) throw new Refuse(E.NO_TRNS_MODE); // wybór: PDF nie nazywa błędu trline bez trinit
		if (!Number.isInteger(vt) || vt < 0 || vt >= SLOTS || this.vat[vt] === INACTIVE) throw new Refuse(E.TR_FLD_VAT);
		if (pr === 0) throw new Refuse(E.TR_FLD_PRICE);
		if (qty <= 0) throw new Refuse(E.TR_FLD_QUANT);
		const exact = pr * qty;
		if (wa !== null) {
			if (wa === 0) throw new Refuse(E.TR_FLD_TOTAL_ZERO);
			if (wa > 9_999_999_999) throw new Refuse(E.TR_FLD_TOTAL);
			// Zaokrąglenia kasy PDF nie opisuje: przyjmujemy każdą z dwóch sąsiednich wartości.
			if (Math.abs(wa - exact) > 0.5 + 1e-9) throw new Refuse(E.LNTOT_VERIFY);
		}
		const total = wa ?? Math.round(exact);
		if (this.tx.lines.length >= MAX_LINES) throw new Refuse(E.TR_NO_MEM);
		if (this.tx.lines.reduce((s, l) => s + l.total, total) > 9_999_999_999) throw new Refuse(E.TR_TOT_OVR);
		this.tx.lines.push({ name, slot: vt, price: pr, qty, total });
		return [];
	}

	/** Transakcja, w której wolno przesyłać formy płatności: otwarta i z co najmniej jedną linią. */
	private paymentTx(): Tx {
		if (!this.tx) throw new Refuse(E.NO_TRNS_MODE);
		// wybór: PDF nie podaje stanu, w którym trpayment jest dozwolony; formy płatności bez
		// pozycji nie mają czego pokrywać, więc pusta transakcja to „błędny stan transakcji".
		if (this.tx.lines.length === 0) throw new Refuse(E.TR_BAD_STATE);
		return this.tx;
	}

	/** Pola `ty`/`wa`/`na`/`re` wspólne dla trpayment i trpaymentdelete (s. 314, 316). */
	private paymentFields(p: Ok): Payment {
		const need = (n: string) => {
			const v = p.params.get(n);
			if (v === undefined) throw new FieldError(PROTO.MANDATORY_FIELDS, n);
			return v;
		};
		const ty = parseNum(need('ty'), 'ty');
		const wa = parseAmount(need('wa'), 'wa');
		const na = p.params.get('na') ?? '';
		if (na.length > 25) throw new FieldError(PROTO.DATA_LENGTH, 'na'); // s. 314: do 25 znaków
		const change = p.params.has('re') ? parseBool(p.params.get('re')!, 're') : false;
		if (!(ty in PAYMENT_LABELS)) throw new Refuse(E.PF_TYPE); // waluta (1) też: uwaga 1
		return { ty, wa, na, change };
	}

	private trpayment(p: Ok): string[] {
		const pay = this.paymentFields(p);
		const tx = this.paymentTx();
		if (pay.wa === 0) throw new Refuse(E.PF_ZERO);
		const { paid, change } = settle(tx.payments);
		const due = tx.lines.reduce((s, l) => s + l.total, 0);
		if (pay.change) {
			// wybór: kolejność przesyłania PDF nie określa; przykład (s. 314) daje reszty po wpłacie,
			// więc reszta większa od dotychczasowych wpłat to „zbyt duża", a druga reszta — „występuje jako reszta".
			if (change > 0) throw new Refuse(E.CHANGE_EXIST);
			if (pay.wa > MAX_PAYMENT) throw new Refuse(E.CHANGE_OVR);
			if (pay.wa > paid) throw new Refuse(E.PF_REST_TOO_BIG);
		} else {
			if (pay.wa > MAX_PAYMENT) throw new Refuse(E.PF_OVR);
			if (paid - change >= due) throw new Refuse(E.PAYMENT_OVR);
			if (paid + pay.wa > MAX_PAYMENT) throw new Refuse(E.PF_SUM_OVR);
		}
		tx.payments.push(pay);
		return [];
	}

	private trpaymentdelete(p: Ok): string[] {
		const pay = this.paymentFields(p);
		const tx = this.paymentTx();
		// wybór: PDF nie mówi, co po usunięciu formy, której nie przesłano; to „błąd parametru".
		const i = tx.payments.findIndex((x) => x.ty === pay.ty && x.wa === pay.wa && x.na === pay.na && x.change === pay.change);
		if (i < 0) throw new Refuse(E.PAR);
		tx.payments.splice(i, 1);
		return [];
	}

	private trend(p: Ok, now: Date): string[] {
		const amount = (n: string) => (p.params.has(n) ? parseAmount(p.params.get(n)!, n) : null);
		const to = amount('to');
		const fp = amount('fp');
		amount('op');
		amount('om');
		const re = amount('re');
		if (p.params.has('fe')) parseBool(p.params.get('fe')!, 'fe');
		if (!this.tx) throw new Refuse(E.NO_TRNS_MODE);
		if (this.tx.lines.length === 0) throw new Refuse(E.TR_EMPTY);
		const sum = this.tx.lines.reduce((s, l) => s + l.total, 0);
		if (to !== null && to !== sum) throw new Refuse(E.ENDTOT_VERIFY); // s. 325, uwaga 1
		const { paid, change } = settle(this.tx.payments);
		let autoChange = 0;
		if (this.tx.payments.length) {
			if (fp !== null && fp !== paid) throw new Refuse(E.ENDPAYMENT_VERIFY); // s. 325, uwaga 2
			if (re !== null && re !== change) throw new Refuse(E.ENDCHANGE_VERIFY); // s. 325, uwaga 2
			if (paid < sum) throw new Refuse(E.TR_END_PAYMENT); // uwaga 3
			if (change > 0 && paid - change !== sum) {
				// uwaga 4: FORMY − RESZTA = DO_ZAPŁATY; za duża reszta zostawia należność niepokrytą.
				throw new Refuse(paid - change < sum ? E.TR_END_PAYMENT : E.ENDCHANGE_VERIFY);
			}
			if (change === 0) autoChange = paid - sum; // uwaga 5
		} else if (fp !== null && fp < sum) {
			throw new Refuse(E.TR_END_PAYMENT); // uwaga 3, bez trpayment: jak dotąd
		}
		this.requireMechanism();
		// Błąd 4251–4254 PRZED wydrukiem (`edocTrendError`): nic nie wyszło, transakcja i deklaracja IDZ zostają otwarte.
		const edocError = this.edoc.trendError();
		if (edocError?.when === 'before') {
			this.edocDelayMs = this.edoc.sendDelay(this.edoc.planDeclared()!) * 1000;
			throw new Refuse(edocError.code);
		}

		const lines = this.tx.lines;
		const gross = Array<number>(SLOTS).fill(0);
		for (const l of lines) gross[l.slot] += l.total;
		const tax = gross.map((g, i) => this.taxOf(g, i));
		for (let i = 0; i < SLOTS; i++) {
			this.totals.gross[i] += gross[i];
			this.totals.tax[i] += tax[i];
		}
		this.totals.receipts += 1;
		const seq = this.nextDoc(0);
		// s. 334: deklaracja `eparagonidznext` dotyczy tego paragonu; od wyniku wysyłki zależy papier.
		const declared = this.edoc.planDeclared();
		// Błąd 4251–4254 PO wydruku: paragon wyszedł na papierze i jest w pamięci, e-dokument nie; polecenie odpowiada błędem.
		const plan = declared && edocError ? this.edoc.planFailed(declared.rec, edocError.code) : declared;
		if (plan) this.edocDelayMs = this.edoc.sendDelay(plan) * 1000;
		const body = [
			...this.header(seq, 'PARAGON'),
			...lines.map((l) => {
				const qty = Number.isInteger(l.qty) ? String(l.qty) : String(l.qty).replace('.', ',');
				return lr(l.name, `${qty} x${money(l.price)} ${money(l.total)}${LETTERS[l.slot]}`);
			}),
			DIVIDER,
			...gross.flatMap((g, i) => (g ? [lr(this.saleLabel(i, ''), money(g))] : [])),
			...gross.flatMap((g, i) => (g && this.vat[i] < EXEMPT ? [lr(`PTU ${LETTERS[i]} ${rateText(this.vat[i])} %`, money(tax[i]))] : [])),
			lr('SUMA PTU', money(tax.reduce((s, t) => s + t, 0))),
			lr('SUMA PLN', money(sum)),
			DIVIDER,
			'ROZLICZENIE PŁATNOŚCI',
			...settlementLines(this.tx.payments, sum, autoChange),
			...this.footer(String(this.totals.receipts).padStart(5, '0'), now)
		];
		if (!plan || plan.paper) this.print(seq, 'receipt', now, body);
		if (plan) {
			this.edoc.register(plan, seq, now, body);
			if (plan.rec.settle) this.edocSettleHa = plan.rec.ha;
		}
		else this.edoc.remember(seq, body);
		this.tx = null;
		if (plan?.error) throw new Refuse(plan.error);
		return [];
	}

	/**
	 * s. 228: raport konfiguracji eDokumentu. Wiersze „Konfiguracja” i „Nowe/Zaległe/Czas ważności” z przykładu
	 * nie mają opisu składni; wybór: status, adres i flagi pisane wprost, harmonogram z wartościami przykładu
	 * (`eparagonscheduleset` nie jest emulowany), jeden wiersz na rekord bufora: `#hd IDZ data`.
	 */
	private edocReport(now: Date): string[] {
		this.requireMechanism();
		const c = this.edoc.config;
		const seq = this.nextDoc(5);
		const flag = (v: boolean) => (v ? 'T' : 'N');
		this.print(seq, 'config', now, [
			...this.header(seq, 'RAPORT E-PARAGONU — EMULACJA'),
			lr('Usługa', this.edoc.on ? 'aktywna' : 'nieaktywna'),
			center('SERWER DOMYŚLNY'),
			`Adres: ${c.ad || 'brak'}`,
			`Ustawienia: ct=${c.ct} gi=${flag(c.gi)} ft=${flag(c.ft)} td=${flag(c.td)} hd=${flag(c.hd)} ex=${flag(c.ex)} gb=${flag(c.gb)} ts=${c.ts} tt=${c.tt}`,
			// wybór: harmonogram ponowień (s. 342–343) nie jest emulowany — raport tylko to zaznacza.
			lr('Harmonogram ponowień', 'nieemulowany'),
			DIVIDER,
			center('BUFOR REKORDÓW'),
			lr('Zajęte miejsca', `${this.edoc.buffer.length}/${EDOC_BUFFER}`),
			lr('Nadpisywanie najstarszych', this.edoc.override ? 'TAK' : 'NIE'),
			...this.edoc.buffer.map((r) => lr(`#${r.ha} ${r.id}`, r.rd.slice(0, 16).replace('T', ' '))),
			...this.footer('', now)
		]);
		return [];
	}

	private cancel(now: Date): string[] {
		const tx = this.tx;
		this.tx = null;
		if (tx && tx.lines.length) {
			// s. 326: anulowanie po pozycjach drukuje paragon z napisem „TRANSAKCJA ANULOWANA".
			const sum = tx.lines.reduce((s, l) => s + l.total, 0);
			this.totals.cancelledCount += 1;
			this.totals.cancelledSum += sum;
			const seq = this.nextDoc(1);
			this.print(seq, 'cancelled', now, [
				...this.header(seq, 'PARAGON'),
				...tx.lines.map((l) => lr(l.name, `${l.qty} x${money(l.price)} ${money(l.total)}${LETTERS[l.slot]}`)),
				center('TRANSAKCJA ANULOWANA'),
				...this.footer('', now)
			]);
		}
		// wybór: prncancel bez otwartej transakcji kończy się zwykłym potwierdzeniem (PDF milczy).
		return [];
	}

	private dailyrep(p: Ok, now: Date): string[] {
		if (p.params.has('da') && parseDate(p.params.get('da')!, 'da') === null) throw new Refuse(E.RTC_BAD_FORMAT);
		if (p.params.has('up')) parseBool(p.params.get('up')!, 'up');
		// Zgodność `da` z zegarem kasy PDF każe sprawdzać (s. 211), ale nie podaje tolerancji
		// ani numeru błędu — emulator sprawdza tylko format i istnienie daty.
		if (this.tx) throw new Refuse(E.TRNS_MODE); // wybór
		const zero = this.totals.receipts === 0;
		if (zero && this.lastDailyWasZero) throw new Refuse(E.RD_ZERO); // s. 211, uwaga 1
		this.requireMechanism();

		const no = ++this.dailyCounter;
		const seq = this.nextDoc(4);
		const entry: DailyEntry = { no, date: fmtDate(now), from: this.periodStart, to: fmtDateTime(now), totals: this.totals };
		this.dailyReports.push(entry);
		this.print(seq, 'daily', now, [
			...this.header(seq, 'RAPORT FISKALNY'),
			center(`DOBOWY NR ${no}`),
			lr(`OD:${entry.from}`, `DO:${entry.to}`),
			DIVIDER,
			...this.salesBlock(entry.totals),
			DIVIDER,
			lr('WALUTA EWIDENCYJNA', 'PLN'),
			DIVIDER,
			...receiptCounters(entry.totals),
			...this.footer('', now)
		]);
		this.totals = emptyTotals();
		this.periodStart = fmtDateTime(now);
		this.lastDailyWasZero = zero;
		return [];
	}

	private monthlyrep(p: Ok, now: Date): string[] {
		const da = p.params.get('da');
		if (da === undefined) throw new FieldError(PROTO.MANDATORY_FIELDS, 'da');
		const date = parseDate(da, 'da');
		const summary = p.params.has('su') ? parseBool(p.params.get('su')!, 'su') : false; // domyślnie pełny
		if (date === null) throw new Refuse(E.RTC_BAD_FORMAT);
		this.requireMechanism();

		const month = date.slice(0, 7); // dzień jest ignorowany (s. 216)
		const reports = this.dailyReports.filter((r) => r.date.startsWith(month));
		const sum = emptyTotals();
		for (const r of reports) addTotals(sum, r.totals);
		const seq = this.nextDoc(null); // okresowy nie ma typu w eclastdocnoget (s. 100) — tylko numer globalny
		const detail = summary
			? []
			: reports.flatMap((r) => [
					lr('RAPORT FISKALNY DOBOWY', String(r.no)),
					lr(`OD:${r.from}`, `DO:${r.to}`),
					DIVIDER,
					...this.salesBlock(r.totals),
					DIVIDER
				]);
		this.print(seq, 'monthly', now, [
			...this.header(seq, 'RAPORT FISKALNY'),
			center('OKRESOWY'),
			lr('FISKALIZACJA:', this.startedAt),
			DIVIDER,
			lr(`OD ${month}-01`, `DO ${month}-${pad2(lastDayOfMonth(month))}`),
			lr('OD RAPORTU', reports.length ? `${reports[0].no} DO RAPORTU ${reports[reports.length - 1].no}` : '- (brak)'),
			DIVIDER,
			...detail,
			center('PODSUMOWANIE'),
			DIVIDER,
			...this.salesBlock(sum),
			DIVIDER,
			...receiptCounters(sum),
			...this.footer('', now)
		]);
		return [];
	}

	private configReport(title: string, now: Date): string[] {
		this.requireMechanism();
		const seq = this.nextDoc(5);
		this.print(seq, 'config', now, [
			...this.header(seq, title),
			lr('Interfejs', 'TCP/IP'),
			lr('Protokół', 'POSNET Online'),
			lr('Strona kodowa', 'WINDOWS 1250'),
			lr('Adres IP', this.info.host),
			lr('Port', String(this.info.port)),
			...this.footer('', now)
		]);
		return [];
	}

	// ─── Dokumenty ──────────────────────────────────────────────────────────

	private taxOf(gross: number, slot: number) {
		return taxOf(gross, this.vat[slot]);
	}

	private saleLabel(slot: number, prefix: string) {
		return saleLabel(this.vat, slot, prefix);
	}

	/** Bloki sprzedaży i podatku raportu (s. 212): po jednym wierszu na aktywną stawkę. */
	private salesBlock(t: Totals): string[] {
		return salesBlock(this.vat, t);
	}

	private header(seq: number, title: string): string[] {
		return [BANNER, center('POSNET ONLINE — EMULACJA'), lr('NIP 0000000000', `nr:${seq}`), center(title)];
	}

	private footer(counter: string, now: Date): string[] {
		return [lr(`${counter ? `${counter} ` : ''}#1 EMULATOR`, fmtDateTime(now)), center('{PL} ZBF EMULATOR0001'), BANNER];
	}

	/** Numer w pamięci chronionej (nr: na wydruku) i wpis „ostatni dokument typu" dla eclastdocnoget. */
	private nextDoc(type: number | null): number {
		const seq = ++this.docSeq;
		this.lastDocSeq = seq;
		if (type !== null) this.lastDocByType.set(type, seq);
		return seq;
	}

	private print(seq: number, kind: string, now: Date, lines: string[]) {
		this.tape_.print(seq, kind, now, lines);
	}
}

/** Suma wpłat (re0) i suma reszt (re1) przesłanych `trpayment`. */
function settle(payments: Payment[]) {
	let paid = 0;
	let change = 0;
	for (const x of payments) {
		if (x.change) change += x.wa;
		else paid += x.wa;
	}
	return { paid, change };
}

// Nazwa `na` jest na wydruku tylko dla typów innych niż gotówka (s. 314, uwaga 2); że zastępuje
// nazwę typu, a nie do niej dopisuje się, to wybór emulatora (PDF pokazuje tylko „KARTA").
const formLabel = (x: Payment) => (x.ty !== 0 && x.na ? x.na : PAYMENT_LABELS[x.ty]);

/** Sekcja „ROZLICZENIE PŁATNOŚCI" (s. 315): wpłaty w kolejności przesłania, potem reszta. */
function settlementLines(payments: Payment[], due: number, autoChange: number): string[] {
	// Bez trpayment paragon jest rozliczony gotówką co do grosza, jak przed obsługą form.
	if (payments.length === 0) return [lr('GOTÓWKA', `${money(due)} PLN`)];
	return [
		...payments.filter((x) => !x.change).map((x) => lr(formLabel(x), `${money(x.wa)} PLN`)),
		...payments.filter((x) => x.change).map((x) => lr(`RESZTA ${formLabel(x)}`, `${money(x.wa)} PLN`)),
		...(autoChange > 0 ? [lr('RESZTA GOTÓWKA', `${money(autoChange)} PLN`)] : [])
	];
}

function lastDayOfMonth(month: string): number {
	const [y, m] = month.split('-').map(Number);
	return new Date(y, m, 0).getDate();
}
