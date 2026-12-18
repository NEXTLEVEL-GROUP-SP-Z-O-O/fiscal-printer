// E-dokument (eParagon i eFaktura) w emulatorze POSNET Online: polecenia z rozdziału „Polecenia
// eDokument” (POT-I-DEV-37, s. 328–358) i raportu `eparagonrep` (s. 228). Numery błędów 4250–4277
// pochodzą z tabeli na s. 450. Dokument nie opisuje, KIEDY drukarka zwraca który błąd ani co robi
// z papierem przy udanej wysyłce; wszystko, co wykracza poza opis pól i uwagi przy poleceniach,
// stoi w komentarzu „wybór” i na liście w docs/posnet.md.
//
// Pomiar na prawdziwej drukarce nie istnieje. Nieobsługiwane: serwery dodatkowe, harmonogram,
// grafiki i kontekst odczytu bufora (s. 336–344, 349–351, 353–354) — te polecenia odpowiadają jak
// na nieznany rozkaz.
import { EDOC_SEND_TIMEOUT_S, edocTapeLines, edocWaitSeconds, isoLocal, reach, type EdocFaults, type EdocTape } from '../core/edoc.ts';
import { lr, type Tape, type TapeDoc } from '../core/tape.ts';
import type { Control } from '../core/web.ts';
import { FieldError, PROTO, Refuse, parseBool, parseNum, type Parsed } from './protocol.ts';

type Ok = Extract<Parsed, { ok: true }>;
type Exec = (p: Ok, now: Date) => string[];

/** Błędy 4250–4277 (s. 450) i kody pozostałych tabel użyte przez e-dokument. */
export const EDOC_ERR = {
	QUEUE_FULL: 4250, // ERR_EPARAGON_QUEUE_FULL
	SEND_DATA: 4251, // ERR_EPARAGON_SEND_DATA (domyślnie emulator go nie zwraca: błąd wysyłki trafia do rekordu bufora; `edocTrendError`)
	FILE_OPEN: 4252, // ERR_EPARAGON_FILE_OPEN (tylko na żądanie, `edocTrendError`)
	FILE_WRITE: 4253, // ERR_EPARAGON_FILE_WRITE (tylko na żądanie)
	FILE_SIGN: 4254, // ERR_EPARAGON_FILE_SIGN (tylko na żądanie)
	INCORRECT_URL: 4255,
	LAST_DOC_EXIST: 4257, // ostatni paragon ma już e-dokument
	PROCESSING: 4256, // ERR_EPARAGON_PROCESSING (poprzedni e-dokument jest jeszcze wysyłany) — dokument nie mówi, które polecenia go zwracają
	REGISTER_IDZ: 4258, // identyfikator dla następnego e-dokumentu jest już zdeklarowany
	URL_LENGTH: 4259,
	CERT_TYPE: 4260,
	THUMBPRINT_LENGTH: 4271,
	URL_EMPTY: 4272,
	SERVER_CONFIG: 4273, // brak skonfigurowanego adresu serwera
	TEST_CONNECTION: 4275,
	IDZ_INVALID: 4277,
	PROTMEM_DOC_NOT_FOUND: 4000, // dokumentu nie ma w pamięci chronionej
	DOC_TYPE: 2917, // ERR_EC_DOC_TYPE
	TRNS_MODE: 2038, // ERR_TRNS_MODE
	PAR: 2063 // ERR_PAR
} as const;

/** `st` rekordu bufora (s. 345–346). */
export type EdocState = 0 | 1 | 2 | 3 | 4;
const STATE_TEXT: Record<EdocState, string> = { 0: 'NOWY', 1: 'WYSŁANY', 2: 'BŁĄD — BĘDZIE PONOWIONA', 3: 'NIEWYSŁANY — BEZ PONOWIEŃ', 4: 'ZAREZERWOWANY' };

/**
 * Ustawienia i przełączniki POSNET (s. 14–15, 330, 345, 450), których dokument nie rozstrzyga. Dwa rodzaje: wybory emulatora, których
 * domyślna wartość jest wariantem gorszym dla sterownika (`edocSendDelaySeconds`; `edocBoolFormat` — jedna z postaci dopuszczonych
 * przez dokument), oraz awaria na przełączniku, domyślnie wyłączona (`edocTrendError`; `edocTrendErrorWhen` dotyczy tylko jej).
 */
export type PosnetEdocFaults = {
	/**
	 * Czas [s], przez który `trend` z deklaracją IDZ czeka na wynik wysyłki; rekord ma wtedy `st` 0 (s. 15, 330, 345). Domyślnie `tt` = 30 s
	 * dla serwera bez odpowiedzi; dla serwera osiągalnego najwyżej `EDOC_REACHABLE_WAIT_S` (`edocWaitSeconds`); wyłączona usługa nie czeka.
	 */
	edocSendDelaySeconds: number;
	/** Błąd 4251–4254 w odpowiedzi na `trend` z deklaracją IDZ; 0 = brak (s. 450 nie wskazuje polecenia). */
	edocTrendError: 0 | 4251 | 4252 | 4253 | 4254;
	/** `after`: błąd PO wydruku paragonu (papier wyszedł, e-dokument nie); `before`: przed wydrukiem (nic nie wyszło, transakcja otwarta). */
	edocTrendErrorWhen: 'after' | 'before';
	/** Postać BOOL w odpowiedziach (s. 14 dopuszcza 1 t T Y y dla prawdy i 0 n N dla fałszu). */
	edocBoolFormat: 'digits' | 'TN' | 'YN' | 'lower';
};

/** Domyślne ustawienia: czas wysyłki to wariant gorszy dla sterownika (odpowiedź po próbie), przełącznik błędu `edocTrendError` wyłączony. */
export const POSNET_EDOC_DEFAULTS: PosnetEdocFaults = { edocSendDelaySeconds: EDOC_SEND_TIMEOUT_S, edocTrendError: 0, edocTrendErrorWhen: 'after', edocBoolFormat: 'digits' };

export const POSNET_EDOC_FAULT_TYPES = { edocSendDelaySeconds: 'number', edocTrendError: 'number', edocTrendErrorWhen: 'string', edocBoolFormat: 'string' } as const;

export const POSNET_EDOC_CONTROLS: Control[] = [
	{ key: 'edocSendDelaySeconds', label: 'E-paragon: trend z IDZ czeka na wynik wysyłki [s] — serwer bez odpowiedzi tyle (domyślnie tt = 30 s, maks. 120 s), serwer osiągalny najwyżej 2 s; w tym czasie rekord st0, idznext/idzprev → 4256', type: 'number', group: 'fault', min: 0, max: 120, step: 0.5 },
	{
		key: 'edocTrendError',
		label: 'E-paragon: awaria — trend z IDZ odpowiada błędem (s. 450 nie wskazuje polecenia); domyślnie wyłączona',
		type: 'select',
		group: 'fault',
		numeric: true,
		options: [
			['0', 'wyłączone'],
			['4251', '4251 błąd wysyłania danych'],
			['4252', '4252 błąd otwarcia pliku'],
			['4253', '4253 błąd zapisu do pliku'],
			['4254', '4254 błąd podpisywania pliku']
		]
	},
	{
		key: 'edocTrendErrorWhen',
		label: 'E-paragon: błąd trend — kiedy względem wydruku',
		type: 'select',
		group: 'fault',
		options: [
			['after', 'PO wydruku (papier wyszedł, e-dokument nie)'],
			['before', 'PRZED wydrukiem (nic nie wyszło, transakcja otwarta)']
		]
	},
	{
		key: 'edocBoolFormat',
		label: 'E-paragon: postać BOOL w odpowiedziach (s. 14)',
		type: 'select',
		group: 'setting',
		options: [
			['digits', '1 / 0'],
			['TN', 'T / N'],
			['YN', 'Y / N'],
			['lower', 't / n']
		]
	}
];

/** Rekord bufora = odpowiedź `eparagonbufferget` (s. 345–346) plus dane do taśmy. */
export type EdocRecord = {
	ha: number;
	ad: string;
	id: string;
	di: number;
	rd: string;
	uc: string;
	hc: number;
	cc: number;
	ac: number;
	st: EdocState;
	sd: string;
	pr: boolean;
	body: string[];
	doc: TapeDoc | null;
	/** Wysyłka w toku (`edocSendDelaySeconds`): do [at] rekord ma `st` 0, potem dostaje wynik [plan]. */
	settle?: { at: Date; plan: Plan };
};

/** Konfiguracja domyślnego serwera (s. 328–330). */
export type EdocConfig = { ad: string; ct: number; tp: string; gi: boolean; ft: boolean; td: boolean; hd: boolean; ex: boolean; gb: boolean; ts: number; tt: number };

/** Uwaga 2 przy `eparagonbufferget` (s. 346): rekord zarezerwowany ma tę datę i `di` 0. */
export const RESERVED_DATE = '2000-01-01T01:00:00+01:00';
export const EDOC_BUFFER = 500; // pojemność bufora wynika z przykładowego raportu `eparagonrep` (s. 228)
const PROTECTED = 10; // s. 355, uwaga 2: tyle najnowszych rekordów w stanie 1 lub 3 nie da się nadpisać

/** Wynik wysyłki dokumentu z deklaracją IDZ. `paper`: czy drukarka drukuje papierowy paragon. */
export type Plan = { rec: EdocRecord; st: 1 | 2 | 3; hc: number; cc: number; ac: number; paper: boolean; reach: ReturnType<typeof reach>; error?: number };

export type EdocHost = {
	now: () => Date;
	faults: () => EdocFaults & PosnetEdocFaults;
	tape: Tape;
	inTransaction: () => boolean;
	/** Numer ostatniego dokumentu z pamięci chronionej i ostatniego paragonu (0 — brak). */
	lastDocSeq: () => number;
	lastReceiptSeq: () => number;
	/** Skala czasu oczekiwania na wysyłkę (1 = pełny czas; mniej = krócej, np. w testach). */
	timeScale: () => number;
};

/** Adres serwera (s. 329–330): bez `https://` drukarka je dopisuje, wielkie litery przedrostka zamienia na małe. */
export function normalizeUrl(raw: string): string {
	if (raw === '') throw new Refuse(EDOC_ERR.URL_EMPTY);
	const m = /^(https:\/\/)?(.*)$/i.exec(raw)!;
	const rest = m[2];
	// wybór: dokument nie podaje, kiedy adres uchodzi za nieprawidłowy (4255) — odrzucamy inny schemat,
	// białe znaki i znaki sterujące; reszty składni RFC 3986 emulator nie sprawdza.
	if (rest === '' || /^[a-z][a-z0-9+.-]*:\/\//i.test(rest) || /[\s\u0000-\u001f\u007f]/.test(rest)) throw new Refuse(EDOC_ERR.INCORRECT_URL);
	// s. 329: do 80 znaków z przedrostkiem albo do 72 bez niego.
	if (m[1] ? raw.length > 80 : raw.length > 72) throw new Refuse(EDOC_ERR.URL_LENGTH);
	return `https://${rest}`;
}

export class Edoc {
	active = true;
	config!: EdocConfig;
	buffer: EdocRecord[] = [];
	nextHa = 1;
	declared: EdocRecord | null = null;
	override = false;
	/** Ostatni paragon z numerem w pamięci chronionej: czy ma już e-dokument (s. 335, błąd 4257). */
	private last: { seq: number; body: string[]; registered: boolean } | null = null;

	constructor(private host: EdocHost) {
		this.reset();
	}

	/** wybór: domyślnie usługa aktywna i serwer ustawiony — bez tego każdy test zaczynałby od konfiguracji. */
	reset() {
		this.active = true;
		this.config = { ad: 'https://eparagon.emulator.invalid', ct: 1, tp: '', gi: false, ft: true, td: true, hd: true, ex: false, gb: false, ts: 15, tt: 30 };
		this.buffer = [];
		this.nextHa = 1;
		this.declared = null;
		this.override = false;
		this.last = null;
	}

	/** Czy drukarka w ogóle wysyła: stan z `eparagonstatusset` i awaria „usługa wyłączona”. */
	get on(): boolean {
		return this.active && !this.host.faults().edocServiceOff;
	}

	counts() {
		const n = (st: EdocState) => this.buffer.filter((r) => r.st === st).length;
		return { ne: n(0), ok: n(1), fi: n(2), ft: n(3), re: n(4), fr: EDOC_BUFFER - this.buffer.length };
	}

	// ─── Polecenia ──────────────────────────────────────────────────────────

	commands(): Record<string, { params: string[]; run: Exec }> {
		const cfgParams = ['ad', 'ct', 'tp', 'gi', 'ft', 'td', 'hd', 'ex', 'gb', 'ts', 'tt'];
		return {
			// s. 328: odczyt konfiguracji domyślnego serwera. wybór: pole `tp` (odcisk certyfikatu) pomijane, gdy puste — dokument milczy,
			// czy pusty odcisk jest w odpowiedzi; sterownik ma czytać `tp` jako opcjonalne.
			eparagondefaultget: {
				params: [],
				run: () => {
					const c = this.config;
					const b = (v: boolean) => this.bool(v);
					return [`ad${c.ad}`, `ct${c.ct}`, ...(c.tp ? [`tp${c.tp}`] : []), `gi${b(c.gi)}`, `ft${b(c.ft)}`, `td${b(c.td)}`, `hd${b(c.hd)}`, `ex${b(c.ex)}`, `gb${b(c.gb)}`, `ts${c.ts}`, `tt${c.tt}`];
				}
			},
			// s. 329–330: ustawienie; brak `ad` zostawia dotychczasowy adres (uwaga 2: adres domyślny).
			eparagondefaultset: { params: cfgParams, run: (p) => this.defaultSet(p) },
			// s. 331–332
			eparagonstatusget: { params: [], run: () => [`st${this.bool(this.on)}`] },
			eparagonstatusset: {
				params: ['st'],
				run: (p) => {
					const st = p.params.get('st');
					if (st === undefined) throw new FieldError(PROTO.MANDATORY_FIELDS, 'st');
					this.active = parseBool(st, 'st');
					return [];
				}
			},
			// s. 333: kasuje IDZ nadany `eparagonidznext`. wybór: bez nadanego IDZ — zwykłe potwierdzenie.
			eparagonidzcancel: {
				params: [],
				run: () => {
					const d = this.declared;
					if (d) this.buffer = this.buffer.filter((r) => r !== d);
					this.declared = null;
					return [];
				}
			},
			// s. 334
			eparagonidznext: { params: ['id', 'ad'], run: (p) => this.idzNext(p) },
			// s. 335
			eparagonidzprev: { params: ['id', 'ad'], run: (p, now) => this.idzPrev(p, now) },
			// s. 345–346
			eparagonbufferget: {
				params: ['hd'],
				run: (p) => {
					const hd = p.params.get('hd');
					if (hd === undefined) throw new FieldError(PROTO.MANDATORY_FIELDS, 'hd');
					const n = parseNum(hd, 'hd');
					// wybór: dokument nie podaje odpowiedzi na nieznany identyfikator — błąd parametru (2063).
					const r = Number.isInteger(n) ? this.buffer.find((x) => x.ha === n) : undefined;
					if (!r) throw new Refuse(EDOC_ERR.PAR);
					return [`ad${r.ad}`, `di${r.di}`, `id${r.id}`, `hd${r.ha}`, `rd${r.rd}`, `uc${r.uc}`, `hc${r.hc}`, `cc${r.cc}`, `ac${r.ac}`, `st${r.st}`, `sd${r.sd}`, `pr${this.bool(r.pr)}`];
				}
			},
			// s. 347
			eparagonbufferdelall: {
				params: [],
				run: () => {
					this.buffer = [];
					this.declared = null;
					return [];
				}
			},
			// s. 348
			eparagonbufferdelrec: {
				params: ['hd'],
				run: (p) => {
					const hd = p.params.get('hd');
					if (hd === undefined) throw new FieldError(PROTO.MANDATORY_FIELDS, 'hd');
					const n = parseNum(hd, 'hd');
					const r = Number.isInteger(n) ? this.buffer.find((x) => x.ha === n) : undefined;
					if (!r) throw new Refuse(EDOC_ERR.PAR); // wybór: jak `eparagonbufferget`
					this.buffer = this.buffer.filter((x) => x !== r);
					if (this.declared === r) this.declared = null;
					return [];
				}
			},
			// s. 352: ap kod aplikacji, ht kod HTTP, cu kod CURL. wybór: awaria „serwer nieosiągalny” to błąd 4275
			// (s. 450, błąd nieudanego połączenia testowego), nie odpowiedź z kodami ≠ 0 — dokument dopuszcza obie.
			eparagonconnectiontest: {
				params: ['ad'],
				run: (p) => {
					if (p.params.has('ad')) normalizeUrl(p.params.get('ad')!);
					else this.defaultAddress();
					if (reach(this.host.faults()) === 'serverDown') throw new Refuse(EDOC_ERR.TEST_CONNECTION);
					return ['ap0', 'ht200', 'cu0'];
				}
			},
			// s. 355–356
			eparagonbufferoverrideset: {
				params: ['ov'],
				run: (p) => {
					const ov = p.params.get('ov');
					if (ov === undefined) throw new FieldError(PROTO.MANDATORY_FIELDS, 'ov');
					this.override = parseBool(ov, 'ov');
					return [];
				}
			},
			eparagonbufferoverrideget: { params: [], run: () => [`ov${this.bool(this.override)}`] },
			// s. 357
			eparagonbufferfreecntget: { params: [], run: () => [`rc${this.counts().fr}`] },
			// s. 358: fr, ne, ok, fi, ft, re.
			eparagonbuffersummaryget: {
				params: [],
				run: () => {
					const c = this.counts();
					return [`fr${c.fr}`, `ne${c.ne}`, `ok${c.ok}`, `fi${c.fi}`, `ft${c.ft}`, `re${c.re}`];
				}
			}
		};
	}

	/** BOOL w odpowiedzi (s. 14 opisuje wejście; postać wyjścia dokument zostawia otwartą): `edocBoolFormat`. */
	private bool(v: boolean): string {
		const pair = { digits: ['1', '0'], TN: ['T', 'N'], YN: ['Y', 'N'], lower: ['t', 'n'] }[this.host.faults().edocBoolFormat];
		return v ? pair[0] : pair[1];
	}

	/** Czy któryś rekord czeka na wynik wysyłki (`edocSendDelaySeconds`) — wtedy nowy e-dokument odpowiada 4256. */
	private get sending(): boolean {
		return this.buffer.some((r) => r.settle);
	}

	/**
	 * Kończy wysyłki, których czas minął — wołane przed każdym poleceniem. [doneHa] — rekord, którego odpowiedź `trend` właśnie
	 * poszła po oczekiwaniu: próba się skończyła, więc rekord dostaje wynik niezależnie od zegara drukarki (zegar testów stoi).
	 */
	settle(now: Date, doneHa?: number) {
		for (const rec of this.buffer) {
			if (!rec.settle || (rec.settle.at > now && rec.ha !== doneHa)) continue;
			const { plan } = rec.settle;
			rec.settle = undefined;
			Object.assign(rec, { st: plan.st, hc: plan.hc, cc: plan.cc, ac: plan.ac, sd: isoLocal(now) });
			if (rec.doc) rec.doc.lines = this.tapeLines(rec, plan.error);
		}
	}

	private defaultAddress(): string {
		if (!this.config.ad) throw new Refuse(EDOC_ERR.SERVER_CONFIG);
		return this.config.ad;
	}

	private defaultSet(p: Ok): string[] {
		const next = { ...this.config };
		if (p.params.has('ad')) next.ad = normalizeUrl(p.params.get('ad')!);
		else if (!next.ad) throw new FieldError(PROTO.MANDATORY_FIELDS, 'ad'); // s. 330, uwaga 2
		if (p.params.has('ct')) {
			const ct = parseNum(p.params.get('ct')!, 'ct');
			if (![0, 1, 2].includes(ct)) throw new Refuse(EDOC_ERR.CERT_TYPE);
			next.ct = ct;
		}
		if (p.params.has('tp')) {
			const tp = p.params.get('tp')!;
			if (!/^[0-9a-fA-F]{40}$/.test(tp)) throw new Refuse(EDOC_ERR.THUMBPRINT_LENGTH);
			next.tp = tp;
		}
		for (const k of ['gi', 'ft', 'td', 'hd', 'ex', 'gb'] as const) if (p.params.has(k)) next[k] = parseBool(p.params.get(k)!, k);
		for (const k of ['ts', 'tt'] as const) {
			if (!p.params.has(k)) continue;
			const n = parseNum(p.params.get(k)!, k);
			if (!Number.isInteger(n) || n < 0 || n > 120) throw new Refuse(EDOC_ERR.PAR); // s. 329: 0–120 s; wybór: numer błędu
			next[k] = n;
		}
		this.config = next;
		return [];
	}

	/** Pola `id` i `ad` wspólne dla `idznext` i `idzprev` (s. 334–335). */
	private idzFields(p: Ok): { id: string; ad: string } {
		const id = p.params.get('id');
		if (id === undefined) throw new FieldError(PROTO.MANDATORY_FIELDS, 'id');
		// s. 334: do 128 znaków. wybór: dokument nie mówi, jaki błąd zwraca dłuższy `id` — emulator odpowiada błędem
		// długości pola ramki (er10), nie 4277; sterownik nie może zakładać żadnego z nich, tylko ściąć IDZ do 128 znaków.
		if ([...id].length > 128) throw new FieldError(PROTO.DATA_LENGTH, 'id');
		// wybór: dla `ad` przy idznext dokument podaje wyłącznie „do 80 znaków”; emulator przenosi tu regułę z `defaultset`
		// (80 z przedrostkiem, 72 bez, dopisanie `https://`) — surowszą i bezpieczną: adres ≤ 72 znaki bez przedrostka przejdzie zawsze.
		const ad = p.params.has('ad') ? normalizeUrl(p.params.get('ad')!) : this.defaultAddress();
		// wybór: dokument nie mówi, kiedy pole IDZ uchodzi za nieprawidłowe (4277) — odrzucamy pusty napis.
		if (id === '') throw new Refuse(EDOC_ERR.IDZ_INVALID);
		return { id, ad };
	}

	/** Miejsce w buforze (s. 355, uwaga 2): przy pełnym nadpisuje najstarszy rekord o stanie 1 albo 3 (z `ov` także 2). */
	private makeRoom() {
		if (this.buffer.length < EDOC_BUFFER) return;
		const guard = new Set(this.buffer.filter((r) => r.st === 1 || r.st === 3).slice(-PROTECTED));
		const victim = this.buffer.find((r) => !guard.has(r) && (r.st === 1 || r.st === 3 || (this.override && r.st === 2)));
		if (!victim) throw new Refuse(EDOC_ERR.QUEUE_FULL);
		this.buffer = this.buffer.filter((r) => r !== victim);
	}

	private reserve(id: string, ad: string): EdocRecord {
		this.makeRoom();
		const rec: EdocRecord = { ha: this.nextHa++, ad, id, di: 0, rd: RESERVED_DATE, uc: '', hc: 0, cc: 0, ac: 0, st: 4, sd: RESERVED_DATE, pr: false, body: [], doc: null };
		this.buffer.push(rec);
		return rec;
	}

	/**
	 * s. 334: deklaracja przed `trinit` (przyszły eParagon) albo w transakcji (obecny dokument). Zwraca `ha`.
	 * Uwaga 4 (po `trend`, przed `trftrend`) nie dotyczy emulatora — nie ma `trftrend`.
	 * wybór: druga deklaracja przed zużyciem pierwszej to błąd 4258 (identyfikator następnego e-dokumentu już zdeklarowany).
	 */
	private idzNext(p: Ok): string[] {
		const { id, ad } = this.idzFields(p);
		// wybór: s. 450 podaje błąd 4256 (e-dokument w trakcie wysyłki) bez wskazania poleceń; odmawiają tylko idznext i idzprev.
		if (this.sending) throw new Refuse(EDOC_ERR.PROCESSING);
		if (this.declared) throw new Refuse(EDOC_ERR.REGISTER_IDZ);
		this.declared = this.reserve(id, ad);
		return [`ha${this.declared.ha}`];
	}

	/**
	 * s. 335: tylko poza transakcją. wybór: błędy — w transakcji 2038, brak paragonu albo ostatni dokument
	 * to nie paragon: 4000 / 2917, paragon już z e-dokumentem 4257, trwająca deklaracja 4258.
	 */
	private idzPrev(p: Ok, now: Date): string[] {
		const { id, ad } = this.idzFields(p);
		if (this.host.inTransaction()) throw new Refuse(EDOC_ERR.TRNS_MODE);
		if (this.sending) throw new Refuse(EDOC_ERR.PROCESSING);
		if (this.declared) throw new Refuse(EDOC_ERR.REGISTER_IDZ);
		const last = this.last;
		if (!last) throw new Refuse(EDOC_ERR.PROTMEM_DOC_NOT_FOUND);
		if (this.host.lastDocSeq() !== last.seq || this.host.lastReceiptSeq() !== last.seq) throw new Refuse(EDOC_ERR.DOC_TYPE);
		if (last.registered) throw new Refuse(EDOC_ERR.LAST_DOC_EXIST);
		const rec = this.reserve(id, ad);
		this.register(this.plan(rec), last.seq, now, last.body, true);
		return [`ha${rec.ha}`];
	}

	// ─── Wysyłka ────────────────────────────────────────────────────────────

	/**
	 * Wynik wysyłki dla bieżących awarii. Uwaga 5 przy `eparagondefaultset` (s. 330): gdy wysyłka się nie
	 * uda, paragon jest drukowany — stąd `paper` przy każdym wyniku poza udanym. wybór: usługa wyłączona
	 * i odrzucony identyfikator zachowują się jak nieudana wysyłka (paragon na papierze), a `st` 3 oznacza
	 * „bez ponowień”; kody `hc` 400 i `ac` 1 to wartości emulatora (dokument podaje tylko 0 = ok).
	 * Przy udanej wysyłce papieru brak — dokument tego wprost nie mówi, wynika z uwagi 5 i pola `pr`.
	 */
	plan(rec: EdocRecord): Plan {
		const r = reach({ ...this.host.faults(), edocServiceOff: !this.on });
		if (r === 'serviceOff') return { rec, st: 3, hc: 0, cc: 0, ac: 1, paper: true, reach: r };
		if (r === 'serverDown') return { rec, st: 2, hc: 0, cc: 7, ac: 1, paper: true, reach: r }; // cc 7 = CURLE_COULDNT_CONNECT
		if (r === 'badId') return { rec, st: 3, hc: 400, cc: 0, ac: 1, paper: true, reach: r };
		return { rec, st: 1, hc: 200, cc: 0, ac: 0, paper: false, reach: r };
	}

	/** Deklaracja do zużycia przez `trend`; `null` — dokument bez e-dokumentu. */
	planDeclared(): Plan | null {
		return this.declared ? this.plan(this.declared) : null;
	}

	/**
	 * Błąd 4251–4254, który `trend` z deklaracją IDZ ma zwrócić (`edocTrendError`); `null` — brak deklaracji albo przełącznik wyłączony.
	 * wybór: s. 450 podaje tylko nazwy błędów. Po błędzie PO wydruku paragon wyszedł na papierze, a rekord ma stan 2 (4251,
	 * drukarka ponowi) albo 3 (4252–4254, bez ponowień).
	 */
	trendError(): { code: number; when: 'after' | 'before' } | null {
		const f = this.host.faults();
		return this.declared && f.edocTrendError ? { code: f.edocTrendError, when: f.edocTrendErrorWhen } : null;
	}

	/** Wynik wysyłki dla błędu zwróconego przez `trend` po wydruku: paragon na papierze, e-dokument nie wysłany. */
	planFailed(rec: EdocRecord, code: number): Plan {
		return { rec, st: code === EDOC_ERR.SEND_DATA ? 2 : 3, hc: 0, cc: 0, ac: 1, paper: true, reach: 'serverDown', error: code };
	}

	/** Czas oczekiwania na wynik wysyłki [s] (`edocWaitSeconds`), pomnożony przez skalę czasu drukarki. */
	sendDelay(plan: Plan): number {
		return edocWaitSeconds(this.host.faults().edocSendDelaySeconds, plan.reach) * this.host.timeScale();
	}

	/**
	 * Zapisuje wynik wysyłki w rekordzie i wypisuje wpis e-dokumentu na taśmie. [printedBefore] — paragon
	 * wydrukowano wcześniej (`eparagonidzprev`), więc `pr` jest 1 niezależnie od wyniku.
	 */
	register(plan: Plan, seq: number, now: Date, body: string[], printedBefore = false) {
		const rec = plan.rec;
		const at = isoLocal(now);
		Object.assign(rec, { st: plan.st, hc: plan.hc, cc: plan.cc, ac: plan.ac, di: seq, rd: at, sd: at, pr: printedBefore || plan.paper, body });
		// Wysyłka w toku: do upływu czasu rekord jest „nowy” (st 0, s. 345), a wynik czeka w `settle`. Nie dotyczy błędu z `trend`.
		const delay = plan.error ? 0 : this.sendDelay(plan);
		if (delay > 0) Object.assign(rec, { st: 0, hc: 0, cc: 0, ac: 0, settle: { at: new Date(now.getTime() + delay * 1000), plan } });
		if (rec === this.declared) this.declared = null;
		this.last = { seq, body, registered: true };
		rec.doc = this.host.tape.print(seq, 'edoc', now, this.tapeLines(rec, plan.error));
	}

	/** Paragon bez e-dokumentu — zapamiętany dla `eparagonidzprev`. */
	remember(seq: number, body: string[]) {
		this.last = { seq, body, registered: false };
	}

	/**
	 * Ponowna wysyłka rekordów ze stanem 2 (s. 345: rekord ze stanem 2 jest wysyłany ponownie). Harmonogram prób
	 * (s. 342) nie jest emulowany — próbę uruchamia strona albo test. Zwraca liczbę zmienionych rekordów.
	 */
	retry(now: Date): number {
		let n = 0;
		for (const rec of this.buffer.filter((r) => r.st === 2)) {
			const plan = this.plan(rec);
			if (plan.reach === 'serverDown' || plan.reach === 'serviceOff') continue;
			Object.assign(rec, { st: plan.st, hc: plan.hc, cc: plan.cc, ac: plan.ac, sd: isoLocal(now) });
			if (rec.doc) rec.doc.lines = this.tapeLines(rec);
			n++;
		}
		return n;
	}

	private tapeLines(rec: EdocRecord, error?: number): string[] {
		const e: EdocTape = {
			protocol: 'POSNET',
			idLabel: 'IDZ',
			id: rec.id,
			ref: String(rec.ha),
			paper: rec.pr,
			state: STATE_TEXT[rec.st],
			extra: [`Serwer: ${rec.ad}`, lr('HTTP / CURL / aplikacja', `${rec.hc} / ${rec.cc} / ${rec.ac}`), ...(error ? [`Błąd trend: ${error}`] : []), ...(rec.settle ? ['Wysyłka w toku (st 0)'] : [])],
			body: rec.body
		};
		return edocTapeLines(e);
	}
}
