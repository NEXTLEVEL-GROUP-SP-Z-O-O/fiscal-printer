// Warstwa sekwencji protokołu Thermal (Novitus „protokół klasyczny”), wg
// specs/novitus-113-online.pdf, rozdz. 1.1–1.2 (s. 7–10): kody sterujące, ramka
// `ESC P … ESC \`, suma kontrolna XOR, strumień bajtów z gniazda, pola tekstowe
// i liczbowe. Numery stron w komentarzach dotyczą tego dokumentu.

export const ESC = 0x1b;
export const ENQ = 0x05;
export const BEL = 0x07;
export const CAN = 0x18;
export const DLE = 0x10;
/** „DLE2 ($1A)” — asynchroniczne żądanie statusu rozszerzonego (s. 8). */
export const DLE2 = 0x1a;
export const CR = 0x0d;
const P = 0x50;
const BACKSLASH = 0x5c;
const SLASH = 0x2f;

/** s. 9: suma = 255, potem XOR każdego znaku po `ESC P`. Przykład z s. 10: `0#i100/` → 0x9B. */
export function checksum(bytes: ArrayLike<number>): number {
	let sum = 0xff;
	for (let i = 0; i < bytes.length; i++) sum ^= bytes[i];
	return sum;
}

/** s. 10: suma „tekstowo na dwóch bajtach” — przykład `9B` ma wielkie litery. */
export const hex2 = (n: number) => n.toString(16).toUpperCase().padStart(2, '0');

const ascii = (text: string) => [...text].map((c) => c.charCodeAt(0));

/** `ESC P body [cc] ESC \` — z sumą kontrolną, gdy [withChecksum]. */
export function sequence(body: number[] | string, withChecksum: boolean): Uint8Array {
	const bytes = typeof body === 'string' ? ascii(body) : body;
	const cc = withChecksum ? ascii(hex2(checksum(bytes))) : [];
	return Uint8Array.from([ESC, P, ...bytes, ...cc, ESC, BACKSLASH]);
}

/** Psuje sumę kontrolną odpowiedzi (ostatnia cyfra przed `ESC \`). */
export function corruptChecksum(seq: Uint8Array): Uint8Array {
	const out = Uint8Array.from(seq);
	const i = out.length - 3;
	out[i] = out[i] === 0x30 ? 0x31 : 0x30;
	return out;
}

export type Inbound =
	| { kind: 'enq' | 'dle' | 'dle2' | 'bel' | 'can' }
	| { kind: 'seq'; body: Uint8Array }
	| { kind: 'aborted'; reason: string; raw: Uint8Array }
	| { kind: 'garbage'; raw: Uint8Array };

// wybór: PDF nie podaje wielkości bufora rozkazu; dłuższa sekwencja jest porzucana jak
// po błędzie (ignorowana do terminatora).
const MAX_SEQUENCE = 8 * 1024;

const CONTROL: Record<number, 'enq' | 'dle' | 'dle2' | 'bel' | 'can'> = {
	[ENQ]: 'enq',
	[DLE]: 'dle',
	[DLE2]: 'dle2',
	[BEL]: 'bel',
	[CAN]: 'can'
};

/**
 * Strumień bajtów z gniazda → zdarzenia. Sekwencja może przyjść w kawałkach albo sklejona
 * z następną. Reguły z s. 10: `ESC P` w środku sekwencji zaczyna analizę od nowa, inny znak
 * po `ESC` przerywa sekwencję aż do terminatora `ESC \`, `CAN` przerywa analizę i wraca
 * do pętli głównej. Kody ENQ/DLE/BEL wewnątrz sekwencji nie są interpretowane (s. 10,
 * uwaga 3) — zostają w treści rozkazu.
 */
export class ThermalStream {
	private state: 'main' | 'seq' | 'skip' = 'main';
	private esc = false;
	private buf: number[] = [];

	push(chunk: Uint8Array): Inbound[] {
		const out: Inbound[] = [];
		let garbage: number[] = [];
		const flush = () => {
			if (garbage.length) out.push({ kind: 'garbage', raw: Uint8Array.from(garbage) });
			garbage = [];
		};
		const abort = (reason: string) => {
			out.push({ kind: 'aborted', reason, raw: Uint8Array.from(this.buf) });
			this.buf = [];
		};
		for (const b of chunk) {
			if (this.esc) {
				this.esc = false;
				if (b === P) {
					if (this.state === 'main') flush();
					if (this.state === 'seq') abort('ESC P w środku sekwencji — analiza od początku');
					this.state = 'seq';
					this.buf = [];
				} else if (this.state === 'main') {
					garbage.push(ESC);
					if (b === ESC) this.esc = true;
					else garbage.push(b);
				} else if (b === BACKSLASH) {
					if (this.state === 'seq') out.push({ kind: 'seq', body: Uint8Array.from(this.buf) });
					this.state = 'main';
					this.buf = [];
				} else if (b === ESC) {
					if (this.state === 'seq') abort('ESC w środku sekwencji');
					this.state = 'skip';
					this.esc = true;
				} else if (this.state === 'seq') {
					abort('ESC w środku sekwencji');
					this.state = 'skip';
				}
				continue;
			}
			if (b === ESC) {
				this.esc = true;
				continue;
			}
			if (this.state === 'main') {
				const control = CONTROL[b];
				if (control) {
					flush();
					out.push({ kind: control });
				} else garbage.push(b);
			} else if (b === CAN) {
				if (this.state === 'seq') abort('CAN');
				this.state = 'main';
			} else if (this.state === 'seq') {
				this.buf.push(b);
				if (this.buf.length > MAX_SEQUENCE) {
					abort('przepełniony bufor rozkazu');
					this.state = 'skip';
				}
			}
		}
		flush();
		return out;
	}
}

export type Command = {
	/** Parametry przed rozkazem, rozdzielone `;` (s. 9: „P1;...;Pn”). */
	params: string[];
	mnemonic: string;
	/** Bajty po identyfikatorze rozkazu — teksty, liczby i suma kontrolna. */
	rest: Uint8Array;
};

const isParamByte = (b: number) => (b >= 0x30 && b <= 0x39) || b === 0x3b;

/**
 * Rozbiera treść sekwencji: parametry (cyfry i `;`), identyfikator i reszta. s. 9 podaje
 * identyfikator „o długości od 2 do 4 znaków”; emulowane rozkazy mają po dwa znaki, więc
 * emulator bierze dwa (dłuższy identyfikator i tak byłby nieznany).
 */
export function splitCommand(body: Uint8Array): Command | null {
	let i = 0;
	while (i < body.length && isParamByte(body[i])) i++;
	if (i + 2 > body.length) return null;
	const head = String.fromCharCode(...body.subarray(0, i));
	return {
		params: head === '' ? [] : head.split(';'),
		mnemonic: String.fromCharCode(body[i], body[i + 1]),
		rest: body.subarray(i + 2)
	};
}

/**
 * Sprawdza dwa ostatnie znaki treści jako sumę kontrolną reszty. wybór: wielkość liter
 * cyfr szesnastkowych nie ma znaczenia (PDF pokazuje tylko wielkie).
 */
export function verifyChecksum(body: Uint8Array): boolean {
	if (body.length < 2) return false;
	const text = String.fromCharCode(body[body.length - 2], body[body.length - 1]);
	if (!/^[0-9a-fA-F]{2}$/.test(text)) return false;
	return parseInt(text, 16) === checksum(body.subarray(0, body.length - 2));
}

/** Czytnik pól po identyfikatorze: tekst do CR, liczba do `/` (s. 9). */
export class FieldReader {
	private pos = 0;

	constructor(
		private bytes: Uint8Array,
		private decode: (b: Uint8Array) => string
	) {}

	/** Tekst zakończony CR; `null`, gdy terminatora nie ma. */
	text(): string | null {
		return this.until(CR);
	}

	/** Pole zakończone `/` (liczby, znak stawki); `null`, gdy terminatora nie ma. */
	slashed(): string | null {
		return this.until(SLASH);
	}

	get remaining(): number {
		return this.bytes.length - this.pos;
	}

	private until(terminator: number): string | null {
		const end = this.bytes.indexOf(terminator, this.pos);
		if (end < 0) return null;
		const text = this.decode(this.bytes.subarray(this.pos, end));
		this.pos = end + 1;
		return text;
	}
}

/**
 * Kwota (s. 9): do 8 cyfr części całkowitej i do 2 po kropce; `13`, `13.`, `0013`, `13.00`
 * są poprawne. Zwraca grosze albo `null`.
 */
export function parseAmount(text: string | null): number | null {
	if (text === null) return null;
	const m = /^(\d{1,8})(?:\.(\d{0,2}))?$/.exec(text);
	if (!m) return null;
	return Number(m[1]) * 100 + Number((m[2] ?? '').padEnd(2, '0'));
}

/** Grosze → `12.34` w odpowiedziach. wybór: PDF nie podaje przykładu liczby w odpowiedzi. */
export const formatAmount = (minor: number) => `${minor < 0 ? '-' : ''}${Math.trunc(Math.abs(minor) / 100)}.${String(Math.abs(minor) % 100).padStart(2, '0')}`;

export type Quantity = { digits: bigint; scale: number; text: string };

/**
 * Ilość (s. 92): napis może zawierać inne znaki (jednostka miary); drukarka wyodrębnia
 * z niego „max. 10-cyfrową liczbę z dowolnie ustawionym punktem dziesiętnym”.
 * wybór: brana jest pierwsza liczba w napisie.
 */
export function parseQuantity(text: string): Quantity | null {
	const m = /(\d+)(?:\.(\d*))?|\.(\d+)/.exec(text);
	if (!m) return null;
	const [whole, frac] = [m[1] ?? '', m[2] ?? m[3] ?? ''];
	if (whole.length + frac.length > 10) return null;
	const digits = BigInt(`${whole}${frac}` || '0');
	const shown = `${whole || '0'}${frac ? `.${frac}` : ''}`;
	return { digits, scale: frac.length, text: shown };
}

/** cena × ilość zaokrąglone do grosza „połówką w górę” (s. 93: „zaokrągla … do dwóch miejsc”). */
export function lineValue(priceMinor: number, qty: Quantity): number {
	const scale = 10n ** BigInt(qty.scale);
	const exact = BigInt(priceMinor) * qty.digits;
	return Number((exact * 2n + scale) / (scale * 2n));
}

/** Czytelny zapis bajtów do dziennika: znaki sterujące jako `<ESC>`, `<CR>`… */
export function showBytes(bytes: ArrayLike<number>, decode: (b: Uint8Array) => string): string {
	const names: Record<number, string> = { [ESC]: '<ESC>', [CR]: '<CR>', [ENQ]: '<ENQ>', [DLE]: '<DLE>', [BEL]: '<BEL>', [CAN]: '<CAN>', [DLE2]: '<DLE2>' };
	let out = '';
	for (let i = 0; i < bytes.length; i++) {
		const b = bytes[i];
		if (names[b]) out += names[b];
		else if (b < 0x20 || b === 0x7f) out += `<0x${b.toString(16).padStart(2, '0')}>`;
		else out += decode(Uint8Array.of(b));
	}
	return out;
}
