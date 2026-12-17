// Stan i rozkazy emulowanej drukarki Novitus w protokole Thermal („protokół klasyczny”).
// Zachowanie wynika z specs/novitus-113-online.pdf (numery stron w komentarzach). Gdzie
// PDF milczy, decyzja emulatora stoi w komentarzu „wybór”.
import { CODE_PAGES, CODE_PAGE_LABELS, decodeText, encodeText, type CodePage } from '../core/codepage.ts';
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
import {
	FieldReader,
	corruptChecksum,
	formatAmount,
	lineValue,
	parseAmount,
	parseQuantity,
	sequence,
	showBytes,
	splitCommand,
	verifyChecksum,
	type Command,
	type Inbound,
	type Quantity
} from './protocol.ts';

/** Numery błędów z opisów rozkazów i z tabeli „Błędy” (s. 297–300). */
export const E = {
	CHECKSUM: 2, // „Nieprawidłowy bajt kontrolny”
	PARAM_COUNT: 3, // „Nieprawidłowa ilość parametrów”
	PARAM: 4, // „Nieprawidłowy parametr”
	DATE: 7, // „Nieprawidłowa data”
	NAME: 16,
	QUANTITY: 17,
	VAT: 18,
	PRICE: 19,
	VALUE: 20,
	NO_TRANSACTION: 21, // „Paragon nie został rozpoczęty”
	STORNO: 22,
	LINE_COUNT: 23,
	CASHIER: 25,
	PAYMENT: 26,
	TOTAL: 27,
	TOTALIZER_OVERFLOW: 28,
	COMMIT_NO_TRANSACTION: 29,
	ZERO_TOTALS_TODAY: 36, // #r: „już istnieje zapis o tej dacie (gdy totalizery są zerowe)”
	KEYBOARD_ABORT: 37, // #r: „operacja przerwana z klawiatury”
	DEPOSIT: 83, // „Zła wartość kaucji”
	ALREADY_STARTED: 1002, // „Paragon jest już rozpoczęty”
	WRONG_MODE: 1031, // „Rozkaz wysłany w niewłaściwym trybie”
	NO_PAPER: 1037, // „Brak papieru”
	PRINT: 1086 // „Błąd obsługi wydruku”
} as const;

export type Faults = {
	noPaper: boolean;
	mechanism: boolean;
	refuseCommand: string;
	refuseCode: number;
	delaySeconds: number;
	silentAfterCommit: boolean;
	dropAfterCommit: boolean;
	badChecksum: 'off' | 'replies';
	offline: boolean;
};

export const NO_FAULTS: Faults = {
	noPaper: false,
	mechanism: false,
	refuseCommand: '',
	refuseCode: 4,
	delaySeconds: 0,
	silentAfterCommit: false,
	dropAfterCommit: false,
	badChecksum: 'off',
	offline: false
};

export type Out = { replies: Uint8Array[]; close: boolean };

class Fail extends Error {
	constructor(public code: number) {
		super(`error ${code}`);
	}
}

type Discount = { kind: number; desc: number; raw: number; name: string; amount: number };
type Line = {
	no: number;
	name: string;
	qty: Quantity;
	slot: number;
	price: number;
	gross: number;
	discount: Discount | null;
	/** Wartość po rabacie; ujemna dla storna. */
	value: number;
	storno: boolean;
};
type Tx = { started: number; declared: number; footerLines: number; lines: Line[]; count: number };
/** Formy płatności w numeracji `$b`/`$y` (s. 102): 0 gotówka, 1 karta, 2 czek, 3 bon, 4 inna, 5 kredyt, 6 konto, 7 waluta, 8 przelew, 9 mobilna. */
type Payments = number[];
type Summary = {
	state: 0 | 1 | 2 | 3;
	number: number;
	at: Date;
	printNo: number;
	systemNo: string;
	register: string;
	cashier: string;
	lines: Line[];
	total: number;
	discountKind: number;
	discountRaw: number;
	discountName: string;
	due: number;
	payments: Payments;
	paymentNames: string[];
	change: number;
	groups: number[];
};
type DailyEntry = { no: number; date: string; totals: Totals };
type Prompt = { kind: 'error' | 'confirm'; text: string; keys: string[]; resolve?: (yes: boolean) => void };

const TYPE = 'EMULATOR THERMAL';
const VERSION = '1.13'; // wersja dokumentu, na którym oparto emulację
const UNIQUE = 'EMU0000000001'; // s. 19: trzy litery i dziesięć cyfr
// wybór: Bono/Deon Online przyjmują 40 znaków nazwy, reszta 60 (s. 92) — emulator
// trzyma się krótszego limitu, żeby sterownik działał na każdym modelu.
const NAME_MAX = 40;
const TIMEOUT_MS = 30 * 60 * 1000; // s. 90 uwaga 6, s. 93 uwaga 5
const GROUP_MAX = 9_999_999_999; // s. 99, błąd 28: 99 999 999,99 na grupę
const PAYMENT_LABELS = ['GOTÓWKA', 'KARTA', 'CZEK', 'BON', 'INNA', 'KREDYT', 'KONTO KLIENTA', 'WALUTA', 'PRZELEW', 'MOBILNA'];
const KEYS = ['OK', 'TAK', 'NIE'];

const int = (text: string | undefined, min: number, max: number) => {
	if (text === undefined || !/^\d{1,3}$/.test(text)) return null;
	const n = Number(text);
	return n >= min && n <= max ? n : null;
};
const need = <T>(value: T | null, code: number): T => {
	if (value === null) throw new Fail(code);
	return value;
};
const sumOf = (xs: number[]) => xs.reduce((s, x) => s + x, 0);
const rateField = (v: number) => (v === EXEMPT ? '98.99' : v === INACTIVE ? '99.99' : formatAmount(v)); // s. 19
const fmtSeconds = (d: Date) => `${fmtDateTime(d)}:${pad2(d.getSeconds())}`;

export class Printer implements Device {
	readonly id = 'thermal';
	readonly title = 'Novitus Thermal';
	faults: Faults = { ...NO_FAULTS };
	codePage: CodePage = 'cp1250';
	vat: number[] = [];
	errorMode = 0;
	lastError = 0;
	/** Bit CMD odpowiedzi ENQ (s. 7). */
	cmdOk = false;
	/** Bit TRF (s. 7–8): ustawiany po zatwierdzeniu, kasowany po `$h`; pamięć nieulotna. */
	trf = false;
	tx: Tx | null = null;
	totals: Totals = emptyTotals();
	dailyReports: DailyEntry[] = [];
	receiptNo = 0;
	printNo = 0;
	cash = 0;
	last: Summary | null = null;
	prompt: Prompt | null = null;
	startedAt = '';
	sleep: (ms: number) => Promise<void> = (ms) => Bun.sleep(ms);
	private products = new Map<string, { rate: number; lowered: boolean }>();
	private journal_: Journal;
	private tape_ = new Tape();
	private queue: Promise<unknown> = Promise.resolve();
	private idle: (() => void)[] = [];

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

	/** Stan jak po włączeniu zasilania: tryb błędów 0 (s. 12, uwaga 1); awarie, strona kodowa i dziennik zostają. */
	reset() {
		this.vat = defaultVat();
		this.errorMode = 0;
		this.lastError = 0;
		this.cmdOk = false;
		this.trf = false;
		this.tx = null;
		this.totals = emptyTotals();
		this.dailyReports = [];
		this.receiptNo = 0;
		this.printNo = 0;
		this.cash = 0;
		this.last = null;
		this.products.clear();
		this.tape_.clear();
		const p = this.prompt;
		this.prompt = null;
		p?.resolve?.(false);
		this.wake();
		this.startedAt = fmtDateTime(this.now());
		this.log(0, 'info', 'Stan kasy zresetowany.');
	}

	setVat(inputs: string[]) {
		this.vat = parseVatInputs(inputs);
		this.log(0, 'info', `Stawki zmienione: ${this.vat.map((v, i) => `${LETTERS[i]}=${vatLabel(v)}`).join(' ')}`);
	}

	setFaults(input: Partial<Faults & { codePage: string }>) {
		const next = { ...this.faults, ...input };
		if (!/^[#$@?^!a-zA-Z][a-zA-Z]?$|^$/.test(next.refuseCommand)) throw new Error('Rozkaz: dwuznakowy identyfikator, np. $e.');
		if (!Number.isInteger(next.refuseCode) || next.refuseCode < 1 || next.refuseCode > 9999) {
			throw new Error('Kod odmowy: liczba całkowita 1–9999.');
		}
		if (!(next.delaySeconds >= 0 && next.delaySeconds <= 120)) throw new Error('Opóźnienie: 0–120 s.');
		if (!['off', 'replies'].includes(next.badChecksum)) throw new Error('Zła suma: off albo replies.');
		if (input.codePage !== undefined) {
			if (!(CODE_PAGES as readonly string[]).includes(input.codePage)) throw new Error('Nieznana strona kodowa.');
			this.codePage = input.codePage as CodePage;
		}
		this.faults = {
			noPaper: !!next.noPaper,
			mechanism: !!next.mechanism,
			refuseCommand: next.refuseCommand,
			refuseCode: next.refuseCode,
			delaySeconds: next.delaySeconds,
			silentAfterCommit: !!next.silentAfterCommit,
			dropAfterCommit: !!next.dropAfterCommit,
			badChecksum: next.badChecksum,
			offline: !!next.offline
		};
		this.log(0, 'info', `Awarie: ${JSON.stringify(this.faults)} · strona kodowa ${CODE_PAGE_LABELS[this.codePage]}`);
	}

	applySettings(body: Record<string, unknown>) {
		this.setFaults(
			pickTyped<Faults & { codePage: string }>(body, {
				noPaper: 'boolean',
				mechanism: 'boolean',
				refuseCommand: 'string',
				refuseCode: 'number',
				delaySeconds: 'number',
				silentAfterCommit: 'boolean',
				dropAfterCommit: 'boolean',
				badChecksum: 'string',
				offline: 'boolean',
				codePage: 'string'
			})
		);
	}

	/** Klawisz kasy ze strony: OK zamyka komunikat błędu, TAK/NIE odpowiada na pytanie. */
	press(key: string) {
		const p = this.prompt;
		if (!p || !p.keys.includes(key)) throw new Error(`Klawisz ${key} teraz nic nie robi.`);
		this.log(0, 'info', `Klawisz ${key}.`);
		this.prompt = null;
		p.resolve?.(key === 'TAK');
		this.wake();
	}

	view(): DeviceView {
		this.expire(0);
		const tx = this.tx;
		return {
			id: this.id,
			title: this.title,
			endpoint: `${this.info.host}:${this.info.port}`,
			startedAt: this.startedAt,
			counters:
				`Paragony: ${this.receiptNo} · wydruki: ${this.printNo} · raporty dobowe: ${this.dailyReports.length}` +
				` · tryb błędów #e: ${this.errorMode} · ostatni błąd: ${this.lastError}` +
				(tx ? ` · OTWARTA TRANSAKCJA (${tx.lines.length} poz., ${money(sumOf(tx.lines.map((l) => l.value)))})` : ''),
			vat: this.vat.map(vatLabel),
			controls: THERMAL_CONTROLS,
			values: { ...this.faults, codePage: this.codePage },
			faultDefaults: { ...NO_FAULTS },
			resetHint:
				'Reset = włączenie zasilania: czyści taśmę, liczniki, raporty i transakcję, tryb błędów wraca do 0 (s. 12), stawki A 23 / B 8 / C 5 / D 0 / G zw. Awarie, strona kodowa i dziennik zostają.',
			keys: KEYS,
			prompt: this.prompt ? { text: this.prompt.text, keys: this.prompt.keys } : null,
			tape: [...this.tape].reverse(),
			journal: [...this.journal].reverse()
		};
	}

	// ─── Wejście z gniazda ──────────────────────────────────────────────────

	/**
	 * Obsługuje jedno zdarzenie ze strumienia. DLE i DLE2 są asynchroniczne (s. 8) — odpowiedź
	 * od razu. Reszta idzie do jednej kolejki drukarki (wszystkie połączenia) i czeka, gdy
	 * na wyświetlaczu stoi komunikat (tryb błędów 0/2, s. 12) — także ENQ (s. 8, uwaga 4).
	 */
	submit(item: Inbound, conn: number): Promise<Out> {
		if (this.faults.offline) {
			this.log(conn, 'info', 'Awaria „nie odpowiada”: cisza.');
			return Promise.resolve({ replies: [], close: false });
		}
		if (item.kind === 'dle' || item.kind === 'dle2') return Promise.resolve(this.asyncStatus(item.kind, conn));
		const run = this.queue.then(async () => {
			await this.ready();
			this.expire(conn);
			const out = await this.process(item, conn);
			if (this.faults.delaySeconds && (out.replies.length || item.kind === 'seq')) {
				await this.sleep(this.faults.delaySeconds * 1000);
			}
			return out;
		});
		this.queue = run.catch(() => undefined);
		return run;
	}

	private async ready() {
		while (this.prompt) await new Promise<void>((r) => this.idle.push(r));
	}

	private wake() {
		const waiting = this.idle;
		this.idle = [];
		for (const w of waiting) w();
	}

	private decode = (b: Uint8Array) => decodeText(b, this.codePage);

	private asyncStatus(kind: 'dle' | 'dle2', conn: number): Out {
		this.log(conn, 'rx', kind === 'dle' ? '<DLE>' : '<DLE2>');
		if (kind === 'dle') {
			// s. 8: 0 1 1 1 0 ONL PE ERR. wybór: ONL zawsze 1 (cisza to awaria „nie odpowiada”).
			const byte = 0x70 | 0x04 | (this.faults.noPaper ? 0x02 : 0) | (this.faults.mechanism ? 0x01 : 0);
			this.log(conn, 'tx', `0x${byte.toString(16)}`);
			return { replies: [Uint8Array.of(byte)], close: false };
		}
		// s. 8–9: @s ostatni błąd;numer wydruku;numer paragonu;cztery bajty bitowe;
		// wybór: bajty jako osiem cyfr hex, bit 8 = 0x80 (PDF nie podaje kodowania).
		const b1 =
			(this.prompt ? 0x80 | 0x10 : 0) | (this.faults.noPaper ? 0x04 : 0) | (this.faults.mechanism ? 0x02 : 0);
		const b2 = this.lastError ? 0x80 : 0;
		const b3 = this.tx ? 0x80 : 0;
		const bits = [b1, b2, b3, 0].map((b) => b.toString(16).toUpperCase().padStart(2, '0')).join('');
		return { replies: [this.reply(`@s${this.lastError};${this.printNo};${this.receiptNo};${bits};`, true, conn)], close: false };
	}

	private async process(item: Inbound, conn: number): Promise<Out> {
		const none: Out = { replies: [], close: false };
		if (item.kind === 'enq') {
			this.log(conn, 'rx', '<ENQ>');
			// s. 7: 0 1 1 0 FSK CMD PAR TRF. wybór: FSK = 1 — emulator udaje urządzenie
			// po fiskalizacji, żeby sterownik szedł swoją ścieżką produkcyjną.
			const byte = 0x60 | 0x08 | (this.cmdOk ? 0x04 : 0) | (this.tx ? 0x02 : 0) | (this.trf ? 0x01 : 0);
			this.log(conn, 'tx', `0x${byte.toString(16)}`);
			return { replies: [Uint8Array.of(byte)], close: false };
		}
		if (item.kind === 'bel') {
			this.log(conn, 'info', 'BEL — sygnał dźwiękowy (s. 8).');
			return none;
		}
		if (item.kind === 'can') {
			this.log(conn, 'info', 'CAN poza sekwencją — nic do przerwania.');
			return none;
		}
		if (item.kind === 'garbage') {
			this.log(conn, 'info', `Bajty poza sekwencją: ${showBytes(item.raw, this.decode)}`);
			return none;
		}
		if (item.kind === 'aborted') {
			// Rozkaz nie został przyjęty; wybór: PDF nie podaje kodu błędu dla przerwanej sekwencji.
			this.cmdOk = false;
			this.log(conn, 'info', `Sekwencja przerwana (${item.reason}): ${showBytes(item.raw, this.decode)}`);
			return none;
		}
		return this.sequence((item as Extract<Inbound, { kind: 'seq' }>).body, conn);
	}

	private async sequence(body: Uint8Array, conn: number): Promise<Out> {
		this.log(conn, 'rx', `<ESC>P${showBytes(body, this.decode)}<ESC>\\`);
		const cmd = splitCommand(body);
		const def = cmd ? COMMANDS[cmd.mnemonic] : undefined;
		if (!cmd || !def) {
			// s. 19: „Ostatni błąd … 0 jeżeli sekwencja … nie została rozpoznana”; CMD skasowany
			// przy ESC P i nieustawiony. Komunikat na wyświetlaczu: s. 11 („w każdym z powyższych
			// przypadków drukarka poinformuje … komunikatem”). wybór: bez #Z — rozkaz nie wykonany.
			this.cmdOk = false;
			this.lastError = 0;
			this.log(conn, 'info', `Nieznana sekwencja ${cmd ? cmd.mnemonic : ''} — pominięta.`);
			if (this.errorMode === 0 || this.errorMode === 2) this.showError('NIEZNANY ROZKAZ');
			return { replies: [], close: false };
		}
		const mn = cmd.mnemonic;
		if (mn !== '#s') this.cmdOk = false; // s. 7: CMD kasowany po ESC P, chyba że to #s
		const ctx: Ctx = { cmd, conn, own: null, printed: false };
		let code = 0;
		try {
			if (this.faults.refuseCommand === mn) {
				this.log(conn, 'info', `Awaria: odmowa ${mn} kodem ${this.faults.refuseCode}.`);
				throw new Fail(this.faults.refuseCode);
			}
			if (def.checksum && !verifyChecksum(body)) throw new Fail(E.CHECKSUM);
			// s. 13, uwaga 3: kasowany przy każdym rozkazie oprócz #n; #s najpierw go odsyła, potem zeruje.
			if (mn !== '#n' && mn !== '#s') this.lastError = 0;
			await def.run.call(this, ctx);
			if (mn !== '#s') this.cmdOk = true;
		} catch (e) {
			if (!(e instanceof Fail)) throw e;
			code = e.code;
			this.lastError = code;
			this.cmdOk = false;
			this.log(conn, 'info', `Błąd ${code} rozkazu ${mn}.`);
			if (this.errorMode === 0 || this.errorMode === 2) this.showError(`BŁĄD ${code}`);
		}

		const replies: Uint8Array[] = ctx.own ? [ctx.own] : [];
		if (this.autoReplies(mn, cmd.params, !!ctx.own)) replies.push(this.reply(`${code}#Z${mn}`, false, conn));
		if (ctx.printed && this.faults.dropAfterCommit) {
			this.log(conn, 'info', 'Awaria: zerwanie połączenia po zatwierdzeniu (paragon wydrukowany).');
			return { replies: [], close: true };
		}
		if (ctx.printed && this.faults.silentAfterCommit) {
			this.log(conn, 'info', 'Awaria: cisza po zatwierdzeniu (paragon wydrukowany, brak odpowiedzi).');
			return { replies: [], close: false };
		}
		return { replies, close: false };
	}

	/**
	 * Automatyczna odpowiedź `kod #Z identyfikator` (s. 12). Tryby 2 i 3 — po każdym rozkazie;
	 * tryb 3 bez #n (s. 13, uwaga 4), #s w trybie 0..21 i 23 (s. 14–15) i #v (s. 21). PDF
	 * nazywa te wyjątki tylko dla trybu 3, więc tryb 2 ich nie ma. Tryb 4 — „tylko gdy pakiet
	 * nie ma własnej odpowiedzi”; wybór: liczy się odpowiedź faktycznie wysłana, więc odmowa
	 * rozkazu z własną odpowiedzią też dostaje #Z (inaczej sterownik czekałby bez końca).
	 */
	private autoReplies(mn: string, params: string[], ownSent: boolean): boolean {
		if (this.errorMode === 2) return true;
		if (this.errorMode === 4) return !ownSent;
		if (this.errorMode !== 3) return false;
		if (mn === '#n' || mn === '#v') return false;
		if (mn === '#s') {
			const mode = params[0] === undefined || params[0] === '' ? 0 : Number(params[0]);
			return !(mode <= 21 || mode === 23);
		}
		return true;
	}

	private showError(text: string) {
		this.prompt = { kind: 'error', text: `${text} — naciśnij OK`, keys: ['OK'] };
	}

	confirm(text: string): Promise<boolean> {
		return new Promise((resolve) => {
			this.prompt = { kind: 'confirm', text, keys: ['TAK', 'NIE'], resolve };
		});
	}

	/** Odpowiedź w stronie kodowej połączenia; awaria „zła suma” psuje tylko odpowiedzi z sumą. */
	reply(body: string, withChecksum: boolean, conn: number): Uint8Array {
		let out = sequence(encodeText(body, this.codePage), withChecksum);
		const bad = withChecksum && this.faults.badChecksum === 'replies';
		if (bad) out = corruptChecksum(out);
		this.log(conn, 'tx', `${showBytes(out, this.decode)}${bad ? '   (zła suma — awaria)' : ''}`);
		return out;
	}

	/** s. 90 uwaga 6 i s. 93 uwaga 5: transakcja otwarta dłużej niż 30 min jest anulowana. */
	private expire(conn: number) {
		const tx = this.tx;
		if (!tx || this.now().getTime() - tx.started < TIMEOUT_MS) return;
		this.log(conn, 'info', 'Transakcja trwa ponad 30 minut — anulowana przez drukarkę.');
		this.cancelTx(this.now(), true);
	}

	// ─── Rozkazy pomocnicze ─────────────────────────────────────────────────

	requirePrinter() {
		// wybór: PDF nie wiąże stanu mechanizmu z numerem błędu rozkazu; numery z tabeli s. 299–300.
		if (this.faults.noPaper) throw new Fail(E.NO_PAPER);
		if (this.faults.mechanism) throw new Fail(E.PRINT);
	}

	reader(ctx: Ctx, withChecksum: boolean): FieldReader {
		const rest = withChecksum ? ctx.cmd.rest.subarray(0, ctx.cmd.rest.length - 2) : ctx.cmd.rest;
		return new FieldReader(rest, this.decode);
	}

	private exemptSlot(): number | null {
		const exempt = this.vat.flatMap((v, i) => (v === EXEMPT ? [i] : []));
		return exempt.length === 1 ? exempt[0] : null;
	}

	/** s. 92–93: litera A–G albo `Z`/spacja dla jedynej stawki zwolnionej. */
	slotOf(ptu: string | null): number {
		if (ptu === null || ptu.length !== 1) throw new Fail(E.VAT);
		const slot = ptu === 'Z' || ptu === ' ' ? this.exemptSlot() : LETTERS.indexOf(ptu);
		if (slot === null || slot < 0 || this.vat[slot] === INACTIVE) throw new Fail(E.VAT);
		return slot;
	}

	/**
	 * „Schodek podatkowy” (s. 94): po obniżeniu stawki towaru nie wolno jej podnieść. Nazwa
	 * porównywana wielkimi literami, bez znaków innych niż litery, cyfry, `,` `.` `%` `/`.
	 * wybór: stawka zwolniona liczy się jako niższa od 0%.
	 */
	checkProduct(name: string, slot: number, apply: boolean) {
		const key = name.toUpperCase().replace(/[^0-9A-ZĄĆĘŁŃÓŚŹŻ,.%/]/g, '');
		const rate = this.vat[slot] === EXEMPT ? -1 : this.vat[slot];
		const seen = this.products.get(key);
		if (seen && seen.lowered && rate > seen.rate) throw new Fail(E.VAT);
		if (apply) this.products.set(key, { rate, lowered: (seen?.lowered ?? false) || (!!seen && rate < seen.rate) });
	}

	/** Sumy brutto paragonu w grupach PTU (po rabatach pozycji). */
	groupsOf(lines: Line[]): number[] {
		const g = Array<number>(SLOTS).fill(0);
		for (const l of lines) g[l.slot] += l.value;
		return g;
	}

	/**
	 * Rabat/narzut na cały paragon rozkłada się na grupy PTU (s. 187: „drukarka rabatuje
	 * sumaryczne kwoty w każdej stawce”). wybór: procent liczony osobno w każdej grupie,
	 * kwota — proporcjonalnie, reszta groszy w największej grupie.
	 */
	applyDiscount(groups: number[], percent: number | null, amount: number | null): number[] {
		if (percent !== null) return groups.map((g) => g + Math.round((g * percent) / 10000));
		if (amount === null || amount === 0) return groups;
		const total = sumOf(groups);
		const share = groups.map((g) => (total ? Math.trunc((g * amount) / total) : 0));
		const largest = groups.indexOf(Math.max(...groups));
		share[largest] += amount - sumOf(share);
		return groups.map((g, i) => g + share[i]);
	}

	/** Zatwierdza paragon: totalizery, numer, taśma, podsumowanie dla `?l`. */
	commit(ctx: Ctx, o: { groups: number[]; payments: Payments; names: string[]; change: number; cashier: string; register: string; systemNo: string; discountKind: number; discountRaw: number; discountName: string }) {
		const tx = this.tx!;
		const now = this.now();
		if (o.groups.some((g, i) => this.totals.gross[i] + g > GROUP_MAX)) throw new Fail(E.TOTALIZER_OVERFLOW);
		this.requirePrinter();
		const tax = o.groups.map((g, i) => taxOf(g, this.vat[i]));
		for (let i = 0; i < SLOTS; i++) {
			this.totals.gross[i] += o.groups[i];
			this.totals.tax[i] += tax[i];
		}
		this.totals.receipts += 1;
		const due = sumOf(o.groups);
		const total = sumOf(tx.lines.map((l) => l.value));
		this.cash += o.payments[0] - o.change;
		const number = ++this.receiptNo;
		const printNo = ++this.printNo;
		for (const l of tx.lines) if (!l.storno) this.checkProduct(l.name, l.slot, true);
		this.tape_.print(printNo, 'receipt', now, [
			...this.header(printNo, 'PARAGON FISKALNY'),
			...tx.lines.flatMap((l) => this.lineText(l)),
			DIVIDER,
			...(due !== total ? [lr('SUMA', money(total)), lr(o.discountName || (due < total ? 'RABAT' : 'NARZUT'), money(due - total))] : []),
			...o.groups.flatMap((g, i) => (g ? [lr(saleLabel(this.vat, i, ''), money(g))] : [])),
			...o.groups.flatMap((g, i) => (g && this.vat[i] < EXEMPT ? [lr(`PTU ${LETTERS[i]} ${rateText(this.vat[i])} %`, money(tax[i]))] : [])),
			lr('SUMA PTU', money(sumOf(tax))),
			lr('SUMA PLN', money(due)),
			DIVIDER,
			...o.payments.flatMap((v, i) => (v ? [lr(o.names[i] || PAYMENT_LABELS[i], money(v))] : [])),
			...(o.change ? [lr('RESZTA', money(o.change))] : []),
			...this.footer(`#${number}`, now, o.cashier)
		]);
		this.last = {
			state: 2,
			number,
			at: now,
			printNo,
			systemNo: o.systemNo,
			register: o.register,
			cashier: o.cashier,
			lines: tx.lines,
			total,
			discountKind: o.discountKind,
			discountRaw: o.discountRaw,
			discountName: o.discountName,
			due,
			payments: o.payments,
			paymentNames: o.names,
			change: o.change,
			groups: o.groups
		};
		this.tx = null;
		this.trf = true;
		ctx.printed = true;
	}

	/**
	 * Anulowanie: po samym `$h` tylko kasuje PAR (s. 98, uwaga 1); po pozycjach drukuje
	 * „PARAGON ANULOWANY” (napis z s. 93, uwaga 5). wybór: anulowany paragon nie dostaje
	 * numeru paragonu fiskalnego, tylko numer wydruku; `?l` pokazuje go ze stanem 3 i numerem 0.
	 */
	cancelTx(now: Date, timeout = false) {
		const tx = this.tx;
		this.tx = null;
		this.trf = false; // s. 8, uwaga 2
		if (!tx || !tx.lines.length) return;
		const sum = sumOf(tx.lines.map((l) => l.value));
		this.totals.cancelledCount += 1;
		this.totals.cancelledSum += sum;
		const printNo = ++this.printNo;
		this.tape_.print(printNo, 'cancelled', now, [
			...this.header(printNo, 'PARAGON FISKALNY'),
			...tx.lines.flatMap((l) => this.lineText(l)),
			center('PARAGON ANULOWANY'),
			...(timeout ? [center('(przekroczony czas 30 min)')] : []),
			...this.footer('', now, '')
		]);
		this.last = {
			state: 3,
			number: 0,
			at: now,
			printNo,
			systemNo: '',
			register: '',
			cashier: '',
			lines: tx.lines,
			total: sum,
			discountKind: 0,
			discountRaw: 0,
			discountName: '',
			due: sum,
			payments: Array(10).fill(0),
			paymentNames: [],
			change: 0,
			groups: this.groupsOf(tx.lines)
		};
	}

	lineText(l: Line): string[] {
		const out = [lr(`${l.storno ? 'STORNO ' : ''}${l.name}`, `${l.qty.text.replace('.', ',')} x${money(l.price)} ${money(l.storno ? -l.gross : l.gross)}${LETTERS[l.slot]}`)];
		if (l.discount) out.push(lr(`  ${l.discount.name || (l.discount.amount < 0 ? 'rabat' : 'narzut')}`, money(l.storno ? -l.discount.amount : l.discount.amount)));
		return out;
	}

	header(printNo: number, title: string): string[] {
		return [BANNER, center('PROTOKÓŁ THERMAL — EMULACJA'), lr('NIP 0000000000', `nr wydr.:${printNo}`), center(title)];
	}

	footer(counter: string, now: Date, cashier: string): string[] {
		return [lr(`${counter ? `${counter} ` : ''}${cashier || 'KASA 1'}`, fmtDateTime(now)), center(`{PL} ${UNIQUE}`), BANNER];
	}

	newLine(fields: Omit<Line, 'value'> & { value?: number }): Line {
		const value = fields.gross + (fields.discount?.amount ?? 0);
		return { ...fields, value: fields.storno ? -value : value };
	}

	printTape(kind: string, title: string, lines: string[]) {
		const printNo = ++this.printNo;
		this.tape_.print(printNo, kind, this.now(), [...this.header(printNo, title), ...lines, ...this.footer('', this.now(), '')]);
	}
}

type Ctx = { cmd: Command; conn: number; own: Uint8Array | null; printed: boolean };
type Def = { checksum: boolean; run: (this: Printer, ctx: Ctx) => void | Promise<void> };

// ─── Rozkazy ───────────────────────────────────────────────────────────────

/** s. 99 i 105: „Razem” to suma pozycji (po ich rabatach), sprawdzana przez drukarkę. */
function checkTotal(p: Printer, razem: number | null) {
	const total = sumOf(p.tx!.lines.map((l) => l.value));
	if (razem === null || razem !== total) throw new Fail(E.TOTAL);
	return total;
}

/** Liczba pozycji przy zatwierdzeniu (błąd 23): w trybie blokowym dokładnie zadeklarowana (s. 93, uwaga 2). */
function checkLineCount(p: Printer) {
	const tx = p.tx!;
	// wybór: pusty paragon to też „błędna liczba rekordów” (PDF nie podaje osobnego numeru).
	if (tx.count === 0 || (tx.declared > 0 && tx.count !== tx.declared)) throw new Fail(E.LINE_COUNT);
}

/** Procent ze stopą 0,01 (s. 99): 0.01–99.99 → setne procenta. */
function percentOf(text: string | null, code: number): number {
	const v = parseAmount(text);
	if (v === null || v < 1 || v > 9999) throw new Fail(code);
	return v;
}

function readLines(r: FieldReader, count: number, max: number, code: number): string[] {
	const out: string[] = [];
	for (let i = 0; i < count; i++) {
		const line = r.text();
		if (line === null || line.length > max) throw new Fail(code);
		out.push(line);
	}
	return out;
}

const emptyPayments = (): Payments => Array(10).fill(0);

const COMMANDS: Record<string, Def> = {
	// s. 12: Tryb obsługi 0..4; błędy 2 i 4.
	'#e': {
		checksum: true,
		run(ctx) {
			if (ctx.cmd.params.length !== 1) throw new Fail(E.PARAM);
			this.errorMode = need(int(ctx.cmd.params[0], 0, 4), E.PARAM);
		}
	},
	// s. 13: `1#E kod`; „podczas wykonania tego rozkazu nie występują błędy”.
	'#n': {
		checksum: false,
		run(ctx) {
			ctx.own = this.reply(`1#E${this.lastError}`, false, ctx.conn);
		}
	},
	// s. 20: `1#R typ/wersja`; wariant `30#v` oddaje nazwę oryginalną — w emulatorze tę samą.
	'#v': {
		checksum: false,
		run(ctx) {
			ctx.own = this.reply(`1#R${TYPE}/${VERSION}`, false, ctx.conn);
		}
	},
	// s. 13–19. „Błędy nie występują” (s. 20) — tryb, którego emulator nie zna, zostaje bez odpowiedzi.
	'#s': {
		checksum: false,
		run(ctx) {
			const raw = ctx.cmd.params[0];
			const mode = raw === undefined || raw === '' ? 0 : Number(raw);
			const err = this.lastError;
			const d = this.dailyReports.at(-1)?.date ?? fmtDate(this.now());
			const [y, m, day] = d.split('-').map(Number);
			// wybór: „data ostatniego zapisu do pamięci fiskalnej” — przed pierwszym raportem data startu.
			const head = `${err};1;${this.tx ? 1 : 0};${this.trf ? 1 : 0};1;0;${y % 100};${m};${day}`;
			const tot = (t: number[]) => t.map((v) => `${formatAmount(v)}/`).join('');
			if (mode <= 21) {
				// Tabela s. 14: sześć stawek A–F i siedem totalizerów A–G (G = zwolniona, s. 13).
				// wybór: totalizery od ostatniego raportu dobowego, jak w trybie 23.
				const rates = this.vat.slice(0, 6).map((v) => `${rateField(v)}/`).join('');
				ctx.own = this.reply(`1#X${head}/${rates}${this.receiptNo}/${tot(this.totals.gross)}${formatAmount(this.cash)}/${UNIQUE}`, false, ctx.conn);
			} else if (mode === 22 || mode === 23 || mode === 99) {
				const rates = this.vat.map((v) => `${rateField(v)}/`).join('');
				// Tryb 22: totalizery bieżącego (otwartego) paragonu (s. 15); bez otwartego —
				// ostatniego dokumentu (s. 19, `$r` tryb 0, domyślny).
				const groups =
					mode === 22 ? (this.tx ? this.groupsOf(this.tx.lines) : (this.last?.groups ?? Array(SLOTS).fill(0))) : this.totals.gross;
				// Pole 26: tabela s. 15 mówi „Opakowania zwrotne”, tekst pod nią — „Gotówka”.
				// Emulator nie ma kaucji ani euro, więc oddaje 0.
				ctx.own = this.reply(`2#X${head}/${rates}${this.receiptNo}/${tot(groups)}0.00/${UNIQUE}`, true, ctx.conn);
			} else if (mode === 50) {
				// s. 16, protokół Novitus: numer ostatniego dokumentu / zerowe totalizery / 0/0/0.
				// Pola „Ilość faktur” nie ma — emulator nie obsługuje faktur.
				const zero = this.totals.gross.every((g) => g === 0) ? 1 : 0;
				ctx.own = this.reply(`50#X${this.printNo}/${zero}/0/0/0/`, true, ctx.conn);
			} else {
				this.log(ctx.conn, 'info', `#s tryb ${raw}: emulator go nie obsługuje — brak odpowiedzi.`);
				return;
			}
			this.lastError = 0; // s. 13, uwaga 2: #s zeruje kod błędu
		}
	},
	// s. 88–90: początek transakcji.
	$h: {
		checksum: true,
		run(ctx) {
			const p = ctx.cmd.params;
			if (![1, 2, 5].includes(p.length)) throw new Fail(E.PARAM);
			const declared = need(int(p[0], 0, 255), E.PARAM);
			const footerLines = p.length > 1 ? need(int(p[1], 0, 3), E.PARAM) : 0;
			if (p.length === 5) {
				if (p[2] !== '0') throw new Fail(E.PARAM);
				need(int(p[3], 0, 3), E.PARAM);
				need(int(p[4], 0, 1), E.PARAM);
			}
			const r = this.reader(ctx, true);
			readLines(r, footerLines, 40, E.PARAM); // wybór: długość linii dodatkowej jak w $x (40)
			if (p.length === 5) readLines(r, 1, 13, E.PARAM);
			// wybór: PDF nie podaje błędu `$h` w otwartej transakcji; numer z tabeli s. 298.
			if (this.tx) throw new Fail(E.ALREADY_STARTED);
			this.tx = { started: this.now().getTime(), declared, footerLines, lines: [], count: 0 };
			this.trf = false; // s. 8: TRF kasowany po poprawnym początku transakcji
		}
	},
	// s. 90–93: linia paragonu.
	$l: {
		checksum: true,
		run(ctx) {
			const p = ctx.cmd.params;
			if (p.length < 1 || p.length > 4) throw new Fail(E.PARAM);
			const no = need(int(p[0], 0, 255), E.PARAM);
			const kind = p.length > 1 ? need(int(p[1], 0, 4), E.PARAM) : 0;
			const desc = p.length > 2 ? need(int(p[2], 0, 16), E.PARAM) : 0;
			const withDescription = p.length > 3 ? need(int(p[3], 0, 1), E.PARAM) === 1 : false;
			const tx = this.tx;
			if (!tx) throw new Fail(E.NO_TRANSACTION);
			// s. 93, uwaga 1: numeracja ciągła, storno (0) też zajmuje numer.
			if (no !== 0 && no !== tx.count + 1) throw new Fail(E.PARAM);
			// wybór: w trybie blokowym pozycja ponad zadeklarowaną liczbę to „zły numer linii”.
			if (tx.declared > 0 && tx.count + 1 > tx.declared) throw new Fail(E.PARAM);

			const r = this.reader(ctx, true);
			const name = r.text();
			if (name === null || name.trim() === '' || [...name].length > NAME_MAX) throw new Fail(E.NAME);
			const qtyText = r.text();
			const qty = qtyText !== null && qtyText.length <= 16 ? parseQuantity(qtyText) : null;
			if (!qty || qty.digits === 0n) throw new Fail(E.QUANTITY); // wybór: ilość 0 odrzucona jak pusta
			const slot = this.slotOf(r.slashed());
			const price = parseAmount(r.slashed());
			if (price === null || price === 0) throw new Fail(E.PRICE); // wybór: cena 0 jak brak ceny
			const gross = parseAmount(r.slashed());
			if (gross === null || gross === 0) throw new Fail(E.VALUE); // s. 93: Brutto > 0
			if (lineValue(price, qty) !== gross) throw new Fail(E.VALUE); // s. 93, błąd 20 pkt 2
			// Wariant z dwoma parametrami ma pole Rabat zawsze, z trzema — Rabat i Nazwę rabatu
			// zawsze, z czterema — tylko gdy rodzaj ≠ 0 (tabele s. 90–91).
			const hasDiscount = p.length === 2 || p.length === 3 || (p.length === 4 && kind !== 0);
			const hasName = p.length === 3 || (p.length === 4 && kind !== 0);
			const rawDiscount = hasDiscount ? r.slashed() : null;
			const discountName = hasName ? r.text() : '';
			if (hasDiscount && rawDiscount === null) throw new Fail(E.VALUE);
			if (discountName === null || discountName.length > 40) throw new Fail(E.VALUE);
			if (withDescription) {
				const d = r.text();
				if (d === null || d.length > 160) throw new Fail(E.NAME);
			}
			let discount: Discount | null = null;
			if (kind !== 0) {
				// s. 92: 1 rabat kwotowy, 2 rabat procentowy, 3 dopłata kwotowa, 4 dopłata procentowa.
				const percent = kind === 2 || kind === 4;
				const raw = percent ? percentOf(rawDiscount, E.VALUE) : parseAmount(rawDiscount);
				if (raw === null || raw === 0) throw new Fail(E.VALUE);
				const size = percent ? Math.round((gross * raw) / 10000) : raw;
				const amount = kind <= 2 ? -size : size;
				if (gross + amount < 0) throw new Fail(E.VALUE); // s. 93: rabat nie może dać wyniku ujemnego
				discount = { kind, desc, raw, name: desc === 16 ? discountName : '', amount };
			}
			const storno = no === 0;
			const line = this.newLine({ no, name, qty, slot, price, gross, discount, storno });
			if (storno) {
				if (tx.declared > 0) throw new Fail(E.STORNO); // s. 93, błąd 22: storno w trybie blokowym
				if (this.groupsOf(tx.lines)[slot] + line.value < 0) throw new Fail(E.STORNO);
			} else this.checkProduct(name, slot, false);
			if (tx.declared === 0) this.requirePrinter(); // tryb ON-LINE: linie drukowane na bieżąco (s. 89)
			tx.lines.push(line);
			tx.count += 1;
		}
	},
	// s. 97–99: anulowanie (`0$e`) i standardowe zatwierdzenie (trzy warianty).
	$e: {
		checksum: true,
		run(ctx) {
			const p = ctx.cmd.params;
			if (![1, 2, 4, 6].includes(p.length)) throw new Fail(E.PARAM);
			const action = need(int(p[0], 0, 1), E.PARAM);
			if (action === 0) {
				// wybór: anulowanie bez otwartej transakcji to zwykłe potwierdzenie (PDF milczy).
				if (this.tx?.lines.length) this.requirePrinter();
				this.cancelTx(this.now());
				return;
			}
			const percentParam = p.length >= 2 && p[1] !== '' ? need(int(p[1], 0, 99), E.PARAM) : 0;
			const lines = p.length >= 4 ? need(int(p[2], 0, 3), E.PARAM) : 0;
			if (p.length >= 4) need(int(p[3], 0, 2), E.PARAM); // „Zakończenie” — ignorowane (s. 99)
			const kind = p.length === 6 ? need(int(p[4], 0, 2), E.PARAM) : 0;
			if (p.length === 6 && p[5] !== '1') throw new Fail(E.PARAM);
			if (!this.tx) throw new Fail(E.COMMIT_NO_TRANSACTION);
			const r = this.reader(ctx, true);
			const cashier = readLines(r, 1, 31, E.CASHIER)[0];
			readLines(r, lines, 40, E.CASHIER);
			const paid = parseAmount(r.slashed());
			if (paid === null) throw new Fail(E.PAYMENT);
			const razem = parseAmount(r.slashed());
			// s. 99, uwaga 1: gdy Rodzaj rabatu ≠ 0, parametr Rabat jest ignorowany.
			const percent = kind !== 0 ? (kind === 1 ? -1 : 1) * percentOf(r.slashed(), E.TOTAL) : percentParam ? -percentParam * 100 : null;
			checkLineCount(this);
			checkTotal(this, razem);
			const groups = this.applyDiscount(this.groupsOf(this.tx.lines), percent, null);
			const due = sumOf(groups);
			// s. 99: Wpłata 0 — bez napisów wpłata/reszta; płatność gotówką.
			const change = paid > due ? paid - due : 0;
			const payments = emptyPayments();
			payments[0] = due + change;
			this.commit(ctx, { groups, payments, names: [], change, cashier, register: '', systemNo: '', discountKind: kind || (percentParam ? 1 : 0), discountRaw: kind ? Math.abs(percent!) : percentParam * 100, discountName: '' });
		}
	},
	// s. 100–101: zatwierdzenie z formami płatności (1).
	$x: {
		checksum: true,
		run(ctx) {
			const p = ctx.cmd.params;
			if (p.length !== 11) throw new Fail(E.PARAM);
			const kind = need(int(p[3], 0, 2), E.PARAM);
			const flags = p.slice(4).map((f) => need(int(f, 0, 1), E.PARAM) === 1);
			const [fCash, fCard, fCheque, fVoucher, fIn, fOut, fChange] = flags;
			if (!this.tx) throw new Fail(E.COMMIT_NO_TRANSACTION);
			const r = this.reader(ctx, true);
			const cashier = readLines(r, 1, 31, E.CASHIER)[0];
			readLines(r, 5, 40, E.CASHIER);
			const [cardName, chequeName, voucherName] = readLines(r, 3, 16, E.CASHIER);
			const amounts = Array.from({ length: 9 }, () => r.slashed());
			const [razemT, rabatT, cashT, cardT, chequeT, voucherT, inT, outT, changeT] = amounts;
			const razem = parseAmount(razemT);
			const money_ = (t: string | null, on: boolean) => {
				if (!on) return 0;
				const v = parseAmount(t);
				if (v === null) throw new Fail(E.PAYMENT);
				return v;
			};
			const percent = kind !== 0 ? (kind === 1 ? -1 : 1) * percentOf(rabatT, E.TOTAL) : null;
			const cash = money_(cashT, fCash);
			const pays = [cash, money_(cardT, fCard), money_(chequeT, fCheque), money_(voucherT, fVoucher)];
			// wybór: emulator nie prowadzi kaucji, więc jedyna poprawna kwota przyjęcia/wydania to 0.
			if ((fIn && parseAmount(inT) !== 0) || (fOut && parseAmount(outT) !== 0)) throw new Fail(E.DEPOSIT);
			checkLineCount(this);
			checkTotal(this, razem);
			const groups = this.applyDiscount(this.groupsOf(this.tx.lines), percent, null);
			const due = sumOf(groups);
			// wybór: suma form płatności mniejsza od należności to błąd 26 („błąd jednej z kwot”).
			const paidTotal = sumOf(pays);
			if (paidTotal < due) throw new Fail(E.PAYMENT);
			// Flaga Reszta 1: drukarka przyjmuje przysłaną kwotę (s. 101); wybór: reszta tylko z gotówki.
			const change = fChange ? money_(changeT, true) : paidTotal - due;
			if (change > cash || paidTotal - change < due) throw new Fail(E.PAYMENT);
			const payments = emptyPayments();
			pays.forEach((v, i) => (payments[i] = v));
			const names = ['', cardName, chequeName, voucherName];
			this.commit(ctx, { groups, payments, names, change, cashier, register: '', systemNo: '', discountKind: kind, discountRaw: percent === null ? 0 : Math.abs(percent), discountName: '' });
		}
	},
	// s. 102–106: zatwierdzenie z formami płatności (2).
	$y: {
		checksum: true,
		run(ctx) {
			const p = ctx.cmd.params;
			if (p.length < 12) throw new Fail(E.PARAM);
			const lines = need(int(p[0], 0, 3), E.PARAM);
			need(int(p[1], 0, 3), E.PARAM); // Zakończenie
			need(int(p[2], 0, 1), E.PARAM); // Podsumowanie
			need(int(p[3], 0, 1), E.PARAM); // Znak DSP — ignorowany
			const kind = need(int(p[4], 0, 4), E.PARAM);
			const depositsIn = need(int(p[5], 0, 32), E.PARAM);
			const depositsOut = need(int(p[6], 0, 32), E.PARAM);
			const withSystemNo = need(int(p[7], 0, 1), E.PARAM) === 1;
			const forms = need(int(p[8], 0, 12), E.PARAM);
			const fChange = need(int(p[9], 0, 1), E.PARAM) === 1;
			const fCash = need(int(p[10], 0, 1), E.PARAM) === 1;
			if (p.length !== 12 + forms) throw new Fail(E.PARAM);
			// wybór: tabela 1.13 mówi „Typ płatności nr 1..5”, opis wymienia 1..8 — emulator przyjmuje 1..8.
			const types = p.slice(11, 11 + forms).map((t) => need(int(t, 1, 8), E.PARAM));
			const withDiscountName = need(int(p[11 + forms], 0, 1), E.PARAM) === 1;
			// wybór: emulator nie prowadzi kaucji (opakowań zwrotnych).
			if (depositsIn || depositsOut) throw new Fail(E.PARAM);
			if (!this.tx) throw new Fail(E.COMMIT_NO_TRANSACTION);
			const r = this.reader(ctx, true);
			const [register, cashier] = [readLines(r, 1, 8, E.CASHIER)[0], readLines(r, 1, 32, E.CASHIER)[0]];
			// Numer systemowy występuje zawsze (s. 106, uwaga 3); znaczenie ma przy fladze 1.
			const systemNo = readLines(r, 1, 512, E.CASHIER)[0];
			if (withSystemNo && !/^[#@]?\d{1,60}$/.test(systemNo)) throw new Fail(E.CASHIER);
			readLines(r, lines, 40, E.CASHIER);
			const formNames = readLines(r, forms, 24, E.CASHIER);
			const discountName = withDiscountName ? readLines(r, 1, 21, E.CASHIER)[0] : '';
			const razem = parseAmount(r.slashed());
			r.slashed(); // DSP — ignorowane (s. 105)
			const rabatT = r.slashed();
			const cashT = r.slashed();
			const formAmounts = Array.from({ length: forms }, () => parseAmount(r.slashed()));
			const changeT = r.slashed();
			if (razem === null) throw new Fail(E.TOTAL);
			// s. 104: 1 rabat %, 2 narzut %, 3 rabat kwotowy, 4 narzut kwotowy.
			let percent: number | null = null;
			let amount: number | null = null;
			if (kind === 1 || kind === 2) percent = (kind === 1 ? -1 : 1) * percentOf(rabatT, E.TOTAL);
			if (kind === 3 || kind === 4) {
				const v = parseAmount(rabatT);
				if (v === null || v === 0) throw new Fail(E.TOTAL);
				amount = kind === 3 ? -v : v;
			}
			const cash = fCash ? parseAmount(cashT) : 0;
			if (cash === null || formAmounts.some((a) => a === null)) throw new Fail(E.PAYMENT);
			checkLineCount(this);
			const total = checkTotal(this, razem);
			if (amount !== null && total + amount < 0) throw new Fail(E.TOTAL);
			const groups = this.applyDiscount(this.groupsOf(this.tx.lines), percent, amount);
			const due = sumOf(groups);
			const payments = emptyPayments();
			const names: string[] = [];
			types.forEach((t, i) => {
				payments[t] += formAmounts[i]!;
				names[t] ||= formNames[i];
			});
			// s. 105: bez form płatności Wpłatę wylicza drukarka (Flaga Wpłata = 0).
			if (!fCash && forms === 0) payments[0] = due;
			else payments[0] = cash;
			const paidTotal = sumOf(payments);
			if (paidTotal < due) throw new Fail(E.PAYMENT); // wybór: niedopłata = błąd 26
			const change = paidTotal - due;
			if (change > payments[0]) throw new Fail(E.PAYMENT); // wybór: reszta tylko z gotówki
			// Flaga Reszta 1: Reszta „w celach kontrolnych” (s. 105) — musi się zgadzać.
			if (fChange && parseAmount(changeT) !== change) throw new Fail(E.PAYMENT);
			const discountRaw = percent !== null ? Math.abs(percent) : amount !== null ? Math.abs(amount) : 0;
			this.commit(ctx, { groups, payments, names, change, cashier, register, systemNo: withSystemNo ? systemNo : '', discountKind: kind, discountRaw, discountName });
		}
	},
	// s. 76: sterowanie wyświetlaczem / szufladą — bez sumy kontrolnej (s. 10, uwaga 1).
	$d: {
		checksum: false,
		run(ctx) {
			this.log(ctx.conn, 'info', 'Wyświetlacz/szuflada ($d): emulator przyjmuje rozkaz i nic nie robi.');
		}
	},
	// s. 133–135: raport dobowy.
	'#r': {
		checksum: true,
		async run(ctx) {
			const p = ctx.cmd.params;
			const now = this.now();
			if (p.length === 4) {
				if (p[0] !== '1') throw new Fail(E.PARAM);
				const [yy, mm, dd] = p.slice(1).map((x) => int(x, 0, 99));
				// s. 134, błąd 7: data musi zgadzać się z zegarem drukarki.
				if (yy === null || 2000 + yy !== now.getFullYear() || mm !== now.getMonth() + 1 || dd !== now.getDate()) throw new Fail(E.DATE);
			} else if (!(p.length === 0 || (p.length === 1 && p[0] === '0'))) throw new Fail(E.PARAM);
			// wybór: PDF nie podaje błędu raportu przy otwartej transakcji; numer z tabeli s. 298.
			if (this.tx) throw new Fail(E.WRONG_MODE);
			const date = fmtDate(now);
			const zero = this.totals.gross.every((g) => g === 0) && this.totals.cancelledCount === 0;
			// s. 135, uwaga 3. Błąd 35 („zerowy stan totalizerów”) PDF wymienia, ale nie mówi kiedy;
			// uwaga 3 opisuje totalizery zerowe przez 36, więc emulator 35 nie zgłasza.
			if (zero && this.dailyReports.some((d) => d.date === date)) throw new Fail(E.ZERO_TOTALS_TODAY);
			if (p.length === 0) {
				// s. 135, uwaga 1: wariant bez daty wymaga potwierdzenia z klawiatury.
				const yes = await this.confirm('RAPORT DOBOWY? — TAK / NIE');
				if (!yes) throw new Fail(E.KEYBOARD_ABORT);
			}
			this.requirePrinter();
			const entry: DailyEntry = { no: this.dailyReports.length + 1, date, totals: this.totals };
			this.dailyReports.push(entry);
			this.printTape('daily', `RAPORT FISKALNY DOBOWY NR ${entry.no}`, [lr('DATA', date), DIVIDER, ...salesBlock(this.vat, entry.totals), DIVIDER, ...receiptCounters(entry.totals)]);
			this.totals = emptyTotals();
		}
	},
	// s. 135–136: raport okresowy po datach albo po numerach.
	'#o': {
		checksum: true,
		run(ctx) {
			const p = ctx.cmd.params;
			const r = this.reader(ctx, true);
			let reports: DailyEntry[];
			let kind: number;
			let range: string;
			if (p.length === 6 || p.length === 7) {
				kind = p.length === 7 && p[6] !== '' ? need(int(p[6], 0, 99), E.PARAM) : 0;
				// wybór: rozliczeniowe 96/97 emulator odrzuca jak zły parametr — nie umie ich wydrukować.
				if (![0, 1, 6, 7].includes(kind)) throw new Fail(E.PARAM);
				const date = (y: string, m: string, d: string) => {
					const [yy, mm, dd] = [int(y, 0, 99), int(m, 1, 12), int(d, 1, 31)];
					if (yy === null || mm === null || dd === null) throw new Fail(E.PARAM);
					const dt = new Date(2000 + yy, mm - 1, dd);
					if (dt.getDate() !== dd) throw new Fail(E.PARAM);
					return fmtDate(dt);
				};
				const from = date(p[0], p[1], p[2]);
				const to = date(p[3], p[4], p[5]);
				if (to < from) throw new Fail(E.PARAM); // s. 136, błąd 4
				reports = this.dailyReports.filter((d) => d.date >= from && d.date <= to);
				range = `${from} – ${to}`;
			} else if (p.length === 1) {
				kind = need(int(p[0], 0, 255), E.PARAM);
				if (![16, 17].includes(kind)) throw new Fail(E.PARAM); // wybór: 96, 97, 100 — nie emulowane
				const a = parseAmount(r.slashed());
				const b = parseAmount(r.slashed());
				if (a === null || b === null || a % 100 || b % 100) throw new Fail(E.PARAM);
				const [n1, n2] = [a / 100, b / 100];
				if (n2 < n1) throw new Fail(E.PARAM);
				reports = this.dailyReports.filter((d) => d.no >= n1 && d.no <= n2);
				range = `NR ${n1} – ${n2}`;
			} else throw new Fail(E.PARAM_COUNT);
			// s. 136, błąd 4: „brak zapisu w module fiskalnym dla podanego zakresu”.
			if (!reports.length) throw new Fail(E.PARAM);
			this.requirePrinter();
			const sum = emptyTotals();
			for (const d of reports) addTotals(sum, d.totals);
			const fiscal = kind === 0 || kind === 6 || kind === 16;
			const title = fiscal ? (kind === 6 ? 'RAPORT FISKALNY MIESIĘCZNY' : 'RAPORT FISKALNY OKRESOWY') : 'PODSUMOWANIE SPRZEDAŻY (NIEFISKALNE)';
			this.printTape(fiscal ? 'periodic' : 'summary', title, [
				lr('ZAKRES', range),
				lr('RAPORTY DOBOWE', `${reports[0].no} – ${reports.at(-1)!.no}`),
				DIVIDER,
				...(fiscal ? reports.flatMap((d) => [lr(`RAPORT DOBOWY NR ${d.no}`, d.date), ...salesBlock(this.vat, d.totals), DIVIDER]) : []),
				center('PODSUMOWANIE'),
				...salesBlock(this.vat, sum),
				DIVIDER,
				...receiptCounters(sum)
			]);
		}
	},
	// s. 185–188: dane ostatniego paragonu.
	'?l': {
		checksum: true,
		run(ctx) {
			const p = ctx.cmd.params;
			const kind = int(p[0], 0, 255);
			const no = p.length > 1 ? int(p[1], 0, 255) : 0;
			const tx = this.tx;
			const s = this.last;
			const empty = () => (ctx.own = this.reply(`${kind ?? 0}?l`, true, ctx.conn));
			if (kind === null || no === null) return void empty();
			// Otwarty paragon jest „ostatnim” ze stanem 1 (s. 185: „1 – otwarty”). wybór: numer
			// paragonu otwartego to numer, który dostanie po zatwierdzeniu.
			const lines = tx ? tx.lines : (s?.lines ?? []);
			if (kind === 0) {
				if (!tx && !s) return void (ctx.own = this.reply(`0?l0/0/0/${fmtSeconds(this.now())}\r0/\r\r\r0/0/0/0.00/0/0.00/\r0.00/0/0.00/0.00/0.00/${'0.00/'.repeat(10)}${'\r'.repeat(7)}0.00/0.00/0.00/`, true, ctx.conn));
				const total = sumOf(lines.map((l) => l.value));
				const state = tx ? 1 : s!.state;
				const number = tx ? this.receiptNo + 1 : s!.number;
				const at = tx ? new Date(tx.started) : s!.at;
				const printNo = tx ? 0 : s!.printNo;
				const due = tx ? total : s!.due;
				const pay = tx ? emptyPayments() : s!.payments;
				const names = tx ? [] : s!.paymentNames;
				// Pola 24–33 (s. 186): gotówka, karta, czek, bon, inna, kredyt, konto, waluta, przelew, gotówka euro.
				const amounts = [...pay.slice(0, 9), 0].map((v) => `${formatAmount(v)}/`).join('');
				const nameFields = [1, 2, 3, 4, 5, 6, 8].map((i) => `${names[i] ?? ''}\r`).join('');
				const discount = tx ? '0/0.00/\r' : `${s!.discountKind}/${formatAmount(s!.discountRaw)}/${s!.discountName}\r`;
				ctx.own = this.reply(
					`0?l${state}/0/${number}/${fmtSeconds(at)}\r${printNo}/${tx ? '' : s!.systemNo}\r${tx ? '' : s!.register}\r${tx ? '' : s!.cashier}\r` +
						`${lines.length}/0/${pay.filter((v) => v).length}/${formatAmount(total)}/${discount}` +
						`${formatAmount(due)}/0/0.00/0.00/${formatAmount(due)}/${amounts}${nameFields}0.00/${formatAmount(tx ? 0 : s!.change)}/0.00/`,
					true,
					ctx.conn
				);
			} else if (kind === 1) {
				// wybór: pozycje numerowane od 1, jak numery linii `$l`.
				const l = lines[no - 1];
				if (!l) return void empty();
				const sign = l.storno ? '-' : '';
				const d = l.discount;
				const pct = d ? (d.kind === 2 || d.kind === 4 ? d.raw : Math.round((Math.abs(d.amount) * 10000) / l.gross)) : 0;
				ctx.own = this.reply(
					`1?l${no}/${l.name}\r\r${sign}${l.qty.text}\r${LETTERS[l.slot]}/${formatAmount(l.price)}/${formatAmount(l.storno ? -l.gross : l.gross)}/` +
						`${d?.kind ?? 0}/${d?.desc ?? 0}/${formatAmount(d?.raw ?? 0)}/${d?.name ?? ''}\r${formatAmount(pct)}/${formatAmount(l.value)}/`,
					true,
					ctx.conn
				);
			} else if (kind === 3) {
				// Kody s. 188: 0 gotówka … 6 konto, 7 przelew, 8 gotówka euro, 9 mobilna. wybór:
				// waluta z `$y` (typ 7) idzie pod kod 8, przelew (typ 8) pod 7.
				const used = (tx ? [] : s ? s.payments.flatMap((v, t) => (v ? [t] : [])) : []) as number[];
				const t = used[no - 1];
				if (t === undefined) return void empty();
				const code = t === 7 ? 8 : t === 8 ? 7 : t;
				ctx.own = this.reply(`3?l${no}/${code}/${formatAmount(s!.payments[t])}/${s!.paymentNames[t] || PAYMENT_LABELS[t]}\r`, true, ctx.conn);
			} else {
				// Rodzaj 2 (kaucje) — emulator ich nie ma; 4–6 — nie emulowane: pusty pakiet jak poza zakresem.
				empty();
			}
		}
	}
};

const THERMAL_CONTROLS: Control[] = [
	{ key: 'noPaper', label: 'Brak papieru (DLE: PE; druk odmawia błędem 1037)', type: 'checkbox', group: 'fault' },
	{ key: 'mechanism', label: 'Błąd mechanizmu (DLE: ERR; druk odmawia błędem 1086)', type: 'checkbox', group: 'fault' },
	{ key: 'refuseCommand', label: 'Odmów rozkazu', type: 'text', group: 'fault', placeholder: 'np. $e' },
	{ key: 'refuseCode', label: 'Kodem', type: 'number', group: 'fault', min: 1, max: 9999 },
	{ key: 'delaySeconds', label: 'Opóźnienie [s]', type: 'number', group: 'fault', min: 0, max: 120, step: 0.5 },
	{ key: 'silentAfterCommit', label: 'Cisza po zatwierdzeniu (paragon wydrukowany, brak #Z)', type: 'checkbox', group: 'fault' },
	{ key: 'dropAfterCommit', label: 'Zerwanie połączenia po zatwierdzeniu', type: 'checkbox', group: 'fault' },
	{ key: 'offline', label: 'Nie odpowiada (cisza, także na ENQ i DLE)', type: 'checkbox', group: 'fault' },
	{
		key: 'badChecksum',
		label: 'Zła suma kontrolna w odpowiedzi',
		type: 'select',
		group: 'fault',
		options: [
			['off', 'wyłączona'],
			['replies', 'każda odpowiedź z sumą (@s, 2#X, 50#X, ?l)']
		]
	},
	{
		key: 'codePage',
		label: 'Strona kodowa połączenia (opcje 91/92, s. 200)',
		type: 'select',
		group: 'setting',
		options: CODE_PAGES.map((c) => [c, CODE_PAGE_LABELS[c]])
	}
];
