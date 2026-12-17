// Testy emulatora Novitus Thermal. Reguły i przykłady sekwencji pochodzą z
// specs/novitus-113-online.pdf — numer strony przy każdym teście.
import { describe, expect, test } from 'bun:test';
import { decodeText, encodeText } from '../core/codepage.ts';
import { startWeb } from '../core/web.ts';
import { CR, DLE, DLE2, ENQ, ESC, ThermalStream, checksum, hex2, lineValue, parseAmount, parseQuantity, sequence, verifyChecksum } from './protocol.ts';
import { Printer } from './printer.ts';
import { startThermal } from './server.ts';

const ascii = (s: string) => [...s].map((c) => c.charCodeAt(0));
const cc = (s: string) => hex2(checksum(ascii(s)));
/** Sekwencja z `|` zamiast CR; z sumą kontrolną, chyba że [withCc] = false. */
const sq = (s: string, withCc = true) => sequence(encodeText(s.replaceAll('|', '\r'), 'cp1250'), withCc);
/** Odpowiedź jako tekst: bajt statusu jako `0x..`, sekwencja bez `ESC P`/`ESC \`, CR jako `|`. */
const show = (r: Uint8Array) =>
	r.length === 1 ? `0x${r[0].toString(16)}` : decodeText(r.subarray(2, -2), 'cp1250').replaceAll('\r', '|');

function harness(start = new Date(2026, 11, 17, 10, 30)) {
	let t = start.getTime();
	const p = new Printer(() => new Date(t));
	p.sleep = async () => {};
	const stream = new ThermalStream();
	const send = async (...parts: (Uint8Array | number)[]) => {
		const bytes = Uint8Array.from(parts.flatMap((x) => (typeof x === 'number' ? [x] : [...x])));
		const outs = await Promise.all(stream.push(bytes).map((i) => p.submit(i, 1)));
		return outs.flatMap((o) => o.replies).map(show);
	};
	/** Rozkaz z sumą; zwraca odpowiedzi (w trybie 3 — `kod#Zid`). */
	const cmd = (s: string, withCc = true) => send(sq(s, withCc));
	const enq = async () => Number((await send(ENQ))[0]);
	return { p, send, cmd, enq, advance: (ms: number) => (t += ms) };
}

/** Drukarka w trybie błędów 3 (kod błędu po każdym rozkazie, bez komunikatów). */
async function mode3() {
	const h = harness();
	expect(await h.cmd('3#e')).toEqual(['0#Z#e']);
	return h;
}

/** Paragon: jedna pozycja Mleko 2,45 w stawce C, zatwierdzony `$e`. */
async function sell(h: Awaited<ReturnType<typeof mode3>>, name = 'Mleko', price = '2.45', slot = 'C') {
	expect(await h.cmd('0$h')).toEqual(['0#Z$h']);
	expect(await h.cmd(`1$l${name}|1|${slot}/${price}/${price}/`)).toEqual(['0#Z$l']);
	expect(await h.cmd(`1;0$e|0/${price}/`)).toEqual(['0#Z$e']);
}

describe('suma kontrolna i ramka (s. 9–10)', () => {
	test('przykłady sum z PDF: s. 10, 57–58, 87–88, 251, 279–280', () => {
		const examples: [string, string][] = [
			['0#i100/', '9B'], // s. 10 — przykład obliczenia
			['0?ifi1/', '88'], // s. 57
			['2?ifieth0\r', 'D0'], // s. 58
			['1!lUWAGA!!!\rDrukarka w trybie blokady!\r', 'C7'], // s. 87
			['1!lUWAGA!!!\nDrukarka w trybie blokady!\r', 'C0'], // s. 88
			['1!l\rUWAGA!!!\nDrukarka w trybie blokady!\r', 'CD'], // s. 88
			['210#s', '9C'], // s. 251
			['110#s', '9F'], // s. 279
			['110#X8;1/2/3/4/5/6/7/100/', 'B6'], // s. 279 — odpowiedź drukarki
			['112;1#s', '97'] // s. 280
		];
		for (const [text, sum] of examples) expect(cc(text)).toBe(sum);
	});

	test('s. 10: bajty przykładu wpłaty 100 zł', () => {
		expect([...sq('0#i100/')]).toEqual([0x1b, 0x50, 0x30, 0x23, 0x69, 0x31, 0x30, 0x30, 0x2f, 0x39, 0x42, 0x1b, 0x5c]);
		expect(verifyChecksum(Uint8Array.from(ascii('0#i100/9B')))).toBe(true);
		expect(verifyChecksum(Uint8Array.from(ascii('0#i100/9b')))).toBe(true); // wybór: wielkość liter bez znaczenia
		expect(verifyChecksum(Uint8Array.from(ascii('0#i100/9C')))).toBe(false);
	});

	test('s. 9: kwota do 8 cyfr i 2 po kropce; „13”, „13.”, „0013”, „13.00” poprawne', () => {
		for (const t of ['13', '13.', '0013', '13.00', '00000013.00']) expect(parseAmount(t)).toBe(1300);
		for (const t of ['123456789', '1,00', '1.234', '-1', '']) expect(parseAmount(t)).toBeNull();
	});

	test('s. 92–93: ilość wyłowiona z napisu, cena × ilość zaokrąglona do grosza', () => {
		expect(parseQuantity('1.5 kg')!.text).toBe('1.5');
		expect(parseQuantity('szt. 2')!.text).toBe('2');
		expect(parseQuantity('12345678901')).toBeNull();
		expect(lineValue(245, parseQuantity('1.5')!)).toBe(368); // 367,5 → 368
		expect(lineValue(333, parseQuantity('0.333')!)).toBe(111); // 110,889 → 111
	});
});

describe('strumień bajtów (s. 7–10)', () => {
	test('sekwencja w kawałkach wychodzi dopiero po ESC \\, dwie sklejone — obie', () => {
		const s = new ThermalStream();
		const bytes = sq('0$h');
		let seen = 0;
		bytes.forEach((b, i) => {
			seen += s.push(Uint8Array.of(b)).filter((x) => x.kind === 'seq').length;
			if (i < bytes.length - 1) expect(seen).toBe(0);
		});
		expect(seen).toBe(1);
		const glued = new ThermalStream().push(Uint8Array.from([...sq('#v', false), ENQ, ...sq('#n', false)]));
		expect(glued.map((x) => x.kind)).toEqual(['seq', 'enq', 'seq']);
	});

	test('ESC P w środku zaczyna od nowa, inny znak po ESC przerywa do terminatora, CAN przerywa (s. 10)', () => {
		const restart = new ThermalStream().push(Uint8Array.from([ESC, 0x50, 0x41, ...sq('#v', false)]));
		expect(restart.map((x) => x.kind)).toEqual(['aborted', 'seq']);
		const broken = new ThermalStream().push(Uint8Array.from([ESC, 0x50, 0x41, ESC, 0x41, 0x42, ESC, 0x5c, ...sq('#v', false)]));
		expect(broken.map((x) => x.kind)).toEqual(['aborted', 'seq']);
		const can = new ThermalStream().push(Uint8Array.from([ESC, 0x50, 0x41, 0x18, ENQ]));
		expect(can.map((x) => x.kind)).toEqual(['aborted', 'enq']);
	});

	test('ENQ i DLE wewnątrz sekwencji nie są interpretowane (s. 10, uwaga 3)', () => {
		const items = new ThermalStream().push(Uint8Array.from([ESC, 0x50, 0x41, ENQ, DLE, ESC, 0x5c]));
		expect(items.map((x) => x.kind)).toEqual(['seq']);
	});
});

describe('kody sterujące (s. 7–9)', () => {
	test('ENQ: FSK CMD PAR TRF — CMD po poprawnym rozkazie, PAR w transakcji, TRF po zatwierdzeniu', async () => {
		const h = await mode3();
		expect(await h.enq()).toBe(0x6c); // FSK=1 (wybór), CMD=1 po #e
		await h.cmd('0$h');
		expect(await h.enq()).toBe(0x6e); // PAR
		await h.cmd('1$lMleko|1|C/2.45/2.45/');
		await h.cmd('1;0$e|0/2.45/');
		expect(await h.enq()).toBe(0x6d); // TRF, bez PAR
		await h.cmd('0$h');
		expect((await h.enq()) & 1).toBe(0); // TRF kasowany po $h
		await h.cmd('0$e||');
		expect((await h.enq()) & 3).toBe(0); // s. 8, uwaga 2: po anulowaniu oba bity 0
	});

	test('ENQ: CMD kasowany po błędnym rozkazie; #s nie kasuje CMD (s. 7)', async () => {
		const h = await mode3();
		expect(await h.cmd('1$lX|1|A/1/1/')).toEqual(['21#Z$l']);
		expect((await h.enq()) & 4).toBe(0);
		await h.cmd('0#e');
		expect((await h.enq()) & 4).toBe(4);
		await h.send(sq('#s', false));
		expect((await h.enq()) & 4).toBe(4);
	});

	test('DLE: 0x74 normalnie, PE przy braku papieru, ERR przy błędzie mechanizmu (s. 8)', async () => {
		const h = harness();
		expect(await h.send(DLE)).toEqual(['0x74']);
		h.p.setFaults({ noPaper: true });
		expect(await h.send(DLE)).toEqual(['0x76']);
		h.p.setFaults({ noPaper: false, mechanism: true });
		expect(await h.send(DLE)).toEqual(['0x75']);
	});

	test('DLE2: @s ostatni błąd;numer wydruku;numer paragonu;bajty bitowe (s. 8–9)', async () => {
		const h = await mode3();
		await sell(h);
		const [reply] = await h.send(DLE2);
		expect(reply).toBe(`@s0;1;1;00000000;${cc('@s0;1;1;00000000;')}`);
	});

	test('BEL i CAN poza sekwencją nie dają odpowiedzi', async () => {
		expect(await harness().send(0x07, 0x18)).toEqual([]);
	});
});

describe('obsługa błędów #e, #n (s. 11–13)', () => {
	test('po włączeniu tryb 0: błąd zatrzymuje przetwarzanie aż do OK; ENQ czeka, DLE odpowiada (s. 8, 12)', async () => {
		const h = harness();
		expect(await h.cmd('1$lX|1|A/1/1/')).toEqual([]); // tryb 0: bez odpowiedzi
		expect(h.p.prompt?.keys).toEqual(['OK']);
		let enq: number | null = null;
		const waiting = h.enq().then((v) => (enq = v));
		expect(await h.send(DLE)).toEqual(['0x74']); // asynchroniczny
		await Bun.sleep(10);
		expect(enq).toBeNull();
		h.p.press('OK');
		await waiting;
		expect(enq! & 4).toBe(0);
		expect(await h.send(sq('#n', false))).toEqual(['1#E21']);
	});

	test('tryb 1: bez komunikatu i bez #Z; błąd w #n i w #s, które go zeruje (s. 12–13)', async () => {
		const h = harness();
		await h.cmd('1#e');
		expect(await h.cmd('1$lX|1|A/1/1/')).toEqual([]);
		expect(h.p.prompt).toBeNull();
		expect(await h.cmd('#n', false)).toEqual(['1#E21']);
		expect(await h.cmd('#n', false)).toEqual(['1#E21']); // #n nie zmienia kodu (s. 13, uwaga 2)
		expect((await h.cmd('#s', false))[0]).toStartWith('1#X21;');
		expect(await h.cmd('#n', false)).toEqual(['1#E0']);
	});

	test('tryb 3: #Z po każdym rozkazie, bez #Z po #n, #v i #s 0..21/23 (s. 12–21)', async () => {
		const h = await mode3();
		expect(await h.cmd('#n', false)).toEqual(['1#E0']);
		expect(await h.cmd('#v', false)).toEqual(['1#REMULATOR THERMAL/1.13']);
		expect(await h.cmd('#s', false)).toHaveLength(1);
		expect(await h.cmd('23#s', false)).toHaveLength(1);
		expect(await h.cmd('50#s', false)).toHaveLength(2); // PDF nie wyłącza trybu 50
		expect(await h.cmd('7#e')).toEqual(['4#Z#e']); // s. 12: tryb 0..4, błąd 4
	});

	test('tryb 4: #Z tylko dla rozkazów bez własnej odpowiedzi (s. 12)', async () => {
		const h = harness();
		expect(await h.cmd('4#e')).toEqual(['0#Z#e']);
		expect(await h.cmd('#n', false)).toEqual(['1#E0']);
		expect(await h.cmd('0$h')).toEqual(['0#Z$h']);
	});

	test('zła suma kontrolna: błąd 2, rozkaz niewykonany (s. 12, 89)', async () => {
		const h = await mode3();
		const bad = Uint8Array.from(sq('0$h'));
		bad[bad.length - 3] ^= 1;
		expect(await h.send(bad)).toEqual(['2#Z$h']);
		expect(h.p.tx).toBeNull();
		expect(await h.send(ESC, 0x50, ...ascii('0$h'), ESC, 0x5c)).toEqual(['2#Z$h']); // brak sumy
	});

	test('nieznana sekwencja: ostatni błąd 0, CMD 0, bez #Z (s. 19); w trybie 0 komunikat (s. 11)', async () => {
		const h = await mode3();
		expect(await h.cmd('%q')).toEqual([]);
		expect((await h.enq()) & 4).toBe(0);
		expect(await h.cmd('#n', false)).toEqual(['1#E0']);
		const h0 = harness();
		await h0.cmd('%q');
		expect(h0.p.prompt?.text).toContain('NIEZNANY ROZKAZ');
	});
});

describe('#s i #v (s. 13–21)', () => {
	test('#s tryb 0: stawki A–F (zw 98.99, nieaktywna 99.99), paragony, totalizery A–G, gotówka, numer unikatowy', async () => {
		const h = await mode3();
		await sell(h, 'Mleko', '10', 'A');
		const [r] = await h.cmd('#s', false);
		expect(r).toBe('1#X0;1;0;1;1;0;26;12;17/23.00/8.00/5.00/0.00/99.99/99.99/1/10.00/0.00/0.00/0.00/0.00/0.00/0.00/10.00/EMU0000000001');
	});

	test('#s tryb 23 z sumą, siedem stawek; tryb 22 — totalizery otwartego paragonu (s. 14–15)', async () => {
		const h = await mode3();
		await sell(h, 'Mleko', '10', 'A');
		await h.cmd('0$h');
		await h.cmd('1$lChleb|2|B/1.50/3.00/');
		const [r23] = await h.cmd('23#s', false);
		const body23 = '2#X0;1;1;0;1;0;26;12;17/23.00/8.00/5.00/0.00/99.99/99.99/98.99/1/10.00/0.00/0.00/0.00/0.00/0.00/0.00/0.00/EMU0000000001';
		expect(r23).toBe(body23 + cc(body23));
		const [r22] = await h.cmd('22#s', false);
		expect(r22).toContain('/1/0.00/3.00/0.00/');
	});

	test('#s tryb 50: numer ostatniego dokumentu i znacznik zerowych totalizerów (s. 16)', async () => {
		const h = await mode3();
		const [r0] = await h.cmd('50#s', false);
		expect(r0).toBe(`50#X0/1/0/0/0/${cc('50#X0/1/0/0/0/')}`);
		await sell(h);
		expect((await h.cmd('50#s', false))[0]).toStartWith('50#X1/0/');
	});
});

describe('transakcja (s. 88–106)', () => {
	test('$l bez $h: 21; $h w transakcji: 1002 (wybór); zły numer linii: 4 (s. 89–93)', async () => {
		const h = await mode3();
		expect(await h.cmd('1$lX|1|A/1/1/')).toEqual(['21#Z$l']);
		await h.cmd('0$h');
		expect(await h.cmd('0$h')).toEqual(['1002#Z$h']);
		expect(await h.cmd('2$lX|1|A/1/1/')).toEqual(['4#Z$l']); // numeracja ciągła od 1
		expect(await h.cmd('1$lX|1|A/1/1/')).toEqual(['0#Z$l']);
		expect(await h.cmd('3$lX|1|A/1/1/')).toEqual(['4#Z$l']);
		expect(await h.cmd('256$h')).toEqual(['4#Z$h']);
	});

	test('$l: nazwa 16, ilość 17, stawka 18, cena 19, wartość 20 (s. 93)', async () => {
		const h = await mode3();
		await h.cmd('0$h');
		expect(await h.cmd('1$l|1|A/1/1/')).toEqual(['16#Z$l']);
		expect(await h.cmd(`1$l${'N'.repeat(41)}|1|A/1/1/`)).toEqual(['16#Z$l']); // wybór: 40 znaków
		expect(await h.cmd('1$lX||A/1/1/')).toEqual(['17#Z$l']);
		expect(await h.cmd('1$lX|1|E/1/1/')).toEqual(['18#Z$l']); // E nieaktywna
		expect(await h.cmd('1$lX|1|H/1/1/')).toEqual(['18#Z$l']);
		expect(await h.cmd('1$lX|1|A/1,00/1/')).toEqual(['19#Z$l']);
		expect(await h.cmd('1$lX|2|A/1.00/1.00/')).toEqual(['20#Z$l']); // ilość × cena ≠ wartość
		expect(await h.cmd('1$lX|1.5 kg|A/2.45/3.68/')).toEqual(['0#Z$l']); // 3,675 → 3,68
	});

	test('$l: Z i spacja to jedyna stawka zwolniona; przy dwóch zwolnionych — 18 (s. 92–93)', async () => {
		const h = await mode3();
		await h.cmd('0$h');
		expect(await h.cmd('1$lX|1|Z/1/1/')).toEqual(['0#Z$l']);
		expect(h.p.tx!.lines[0].slot).toBe(6);
		h.p.setVat(['23', '8', '5', '0', 'zw', '-', 'zw']);
		expect(await h.cmd('2$lX|1| /1/1/')).toEqual(['18#Z$l']);
	});

	test('$l z rabatem: kwotowy, procentowy, dopłata; rabat większy od wartości — 20 (s. 90–93)', async () => {
		const h = await mode3();
		await h.cmd('0$h');
		expect(await h.cmd('1;1$lA|1|A/10/10/2.50/')).toEqual(['0#Z$l']);
		expect(await h.cmd('2;2$lB|1|A/10/10/10/')).toEqual(['0#Z$l']);
		expect(await h.cmd('3;4;0$lC|1|A/10/10/5.5/|')).toEqual(['0#Z$l']);
		expect(await h.cmd('4;1$lD|1|A/10/10/10.01/')).toEqual(['20#Z$l']);
		expect(await h.cmd('4;2$lD|1|A/10/10/100/')).toEqual(['20#Z$l']); // 0,01–99,99 %
		expect(h.p.tx!.lines.map((l) => l.value)).toEqual([750, 900, 1055]);
		expect(await h.cmd('4;0;0;0$lE|1|A/1/1/')).toEqual(['0#Z$l']); // rodzaj 0: bez pól rabatu
		expect(await h.cmd('1;0$e|0/28.05/')).toEqual(['0#Z$e']);
	});

	test('storno: numer 0 zajmuje numer linii; ujemna grupa — 22; w trybie blokowym — 22 (s. 93)', async () => {
		const h = await mode3();
		await h.cmd('0$h');
		await h.cmd('1$lX|1|A/5/5/');
		await h.cmd('2$lY|1|B/3/3/');
		expect(await h.cmd('0$lY|2|B/3/6/')).toEqual(['22#Z$l']);
		expect(await h.cmd('0$lY|1|B/3/3/')).toEqual(['0#Z$l']);
		expect(await h.cmd('4$lZ|1|A/1/1/')).toEqual(['0#Z$l']);
		expect(await h.cmd('1;0$e|0/6/')).toEqual(['0#Z$e']);
		await h.cmd('2$h');
		await h.cmd('1$lX|1|A/5/5/');
		expect(await h.cmd('0$lX|1|A/5/5/')).toEqual(['22#Z$l']);
	});

	test('tryb blokowy: zatwierdzenie wymaga zadeklarowanej liczby pozycji — 23 (s. 93, uwaga 2; s. 99)', async () => {
		const h = await mode3();
		await h.cmd('2$h');
		await h.cmd('1$lX|1|A/5/5/');
		expect(await h.cmd('1;0$e|0/5/')).toEqual(['23#Z$e']);
		await h.cmd('2$lY|1|A/5/5/');
		expect(await h.cmd('3$lY|1|A/5/5/')).toEqual(['4#Z$l']);
		expect(await h.cmd('1;0$e|0/10/')).toEqual(['0#Z$e']);
	});

	test('$e: Razem musi być sumą pozycji — 27; bez transakcji — 29; pusty paragon — 23 (s. 99)', async () => {
		const h = await mode3();
		expect(await h.cmd('1;0$e|0/1/')).toEqual(['29#Z$e']);
		await h.cmd('0$h');
		expect(await h.cmd('1;0$e|0/0/')).toEqual(['23#Z$e']);
		await h.cmd('1$lX|1|A/5/5/');
		expect(await h.cmd('1;0$e|0/4.99/')).toEqual(['27#Z$e']);
		expect(h.p.tx).not.toBeNull(); // transakcja zostaje
		expect(await h.cmd('1;0$e|0/abc/')).toEqual(['27#Z$e']);
		expect(await h.cmd('1;0$e|0/5/')).toEqual(['0#Z$e']);
	});

	test('$e: rabat procentowy na całość, wpłata i reszta na taśmie (s. 98–99)', async () => {
		const h = await mode3();
		await h.cmd('0$h');
		await h.cmd('1$lX|1|A/10/10/');
		expect(await h.cmd('1;10$eJan|20/10/')).toEqual(['0#Z$e']);
		expect(h.p.last!.due).toBe(900);
		expect(h.p.last!.change).toBe(1100);
		const tape = h.p.tape[0].lines;
		expect(tape.some((l) => /^SUMA PLN\s+9,00$/.test(l))).toBe(true);
		expect(tape.some((l) => /^RESZTA\s+11,00$/.test(l))).toBe(true);
		expect(tape.some((l) => l.includes('NIEFISKALNY — EMULATOR'))).toBe(true);
	});

	test('$x: karta i gotówka; za mała suma form — 26 (wybór); kaucja ≠ 0 — 83 (s. 100–101)', async () => {
		const h = await mode3();
		await h.cmd('0$h');
		await h.cmd('1$lX|1|A/10/10/');
		const x = (flags: string, amounts: string) => h.cmd(`0;0;0;0;${flags}$xJan||||||VISA|||${amounts}`);
		expect(await x('1;1;0;0;0;0;0', '10/0/2/7/0/0/0/0/0/')).toEqual(['26#Z$x']);
		expect(await x('1;1;0;0;1;0;0', '10/0/3/7/0/0/1/0/0/')).toEqual(['83#Z$x']);
		expect(await x('1;1;0;0;0;0;0', '10/0/5/7/0/0/0/0/0/')).toEqual(['0#Z$x']);
		expect(h.p.last!.payments.slice(0, 2)).toEqual([500, 700]);
		expect(h.p.last!.change).toBe(200);
		expect(h.p.cash).toBe(300);
	});

	test('$y: formy płatności, rabat kwotowy, numer systemowy, kontrola Reszty (s. 102–106)', async () => {
		const h = await mode3();
		await h.cmd('0$h');
		await h.cmd('1$lX|1|A/10/10/');
		await h.cmd('2$lY|1|B/10/10/');
		// lines;zak;pods;dsp;rabat 3;kaucje 0;0;nr sys 1;formy 1;reszta 1;wpłata 1;typ 1;nazwa rabatu 0
		const y = (change: string) => h.cmd(`0;0;0;0;3;0;0;1;1;1;1;1;0$y1|Jan|12345|VISA|20/0/2/10/9/${change}/`);
		expect(await y('0')).toEqual(['26#Z$y']); // reszta niezgodna z wyliczoną
		expect(await y('1')).toEqual(['0#Z$y']);
		expect(h.p.last!.due).toBe(1800);
		expect(h.p.last!.systemNo).toBe('12345');
		expect(h.p.last!.groups).toEqual([900, 900, 0, 0, 0, 0, 0]);
	});

	test('$y: liczba parametrów zależy od liczby form — inaczej 4 (s. 102–103)', async () => {
		const h = await mode3();
		await h.cmd('0$h');
		expect(await h.cmd('0;0;0;0;0;0;0;0;2;0;1;1;0$y|||10/0/0/10/0/0/0/')).toEqual(['4#Z$y']);
	});

	test('anulowanie: po $h tylko kasuje PAR, po pozycjach drukuje PARAGON ANULOWANY (s. 93, 97–98)', async () => {
		const h = await mode3();
		await h.cmd('0$h');
		expect(await h.cmd('0$e||')).toEqual(['0#Z$e']);
		expect(h.p.tape).toHaveLength(0);
		await h.cmd('0$h');
		await h.cmd('1$lX|1|A/5/5/');
		expect(await h.cmd('0$e||')).toEqual(['0#Z$e']);
		expect(h.p.tape[0].kind).toBe('cancelled');
		expect(h.p.tape[0].lines.some((l) => l.includes('PARAGON ANULOWANY'))).toBe(true);
		expect(h.p.receiptNo).toBe(0);
	});

	test('30 minut bez zakończenia: drukarka anuluje paragon (s. 90 uwaga 6, s. 93 uwaga 5)', async () => {
		const h = await mode3();
		await h.cmd('0$h');
		await h.cmd('1$lX|1|A/5/5/');
		h.advance(30 * 60 * 1000);
		expect(await h.cmd('1;0$e|0/5/')).toEqual(['29#Z$e']);
		expect(h.p.tape[0].kind).toBe('cancelled');
	});

	test('schodek podatkowy: po obniżeniu stawki towaru nie można jej podnieść — 18 (s. 94)', async () => {
		const h = await mode3();
		await sell(h, 'Piwo', '5', 'B'); // 8%
		await sell(h, 'piwo', '5', 'A'); // 23% — podwyżka bez wcześniejszego obniżenia
		await sell(h, 'Pi wo#', '5', 'D'); // 0% — obniżenie, ta sama nazwa po normalizacji
		await h.cmd('0$h');
		expect(await h.cmd('1$lPIWO|1|B/5/5/')).toEqual(['18#Z$l']);
		expect(await h.cmd('1$lPIWO2|1|B/5/5/')).toEqual(['0#Z$l']); // inna nazwa — inny towar
	});

	test('brak papieru: linia w trybie ON-LINE i zatwierdzenie odmawiają 1037, transakcja zostaje (wybór)', async () => {
		const h = await mode3();
		await h.cmd('1$h');
		await h.cmd('1$lX|1|A/5/5/');
		h.p.setFaults({ noPaper: true });
		expect(await h.cmd('1;0$e|0/5/')).toEqual(['1037#Z$e']);
		expect(h.p.tx).not.toBeNull();
		expect(await h.cmd('0$e||')).toEqual(['1037#Z$e']); // anulowanie po pozycjach też drukuje
		h.p.setFaults({ noPaper: false });
		expect(await h.cmd('0$e||')).toEqual(['0#Z$e']);
		h.p.setFaults({ noPaper: true });
		await h.cmd('0$h');
		expect(await h.cmd('1$lX|1|A/5/5/')).toEqual(['1037#Z$l']);
	});
});

describe('?l — dane ostatniego paragonu (s. 185–188)', () => {
	test('podsumowanie, pozycja i forma płatności; poza zakresem — pakiet bez danych', async () => {
		const h = await mode3();
		const [empty] = await h.cmd('0;0?l');
		expect(empty).toStartWith('0?l0/0/0/');
		await sell(h, 'Mleko', '2.45', 'C');
		const [sum] = await h.cmd('0;0?l');
		expect(sum).toStartWith('0?l2/0/1/2026-12-17 10:30:00|1/|||1/0/1/2.45/0/0.00/|2.45/0/0.00/0.00/2.45/2.45/');
		expect(verifyChecksum(Uint8Array.from(ascii(sum.replaceAll('|', '\r'))))).toBe(true);
		const [line] = await h.cmd('1;1?l');
		expect(line).toStartWith('1?l1/Mleko||1|C/2.45/2.45/0/0/0.00/|0.00/2.45/');
		expect(await h.cmd('1;2?l')).toEqual([`1?l${cc('1?l')}`, '0#Z?l']); // tryb 3: ?l nie jest wyjątkiem
		expect((await h.cmd('3;1?l'))[0]).toStartWith('3?l1/0/2.45/GOTÓWKA|');
	});

	test('otwarty paragon ma stan 1, anulowany — 3', async () => {
		const h = await mode3();
		await h.cmd('0$h');
		await h.cmd('1$lX|1|A/5/5/');
		expect((await h.cmd('0;0?l'))[0]).toStartWith('0?l1/0/1/');
		await h.cmd('0$e||');
		expect((await h.cmd('0;0?l'))[0]).toStartWith('0?l3/0/0/');
	});
});

describe('raporty (s. 133–136)', () => {
	test('#r z datą: zgodna z zegarem, inna — 7; zerowe totalizery drugi raz tego dnia — 36', async () => {
		const h = await mode3();
		expect(await h.cmd('1;26;12;16#r||')).toEqual(['7#Z#r']);
		await sell(h, 'X', '10', 'A');
		expect(await h.cmd('1;26;12;17#r||')).toEqual(['0#Z#r']);
		const doc = h.p.tape.find((d) => d.kind === 'daily')!;
		expect(doc.lines.some((l) => /^ŁĄCZNA SPRZEDAŻ BRUTTO\s+10,00$/.test(l))).toBe(true);
		expect(doc.lines.some((l) => /^KWOTA PTU A\s+1,87$/.test(l))).toBe(true);
		expect(await h.cmd('1;26;12;17#r||')).toEqual(['36#Z#r']);
	});

	test('#r bez daty czeka na TAK z klawiatury; NIE — 37 (s. 134–135)', async () => {
		const h = await mode3();
		await sell(h);
		const pending = h.cmd('#r||');
		await Bun.sleep(5);
		expect(h.p.prompt?.keys).toEqual(['TAK', 'NIE']);
		h.p.press('NIE');
		expect(await pending).toEqual(['37#Z#r']);
		const ok = h.cmd('#r||');
		await Bun.sleep(5);
		h.p.press('TAK');
		expect(await ok).toEqual(['0#Z#r']);
		expect(await h.cmd('0#r||')).toEqual(['36#Z#r']); // `0#r` bez potwierdzenia
	});

	test('#r w otwartej transakcji: 1031 (wybór)', async () => {
		const h = await mode3();
		await h.cmd('0$h');
		expect(await h.cmd('1;26;12;17#r||')).toEqual(['1031#Z#r']);
	});

	test('#o po datach i po numerach; brak raportów w zakresie i koniec przed początkiem — 4; zła liczba parametrów — 3', async () => {
		const h = await mode3();
		expect(await h.cmd('26;12;1;26;12;31;0#o||')).toEqual(['4#Z#o']);
		await sell(h, 'A', '10', 'A');
		await h.cmd('1;26;12;17#r||');
		await sell(h, 'B', '5', 'A');
		h.advance(24 * 3600 * 1000);
		await h.cmd('1;26;12;18#r||');
		expect(await h.cmd('26;12;18;26;12;17;0#o||')).toEqual(['4#Z#o']);
		expect(await h.cmd('26;12;1;26;12;31;0#o||')).toEqual(['0#Z#o']);
		const periodic = h.p.tape.find((d) => d.kind === 'periodic')!;
		expect(periodic.lines.some((l) => /^ŁĄCZNA SPRZEDAŻ BRUTTO\s+15,00$/.test(l))).toBe(true);
		expect(await h.cmd('17#o2/2/||')).toEqual(['0#Z#o']);
		expect(h.p.tape.at(-1)!.kind).toBe('summary');
		expect(await h.cmd('1;2#o||')).toEqual(['3#Z#o']);
	});
});

describe('awarie', () => {
	test('odmowa wybranego rozkazu kodem, bez wykonania', async () => {
		const h = await mode3();
		h.p.setFaults({ refuseCommand: '$h', refuseCode: 1100 });
		expect(await h.cmd('0$h')).toEqual(['1100#Z$h']);
		expect(h.p.tx).toBeNull();
	});

	test('cisza po zatwierdzeniu: paragon wydrukowany, bez #Z; ?l i DLE2 mówią prawdę', async () => {
		const h = await mode3();
		h.p.setFaults({ silentAfterCommit: true });
		await h.cmd('0$h');
		await h.cmd('1$lX|1|A/5/5/');
		expect(await h.cmd('1;0$e|0/5/')).toEqual([]);
		expect(h.p.tape[0].kind).toBe('receipt');
		expect((await h.cmd('0;0?l'))[0]).toStartWith('0?l2/0/1/');
	});

	test('zła suma w odpowiedzi psuje tylko odpowiedzi z sumą', async () => {
		const h = await mode3();
		h.p.setFaults({ badChecksum: 'replies' });
		const [r] = await h.cmd('50#s', false);
		expect(verifyChecksum(Uint8Array.from(ascii(r)))).toBe(false);
		expect(await h.cmd('#n', false)).toEqual(['1#E0']);
	});

	test('nie odpowiada: cisza na ENQ, DLE i sekwencje', async () => {
		const h = harness();
		h.p.setFaults({ offline: true });
		expect(await h.send(ENQ, DLE, ...sq('#v', false))).toEqual([]);
	});

	test('niepoprawne ustawienia awarii są odrzucane', () => {
		const p = new Printer();
		expect(() => p.setFaults({ refuseCode: 0 })).toThrow();
		expect(() => p.setFaults({ delaySeconds: 500 })).toThrow();
		expect(() => p.setFaults({ badChecksum: 'x' as never })).toThrow();
		expect(() => p.setFaults({ refuseCommand: 'abc' })).toThrow();
		expect(() => p.setFaults({ codePage: 'koi8' })).toThrow();
	});

	test('reset jak po włączeniu zasilania: tryb błędów 0, awarie zostają (s. 12, uwaga 1)', async () => {
		const h = await mode3();
		h.p.setFaults({ delaySeconds: 2 });
		await sell(h);
		h.p.reset();
		expect(h.p.errorMode).toBe(0);
		expect(h.p.tape).toHaveLength(0);
		expect(h.p.faults.delaySeconds).toBe(2);
	});
});

describe('strona kodowa (s. 200, opcje 91/92)', () => {
	test('polskie litery we wszystkich czterech stronach', () => {
		const text = 'ĄĆĘŁŃÓŚŹŻąćęłńóśźż';
		for (const page of ['mazovia', 'cp1250', 'iso8859-2', 'cp852'] as const) expect(decodeText(encodeText(text, page), page)).toBe(text);
		expect(encodeText('ą', 'mazovia')).toEqual([0x86]);
		expect(encodeText('ą', 'cp852')).toEqual([0xa5]);
		expect(encodeText('ą', 'iso8859-2')).toEqual([0xb1]);
		expect(encodeText('ą', 'cp1250')).toEqual([0xb9]);
	});

	test('nazwa towaru dekodowana wybraną stroną', async () => {
		const h = await mode3();
		h.p.setFaults({ codePage: 'mazovia' });
		await h.cmd('0$h');
		const body = [...ascii('1$l'), ...encodeText('Żółć', 'mazovia'), CR, ...ascii('1'), CR, ...ascii('A/1/1/')];
		expect(await h.send(sequence(body, true))).toEqual(['0#Z$l']);
		expect(h.p.tx!.lines[0].name).toBe('Żółć');
	});
});

describe('gniazdo TCP i strona', () => {
	async function connect(port: number) {
		const stream = new ThermalStream();
		const got: string[] = [];
		let closed!: () => void;
		const done = new Promise<void>((r) => (closed = r));
		const socket = await Bun.connect({
			hostname: '127.0.0.1',
			port,
			socket: {
				data(_s, data) {
					// Bajty statusu (ENQ/DLE) są dla strumienia „poza sekwencją”, sekwencje — sekwencjami.
					for (const i of stream.push(data)) {
						if (i.kind === 'garbage') for (const b of i.raw) got.push(`0x${b.toString(16)}`);
						if (i.kind === 'seq') got.push(show(Uint8Array.from([ESC, 0x50, ...i.body, ESC, 0x5c])));
					}
				},
				close() {
					closed();
				}
			}
		});
		const wait = async (n: number, ms = 3000) => {
			const end = Date.now() + ms;
			while (got.length < n && Date.now() < end) await Bun.sleep(5);
			return got.length >= n;
		};
		return { socket, got, done, wait };
	}

	test('zatwierdzone, połączenie zerwane — po ponownym połączeniu ENQ, ?l, DLE2 i #s 50 mówią prawdę', async () => {
		const emu = startThermal({ host: '127.0.0.1', port: 0 });
		try {
			const a = await connect(emu.port);
			a.socket.write(Uint8Array.from([...sq('3#e'), ...sq('#s', false)]));
			expect(await a.wait(2)).toBe(true);
			const before = a.got[1].split('/')[7]; // „Ilość paragonów” przed sprzedażą
			expect(before).toBe('0');
			emu.printer.setFaults({ dropAfterCommit: true });
			// Sekwencja w dwóch kawałkach i dwie sklejone w jednym zapisie.
			const h = sq('0$h');
			a.socket.write(h.slice(0, 3));
			await Bun.sleep(20);
			a.socket.write(Uint8Array.from([...h.slice(3), ...sq('1$lMleko|1|C/2.45/2.45/')]));
			expect(await a.wait(4)).toBe(true);
			a.socket.write(sq('1;0$e|0/2.45/'));
			await a.done;
			expect(a.got).toHaveLength(4); // brak #Z po $e
			emu.printer.setFaults({ dropAfterCommit: false });

			const b = await connect(emu.port);
			b.socket.write(Uint8Array.of(ENQ));
			expect(await b.wait(1)).toBe(true);
			expect(b.got[0]).toBe('0x6d'); // TRF=1, PAR=0, CMD=1
			b.socket.write(Uint8Array.from([...sq('0;0?l'), DLE2, ...sq('50#s', false)]));
			expect(await b.wait(4)).toBe(true);
			// DLE2 jest asynchroniczny, więc jego odpowiedź może wyprzedzić ?l.
			expect(b.got.some((r) => r.startsWith('0?l2/0/1/'))).toBe(true); // stan 2 = zamknięty, paragon nr 1 = before + 1
			expect(b.got.some((r) => r.startsWith('@s0;1;1;'))).toBe(true);
			expect(b.got.some((r) => r.startsWith('50#X1/0/'))).toBe(true);
			b.socket.end();
		} finally {
			emu.stop();
		}
	});

	test('opóźnienie: odpowiedź później, następne rozkazy czekają; DLE odpowiada od razu', async () => {
		const emu = startThermal({ host: '127.0.0.1', port: 0 });
		try {
			emu.printer.setFaults({ delaySeconds: 0.3 });
			const c = await connect(emu.port);
			const t0 = Date.now();
			c.socket.write(Uint8Array.from([...sq('#n', false), ...sq('#n', false)]));
			expect(await c.wait(1)).toBe(true);
			expect(Date.now() - t0).toBeGreaterThanOrEqual(280);
			expect(await c.wait(2)).toBe(true);
			expect(Date.now() - t0).toBeGreaterThanOrEqual(580);
			c.socket.end();
		} finally {
			emu.stop();
		}
	});

	test('strona: przełącznik drukarek, osobny stan, klawisz OK przez POST, Origin i Host sprawdzane', async () => {
		const thermal = startThermal({ host: '127.0.0.1', port: 0 });
		const other = new Printer();
		Object.defineProperty(other, 'id', { value: 'second' });
		const web = startWeb({ host: '127.0.0.1', port: 0, lan: false, devices: [thermal.printer, other] });
		try {
			const base = `http://127.0.0.1:${web.port}`;
			expect(((await (await fetch(base + '/api/devices')).json()) as { id: string }[]).map((d: { id: string }) => d.id)).toEqual(['thermal', 'second']);
			const post = (path: string, body: unknown, origin = base) =>
				fetch(base + path, { method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify(body) });
			expect((await post('/api/thermal/settings', { noPaper: true })).status).toBe(200);
			expect(thermal.printer.faults.noPaper).toBe(true);
			expect(other.faults.noPaper).toBe(false);
			expect((await post('/api/thermal/settings', { noPaper: false }, 'http://evil.example')).status).toBe(403);
			expect((await post('/api/thermal/settings', { noPaper: 'tak' })).status).toBe(400);
			expect((await post('/api/thermal/key', { key: 'OK' })).status).toBe(400); // brak komunikatu
			thermal.printer.prompt = { kind: 'error', text: 'BŁĄD', keys: ['OK'] };
			expect((await post('/api/thermal/key', { key: 'OK' })).status).toBe(200);
			expect(thermal.printer.prompt).toBeNull();
			const state = (await (await fetch(base + '/api/state?device=thermal')).json()) as { keys: string[] };
			expect(state.keys).toEqual(['OK', 'TAK', 'NIE']);
			expect((await fetch(base + '/api/state?device=nope')).status).toBe(404);
			expect((await fetch(base + '/api/state', { headers: { host: 'evil.example' } })).status).toBe(421);
		} finally {
			thermal.stop();
			web.stop(true);
		}
	});
});
