// Testy emulatora ELZAB (ElzabSTX, wariant online). Reguły z dokumentów producenta — przy każdym
// teście strona: „p. s.” — elzab-stx-podstawy.pdf, „s.” — elzab-stx-drukarki.pdf, „online s.” —
// elzab-drukarki-online.pdf, „błędy s.” — elzab-stx-bledy-drukarki.pdf. Wartości w testach są
// własne, nie przepisane z przykładów dokumentu.
import { describe, expect, test } from 'bun:test';
import { decodeText, encodeText } from '../core/codepage.ts';
import { lr } from '../core/tape.ts';
import { startWeb } from '../core/web.ts';
import { ETX, ElzabStream, FS, STX, buildFrame, corruptCrc, crc16 } from './protocol.ts';
import { Printer, Session } from './printer.ts';
import { startElzab } from './server.ts';

/** `|` = GS, `^` = RS, `~` = US — zapis czytelny w testach. */
const sep = (s: string) => s.replaceAll('|', '\x1d').replaceAll('^', '\x1e').replaceAll('~', '\x1f');
const unsep = (s: string) => s.replaceAll('\x1d', '|').replaceAll('\x1e', '^').replaceAll('\x1f', '~');
const ascii = (s: string) => [...s].map((c) => c.charCodeAt(0));

/** CRC-16/ARC liczone niezależnie od protocol.ts: bity odwracane jawnie, wielomian 0x8005 od najstarszego bitu. */
function arc(bytes: number[]): number {
	const rev = (v: number, n: number) => [...Array(n).keys()].reduce((r, i) => r | (((v >> i) & 1) << (n - 1 - i)), 0);
	let crc = 0;
	for (const b of bytes) {
		crc ^= rev(b, 8) << 8;
		for (let i = 0; i < 8; i++) crc = crc & 0x8000 ? ((crc << 1) ^ 0x8005) & 0xffff : (crc << 1) & 0xffff;
	}
	return rev(crc, 16);
}

type Reply = { head: string; data: string; crc: boolean };

function decodeReplies(frames: Uint8Array[]): Reply[] {
	const stream = new ElzabStream();
	return frames.flatMap((f) =>
		stream.push(f).flatMap((i) => (i.kind === 'frame' ? [{ head: unsep(String.fromCharCode(...i.header)), data: unsep(decodeText(i.data, 'cp1250')), crc: i.crcOk }] : []))
	);
}

function harness(start = new Date(2026, 11, 17, 10, 30)) {
	let t = start.getTime();
	const p = new Printer(() => new Date(t));
	p.sleep = async () => {};
	const session = new Session(1);
	const stream = new ElzabStream();
	let id = 0;
	/** Surowe bajty → odpowiedzi (nagłówek i dane w zapisie `|^~`). */
	const send = async (bytes: Uint8Array | number[], s = session, st = stream) => {
		const outs = await Promise.all(st.push(Uint8Array.from(bytes)).map((i) => p.submit(i, s)));
		return decodeReplies(outs.flatMap((o) => o.replies));
	};
	/** Rozkaz w jednej ramce z kolejnym command_id; zwraca blok danych odpowiedzi. */
	const cmd = async (data: string, header?: string) => {
		const r = await send(buildFrame(header ?? String(++id), encodeText(sep(data), 'cp1250')));
		return r.map((x) => x.data);
	};
	return { p, send, cmd, advance: (ms: number) => (t += ms) };
}

type H = ReturnType<typeof harness>;

/** Pełny paragon: Mleko 3,49 w stawce A, zamknięcie bez płatności (gotówka = suma). */
async function sell(h: H, price = '3,49') {
	expect(await h.cmd('LOR')).toEqual(['']);
	expect(await h.cmd(`LIT|GAMleko^BA^C1^D${price}^E${price}`)).toEqual(['']);
	expect(await h.cmd(`LCL|RA${price}`)).toEqual(['']);
}

describe('ramka i CRC16 (p. s. 5, 8)', () => {
	test('p. s. 8: CRC-16/ARC — wartość kontrolna algorytmu dla „123456789” to BB3D; zgodne z liczeniem niezależnym', () => {
		expect(crc16(ascii('123456789'))).toBe(0xbb3d);
		expect(arc(ascii('123456789'))).toBe(0xbb3d);
		for (const s of ['', 'A', '7\x1c', 'LIT\x1dGAx']) expect(crc16(ascii(s))).toBe(arc(ascii(s)));
	});

	test('p. s. 5, 8: STX nagłówek FS dane CRC (4 znaki hex) ETX; suma od pierwszego znaku nagłówka do końca danych', () => {
		const f = [...buildFrame('7', ascii('SER'))];
		const body = ascii('7\x1cSER');
		const crc = arc(body).toString(16).toUpperCase().padStart(4, '0');
		expect(f).toEqual([STX, ...body, ...ascii(crc), ETX]);
	});

	test('p. s. 5: ramka w kawałkach i dwie sklejone; bajty poza ramką bez odpowiedzi', async () => {
		const h = harness();
		const f = buildFrame('1', ascii('SER'));
		expect(await h.send(f.slice(0, 3))).toEqual([]);
		const r = await h.send([...f.slice(3), 0x41, 0x42, ...buildFrame('2', ascii('RNR'))]);
		expect(r.map((x) => [x.head, x.data])).toEqual([
			['1|SA|1|1|NDT', '|J0'],
			['2|SA|1|1|NDT', '|A1']
		]);
	});

	test('p. s. 8: niezgodne CRC — brak odpowiedzi; zły format CRC — SC', async () => {
		const h = harness();
		expect(await h.send(corruptCrc(buildFrame('3', ascii('SER'))))).toEqual([]);
		const f = buildFrame('4', ascii('SER'));
		f[f.length - 2] = 0x5a; // „Z” — nie cyfra szesnastkowa
		expect((await h.send(f)).map((x) => x.head)).toEqual(['4|SC|1|1|NDT']);
	});

	test('p. s. 5: ramka dłuższa niż 1024 bajty — SB; bez FS — SE; STX w środku — SE dla przerwanej', async () => {
		const h = harness();
		const long = buildFrame('5', ascii(`SER|${'x'.repeat(1013)}`));
		expect(long.length).toBe(1025);
		expect((await h.send(long)).map((x) => x.head)).toEqual(['5|SB|1|1|NDT']);
		// p. s. 8: blok danych do 956 bajtów. wybór: dłuższy — SB.
		expect((await h.send(buildFrame('6', ascii(sep(`SER|${'x'.repeat(952)}`))))).map((x) => x.head)).toEqual(['6|SA|1|1|NDT']);
		expect((await h.send(buildFrame('6', ascii(sep(`SER|${'x'.repeat(953)}`))))).map((x) => x.head)).toEqual(['6|SB|1|1|NDT']);
		expect((await h.send([STX, ...ascii('7SER'), ETX])).map((x) => x.head)).toEqual(['|SE|1|1|NDT']);
		expect((await h.send([STX, ...ascii('8'), FS, ...buildFrame('9', ascii('SER'))])).map((x) => x.head)).toEqual(['8|SE|1|1|NDT', '9|SA|1|1|NDT']);
	});

	test('p. s. 5: ramka pusta (bez danych) — bez odpowiedzi', async () => {
		expect(await harness().send(buildFrame('1', []))).toEqual([]);
	});
});

describe('nagłówek (p. s. 5–8, s. 7)', () => {
	const head = async (header: string) => (await harness().send(buildFrame(sep(header), ascii('SER')))).map((x) => x.head);

	test('p. s. 7–8: pola pomijane przyjmują wartości domyślne; pusty nagłówek = command_id 1', async () => {
		expect(await head('12')).toEqual(['12|SA|1|1|NDT']);
		expect(await head('12||||')).toEqual(['12|SA|1|1|NDT']);
		expect(await head('12|ALL|1|1|NDT')).toEqual(['12|SA|1|1|NDT']);
		expect(await head('')).toEqual(['1|SA|1|1|NDT']);
		expect(await head(' 012 ')).toEqual(['12|SA|1|1|NDT']); // p. s. 4: zera i spacje na brzegach
	});

	test('p. s. 5–7: SF, SG, SH, SI, SJ, SM, SN', async () => {
		expect(await head('x')).toEqual(['|SF|1|1|NDT']);
		expect(await head('1234567890')).toEqual(['|SF|1|1|NDT']);
		expect(await head('3||0')).toEqual(['3|SG|1|1|NDT']);
		expect(await head('3||1|x')).toEqual(['3|SH|1|1|NDT']);
		expect(await head('3||2|1')).toEqual(['3|SI|1|1|NDT']);
		expect(await head('3||||ZIP')).toEqual(['3|SJ|1|1|NDT']);
		expect(await head('3|||||a|PC')).toEqual(['3|SM|1|1|NDT']);
		expect(await head('3|||||A|ABCDEFGHIJ')).toEqual(['3|SN|1|1|NDT']);
	});

	test('p. s. 7: direction i sender — odpowiedź z małą literą i tym samym nadawcą', async () => {
		expect(await head('3|||||A|PC1')).toEqual(['3|SA|1|1|NDT|a|PC1']);
	});

	test('s. 7, p. s. 6: ramka do innego odbiorcy albo z receiver_status > 9 znaków — pominięta', async () => {
		expect(await head('3|FP')).toEqual(['3|SA|1|1|NDT']);
		expect(await head('3|D10')).toEqual([]);
		expect(await head('3|ABCDEFGHIJ')).toEqual([]);
	});
});

describe('rozkaz z wielu ramek (p. s. 6–7)', () => {
	const part = (id: number, no: number, max: number, data: string) => buildFrame(`${id}\x1d\x1d${no}\x1d${max}`, encodeText(sep(data), 'cp1250'));

	test('p. s. 7: ramki w dowolnej kolejności, rozkaz wykonany po komplecie', async () => {
		const h = harness();
		await h.cmd('LOR');
		expect(await h.send(part(9, 2, 2, '^C1^D1,00^E1,00'))).toEqual([]);
		const r = await h.send(part(9, 1, 2, 'LIT|GAChleb^BA'));
		expect(r.map((x) => [x.head, x.data])).toEqual([['9|SA|1|1|NDT', '']]);
		expect(h.p.tx!.items.map((i) => i.name)).toEqual(['Chleb']);
	});

	test('p. s. 6: max_frame_no 0 aż do ostatniej ramki; p. s. 7: inny command_id kasuje niedokończony rozkaz', async () => {
		const h = harness();
		await h.cmd('LOR');
		expect(await h.send(part(5, 1, 0, 'LIT|GAA^BA'))).toEqual([]);
		expect(await h.send(part(6, 1, 0, 'LIT|GAB^BA'))).toEqual([]); // kasuje rozkaz 5
		const r = await h.send(part(6, 2, 2, '^C1^D2,00^E2,00'));
		expect(r.map((x) => x.data)).toEqual(['']);
		expect(await h.send(part(5, 2, 2, '^C1^D1,00^E1,00'))).toEqual([]); // rozkaz 5: ramki 1 już nie ma
		expect(await h.send(part(7, 1, 2, 'LIT|GAC^BA'))).toEqual([]);
		expect(await h.send(part(8, 2, 2, '^C1^D3,00^E3,00'))).toEqual([]); // nie skleja się z ramką rozkazu 7
		expect(h.p.tx!.items.map((i) => i.name)).toEqual(['B']);
	});

	test('p. s. 7: ta sama ramka drugi raz zastępuje poprzednią; p. s. 6: za dużo ramek — SK', async () => {
		const h = harness();
		await h.cmd('LOR');
		await h.send(part(3, 1, 2, 'LIT|GAStara^BA'));
		await h.send(part(3, 1, 2, 'LIT|GANowa^BA'));
		await h.send(part(3, 2, 2, '^C1^D1,00^E1,00'));
		expect(h.p.tx!.items.map((i) => i.name)).toEqual(['Nowa']);
		expect((await h.send(part(4, 17, 17, 'SER'))).map((x) => x.head)).toEqual(['4|SK|1|1|NDT']);
	});

	test('wybór (p. s. 5): powtórzony rozkaz z tym samym command_id jest wykonywany ponownie', async () => {
		const h = harness();
		await h.cmd('LOR');
		await h.cmd('LIT|GAMleko^BA^C1^D1,00^E1,00', '77');
		await h.cmd('LIT|GAMleko^BA^C1^D1,00^E1,00', '77');
		expect(h.p.tx!.items).toHaveLength(2);
	});
});

describe('blok danych i błędy składni (s. 53–55)', () => {
	test('s. 54: nieznany rozkaz „1” z deskryptorem; s. 54–55: brak pola, nieznane, powtórzone, puste', async () => {
		const h = harness();
		expect(await h.cmd('XYZ')).toEqual(['1|XYZ']);
		expect(await h.cmd('LCL')).toEqual(['2|R']);
		expect(await h.cmd('SER|Q1')).toEqual(['3|Q']);
		expect(await h.cmd('LCL|RB|RB')).toEqual(['4|R']);
		expect(await h.cmd('LCL||RB')).toEqual(['18']);
		expect(await h.cmd('LCL|RA1,00^B')).toEqual(['14']);
	});

	test('s. 11: kwota z dokładnie dwiema cyframi po przecinku; s. 10: wartość bitowa; błędy z deskryptorem subpola', async () => {
		const h = harness();
		await h.cmd('LOR');
		expect(await h.cmd('LIT|GAX^BA^C1^D1^E1,00')).toEqual(['8|GD']);
		expect(await h.cmd('LIT|GAX^BA^C1^D1.00^E1,00')).toEqual(['8|GD']);
		expect(await h.cmd('LIT|GAX^BA^C1^D1,00')).toEqual(['2|GE']);
		expect(await h.cmd('LIT|GAX^BA^C1^D1,00^E1,00^Fx')).toEqual(['9|GF']);
		expect(await h.cmd('LIT|GAX^BH^C1^D1,00^E1,00')).toEqual(['12|GB']);
		expect(await h.cmd('LIT|GAX^BA^C1,123456^D1,00^E1,00')).toEqual(['8|GC']); // s. 9: do 5 miejsc
		expect(await h.cmd(`LIT|GA${'X'.repeat(65)}^BA^C1^D1,00^E1,00`)).toEqual(['6|GA']); // s. 8, 30: 64 znaki
		expect(h.p.lastError).toEqual({ code: 6, info: 'GA' });
	});
});

describe('paragon (s. 56–80)', () => {
	test('s. 57, 79: LOR dwa razy — 448; LCL bez paragonu — 449; pusty paragon — 482', async () => {
		const h = harness();
		expect(await h.cmd('LCL|RB')).toEqual(['449']);
		expect(await h.cmd('LOR')).toEqual(['']);
		expect(await h.cmd('LOR')).toEqual(['448']);
		expect(await h.cmd('LCL|RA0,00')).toEqual(['482']);
		expect(await h.cmd('LCL|RB')).toEqual(['']);
		expect(h.p.totals.cancelledCount).toBe(0);
	});

	test('s. 55, 61: wartość ≠ cena × ilość — 464 z wartością urządzenia; ilość ułamkowa zaokrąglona do grosza', async () => {
		const h = harness();
		await h.cmd('LOR');
		expect(await h.cmd('LIT|GAJabłka^BC^C1,5^D3,99^E5,98')).toEqual(['464|5,99']);
		expect(await h.cmd('LIT|GAJabłka^BC^C1,5^D3,99^E5,99')).toEqual(['']);
	});

	test('błędy s. 3: stawka nieaktywna 423, cena zero 443, ilość zero 445, nazwa bez liter 480; s. 60: wiele pozycji, rozkaz niepodzielny', async () => {
		const h = harness();
		await h.cmd('LOR');
		expect(await h.cmd('LIT|GAX^BE^C1^D1,00^E1,00')).toEqual(['423']);
		expect(await h.cmd('LIT|GAX^BA^C1^D0,00^E0,00')).toEqual(['443']);
		expect(await h.cmd('LIT|GAX^BA^C0^D1,00^E0,00')).toEqual(['445']);
		expect(await h.cmd('LIT|GA%%%^BA^C1^D1,00^E1,00')).toEqual(['480']);
		expect(await h.cmd('LIT|GAA^BA^C1^D1,00^E1,00|GAB^BE^C1^D1,00^E1,00')).toEqual(['423']);
		expect(h.p.tx!.items).toHaveLength(0);
		expect(await h.cmd('LIT|GAA^BA^C1^D1,00^E1,00|GAB^BG^C2^D1,00^E2,00')).toEqual(['']);
		expect(h.p.tx!.items.map((i) => i.value)).toEqual([100, 200]);
	});

	test('s. 22, 61: rabat procentowy i kwotowy, narzut; zerowy 437, za duży 435', async () => {
		const h = harness();
		await h.cmd('LOR');
		expect(await h.cmd('LIT|GAA^BA^C1^D10,00^E10,00^IA1~C10')).toEqual(['']);
		expect(await h.cmd('LIT|GAB^BA^C1^D10,00^E10,00^IA1~B1,50~DPromocja')).toEqual(['']);
		expect(await h.cmd('LIT|GAC^BA^C1^D10,00^E10,00^IA0~C5,5')).toEqual(['']);
		expect(await h.cmd('LIT|GAD^BA^C1^D10,00^E10,00^IA1~C0')).toEqual(['437']);
		expect(await h.cmd('LIT|GAD^BA^C1^D10,00^E10,00^IA1~B10,00')).toEqual(['435']);
		expect(await h.cmd('LIT|GAD^BA^C1^D10,00^E10,00^IA1~C100,01')).toEqual(['12|GIC']);
		expect(await h.cmd('LIT|GAD^BA^C1^D10,00^E10,00^IA1~C1~B1,00')).toEqual(['14']);
		expect(h.p.tx!.items.map((i) => i.value)).toEqual([900, 850, 1055]);
		expect(await h.cmd('LCL|RA28,05')).toEqual(['']);
		const doc = h.p.tape.at(-1)!;
		expect(doc.lines).toContain(lr('  Promocja', '-1,50'));
		expect(doc.lines.some((l) => l.startsWith('SUMA PLN') && l.endsWith('28,05'))).toBe(true);
	});

	test('s. 79: zła suma — 465 i paragon otwarty; dobra — zamknięty, SER rośnie (s. 84)', async () => {
		const h = harness();
		await h.cmd('LOR');
		await h.cmd('LIT|GAMleko^BA^C1^D3,49^E3,49');
		expect(await h.cmd('LCL|RA3,48')).toEqual(['465']);
		expect(await h.cmd('LCL|RA3,50')).toEqual(['465']);
		expect(h.p.tx).not.toBeNull();
		expect(await h.cmd('LCL|RA3,49')).toEqual(['']);
		expect(await h.cmd('SER')).toEqual(['|J1']);
		const doc = h.p.tape.at(-1)!;
		expect(doc.kind).toBe('receipt');
		expect(doc.lines).toContain(lr('PTU A 23,00 %', '0,65'));
		expect(doc.lines).toContain(lr('ZAPŁACONO GOTÓWKA', '3,49'));
	});

	test('s. 68–69, online s. 1–2: płatności z rodzajem; nazwa inna niż typ w nawiasie; bilans 475; reszta', async () => {
		const h = harness();
		await h.cmd('LOR');
		await h.cmd('LIT|GAUsługa^BA^C1^D20,00^E20,00');
		expect(await h.cmd('LBP|KA2^BVISA^C15,00^X2')).toEqual(['']);
		expect(await h.cmd('LBP|KA1^BGOTÓWKA^C10,00')).toEqual(['']);
		expect(await h.cmd('LCL|RA20,00')).toEqual(['475']);
		expect(await h.cmd('LBP|KA1^BRESZTA^C5,00^D0')).toEqual(['']);
		expect(await h.cmd('LBP|KA3^BX^C1,00^X3')).toEqual(['12|KX']); // s. 32: 3 wyłączone
		expect(await h.cmd('LBP|KA8^BX^C1,00')).toEqual(['12|KA']); // s. 7: do 7
		expect(await h.cmd('LBP|KA4^BX^C1,00^G3')).toEqual(['479']);
		expect(await h.cmd('LCL|RA20,00')).toEqual(['']);
		const lines = h.p.tape.at(-1)!.lines;
		expect(lines).toContain(lr('ZAPŁACONO KARTA (VISA)', '15,00'));
		expect(lines).toContain(lr('ZAPŁACONO GOTÓWKA', '10,00'));
		expect(lines).toContain(lr('RESZTA', '5,00'));
	});

	test('s. 14: nazwa drukowana tak, jak przysłana; strona kodowa CP852 (s. 51)', async () => {
		const h = harness();
		h.p.setFaults({ codePage: 'cp852' });
		await h.cmd('LOR');
		const r = await h.send(buildFrame('1', [...encodeText(sep('LIT|GAŻółw^BA^C1^D1,00^E1,00'), 'cp852')]));
		expect(r.map((x) => x.data)).toEqual(['']);
		expect(h.p.tx!.items[0].name).toBe('Żółw');
	});
});

describe('brak papieru w drukarce online (online s. 1)', () => {
	test('pozycja bez papieru — paragon anulowany, błąd 710; YLE mówi 710 (s. 133); ySR: bit 71, bez 68 (s. 161)', async () => {
		const h = harness();
		await h.cmd('LOR');
		await h.cmd('LIT|GAMleko^BA^C1^D3,49^E3,49');
		h.p.setFaults({ noPaper: true });
		expect(await h.cmd('LIT|GAChleb^BA^C1^D4,50^E4,50')).toEqual(['710']);
		expect(h.p.tx).toBeNull();
		expect(h.p.totals.cancelledCount).toBe(1);
		expect(h.p.tape.at(-1)!.kind).toBe('cancelled');
		expect(await h.cmd('YLE')).toEqual(['|T710']);
		const [pkg2] = await h.cmd('ySR|R2');
		const bits = BigInt(`0x${pkg2.split('^B')[1]}`);
		expect((bits >> 68n) & 1n).toBe(0n);
		expect((bits >> 71n) & 1n).toBe(1n);
		expect(await h.cmd('LCL|RA3,49')).toEqual(['449']);
	});

	test('zamknięcie bez papieru — paragon anulowany, 710; anulowanie bez papieru przechodzi (wybór); awaria 712 paragonu nie anuluje (wybór)', async () => {
		const h = harness();
		await h.cmd('LOR');
		await h.cmd('LIT|GAMleko^BA^C1^D3,49^E3,49');
		h.p.setFaults({ noPaper: true });
		expect(await h.cmd('LCL|RA3,49')).toEqual(['710']);
		expect(h.p.tx).toBeNull();
		expect(h.p.receiptNo).toBe(0);
		h.p.setFaults({ noPaper: false, mechanism: true });
		await h.cmd('LOR');
		expect(await h.cmd('LIT|GAMleko^BA^C1^D3,49^E3,49')).toEqual(['712']);
		expect(h.p.tx).not.toBeNull();
		h.p.setFaults({ mechanism: false, noPaper: true });
		expect(await h.cmd('LCL|RB')).toEqual(['']);
		expect(await h.cmd('LPC')).toEqual(['|B710']); // s. 56
	});
});

describe('odczyty i stawki (s. 84–88, 102, 132–133, 156–164)', () => {
	test('s. 85, 164, 88, 102: STR, SQR, RNR, FNR', async () => {
		const h = harness();
		await sell(h);
		expect(await h.cmd('STR')).toEqual(['|KA3,49^B0,00^C0,00^D0,00^E0,00^F0,00^G0,00']);
		expect(await h.cmd('SQR|A1')).toEqual(['|A1|B1']);
		expect(await h.cmd('SQR|A22')).toEqual(['12|A']);
		expect(await h.cmd('RNR')).toEqual(['|A1']);
		expect(await h.cmd('FNR')).toEqual(['|BEMU0000000001']);
	});

	test("s. 102, 11–12: FTR — zwolniona '=', nieużywana '?'; FTW: 414 po sprzedaży, 413 te same, 412 wszystkie nieużywane", async () => {
		const h = harness();
		expect(await h.cmd('FTR')).toEqual(['|AA23,00^B8,00^C5,00^D0,00^E?^F?^G=']);
		expect(await h.cmd('FTW|AA23,00^B8,00^C5,00^D0,00^E?^F?^G=')).toEqual(['413']);
		expect(await h.cmd('FTW|AA?^B?^C?^D?^E?^F?^G?')).toEqual(['412']);
		expect(await h.cmd('FTW|AA23,00^B8,00')).toEqual(['2|AC']);
		expect(await h.cmd('FTW|AA22,00^B7,00^C5,00^D0,00^E?^F?^G=')).toEqual(['']);
		expect(await h.cmd('FTR')).toEqual(['|AA22,00^B7,00^C5,00^D0,00^E?^F?^G=']);
		await sell(h);
		expect(await h.cmd('FTW|AA23,00^B8,00^C5,00^D0,00^E?^F?^G=')).toEqual(['414']);
	});

	test('s. 156–163: ySR — zestawy 128/128/32 bity; bit 68 otwarty paragon, 74 ostatnia zakończona; zestaw 3: 1 i 6 brak papieru, 5 sprawna', async () => {
		const h = harness();
		const all = await h.cmd('ySR');
		expect(all[0].split('|').slice(1).map((f) => f.split('^B')[1].length)).toEqual([32, 32, 8]);
		await h.cmd('LOR');
		const bit = async (pkg: number, n: number) => (BigInt(`0x${(await h.cmd(`ySR|R${pkg}`))[0].split('^B')[1]}`) >> BigInt(n)) & 1n;
		expect(await bit(2, 68)).toBe(1n);
		await h.cmd('LIT|GAA^BA^C1^D1,00^E1,00');
		await h.cmd('LCL|RA1,00');
		expect([await bit(2, 68), await bit(2, 74)]).toEqual([0n, 1n]);
		expect([await bit(3, 1), await bit(3, 5)]).toEqual([0n, 1n]);
		h.p.setFaults({ noPaper: true });
		expect([await bit(3, 1), await bit(3, 6), await bit(3, 5)]).toEqual([1n, 1n, 0n]);
		expect(await h.cmd('ySR|R4')).toEqual(['12|R']);
	});

	test('s. 45–47: YSR — zestawy po 8 znaków; zestaw 2 bit 1 brak papieru, zestaw 4 bit 8 otwarty paragon', async () => {
		const h = harness();
		h.p.setFaults({ noPaper: true });
		await h.cmd('LOR');
		expect(await h.cmd('YSR|R2')).toEqual(['|SA2^B00000002']);
		expect(await h.cmd('YSR|R4')).toEqual(['|SA4^B00000100']);
		expect((await h.cmd('YSR'))[0].split('|')).toHaveLength(7);
	});

	test('s. 133: YER — tekst błędu (opisy emulatora)', async () => {
		expect(await harness().cmd('YER|T465')).toEqual(['|T465|USUMA SIĘ NIE ZGADZA']);
	});
});

describe('raporty (s. 165–166, 152–154)', () => {
	test('s. 165: raport dobowy RRP I1 J1 zeruje totalizery; przy otwartym paragonie 448; inne rodzaje 502; numeracja paragonów od nowa (wybór)', async () => {
		const h = harness();
		await sell(h);
		await h.cmd('LOR');
		expect(await h.cmd('RRP|I1|J1')).toEqual(['448']);
		await h.cmd('LCL|RB');
		expect(await h.cmd('RRP|I2|J1')).toEqual(['502']);
		expect(await h.cmd('RRP|I1|J1|OA1')).toEqual(['3|O']);
		expect(await h.cmd('RRP|I1|J1')).toEqual(['']);
		expect(h.p.tape.at(-1)!.lines.some((l) => l.startsWith('ŁĄCZNA SPRZEDAŻ BRUTTO') && l.endsWith('3,49'))).toBe(true);
		expect(await h.cmd('STR')).toEqual(['|KA0,00^B0,00^C0,00^D0,00^E0,00^F0,00^G0,00']);
		expect(await h.cmd('SER')).toEqual(['|J0']);
		expect(await h.cmd('RNR')).toEqual(['|A2']);
		expect(await h.cmd('RRP|I1|J1')).toEqual(['']); // wybór: zerowy powtórzony nie jest odrzucany
	});

	test('s. 152–153, 166: raport miesięczny RPP E1 F B rrmm; bieżący miesiąc 507; brak raportów 503; zakresy odwrotne 500/501; G poza rozliczeniowym 14', async () => {
		const h = harness(new Date(2026, 10, 30, 10, 0));
		await sell(h);
		await h.cmd('RRP|I1|J1');
		expect(await h.cmd('RPP|E1|FB2611')).toEqual(['507']);
		h.advance(2 * 24 * 3600 * 1000);
		expect(await h.cmd('RPP|E1|FB2610')).toEqual(['503']);
		expect(await h.cmd('RPP|E1|FC5^D2')).toEqual(['501']);
		expect(await h.cmd('RPP|E1|FE261130^F261101')).toEqual(['500']);
		expect(await h.cmd('RPP|E1|FB2611|GA1')).toEqual(['14']);
		expect(await h.cmd('RPP|E4|FA')).toEqual(['12|E']);
		expect(await h.cmd('RPP|E1|FB2611')).toEqual(['']);
		expect(await h.cmd('RPP|E3|FC1^D1')).toEqual(['']);
		expect(h.p.tape.at(-2)!.lines.some((l) => l.startsWith('ŁĄCZNA SPRZEDAŻ BRUTTO') && l.endsWith('3,49'))).toBe(true);
	});
});

describe('gniazdo TCP, SL i strona', () => {
	async function connect(port: number) {
		const got: Reply[] = [];
		const stream = new ElzabStream();
		let resolveClosed = () => {};
		const closed = new Promise<void>((r) => (resolveClosed = r));
		const socket = await Bun.connect({
			hostname: '127.0.0.1',
			port,
			socket: {
				data(_s, data) {
					for (const i of stream.push(data)) if (i.kind === 'frame') got.push({ head: unsep(String.fromCharCode(...i.header)), data: unsep(decodeText(i.data, 'cp1250')), crc: i.crcOk });
				},
				close: () => resolveClosed()
			}
		});
		const wait = async (n: number, ms = 3000) => {
			const end = Date.now() + ms;
			while (got.length < n && Date.now() < end) await Bun.sleep(5);
			return got.length >= n;
		};
		return { socket, got, wait, closed };
	}
	const fr = (id: string, data: string) => buildFrame(id, encodeText(sep(data), 'cp1250'));

	test('zerwanie po zamknięciu paragonu: paragon wydrukowany, po ponownym połączeniu SER = poprzedni + 1', async () => {
		const emu = startElzab({ host: '127.0.0.1', port: 0 });
		try {
			const a = await connect(emu.port);
			emu.printer.setFaults({ dropAfterCommit: true });
			a.socket.write(Uint8Array.from([...fr('1', 'LOR'), ...fr('2', 'LIT|GAX^BA^C1^D1,00^E1,00'), ...fr('3', 'LCL|RA1,00')]));
			await a.closed;
			expect(a.got.map((r) => r.head.split('|')[0])).toEqual(['1', '2']);
			emu.printer.setFaults({ dropAfterCommit: false });
			const b = await connect(emu.port);
			b.socket.write(fr('4', 'SER'));
			expect(await b.wait(1)).toBe(true);
			expect(b.got[0].data).toBe('|J1');
			b.socket.end();
		} finally {
			emu.stop();
		}
	});

	test('p. s. 9: drugie połączenie w trakcie rozkazu pierwszego — SL; awaria „zajęta” — SL zawsze', async () => {
		const emu = startElzab({ host: '127.0.0.1', port: 0 });
		try {
			emu.printer.setFaults({ delaySeconds: 0.3 });
			const a = await connect(emu.port);
			const b = await connect(emu.port);
			a.socket.write(fr('1', 'SER'));
			await Bun.sleep(50);
			b.socket.write(fr('2', 'SER'));
			expect(await b.wait(1)).toBe(true);
			expect(b.got[0].head).toBe('2|SL|1|1|NDT');
			expect(await a.wait(1)).toBe(true);
			expect(a.got[0].head).toBe('1|SA|1|1|NDT');
			emu.printer.setFaults({ delaySeconds: 0, busy: true });
			a.socket.write(fr('3', 'SER'));
			expect(await a.wait(2)).toBe(true);
			expect(a.got[1].head).toBe('3|SL|1|1|NDT');
			a.socket.end();
			b.socket.end();
		} finally {
			emu.stop();
		}
	});

	test('awarie strony: zła suma w odpowiedzi, cisza po zamknięciu, nie odpowiada, odmowa rozkazu kodem', async () => {
		const h = harness();
		h.p.setFaults({ badCrc: 'replies' });
		const r = await h.send(fr('1', 'SER'));
		expect(r.map((x) => x.crc)).toEqual([false]);
		h.p.setFaults({ badCrc: 'off', refuseCommand: 'LOR', refuseCode: 448 });
		expect(await h.cmd('LOR')).toEqual(['448']);
		h.p.setFaults({ refuseCommand: '', silentAfterCommit: true });
		await h.cmd('LOR');
		await h.cmd('LIT|GAX^BA^C1^D1,00^E1,00');
		expect(await h.cmd('LCL|RA1,00')).toEqual([]);
		expect(h.p.receiptNo).toBe(1);
		h.p.setFaults({ silentAfterCommit: false, offline: true });
		expect(await h.cmd('SER')).toEqual([]);
	});

	test('strona: urządzenie elzab, ustawienia przez POST z Origin, zła wartość 400', async () => {
		const emu = startElzab({ host: '127.0.0.1', port: 0 });
		const web = startWeb({ host: '127.0.0.1', port: 0, lan: false, devices: [emu.printer] });
		try {
			const base = `http://127.0.0.1:${web.port}`;
			expect(((await (await fetch(base + '/api/devices')).json()) as { id: string }[]).map((d) => d.id)).toEqual(['elzab']);
			const post = (body: unknown) => fetch(base + '/api/elzab/settings', { method: 'POST', headers: { origin: base, 'content-type': 'application/json' }, body: JSON.stringify(body) });
			expect((await post({ noPaper: true, codePage: 'mazovia' })).status).toBe(200);
			expect(emu.printer.faults.noPaper).toBe(true);
			expect(emu.printer.codePage).toBe('mazovia');
			expect((await post({ codePage: 'iso8859-2' })).status).toBe(400);
			expect((await post({ refuseCommand: 'TOOLONG' })).status).toBe(400);
			const state = (await (await fetch(base + '/api/state?device=elzab')).json()) as { keys: string[]; controls: { key: string }[] };
			expect(state.keys).toEqual([]);
			expect(state.controls.map((c) => c.key)).toContain('busy');
		} finally {
			emu.stop();
			web.stop(true);
		}
	});
});

describe('runda 2: odczyty z audytu (s. 30, 34, 73, 84, 113–115, 154–155, 172)', () => {
	test('s. 113–114, 30, 51: XHR w — strona kodowa transmisji; s. 34: XHR n — subpole C = długość linii 64 (s. 8); jedno pole naraz', async () => {
		const h = harness();
		expect(await h.cmd('XHR|w')).toEqual(['|wACP1250']);
		h.p.setFaults({ codePage: 'mazovia' });
		expect(await h.cmd('XHR|w')).toEqual(['|wAMAZOVIA']);
		expect((await h.cmd('XHR|n'))[0].split('^')).toContain('C64');
		expect(await h.cmd('XHR')).toEqual(['2']);
		expect(await h.cmd('XHR|w|n')).toEqual(['14']); // s. 114: pola się wykluczają
		expect(await h.cmd('XHR|a')).toEqual(['3|a']); // wybór: pole spoza emulowanych
	});

	test('s. 114–115: XTR — nazwa, numer modelu, wersja, grupa FP, podgrupa; s. 7: drukarka przyjmuje swój numer modelu i podgrupę', async () => {
		const h = harness();
		const [r] = await h.cmd('XTR');
		const f = r.split('|').slice(1);
		expect(f.map((x) => x[0])).toEqual([...'BCDEFGHIJKLM']);
		expect(f).toContain('GFP');
		const model = f.find((x) => x.startsWith('C'))!.slice(1);
		const sub = f.find((x) => x.startsWith('H'))!.slice(1);
		for (const receiver of [model, sub]) expect((await h.send(buildFrame(`9\x1d${receiver}`, ascii('SER')))).map((x) => x.head)).toEqual(['9|SA|1|1|NDT']);
	});

	test('s. 172, 154–155: YiR A1 — usługa protokół STX, port, host, tryb serwera, bez szyfrowania; inne interfejsy bez usługi; B domyślnie 1', async () => {
		const h = harness();
		h.p.info = { host: '127.0.0.1', port: 9200 };
		expect(await h.cmd('YiR|A1')).toEqual(['|A1|B1|DASTX^B9200^C127.0.0.1^D1^E0']);
		h.p.setFaults({ clientMode: true, encryption: true });
		expect(await h.cmd('YiR|A1|B1')).toEqual(['|A1|B1|DASTX^B9200^C127.0.0.1^D0^E1']);
		expect(await h.cmd('YiR|A4')).toEqual(['|A4|B1|C']);
		expect(await h.cmd('YiR|A5')).toEqual(['12|A']);
		expect(await h.cmd('YiR')).toEqual(['2|A']);
	});

	test('s. 84, 12–13: SAR C1 — kwoty paragonów od raportu dobowego (brutto, netto, podatek per stawka, D podatek, E brutto); C5 anulowane; C4 poza online', async () => {
		const h = harness();
		await sell(h, '12,30');
		const [c1] = await h.cmd('SAR|C1');
		const d = c1.split('|')[2].slice(1).split('^');
		expect(c1.split('|')[1]).toBe('C1');
		expect(d[0]).toBe('AA12,30~B0,00~C0,00~D0,00~E0,00~F0,00~G0,00');
		expect(d.slice(3)).toEqual(['D2,30', 'E12,30']);
		await h.cmd('LOR');
		await h.cmd('LIT|GAX^BB^C1^D5,00^E5,00');
		expect((await h.cmd('SAR|C3'))[0]).toContain('E5,00');
		await h.cmd('LCL|RB');
		expect(await h.cmd('SAR|C5')).toEqual(['|C5|DE5,00']);
		expect(await h.cmd('SAR|C4')).toEqual(['12|C']);
		await h.cmd('RRP|I1|J1');
		expect((await h.cmd('SAR|C1'))[0]).toContain('E0,00');
	});

	test('s. 73–74: LNP — NIP nabywcy (A) i linia dodatkowa (B) na paragonie; bez paragonu 449; A za długie 6', async () => {
		const h = harness();
		expect(await h.cmd('LNP|OA5260250995')).toEqual(['449']);
		await h.cmd('LOR');
		expect(await h.cmd(`LNP|OA${'1'.repeat(65)}`)).toEqual(['6|OA']);
		expect(await h.cmd('LNP|OA526-025-09-95^BFIRMA')).toEqual(['']);
		await h.cmd('LIT|GAMleko^BA^C1^D3,49^E3,49');
		await h.cmd('LCL|RA3,49');
		const lines = h.p.tape.at(-1)!.lines;
		expect(lines).toContain(lr('NIP NABYWCY', '526-025-09-95'));
		expect(lines).toContain('FIRMA');
	});
});

describe('runda 2: awarie z audytu (S1–S6, S10)', () => {
	const bits = async (h: H, pkg: number) => BigInt(`0x${(await h.cmd(`ySR|R${pkg}`))[0].split('^B')[1]}`);
	const on = (v: bigint, n: number) => Number((v >> BigInt(n)) & 1n);

	test('S5 — s. 163, błędy s. 4: papier kończy się w trakcie wydruku — 711, paragon w pamięci, zestaw 3 bit 3; LCP (s. 80) dokańcza po wymianie papieru', async () => {
		const h = harness();
		h.p.setFaults({ paperOutDuringPrint: true });
		await h.cmd('LOR');
		await h.cmd('LIT|GAMleko^BA^C1^D3,49^E3,49');
		expect(await h.cmd('LCL|RA3,49')).toEqual(['711']);
		expect(await h.cmd('SER')).toEqual(['|J1']);
		expect([on(await bits(h, 3), 3), on(await bits(h, 3), 1), on(await bits(h, 2), 74)]).toEqual([1, 1, 1]);
		expect(await h.cmd('LCP')).toEqual(['710']);
		h.p.setFaults({ paperOutDuringPrint: false, noPaper: false });
		expect(await h.cmd('LCP')).toEqual(['']);
		expect(on(await bits(h, 3), 3)).toBe(0);
	});

	test('S10 — s. 162: tryb szkoleniowy = bit 3 zestawu 2', async () => {
		const h = harness();
		expect(on(await bits(h, 2), 3)).toBe(0);
		h.p.setFaults({ training: true });
		expect(on(await bits(h, 2), 3)).toBe(1);
	});

	test('S3: papier kończy się przy LCL (paragon anulowany, 710), potem cudzy paragon na tę samą kwotę; S4: anulowany zajmuje numer', async () => {
		const h = harness();
		h.p.setFaults({ paperOutOn: 'LCL', foreignReceipt: true });
		await h.cmd('LOR');
		await h.cmd('LIT|GAMleko^BA^C1^D3,49^E3,49');
		expect(await h.cmd('LCL|RA3,49')).toEqual(['710']);
		expect([h.p.totals.cancelledCount, h.p.totals.receipts, h.p.receiptNo, h.p.faults.noPaper]).toEqual([1, 1, 1, false]);
		expect(h.p.tape.at(-1)!.lines.some((l) => l.startsWith('INNY INTERFEJS'))).toBe(true);
		const k = harness();
		k.p.setFaults({ paperOutOn: 'LIT', cancelTakesNumber: true });
		await k.cmd('LOR');
		await k.cmd('LIT|GAA^BA^C1^D1,00^E1,00'); // papier kończy się już przy pierwszej pozycji — pusty paragon
		k.p.setFaults({ paperOutOn: '', noPaper: false });
		await k.cmd('LOR');
		await k.cmd('LIT|GAA^BA^C1^D1,00^E1,00');
		await k.cmd('LCL|RB');
		expect(await k.cmd('SER')).toEqual(['|J1']);
	});

	test('S2: raport dobowy z menu zaraz po paragonie — numer doby +1, SER od 0', async () => {
		const h = harness();
		h.p.setFaults({ dailyAfterCommit: true });
		await sell(h);
		expect(await h.cmd('SQR|A6')).toEqual(['|A6|B2']);
		expect(await h.cmd('SER')).toEqual(['|J0']);
	});

	test('S6: przed każdą odpowiedzią jeszcze raz poprzednia odpowiedź połączenia (stary command_id)', async () => {
		const h = harness();
		h.p.setFaults({ staleReply: true });
		await h.send(buildFrame('1', ascii('SER')));
		const r = await h.send(buildFrame('2', ascii('RNR')));
		expect(r.map((x) => [x.head.split('|')[0], x.data])).toEqual([
			['1', '|J0'],
			['2', '|A1']
		]);
	});

	test('S1: LCL wstrzymany bez odpowiedzi; wykonany po odpowiedzi na rozkaz innego połączenia', async () => {
		const h = harness();
		h.p.setFaults({ lateCommit: true });
		await h.cmd('LOR');
		await h.cmd('LIT|GAMleko^BA^C1^D3,49^E3,49');
		expect(await h.cmd('LCL|RA3,49')).toEqual([]);
		expect(h.p.tx).not.toBeNull();
		const other = new Session(2);
		const r = await h.send(buildFrame('5', ascii(sep('ySR|R2'))), other, new ElzabStream());
		expect((BigInt(`0x${r[0].data.split('^B')[1]}`) >> 68n) & 1n).toBe(1n); // odczyt sprzed zamknięcia
		expect(h.p.tx).toBeNull();
		expect(h.p.receiptNo).toBe(1);
	});
});
