// Testy e-paragonu w emulatorze ELZAB (LCD, LOR z polami Z i Y, YSS, YJR, dER). Źródła — własne opisy:
// elzab-stx-drukarki.pdf (ed. 0.37): LOR s. 57–58, LCD s. 86–87, dER s. 87, YJR s. 88, YSS s. 141,
// typy i długości danych klienta s. 42–43; błędy: elzab-stx-bledy-drukarki.pdf s. 3 (466), s. 5 (721, 11502).
// Ramki w stałych `F` są liczone niezależnie od emulatora (CRC-16/ARC, wartość kontrolna „123456789” = BB3D)
// i sprawdzane co do bajta. Decyzje, których dokument nie rozstrzyga, to „wybór” w src/elzab/printer.ts
// (edocPlan) i docs/elzab.md.
import { describe, expect, test } from 'bun:test';
import { startWeb } from '../core/web.ts';
import { ElzabStream, buildFrame, crc16 } from './protocol.ts';
import { Printer, Session } from './printer.ts';
import { startElzab } from './server.ts';

const latin = (s: string) => Uint8Array.from([...s].map((c) => c.charCodeAt(0)));
const text = (b: Uint8Array) => String.fromCharCode(...b);
const sep = (s: string) => s.replaceAll('|', '\x1d').replaceAll('^', '\x1e');
const show = (s: string) => s.replaceAll('\x1d', '|').replaceAll('\x1e', '^');

/** Ramki wyliczone poza emulatorem: STX nagłówek FS dane CRC ETX; odpowiedź ma nagłówek `id GS SA GS 1 GS 1 GS NDT`. */
const F = {
	yssReq1: '\x021\x1cYSS\x1dA11AE7\x03',
	yssRep1: '\x021\x1dSA\x1d1\x1d1\x1dNDT\x1c\x1dA1\x1dBeReceipt\x1dC102FE\x03',
	yssRep0: '\x021\x1dSA\x1d1\x1d1\x1dNDT\x1c\x1dA1\x1dBeReceipt\x1dC0C23F\x03',
	lcdReq: '\x022\x1cLCD\x1dAA2\x1eBjan@example.invalid\x1eC18060\x03',
	emptyRep2: '\x022\x1dSA\x1d1\x1d1\x1dNDT\x1c542D\x03',
	lcdBadReq: '\x023\x1cLCD\x1dAA7\x1eBx\x1eC03FD9\x03',
	lcdBadRep: '\x023\x1dSA\x1d1\x1d1\x1dNDT\x1c12\x1dAAD0FE\x03',
	lorReq: '\x024\x1cLOR\x1dZ12EFF\x03',
	litReq: '\x025\x1cLIT\x1dGAMleko\x1eBA\x1eC1\x1eD3,49\x1eE3,491D2E\x03',
	lclReq: '\x026\x1cLCL\x1dRA3,498624\x03',
	yjrReq: '\x027\x1cYJR\x1dA3B26\x03',
	yjrRep1: '\x027\x1dSA\x1d1\x1d1\x1dNDT\x1c\x1dAA1\x1eB1125D\x03',
	yjrRep0: '\x027\x1dSA\x1d1\x1d1\x1dNDT\x1c\x1dAA0\x1eB02E9D\x03'
};

/**
 * [variants] — wybory emulatora w domyślnym wariancie gorszym dla sterownika (YJR po jednym odczycie i serwer
 * przyjmujący wszystkie paragony). Testy poniżej opisują zachowanie drukarki w wariancie najprostszym (`best`, domyślny
 * w tym pliku); wariant gorszy ma osobne testy z `harness('worst')`.
 */
function harness(variants: 'best' | 'worst' = 'best') {
	const p = new Printer(() => new Date(2026, 11, 17, 10, 30));
	p.sleep = async () => {};
	if (variants === 'best') p.setFaults({ edocServerAcceptsAll: false, edocYjrLagReads: 0 });
	const session = new Session(1);
	const stream = new ElzabStream();
	let id = 100;
	/** Surowa ramka → surowe bajty odpowiedzi (jako napis latin1). */
	const raw = async (frame: string) => {
		const outs = await Promise.all(stream.push(latin(frame)).map((i) => p.submit(i, session)));
		return outs.flatMap((o) => o.replies).map(text).join('');
	};
	/** Rozkaz zapisany z `|` = GS i `^` = RS → blok danych odpowiedzi (jak w pozostałych testach ELZAB). */
	const cmd = async (data: string) => {
		const out = await raw(text(buildFrame(String(++id), latin(sep(data)))));
		if (!out) return null;
		const body = out.slice(out.indexOf('\x1c') + 1, -5); // bez CRC (4 znaki hex) i ETX
		return show(body);
	};
	return { p, raw, cmd };
}
type H = ReturnType<typeof harness>;

const MILK = 'LIT|GAMleko^BA^C1^D3,49^E3,49';
const email = 'LCD|AA2^Bjan@example.invalid^C1';

/** Paragon z danymi klienta ustawionymi wcześniej; `open` — pola LOR, np. `|Z1`. */
async function sale(h: H, open = 'LOR') {
	expect(await h.cmd(open)).toBe('');
	expect(await h.cmd(MILK)).toBe('');
	return h.cmd('LCL|RA3,49');
}
const receipts = (h: H) => h.p.tape.filter((d) => d.kind === 'receipt');
const edocs = (h: H) => h.p.tape.filter((d) => d.kind === 'edoc');

describe('ramki co do bajta (s. 86–88, 141)', () => {
	test('CRC kontrolne: „123456789” = BB3D; stałe ramki zgadzają się z buildFrame', () => {
		expect(crc16([...'123456789'].map((c) => c.charCodeAt(0)))).toBe(0xbb3d);
		expect(text(buildFrame('1', latin('YSS\x1dA1')))).toBe(F.yssReq1);
		expect(text(buildFrame('7', latin('YJR\x1dA')))).toBe(F.yjrReq);
	});

	test('s. 141: YSS 1 → eReceipt, stan 1; przy wyłączonej usłudze stan 0 (bajty)', async () => {
		const h = harness();
		expect(await h.raw(F.yssReq1)).toBe(F.yssRep1);
		h.p.setFaults({ edocServiceOff: true });
		expect(await h.raw(F.yssReq1)).toBe(F.yssRep0);
	});

	test('s. 141: YSS 2 → extendedQR zawsze 0 (wybór), numer spoza 1–2 → błąd 12', async () => {
		const h = harness();
		expect(await h.cmd('YSS|A2')).toBe('|A2|BextendedQR|C0');
		expect(await h.cmd('YSS|A3')).toBe('12|A');
		expect(await h.cmd('YSS')).toBe('2|A');
	});

	test('s. 86–87: LCD — przyjęcie i odmowa typu spoza 1–6 (bajty)', async () => {
		const h = harness();
		expect(await h.raw(F.lcdBadReq)).toBe(F.lcdBadRep);
		expect(h.p.customer.size).toBe(0);
		expect(await h.raw(F.lcdReq)).toBe(F.emptyRep2);
		expect([...h.p.customer]).toEqual([[2, { value: 'jan@example.invalid', print: true }]]);
	});

	test('s. 88: YJR bez przesłanych paragonów — zera (bajty); po e-paragonie z Z=1 — numer 1, doba 1 (bajty)', async () => {
		const h = harness();
		expect(await h.raw(F.yjrReq)).toBe(F.yjrRep0);
		await h.raw(F.lcdReq);
		await h.raw(F.lorReq);
		await h.raw(F.litReq);
		await h.raw(F.lclReq);
		expect(await h.raw(F.yjrReq)).toBe(F.yjrRep1);
	});
});

describe('LCD — dane klienta (s. 42–43, 86–87)', () => {
	test('typy 1–6 i długości: telefon do 20 znaków, reszta do 200; ponowny typ nadpisuje; pusta wartość kasuje', async () => {
		const h = harness();
		expect(await h.cmd(`LCD|AA1^B${'1'.repeat(20)}^C0`)).toBe('');
		expect(await h.cmd(`LCD|AA1^B${'1'.repeat(21)}^C0`)).toBe('6|AB');
		expect(await h.cmd(`LCD|AA6^B${'x'.repeat(200)}^C0`)).toBe('');
		expect(await h.cmd(`LCD|AA6^B${'x'.repeat(201)}^C0`)).toBe('6|AB');
		expect(await h.cmd('LCD|AA2^Ba@b^C1')).toBe('');
		expect(await h.cmd('LCD|AA2^Bc@d^C0')).toBe('');
		expect(h.p.customer.get(2)).toEqual({ value: 'c@d', print: false });
		expect(await h.cmd('LCD|AA2^B^C0')).toBe('');
		expect(h.p.customer.has(2)).toBe(false);
		expect([...h.p.customer.keys()]).toEqual([1, 6]);
	});

	test('wiele danych w jednej ramce; błąd jednej odrzuca całość (wybór); brakujące pole B/C i nieznane pole', async () => {
		const h = harness();
		expect(await h.cmd('LCD|AA1^B500100200^C0|AA3^Bkod-1^C1')).toBe('');
		expect([...h.p.customer.keys()]).toEqual([1, 3]);
		expect(await h.cmd('LCD|AA4^Bx^C1|AA9^Bx^C1')).toBe('12|AA');
		expect([...h.p.customer.keys()]).toEqual([1, 3]);
		expect(await h.cmd('LCD|AA5^C1')).toBe('2|AB');
		expect(await h.cmd('LCD|AA5^Bx')).toBe('2|AC');
		expect(await h.cmd('LCD|AA5^Bx^C2')).toBe('9|AC');
		expect(await h.cmd('LCD|AA5^Bx^C1^D1')).toBe('3|AD');
		expect(await h.cmd('LCD|BA5')).toBe('3|B');
		expect(await h.cmd('LCD')).toBe('2|A');
	});

	test('wybór: dane klienta trwają po zamknięciu i po anulowaniu paragonu (kolejny klient dostałby cudzy e-paragon)', async () => {
		const h = harness();
		await h.cmd(email);
		expect(await sale(h)).toBe('');
		expect(h.p.customer.has(2)).toBe(true);
		expect(await h.cmd('LOR')).toBe('');
		expect(await h.cmd('LCL|RB')).toBe('');
		expect(h.p.customer.has(2)).toBe(true);
		await h.cmd('LCD|AA2^B^C0'); // dopiero jawne skasowanie
		expect(await sale(h)).toBe('');
		expect(edocs(h)).toHaveLength(1);
	});

	test('wybór: dane można wprowadzić też przy otwartym paragonie (s. 86)', async () => {
		const h = harness();
		await h.cmd('LOR');
		await h.cmd(MILK);
		await h.cmd(email);
		expect(await h.cmd('LCL|RA3,49')).toBe('');
		expect(await h.cmd('YJR|A')).toBe('|AA1^B1');
	});
});

describe('LOR — pola Z i Y (s. 57–58)', () => {
	test('Z i Y przyjęte; wartość spoza zapisu bitowego → błąd 9; pola powtórzone → 4; nieznane pole → 3', async () => {
		const h = harness();
		expect(await h.cmd('LOR|Z1|Y1')).toBe('');
		expect(await h.cmd('LCL|RB')).toBe('');
		expect(await h.cmd('LOR|Zx')).toBe('9|Z');
		expect(await h.cmd('LOR|Z0|Z1')).toBe('4|Z');
		expect(await h.cmd('LOR|Q1')).toBe('3|Q');
	});

	test('s. 57–58: bez Z — papier i e-dokument; zwykły paragon bez danych klienta nie zostawia wpisu edoc', async () => {
		const h = harness();
		expect(await sale(h)).toBe('');
		expect(receipts(h)).toHaveLength(1);
		expect(edocs(h)).toHaveLength(0);
		expect(await h.cmd('YJR|A')).toBe('|AA0^B0');
	});

	test('s. 57–58, 88: dane klienta bez Z — papier TAK, wysłany, YJR = (1, 1); dane z bitem druku na końcu paragonu', async () => {
		const h = harness();
		await h.cmd('LCD|AA1^B500100200^C1|AA2^Ba@b.invalid^C0');
		expect(await sale(h)).toBe('');
		const doc = receipts(h)[0];
		expect(doc.lines).toContain('DANE KLIENTA TELEFON 500100200');
		expect(doc.lines.some((l) => l.includes('DANE KLIENTA EMAIL'))).toBe(false); // bit druku 0
		expect(await h.cmd('YJR|A')).toBe('|AA1^B1');
		const e = edocs(h)[0];
		expect(e.lines.find((l) => l.startsWith('Papier'))).toContain('TAK');
		expect(e.lines.find((l) => l.startsWith('Stan wysyłki'))).toMatch(/ WYSŁANY$/);
		expect(e.lines).toContain('Dane klienta (LCD): 1:500100200, 2:a@b.invalid');
	});

	test('s. 57–58: Z=1 — papier nie wychodzi, liczniki i numer SER jak przy zwykłym paragonie, treść na taśmie e-dokumentu', async () => {
		const h = harness();
		await h.cmd(email);
		expect(await sale(h, 'LOR|Z1')).toBe('');
		expect(receipts(h)).toHaveLength(0);
		expect(h.p.totals.receipts).toBe(1);
		expect(await h.cmd('SER')).toBe('|J1');
		expect(h.p.printNo).toBe(0);
		const e = edocs(h)[0];
		expect(e.lines.find((l) => l.startsWith('Papier'))).toContain('NIE (tylko elektroniczny)');
		expect(e.lines.some((l) => l.includes('Mleko'))).toBe(true);
		expect(await h.cmd('YJR|A')).toBe('|AA1^B1');
	});

	test('wybór: Z=1 bez danych klienta — nie wysłany, YJR bez zmian, papieru brak (sterownik nie może na tym polegać)', async () => {
		const h = harness();
		expect(await sale(h, 'LOR|Z1')).toBe('');
		expect(receipts(h)).toHaveLength(0);
		expect(await h.cmd('YJR|A')).toBe('|AA0^B0');
		expect(edocs(h)[0].lines.find((l) => l.startsWith('Stan wysyłki'))).toMatch(/NIE WYSŁANY$/);
		expect(edocs(h)[0].lines).toContain('Powód: brak danych klienta');
	});

	test('s. 87–88: po raporcie dobowym numer paragonu liczy się od 1, a YJR wskazuje dobę 2', async () => {
		const h = harness();
		await h.cmd(email);
		await sale(h, 'LOR|Z1');
		expect(await h.cmd('RRP|I1|J1')).toBe('');
		await sale(h, 'LOR|Z1');
		expect(await h.cmd('YJR|A')).toBe('|AA1^B2');
	});
});

describe('awarie e-paragonu na przełącznikach, domyślnie wyłączone (po włączeniu wybór: wariant najgorszy dla sterownika)', () => {
	const faults = ['edocServiceOff', 'edocServerDown', 'edocBadId'] as const;
	for (const fault of faults) {
		test(`${fault}: LCL przechodzi, YJR bez zmian, Z=1 — brak papieru i brak wysyłki; bez Z — papier TAK`, async () => {
			const h = harness();
			h.p.setFaults({ [fault]: true });
			await h.cmd(email);
			expect(await sale(h, 'LOR|Z1')).toBe(''); // przyjęcie LCL niczego nie dowodzi
			expect(receipts(h)).toHaveLength(0);
			expect(await h.cmd('YJR|A')).toBe('|AA0^B0');
			expect(edocs(h)[0].lines.find((l) => l.startsWith('Stan wysyłki'))).toMatch(/NIE WYSŁANY$/);
			expect(await sale(h)).toBe('');
			expect(receipts(h)).toHaveLength(1);
			expect(await h.cmd('YJR|A')).toBe('|AA0^B0');
			expect(h.p.totals.receipts).toBe(2);
		});
	}

	test('usługa wyłączona: YSS stan 0, LCD i LOR z Z nadal przyjęte (dokument nie podaje odmowy), brak linku QR', async () => {
		const h = harness();
		h.p.setFaults({ edocServiceOff: true });
		expect(await h.cmd('YSS|A1')).toBe('|A1|BeReceipt|C0');
		await h.cmd(email);
		expect(await sale(h, 'LOR|Y1')).toBe('');
		expect(await h.cmd('dER')).toBe('466');
		expect(edocs(h)[0].lines).toContain('Powód: usługa wyłączona');
	});

	test('brak papieru: paragon z Z=1 dalej jest anulowany błędem 710 (online s. 1) i nie powstaje e-dokument', async () => {
		const h = harness();
		await h.cmd(email);
		h.p.setFaults({ noPaper: true });
		await h.cmd('LOR|Z1');
		expect(await h.cmd(MILK)).toBe('710');
		expect(edocs(h)).toHaveLength(0);
		expect(await h.cmd('YJR|A')).toBe('|AA0^B0');
		expect(h.p.totals.receipts).toBe(0);
	});

	test('zerwanie po zamknięciu: e-dokument wysłany, a odpowiedź nie dotarła — YJR po ponownym połączeniu mówi prawdę', async () => {
		const h = harness();
		await h.cmd(email);
		await h.cmd('LOR|Z1');
		await h.cmd(MILK);
		h.p.setFaults({ dropAfterCommit: true });
		expect(await h.cmd('LCL|RA3,49')).toBeNull();
		h.p.setFaults({ dropAfterCommit: false });
		expect(await h.cmd('YJR|A')).toBe('|AA1^B1');
		expect(edocs(h)).toHaveLength(1);
	});
});

describe('kod QR z linkiem (LOR Y, dER, s. 57–58, 87)', () => {
	test('Y=1: kod QR na papierze, dER bez pól i z numerem paragonu i doby zwraca ten sam link', async () => {
		const h = harness();
		await h.cmd(email);
		await sale(h, 'LOR|Y1');
		const doc = receipts(h)[0];
		const link = doc.lines.find((l) => l.startsWith('https://'));
		expect(link).toMatch(/^https:\/\/ereceipt\.emulator\.invalid\/r\/1-1$/);
		expect(await h.cmd('dER')).toBe(`|A${link}`);
		expect(await h.cmd('dER|A1|B1')).toBe(`|A${link}`);
	});

	test('wybór: bez Y albo z Z=1 (nic nie wydrukowano) link nie istnieje — błąd 466; zły numer — 466; jedno z pól — 2', async () => {
		const h = harness();
		await h.cmd(email);
		await sale(h);
		expect(await h.cmd('dER')).toBe('466');
		await sale(h, 'LOR|Z1|Y1');
		expect(await h.cmd('dER')).toBe('466');
		expect(await h.cmd('dER|A9|B9')).toBe('466');
		expect(await h.cmd('dER|A1')).toBe('2|B');
		expect(await h.cmd('dER|B1')).toBe('2|A');
	});

	test('wybór: serwer nieosiągalny nie blokuje linku (link powstaje przy włączonej usłudze)', async () => {
		const h = harness();
		h.p.setFaults({ edocServerDown: true });
		await h.cmd(email);
		await sale(h, 'LOR|Y1');
		expect((await h.cmd('dER'))?.startsWith('|Ahttps://ereceipt.emulator.invalid/')).toBe(true);
		expect(await h.cmd('YJR|A')).toBe('|AA0^B0');
	});
});

describe('poza zakresem symulatora i pozostałe', () => {
	test('dJR (s. 87), LQR i inne rozkazy z dokumentu, których symulator nie emuluje — błąd 1 (nieznany rozkaz)', async () => {
		const h = harness();
		expect(await h.cmd('dJR|A1^B1^C1')).toBe('1|dJR');
		expect(await h.cmd('LQR')).toBe('1|LQR');
	});

	test('YJR: pole A wymagane i bez wartości', async () => {
		const h = harness();
		expect(await h.cmd('YJR')).toBe('2|A');
		expect(await h.cmd('YJR|Ax')).toBe('6|A');
	});

	test('reset drukarki czyści dane klienta, YJR i linki; awarie e-paragonu zostają', async () => {
		const h = harness();
		h.p.setFaults({ edocServerDown: true });
		await h.cmd(email);
		await sale(h, 'LOR|Y1');
		h.p.reset();
		expect([h.p.customer.size, h.p.delivered, h.p.qrLinks.size, h.p.lastQr]).toEqual([0, null, 0, null]);
		expect(h.p.faults.edocServerDown).toBe(true);
	});

	test('strona: trzy przełączniki awarii e-paragonu, bez akcji ponowienia; ustawienia przez POST', async () => {
		const emu = startElzab({ host: '127.0.0.1', port: 0 });
		const web = startWeb({ host: '127.0.0.1', port: 0, lan: false, devices: [emu.printer] });
		try {
			const base = `http://127.0.0.1:${web.port}`;
			const state = (await (await fetch(`${base}/api/state?device=elzab`)).json()) as { controls: { key: string }[] };
			const keys = state.controls.map((c) => c.key);
			expect(keys).toEqual(expect.arrayContaining(['edocServiceOff', 'edocServerDown', 'edocBadId']));
			expect(keys).not.toContain('edocRetry');
			const post = (body: object) => fetch(`${base}/api/elzab/settings`, { method: 'POST', headers: { 'content-type': 'application/json', origin: base }, body: JSON.stringify(body) });
			expect((await post({ edocServerDown: true })).status).toBe(200);
			expect(emu.printer.faults.edocServerDown).toBe(true);
			expect((await post({ edocBadId: 'tak' })).status).toBe(400);
		} finally {
			emu.stop();
			web.stop(true);
		}
	});
});

describe('warianty gorsze dla sterownika (s. 88 milczy o terminie i zakresie YJR)', () => {
	test('domyślnie YJR zmienia się dopiero po pierwszym odczycie: pierwszy zwraca stary stan, drugi nowy', async () => {
		const h = harness('worst');
		await h.cmd(email);
		expect(await sale(h)).toBe('');
		expect(await h.cmd('YJR|A')).toBe('|AA0^B0');
		expect(await h.cmd('YJR|A')).toBe('|AA1^B1');
		expect(await h.cmd('YJR|A')).toBe('|AA1^B1');
	});

	test('edocYjrLagReads = 3: trzy odczyty ze starym stanem; kolejny paragon ujawnia poprzednie przesunięcie od razu', async () => {
		const h = harness('worst');
		h.p.setFaults({ edocYjrLagReads: 3 });
		await h.cmd(email);
		await sale(h);
		expect([await h.cmd('YJR|A'), await h.cmd('YJR|A'), await h.cmd('YJR|A')]).toEqual(['|AA0^B0', '|AA0^B0', '|AA0^B0']);
		expect(await h.cmd('YJR|A')).toBe('|AA1^B1');
		await sale(h);
		await sale(h);
		// drugi paragon ujawnił pierwszy (nr 2), trzeci czeka na własne odczyty
		expect(await h.cmd('YJR|A')).toBe('|AA2^B1');
	});

	test('edocYjrLagReads = 0 przywraca przesunięcie natychmiast przy LCL', async () => {
		const h = harness('worst');
		h.p.setFaults({ edocYjrLagReads: 0 });
		await h.cmd(email);
		await sale(h);
		expect(await h.cmd('YJR|A')).toBe('|AA1^B1');
	});

	test('edocYjrLagReads poza 0–10 albo ułamek: odmowa ustawienia, stan bez zmian', () => {
		const h = harness('worst');
		for (const bad of [-1, 11, 1.5]) expect(() => h.p.setFaults({ edocYjrLagReads: bad })).toThrow(/YJR/);
		expect(h.p.faults.edocYjrLagReads).toBe(1);
	});

	test('serwer przyjmuje wszystkie paragony: zwykły paragon bez danych klienta też przesuwa YJR, a na taśmie e-dokumentów nic', async () => {
		const h = harness('worst');
		h.p.setFaults({ edocYjrLagReads: 0 });
		expect(await sale(h)).toBe('');
		expect(await h.cmd('YJR|A')).toBe('|AA1^B1');
		expect(edocs(h)).toHaveLength(0);
		expect(receipts(h)).toHaveLength(1);
	});

	test('serwer przyjmuje wszystkie paragony: Z=1 bez danych klienta jest „wysłany”, papieru brak, powód to brak adresata w taśmie', async () => {
		const h = harness('worst');
		h.p.setFaults({ edocYjrLagReads: 0 });
		expect(await sale(h, 'LOR|Z1')).toBe('');
		expect(receipts(h)).toHaveLength(0);
		expect(await h.cmd('YJR|A')).toBe('|AA1^B1');
		expect(edocs(h)[0].lines).toContain('Powód: YJR zaktualizowany bez danych klienta (serwer przyjmuje wszystkie paragony)');
	});

	test('serwer przyjmuje wszystkie paragony, ale awaria serwera blokuje także zwykły paragon', async () => {
		const h = harness('worst');
		h.p.setFaults({ edocYjrLagReads: 0, edocServerDown: true });
		await sale(h);
		expect(await h.cmd('YJR|A')).toBe('|AA0^B0');
	});

	test('serwer przyjmuje tylko paragony z danymi klienta (przełącznik wyłączony): zwykły paragon nie przesuwa YJR', async () => {
		const h = harness('best');
		await sale(h);
		expect(await h.cmd('YJR|A')).toBe('|AA0^B0');
	});
});
