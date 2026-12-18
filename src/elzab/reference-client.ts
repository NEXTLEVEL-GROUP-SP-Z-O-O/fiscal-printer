// Klient referencyjny ElzabSTX dla drukarek online — wzór 1:1 dla sterownika Front Desku (Dart).
// Trzy kroki: kontrola przed pobraniem pieniędzy (same odczyty), paragon, rozstrzygnięcie wyniku.
// Zasada nadrzędna: po wysłaniu `LCL|RA` klient nigdy sam nie drukuje ponownie. Wynik to tylko
// „wyszedł” albo „nie wyszedł” (każdy z kompletem dowodów) albo „do sprawdzenia ręcznie”.
// Numery stron jak w docs/elzab.md: „p. s.” podstawy, „s.” dokument główny, „błędy s.” lista błędów.
import { decodeText, encodeText, type CodePage } from '../core/codepage.ts';
import { ElzabStream, buildFrame, formatPrice, lineValue } from './protocol.ts';

const GS = '\x1d';
const RS = '\x1e';

/** Pozycja: nazwa, stawka A–G, stawka oczekiwana w zapisie `FTR` (`23,00`, `=`), ilość z przecinkiem, cena w groszach. */
export type Line = { name: string; rate: string; vat: string; qty: string; price: number };
/** Płatność: rodzaj online `X` (s. 32–33: 1 gotówka, 2 karta, 4–10), nazwa, kwota w groszach. */
export type Payment = { kind: number; name: string; amount: number };
/** Dana klienta e-paragonu (`LCD`, s. 86–87): typ 1–6 (s. 42–43), wartość, bit druku na paragonie. */
export type CustomerData = { type: number; value: string; print?: boolean };
/**
 * E-paragon (ONLINE_ver_2 i nowsze). [customer] — co najmniej jedna dana klienta: bez niej drukarka nie ma adresata
 * (wybór emulatora, dokument zostawia decyzję Serwerowi Producenta, s. 88). [electronicOnly] — `LOR` z Z = 1 (bez papieru);
 * bez tego paragon wychodzi też na papierze. [qr] — `LOR` z Y = 1 (kod QR z linkiem).
 */
export type EReceipt = { customer: CustomerData[]; electronicOnly?: boolean; qr?: boolean };
/** [delivered] — `YJR` wskazuje ten paragon (`null` — odczyt się nie udał); [paper] — czy paragon wyszedł na papierze. */
export type EReceiptOutcome = { delivered: boolean | null; paper: boolean };
/** Paragon. [change] — reszta w gotówce, w groszach. [nip] — NIP nabywcy (`LNP`, s. 73). */
export type Receipt = { lines: Line[]; payments: Payment[]; change?: number; nip?: string; ereceipt?: EReceipt };

export type Outcome =
	| { result: 'printed'; receiptNo: number; day: number; ereceipt?: EReceiptOutcome }
	| { result: 'not_printed'; reason: string }
	| { result: 'manual'; reason: string };

export type Check = { ok: true } | { ok: false; reason: string };

/** Gniazdo: zapis, odczyt kawałka z limitem czasu (`null` — cisza albo zamknięte), zamknięcie. */
export interface Link {
	write(bytes: Uint8Array): void;
	read(ms: number): Promise<Uint8Array | null>;
	close(): void;
	readonly closed: boolean;
}

export type Connect = () => Promise<Link>;

/** Połączenie TCP z drukarką (tryb serwera drukarki, bez szyfrowania — s. 154–155). */
export function tcp(host: string, port: number): Connect {
	return async () => {
		const chunks: Uint8Array[] = [];
		let wake: (() => void) | null = null;
		const link = {
			closed: false,
			socket: null as Awaited<ReturnType<typeof Bun.connect>> | null,
			write(bytes: Uint8Array) {
				link.socket!.write(bytes);
			},
			async read(ms: number) {
				if (!chunks.length && !link.closed) {
					await new Promise<void>((resolve) => {
						const timer = setTimeout(resolve, ms);
						wake = () => {
							clearTimeout(timer);
							resolve();
						};
					});
					wake = null;
				}
				return chunks.shift() ?? null;
			},
			close() {
				link.closed = true;
				link.socket?.end();
			}
		};
		link.socket = await Bun.connect({
			hostname: host,
			port,
			socket: {
				data(_s, data) {
					chunks.push(Uint8Array.from(data));
					wake?.();
				},
				close() {
					link.closed = true;
					wake?.();
				},
				error() {
					link.closed = true;
					wake?.();
				}
			}
		});
		return link;
	};
}

/** Ramka rozkazu: nagłówek = sam command_id (p. s. 7–8), CRC liczone z FS (p. s. 8). */
export const encodeCommand = (id: number, data: string, page: CodePage) => buildFrame(String(id), encodeText(data, page));

type Answer =
	| { kind: 'ok'; fields: string[] }
	| { kind: 'error'; code: string }
	/** Status transmisji inny niż SA (p. s. 8–9): rozkaz nie wykonany. */
	| { kind: 'status'; status: string }
	/** Cisza, zerwane połączenie albo tylko ramki ze złą sumą lub cudzym id. */
	| { kind: 'none' };

const describe = (a: Answer) => (a.kind === 'error' ? `błąd ${a.code}` : a.kind === 'status' ? `status ${a.status}` : a.kind === 'none' ? 'brak odpowiedzi' : 'ok');
const field = (fields: string[], desc: string) => fields.find((f) => f.startsWith(desc))?.slice(1);
const sub = (content: string | undefined, desc: string) => content?.split(RS).find((f) => f.startsWith(desc))?.slice(1);
/** Liczba całkowita z odpowiedzi (p. s. 4: zera i spacje na brzegach dozwolone). */
const int = (text: string | undefined) => (text !== undefined && /^ *\d+ *$/.test(text) ? Number(text) : null);
/** Kwota `<price_type>` (s. 11) → grosze. */
const minor = (text: string | undefined) => {
	const m = text === undefined ? null : /^ *(\d+),(\d\d) *$/.exec(text);
	return m ? Number(m[1]) * 100 + Number(m[2]) : null;
};
/** `<bit_type>` (s. 10). */
const flag = (text: string | undefined) => (text !== undefined && text.length === 1 ? ('1tTyY'.includes(text) ? true : '0nNfF'.includes(text) ? false : null) : null);
/** Ilość do 5 cyfr po przecinku (s. 9) → stutysięczne. */
const qtyScaled = (qty: string) => {
	const m = /^(\d{1,7})(?:,(\d{1,5}))?$/.exec(qty);
	return m ? Number(m[1]) * 100000 + Number((m[2] ?? '').padEnd(5, '0')) : null;
};
const lineTotal = (l: Line) => lineValue(l.price, qtyScaled(l.qty) ?? 0);
export const receiptTotal = (r: Receipt) => r.lines.reduce((s, l) => s + lineTotal(l), 0);

/** Stan do porównania przed i po: doba, numer paragonu, liczniki dobowe, kwota paragonów. */
type Snapshot = { day: number; receiptNo: number; receipts: number; cancelled: number; gross: number };
type Bits = Map<number, bigint>;
const bit = (bits: Bits, pkg: number, n: number) => (((bits.get(pkg) ?? 0n) >> BigInt(n)) & 1n) === 1n;

/** Zestaw 2 `ySR` (s. 159–162): bity, przy których klient nie zaczyna sprzedaży. */
const BLOCKING_2: Record<number, string> = { 3: 'tryb szkoleniowy', 68: 'otwarty paragon', 79: 'należy wykonać raport dobowy', 87: 'sprzedaż zablokowana', 90: 'ograniczone działanie', 115: 'zaległy raport dobowy' };
/** Zestaw 3 `ySR` (s. 163): 1 brak papieru, 2 awaria, 3 przerwany wydruk czeka, 4 podniesiona głowica. */
const BLOCKING_3: Record<number, string> = { 1: 'brak papieru', 2: 'awaria drukarki', 3: 'przerwany wydruk czeka w drukarce', 4: 'podniesiona głowica' };
const PAYMENT_KINDS = [1, 2, 4, 5, 6, 7, 8, 9, 10]; // s. 32–33; 3 (waluta obca) nie dla LBP
const CODE_PAGES: Record<string, CodePage> = { CP1250: 'cp1250', CP852: 'cp852', MAZOVIA: 'mazovia' }; // s. 51

export type ClientOptions = {
	/** Limit odpowiedzi na odczyt i pozycję [ms]. Dokument go nie podaje. */
	timeoutMs?: number;
	/** Limit odpowiedzi na `LCL` [ms] — zamknięcie drukuje paragon. */
	commitTimeoutMs?: number;
	/** Ile razy ponowić rozkaz po `SL` (p. s. 9: nie przyjęty) i ile odczekać [ms]. */
	busyRetries?: number;
	busyWaitMs?: number;
	/** Ile razy odczytać `YJR` po e-paragonie, zanim uznamy go za niepotwierdzony (domyślnie 4), i ile odczekać między odczytami [ms] (500). */
	yjrReads?: number;
	yjrWaitMs?: number;
	/** Pierwszy command_id. Musi rosnąć także po restarcie sterownika, stąd domyślnie z zegara. */
	firstId?: number;
};

export class ElzabClient {
	private link: Link | null = null;
	private stream = new ElzabStream();
	private frames: { id: number; status: string; data: Uint8Array; crc: boolean }[] = [];
	private id: number;
	private codePage: CodePage = 'cp1250';
	/** <line_max_len> — przed odczytem `XHR|n` najmniejsza wartość z s. 8 (42). */
	private lineMax = 42;
	readonly log: string[] = [];

	constructor(
		private connect: Connect,
		private opts: ClientOptions = {}
	) {
		// shortcut: id z milisekund zegara rośnie szybciej niż liczba rozkazów; po ~11 dniach licznik
		// się zawija — Dart zapisuje ostatni id na dysku.
		this.id = opts.firstId ?? (Date.now() % 999_000_000) + 1;
	}

	close() {
		this.link?.close();
		this.link = null;
	}

	/** Kontrola przed pobraniem pieniędzy — same odczyty, nic się nie drukuje. */
	async check(receipt: Receipt): Promise<Check> {
		// ySR odpowiada: CRC z FS i STX na tym porcie działają, urządzenie jest online (s. 54: inaczej błąd 1).
		const bits = await this.status();
		if (!bits) return { ok: false, reason: 'drukarka nie odpowiada na ySR (port, protokół, CRC albo nie online)' };
		for (const [n, why] of Object.entries(BLOCKING_2)) if (bit(bits, 2, Number(n))) return { ok: false, reason: why };
		for (const [n, why] of Object.entries(BLOCKING_3)) if (bit(bits, 3, Number(n))) return { ok: false, reason: why };
		if (!bit(bits, 3, 5)) return { ok: false, reason: 'drukarka niesprawna (bit 5 zestawu 3)' };

		const service = await this.ask('YiR\x1dA1');
		if (service.kind !== 'ok') return { ok: false, reason: `YiR: ${describe(service)}` };
		const params = field(service.fields, 'D');
		if (sub(params, 'A') !== 'STX' || flag(sub(params, 'D')) !== true || flag(sub(params, 'E')) !== false) {
			return { ok: false, reason: 'socket musi pracować jako serwer STX bez szyfrowania (s. 154–155)' };
		}
		const language = await this.ask('XHR\x1dw');
		const page = language.kind === 'ok' ? CODE_PAGES[sub(field(language.fields, 'w'), 'A') ?? ''] : undefined;
		if (!page) return { ok: false, reason: `nieznana strona kodowa (XHR w): ${describe(language)}` };
		this.codePage = page;
		const printing = await this.ask('XHR\x1dn');
		const lineMax = printing.kind === 'ok' ? int(sub(field(printing.fields, 'n'), 'C')) : null;
		if (!lineMax) return { ok: false, reason: `brak długości linii (XHR n): ${describe(printing)}` };
		this.lineMax = lineMax;

		if (receipt.ereceipt) {
			// s. 141: stan usługi e-paragonu z drukarki; wyłączona usługa przy Z = 1 zostawiłaby klienta bez dokumentu.
			const state = await this.ask(`YSS${GS}A1`);
			if (state.kind !== 'ok' || int(field(state.fields, 'C')) !== 1) return { ok: false, reason: `usługa e-paragonu (YSS): ${state.kind === 'ok' ? `stan ${field(state.fields, 'C')}` : describe(state)}` };
		}
		const rates = await this.ask('FTR');
		const table = rates.kind === 'ok' ? (field(rates.fields, 'A') ?? '').split(RS) : [];
		const possible = await this.ask('LPC');
		if (possible.kind !== 'ok' || int(field(possible.fields, 'B')) !== 0) return { ok: false, reason: `LPC: ${possible.kind === 'ok' ? `kod ${field(possible.fields, 'B')}` : describe(possible)}` };
		return this.validate(receipt, table);
	}

	/** Paragon po pobraniu pieniędzy. Nigdy nie drukuje drugi raz — niepewny wynik to „manual”. */
	async print(receipt: Receipt): Promise<Outcome> {
		const ready = await this.check(receipt);
		if (!ready.ok) return { result: 'not_printed', reason: ready.reason };
		const before = await this.snapshot();
		if (!before) return { result: 'not_printed', reason: 'brak odczytu stanu przed paragonem' };
		const total = receiptTotal(receipt);
		const e = receipt.ereceipt;
		const steps: string[] = [];
		// Dane klienta trwają w drukarce po paragonie, a dokument nie mówi, kiedy drukarka je zapomina (s. 86–87):
		// przed KAŻDĄ sprzedażą kasujemy wszystkie typy, także gdy to zwykły paragon — inaczej niósłby e-mail poprzedniego
		// klienta i drukarka wysłałaby drugi e-dokument na jego adres. Typy tej sprzedaży (jeśli to e-paragon) zapisujemy w tej samej ramce.
		steps.push(this.customerFrame(e?.customer ?? []));
		steps.push(`LOR${e?.electronicOnly ? `${GS}Z1` : ''}${e?.qr ? `${GS}Y1` : ''}`);
		if (receipt.nip) steps.push(`LNP${GS}OA${receipt.nip}`); // wybór: zaraz po LOR, przed pozycjami (s. 73 milczy)
		// Jedna pozycja na rozkaz: niepodzielność wielu pozycji nie jest opisana (s. 60).
		for (const l of receipt.lines) steps.push(`LIT${GS}GA${l.name}${RS}B${l.rate}${RS}C${l.qty}${RS}D${formatPrice(l.price)}${RS}E${formatPrice(lineTotal(l))}`);
		receipt.payments.forEach((p, i) => steps.push(`LBP${GS}KA${i + 1}${RS}B${p.name}${RS}C${formatPrice(p.amount)}${RS}X${p.kind}`));
		if (receipt.change) steps.push(`LBP${GS}KA1${RS}BRESZTA${RS}C${formatPrice(receipt.change)}${RS}D0${RS}X1`);
		for (const step of steps) {
			const a = await this.ask(step);
			// Drukarka sprzed ONLINE_ver_2 nie zna LCD (błąd 1), więc nie ma też gdzie trzymać danych klienta — przy zwykłym
			// paragonie to nie przeszkoda. Przy e-paragonie brak LCD to odmowa, bo adresata nie da się przekazać.
			if (a.kind === 'error' && a.code === '1' && step.startsWith('LCD') && !e) {
				this.note('LCD: drukarka nie zna rozkazu (starsza niż ONLINE_ver_2) — brak danych klienta do skasowania');
				continue;
			}
			if (a.kind !== 'ok') return this.resolve(before, total, false, `${step.slice(0, 3)}: ${describe(a)}`, e);
		}
		// LCL|RA wysyłany raz: bez SL-ponowienia i bez powtórki po błędzie.
		const closed = await this.send(`LCL${GS}RA${formatPrice(total)}`, this.opts.commitTimeoutMs ?? 10_000);
		return this.resolve(before, total, true, closed.kind === 'ok' ? null : `LCL: ${describe(closed)}`, e);
	}

	/** `LCD` z danymi tej sprzedaży i pustą wartością dla pozostałych typów 1–6 (pusta wartość kasuje, s. 86). */
	private customerFrame(mine: CustomerData[]): string {
		const byType = new Map(mine.map((c) => [c.type, c]));
		return `LCD${[1, 2, 3, 4, 5, 6].map((t) => `${GS}AA${t}${RS}B${byType.get(t)?.value ?? ''}${RS}C${byType.get(t)?.print ? 1 : 0}`).join('')}`;
	}

	/**
	 * Rozstrzygnięcie samymi odpowiedziami drukarki. [sent] — `LCL|RA` wysłany; [failure] — null,
	 * gdy przyszła odpowiedź z pustym błędem i własnym id. Paragon otwarty jest anulowany, a wynik
	 * `LCL|RB` nie rozstrzyga niczego — rozstrzyga ponowny odczyt (S1 audytu).
	 */
	private async resolve(before: Snapshot, total: number, sent: boolean, failure: string | null, e?: EReceipt): Promise<Outcome> {
		const why = failure ?? 'odpowiedź bez błędu';
		let bits = await this.status();
		if (!bits) return { result: 'manual', reason: `${why}; brak odczytu ySR` };
		if (bit(bits, 2, 68)) {
			this.note(`otwarty paragon — LCL|RB: ${describe(await this.ask(`LCL${GS}RB`))}`);
			bits = await this.status();
			if (!bits || bit(bits, 2, 68)) return { result: 'manual', reason: `${why}; paragon dalej otwarty` };
			// Dane klienta z anulowanego paragonu zostają w drukarce (s. 86 milczy) — kasujemy je od razu, nie dopiero przy następnej sprzedaży.
			this.note(`po anulowaniu — LCD kasujące: ${describe(await this.ask(this.customerFrame([])))}`);
		}
		const after = await this.snapshot();
		if (!after) return { result: 'manual', reason: `${why}; brak odczytu stanu po paragonie` };
		if (after.day !== before.day) return { result: 'manual', reason: `${why}; zmiana doby ${before.day} → ${after.day}` };
		if (bit(bits, 3, 3)) return { result: 'manual', reason: `${why}; przerwany wydruk czeka w drukarce (zestaw 3 bit 3)` };
		const d = { no: after.receiptNo - before.receiptNo, receipts: after.receipts - before.receipts, cancelled: after.cancelled - before.cancelled, gross: after.gross - before.gross };
		const evidence = `SER ${before.receiptNo}→${after.receiptNo}, paragony +${d.receipts}, anulowane +${d.cancelled}, kwota +${formatPrice(d.gross)}, bit 74 ${bit(bits, 2, 74) ? 1 : 0}`;
		if (sent && d.no === 1 && d.receipts === 1 && d.cancelled === 0 && d.gross === total && bit(bits, 2, 74)) {
			if (failure) this.note(`${failure}, ale dowody: paragon wyszedł (${evidence})`);
			if (!e) return { result: 'printed', receiptNo: after.receiptNo, day: after.day };
			// s. 88: YJR wskazuje ostatni paragon przesłany do Serwera Producenta; samo przyjęcie LCL niczego nie dowodzi.
			// Dokument nie mówi, kiedy YJR się aktualizuje, więc jeden odczyt bez zmiany nie dowodzi niedostarczenia: czytamy
			// kilka razy. `delivered: false` znaczy „po tylu odczytach YJR nie wskazuje tego paragonu”, nie „na pewno nie wysłany”.
			let delivered: boolean | null = null;
			const reads = this.opts.yjrReads ?? 4;
			for (let i = 0; i < reads && delivered !== true; i++) {
				if (i > 0) await Bun.sleep(this.opts.yjrWaitMs ?? 500);
				const sentTo = await this.ask(`YJR${GS}A`);
				const pair = sentTo.kind === 'ok' ? field(sentTo.fields, 'A') : undefined;
				if (pair !== undefined) delivered = int(sub(pair, 'A')) === after.receiptNo && int(sub(pair, 'B')) === after.day;
			}
			const paper = !e.electronicOnly;
			if (!paper && delivered !== true) return { result: 'manual', reason: `paragon w pamięci (${evidence}), ale e-paragon ${delivered === false ? 'nie dostarczony' : 'bez odczytu YJR'} i papier nie wyszedł (Z = 1) — klient bez dokumentu` };
			return { result: 'printed', receiptNo: after.receiptNo, day: after.day, ereceipt: { delivered, paper } };
		}
		if (failure && d.no === 0 && d.receipts === 0 && d.gross === 0 && (d.cancelled === 0 || d.cancelled === 1)) return { result: 'not_printed', reason: `${failure} (${evidence})` };
		return { result: 'manual', reason: `${why}; dowody niezgodne: ${evidence}` };
	}

	/** Pozycje, stawki i płatności przed pobraniem pieniędzy (s. 8, 11, 14, 32–33, 61, 68). */
	private validate(r: Receipt, rates: string[]): Check {
		const printable = (t: string, max: number) => [...t].length >= 1 && [...t].length <= max && ![...t].some((c) => c.charCodeAt(0) < 0x20);
		if (!r.lines.length) return { ok: false, reason: 'paragon bez pozycji' };
		for (const l of r.lines) {
			if (!printable(l.name, this.lineMax)) return { ok: false, reason: `nazwa „${l.name}”: 1–${this.lineMax} znaków drukowalnych` };
			const rate = rates.find((x) => x.startsWith(l.rate))?.slice(1);
			if (!/^[A-G]$/.test(l.rate) || rate === undefined || rate === '?' || rate !== l.vat) return { ok: false, reason: `stawka ${l.rate}: w drukarce ${rate ?? 'brak'}, oczekiwana ${l.vat}` };
			const qty = qtyScaled(l.qty);
			if (!qty || !Number.isInteger(l.price) || l.price <= 0 || lineTotal(l) <= 0) return { ok: false, reason: `pozycja „${l.name}”: ilość, cena albo wartość` };
		}
		const total = receiptTotal(r);
		if (r.payments.length > 7) return { ok: false, reason: 'najwyżej 7 płatności (s. 7)' };
		for (const p of r.payments) {
			if (!PAYMENT_KINDS.includes(p.kind) || !printable(p.name, this.lineMax - 22) || !Number.isInteger(p.amount) || p.amount <= 0) return { ok: false, reason: `płatność „${p.name}”` };
		}
		const paid = r.payments.reduce((s, p) => s + p.amount, 0) - (r.change ?? 0);
		if (r.payments.length && paid !== total) return { ok: false, reason: `płatności ${formatPrice(paid)} ≠ suma ${formatPrice(total)}` };
		if (r.nip !== undefined && !printable(r.nip, this.lineMax)) return { ok: false, reason: 'NIP nabywcy' };
		const e = r.ereceipt;
		if (e) {
			if (!e.customer.length) return { ok: false, reason: 'e-paragon: brak danych klienta (LCD) — drukarka nie ma adresata' };
			const seen = new Set<number>();
			for (const c of e.customer) {
				if (!Number.isInteger(c.type) || c.type < 1 || c.type > 6 || seen.has(c.type)) return { ok: false, reason: `e-paragon: typ danej klienta ${c.type} (1–6, bez powtórzeń)` };
				seen.add(c.type);
				if (!printable(c.value, c.type === 1 ? 20 : 200)) return { ok: false, reason: `e-paragon: wartość danej typu ${c.type} (1–${c.type === 1 ? 20 : 200} znaków drukowalnych)` };
			}
		}
		return { ok: true };
	}

	/** `ySR` bez pola: zestawy 1–3 (s. 170–171), `S` = `A` numer, RS, `B` liczba szesnastkowa. */
	private async status(): Promise<Bits | null> {
		const a = await this.ask('ySR');
		if (a.kind !== 'ok') return null;
		const bits: Bits = new Map();
		for (const f of a.fields.filter((x) => x.startsWith('S'))) {
			const no = int(sub(f.slice(1), 'A'));
			const hex = sub(f.slice(1), 'B');
			if (no === null || !hex || !/^[0-9A-Fa-f]+$/.test(hex)) return null;
			bits.set(no, BigInt(`0x${hex}`));
		}
		return bits.has(2) && bits.has(3) ? bits : null;
	}

	/** Doba (`SQR|A6`, na początku i na końcu), `SER`, `SQR|A1`/`A2`, `SAR|C1` E (s. 84, 163–164). */
	private async snapshot(): Promise<Snapshot | null> {
		const counter = async (kind: number) => {
			const a = await this.ask(`SQR${GS}A${kind}`);
			return a.kind === 'ok' && int(field(a.fields, 'A')) === kind ? int(field(a.fields, 'B')) : null;
		};
		const day = await counter(6);
		const ser = await this.ask('SER');
		const receiptNo = ser.kind === 'ok' ? int(field(ser.fields, 'J')) : null;
		const receipts = await counter(1);
		const cancelled = await counter(2);
		const amounts = await this.ask(`SAR${GS}C1`);
		const gross = amounts.kind === 'ok' && int(field(amounts.fields, 'C')) === 1 ? minor(sub(field(amounts.fields, 'D'), 'E')) : null;
		const dayEnd = await counter(6);
		if (day === null || dayEnd !== day || receiptNo === null || receipts === null || cancelled === null || gross === null) return null;
		return { day, receiptNo, receipts, cancelled, gross };
	}

	/** Rozkaz bez skutku drukowania: po `SL` ponawiany z nowym id (p. s. 9: rozkaz nie przyjęty). */
	private async ask(data: string): Promise<Answer> {
		for (let attempt = 0; ; attempt++) {
			const a = await this.send(data, this.opts.timeoutMs ?? 3000);
			if (a.kind !== 'status' || a.status !== 'SL' || attempt >= (this.opts.busyRetries ?? 3)) return a;
			await Bun.sleep(this.opts.busyWaitMs ?? 200);
		}
	}

	/**
	 * Jeden rozkaz, nowy command_id, odpowiedź tylko z tym samym id (p. s. 7) i poprawną sumą.
	 * Ramki z innym id (spóźnione odpowiedzi) i ze złą sumą są pomijane. Po ciszy połączenie jest
	 * zamykane, żeby spóźniona odpowiedź nie trafiła w następny rozkaz.
	 */
	private async send(data: string, ms: number): Promise<Answer> {
		if (!this.link || this.link.closed) {
			try {
				this.close();
				this.link = await this.connect();
				this.stream = new ElzabStream();
				this.frames = [];
			} catch (e) {
				this.note(`połączenie: ${(e as Error).message}`);
				return { kind: 'none' };
			}
		}
		this.id = this.id >= 999_999_999 ? 1 : this.id + 1;
		const id = this.id;
		this.link.write(encodeCommand(id, data, this.codePage));
		const end = Date.now() + ms;
		for (;;) {
			const f = this.frames.shift() ?? (await this.receive(end));
			if (!f) {
				this.note(`${data.split(GS)[0]} #${id}: brak odpowiedzi`);
				this.close();
				return { kind: 'none' };
			}
			if (!f.crc || f.id !== id) {
				this.note(`pominięta ramka id ${f.id}${f.crc ? '' : ' (zła suma)'} — czekam na #${id}`);
				continue;
			}
			if (f.status !== 'SA') return { kind: 'status', status: f.status };
			const [error, ...fields] = decodeText(f.data, this.codePage).split(GS);
			return error === '' || error === '0' ? { kind: 'ok', fields } : { kind: 'error', code: error };
		}
	}

	private async receive(end: number) {
		while (!this.frames.length) {
			const left = end - Date.now();
			const chunk = left > 0 && this.link && !this.link.closed ? await this.link.read(left) : null;
			if (!chunk) return null;
			for (const i of this.stream.push(chunk)) {
				if (i.kind !== 'frame') continue;
				const [id = '', status = ''] = String.fromCharCode(...i.header).split(GS);
				// p. s. 7: pusty command_id = 1, pusty status = SA.
				this.frames.push({ id: id.trim() === '' ? 1 : Number(id), status: status || 'SA', data: i.data, crc: i.crcOk });
			}
		}
		return this.frames.shift()!;
	}

	private note(text: string) {
		this.log.push(text);
	}
}
