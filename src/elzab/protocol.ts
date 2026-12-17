// Warstwa ramek ElzabSTX: ramka `STX [header] FS [data] CRC16 ETX`, blok nagłówka, statusy
// transmisji, kompletowanie rozkazu z wielu ramek, składnia bloku danych (pola, subpola,
// elementy) i liczby. Źródła: specs/elzab-stx-podstawy.pdf (ed. 0.17, numery stron „p. s.”)
// i specs/elzab-stx-drukarki.pdf (ed. 0.37, „d. s.”). Miejsca, w których dokumenty milczą,
// mają komentarz „wybór”.

export const STX = 0x02;
export const ETX = 0x03;
export const FS = 0x1c;
export const GS = 0x1d;
export const RS = 0x1e;
export const US = 0x1f;

/** p. s. 5: maksymalna długość ramki. wybór: liczona ze znakami STX i ETX. */
export const MAX_FRAME = 1024;
/** p. s. 8: maksymalna długość bloku danych. wybór: dłuższy blok to też status SB. */
export const MAX_DATA = 956;
/** p. s. 6: każde urządzenie ma własny limit ramek rozkazu (SK). wybór: dokument go nie podaje — 16. */
export const MAX_FRAMES = 16;

/** p. s. 8: CRC-16/ARC — wielomian x16+x15+x2+1 (0x8005, odbity 0xA001), start 0. Kontrola algorytmu: „123456789” → 0xBB3D. */
export function crc16(bytes: ArrayLike<number>): number {
	let crc = 0;
	for (let i = 0; i < bytes.length; i++) {
		crc ^= bytes[i];
		for (let bit = 0; bit < 8; bit++) crc = crc & 1 ? (crc >>> 1) ^ 0xa001 : crc >>> 1;
	}
	return crc;
}

const hex4 = (n: number) => n.toString(16).toUpperCase().padStart(4, '0');
const ascii = (text: string) => [...text].map((c) => c.charCodeAt(0) & 0xff);

/**
 * Pola nagłówka w kolejności z p. s. 5: command_id, receiver_status, frame_no, max_frame_no,
 * data_transformation, [direction, sender]. Pusty napis = wartość domyślna (p. s. 7–8).
 */
export type HeaderFields = string[];

/**
 * Buduje ramkę. Suma liczona „od pierwszego znaku bloku header do ostatniego znaku bloku data”
 * (p. s. 8). wybór: zakres obejmuje leżący między nimi FS — inaczej przy pustym nagłówku nie
 * byłoby „pierwszego znaku”; to samo wyliczenie stosuje strona odbiorcza.
 */
export function buildFrame(header: HeaderFields | string, data: ArrayLike<number>): Uint8Array {
	const head = ascii(typeof header === 'string' ? header : header.join('\x1d'));
	const body = [...head, FS, ...Array.from(data)];
	return Uint8Array.from([STX, ...body, ...ascii(hex4(crc16(body))), ETX]);
}

/** Psuje sumę ramki (ostatnia cyfra przed ETX) — awaria strony i testy. */
export function corruptCrc(frame: Uint8Array): Uint8Array {
	const out = Uint8Array.from(frame);
	const i = out.length - 2;
	out[i] = out[i] === 0x30 ? 0x31 : 0x30;
	return out;
}

export type Inbound =
	| { kind: 'frame'; header: Uint8Array; data: Uint8Array; crcOk: boolean; raw: Uint8Array }
	/** Ramka, na którą odpowiedzią jest status transmisji bez wykonania (p. s. 5, 8). */
	| { kind: 'bad'; status: 'SB' | 'SC' | 'SE'; header: Uint8Array | null; raw: Uint8Array }
	| { kind: 'garbage'; raw: Uint8Array };

const isHex = (b: number) => (b >= 0x30 && b <= 0x39) || (b >= 0x41 && b <= 0x46) || (b >= 0x61 && b <= 0x66);

/**
 * Strumień bajtów z gniazda → ramki. Ramka może przyjść w kawałkach albo sklejona z następną.
 * Bajty poza ramką są pomijane („kasa nie pytana nie przyśle danych”, p. s. 5 — dokument nie
 * mówi o śmieciach na łączu; wybór: cisza). STX w środku ramki: STX nie może wystąpić w blokach
 * (p. s. 5), więc wybór — poprzednia ramka dostaje SE, od STX zaczyna się nowa.
 */
export class ElzabStream {
	private inFrame = false;
	private buf: number[] = [];
	private length = 0;

	push(chunk: Uint8Array): Inbound[] {
		const out: Inbound[] = [];
		let garbage: number[] = [];
		const flush = () => {
			if (garbage.length) out.push({ kind: 'garbage', raw: Uint8Array.from(garbage) });
			garbage = [];
		};
		for (const b of chunk) {
			if (!this.inFrame) {
				if (b === STX) {
					flush();
					this.start();
				} else garbage.push(b);
				continue;
			}
			if (b === STX) {
				out.push(this.finish(false));
				this.start();
				continue;
			}
			this.length += 1;
			if (b === ETX) {
				out.push(this.finish(true));
				this.inFrame = false;
				continue;
			}
			// Za długa ramka: dalsze bajty nie są pamiętane, SB po ETX.
			if (this.length + 2 <= MAX_FRAME) this.buf.push(b);
		}
		flush();
		return out;
	}

	private start() {
		this.inFrame = true;
		this.buf = [];
		this.length = 0;
	}

	private finish(closed: boolean): Inbound {
		const raw = Uint8Array.from(this.buf);
		const fs = this.buf.indexOf(FS);
		const header = fs >= 0 ? raw.subarray(0, fs) : null;
		if (!closed) return { kind: 'bad', status: 'SE', header, raw };
		if (this.length + 1 > MAX_FRAME) return { kind: 'bad', status: 'SB', header, raw };
		if (fs < 0) return { kind: 'bad', status: 'SE', header: null, raw };
		const content = raw;
		if (content.length - fs - 1 < 4 || !content.subarray(content.length - 4).every(isHex)) {
			return { kind: 'bad', status: 'SC', header, raw };
		}
		const data = content.subarray(fs + 1, content.length - 4);
		if (data.length > MAX_DATA) return { kind: 'bad', status: 'SB', header, raw };
		const crc = parseInt(String.fromCharCode(...content.subarray(content.length - 4)), 16);
		return { kind: 'frame', header: raw.subarray(0, fs), data, crcOk: crc === crc16(content.subarray(0, content.length - 4)), raw };
	}
}

export type Header = {
	id: number;
	frameNo: number;
	maxFrameNo: number;
	/** Pole receiver_status: w rozkazie odbiorca, w odpowiedzi status transmisji (p. s. 5–6). */
	status: string;
	direction: string | null;
	sender: string | null;
};

export type HeaderResult = { ok: true; header: Header } | { ok: false; status: string; id: string } | { ok: false; ignore: string };

/** Całkowita liczba dziesiętna z zerami i spacjami na brzegach (p. s. 4), do 9 znaków. */
function intField(text: string, min: number): number | null {
	if (text.length > 9 || !/^ *\d+ *$/.test(text)) return null;
	const n = Number(text.trim());
	return n >= min && n <= 999_999_999 ? n : null;
}

/**
 * Nagłówek rozkazu (p. s. 5–8). [accepts] — wartości receiver_status, na które drukarka
 * odpowiada (d. s. 7). wybór: kolejność sprawdzania jak kolejność pól; nagłówek z więcej niż
 * siedmioma polami albo z direction bez sender to SE.
 */
export function parseHeader(bytes: Uint8Array, accepts: string[]): HeaderResult {
	const parts = String.fromCharCode(...bytes).split('\x1d');
	const [idText = '', receiver = '', frameText = '', maxText = '', transform = '', direction, sender] = parts;
	const id = idText === '' ? 1 : intField(idText, 0);
	const echo = id === null ? '' : String(id);
	if (parts.length > 7 || parts.length === 6) return { ok: false, status: 'SE', id: echo };
	if (receiver.length > 9) return { ok: false, ignore: 'receiver_status dłuższe niż 9 znaków (p. s. 6)' };
	if (!accepts.includes(receiver)) return { ok: false, ignore: `rozkaz do „${receiver}” — nie do tej drukarki (p. s. 6)` };
	if (id === null) return { ok: false, status: 'SF', id: '' };
	const frameNo = frameText === '' ? 1 : intField(frameText, 1);
	if (frameNo === null) return { ok: false, status: 'SG', id: echo };
	const maxFrameNo = maxText === '' ? 1 : intField(maxText, 0);
	if (maxFrameNo === null) return { ok: false, status: 'SH', id: echo };
	if (maxFrameNo > 0 && frameNo > maxFrameNo) return { ok: false, status: 'SI', id: echo };
	// p. s. 7: każde urządzenie zna „NDT”; inne wartości zależą od urządzenia — d. ich nie podaje.
	if (!(transform === '' || transform === 'NDT')) return { ok: false, status: 'SJ', id: echo };
	if (direction !== undefined && !/^[A-Z]$/.test(direction)) return { ok: false, status: 'SM', id: echo };
	if (sender !== undefined && (sender.length > 9 || !/^[\x20-\x7e]*$/.test(sender))) return { ok: false, status: 'SN', id: echo };
	return { ok: true, header: { id, frameNo, maxFrameNo, status: receiver, direction: direction ?? null, sender: sender ?? null } };
}

/**
 * Nagłówek odpowiedzi: identyfikator rozkazu, status, ramka 1 z 1, NDT (p. s. 5–7). wybór:
 * emulator zawsze wysyła pełny nagłówek; direction rozkazu wraca małą literą z tym samym sender
 * (p. s. 7), bez direction — bez obu pól.
 */
export function replyHeader(id: string, status: string, h?: Pick<Header, 'direction' | 'sender'>): HeaderFields {
	const head = [id, status, '1', '1', 'NDT'];
	if (h?.direction) head.push(h.direction.toLowerCase(), h.sender ?? '');
	return head;
}

/**
 * Kompletowanie rozkazu z ramek jednego połączenia (p. s. 6–7): ramki o tym samym
 * command_id, w dowolnej kolejności; ta sama ramka drugi raz zastępuje poprzednią; inny
 * command_id kasuje niedokończony rozkaz; większe max_frame_no zastępuje mniejsze.
 */
export class Assembler {
	private id: number | null = null;
	private max = 0;
	private frames = new Map<number, Uint8Array>();

	add(h: Header, data: Uint8Array): { done: Uint8Array } | { status: 'SK' } | null {
		if (h.id !== this.id) {
			this.id = h.id;
			this.max = 0;
			this.frames.clear();
		}
		if (h.frameNo > MAX_FRAMES || h.maxFrameNo > MAX_FRAMES) {
			this.id = null;
			this.frames.clear();
			return { status: 'SK' };
		}
		this.frames.set(h.frameNo, data);
		this.max = Math.max(this.max, h.maxFrameNo);
		if (this.max === 0) return null;
		for (let i = 1; i <= this.max; i++) if (!this.frames.has(i)) return null;
		const parts = [...Array(this.max).keys()].map((i) => this.frames.get(i + 1)!);
		this.id = null;
		this.frames.clear();
		const out = new Uint8Array(parts.reduce((s, p) => s + p.length, 0));
		let at = 0;
		for (const p of parts) {
			out.set(p, at);
			at += p.length;
		}
		return { done: out };
	}
}

// ─── Blok danych (d. s. 53–54) ───────────────────────────────────────────────

/** Błąd wykonania rozkazu: `<error_desc> [GS <error_info>]` (d. s. 54). */
export class Fail extends Error {
	constructor(
		public code: number,
		public info: string | null = null
	) {
		super(`error ${code}${info ? ` ${info}` : ''}`);
	}
}

export type Part = { desc: string; content: string };

/** Dzieli napis separatorem na części z deskryptorem (pierwszy znak) i treścią. */
export function parts(text: string, separator: string): Part[] {
	return text.split(separator).map((p) => ({ desc: p.slice(0, 1), content: p.slice(1) }));
}

/**
 * Zestaw pól (subpól, elementów) z kontrolą z d. s. 54–55: pola nie mogą się powtarzać (4),
 * nieznane (3), brakujące obowiązkowe (2), puste (18). [path] — deskryptory nadrzędne, które
 * poprzedzają deskryptor w <error_info>. wybór: <field_subf_el_desc> subpola to deskryptor pola
 * i subpola razem, np. `GA` (dokument nie podaje przykładu).
 */
export class Group {
	private map = new Map<string, Part>();

	constructor(
		list: Part[],
		allowed: string,
		private path = '',
		repeatable = ''
	) {
		for (const p of list) {
			if (p.desc === '') throw new Fail(18);
			if (!allowed.includes(p.desc)) throw new Fail(3, path + p.desc);
			if (this.map.has(p.desc) && !repeatable.includes(p.desc)) throw new Fail(4, path + p.desc);
			this.map.set(p.desc, p);
		}
	}

	has(desc: string) {
		return this.map.has(desc);
	}

	need(desc: string): string {
		const p = this.map.get(desc);
		if (!p) throw new Fail(2, this.path + desc);
		return p.content;
	}

	opt(desc: string): string | null {
		return this.map.get(desc)?.content ?? null;
	}

	at(desc: string) {
		return this.path + desc;
	}
}

/** `<printable_chars>` (d. s. 11) z limitem długości: 7 znaki niedrukowalne, 5/6 za krótkie/długie. */
export function text(value: string, min: number, max: number, at: string): string {
	if ([...value].some((c) => c.charCodeAt(0) < 0x20)) throw new Fail(7, at);
	const n = [...value].length;
	if (n < min) throw new Fail(5, at);
	if (n > max) throw new Fail(6, at);
	return value;
}

/** `<bit_type>` (d. s. 10). */
export function bit(value: string, at: string): boolean {
	if (value.length === 1 && '0nNfF'.includes(value)) return false;
	if (value.length === 1 && '1tTyY'.includes(value)) return true;
	throw new Fail(9, at);
}

/** Całkowita liczba dziesiętna w zakresie (d. s. 54–55: 8 nie liczba, 12 poza zakresem). */
export function integer(value: string, min: number, max: number, at: string): number {
	if (!/^ *\d{1,9} *$/.test(value)) throw new Fail(8, at);
	const n = Number(value.trim());
	if (n < min || n > max) throw new Fail(12, at);
	return n;
}

/**
 * Liczba dziesiętna z przecinkiem DP (d. s. 7, p. s. 4) → wartość w jednostkach 10^-scale.
 * [exact] — dokładnie [scale] cyfr po przecinku (`<price_type>`, d. s. 11). wybór: do 10 cyfr
 * części całkowitej (dokument nie podaje limitu).
 */
export function decimal(value: string, scale: number, exact: boolean, at: string): number {
	const m = /^ *(\d{1,10})(?:,(\d+))? *$/.exec(value);
	const frac = m?.[2] ?? '';
	if (!m || frac.length > scale || (exact && frac.length !== scale)) throw new Fail(8, at);
	return Number(m[1]) * 10 ** scale + Number(frac.padEnd(scale, '0') || 0);
}

/** Kwota `<price_type>`: dwie cyfry po przecinku obowiązkowo (d. s. 11). */
export const price = (value: string, at: string) => decimal(value, 2, true, at);

/** Grosze → `12,34` (DP to przecinek, d. s. 7). */
export const formatPrice = (minor: number) => `${minor < 0 ? '-' : ''}${Math.trunc(Math.abs(minor) / 100)},${String(Math.abs(minor) % 100).padStart(2, '0')}`;

/** Ilość (d. s. 9, 61): do 5 cyfr po przecinku → wartość w stutysięcznych i tekst do wydruku. */
export function quantity(value: string, at: string): { scaled: number; text: string } {
	const m = /^ *(\d{1,7})(?:,(\d{1,5}))? *$/.exec(value);
	if (!m) throw new Fail(8, at);
	const frac = (m[2] ?? '').replace(/0+$/, '');
	return { scaled: Number(m[1]) * 100000 + Number((m[2] ?? '').padEnd(5, '0')), text: `${Number(m[1])}${frac ? `,${frac}` : ''}` };
}

/**
 * Wartość pozycji = cena × ilość, zaokrąglona do grosza. wybór: dokument nie podaje sposobu
 * zaokrąglenia (błąd 464, d. s. 55) — połówka w górę, jak w pozostałych emulatorach.
 */
export const lineValue = (priceMinor: number, qtyScaled: number) => Number((BigInt(priceMinor) * BigInt(qtyScaled) * 2n + 100000n) / 200000n);

/** Czytelny zapis bajtów do dziennika: znaki sterujące jako `<STX>`, `<GS>`… */
export function showBytes(bytes: ArrayLike<number>, decode: (b: Uint8Array) => string): string {
	const names: Record<number, string> = { [STX]: '<STX>', [ETX]: '<ETX>', [FS]: '<FS>', [GS]: '<GS>', [RS]: '<RS>', [US]: '<US>' };
	let out = '';
	for (let i = 0; i < bytes.length; i++) {
		const b = bytes[i];
		if (names[b]) out += names[b];
		else if (b < 0x20 || b === 0x7f) out += `<0x${b.toString(16).padStart(2, '0')}>`;
		else out += decode(Uint8Array.of(b));
	}
	return out;
}
