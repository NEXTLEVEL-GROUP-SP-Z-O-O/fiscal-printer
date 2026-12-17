// Warstwa ramek POSNET Online (POT-I-DEV-37, rozdz. „Ogólny opis protokołu",
// s. 11–15): CRC16, CP1250, budowa i rozbiór ramek, strumień bajtów z gniazda.
// Wszystko wynika ze specyfikacji PDF, NIE ze sterownika Front Desku
// (`apps/frontdesk/lib/services/fiscal/`) — rozjazdy wypisuje docs/fiscal-printing.md.

export const STX = 0x02;
export const ETX = 0x03;
export const TAB = 0x09;
export const HASH = 0x23;
export const DLE = 0x10;

/**
 * CRC16-CCITT (s. 12): poly 0x1021, init 0, bez refleksji, xorout 0. Liczony nad
 * bajtami między STX a `#`, tokenem włącznie. Kontrola ze specyfikacji:
 * "123456789" → 0x31C3.
 */
export function crc16(bytes: ArrayLike<number>): number {
	let crc = 0;
	for (let i = 0; i < bytes.length; i++) {
		crc ^= bytes[i] << 8;
		for (let bit = 0; bit < 8; bit++) {
			crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
		}
	}
	return crc;
}

// Bajty 0x80–0xFF Windows-1250 (Bun nie zna tej etykiety w TextDecoder);
// bajty niezdefiniowane w stronie kodowej dają U+FFFD.
const CP1250_HIGH =
	'€�‚�„…†‡�‰Š‹ŚŤŽŹ�‘’“”•–—�™š›śťžź ˇ˘Ł¤Ą¦§¨©Ş«¬­®Ż°±˛ł´µ¶·¸ąş»Ľ˝ľżŔÁÂĂÄĹĆÇČÉĘËĚÍÎĎĐŃŇÓÔŐÖ×ŘŮÚŰÜÝŢßŕáâăäĺćçčéęëěíîďđńňóôőö÷řůúűüýţ˙';

export function decodeCp1250(bytes: ArrayLike<number>): string {
	let out = '';
	for (let i = 0; i < bytes.length; i++) {
		const b = bytes[i];
		out += b < 0x80 ? String.fromCharCode(b) : CP1250_HIGH[b - 0x80];
	}
	return out;
}

/** Odpowiedzi emulatora są ASCII; znak spoza CP1250 daje `?` jak w sterowniku. */
export function encodeCp1250(text: string): number[] {
	const out: number[] = [];
	for (const ch of text) {
		const cp = ch.codePointAt(0)!;
		if (cp < 0x80) out.push(cp);
		else {
			const idx = CP1250_HIGH.indexOf(ch);
			out.push(idx >= 0 && ch !== '�' ? idx + 0x80 : 0x3f);
		}
	}
	return out;
}

/** `STX content # CRC16 ETX`; CRC to cztery znaki hex, wielkie litery. */
export function wrapFrame(content: number[]): Uint8Array {
	const crc = crc16(content).toString(16).toUpperCase().padStart(4, '0');
	return Uint8Array.from([STX, ...content, HASH, ...encodeCp1250(crc), ETX]);
}

const tabbed = (text: string) => [...encodeCp1250(text), TAB];

/**
 * Odpowiedź przyjęcia (s. 13): `id TAB [@token TAB] [pole TAB]… # CRC16`. Token
 * odsyłany zaraz po identyfikatorze, jak w przykładzie `currget` (s. 93).
 */
export function okFrame(id: string, token: string | null, fields: string[] = []): Uint8Array {
	return wrapFrame([
		...tabbed(id),
		...(token ? tabbed(`@${token}`) : []),
		...fields.flatMap(tabbed)
	]);
}

/**
 * Odmowa rozkazu (s. 13): `id TAB ?nnnn # CRC16` — bez TAB przed `#`, numer
 * błędu dziesiętnie. Dopełnienie do czterech cyfr wynika z „nnnn"; przykładu
 * z konkretnym numerem specyfikacja nie podaje.
 */
export function refusalFrame(id: string, token: string | null, code: number): Uint8Array {
	return wrapFrame([
		...tabbed(id),
		...(token ? tabbed(`@${token}`) : []),
		...encodeCp1250(`?${String(code).padStart(4, '0')}`)
	]);
}

/**
 * Błąd ramki (s. 14): `ERR TAB [@token TAB] erN TAB [cmID TAB [fdPOLE TAB]] # CRC16`.
 * Opis na s. 14 mówi `?ERR_NO`, jedyny przykład (`rpt`, s. 93) ma `er13` — emulator
 * idzie za przykładem.
 */
export function errFrame(
	token: string | null,
	code: number,
	cm?: string,
	fd?: string
): Uint8Array {
	return wrapFrame([
		...tabbed('ERR'),
		...(token ? tabbed(`@${token}`) : []),
		...tabbed(`er${code}`),
		...(cm ? tabbed(`cm${cm}`) : []),
		...(cm && fd ? tabbed(`fd${fd}`) : [])
	]);
}

/** Psuje CRC ramki (ostatnia cyfra hex), nie ruszając reszty. */
export function corruptCrc(frame: Uint8Array): Uint8Array {
	const out = Uint8Array.from(frame);
	const i = out.length - 2;
	out[i] = out[i] === 0x30 ? 0x31 : 0x30;
	return out;
}

/** Numery błędów ramki z tabeli „Błędy ramki" (s. 441). */
export const PROTO = {
	CMD_UNKNOWN: 1,
	MANDATORY_FIELDS: 2,
	DATA_CONVERSION: 3,
	TOKEN_INVALID: 4,
	CRC_INVALID: 5,
	FLD_INVALID: 6,
	DATA_LENGTH: 10,
	BUFFER_OVERRUN: 11,
	TOKEN_NOT_FOUND: 13,
	SYNTAX: 15
} as const;

export type Parsed =
	| {
			ok: true;
			id: string;
			token: string | null;
			async: boolean;
			params: Map<string, string>;
			/** Pola w kolejności z ramki (do dziennika i sprawdzenia nieznanych). */
			order: string[];
	  }
	| { ok: false; code: number; token: string | null; id?: string; fd?: string };

const TOKEN_FIELD = /^@\d{4}$/;

/**
 * Rozbiera zawartość ramki (bajty między STX i ETX). Kolejność kontroli: brak `#`
 * (15) → CRC (5) → budowa pól (token 4, pole bez mnemonika 6). Znajomość rozkazu
 * i parametrów sprawdza wołający — to on zna schemat.
 */
export function parseFrame(content: Uint8Array): Parsed {
	const hash = content.lastIndexOf(HASH);
	const bodyEnd = hash < 0 ? content.length : hash;
	const bodyFields = splitFields(content.subarray(0, bodyEnd));
	const token = bodyFields.find((f) => TOKEN_FIELD.test(f))?.slice(1) ?? null;

	if (hash < 0) return { ok: false, code: PROTO.SYNTAX, token };
	const crcText = decodeCp1250(content.subarray(hash + 1));
	if (crcText === '') return { ok: false, code: PROTO.SYNTAX, token };
	if (!/^[0-9a-fA-F]{1,4}$/.test(crcText)) return { ok: false, code: PROTO.CRC_INVALID, token };
	if (parseInt(crcText, 16) !== crc16(content.subarray(0, hash))) {
		return { ok: false, code: PROTO.CRC_INVALID, token };
	}

	const rawId = bodyFields[0] ?? '';
	const async = rawId.startsWith('!');
	const id = async ? rawId.slice(1) : rawId;
	if (id === '') return { ok: false, code: PROTO.CMD_UNKNOWN, token };

	const params = new Map<string, string>();
	const order: string[] = [];
	for (const field of bodyFields.slice(1)) {
		if (field.startsWith('@')) {
			if (!TOKEN_FIELD.test(field)) return { ok: false, code: PROTO.TOKEN_INVALID, token: null, id };
			continue;
		}
		if (field.length < 2) return { ok: false, code: PROTO.FLD_INVALID, token, id };
		const name = field.slice(0, 2);
		order.push(name);
		if (!params.has(name)) params.set(name, field.slice(2));
	}
	return { ok: true, id, token, async, params, order };
}

// Ostatni TAB kończy ostatnie pole (s. 11), więc ogon po nim jest pusty. Brak końcowego
// TAB tolerujemy: specyfikacja nie mówi, jak kasa go odrzuca (niezmierzone).
function splitFields(body: Uint8Array): string[] {
	const fields: string[] = [];
	let start = 0;
	for (let i = 0; i <= body.length; i++) {
		if (i === body.length || body[i] === TAB) {
			if (i === body.length && start === i) break;
			fields.push(decodeCp1250(body.subarray(start, i)));
			start = i + 1;
		}
	}
	return fields;
}

export type Inbound =
	| { kind: 'frame'; content: Uint8Array }
	| { kind: 'ops'; raw: Uint8Array }
	| { kind: 'garbage'; raw: Uint8Array }
	| { kind: 'overrun' };

const MAX_PENDING = 64 * 1024;

/**
 * Strumień bajtów z gniazda → ramki. Ramka może przyjść w kawałkach (bufor czeka na
 * ETX) albo sklejona z następną (obie wychodzą w jednym `push`). Bajty poza ramką
 * (osierocony ETX, goły ACK/NACK, ogon obciętej ramki) są `garbage`; ramka OPS
 * (`DLE STX … DLE ETX`, DLE podwajane) jest `ops` — emulator jej nie rozumie.
 */
export class FrameStream {
	private buf: number[] = [];

	push(chunk: Uint8Array): Inbound[] {
		for (const b of chunk) this.buf.push(b);
		const out: Inbound[] = [];
		let garbage: number[] = [];
		const flush = () => {
			if (garbage.length) out.push({ kind: 'garbage', raw: Uint8Array.from(garbage) });
			garbage = [];
		};
		const buf = this.buf;
		let i = 0;
		while (i < buf.length) {
			const b = buf[i];
			if (b === DLE) {
				if (i + 1 >= buf.length) break;
				if (buf[i + 1] === STX) {
					let j = i + 2;
					let end = -1;
					while (j < buf.length - 1) {
						if (buf[j] === DLE) {
							if (buf[j + 1] === ETX) {
								end = j + 2;
								break;
							}
							j += 2;
						} else j++;
					}
					if (end < 0) break;
					flush();
					out.push({ kind: 'ops', raw: Uint8Array.from(buf.slice(i, end)) });
					i = end;
					continue;
				}
				garbage.push(b);
				i++;
				continue;
			}
			if (b !== STX) {
				garbage.push(b);
				i++;
				continue;
			}
			// Ramka Online: przy drugim STX przed ETX liczy się ostatni (jak w sterowniku
			// przy odczycie odpowiedzi); wcześniejszy fragment to obcięta ramka.
			let start = i;
			let end = -1;
			for (let j = i + 1; j < buf.length; j++) {
				if (buf[j] === ETX) {
					end = j;
					break;
				}
				if (buf[j] === STX) {
					for (let k = start; k < j; k++) garbage.push(buf[k]);
					start = j;
				}
			}
			if (end < 0) {
				i = start;
				break;
			}
			flush();
			out.push({ kind: 'frame', content: Uint8Array.from(buf.slice(start + 1, end)) });
			i = end + 1;
		}
		flush();
		this.buf = buf.slice(i);
		if (this.buf.length > MAX_PENDING) {
			this.buf = [];
			out.push({ kind: 'overrun' });
		}
		return out;
	}
}

/** Czytelny zapis bajtów do dziennika: znaki sterujące jako `<STX>`, `<TAB>`… */
export function showBytes(bytes: ArrayLike<number>): string {
	let out = '';
	for (let i = 0; i < bytes.length; i++) {
		const b = bytes[i];
		if (b === STX) out += '<STX>';
		else if (b === ETX) out += '<ETX>';
		else if (b === TAB) out += '<TAB>';
		else if (b === DLE) out += '<DLE>';
		else if (b < 0x20 || b === 0x7f) out += `<0x${b.toString(16).padStart(2, '0')}>`;
		else out += decodeCp1250([b]);
	}
	return out;
}

/** Błąd typu parametru — wołający zamienia go na ramkę `ERR`. */
export class FieldError extends Error {
	constructor(
		public code: number,
		public fd: string
	) {
		super(`field ${fd}: error ${code}`);
	}
}

/** Num. (s. 14): dziesiętny, separator `.` lub `,`. */
export function parseNum(text: string, fd: string): number {
	if (!/^-?\d+([.,]\d+)?$/.test(text)) throw new FieldError(PROTO.DATA_CONVERSION, fd);
	return Number(text.replace(',', '.'));
}

/** Kwota (s. 14): liczba całkowita w groszach, bez separatora (`12,34` to błąd konwersji). */
export function parseAmount(text: string, fd: string): number {
	if (!/^\d{1,12}$/.test(text)) throw new FieldError(PROTO.DATA_CONVERSION, fd);
	return Number(text);
}

/** BOOL (s. 14): 1 t T Y y / 0 n N. */
export function parseBool(text: string, fd: string): boolean {
	if (/^[1tTyY]$/.test(text)) return true;
	if (/^[0nN]$/.test(text)) return false;
	throw new FieldError(PROTO.DATA_CONVERSION, fd);
}

/** Data (s. 14): rrrr-mm-dd, `-` zastępowalny przez `.` i `/`. Zwraca `rrrr-mm-dd` albo `null` dla nieistniejącej. */
export function parseDate(text: string, fd: string): string | null {
	const m = /^(\d{4})[-./](\d{2})[-./](\d{2})$/.exec(text);
	if (!m) throw new FieldError(PROTO.DATA_CONVERSION, fd);
	const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
	const date = new Date(Date.UTC(y, mo - 1, d));
	const real = date.getUTCFullYear() === y && date.getUTCMonth() === mo - 1 && date.getUTCDate() === d;
	return real ? `${m[1]}-${m[2]}-${m[3]}` : null;
}
