// Strony kodowe tekstu w rozkazach. Bun nie zna etykiet windows-1250, iso-8859-2
// ani ibm852 w TextDecoder, więc tabele są tutaj.

// Bajty 0x80–0xFF Windows-1250; bajty niezdefiniowane w stronie kodowej dają U+FFFD.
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

/** Odpowiedzi są ASCII; znak spoza CP1250 daje `?`. */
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

/**
 * Strony kodowe, które Novitus pozwala wybrać dla połączenia PC (opcje 91/92 rozkazu
 * `^c`, novitus-113-online.pdf s. 200): 0 Mazovia, 1 Windows 1250, 2 ISO 8859-2, 3 CP-852.
 */
export const CODE_PAGES = ['mazovia', 'cp1250', 'iso8859-2', 'cp852'] as const;
export type CodePage = (typeof CODE_PAGES)[number];
export const CODE_PAGE_LABELS: Record<CodePage, string> = {
	mazovia: 'Mazovia',
	cp1250: 'Windows 1250',
	'iso8859-2': 'ISO 8859-2',
	cp852: 'CP-852'
};

// Dla stron innych niż Windows 1250 tabela obejmuje tylko polskie litery
// (ĄĆĘŁŃÓŚŹŻąćęłńóśźż w tej kolejności) — reszta bajtów ≥ 0x80 to U+FFFD / `?`.
const POLISH = 'ĄĆĘŁŃÓŚŹŻąćęłńóśźż';
const POLISH_BYTES: Record<Exclude<CodePage, 'cp1250'>, number[]> = {
	mazovia: [0x8f, 0x95, 0x90, 0x9c, 0xa5, 0xa3, 0x98, 0xa0, 0xa1, 0x86, 0x8d, 0x91, 0x92, 0xa4, 0xa2, 0x9e, 0xa6, 0xa7],
	'iso8859-2': [0xa1, 0xc6, 0xca, 0xa3, 0xd1, 0xd3, 0xa6, 0xac, 0xaf, 0xb1, 0xe6, 0xea, 0xb3, 0xf1, 0xf3, 0xb6, 0xbc, 0xbf],
	cp852: [0xa4, 0x8f, 0xa8, 0x9d, 0xe3, 0xe0, 0x97, 0x8d, 0xbd, 0xa5, 0x86, 0xa9, 0x88, 0xe4, 0xa2, 0x98, 0xab, 0xbe]
};

export function decodeText(bytes: ArrayLike<number>, page: CodePage): string {
	if (page === 'cp1250') return decodeCp1250(bytes);
	const table = POLISH_BYTES[page];
	let out = '';
	for (let i = 0; i < bytes.length; i++) {
		const b = bytes[i];
		if (b < 0x80) out += String.fromCharCode(b);
		else {
			const idx = table.indexOf(b);
			out += idx >= 0 ? POLISH[idx] : '�';
		}
	}
	return out;
}

export function encodeText(text: string, page: CodePage): number[] {
	if (page === 'cp1250') return encodeCp1250(text);
	const table = POLISH_BYTES[page];
	const out: number[] = [];
	for (const ch of text) {
		const cp = ch.codePointAt(0)!;
		if (cp < 0x80) out.push(cp);
		else {
			const idx = POLISH.indexOf(ch);
			out.push(idx >= 0 ? table[idx] : 0x3f);
		}
	}
	return out;
}
