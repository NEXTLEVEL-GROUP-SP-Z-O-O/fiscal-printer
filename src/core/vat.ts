// Stawki PTU A–G i totalizery sprzedaży — wspólny stan obu protokołów. Stawka jest
// w setnych procenta; dwie wartości specjalne oznaczają zwolnioną i nieaktywną.
import { legend, lr, money, pad2 } from './tape.ts';

export const SLOTS = 7;
export const INACTIVE = 10100;
export const EXEMPT = 10000;
export const LETTERS = 'ABCDEFG';

/** A 23 / B 8 / C 5 / D 0 / E–F nieaktywne / G zwolniona — układ z atrap sterownika TrainOne. */
export const defaultVat = () => [2300, 800, 500, 0, INACTIVE, INACTIVE, EXEMPT];

export const rateText = (hundredths: number) => `${Math.trunc(hundredths / 100)},${pad2(hundredths % 100)}`;

/** Etykieta stawki na stronie: `23`, `7,50`, `zw` albo `-`. */
export function vatLabel(hundredths: number): string {
	if (hundredths === INACTIVE) return '-';
	if (hundredths === EXEMPT) return 'zw';
	return rateText(hundredths).replace(/,00$/, '');
}

/** Pola strony: liczba 0–99,99, `zw` (zwolniona) albo puste/`-` (nieaktywna). */
export function parseVatInputs(inputs: string[]): number[] {
	if (inputs.length !== SLOTS) throw new Error('Potrzeba siedmiu stawek (A–G).');
	const next = inputs.map((raw, i) => {
		const text = raw.trim().toLowerCase();
		if (text === '' || text === '-') return INACTIVE;
		if (text === 'zw') return EXEMPT;
		const m = /^(\d{1,2})(?:[.,](\d{1,2}))?$/.exec(text);
		if (!m) throw new Error(`Stawka ${LETTERS[i]}: wpisz liczbę 0–99,99, „zw" albo „-".`);
		return Number(m[1]) * 100 + Number((m[2] ?? '').padEnd(2, '0') || 0);
	});
	if (next.every((v) => v === INACTIVE)) throw new Error('Nie można wyłączyć wszystkich stawek.');
	return next;
}

/** Podatek zawarty w kwocie brutto (grosze), zaokrąglony do grosza. */
export function taxOf(gross: number, rate: number): number {
	return rate >= EXEMPT ? 0 : Math.round((gross * rate) / (10000 + rate));
}

export type Totals = {
	gross: number[];
	tax: number[];
	receipts: number;
	cancelledCount: number;
	cancelledSum: number;
};

export const emptyTotals = (): Totals => ({
	gross: Array(SLOTS).fill(0),
	tax: Array(SLOTS).fill(0),
	receipts: 0,
	cancelledCount: 0,
	cancelledSum: 0
});

export function addTotals(into: Totals, from: Totals) {
	for (let i = 0; i < SLOTS; i++) {
		into.gross[i] += from.gross[i];
		into.tax[i] += from.tax[i];
	}
	into.receipts += from.receipts;
	into.cancelledCount += from.cancelledCount;
	into.cancelledSum += from.cancelledSum;
}

export function saleLabel(vat: number[], slot: number, prefix: string) {
	return vat[slot] === EXEMPT ? `SPRZEDAŻ ZWOLNIONA ${LETTERS[slot]}` : `SPRZEDAŻ OPODATKOWANA ${prefix}${LETTERS[slot]}`;
}

/** Bloki sprzedaży i podatku raportu: po jednym wierszu na aktywną stawkę. */
export function salesBlock(vat: number[], t: Totals): string[] {
	const active = [...Array(SLOTS).keys()].filter((i) => vat[i] !== INACTIVE);
	const taxable = active.filter((i) => vat[i] < EXEMPT);
	return [
		...legend(active.map((i) => (vat[i] === EXEMPT ? `${LETTERS[i]} Zwolniona` : `PTU ${LETTERS[i]} ${vatLabel(vat[i])}%`))),
		...active.map((i) => lr(saleLabel(vat, i, 'PTU '), money(t.gross[i]))),
		...taxable.map((i) => lr(`KWOTA PTU ${LETTERS[i]}`, money(t.tax[i]))),
		lr('ŁĄCZNA KWOTA PTU', money(t.tax.reduce((s, x) => s + x, 0))),
		lr('ŁĄCZNA SPRZEDAŻ BRUTTO', money(t.gross.reduce((s, x) => s + x, 0)))
	];
}

/** Wiersze stopki raportu: liczba paragonów i anulowanych. */
export function receiptCounters(t: Totals): string[] {
	return [lr('PARAGONY', String(t.receipts)), lr('PARAGONY ANULOWANE', `${t.cancelledCount} / ${money(t.cancelledSum)}`)];
}
