// Stan i rozkazy emulowanej drukarki POSNET Online. Zachowanie wynika ze
// specyfikacji POT-I-DEV-37 (numery stron w komentarzach), NIE ze sterownika Front
// Desku. Gdzie PDF nie wiąże rozkazu z konkretnym numerem błędu, wybór z tabeli
// „Opisy błędów" (s. 441–450) jest decyzją emulatora i stoi w komentarzu „wybór".
import {
	FieldError,
	PROTO,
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
	TR_END_PAYMENT: 2054, // „Formy płatności nie pokrywają kwoty do zapłaty"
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
};

export const NO_FAULTS: Faults = {
	mechanism: 0,
	refuseCommand: '',
	refuseCode: 50,
	delaySeconds: 0,
	silentAfterTrend: false,
	dropAfterTrend: false,
	badCrc: 'off',
	offline: false
};

export type Reply = { frame: Uint8Array | null; delayMs: number; close: boolean };

export type JournalEntry = { at: string; conn: number; kind: 'rx' | 'tx' | 'info'; text: string };
export type TapeDoc = { seq: number; kind: string; at: string; lines: string[] };

type Line = { name: string; slot: number; price: number; qty: number; total: number };
type Totals = {
	gross: number[];
	tax: number[];
	receipts: number;
	cancelledCount: number;
	cancelledSum: number;
};
type DailyEntry = { no: number; date: string; from: string; to: string; totals: Totals };

const SLOTS = 7;
const INACTIVE = 10100;
const EXEMPT = 10000;
const LETTERS = 'ABCDEFG';
const WIDTH = 40;
const TAPE_CAP = 100;
const JOURNAL_CAP = 400;
// Bufor `rpt` (s. 93): 32 odpowiedzi i 1 KiB; wielkość liczona długością ramki,
// bo wewnętrznej reprezentacji urządzenia specyfikacja nie podaje.
const RPT_COUNT = 32;
const RPT_BYTES = 1024;
const MAX_LINES = 500; // trinit, uwaga 1 (s. 275)

const emptyTotals = (): Totals => ({
	gross: Array(SLOTS).fill(0),
	tax: Array(SLOTS).fill(0),
	receipts: 0,
	cancelledCount: 0,
	cancelledSum: 0
});

const pad2 = (n: number) => String(n).padStart(2, '0');
const fmtDate = (d: Date) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
const fmtDateTime = (d: Date) => `${fmtDate(d)} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
const money = (minor: number) => `${Math.trunc(minor / 100)},${pad2(minor % 100)}`;
const rateText = (hundredths: number) => `${Math.trunc(hundredths / 100)},${pad2(hundredths % 100)}`;

class Refuse extends Error {
	constructor(public code: number) {
		super(`refused ${code}`);
	}
}

type Ok = Extract<Parsed, { ok: true }>;
type Exec = (p: Ok, now: Date) => string[] | Uint8Array;

export class Printer {
	faults: Faults = { ...NO_FAULTS };
	journal: JournalEntry[] = [];
	tape: TapeDoc[] = [];
	vat: number[] = [];
	tx: { lines: Line[] } | null = null;
	totals: Totals = emptyTotals();
	periodStart = '';
	dailyReports: DailyEntry[] = [];
	dailyCounter = 0;
	docSeq = 0;
	lastDocByType = new Map<number, number>();
	lastDocSeq = 0;
	lastDailyWasZero = false;
	startedAt = '';
	private replies: { token: string; frame: Uint8Array }[] = [];

	constructor(
		private now: () => Date = () => new Date(),
		public info: { host: string; port: number } = { host: '127.0.0.1', port: 0 }
	) {
		this.reset();
	}

	/** Stan kasy jak po fabrycznym starcie; awarie i dziennik zostają. */
	reset() {
		// A 23 / B 8 / C 5 / D 0 / E–F nieaktywne / G zwolniona — układ z atrap sterownika.
		this.vat = [2300, 800, 500, 0, INACTIVE, INACTIVE, EXEMPT];
		this.tx = null;
		this.totals = emptyTotals();
		this.dailyReports = [];
		this.dailyCounter = 0;
		this.docSeq = 0;
		this.lastDocByType = new Map();
		this.lastDocSeq = 0;
		this.lastDailyWasZero = false;
		this.tape = [];
		this.replies = [];
		this.startedAt = fmtDateTime(this.now());
		this.periodStart = this.startedAt;
		this.log(0, 'info', 'Stan kasy zresetowany.');
	}

	log(conn: number, kind: JournalEntry['kind'], text: string) {
		const t = this.now();
		const at = `${pad2(t.getHours())}:${pad2(t.getMinutes())}:${pad2(t.getSeconds())}.${String(t.getMilliseconds()).padStart(3, '0')}`;
		this.journal.push({ at, conn, kind, text });
		if (this.journal.length > JOURNAL_CAP) this.journal.splice(0, this.journal.length - JOURNAL_CAP);
	}

	/** Ustawia stawki z pól strony: liczba 0–99,99, `zw` (zwolniona) albo puste/`-` (nieaktywna). */
	setVat(inputs: string[]) {
		if (inputs.length !== SLOTS) throw new Error('Potrzeba siedmiu stawek (A–G).');
		const next = inputs.map((raw, i) => {
			const text = raw.trim().toLowerCase();
			if (text === '' || text === '-') return INACTIVE;
			if (text === 'zw') return EXEMPT;
			const m = /^(\d{1,2})(?:[.,](\d{1,2}))?$/.exec(text);
			if (!m) throw new Error(`Stawka ${LETTERS[i]}: wpisz liczbę 0–99,99, „zw" albo „-".`);
			return Number(m[1]) * 100 + Number((m[2] ?? '').padEnd(2, '0') || 0);
		});
		if (next.every((v) => v === INACTIVE)) throw new Error('Nie można wyłączyć wszystkich stawek (vatset, s. 19).');
		this.vat = next;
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
		this.faults = {
			mechanism: next.mechanism,
			refuseCommand: next.refuseCommand,
			refuseCode: next.refuseCode,
			delaySeconds: next.delaySeconds,
			silentAfterTrend: !!next.silentAfterTrend,
			dropAfterTrend: !!next.dropAfterTrend,
			badCrc: next.badCrc,
			offline: !!next.offline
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

	/** Obsługuje zawartość jednej ramki (bajty między STX i ETX) z połączenia [conn]. */
	handle(content: Uint8Array, conn: number): Reply {
		this.log(conn, 'rx', showBytes(content));
		if (this.faults.offline) {
			this.log(conn, 'info', 'Awaria „nie mówi Online": brak odpowiedzi.');
			return { frame: null, delayMs: 0, close: false };
		}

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
		const delayMs = f.delaySeconds * 1000;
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
		return { frame: out, delayMs, close: false };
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
				this.tx = { lines: [] };
				return [];
			}
		},
		// s. 295
		trline: {
			params: ['na', 'vt', 'pr', 'st', 'wa', 'il', 'op', 'jm', 'rd', 'rn', 'rp', 'rw', 'np', 'nc'],
			run: (p) => this.trline(p)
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

	private trend(p: Ok, now: Date): string[] {
		const amount = (n: string) => (p.params.has(n) ? parseAmount(p.params.get(n)!, n) : null);
		const to = amount('to');
		const fp = amount('fp');
		amount('op');
		amount('om');
		amount('re');
		if (p.params.has('fe')) parseBool(p.params.get('fe')!, 'fe');
		if (!this.tx) throw new Refuse(E.NO_TRNS_MODE);
		if (this.tx.lines.length === 0) throw new Refuse(E.TR_EMPTY);
		const sum = this.tx.lines.reduce((s, l) => s + l.total, 0);
		if (to !== null && to !== sum) throw new Refuse(E.ENDTOT_VERIFY); // s. 325, uwaga 1
		if (fp !== null && fp < sum) throw new Refuse(E.TR_END_PAYMENT); // s. 325, uwaga 3
		this.requireMechanism();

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
			lr('GOTÓWKA', `${money(sum)} PLN`),
			...this.footer(String(this.totals.receipts).padStart(5, '0'), now)
		];
		this.print(seq, 'receipt', now, body);
		this.tx = null;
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
			lr('PARAGONY', String(entry.totals.receipts)),
			lr('PARAGONY ANULOWANE', `${entry.totals.cancelledCount} / ${money(entry.totals.cancelledSum)}`),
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
		for (const r of reports) {
			for (let i = 0; i < SLOTS; i++) {
				sum.gross[i] += r.totals.gross[i];
				sum.tax[i] += r.totals.tax[i];
			}
			sum.receipts += r.totals.receipts;
			sum.cancelledCount += r.totals.cancelledCount;
			sum.cancelledSum += r.totals.cancelledSum;
		}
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
			lr('PARAGONY', String(sum.receipts)),
			lr('PARAGONY ANULOWANE', `${sum.cancelledCount} / ${money(sum.cancelledSum)}`),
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
		const rate = this.vat[slot];
		return rate >= EXEMPT ? 0 : Math.round((gross * rate) / (10000 + rate));
	}

	private saleLabel(slot: number, prefix: string) {
		return this.vat[slot] === EXEMPT
			? `SPRZEDAŻ ZWOLNIONA ${LETTERS[slot]}`
			: `SPRZEDAŻ OPODATKOWANA ${prefix}${LETTERS[slot]}`;
	}

	/** Bloki sprzedaży i podatku raportu (s. 212): po jednym wierszu na aktywną stawkę. */
	private salesBlock(t: Totals): string[] {
		const active = [...Array(SLOTS).keys()].filter((i) => this.vat[i] !== INACTIVE);
		const taxable = active.filter((i) => this.vat[i] < EXEMPT);
		return [
			...legend(active.map((i) => (this.vat[i] === EXEMPT ? `${LETTERS[i]} Zwolniona` : `PTU ${LETTERS[i]} ${vatLabel(this.vat[i]).replace('.', ',')}%`))),
			...active.map((i) => lr(this.saleLabel(i, 'PTU '), money(t.gross[i]))),
			...taxable.map((i) => lr(`KWOTA PTU ${LETTERS[i]}`, money(t.tax[i]))),
			lr('ŁĄCZNA KWOTA PTU', money(t.tax.reduce((s, x) => s + x, 0))),
			lr('ŁĄCZNA SPRZEDAŻ BRUTTO', money(t.gross.reduce((s, x) => s + x, 0)))
		];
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
		this.tape.push({ seq, kind, at: fmtDateTime(now), lines });
		if (this.tape.length > TAPE_CAP) this.tape.splice(0, this.tape.length - TAPE_CAP);
	}
}

const BANNER = center('NIEFISKALNY — EMULATOR');
const DIVIDER = '- '.repeat(WIDTH / 2).trimEnd();

function center(text: string): string {
	const gap = Math.max(0, WIDTH - [...text].length);
	return ' '.repeat(Math.floor(gap / 2)) + text;
}

/** Lewa i prawa kolumna w 40 znakach; za długa lewa jest obcinana. */
function lr(left: string, right: string): string {
	const l = [...left].slice(0, Math.max(0, WIDTH - [...right].length - 1)).join('');
	return l + ' '.repeat(Math.max(1, WIDTH - [...l].length - [...right].length)) + right;
}

/** Legenda stawek jak na s. 212: po trzy pozycje w wierszu. */
function legend(items: string[]): string[] {
	const rows: string[] = [];
	for (let i = 0; i < items.length; i += 3) rows.push(items.slice(i, i + 3).join('  '));
	return rows;
}

function lastDayOfMonth(month: string): number {
	const [y, m] = month.split('-').map(Number);
	return new Date(y, m, 0).getDate();
}

function vatLabel(hundredths: number): string {
	if (hundredths === INACTIVE) return '-';
	if (hundredths === EXEMPT) return 'zw';
	return rateText(hundredths).replace(/,00$/, '');
}
