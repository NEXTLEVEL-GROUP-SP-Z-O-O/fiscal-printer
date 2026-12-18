// Klient referencyjny NoviAPI przez prawdziwe gniazdo TCP emulatora. Scenariusze S1–S15 z audytu
// docs/zgodnosc-noviapi.md §4: żaden nie może dać drugiego paragonu ani fałszywego sukcesu.
// Bajty żądań i pakietów `direct_io` porównywane z wartościami policzonymi poza repo (§6).
import { describe, expect, test } from 'bun:test';
import { Printer, type Faults } from './printer.ts';
import { CASH_INFO, MemoryStore, NoviClient, encodeRequest, http, monthlyPacket, receiptBody, type ClientOptions, type Receipt, type Send } from './reference-client.ts';
import { validate } from './schema.ts';
import { RECEIPT as RECEIPT_SCHEMA } from './schemas.ts';
import { NoviClient as OtherPos, call } from './scenario-client.ts';
import { startNoviapi } from './server.ts';

const RECEIPT: Receipt = {
	lines: [
		{ name: 'Karnet OPEN', vat: '23.00', qty: '1', price: 15000 },
		{ name: 'Woda', vat: '8.00', qty: '2', price: 250, discount: 100 }
	],
	payments: [{ kind: 'card', amount: 15400 }],
	nip: '5260250995'
};
const DEFAULT_RATES = new Map([
	['2300', 'A'],
	['800', 'B'],
	['500', 'C'],
	['0', 'D'],
	['ZW', 'G']
]);
const FAST: ClientOptions = { pollMs: 40, requestMs: 400, printTimeoutMs: 700, readTimeoutMs: 700 };
const today = () => {
	const d = new Date();
	return `${String(d.getDate()).padStart(2, '0')}/${String(d.getMonth() + 1).padStart(2, '0')}/${d.getFullYear()}`;
};

function rig(opts: ClientOptions = {}) {
	const printer = new Printer();
	printer.edocTimeScale = 0.01; // e-paragon: domyślne do 30 s oczekiwania skrócone 100×, stany bez zmian
	const pos1 = startNoviapi({ host: '127.0.0.1', port: 0, printer });
	const pos2 = startNoviapi({ host: '127.0.0.1', port: 0, printer, server: 2 });
	const store = new MemoryStore();
	const make = (send: Send = http('127.0.0.1', pos1.port), o: ClientOptions = {}) => new NoviClient(send, store, { ...FAST, ...opts, ...o });
	return {
		printer,
		store,
		port: pos1.port,
		client: make(),
		make,
		/** Drugi POS: serwer 2 tej samej drukarki (osobny token, wspólna kolejka). */
		other: async () => {
			const c = new OtherPos(pos2.port);
			await c.auth();
			return c;
		},
		receipts: () => printer.tape.filter((d) => d.kind === 'receipt').length,
		puts: (c: NoviClient, id: string) => c.log.filter((l) => l.startsWith(`PUT /api/v1/receipt/${id}`)),
		[Symbol.dispose]() {
			pos1.stop();
			pos2.stop();
		}
	};
}
const idOf = async (store: MemoryStore) => (await store.list())[0]?.id ?? '';

describe('bajty żądań = wartości z macierzy zgodności (§6)', () => {
	test('encodeRequest: User-Agent NoviApi, Bearer, Content-Length (także 0 przy PATCH /token)', () => {
		const text = (b: Uint8Array) => new TextDecoder().decode(b);
		expect(text(encodeRequest('10.0.0.5:8888', 'GET', '/api/v1'))).toBe('GET /api/v1 HTTP/1.1\r\nHost: 10.0.0.5:8888\r\nUser-Agent: NoviApi\r\nConnection: close\r\n\r\n');
		expect(text(encodeRequest('10.0.0.5:8888', 'PATCH', '/api/v1/token', 'abc', ''))).toBe(
			'PATCH /api/v1/token HTTP/1.1\r\nHost: 10.0.0.5:8888\r\nUser-Agent: NoviApi\r\nAuthorization: Bearer abc\r\nContent-Type: application/json\r\nContent-Length: 0\r\nConnection: close\r\n\r\n'
		);
		expect(text(encodeRequest('h', 'POST', '/api/v1/status', 't', '{"status":{"type":"device"}}'))).toBe(
			'POST /api/v1/status HTTP/1.1\r\nHost: h\r\nUser-Agent: NoviApi\r\nAuthorization: Bearer t\r\nContent-Type: application/json\r\nContent-Length: 28\r\nConnection: close\r\n\r\n{"status":{"type":"device"}}'
		);
	});

	test('s. 13–15: 23#s = 1B 50 32 33 23 73 1B 5C; s. 135: #o listopad 2026, suma B7', () => {
		expect(CASH_INFO).toBe('G1AyMyNzG1w=');
		expect(monthlyPacket(2026, 11)).toBe('G1AyNjsxMTsxOzI2OzExOzMwOzYjbw0NQjcbXA==');
	});

	test('treść paragonu: kwoty z kropką, rabat kwotowy, pay_in = total = płatności, NIP; schemat `post` przechodzi', () => {
		const out = receiptBody(RECEIPT, DEFAULT_RATES);
		const body =
			'{"receipt":{"items":[{"article":{"name":"Karnet OPEN","ptu":"A","quantity":"1","price":"150.00","value":"150.00"}},' +
			'{"article":{"name":"Woda","ptu":"B","quantity":"2","price":"2.50","value":"5.00","discount_markup":{"type":"value_discount","value":"1.00"}}}],' +
			'"payments":[{"card":{"value":"154.00"}}],"summary":{"total":"154.00","pay_in":"154.00"},"buyer":{"nip":"5260250995"}}}';
		expect(out).toEqual({ body });
		expect(validate(RECEIPT_SCHEMA, JSON.parse(body))).toEqual([]);
	});

	test('ilość ułamkowa: 1.5 × 3.49 = 5.235 → 5.24 (s. 288: od 0.005 w górę); 0.333 × 10.00 = 3.33', () => {
		const out = receiptBody({ lines: [{ name: 'Sok', vat: '5.00', qty: '1.5', price: 349 }, { name: 'Mąka', vat: 'ZW', qty: '0.333', price: 1000 }], payments: [{ kind: 'cash', amount: 857 }] }, DEFAULT_RATES);
		const r = JSON.parse((out as { body: string }).body).receipt;
		expect(r.items.map((i: any) => [i.article.ptu, i.article.value])).toEqual([
			['C', '5.24'],
			['G', '3.33']
		]);
		expect(r.summary).toEqual({ total: '8.57', pay_in: '8.57' });
	});
});

describe('check przed płatnością: odmowa bez potwierdzonego rozkazu', () => {
	test('drukarka gotowa: check → print → wyszedł, jeden paragon, NIP na wydruku, magazyn pusty', async () => {
		using r = rig();
		expect(await r.client.check('s1', RECEIPT)).toEqual({ ok: true, previous: [] });
		expect(await r.client.print('s1')).toEqual({ result: 'printed', jpkid: 1 });
		expect(r.receipts()).toBe(1);
		expect(r.printer.tape.at(-1)!.lines.join('\n')).toContain('5260250995');
		expect(await r.store.list()).toEqual([]);
	});

	test('stawka po WARTOŚCI z status device: A = 8, B = 23 → pozycja 23% idzie literą B', async () => {
		using r = rig();
		r.printer.setVat(['8', '23', '5', '0', '-', '-', 'zw']);
		const one: Receipt = { lines: [{ name: 'Karnet', vat: '23.00', qty: '1', price: 1000 }], payments: [{ kind: 'cash', amount: 1000 }] };
		expect((await r.client.check('s1', one)).ok).toBe(true);
		expect((await r.client.print('s1')).result).toBe('printed');
		expect(r.printer.totals.gross[1]).toBe(1000);
		expect(r.printer.totals.gross[0]).toBe(0);
	});

	const refused: [string, (p: Printer) => void, Receipt, string][] = [
		['tryb szkoleniowy (23#s)', (p) => p.setFaults({ training: true }), RECEIPT, 'tryb szkoleniowy'],
		['brak papieru (device ERROR)', (p) => p.setFaults({ noPaper: true }), RECEIPT, 'urządzenie'],
		['507 już na odczycie', (p) => p.setFaults({ noSpace: true }), RECEIPT, 'HTTP 507'],
		['stawka nieobecna w drukarce (7%)', () => {}, { ...RECEIPT, lines: [{ ...RECEIPT.lines[0], vat: '7.00' }] }, 'stawka 7.00'],
		['nazwa 41 znaków', () => {}, { ...RECEIPT, lines: [{ ...RECEIPT.lines[0], name: 'N'.repeat(41), price: 15400 }] }, 'nazwa'],
		['NIP ze złą sumą', () => {}, { ...RECEIPT, nip: '5260250996' }, 'NIP'],
		['płatności ≠ suma', () => {}, { ...RECEIPT, payments: [{ kind: 'card', amount: 15500 }] }, 'płatności'],
		['rabat ≥ wartość pozycji', () => {}, { ...RECEIPT, lines: [{ ...RECEIPT.lines[1], discount: 500 }], payments: [{ kind: 'card', amount: 0 }] }, 'rabat'],
		['ilość z przecinkiem', () => {}, { ...RECEIPT, lines: [{ ...RECEIPT.lines[0], qty: '1,5' }] }, 'ilość']
	];
	for (const [name, setup, receipt, reason] of refused) {
		test(`odmowa: ${name} — nic nie potwierdzone, nic nie wydrukowane`, async () => {
			using r = rig();
			setup(r.printer);
			const c = await r.client.check('s1', receipt);
			expect(c.ok).toBe(false);
			expect(!c.ok && c.reason).toContain(reason);
			expect(r.client.log.some((l) => l.startsWith('PUT /api/v1/receipt/'))).toBe(false);
			expect(await r.client.print('s1')).toEqual({ result: 'not_printed', reason: 'brak przygotowanego paragonu tej sprzedaży (najpierw check)' });
			expect(r.printer.tape).toHaveLength(0);
		});
	}

	// Awaria tylko na POST paragonu: odczyty przed nim przechodzą.
	const onReceiptPost: [string, Partial<Faults>, string][] = [
		['S13: 507 brak miejsca', { noSpace: true }, 'brak miejsca w pamięci chronionej (507)'],
		['S4: POST bez odpowiedzi (zerwanie)', { dropAfterPost: true }, 'POST: brak odpowiedzi'],
		['S4: POST 500', { error500: 'post' }, 'POST: HTTP 500 kod 13']
	];
	for (const [name, faults, reason] of onReceiptPost) {
		test(`odmowa: ${name} — nic nie potwierdzone`, async () => {
			using r = rig();
			const real = http('127.0.0.1', r.port);
			const client = r.make((m, p, o) => {
				if (m === 'POST' && p === '/api/v1/receipt') r.printer.setFaults(faults);
				return real(m, p, o);
			});
			const c = await client.check('s1', RECEIPT);
			expect(!c.ok && c.reason).toContain(reason);
			expect(client.log.some((l) => l.startsWith('PUT /api/v1/receipt/'))).toBe(false);
			expect(r.printer.tape).toHaveLength(0);
		});
	}

	test('drukarka nie odpowiada (cisza) — odmowa na GET /api/v1', async () => {
		using r = rig();
		r.printer.setFaults({ offline: true });
		const c = await r.client.check('s1', RECEIPT);
		expect(!c.ok && c.reason).toContain('GET /api/v1: brak odpowiedzi');
	});

	test('S6: POST w trakcie raportu dobowego (409 kod 11) — odmowa przed płatnością', async () => {
		using r = rig();
		r.printer.setFaults({ printDelaySeconds: 0.6 });
		const other = await r.other();
		const report = other.document('daily_report', { daily_report: { date: today() } });
		await Bun.sleep(60);
		const c = await r.client.check('s1', RECEIPT);
		expect(!c.ok && c.reason).toContain('HTTP 409 kod 11');
		await report;
		expect(r.printer.dailyReports).toHaveLength(1);
	});

	test('S10: 429 — odmowa, a do allowed_refresh_date żadnego GET tokenu więcej', async () => {
		using r = rig();
		for (let i = 0; i < 10; i++) await call(r.port, 'GET', '/api/v1/token');
		const first = await r.client.check('s1', RECEIPT);
		expect(!first.ok && first.reason).toContain('(429)');
		const second = await r.client.check('s1', RECEIPT);
		expect(second.ok).toBe(false);
		expect(r.client.log.filter((l) => l.startsWith('GET /api/v1/token'))).toEqual(['GET /api/v1/token → 429']);
	});
});

describe('scenariusze audytu §4: bez drugiego paragonu i bez fałszywego sukcesu', () => {
	test('S1: stary STORED z poprzedniej próby (awaria POS po POST) — DELETE, nigdy PUT; nowa sprzedaż drukuje raz', async () => {
		using r = rig();
		expect((await r.client.check('old', RECEIPT)).ok).toBe(true);
		const oldId = await idOf(r.store);
		const restarted = r.make();
		const c = await restarted.check('new', RECEIPT);
		expect(c).toEqual({ ok: true, previous: [{ saleId: 'old', outcome: { result: 'not_printed', reason: 'poprzednia próba: STORED usunięty (DELETE)' } }] });
		expect(r.puts(restarted, oldId)).toEqual([]);
		expect(restarted.log).toContain(`DELETE /api/v1/receipt/${oldId} → 200`);
		expect((await restarted.print('new')).result).toBe('printed');
		expect(r.receipts()).toBe(1);
	});

	test('S1: ponowna kontrola tej samej sprzedaży — poprzednie id usunięte, paragon raz', async () => {
		using r = rig();
		await r.client.check('s1', RECEIPT);
		const c = await r.client.check('s1', RECEIPT);
		expect(c.previous.map((p) => p.outcome.result)).toEqual(['not_printed']);
		expect((await r.client.print('s1')).result).toBe('printed');
		expect(r.receipts()).toBe(1);
	});

	test('nieudana płatność: cancel → DELETE rozkazu STORED; print potem nic nie robi', async () => {
		using r = rig();
		await r.client.check('s1', RECEIPT);
		expect(await r.client.cancel('s1')).toBe(true);
		expect(await r.store.list()).toEqual([]);
		expect((await r.client.print('s1')).result).toBe('not_printed');
		expect(r.printer.tape).toHaveLength(0);
	});

	test('poprzednia próba potwierdzona, POS padł przed odczytem — następna kontrola: wyszedł, bez PUT', async () => {
		using r = rig();
		let dead = false;
		const real = http('127.0.0.1', r.port);
		const dying = r.make(async (m, p, o) => {
			const res = dead ? null : await real(m, p, o);
			if (m === 'PUT' && p.startsWith('/api/v1/receipt/')) dead = true; // PUT doszedł, odpowiedzi już nie ma
			return res;
		});
		await dying.check('old', RECEIPT);
		const oldId = await idOf(r.store);
		expect((await dying.print('old')).result).toBe('manual');
		expect((await r.store.list())[0]).toMatchObject({ id: oldId, mayBeConfirmed: true });
		const next = r.make();
		const c = await next.check('new', RECEIPT);
		expect(c.previous).toEqual([{ saleId: 'old', outcome: { result: 'printed', jpkid: 1 } }]);
		expect(r.puts(next, oldId)).toEqual([]);
		expect((await next.print('new')).result).toBe('printed');
		expect(r.receipts()).toBe(2);
	});

	test('S2: PUT bez odpowiedzi (zerwanie) — GET tego id: DONE, jeden paragon', async () => {
		using r = rig();
		await r.client.check('s1', RECEIPT);
		r.printer.setFaults({ dropAfterPut: true });
		expect((await r.client.print('s1')).result).toBe('printed');
		expect(r.receipts()).toBe(1);
	});

	test('S3: 500 po PUT (potwierdzony mimo błędu) — bez drugiego PUT i POST, wyszedł', async () => {
		using r = rig();
		await r.client.check('s1', RECEIPT);
		const id = await idOf(r.store);
		r.printer.setFaults({ error500: 'put' });
		expect((await r.client.print('s1')).result).toBe('printed');
		expect(r.puts(r.client, id)).toHaveLength(1);
		expect(r.receipts()).toBe(1);
	});

	test('S4: POST zgubiony — sierota STORED bez PUT nigdy się nie drukuje; ponowna kontrola drukuje raz', async () => {
		using r = rig();
		r.printer.setFaults({ dropAfterPost: true });
		expect((await r.client.check('s1', RECEIPT)).ok).toBe(false);
		r.printer.setFaults({ dropAfterPost: false });
		expect((await r.client.check('s1', RECEIPT)).ok).toBe(true);
		expect((await r.client.print('s1')).result).toBe('printed');
		await Bun.sleep(100);
		expect(r.receipts()).toBe(1);
		expect(r.printer.view().counters).toContain('STORED 1');
	});

	test('S5/S12: ERROR 1037 po płatności, totalizery bez zmian — nie wyszedł', async () => {
		using r = rig();
		await r.client.check('s1', RECEIPT);
		r.printer.setFaults({ noPaper: true, noPaperMode: 'error' });
		const out = await r.client.print('s1');
		expect(out).toEqual({ result: 'not_printed', reason: 'ERROR 1037 Brak papieru (totalizery bez zmian)' });
		expect(r.receipts()).toBe(0);
	});

	test('S5/S14: ERROR, ale drugi POS wydrukował w międzyczasie — totalizery inne → ręcznie', async () => {
		using r = rig();
		await r.client.check('s1', RECEIPT);
		const other = await r.other();
		const foreign = await other.document('receipt', { receipt: { items: [{ article: { name: 'Woda', ptu: 'B', quantity: '1', price: '2.00', value: '2.00' } }], summary: { total: '2.00', pay_in: '2.00' } } });
		expect(foreign.final?.json.request.status).toBe('DONE');
		r.printer.setFaults({ noPaper: true, noPaperMode: 'error' });
		const out = await r.client.print('s1');
		expect(out.result).toBe('manual');
		expect(out.result === 'manual' && out.reason).toContain('totalizery się zmieniły');
		expect(r.receipts()).toBe(1);
	});

	test('S11: restart drukarki w PENDING → UNKNOWN — ręcznie, bez powtórki', async () => {
		using r = rig();
		await r.client.check('s1', RECEIPT);
		r.printer.setFaults({ printDelaySeconds: 0.3 });
		const pending = r.client.print('s1');
		await Bun.sleep(120);
		r.printer.restart();
		const out = await pending;
		expect(out.result).toBe('manual');
		expect(out.result === 'manual' && out.reason).toContain('UNKNOWN');
		await Bun.sleep(300);
		expect(r.receipts()).toBe(0);
		expect(r.client.log.filter((l) => l.startsWith('POST /api/v1/receipt'))).toHaveLength(1);
	});

	test('S5: 404 po potwierdzeniu (kolejka zerowana z menu w PENDING) — ręcznie, nie „nie wyszedł”', async () => {
		using r = rig();
		await r.client.check('s1', RECEIPT);
		r.printer.setFaults({ printDelaySeconds: 0.3 });
		const pending = r.client.print('s1');
		await Bun.sleep(120);
		r.printer.menuQueueReset();
		const out = await pending;
		expect(out.result).toBe('manual');
		expect(out.result === 'manual' && out.reason).toContain('404 po PUT');
	});

	test('S6: PUT → 409 kod 11 (raport drugiego POS), raport kasuje STORED → 404 bez potwierdzenia: nie wyszedł', async () => {
		using r = rig();
		r.printer.setFaults({ dailyCountsStored: false });
		await r.client.check('s1', RECEIPT);
		r.printer.setFaults({ printDelaySeconds: 0.3 });
		const other = await r.other();
		const report = other.document('daily_report', { daily_report: { date: today() } });
		await Bun.sleep(60);
		const out = await r.client.print('s1');
		expect(out).toEqual({ result: 'not_printed', reason: '404 — rozkaz nigdy nie potwierdzony' });
		expect(r.client.log.some((l) => l.includes('409 kod 11'))).toBe(true);
		await report;
		expect(r.printer.dailyReports).toHaveLength(1);
		expect(r.receipts()).toBe(0);
	});

	test('S6: raport dobowy z menu między check a print — PUT 404: nie wyszedł; zerowanie kolejki przy odłożonym odczycie tak samo', async () => {
		using r = rig();
		await r.client.check('s1', RECEIPT);
		r.printer.menuDailyReport();
		expect(await r.client.print('s1')).toEqual({ result: 'not_printed', reason: 'PUT: 404 — rozkazu nie ma w bazie, nie był potwierdzony' });
		await r.client.check('s2', RECEIPT);
		r.printer.menuQueueReset();
		expect(await r.make().resolvePending()).toEqual([{ saleId: 's2', outcome: { result: 'not_printed', reason: '404 — rozkaz nigdy nie potwierdzony' } }]);
		expect(r.receipts()).toBe(0);
	});

	test('S7: 403 (inny rozkaz tego serwera potwierdzony) — jeden PUT po 403 i koniec, rozkaz zostaje STORED', async () => {
		using r = rig();
		await r.client.check('s1', RECEIPT);
		const id = await idOf(r.store);
		r.printer.setFaults({ printDelaySeconds: 0.5 });
		const sameServer = new OtherPos(r.port); // nowy token serwera 1 unieważnia nasz
		await sameServer.auth();
		const foreign = sameServer.document('receipt', { receipt: { items: [{ article: { name: 'Woda', ptu: 'B', quantity: '1', price: '2.00', value: '2.00' } }], summary: { total: '2.00', pay_in: '2.00' } } });
		await Bun.sleep(60);
		const out = await r.client.print('s1');
		expect(out.result).toBe('not_printed');
		expect(out.result === 'not_printed' && out.reason).toContain('403');
		expect(r.puts(r.client, id).at(-1)).toBe(`PUT /api/v1/receipt/${id} → 403`);
		await foreign;
		expect(r.receipts()).toBe(1);
		const next = await r.client.check('s2', RECEIPT);
		expect(next.previous.map((p) => p.outcome.result)).toEqual(['not_printed']);
		expect(r.client.log).toContain(`DELETE /api/v1/receipt/${id} → 200`);
	});

	test('S8: DELETE /queue drugiego POS kasuje nasz QUEUED — ręcznie; klient sam DELETE /queue nie wysyła', async () => {
		using r = rig();
		r.printer.setFaults({ queueDelete: 'unprocessed' });
		await r.client.check('s1', RECEIPT);
		r.printer.setFaults({ printDelaySeconds: 0.4 });
		const other = await r.other();
		const foreign = other.document('receipt', { receipt: { items: [{ article: { name: 'Woda', ptu: 'B', quantity: '1', price: '2.00', value: '2.00' } }], summary: { total: '2.00', pay_in: '2.00' } } });
		await Bun.sleep(60);
		const printing = r.client.print('s1');
		await Bun.sleep(120);
		expect(r.printer.view().counters).toContain('QUEUED 1');
		expect((await other.req('DELETE', '/api/v1/queue'))?.status).toBe(200);
		const out = await printing;
		expect(out.result).toBe('manual');
		expect(out.result === 'manual' && out.reason).toContain('404 po PUT');
		await foreign;
		expect(r.receipts()).toBe(1);
		expect(r.client.log.some((l) => l.startsWith('DELETE /api/v1/queue'))).toBe(false);
	});

	test('S9: token po terminie w połowie — PATCH (bez GET), paragon raz', async () => {
		using r = rig();
		await r.client.check('s1', RECEIPT);
		r.printer.applySettings({ expireToken: true });
		expect((await r.client.print('s1')).result).toBe('printed');
		expect(r.client.log.filter((l) => l.startsWith('GET /api/v1/token'))).toHaveLength(1);
		expect(r.client.log).toContain('PATCH /api/v1/token → 200');
		expect(r.receipts()).toBe(1);
	});

	test('S10: 429 po check (limit wyczerpany przez inny klient) — ręcznie, bez PUT; odłożony odczyt usuwa STORED', async () => {
		using r = rig();
		await r.client.check('s1', RECEIPT);
		for (let i = 0; i < 10; i++) await call(r.port, 'GET', '/api/v1/token');
		const out = await r.client.print('s1');
		expect(out.result).toBe('manual');
		expect(out.result === 'manual' && out.reason).toContain('429');
		// Jedyny PUT dostał 401 (token skasowany przez 429) — odmowa, rozkaz nie potwierdzony.
		expect(r.client.log.filter((l) => l.startsWith('PUT /api/v1/receipt/')).map((l) => l.slice(-3))).toEqual(['401']);
		expect(r.client.log.filter((l) => l.startsWith('GET /api/v1/token'))).toEqual(['GET /api/v1/token → 200', 'GET /api/v1/token → 429']);
		expect(r.receipts()).toBe(0);
		expect(await r.store.list()).toMatchObject([{ mayBeConfirmed: false }]);
	});

	test('S10: budżet pobrań tokenu sterownika (1/h) po restarcie — ręcznie; nowy klient rozstrzyga: STORED → DELETE', async () => {
		using r = rig({ tokenBudget: 1 });
		await r.client.check('s1', RECEIPT);
		r.printer.restart();
		const out = await r.client.print('s1');
		expect(out.result).toBe('manual');
		expect(r.client.log.filter((l) => l.startsWith('GET /api/v1/token'))).toHaveLength(1);
		expect(await r.make(undefined, { tokenBudget: 10 }).resolvePending()).toEqual([{ saleId: 's1', outcome: { result: 'not_printed', reason: 'poprzednia próba: STORED usunięty (DELETE)' } }]);
		expect(r.receipts()).toBe(0);
	});

	test('S12: PENDING bez papieru — po limicie ręcznie z komunikatem o papierze; po włożeniu papieru odczyt daje DONE', async () => {
		using r = rig();
		await r.client.check('s1', RECEIPT);
		r.printer.setFaults({ noPaper: true, noPaperMode: 'wait' });
		const out = await r.client.print('s1');
		expect(out.result).toBe('manual');
		expect(out.result === 'manual' && out.reason).toContain('PENDING');
		expect(out.result === 'manual' && out.reason).toContain('sprawdź papier');
		expect(await r.store.list()).toHaveLength(1);
		r.printer.setFaults({ noPaper: false });
		await Bun.sleep(50);
		expect(await r.client.resolvePending()).toEqual([{ saleId: 's1', outcome: { result: 'printed', jpkid: 1 } }]);
		expect(r.receipts()).toBe(1);
	});

	test('S12: poprzedni paragon dalej PENDING — kontrola następnej sprzedaży odmawia (jeden potwierdzony naraz)', async () => {
		using r = rig();
		await r.client.check('s1', RECEIPT);
		r.printer.setFaults({ noPaper: true, noPaperMode: 'wait' });
		await r.client.print('s1');
		const c = await r.client.check('s2', RECEIPT);
		expect(!c.ok && c.reason).toContain('poprzedni paragon nierozstrzygnięty');
		expect(c.previous.map((p) => p.outcome.result)).toEqual(['manual']);
		// Żadnego odczytu stanu w czasie, gdy nasz paragon jest potwierdzony (403 kasuje token).
		expect(r.client.log.filter((l) => l.endsWith('→ 403'))).toEqual([]);
		expect(r.client.log.filter((l) => l.startsWith('POST /api/v1/receipt'))).toHaveLength(1);
	});

	test('S15: DONE z e_document „not_printed_and_sent” — ręcznie, nie „wyszedł”', async () => {
		using r = rig();
		const real = http('127.0.0.1', r.port);
		const client = r.make(async (m, p, o) => {
			const res = await real(m, p, o);
			if (m === 'GET' && p.startsWith('/api/v1/receipt/') && res?.json?.request?.status === 'DONE') res.json.request.e_document = { code: 0, status: 'not_printed_and_sent' };
			return res;
		});
		await client.check('s1', RECEIPT);
		const out = await client.print('s1');
		expect(out.result).toBe('manual');
		expect(out.result === 'manual' && out.reason).toContain('not_printed_and_sent');
	});
});

describe('raport miesięczny przez direct_io (#o)', () => {
	test('DONE = „przyjęty” (nie „wydrukowany”); brak raportów dobowych w miesiącu → ręcznie', async () => {
		using r = rig();
		r.printer.menuDailyReport();
		const now = new Date();
		expect(await r.client.monthlyReport(now.getFullYear(), now.getMonth() + 1)).toEqual({ result: 'accepted' });
		const out = await r.client.monthlyReport(now.getFullYear() - 1, 1);
		expect(out.result).toBe('manual');
	});
});

describe('e-paragon (buyer.e_document) — klient referencyjny', () => {
	const E = (extra: object = {}): Receipt => ({ ...RECEIPT, eDocument: { transactionId: 'klient-42', ...extra } });
	const paperReceipts = (r: ReturnType<typeof rig>) => r.receipts();

	test('treść POST: buyer.e_document obok buyer.nip, domyślny tryb print_no_send, schemat z dokumentu', () => {
		const body = receiptBody(E({ protocol: 'NOVITUS' }), DEFAULT_RATES);
		if (!('body' in body)) throw new Error(body.reason);
		const json = JSON.parse(body.body);
		expect(json.receipt.buyer).toEqual({ nip: '5260250995', e_document: { transaction_id: 'klient-42', print_send_mode: 'print_no_send', protocol: 'NOVITUS' } });
		expect(validate(RECEIPT_SCHEMA, json)).toEqual([]);
	});

	test('własna walidacja: id 1–100 znaków, MF tylko cyfry, nieznany tryb', () => {
		const reason = (r: Receipt) => ('reason' in receiptBody(r, DEFAULT_RATES) ? (receiptBody(r, DEFAULT_RATES) as { reason: string }).reason : '');
		expect(reason(E({ transactionId: '' }))).toContain('1–100');
		expect(reason({ ...RECEIPT, eDocument: { transactionId: 'x'.repeat(101) } })).toContain('1–100');
		expect(reason({ ...RECEIPT, eDocument: { transactionId: 'x'.repeat(100) } })).toBe('');
		expect(reason({ ...RECEIPT, eDocument: { transactionId: 'abc', protocol: 'MF' } })).toContain('MF');
		expect(reason({ ...RECEIPT, eDocument: { transactionId: '123', protocol: 'MF' } })).toBe('');
		expect(reason({ ...RECEIPT, eDocument: { transactionId: 'a', mode: 'nigdy' as never } })).toContain('tryb');
	});

	test('serwer działa: not_printed_and_sent → wyszedł jako e-paragon, bez papieru', async () => {
		using r = rig();
		expect((await r.client.check('s1', E())).ok).toBe(true);
		const out = await r.client.print('s1');
		expect(out).toEqual({ result: 'printed', jpkid: 1, eDocument: { status: 'not_printed_and_sent', paper: false, delivery: 'sent' } });
		expect(paperReceipts(r)).toBe(0);
	});

	// Konfiguracja drukarki (`edocDefaultProtocol`) nie jest odczytywalna dla sterownika, więc klient przechodzi dla obu wartości: protokół idzie jawnie.
	for (const config of ['NOVITUS', 'MF'] as const) {
		test(`protokół jest wysyłany zawsze (domyślnie NOVITUS), drukarka skonfigurowana na ${config}: ID z liter nie dostaje błędu 1522`, async () => {
			using r = rig();
			r.printer.setFaults({ edocDefaultProtocol: config });
			expect(JSON.parse(receiptBody(E(), DEFAULT_RATES).body!).receipt.buyer.e_document.protocol).toBe('NOVITUS');
			await r.client.check('s1', E());
			const out = await r.client.print('s1');
			expect(out.result).toBe('printed');
			expect(r.printer.edocs[0].protocol).toBe('NOVITUS');
		});

		test(`protokół MF wybrany przez sterownik: ID z cyfr przechodzi przy drukarce skonfigurowanej na ${config}`, async () => {
			using r = rig();
			r.printer.setFaults({ edocDefaultProtocol: config });
			await r.client.check('s1', E({ transactionId: '12345678', protocol: 'MF' }));
			const out = await r.client.print('s1');
			expect(out.result).toBe('printed');
			expect(r.printer.edocs[0].protocol).toBe('MF');
		});
	}

	test('serwer nieosiągalny, tryb domyślny: papier wyszedł, e-dokument nie (delivery none) — jeden paragon', async () => {
		using r = rig();
		r.printer.setFaults({ edocServerDown: true });
		await r.client.check('s1', E());
		const out = await r.client.print('s1');
		expect(out).toEqual({ result: 'printed', jpkid: 1, eDocument: { status: 'printed', paper: true, delivery: 'none' } });
		expect(paperReceipts(r)).toBe(1);
	});

	test('zły identyfikator: papier i status printed_and_invalid_kid, delivery none — sterownik widzi, że klient nie dostał e-paragonu', async () => {
		using r = rig();
		r.printer.setFaults({ edocBadId: true });
		await r.client.check('s1', E());
		const out = await r.client.print('s1');
		expect(out.result === 'printed' && out.eDocument).toEqual({ status: 'printed_and_invalid_kid', paper: true, delivery: 'none' });
		expect(paperReceipts(r)).toBe(1);
	});

	test('no_print_send_later + serwer nieosiągalny: wolno przyjąć „queued” tylko przy świadomie wybranym trybie', async () => {
		using r = rig();
		r.printer.setFaults({ edocServerDown: true });
		await r.client.check('s1', E({ mode: 'no_print_send_later' }));
		const out = await r.client.print('s1');
		expect(out).toEqual({ result: 'printed', jpkid: 1, eDocument: { status: 'not_printed_and_added_to_db', paper: false, delivery: 'queued' } });
		expect(paperReceipts(r)).toBe(0);
	});

	test('usługa wyłączona (ERROR 1504): nie wyszedł, totalizery bez zmian, nic na taśmie', async () => {
		using r = rig();
		r.printer.setFaults({ edocServiceOff: true });
		await r.client.check('s1', E());
		const out = await r.client.print('s1');
		expect(out.result).toBe('not_printed');
		expect(out.result === 'not_printed' && out.reason).toContain('1504');
		expect(r.printer.tape).toHaveLength(0);
	});

	test('zerwanie po PUT: klient odczytuje wynik po ponownym połączeniu — wyszedł jako e-paragon, drugiego paragonu nie ma', async () => {
		using r = rig();
		r.printer.setFaults({ dropAfterPut: true });
		await r.client.check('s1', E());
		const out = await r.client.print('s1');
		expect(out).toEqual({ result: 'printed', jpkid: 1, eDocument: { status: 'not_printed_and_sent', paper: false, delivery: 'sent' } });
		expect(r.printer.totals.receipts).toBe(1);
		expect(await r.store.list()).toEqual([]);
	});

	test('sprzeczność z trybem albo brak e_document w odpowiedzi → ręcznie', async () => {
		for (const [mutate, mode, expected] of [
			[(j: any) => (j.request.e_document = { code: 0, status: 'not_printed_and_sent' }), 'always_print_and_send_later', 'przy trybie always_print_and_send_later'],
			[(j: any) => (j.request.e_document = { code: 1, status: 'not_printed_and_added_to_db' }), 'print_no_send', 'klient bez dokumentu'],
			[(j: any) => delete j.request.e_document, 'print_no_send', 'nie wrócił'],
			[(j: any) => (j.request.e_document = { code: 0, status: 'cos_nowego' }), 'print_no_send', 'cos_nowego']
		] as const) {
			using r = rig();
			const real = http('127.0.0.1', r.port);
			const client = r.make(async (m, p, o) => {
				const res = await real(m, p, o);
				if (m === 'GET' && p.startsWith('/api/v1/receipt/') && res?.json?.request?.status === 'DONE') mutate(res.json);
				return res;
			});
			await client.check('s1', E({ mode }));
			const out = await client.print('s1');
			expect(out.result).toBe('manual');
			expect(out.result === 'manual' && out.reason).toContain(expected);
		}
	});
});
