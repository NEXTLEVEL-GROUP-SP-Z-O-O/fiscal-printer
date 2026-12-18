// Stan i rozkazy emulowanej drukarki ELZAB online w protokole ElzabSTX. Rozkazy i pola wg
// specs/elzab-stx-drukarki.pdf (ed. 0.37, „s.” bez przedrostka), różnice drukarek online wg
// specs/elzab-drukarki-online.pdf („online s.”), numery błędów wg specs/elzab-stx-bledy-drukarki.pdf
// („błędy s.”). Gdzie dokumenty milczą, decyzja emulatora stoi w komentarzu „wybór”.
import { CODE_PAGE_LABELS, decodeText, encodeText, type CodePage } from '../core/codepage.ts';
import { EDOC_CONTROLS, NO_EDOC_FAULTS, edocFaultsOf, edocTapeLines, reach, type EdocFaults } from '../core/edoc.ts';
import { Journal, type JournalEntry } from '../core/journal.ts';
import { BANNER, DIVIDER, Tape, center, fmtDate, fmtDateTime, lr, money, type TapeDoc } from '../core/tape.ts';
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
	Assembler,
	Fail,
	Group,
	bit,
	buildFrame,
	corruptCrc,
	decimal,
	formatPrice,
	integer,
	lineValue,
	parseHeader,
	parts,
	price,
	quantity,
	replyHeader,
	showBytes,
	text,
	type Header,
	type Inbound
} from './protocol.ts';

/** Numery błędów używane przez emulator (błędy s. 1–5, d. s. 54–55). Opisy własne. */
export const ERROR_TEXT: Record<number, string> = {
	1: 'NIEZNANY ROZKAZ',
	2: 'BRAK POLA',
	3: 'NIEZNANE POLE',
	4: 'POLE POWTÓRZONE',
	5: 'POLE ZA KRÓTKIE',
	6: 'POLE ZA DŁUGIE',
	7: 'ZNAKI NIEDRUKOWALNE',
	8: 'ZŁY FORMAT LICZBY',
	9: 'ZŁA WARTOŚĆ BITOWA',
	12: 'WARTOŚĆ POZA ZAKRESEM',
	14: 'POLA SIĘ WYKLUCZAJĄ',
	18: 'PUSTE POLE',
	412: 'BRAK STAWEK',
	413: 'STAWKI BEZ ZMIAN',
	414: 'DOBA NIEZAMKNIĘTA',
	421: 'NAZWA PUSTA',
	423: 'STAWKA NIEAKTYWNA',
	435: 'RABAT ZA DUŻY',
	437: 'RABAT ZEROWY',
	443: 'CENA BŁĘDNA',
	445: 'ILOŚĆ BŁĘDNA',
	448: 'PARAGON JUŻ OTWARTY',
	449: 'PARAGON NIEOTWARTY',
	464: 'WARTOŚĆ ≠ ILOŚĆ × CENA',
	465: 'SUMA SIĘ NIE ZGADZA',
	475: 'PŁATNOŚCI SIĘ NIE BILANSUJĄ',
	477: 'WARTOŚĆ POZYCJI ZERO',
	466: 'BRAK OSTATNIEGO PARAGONU',
	479: 'UJEMNA PŁATNOŚĆ',
	480: 'NAZWA BEZ ZNAKÓW',
	482: 'PARAGON BEZ POZYCJI',
	500: 'DATY ODWROTNIE',
	501: 'NUMERY ODWROTNIE',
	502: 'RAPORT NIEDOSTĘPNY',
	503: 'BRAK RAPORTÓW',
	507: 'MIESIĄC TRWA',
	710: 'BRAK PAPIERU',
	711: 'WYDRUK PRZERWANY, BRAK PAPIERU',
	712: 'AWARIA DRUKARKI'
};

export type Faults = {
	noPaper: boolean;
	mechanism: boolean;
	refuseCommand: string;
	refuseCode: number;
	delaySeconds: number;
	busy: boolean;
	silentAfterCommit: boolean;
	dropAfterCommit: boolean;
	badCrc: 'off' | 'replies';
	offline: boolean;
	/** Deskryptor rozkazu, przy którym kończy się papier (S3, S8 audytu). */
	paperOutOn: string;
	/** Papier kończy się w trakcie wydruku zamkniętego paragonu: paragon w pamięci, wydruk czeka (S5). */
	paperOutDuringPrint: boolean;
	/** `LCL` z `RA` wykonuje się dopiero po pierwszym rozkazie z innego połączenia (S1). */
	lateCommit: boolean;
	/** Raport dobowy z menu zaraz po zamknięciu paragonu (S2). */
	dailyAfterCommit: boolean;
	/** Po każdym `LCL` z `RA` z innego interfejsu wychodzi cudzy paragon na tę samą kwotę (S3). */
	foreignReceipt: boolean;
	/** Anulowany paragon z pozycjami zajmuje numer `SER` (S4; dokument milczy). */
	cancelTakesNumber: boolean;
	/** Przed każdą odpowiedzią drukarka wysyła jeszcze raz poprzednią odpowiedź połączenia (S6). */
	staleReply: boolean;
	/** Tryb szkoleniowy: bit 3 zestawu 2 `ySR` (s. 162; S10). */
	training: boolean;
	/** Usługa protokołu na sockecie w trybie klienta (`YiR`, s. 154–155). */
	clientMode: boolean;
	/** Usługa protokołu na sockecie z szyfrowaniem (`YiR`, s. 155). */
	encryption: boolean;
} & EdocFaults & {
	/**
	 * wybór: Serwer Producenta przyjmuje każdy paragon, także bez danych klienta (s. 88 zostawia decyzję serwerowi) — wariant
	 * gorszy dla sterownika, bo przesunięcie `YJR` nie dowodzi, że klient dostał e-dokument. `false`: tylko paragon z danymi klienta.
	 */
	edocServerAcceptsAll: boolean;
	/**
	 * wybór: ile pierwszych odczytów `YJR` po zamknięciu paragonu zwraca jeszcze stary stan (dokument nie mówi, kiedy `YJR` się
	 * aktualizuje, s. 88). Domyślnie 1 — wariant gorszy dla sterownika; 0 = natychmiast przy `LCL`.
	 */
	edocYjrLagReads: number;
};

export const NO_FAULTS: Faults = {
	noPaper: false,
	mechanism: false,
	refuseCommand: '',
	refuseCode: 12,
	delaySeconds: 0,
	busy: false,
	silentAfterCommit: false,
	dropAfterCommit: false,
	badCrc: 'off',
	offline: false,
	paperOutOn: '',
	paperOutDuringPrint: false,
	lateCommit: false,
	dailyAfterCommit: false,
	foreignReceipt: false,
	cancelTakesNumber: false,
	staleReply: false,
	training: false,
	clientMode: false,
	encryption: false,
	...NO_EDOC_FAULTS,
	edocServerAcceptsAll: true,
	edocYjrLagReads: 1
};

export type Out = { replies: Uint8Array[]; close: boolean };

/** Połączenie: własny stan kompletowania ramek (p. s. 7 mówi o ramkach jednego nadawcy). */
export class Session {
	readonly assembler = new Assembler();
	/** Ostatnia odpowiedź na rozkaz — dla awarii „spóźniona odpowiedź” (staleReply). */
	lastReply: Uint8Array | null = null;
	constructor(readonly id: number) {}
}

type Discount = { surcharge: boolean; percent: number | null; amount: number; desc: string };
type Item = { name: string; slot: number; qty: string; unit: string; price: number; gross: number; discount: Discount | null; value: number; lines: string[] };
type Pay = { kind: number; name: string; value: number };
/** Wybór e-paragonu z `LOR` (s. 57–58): `only` — pole Z = 1, `qr` — pole Y = 1. */
type TxEdoc = { only: boolean; qr: boolean };
type Tx = { items: Item[]; payments: Map<number, Pay>; changes: Map<number, Pay>; nip: string[]; edoc?: TxEdoc };
/** Dana klienta z `LCD` (s. 86–87): wartość niepusta i bit druku na końcu paragonu. */
type CustomerData = { value: string; print: boolean };
/** Para identyfikująca paragon: numer w dobie i numer doby fiskalnej (s. 87–88). */
type ReceiptRef = { no: number; day: number };
type Daily = { no: number; date: string; totals: Totals };
/** [closing] — kwota z `LCL|RA`, gdy rozkaz próbował zamknąć paragon (awaria foreignReceipt). */
type Ctx = { fields: string[]; out: string[]; printed: boolean; conn: number; closing?: number };

/**
 * receiver_status, na które drukarka odpowiada (s. 7): model, podgrupa, grupa, „ALL”, pusty.
 * wybór: emulator nie udaje konkretnego modelu — zna tylko grupę drukarek „FP” (s. 7).
 */
const RECEIVERS = ['', 'ALL', 'FP', 'EMU', '999'];
/** XTR (s. 114–115). wybór: numer modelu 999 i podgrupa „EMU” — żadna prawdziwa drukarka ich nie ma (s. 7). */
const MODEL = { name: 'EMULATOR ONLINE', no: '999', subgroup: 'EMU', firmware: 'EMU', firmwareNo: '1' };
const UNIQUE = 'EMU0000000001'; // <unique_no> do 14 znaków (s. 10)
/** <line_max_len> = <generator_main_line_max_len> = 64 dla drukarek ONLINE (s. 8, 30). */
const LINE_MAX = 64;
/** <payment_kind_ONLINE> (s. 32–33): 3 (waluta obca) wyłączone z LBP. */
const PAYMENT_KINDS: Record<number, string> = { 1: 'GOTÓWKA', 2: 'KARTA', 4: 'BON', 5: 'CZEK', 6: 'KREDYT', 7: 'PRZELEW', 8: 'VOUCHER', 9: 'MOBILNA', 10: 'INNA' };
const G = '\x1d';
const R = '\x1e';
const U = '\x1f';

const fieldParts = (ctx: Ctx) => ctx.fields.map((f) => ({ desc: f.slice(0, 1), content: f.slice(1) }));
const sumOf = (xs: number[]) => xs.reduce((s, x) => s + x, 0);
const rateField = (v: number) => (v === EXEMPT ? '=' : v === INACTIVE ? '?' : formatPrice(v)); // s. 11–12
/** Nazwa towaru po przekształceniu z s. 14 (<art_name>): wielkie litery, obce znaki → spacja, spacje pojedyncze. */
export const artKey = (name: string) => name.toLocaleUpperCase('pl').replace(/[^0-9A-ZĄĆĘŁŃÓŚŹŻ,./\\]/g, ' ').replace(/ +/g, ' ').trim();
const hexBits = (bits: number[], width: number) => {
	let n = 0n;
	for (const b of bits) n |= 1n << BigInt(b);
	return n.toString(16).toUpperCase().padStart(width / 4, '0');
};

export class Printer implements Device {
	readonly id = 'elzab';
	readonly title = 'ELZAB (ElzabSTX)';
	faults: Faults = { ...NO_FAULTS };
	codePage: CodePage = 'cp1250';
	vat: number[] = [];
	totals: Totals = emptyTotals();
	dailyReports: Daily[] = [];
	/** Numer ostatnio wystawionego paragonu (SER, s. 84). */
	receiptNo = 0;
	printNo = 0;
	tx: Tx | null = null;
	lastError: { code: number; info: string | null } = { code: 0, info: null };
	/** Bity 71 i 74 zestawu 2 ySR (s. 161). */
	lastCancelled = false;
	lastOk = false;
	/** Bit 3 zestawu 3 ySR (s. 163): wydruk przerwany brakiem papieru czeka w kontrolerze. */
	pendingPrintout = false;
	/** Wstrzymane zamknięcie paragonu (awaria lateCommit). */
	pendingCommit: { data: Uint8Array; h: Header; conn: number } | null = null;
	/**
	 * Dane klienta dla e-paragonu (`LCD`, typy 1–6). wybór: trwają po zamknięciu i anulowaniu paragonu,
	 * aż zostaną skasowane pustą wartością — dokument mówi tylko, że można je wprowadzić przed paragonem
	 * i w jego trakcie, nie mówi, kiedy drukarka je zapomina; przyjęty jest wariant gorszy dla sterownika.
	 */
	customer = new Map<number, CustomerData>();
	/** Ostatni paragon, który drukarka przesłała do Serwera Producenta (`YJR`, s. 88); `null` = zera (brak informacji). */
	delivered: ReceiptRef | null = null;
	/** Przesunięcie `YJR` jeszcze niewidoczne dla odczytu (`edocYjrLagReads`): [reads] odczytów zwróci jeszcze [delivered]. */
	private lagging: { ref: ReceiptRef; reads: number } | null = null;
	/** Linki z kodu QR wydrukowanego na paragonie (`dER`, s. 87), klucz `doba/numer`; ostatni osobno. */
	qrLinks = new Map<string, string>();
	lastQr: string | null = null;
	startedAt = '';
	sleep: (ms: number) => Promise<void> = (ms) => Bun.sleep(ms);
	private journal_: Journal;
	private tape_ = new Tape();
	private queue: Promise<unknown> = Promise.resolve();
	private active: { conn: number; count: number } | null = null;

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

	log(conn: number, kind: JournalEntry['kind'], msg: string) {
		this.journal_.log(conn, kind, msg);
	}

	/** Nowa drukarka: stawki domyślne, liczniki i taśma od zera. Awarie, strona kodowa i dziennik zostają. */
	reset() {
		this.vat = defaultVat();
		this.totals = emptyTotals();
		this.dailyReports = [];
		this.receiptNo = 0;
		this.printNo = 0;
		this.tx = null;
		this.lastError = { code: 0, info: null };
		this.lastCancelled = false;
		this.lastOk = false;
		this.pendingPrintout = false;
		this.pendingCommit = null;
		this.customer.clear();
		this.delivered = null;
		this.lagging = null;
		this.qrLinks.clear();
		this.lastQr = null;
		this.tape_.clear();
		this.startedAt = fmtDateTime(this.now());
		this.log(0, 'info', 'Stan drukarki zresetowany.');
	}

	setVat(inputs: string[]) {
		this.vat = parseVatInputs(inputs);
		this.log(0, 'info', `Stawki zmienione: ${this.vat.map((v, i) => `${LETTERS[i]}=${vatLabel(v)}`).join(' ')}`);
	}

	setFaults(input: Partial<Faults & { codePage: string }>) {
		const next = { ...this.faults, ...input };
		if (!Number.isInteger(next.edocYjrLagReads) || next.edocYjrLagReads < 0 || next.edocYjrLagReads > 10) throw new Error('Opóźnienie YJR: całkowita liczba odczytów 0–10.');
		if (!/^[A-Za-z]{0,3}$/.test(next.refuseCommand)) throw new Error('Rozkaz: deskryptor do trzech liter, np. LCL.');
		if (!/^[A-Za-z]{0,3}$/.test(next.paperOutOn)) throw new Error('Koniec papieru przy rozkazie: deskryptor do trzech liter, np. LCL.');
		if (!Number.isInteger(next.refuseCode) || next.refuseCode < 1 || next.refuseCode > 65535) throw new Error('Kod odmowy: liczba całkowita 1–65535.');
		if (!(next.delaySeconds >= 0 && next.delaySeconds <= 120)) throw new Error('Opóźnienie: 0–120 s.');
		if (!['off', 'replies'].includes(next.badCrc)) throw new Error('Zła suma: off albo replies.');
		if (input.codePage !== undefined) {
			if (!CODE_PAGES_ELZAB.includes(input.codePage as CodePage)) throw new Error('Nieznana strona kodowa.');
			this.codePage = input.codePage as CodePage;
		}
		this.faults = {
			noPaper: !!next.noPaper,
			mechanism: !!next.mechanism,
			refuseCommand: next.refuseCommand,
			refuseCode: next.refuseCode,
			delaySeconds: next.delaySeconds,
			busy: !!next.busy,
			silentAfterCommit: !!next.silentAfterCommit,
			dropAfterCommit: !!next.dropAfterCommit,
			badCrc: next.badCrc,
			offline: !!next.offline,
			paperOutOn: next.paperOutOn,
			paperOutDuringPrint: !!next.paperOutDuringPrint,
			lateCommit: !!next.lateCommit,
			dailyAfterCommit: !!next.dailyAfterCommit,
			foreignReceipt: !!next.foreignReceipt,
			cancelTakesNumber: !!next.cancelTakesNumber,
			staleReply: !!next.staleReply,
			training: !!next.training,
			clientMode: !!next.clientMode,
			encryption: !!next.encryption,
			...edocFaultsOf(next),
			edocServerAcceptsAll: !!next.edocServerAcceptsAll,
			edocYjrLagReads: next.edocYjrLagReads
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
				busy: 'boolean',
				silentAfterCommit: 'boolean',
				dropAfterCommit: 'boolean',
				badCrc: 'string',
				offline: 'boolean',
				paperOutOn: 'string',
				paperOutDuringPrint: 'boolean',
				lateCommit: 'boolean',
				dailyAfterCommit: 'boolean',
				foreignReceipt: 'boolean',
				cancelTakesNumber: 'boolean',
				staleReply: 'boolean',
				training: 'boolean',
				clientMode: 'boolean',
				encryption: 'boolean',
				edocServiceOff: 'boolean',
				edocServerDown: 'boolean',
				edocBadId: 'boolean',
				edocServerAcceptsAll: 'boolean',
				edocYjrLagReads: 'number',
				codePage: 'string'
			})
		);
	}

	press(key: string): void {
		throw new Error(`Drukarka ELZAB nie ma klawiatury w emulacji (${key}).`);
	}

	view(): DeviceView {
		const tx = this.tx;
		return {
			id: this.id,
			title: this.title,
			endpoint: `${this.info.host}:${this.info.port}`,
			startedAt: this.startedAt,
			counters:
				`Ostatni paragon (SER): ${this.receiptNo} · wydruki: ${this.printNo} · raporty dobowe: ${this.dailyReports.length}` +
				` · ostatni błąd (YLE): ${this.lastError.code}` +
				` · e-paragon (YJR): ${this.delivered ? `#${this.delivered.no} doba ${this.delivered.day}` : 'brak'}${this.lagging ? ' (nowsze przesunięcie czeka na odczyt)' : ''}` +
				(tx ? ` · OTWARTY PARAGON (${tx.items.length} poz., ${money(sumOf(tx.items.map((i) => i.value)))})` : ''),
			vat: this.vat.map(vatLabel),
			controls: ELZAB_CONTROLS,
			values: { ...this.faults, codePage: this.codePage },
			faultDefaults: { ...NO_FAULTS },
			resetHint:
				'Reset = nowa drukarka: czyści taśmę, liczniki, raporty i otwarty paragon, stawki A 23 / B 8 / C 5 / D 0 / G zw. Awarie, strona kodowa i dziennik zostają.',
			keys: [],
			prompt: null,
			tape: [...this.tape].reverse(),
			journal: [...this.journal].reverse()
		};
	}

	// ─── Wejście z gniazda ──────────────────────────────────────────────────

	private decode = (b: Uint8Array) => decodeText(b, this.codePage);

	/**
	 * Jedna ramka ze strumienia połączenia. Ramki z niezgodnym CRC, nie do tej drukarki i puste
	 * zostają bez odpowiedzi (p. s. 5, 6, 8); błędy ramki i nagłówka dostają status transmisji.
	 * Kompletny rozkaz idzie do jednej kolejki drukarki. Rozkaz z innego połączenia, gdy kolejka
	 * pracuje, dostaje „SL” (p. s. 9: rozkaz w tej chwili nieprzyjęty) — wybór: dokument nie mówi,
	 * kiedy drukarka jest zajęta; rozkazy tego samego połączenia czekają w kolejce.
	 */
	submit(item: Inbound, s: Session): Promise<Out> {
		const none: Out = { replies: [], close: false };
		if (this.faults.offline) {
			this.log(s.id, 'info', 'Awaria „nie odpowiada”: cisza.');
			return Promise.resolve(none);
		}
		if (item.kind === 'garbage') {
			this.log(s.id, 'info', `Bajty poza ramką: ${showBytes(item.raw, this.decode)}`);
			return Promise.resolve(none);
		}
		this.log(s.id, 'rx', `<STX>${showBytes(item.raw, this.decode)}<ETX>`);
		if (item.kind === 'bad') {
			const h = item.header ? String.fromCharCode(...item.header).split(G)[0] : '';
			return Promise.resolve(this.status(/^\d{1,9}$/.test(h) ? String(Number(h)) : '', item.status, s.id));
		}
		if (!item.crcOk) {
			this.log(s.id, 'info', 'Niezgodna suma CRC16 — drukarka nie odpowiada (p. s. 8).');
			return Promise.resolve(none);
		}
		const parsed = parseHeader(item.header, RECEIVERS);
		if (!parsed.ok) {
			if ('ignore' in parsed) {
				this.log(s.id, 'info', `Ramka pominięta: ${parsed.ignore}.`);
				return Promise.resolve(none);
			}
			return Promise.resolve(this.status(parsed.id, parsed.status, s.id));
		}
		const h = parsed.header;
		if (item.data.length === 0) {
			this.log(s.id, 'info', 'Ramka pusta — bez odpowiedzi (p. s. 5).');
			return Promise.resolve(none);
		}
		const done = s.assembler.add(h, item.data);
		if (!done) {
			this.log(s.id, 'info', `Ramka ${h.frameNo}/${h.maxFrameNo || '?'} rozkazu ${h.id} — czekam na resztę (p. s. 6–7).`);
			return Promise.resolve(none);
		}
		if ('status' in done) return Promise.resolve(this.status(String(h.id), done.status, s.id, h));
		if (this.faults.busy || (this.active && this.active.conn !== s.id)) return Promise.resolve(this.status(String(h.id), 'SL', s.id, h));
		if (this.faults.lateCommit && /^LCL\x1d(?:[^\x1d]*\x1d)*R(?:[^\x1d]*\x1e)*A/.test(this.decode(done.done))) {
			this.pendingCommit = { data: done.done, h, conn: s.id };
			this.log(s.id, 'info', 'Awaria: zamknięcie paragonu wstrzymane do rozkazu z innego połączenia, bez odpowiedzi (S1).');
			return Promise.resolve(none);
		}

		this.active = { conn: s.id, count: (this.active?.count ?? 0) + 1 };
		const run = this.queue.then(async () => {
			const out = this.execute(done.done, h, s.id);
			const late = this.pendingCommit;
			if (late && late.conn !== s.id) {
				this.pendingCommit = null;
				this.log(late.conn, 'info', 'Awaria: wstrzymane zamknięcie paragonu wykonane po odpowiedzi na rozkaz innego połączenia (S1).');
				this.execute(late.data, late.h, late.conn);
			}
			if (this.faults.staleReply && s.lastReply && out.replies.length) {
				this.log(s.id, 'info', 'Awaria: przed odpowiedzią idzie jeszcze raz poprzednia odpowiedź połączenia (S6).');
				out.replies.unshift(s.lastReply);
			}
			if (out.replies.length) s.lastReply = out.replies.at(-1)!;
			if (this.faults.delaySeconds) await this.sleep(this.faults.delaySeconds * 1000);
			return out;
		});
		this.queue = run
			.catch(() => undefined)
			.finally(() => {
				if (this.active && --this.active.count === 0) this.active = null;
			});
		return run;
	}

	/** Odpowiedź ze statusem transmisji i pustym blokiem danych. wybór: dokument nie pokazuje jej budowy. */
	private status(id: string, status: string, conn: number, h?: Header): Out {
		this.log(conn, 'info', `Status transmisji ${status}.`);
		return { replies: [this.frame(id, status, '', conn, h)], close: false };
	}

	private frame(id: string, status: string, data: string, conn: number, h?: Header): Uint8Array {
		let out = buildFrame(replyHeader(id, status, h), encodeText(data, this.codePage));
		const bad = this.faults.badCrc === 'replies';
		if (bad) out = corruptCrc(out);
		this.log(conn, 'tx', `${showBytes(out, this.decode)}${bad ? '   (zła suma — awaria)' : ''}`);
		return out;
	}

	/**
	 * Wykonuje kompletny rozkaz `<command_desc> {GS <field>}` (s. 53–54) i buduje odpowiedź
	 * `{GS <field>}` albo `<error_desc> [GS <error_info>]` (s. 54). Powtórzony rozkaz z tym samym
	 * command_id jest wykonywany jeszcze raz — wybór: p. s. 5 dopuszcza retransmisje, ale nie mówi,
	 * że drukarka rozpoznaje powtórkę; emulator przyjmuje wariant gorszy dla sterownika.
	 */
	private execute(data: Uint8Array, h: Header, conn: number): Out {
		const [desc, ...fields] = this.decode(data).split(G);
		const ctx: Ctx = { fields, out: [], printed: false, conn };
		let reply: string;
		if (this.faults.paperOutOn === desc && !this.faults.noPaper) {
			this.faults.noPaper = true;
			this.log(conn, 'info', `Awaria: papier skończył się przy rozkazie ${desc}.`);
		}
		try {
			if (this.faults.refuseCommand && this.faults.refuseCommand === desc) {
				this.log(conn, 'info', `Awaria: odmowa ${desc} kodem ${this.faults.refuseCode}.`);
				throw new Fail(this.faults.refuseCode);
			}
			const run = COMMANDS[desc];
			if (!run) throw new Fail(1, desc);
			run.call(this, ctx);
			reply = ctx.out.map((f) => G + f).join('');
			if (desc !== 'YLE' && desc !== 'YER') this.lastError = { code: 0, info: null };
		} catch (e) {
			if (!(e instanceof Fail)) throw e;
			this.lastError = { code: e.code, info: e.info };
			this.log(conn, 'info', `Błąd ${e.code}${e.info !== null ? ` (${e.info})` : ''} rozkazu ${desc} — ${ERROR_TEXT[e.code] ?? 'kod z awarii'}.`);
			reply = `${e.code}${e.info !== null ? G + e.info : ''}`;
		}
		const frame = this.frame(String(h.id), 'SA', reply, conn, h);
		if (ctx.printed && this.faults.dailyAfterCommit) {
			this.log(0, 'info', 'Awaria: raport dobowy z menu drukarki zaraz po paragonie (S2).');
			if (!this.tx && !this.faults.noPaper && !this.faults.mechanism) this.dailyReport();
		}
		if (ctx.closing !== undefined && this.faults.foreignReceipt && !this.tx) this.foreignSale(ctx.closing);
		if (ctx.printed && this.faults.dropAfterCommit) {
			this.log(conn, 'info', 'Awaria: zerwanie połączenia po zamknięciu paragonu (paragon wydrukowany).');
			return { replies: [], close: true };
		}
		if (ctx.printed && this.faults.silentAfterCommit) {
			this.log(conn, 'info', 'Awaria: cisza po zamknięciu paragonu (paragon wydrukowany, brak odpowiedzi).');
			return { replies: [], close: false };
		}
		return { replies: [frame], close: false };
	}

	// ─── Pomocnicze ─────────────────────────────────────────────────────────

	/** Pola rozkazu (s. 54): kolejność dowolna, bez powtórzeń. */
	fields(ctx: Ctx, allowed: string): Group {
		return new Group(fieldParts(ctx), allowed);
	}

	/** Mechanizm drukujący poza paragonem (raporty). wybór: numery błędów z błędy s. 4. */
	requirePrinter() {
		if (this.faults.noPaper) throw new Fail(710);
		if (this.faults.mechanism) throw new Fail(712);
	}

	/**
	 * online s. 1: w drukarce online próba pozycji albo zakończenia paragonu bez papieru anuluje
	 * paragon. wybór: kod odpowiedzi 710 (błędy s. 4); awaria mechanizmu (712) paragonu nie anuluje —
	 * dokument mówi tylko o papierze.
	 */
	requirePaperInReceipt(conn: number) {
		if (this.faults.noPaper) {
			this.log(conn, 'info', 'Brak papieru przy paragonie — drukarka online anuluje paragon (online s. 1).');
			this.cancelTx('brak papieru');
			throw new Fail(710);
		}
		if (this.faults.mechanism) throw new Fail(712);
	}

	/**
	 * Anulowanie paragonu. wybór: paragon bez pozycji nie jest drukowany ani liczony jako
	 * anulowany (dokument milczy); numer paragonu się nie zmienia.
	 */
	cancelTx(reason = '') {
		const tx = this.tx!;
		this.tx = null;
		this.lastOk = false;
		this.lastCancelled = true;
		if (!tx.items.length) return;
		const sum = sumOf(tx.items.map((i) => i.value));
		if (this.faults.cancelTakesNumber) this.receiptNo += 1;
		this.totals.cancelledCount += 1;
		this.totals.cancelledSum += sum;
		this.print('cancelled', 'PARAGON FISKALNY', [
			...tx.items.flatMap((i) => this.itemText(i)),
			center('PARAGON ANULOWANY'),
			...(reason ? [center(`(${reason})`)] : [])
		]);
	}

	itemText(i: Item): string[] {
		const out = [lr(i.name, `${i.qty}${i.unit ? ` ${i.unit}` : ''} x${money(i.price)} ${money(i.gross)}${LETTERS[i.slot]}`), ...i.lines.map((l) => `  ${l}`)];
		if (i.discount) {
			const d = i.discount;
			const label = d.desc || `${d.surcharge ? 'narzut' : 'rabat'}${d.percent !== null ? ` ${rateText(d.percent)}%` : ''}`;
			out.push(lr(`  ${label}`, money(d.surcharge ? d.amount : -d.amount)));
		}
		return out;
	}

	print(kind: string, title: string, lines: string[], footer = '') {
		const printNo = ++this.printNo;
		const now = this.now();
		this.tape_.print(printNo, kind, now, [
			BANNER,
			center('PROTOKÓŁ ElzabSTX — EMULACJA'),
			lr('NIP 0000000000', `nr wydr.:${printNo}`),
			center(title),
			...lines,
			lr(footer || 'KASA 1', fmtDateTime(now)),
			center(`{PL} ${UNIQUE}`),
			BANNER
		]);
	}

	/** Zestawy YSR (s. 45–47), bit 0 = najmłodszy. Bity, których emulator nie prowadzi, są zerami. */
	packages32(): Record<number, number[]> {
		const paper = [...(this.faults.noPaper ? [1] : []), ...(this.faults.mechanism ? [2] : [])];
		const receipt = [...(this.tx ? [8] : []), ...(this.lastCancelled ? [11] : []), ...(this.lastOk ? [14] : [])];
		return { 2: paper, 4: receipt };
	}

	/**
	 * Zestawy ySR (s. 156–163): 1 — 128 bitów, 2 — 128 bitów (3 tryb szkoleniowy, 68 otwarty
	 * paragon, 71 paragon anulowany, 74 ostatnia transakcja zakończona prawidłowo), 3 — 32 bity
	 * (1 brak papieru, 2 awaria, 3 przerwany wydruk czeka, 5 drukarka sprawna, 6 bliski koniec
	 * papieru — ustawiany także przy braku).
	 * wybór: zapis szesnastkowy wielkimi literami, uzupełniony zerami do pełnej szerokości zestawu.
	 */
	packagesOnline(): Record<number, { bits: number[]; width: number }> {
		const f = this.faults;
		return {
			1: { bits: [], width: 128 },
			2: { bits: [...(f.training ? [3] : []), ...(this.tx ? [68] : []), ...(this.lastCancelled ? [71] : []), ...(this.lastOk ? [74] : [])], width: 128 },
			3: { bits: [...(f.noPaper ? [1, 6] : []), ...(f.mechanism ? [2] : []), ...(this.pendingPrintout ? [3] : []), ...(!f.noPaper && !f.mechanism ? [5] : [])], width: 32 }
		};
	}

	/** Raport dobowy fiskalny (rozkaz RRP albo menu drukarki). */
	dailyReport() {
		const now = this.now();
		const entry: Daily = { no: this.dailyReports.length + 1, date: fmtDate(now), totals: this.totals };
		this.dailyReports.push(entry);
		this.print('daily', `RAPORT FISKALNY DOBOWY NR ${entry.no}`, [lr('DATA', entry.date), DIVIDER, ...salesBlock(this.vat, entry.totals), DIVIDER, ...receiptCounters(entry.totals)]);
		this.totals = emptyTotals();
		// wybór: numeracja paragonów od nowa w każdej dobie — paragon wskazuje się parą
		// „numer doby, numer paragonu” (s. 87, 154).
		this.receiptNo = 0;
	}

	/**
	 * Paragon wystawiony z innego interfejsu (awaria foreignReceipt, S3): ktoś uzupełnił papier
	 * i sprzedał towar na tę samą kwotę. wybór: jedna pozycja w pierwszej aktywnej stawce.
	 */
	foreignSale(total: number) {
		const slot = this.vat.findIndex((v) => v !== INACTIVE);
		if (slot < 0 || total <= 0) return;
		this.faults.noPaper = false;
		this.tx = { items: [{ name: 'INNY INTERFEJS', slot, qty: '1', unit: '', price: total, gross: total, discount: null, value: total, lines: [] }], payments: new Map(), changes: new Map(), nip: [] };
		this.log(0, 'info', 'Awaria: cudzy paragon z innego interfejsu na tę samą kwotę (S3).');
		try {
			this.commit({ fields: [], out: [], printed: false, conn: 0 }, total);
		} catch (e) {
			if (!(e instanceof Fail)) throw e;
		}
	}

	/**
	 * E-paragon przy zamknięciu paragonu (s. 57–58, 86–88). Brak danych klienta, pola Z i pola Y = zwykły
	 * paragon (`null`). Wszystkie rozstrzygnięcia poza dokumentem to „wybór”, w najgorszym dla sterownika
	 * wariancie:
	 * - to, które paragony Serwer Producenta przyjmuje, rozstrzyga serwer (s. 88): domyślnie przyjmuje wszystkie, także
	 *   bez danych klienta (`edocServerAcceptsAll`), więc `YJR` przesuwa się i wtedy, gdy klient nie dostał żadnego
	 *   dokumentu; po wyłączeniu przełącznika przesuwa go tylko paragon z danymi klienta (typy 1–6);
	 * - `YJR` zmienia się po `edocYjrLagReads` odczytach, nie w chwili `LCL` — brak zmiany od razu niczego nie dowodzi;
	 * - przy Z = 1 papier nie wychodzi nigdy, także gdy wysyłka się nie udała albo usługa jest wyłączona —
	 *   dokument nie mówi, co drukarka robi wtedy z paragonem; sterownik ma sprawdzić `YSS` przed sprzedażą
	 *   i `YJR` po niej, bo samo przyjęcie `LCL` niczego nie dowodzi;
	 * - link z kodu QR powstaje przy włączonej usłudze niezależnie od dostępności serwera.
	 */
	private edocPlan(tx: Tx, number: number) {
		const only = tx.edoc?.only ?? false;
		const qr = tx.edoc?.qr ?? false;
		const r = reach(this.faults);
		const day = this.dailyReports.length + 1;
		if (!only && !qr && !this.customer.size) {
			// Zwykły paragon: nic na taśmie e-dokumentów, ale serwer może go przyjąć (s. 88) i przesunąć `YJR`.
			if (this.faults.edocServerAcceptsAll && r === 'ok') this.markDelivered({ no: number, day });
			return null;
		}
		const paper = !only;
		const recipient = this.customer.size > 0;
		const delivered = (recipient || this.faults.edocServerAcceptsAll) && r === 'ok';
		const link = qr && paper && r !== 'serviceOff' ? `https://ereceipt.emulator.invalid/r/${day}-${number}` : null;
		// Wiersz „Stan wysyłki” na taśmie jest krótki (lr obcina etykietę), powód idzie osobnym wierszem.
		const reason = delivered
			? recipient
				? 'YJR zaktualizowany'
				: 'YJR zaktualizowany bez danych klienta (serwer przyjmuje wszystkie paragony)'
			: r === 'serviceOff'
				? 'usługa wyłączona'
				: r === 'serverDown'
					? 'serwer nieosiągalny'
					: r === 'badId'
						? 'serwer odrzucił dane klienta'
						: 'brak danych klienta';
		const state = delivered ? 'WYSŁANY' : 'NIE WYSŁANY';
		// wybór: napis i wartość w jednej linii; dokument mówi tylko, że wartość poprzedza stały napis (s. 42–43).
		const printed = [
			...[...this.customer.entries()].sort(([a], [b]) => a - b).flatMap(([type, d]) => (d.print ? [`${CUSTOMER_LABEL[type]} ${d.value}`] : [])),
			...(link ? [center('[KOD QR]'), link] : [])
		];
		return { paper, delivered, state, reason, printed, link, day, reach: r };
	}

	/** Przesunięcie `YJR` (s. 88) widoczne od razu albo po `edocYjrLagReads` odczytach — poprzednie, jeszcze niewidoczne, ujawnia się najpierw. */
	private markDelivered(ref: ReceiptRef) {
		if (this.lagging) this.delivered = this.lagging.ref;
		const reads = this.faults.edocYjrLagReads;
		this.lagging = reads > 0 ? { ref, reads } : null;
		if (!this.lagging) this.delivered = ref;
	}

	/** Stan `YJR` widoczny dla jednego odczytu. */
	private readDelivered(): ReceiptRef | null {
		if (this.lagging) {
			if (this.lagging.reads > 0) this.lagging.reads--;
			else {
				this.delivered = this.lagging.ref;
				this.lagging = null;
			}
		}
		return this.delivered;
	}

	private edocRegister(plan: NonNullable<ReturnType<Printer['edocPlan']>>, number: number, body: string[]) {
		if (plan.delivered) this.markDelivered({ no: number, day: plan.day });
		if (plan.link) {
			this.qrLinks.set(`${plan.day}/${number}`, plan.link);
			this.lastQr = plan.link;
		}
		this.tape_.print(
			number,
			'edoc',
			this.now(),
			edocTapeLines({
				protocol: 'ELZAB',
				idLabel: 'Dane klienta (LCD)',
				id: [...this.customer.entries()].map(([type, d]) => `${type}:${d.value}`).join(', ') || '(brak)',
				ref: `#${number} doba ${plan.day}`,
				paper: plan.paper,
				state: plan.state,
				extra: [`Powód: ${plan.reason}`],
				body
			})
		);
	}

	commit(ctx: Ctx, total: number) {
		const tx = this.tx!;
		const groups = Array<number>(SLOTS).fill(0);
		for (const i of tx.items) groups[i.slot] += i.value;
		const tax = groups.map((g, i) => taxOf(g, this.vat[i]));
		for (let i = 0; i < SLOTS; i++) {
			this.totals.gross[i] += groups[i];
			this.totals.tax[i] += tax[i];
		}
		this.totals.receipts += 1;
		const number = ++this.receiptNo;
		const paid = tx.payments.size ? [...tx.payments.entries()].sort(([a], [b]) => a - b).map(([, p]) => p) : [{ kind: 1, name: 'GOTÓWKA', value: total }];
		// online s. 1–2: typ formy płatności przed nazwą, nazwa w nawiasie tylko gdy inna niż typ.
		const label = (p: Pay) => `${PAYMENT_KINDS[p.kind]}${p.name.toUpperCase() === PAYMENT_KINDS[p.kind] ? '' : ` (${p.name})`}`;
		const plan = this.edocPlan(tx, number);
		const lines = [
				...tx.items.flatMap((i) => this.itemText(i)),
				DIVIDER,
				...groups.flatMap((g, i) => (g ? [lr(saleLabel(this.vat, i, ''), money(g))] : [])),
				...groups.flatMap((g, i) => (g && this.vat[i] < EXEMPT ? [lr(`PTU ${LETTERS[i]} ${rateText(this.vat[i])} %`, money(tax[i]))] : [])),
				lr('SUMA PTU', money(sumOf(tax))),
				lr('SUMA PLN', money(total)),
				DIVIDER,
				...paid.filter((p) => p.value).map((p) => lr(`ZAPŁACONO ${label(p)}`, money(p.value))),
				// wybór: wydruk reszty nie jest opisany — „RESZTA” z typem, gdy inny niż gotówka.
				...[...tx.changes.values()].filter((p) => p.value).map((p) => lr(`RESZTA${p.kind === 1 ? '' : ` ${PAYMENT_KINDS[p.kind]}`}`, money(p.value))),
				// wybór: miejsca NIP nabywcy na wydruku dokument nie podaje (LNP, s. 73) — pod płatnościami.
				...(tx.nip.length ? [DIVIDER, lr('NIP NABYWCY', tx.nip[0]), ...tx.nip.slice(1)] : [])
		];
		// Paragon tylko elektroniczny (Z = 1) nie wychodzi na papier — w pamięci drukarki i w licznikach jest tak samo.
		if (!plan || plan.paper) {
			this.print(
				'receipt',
				'PARAGON FISKALNY',
				[...lines, ...(plan ? plan.printed : []), ...(this.faults.paperOutDuringPrint ? [center('WYDRUK PRZERWANY: BRAK PAPIERU')] : [])],
				`#${number} KASA 1`
			);
		}
		if (plan) this.edocRegister(plan, number, lines);
		this.tx = null;
		this.lastOk = true;
		this.lastCancelled = false;
		ctx.printed = true;
		if (this.faults.paperOutDuringPrint) {
			// S5 audytu: paragon jest w pamięci (SER, liczniki), wydruk czeka w kontrolerze (bit 3
			// zestawu 3, s. 163), odpowiedź 711 (błędy s. 4). wybór: bit 74 ustawiony — paragon
			// zakończony fiskalnie; dokument nie łączy tych bitów.
			this.faults.noPaper = true;
			this.pendingPrintout = true;
			this.log(ctx.conn, 'info', 'Awaria: papier skończył się w trakcie wydruku paragonu — wydruk czeka (S5).');
			throw new Fail(711);
		}
	}
}

/** Stałe napisy przed wartością danej klienta na wydruku (s. 42–43). */
const CUSTOMER_LABEL: Record<number, string> = {
	1: 'DANE KLIENTA TELEFON',
	2: 'DANE KLIENTA EMAIL',
	3: 'DANE KLIENTA KOD',
	4: 'DANE KLIENTA KOD HUB',
	5: 'DANE KLIENTA KOD SIECIOWY',
	6: 'DANE KLIENTA INNE'
};

const CODE_PAGES_ELZAB: CodePage[] = ['cp1250', 'cp852', 'mazovia']; // <transmission_code_page> (s. 51)
const CODE_PAGE_NAMES: Partial<Record<CodePage, string>> = { cp1250: 'CP1250', cp852: 'CP852', mazovia: 'MAZOVIA' };

type Run = (this: Printer, ctx: Ctx) => void;

/** Pozycja LIT po kontroli składni, przed kontrolą stanu i wartości. */
type RawItem = { name: string; rate: string; qty: ReturnType<typeof quantity>; price: number; value: number; unit: string; lines: string[]; discount: { surcharge: boolean; amount: number | null; percent: number | null; desc: string } | null };

function parseItem(content: string): RawItem {
	const g = new Group(parts(content, R), 'ABCDEFGHIJK', 'G');
	const name = g.need('A');
	if (name !== '') text(name, 1, LINE_MAX, g.at('A'));
	const rate = g.need('B');
	if (!/^[A-G]$/.test(rate)) throw new Fail(12, g.at('B')); // <tax_rate_symbol> (s. 50)
	const qty = quantity(g.need('C'), g.at('C'));
	const unitPrice = price(g.need('D'), g.at('D'));
	const value = price(g.need('E'), g.at('E'));
	// wybór: pozycja korekcyjna (F = 0, s. 61; online s. 1 — tylko cała pozycja) nie jest emulowana.
	if (g.has('F') && !bit(g.need('F'), g.at('F'))) throw new Fail(12, g.at('F'));
	const unit = g.has('G') ? text(g.need('G'), 0, 6, g.at('G')) : ''; // <unit_name_max_len> (s. 10)
	// <art_description> (s. 14): do trzech linii A/B/C. wybór: każda do <line_max_len>.
	const lines = g.has('H') ? (() => {
		const d = new Group(parts(g.need('H'), U), 'ABC', g.at('H'));
		return ['A', 'B', 'C'].flatMap((k) => (d.has(k) ? [text(d.need(k), 0, LINE_MAX, d.at(k))] : []));
	})() : [];
	if (g.has('I') && g.has('J')) throw new Fail(14); // s. 61: I i J się wykluczają
	if (g.has('K')) throw new Fail(3, g.at('K')); // s. 61: K tylko w urządzeniu aptecznym
	let discount: RawItem['discount'] = null;
	if (g.has('I')) {
		// <discount_surcharge> (s. 22): A rabat/narzut US (B kwota | C procent) [US D opis].
		const d = new Group(parts(g.need('I'), U), 'ABCD', g.at('I'));
		const isDiscount = bit(d.need('A'), d.at('A'));
		if (d.has('B') && d.has('C')) throw new Fail(14);
		if (!d.has('B') && !d.has('C')) throw new Fail(2, d.at('B'));
		const percent = d.has('C') ? decimal(d.need('C'), 2, false, d.at('C')) : null;
		if (percent !== null && percent > 10000) throw new Fail(12, d.at('C')); // 0–100 (s. 11)
		discount = {
			surcharge: !isDiscount,
			amount: d.has('B') ? price(d.need('B'), d.at('B')) : null,
			percent,
			desc: d.has('D') ? text(d.need('D'), 0, 40, d.at('D')) : '' // wybór: 40 znaków opisu (limit dla online nie podany)
		};
	}
	return { name, rate, qty, price: unitPrice, value, unit, lines, discount };
}

const COMMANDS: Record<string, Run> = {
	// s. 56: sprawdzenie możliwości wystawienia paragonu — wynik w polu B (0 = można).
	LPC(ctx) {
		const g = this.fields(ctx, 'A');
		// wybór: emulator nie wystawia faktur, więc A = 0 (faktura) to „poza zakresem”.
		if (g.has('A') && !bit(g.need('A'), 'A')) throw new Fail(12, 'A');
		const code = this.tx ? 448 : this.faults.noPaper ? 710 : this.faults.mechanism ? 712 : this.vat.every((v) => v === INACTIVE) ? 412 : 0;
		ctx.out.push(`B${code}`);
	},
	// s. 57–58: otwarcie paragonu. wybór: tylko tryb linia po linii; C = 1 (tryb blokowy) poza zakresem.
	// Z (tylko e-paragon, bez Z paragon powstaje elektronicznie i na papierze) i Y (druk kodu QR z linkiem)
	// dotyczą ONLINE_ver_2 i nowszych — drukarki starsze traktują je jak pola nieznane (błąd 3).
	LOR(ctx) {
		const g = this.fields(ctx, 'CZY');
		if (g.has('C') && bit(g.need('C'), 'C')) throw new Fail(12, 'C');
		const only = g.has('Z') && bit(g.need('Z'), 'Z');
		const qr = g.has('Y') && bit(g.need('Y'), 'Y');
		if (this.tx) throw new Fail(448);
		this.tx = { items: [], payments: new Map(), changes: new Map(), nip: [], ...(g.has('Z') || g.has('Y') ? { edoc: { only, qr } } : {}) };
		this.lastOk = false;
		this.lastCancelled = false;
	},
	// s. 60–64: pozycje sprzedaży, jedna lub wiele w rozkazie. wybór: rozkaz jest niepodzielny —
	// błąd dowolnej pozycji odrzuca cały rozkaz.
	LIT(ctx) {
		const list = fieldParts(ctx);
		if (!list.length) throw new Fail(2, 'G');
		for (const f of list) if (f.desc !== 'G') throw new Fail(f.desc === '' ? 18 : 3, f.desc);
		const raw = list.map((f) => parseItem(f.content));
		if (!this.tx) throw new Fail(449);
		const tx = this.tx;
		this.requirePaperInReceipt(ctx.conn);
		const items: Item[] = raw.map((r) => {
			if (r.name === '') throw new Fail(421);
			if (artKey(r.name) === '') throw new Fail(480);
			const slot = LETTERS.indexOf(r.rate);
			if (this.vat[slot] === INACTIVE) throw new Fail(423);
			if (r.qty.scaled === 0) throw new Fail(445);
			if (r.price === 0) throw new Fail(443);
			const gross = lineValue(r.price, r.qty.scaled);
			if (gross !== r.value) throw new Fail(464, formatPrice(gross)); // s. 55, 61
			if (gross === 0) throw new Fail(477);
			let discount: Discount | null = null;
			if (r.discount) {
				// wybór: procent liczony od wartości pozycji i zaokrąglany do grosza połówką w górę.
				const amount = r.discount.amount ?? Math.round((gross * r.discount.percent!) / 10000);
				if (amount === 0) throw new Fail(437);
				// wybór: rabat równy wartości pozycji lub większy to „rabat za duży”.
				if (!r.discount.surcharge && amount >= gross) throw new Fail(435);
				discount = { surcharge: r.discount.surcharge, percent: r.discount.percent, amount, desc: r.discount.desc };
			}
			const value = discount ? gross + (discount.surcharge ? discount.amount : -discount.amount) : gross;
			return { name: r.name, slot, qty: r.qty.text, unit: r.unit, price: r.price, gross, discount, value, lines: r.lines };
		});
		tx.items.push(...items);
	},
	// s. 68–69: płatność w walucie ewidencyjnej; X — rodzaj formy płatności online (s. 32–33).
	LBP(ctx) {
		const k = new Group(parts(this.fields(ctx, 'K').need('K'), R), 'ABCDGX', 'K');
		const slot = integer(k.need('A'), 1, 7, k.at('A')); // <base_payment_no_max_val> (s. 7)
		const name = text(k.need('B'), 1, LINE_MAX - 22, k.at('B'));
		const value = price(k.need('C'), k.at('C'));
		const isPayment = k.has('D') ? bit(k.need('D'), k.at('D')) : true;
		const mode = k.has('G') ? integer(k.need('G'), 1, 3, k.at('G')) : 1;
		const kind = k.has('X') ? integer(k.need('X'), 1, 10, k.at('X')) : 1;
		if (kind === 3) throw new Fail(12, k.at('X'));
		if (!this.tx) throw new Fail(449);
		// wybór: płatności i reszty to osobne rejestry na każdy numer płatności A.
		const reg = isPayment ? this.tx.payments : this.tx.changes;
		const current = reg.get(slot)?.value ?? 0;
		const next = mode === 1 ? value : mode === 2 ? current + value : current - value;
		if (next < 0) throw new Fail(479);
		reg.set(slot, { kind, name, value: next });
	},
	// s. 79: zamknięcie (R A suma) albo anulowanie (R B).
	LCL(ctx) {
		const r = new Group(parts(this.fields(ctx, 'R').need('R'), R), 'AB', 'R');
		if (r.has('A') && r.has('B')) throw new Fail(14);
		if (r.has('B')) {
			if (r.need('B') !== '') throw new Fail(6, r.at('B'));
			if (!this.tx) throw new Fail(449);
			// wybór: anulowanie bez papieru przechodzi (dokument mówi o pozycji i zakończeniu).
			this.cancelTx();
			return;
		}
		const total = price(r.need('A'), r.at('A'));
		ctx.closing = total;
		if (!this.tx) throw new Fail(449);
		if (!this.tx.items.length) throw new Fail(482);
		this.requirePaperInReceipt(ctx.conn);
		const sum = sumOf(this.tx.items.map((i) => i.value));
		if (total !== sum) throw new Fail(465);
		if (sum <= 0) throw new Fail(1008);
		const tx = this.tx;
		if (tx.payments.size || tx.changes.size) {
			const balance = sumOf([...tx.payments.values()].map((p) => p.value)) - sumOf([...tx.changes.values()].map((p) => p.value));
			if (balance !== sum) throw new Fail(475);
		}
		this.commit(ctx, sum);
	},
	// s. 73–74: NIP nabywcy dla paragonu — A NIP, opcjonalnie B linia pod nim (oba 1..<line_max_len>).
	// wybór: dokument nie mówi, kiedy rozkaz wysłać — emulator przyjmuje go przy otwartym paragonie
	// (449 bez paragonu), kolejny zastępuje poprzedni.
	LNP(ctx) {
		const o = new Group(parts(this.fields(ctx, 'O').need('O'), R), 'AB', 'O');
		const nip = text(o.need('A'), 1, LINE_MAX, o.at('A'));
		const extra = o.has('B') ? [text(o.need('B'), 1, LINE_MAX, o.at('B'))] : [];
		if (!this.tx) throw new Fail(449);
		this.tx.nip = [nip, ...extra];
	},
	// s. 86–87: dane klienta dla e-paragonu, jedna lub wiele w rozkazie; ponowny typ nadpisuje, pusta
	// wartość kasuje. wybór: rozkaz jest niepodzielny (błąd dowolnej danej odrzuca całość), a każda
	// dana wymaga wszystkich trzech pól A, B, C — dokument ich nie oznacza jako opcjonalnych.
	LCD(ctx) {
		const list = fieldParts(ctx);
		if (!list.length) throw new Fail(2, 'A');
		for (const f of list) if (f.desc !== 'A') throw new Fail(f.desc === '' ? 18 : 3, f.desc);
		const parsed = list.map((f) => {
			const d = new Group(parts(f.content, R), 'ABC', 'A');
			const type = integer(d.need('A'), 1, 6, d.at('A'));
			const value = text(d.need('B'), 0, type === 1 ? 20 : 200, d.at('B'));
			return { type, value, print: bit(d.need('C'), d.at('C')) };
		});
		for (const x of parsed) {
			if (x.value === '') this.customer.delete(x.type);
			else this.customer.set(x.type, { value: x.value, print: x.print });
		}
	},
	// s. 87: odczyt linku do e-paragonu — bez pól ostatni paragon, z polami A (numer) i B (doba).
	// wybór: link istnieje tylko dla paragonu z wydrukowanym kodem QR (Y = 1 i papier); inaczej błąd 466
	// (błędy s. 3: kod 466 opisuje brak ostatniego paragonu — dokument nie wskazuje kodu dla brakującego linku).
	dER(ctx) {
		const g = this.fields(ctx, 'AB');
		if (g.has('A') !== g.has('B')) throw new Fail(2, g.has('A') ? 'B' : 'A');
		const link = g.has('A') ? this.qrLinks.get(`${integer(g.need('B'), 1, 999_999_999, 'B')}/${integer(g.need('A'), 1, 999_999_999, 'A')}`) : this.lastQr;
		if (!link) throw new Fail(466);
		ctx.out.push(`A${link}`);
	},
	// s. 88: ostatni paragon przesłany do Serwera Producenta — zera, gdy nic nie przesłano.
	// wybór: pole A bez wartości jest wymagane (dokument podaje je w rozkazie bez opisu wartości).
	YJR(ctx) {
		if (this.fields(ctx, 'A').need('A') !== '') throw new Fail(6, 'A');
		const seen = this.readDelivered();
		ctx.out.push(`AA${seen?.no ?? 0}${R}B${seen?.day ?? 0}`);
	},
	// s. 141: stan usługi — 1 e-paragon (0/1), 2 wydłużony kod QR (wybór: zawsze 0, nie jest emulowany).
	YSS(ctx) {
		const id = integer(this.fields(ctx, 'A').need('A'), 1, 2, 'A');
		ctx.out.push(`A${id}`, `B${id === 1 ? 'eReceipt' : 'extendedQR'}`, `C${id === 1 && !this.faults.edocServiceOff ? 1 : 0}`);
	},
	// s. 80: wznowienie wydruku przerwanego brakiem papieru. wybór: bez papieru 710; bez przerwanego
	// wydruku rozkaz niczego nie robi i nie zgłasza błędu.
	LCP() {
		if (!this.pendingPrintout) return;
		this.requirePrinter();
		this.pendingPrintout = false;
		this.print('resume', 'WZNOWIENIE WYDRUKU', [center('DOKOŃCZENIE PRZERWANEGO PARAGONU')]);
	},
	// s. 84, 12–13: liczniki kwotowe. Online: rodzaje 1–8 bez 4. wybór: faktur emulator nie
	// wystawia (2, 6 — zera), opłat aptecznych nie ma (7 — 0,00).
	SAR(ctx) {
		const kind = integer(this.fields(ctx, 'C').need('C'), 1, 8, 'C');
		if (kind === 4) throw new Fail(12, 'C');
		const open = Array<number>(SLOTS).fill(0);
		for (const i of this.tx?.items ?? []) open[i.slot] += i.value;
		const sums = (gross: number[], tax: number[]) => {
			const rates = (xs: number[]) => [...LETTERS].map((l, i) => `${l}${formatPrice(xs[i])}`).join(U);
			const net = gross.map((g, i) => g - tax[i]);
			return `A${rates(gross)}${R}B${rates(net)}${R}C${rates(tax)}${R}D${formatPrice(sumOf(tax))}${R}E${formatPrice(sumOf(gross))}`;
		};
		const zero = Array<number>(SLOTS).fill(0);
		const counters: Record<number, string> = {
			1: sums(this.totals.gross, this.totals.tax),
			2: sums(zero, zero),
			3: sums(open, open.map((g, i) => taxOf(g, this.vat[i]))),
			5: `E${formatPrice(this.totals.cancelledSum)}`,
			6: `E${formatPrice(0)}`,
			7: `E${formatPrice(0)}`,
			8: `A${[...LETTERS].map((l, i) => `${l}${formatPrice(open[i])}`).join(U)}`
		};
		ctx.out.push(`C${kind}`, `D${counters[kind]}`);
	},
	// s. 84–85: numer ostatnio wystawionego paragonu.
	SER(ctx) {
		this.fields(ctx, '');
		ctx.out.push(`J${this.receiptNo}`);
	},
	// s. 85–86: totalizery sprzedaży A–G od ostatniego raportu dobowego.
	STR(ctx) {
		this.fields(ctx, '');
		ctx.out.push(`K${[...LETTERS].map((l, i) => `${l}${formatPrice(this.totals.gross[i])}`).join(R)}`);
	},
	// s. 164: liczniki ilościowe online. wybór: liczniki, których emulator nie prowadzi, mają 0.
	SQR(ctx) {
		const kind = integer(this.fields(ctx, 'A').need('A'), 1, 21, 'A');
		const values: Record<number, number> = { 1: this.totals.receipts, 2: this.totals.cancelledCount, 6: this.dailyReports.length + 1, 10: this.printNo };
		ctx.out.push(`A${kind}`, `B${values[kind] ?? 0}`);
	},
	// s. 88: numer następnego raportu dobowego.
	RNR(ctx) {
		this.fields(ctx, '');
		ctx.out.push(`A${this.dailyReports.length + 1}`);
	},
	// s. 102: odczyt stawek; '=' zwolniona, '?' nieużywana (s. 11–12).
	FTR(ctx) {
		this.fields(ctx, '');
		ctx.out.push(`A${[...LETTERS].map((l, i) => `${l}${rateField(this.vat[i])}`).join(R)}`);
	},
	// s. 102: zapis stawek. wybór: wszystkie siedem subpól obowiązkowe; stawka do 99,99;
	// numery błędów 412/413/414 z błędy s. 2 dobrane po opisie.
	FTW(ctx) {
		const a = new Group(parts(this.fields(ctx, 'A').need('A'), R), LETTERS, 'A');
		const next = [...LETTERS].map((l) => {
			const v = a.need(l);
			if (v === '=') return EXEMPT;
			if (v === '?') return INACTIVE;
			const n = decimal(v, 2, true, a.at(l));
			if (n > 9999) throw new Fail(12, a.at(l));
			return n;
		});
		if (this.tx || this.totals.receipts || this.totals.cancelledCount) throw new Fail(414);
		if (next.every((v) => v === INACTIVE)) throw new Fail(412);
		if (next.every((v, i) => v === this.vat[i])) throw new Fail(413);
		this.vat = next;
		this.print('vat', 'ZMIANA STAWEK PTU', next.map((v, i) => lr(`PTU ${LETTERS[i]}`, vatLabel(v))));
	},
	// s. 102: numer unikatowy.
	FNR(ctx) {
		this.fields(ctx, '');
		ctx.out.push(`B${UNIQUE}`);
	},
	// s. 107–109, 113–114: odczyt ustawień, jedno pole naraz (pola się wykluczają). Emulowane:
	// w — strona kodowa transmisji (s. 30, 51), n — ustawienia drukowania (s. 34). wybór: pozostałe
	// pola z listy ONLINE dają 3 jak pole nieznane; subpola n poza C to wartości emulatora.
	XHR(ctx) {
		const list = fieldParts(ctx);
		if (list.length !== 1) throw new Fail(list.length ? 14 : 2);
		const [f] = list;
		if (f.content !== '') throw new Fail(6, f.desc);
		if (f.desc === 'w') ctx.out.push(`wA${CODE_PAGE_NAMES[this.codePage]}`);
		else if (f.desc === 'n') ctx.out.push(`nA2${R}B1${R}C${LINE_MAX}${R}D${LINE_MAX}${R}E1${R}F${LINE_MAX - 6}`);
		else throw new Fail(3, f.desc);
	},
	// s. 114–115: typ urządzenia i kontrolery. Wartości emulatora (MODEL), nie prawdziwej drukarki.
	XTR(ctx) {
		this.fields(ctx, '');
		ctx.out.push(
			`B${MODEL.name}`,
			`C${MODEL.no}`,
			`D${MODEL.firmware}`,
			`E${MODEL.firmwareNo}`,
			`FAEMU${R}BEMU${R}CEMU`,
			'GFP',
			`H${MODEL.subgroup}`,
			`IC${MODEL.no}${R}E${MODEL.firmwareNo}`,
			`JD${MODEL.firmware}${R}E${MODEL.firmwareNo}`,
			`KD${MODEL.firmware}${R}E${MODEL.firmwareNo}${R}^0`,
			`L${MODEL.name}`,
			`M${MODEL.firmware}`
		);
	},
	// s. 172, 154–155: usługa na interfejsie (1 socket, 2 BT, 3 serial, 4 USB), B domyślnie 1.
	// Socket 1 ma usługę protokół: STX, port, host, tryb (1 serwer), szyfrowanie. wybór: pozostałe
	// interfejsy bez usługi (C).
	YiR(ctx) {
		const g = this.fields(ctx, 'AB');
		const kind = integer(g.need('A'), 1, 4, 'A');
		const no = g.has('B') ? integer(g.need('B'), 1, 999_999_999, 'B') : 1;
		ctx.out.push(`A${kind}`, `B${no}`);
		if (kind !== 1 || no !== 1) return void ctx.out.push('C');
		const f = this.faults;
		ctx.out.push(`DASTX${R}B${this.info.port}${R}C${this.info.host}${R}D${f.clientMode ? 0 : 1}${R}E${f.encryption ? 1 : 0}`);
	},
	// s. 132 i 45–47: bajty statusu, zestawy po 32 bity (8 znaków hex).
	YSR(ctx) {
		const g = this.fields(ctx, 'R');
		const p = this.packages32();
		const pick = g.has('R') ? [integer(g.need('R'), 1, 6, 'R')] : [1, 2, 3, 4, 5, 6]; // <status_package_no_max_val> (s. 10)
		for (const n of pick) ctx.out.push(`SA${n}${R}B${hexBits(p[n] ?? [], 32)}`);
	},
	// s. 170–171 i 156–163: bajty statusu online — zestawy 1–2 po 128 bitów, 3 — 32 bity.
	ySR(ctx) {
		const g = this.fields(ctx, 'R');
		const p = this.packagesOnline();
		const pick = g.has('R') ? [integer(g.need('R'), 1, 3, 'R')] : [1, 2, 3];
		for (const n of pick) ctx.out.push(`SA${n}${R}B${hexBits(p[n].bits, p[n].width)}`);
	},
	// s. 132–133: ostatni błąd rozkazu z komputera (także przyczyna anulowania paragonu).
	YLE(ctx) {
		this.fields(ctx, '');
		ctx.out.push(`T${this.lastError.code}`);
		if (this.lastError.info !== null) ctx.out.push(`G${this.lastError.info}`);
	},
	// s. 133: tekst błędu. Teksty emulatora są własne (nie z urządzenia).
	YER(ctx) {
		const t = text(this.fields(ctx, 'T').need('T'), 0, 20, 'T');
		ctx.out.push(`T${t}`, `U${ERROR_TEXT[Number(t)] ?? `BŁĄD ${t}`}`);
	},
	// s. 165 i 153–154: zdalny wydruk. Emulowany tylko raport fiskalny dobowy (I = 1, J = 1).
	RRP(ctx) {
		const g = this.fields(ctx, 'IJO');
		const kind = integer(g.need('I'), 1, 17, 'I');
		const dest = integer(g.need('J'), 1, 2, 'J');
		// wybór: zabronione rodzaje (s. 153: 2, 7, 11, 13–17 dla drukarek online) i rodzaje
		// nieemulowane odrzuca błąd 502 (błędy s. 4) — dokument nie podaje numeru.
		if (kind !== 1 || dest !== 1) throw new Fail(502);
		if (g.has('O')) throw new Fail(3, 'O'); // s. 154: dla raportu dobowego pole pominięte
		// wybór: raport przy otwartym paragonie — 448 (błędy s. 3, „paragon otwarty”).
		if (this.tx) throw new Fail(448);
		this.requirePrinter();
		// wybór: powtórzony raport zerowy nie jest odrzucany — dokument nie opisuje takiej odmowy.
		this.dailyReport();
	},
	// s. 166 i 152–153: raport okresowy online. Emulowane rodzaje 1 (szczegółowy) i 3 (skrócony).
	RPP(ctx) {
		const g = this.fields(ctx, 'EFGS');
		const kind = integer(g.need('E'), 1, 8, 'E');
		if (kind === 4) throw new Fail(12, 'E');
		const range = new Group(parts(g.need('F'), R), 'ABCDEF', 'F');
		if (g.has('S')) bit(g.need('S'), 'S');
		// s. 44 (<settlement_auth>): pole G tylko przy raportach rozliczeniowych.
		if (g.has('G') && kind !== 2 && kind !== 8) throw new Fail(14);
		// wybór: raporty rozliczeniowe (2, 8) i zdarzeń (5–7) nie są emulowane — błąd 502.
		if (kind !== 1 && kind !== 3) throw new Fail(502);
		const kinds = ['A', 'B', 'C', 'E'].filter((k) => range.has(k));
		if (kinds.length !== 1 || range.has('D') !== kinds[0].startsWith('C') || range.has('F') !== kinds[0].startsWith('E')) throw new Fail(14);
		const ymd = (v: string, at: string) => {
			if (!/^\d{6}$/.test(v)) throw new Fail(8, at);
			const [y, m, d] = [Number(v.slice(0, 2)), Number(v.slice(2, 4)), Number(v.slice(4))];
			const dt = new Date(2000 + y, m - 1, d);
			if (m < 1 || m > 12 || dt.getDate() !== d) throw new Fail(12, at);
			return fmtDate(dt);
		};
		let reports = this.dailyReports;
		let label: string;
		if (range.has('B')) {
			const v = range.need('B');
			if (!/^\d{4}$/.test(v)) throw new Fail(8, range.at('B')); // <month_type> YYMM (s. 11)
			const [y, m] = [2000 + Number(v.slice(0, 2)), Number(v.slice(2))];
			if (m < 1 || m > 12) throw new Fail(12, range.at('B'));
			const now = this.now();
			// wybór: miesiąc bieżący i przyszły to „niezakończony miesiąc” (507, błędy s. 4).
			if (y * 12 + m >= now.getFullYear() * 12 + now.getMonth() + 1) throw new Fail(507);
			const prefix = `${y}-${String(m).padStart(2, '0')}-`;
			reports = reports.filter((d) => d.date.startsWith(prefix));
			label = `MIESIĘCZNY ${prefix.slice(0, 7)}`;
		} else if (range.has('C')) {
			const [a, b] = [integer(range.need('C'), 1, 999_999_999, range.at('C')), integer(range.need('D'), 1, 999_999_999, range.at('D'))];
			if (b < a) throw new Fail(501);
			reports = reports.filter((d) => d.no >= a && d.no <= b);
			label = `NR ${a} – ${b}`;
		} else if (range.has('E')) {
			const [a, b] = [ymd(range.need('E'), range.at('E')), ymd(range.need('F'), range.at('F'))];
			if (b < a) throw new Fail(500);
			reports = reports.filter((d) => d.date >= a && d.date <= b);
			label = `${a} – ${b}`;
		} else label = 'CAŁOŚĆ';
		if (this.tx) throw new Fail(448);
		if (!reports.length) throw new Fail(503);
		this.requirePrinter();
		const sum = emptyTotals();
		for (const d of reports) addTotals(sum, d.totals);
		this.print('periodic', `RAPORT OKRESOWY ${kind === 1 ? 'SZCZEGÓŁOWY' : 'SKRÓCONY'}`, [
			lr('ZAKRES', label),
			lr('RAPORTY DOBOWE', `${reports[0].no} – ${reports.at(-1)!.no}`),
			DIVIDER,
			...(kind === 1 ? reports.flatMap((d) => [lr(`RAPORT DOBOWY NR ${d.no}`, d.date), ...salesBlock(this.vat, d.totals), DIVIDER]) : []),
			center('PODSUMOWANIE'),
			...salesBlock(this.vat, sum),
			DIVIDER,
			...receiptCounters(sum)
		]);
	}
};

const ELZAB_CONTROLS: Control[] = [
	{ key: 'noPaper', label: 'Brak papieru (pozycja i zamknięcie anulują paragon, błąd 710)', type: 'checkbox', group: 'fault' },
	{ key: 'mechanism', label: 'Awaria mechanizmu (błąd 712, paragon zostaje)', type: 'checkbox', group: 'fault' },
	{ key: 'refuseCommand', label: 'Odmów rozkazu', type: 'text', group: 'fault', placeholder: 'np. LCL' },
	{ key: 'refuseCode', label: 'Kodem', type: 'number', group: 'fault', min: 1, max: 65535 },
	{ key: 'delaySeconds', label: 'Opóźnienie [s]', type: 'number', group: 'fault', min: 0, max: 120, step: 0.5 },
	{ key: 'busy', label: 'Zajęta — każdy rozkaz dostaje status SL', type: 'checkbox', group: 'fault' },
	{ key: 'silentAfterCommit', label: 'Cisza po zamknięciu paragonu (paragon wydrukowany)', type: 'checkbox', group: 'fault' },
	{ key: 'dropAfterCommit', label: 'Zerwanie połączenia po zamknięciu paragonu', type: 'checkbox', group: 'fault' },
	{ key: 'offline', label: 'Nie odpowiada (cisza na wszystko)', type: 'checkbox', group: 'fault' },
	{ key: 'paperOutOn', label: 'Papier kończy się przy rozkazie', type: 'text', group: 'fault', placeholder: 'np. LCL' },
	{ key: 'paperOutDuringPrint', label: 'Papier kończy się w trakcie wydruku paragonu (711, wydruk czeka)', type: 'checkbox', group: 'fault' },
	{ key: 'lateCommit', label: 'Zamknięcie paragonu kończy się po rozkazie z innego połączenia', type: 'checkbox', group: 'fault' },
	{ key: 'dailyAfterCommit', label: 'Raport dobowy z menu zaraz po paragonie', type: 'checkbox', group: 'fault' },
	{ key: 'foreignReceipt', label: 'Po zamknięciu cudzy paragon na tę samą kwotę', type: 'checkbox', group: 'fault' },
	{ key: 'cancelTakesNumber', label: 'Anulowany paragon zajmuje numer', type: 'checkbox', group: 'fault' },
	{ key: 'staleReply', label: 'Przed odpowiedzią poprzednia odpowiedź jeszcze raz', type: 'checkbox', group: 'fault' },
	{ key: 'training', label: 'Tryb szkoleniowy (bit 3 zestawu 2)', type: 'checkbox', group: 'fault' },
	{ key: 'clientMode', label: 'Socket w trybie klienta (YiR)', type: 'checkbox', group: 'setting' },
	{ key: 'encryption', label: 'Szyfrowanie włączone (YiR)', type: 'checkbox', group: 'setting' },
	{
		key: 'badCrc',
		label: 'Zła suma CRC16 w odpowiedzi',
		type: 'select',
		group: 'fault',
		options: [
			['off', 'wyłączona'],
			['replies', 'każda odpowiedź']
		]
	},
	// ELZAB nie ma bufora zaległych e-dokumentów w protokole (s. 87–88), więc bez akcji „ponów wysyłkę”.
	...EDOC_CONTROLS.filter((c) => c.key !== 'edocRetry'),
	{ key: 'edocServerAcceptsAll', label: 'E-paragon (YJR): serwer przyjmuje wszystkie paragony, także bez danych klienta (s. 88 milczy — wariant gorszy)', type: 'checkbox', group: 'setting' },
	{ key: 'edocYjrLagReads', label: 'E-paragon (YJR): tyle pierwszych odczytów po sprzedaży zwraca stary stan (s. 88 milczy; 0 = od razu)', type: 'number', group: 'setting', min: 0, max: 10, step: 1 },
	{
		key: 'codePage',
		label: 'Strona kodowa transmisji (<transmission_code_page>, s. 51)',
		type: 'select',
		group: 'setting',
		options: CODE_PAGES_ELZAB.map((c) => [c, CODE_PAGE_LABELS[c]])
	}
];
