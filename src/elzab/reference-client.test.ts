// Klient referencyjny ElzabSTX przez prawdziwe gniazdo TCP emulatora. Scenariusze S1–S11 z audytu
// docs/zgodnosc-elzab.md §4: żaden nie może dać drugiego paragonu ani fałszywego sukcesu.
// Bajty ramek porównywane z macierzą (§6), policzone przez audytora niezależnie od repo.
import { describe, expect, test } from 'bun:test';
import type { Faults, Printer } from './printer.ts';
import { ElzabClient, encodeCommand, tcp, type Receipt } from './reference-client.ts';
import { startElzab } from './server.ts';

const hex = (b: Uint8Array) => [...b].map((x) => x.toString(16).toUpperCase().padStart(2, '0')).join(' ');

const RECEIPT: Receipt = {
	lines: [
		{ name: 'Karnet open', rate: 'A', vat: '23,00', qty: '1', price: 15000 },
		{ name: 'Woda', rate: 'B', vat: '8,00', qty: '2', price: 250 }
	],
	payments: [{ kind: 2, name: 'KARTA', amount: 15500 }]
};

async function rig(faults: Partial<Faults & { codePage: string }> = {}) {
	const emu = startElzab({ host: '127.0.0.1', port: 0 });
	const p: Printer = emu.printer;
	p.setFaults(faults);
	const client = new ElzabClient(tcp('127.0.0.1', emu.port), { timeoutMs: 400, commitTimeoutMs: 400, busyRetries: 2, busyWaitMs: 20, firstId: 100 });
	return {
		p,
		client,
		receipts: () => p.tape.filter((d) => d.kind === 'receipt').length,
		[Symbol.dispose]() {
			client.close();
			emu.stop();
		}
	};
}

describe('ramki klienta = bajty z macierzy zgodności (§6)', () => {
	test('p. s. 5–8: nagłówek = command_id, FS, CRC-16/ARC z FS, cztery znaki hex', () => {
		const cases: [number, string, string][] = [
			[1, 'SER', '02 31 1C 53 45 52 32 38 33 39 03'],
			[2, 'ySR\x1dR2', '02 32 1C 79 53 52 1D 52 32 41 32 45 43 03'],
			[4, 'LPC', '02 34 1C 4C 50 43 37 32 30 41 03'],
			[5, 'XHR\x1dw', '02 35 1C 58 48 52 1D 77 39 35 42 39 03'],
			[6, 'YiR\x1dA1', '02 36 1C 59 69 52 1D 41 31 30 35 37 46 03'],
			[7, 'SQR\x1dA6', '02 37 1C 53 51 52 1D 41 36 36 34 35 45 03'],
			[10, 'LNP\x1dOA5260250995', '02 31 30 1C 4C 4E 50 1D 4F 41 35 32 36 30 32 35 30 39 39 35 38 34 31 44 03'],
			[13, 'LBP\x1dKA1\x1eBKARTA\x1eC154,00\x1eX2', '02 31 33 1C 4C 42 50 1D 4B 41 31 1E 42 4B 41 52 54 41 1E 43 31 35 34 2C 30 30 1E 58 32 39 42 32 35 03'],
			[14, 'LCL\x1dRA154,00', '02 31 34 1C 4C 43 4C 1D 52 41 31 35 34 2C 30 30 38 34 37 31 03'],
			[15, 'LCL\x1dRB', '02 31 35 1C 4C 43 4C 1D 52 42 37 46 33 37 03'],
			[18, 'SAR\x1dC1', '02 31 38 1C 53 41 52 1D 43 31 44 34 43 36 03']
		];
		for (const [id, data, bytes] of cases) expect(hex(encodeCommand(id, data, 'cp1250'))).toBe(bytes);
	});
});

describe('kontrola przed płatnością — same odczyty', () => {
	test('drukarka gotowa: paragon wychodzi, SER = 1, jeden wydruk', async () => {
		using r = await rig();
		expect(await r.client.check(RECEIPT)).toEqual({ ok: true });
		expect(await r.client.print(RECEIPT)).toEqual({ result: 'printed', receiptNo: 1, day: 1 });
		expect(r.receipts()).toBe(1);
		expect(r.p.totals.receipts).toBe(1);
	});

	test('s. 34, 8: limit nazwy z XHR n C (64), nie stałe minimum 42 — nazwa 50 znaków przechodzi', async () => {
		using r = await rig();
		const name = 'N'.repeat(50);
		expect((await r.client.print({ ...RECEIPT, lines: [{ ...RECEIPT.lines[0], name, price: 15500 }] })).result).toBe('printed');
	});

	test('s. 51, 113: strona kodowa z XHR w — polskie znaki w CP852; s. 73: NIP nabywcy na paragonie', async () => {
		using r = await rig({ codePage: 'cp852' });
		const out = await r.client.print({ ...RECEIPT, lines: [{ name: 'Żółw', rate: 'A', vat: '23,00', qty: '1', price: 15500 }], nip: '526-025-09-95' });
		expect(out.result).toBe('printed');
		const lines = r.p.tape.at(-1)!.lines.join('\n');
		expect(lines).toContain('Żółw');
		expect(lines).toContain('526-025-09-95');
	});

	const refused: [string, Partial<Faults>, Receipt, string][] = [
		['S10 s. 162: tryb szkoleniowy', { training: true }, RECEIPT, 'tryb szkoleniowy'],
		['s. 155: szyfrowanie włączone', { encryption: true }, RECEIPT, 'serwer STX bez szyfrowania'],
		['s. 155: socket w trybie klienta', { clientMode: true }, RECEIPT, 'serwer STX bez szyfrowania'],
		['s. 163: brak papieru', { noPaper: true }, RECEIPT, 'brak papieru'],
		['S9 p. s. 9: drukarka zajęta (SL)', { busy: true }, RECEIPT, 'nie odpowiada na ySR'],
		['s. 8, 34: nazwa dłuższa niż XHR n C', {}, { ...RECEIPT, lines: [{ ...RECEIPT.lines[0], name: 'X'.repeat(65) }] }, 'nazwa'],
		['s. 102: stawka w drukarce inna niż w kartotece', {}, { ...RECEIPT, lines: [{ ...RECEIPT.lines[0], vat: '22,00' }] }, 'stawka A'],
		['s. 102, 11: stawka nieużywana', {}, { ...RECEIPT, lines: [{ ...RECEIPT.lines[0], rate: 'E', vat: '?' }] }, 'stawka E'],
		['płatności nie bilansują się', {}, { ...RECEIPT, payments: [{ kind: 2, name: 'KARTA', amount: 100 }] }, 'płatności']
	];
	for (const [name, faults, receipt, reason] of refused) {
		test(`odmowa przed płatnością: ${name} — nic nie wysłane do paragonu`, async () => {
			using r = await rig(faults);
			const out = await r.client.print(receipt);
			expect(out.result).toBe('not_printed');
			expect(out.result === 'not_printed' && out.reason).toContain(reason);
			expect(r.p.tape).toHaveLength(0);
			expect(r.p.tx).toBeNull();
			expect(r.p.journal.some((e) => e.kind === 'rx' && e.text.includes('LOR'))).toBe(false);
		});
	}
});

describe('scenariusze S1–S11 audytu: bez drugiego paragonu i bez fałszywego sukcesu', () => {
	test('S1: LCL kończy się po odczycie ySR z nowego połączenia; LCL|RB dostaje 449 — paragon wyszedł raz', async () => {
		using r = await rig({ lateCommit: true });
		expect(await r.client.print(RECEIPT)).toEqual({ result: 'printed', receiptNo: 1, day: 1 });
		expect(r.receipts()).toBe(1);
		expect(r.client.log.some((l) => l.includes('LCL|RB: błąd 449'))).toBe(true);
	});

	test('S2: pierwszy paragon doby, odpowiedź zgubiona, raport dobowy z menu — SER = 0 = N, ale doba inna → ręcznie', async () => {
		using r = await rig({ dropAfterCommit: true, dailyAfterCommit: true });
		const out = await r.client.print(RECEIPT);
		expect(out.result).toBe('manual');
		expect(out.result === 'manual' && out.reason).toContain('zmiana doby 1 → 2');
		expect(r.receipts()).toBe(1);
	});

	test('S2: odpowiedź bez błędu, ale doba zmieniona przed odczytem — ręcznie, nie „wyszedł” na ślepo', async () => {
		using r = await rig({ dailyAfterCommit: true });
		expect((await r.client.print(RECEIPT)).result).toBe('manual');
	});

	test('S3: nasz LCL → 710 (anulowany), potem cudzy paragon na tę samą kwotę — ręcznie, nie fałszywy sukces', async () => {
		using r = await rig({ paperOutOn: 'LCL', foreignReceipt: true });
		const out = await r.client.print(RECEIPT);
		expect(out.result).toBe('manual');
		expect(out.result === 'manual' && out.reason).toContain('anulowane +1');
		expect(r.receipts()).toBe(1); // tylko cudzy
		expect(r.p.totals.cancelledCount).toBe(1);
	});

	test('S4: anulowany paragon zajmuje numer (SER N + 1, bit 74 = 0) — ręcznie', async () => {
		using r = await rig({ paperOutOn: 'LCL', cancelTakesNumber: true });
		const out = await r.client.print(RECEIPT);
		expect(out.result).toBe('manual');
		expect(r.receipts()).toBe(0);
	});

	test('S5: papier kończy się w trakcie wydruku zamkniętego paragonu (711, zestaw 3 bit 3) — ręcznie, bez powtórki', async () => {
		using r = await rig({ paperOutDuringPrint: true });
		const out = await r.client.print(RECEIPT);
		expect(out.result).toBe('manual');
		expect(out.result === 'manual' && out.reason).toContain('przerwany wydruk');
		expect(r.receipts()).toBe(1);
		expect(r.p.receiptNo).toBe(1);
	});

	test('S6: spóźniona odpowiedź na poprzedni rozkaz przed każdą odpowiedzią — klient czeka na własny id', async () => {
		using r = await rig({ staleReply: true });
		expect((await r.client.print(RECEIPT)).result).toBe('printed');
		expect(r.client.log.some((l) => l.startsWith('pominięta ramka id'))).toBe(true);
	});

	test('S6: LCL → 710 (anulowany), przed nim stara odpowiedź LBP bez błędu — nie wyszedł, nie fałszywy sukces', async () => {
		using r = await rig({ staleReply: true, paperOutOn: 'LCL' });
		const out = await r.client.print(RECEIPT);
		expect(out.result).toBe('not_printed');
		expect(out.result === 'not_printed' && out.reason).toContain('LCL: błąd 710');
		expect(r.receipts()).toBe(0);
		expect(r.p.totals.cancelledCount).toBe(1);
	});

	test('S7: odmowa LIT — paragon anulowany, potwierdzone bitem 68 = 0 i licznikami', async () => {
		using r = await rig({ refuseCommand: 'LIT', refuseCode: 12 });
		expect((await r.client.print(RECEIPT)).result).toBe('not_printed');
		expect(r.p.tx).toBeNull();
		expect(r.receipts()).toBe(0);
	});

	test('S8: brak papieru przy pozycji (online s. 1: samoczynne anulowanie) — nie wyszedł; po wymianie papieru następny przechodzi', async () => {
		using r = await rig({ paperOutOn: 'LIT' });
		expect((await r.client.print(RECEIPT)).result).toBe('not_printed');
		r.p.setFaults({ paperOutOn: '', noPaper: false });
		expect((await r.client.print(RECEIPT)).result).toBe('printed');
		expect(r.receipts()).toBe(1);
	});

	test('S11: LCL → 475, a anulowanie LCL|RB też odrzucone — paragon dalej otwarty → ręcznie, bez powtórki', async () => {
		using r = await rig({ refuseCommand: 'LCL', refuseCode: 475 });
		const out = await r.client.print(RECEIPT);
		expect(out.result).toBe('manual');
		expect(out.result === 'manual' && out.reason).toContain('paragon dalej otwarty');
		expect(r.receipts()).toBe(0);
		expect(r.p.journal.filter((e) => e.kind === 'rx' && e.text.includes('LCL<GS>RA'))).toHaveLength(1);
	});

	test('zerwanie i cisza po zamknięciu (paragon wydrukowany) — wyszedł, jeden wydruk', async () => {
		for (const fault of ['dropAfterCommit', 'silentAfterCommit'] as const) {
			using r = await rig({ [fault]: true });
			expect((await r.client.print(RECEIPT)).result).toBe('printed');
			expect(r.receipts()).toBe(1);
		}
	});

	test('zła suma każdej odpowiedzi — odmowa przed płatnością', async () => {
		using r = await rig({ badCrc: 'replies' });
		expect((await r.client.print(RECEIPT)).result).toBe('not_printed');
		expect(r.p.tape).toHaveLength(0);
	});
});
