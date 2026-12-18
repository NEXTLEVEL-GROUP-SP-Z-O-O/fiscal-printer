// Taśma emulatora: wydrukowane dokumenty w 40 znakach i pomocniki układu wiersza.
// Wspólne dla wszystkich protokołów — wygląd wydruku nie jest częścią żadnej specyfikacji.

export const WIDTH = 40;
const TAPE_CAP = 100;

export type TapeDoc = { seq: number; kind: string; at: string; lines: string[] };

export const pad2 = (n: number) => String(n).padStart(2, '0');
export const fmtDate = (d: Date) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
export const fmtDateTime = (d: Date) => `${fmtDate(d)} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
/** Grosze → `12,34` (tylko do wydruku). */
export const money = (minor: number) => `${minor < 0 ? '-' : ''}${Math.trunc(Math.abs(minor) / 100)},${pad2(Math.abs(minor) % 100)}`;

export function center(text: string): string {
	const gap = Math.max(0, WIDTH - [...text].length);
	return ' '.repeat(Math.floor(gap / 2)) + text;
}

/** Lewa i prawa kolumna w 40 znakach; za długa lewa jest obcinana. */
export function lr(left: string, right: string): string {
	const l = [...left].slice(0, Math.max(0, WIDTH - [...right].length - 1)).join('');
	return l + ' '.repeat(Math.max(1, WIDTH - [...l].length - [...right].length)) + right;
}

/** Po trzy pozycje w wierszu (legenda stawek w raportach). */
export function legend(items: string[]): string[] {
	const rows: string[] = [];
	for (let i = 0; i < items.length; i += 3) rows.push(items.slice(i, i + 3).join('  '));
	return rows;
}

export const BANNER = center('NIEFISKALNY — EMULATOR');
export const DIVIDER = '- '.repeat(WIDTH / 2).trimEnd();

export class Tape {
	docs: TapeDoc[] = [];

	/** Zwraca dokument na taśmie — wołający może go później uzupełnić (np. stan e-dokumentu). */
	print(seq: number, kind: string, now: Date, lines: string[]): TapeDoc {
		const doc: TapeDoc = { seq, kind, at: fmtDateTime(now), lines };
		this.docs.push(doc);
		if (this.docs.length > TAPE_CAP) this.docs.splice(0, this.docs.length - TAPE_CAP);
		return doc;
	}

	clear() {
		this.docs = [];
	}
}
