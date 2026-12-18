// Testy e-dokumentu (`buyer.e_document`) w emulatorze NoviAPI 1.0.4. Wyrocznia: specs/noviapi.json
// (schemat `e_document_obj`, `definitions-e_document_obj`, przykłady `e_receipt` i `done`); brak
// pliku = jawny skip. Statusy, kody i zachowanie w trybach `print_send_mode` poza opisem schematu to „wybór”
// (src/noviapi/printer.ts, docs/noviapi.md); numery błędów 1504 i 1522 pochodzą z tabeli protokołu
// klasycznego (novitus-113-online.pdf, s. 299–300).
import { describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { validate, type Schema } from './schema.ts';
import { Printer } from './printer.ts';
import { RECEIPT } from './schemas.ts';
import { NoviClient } from './scenario-client.ts';
import { startNoviapi } from './server.ts';

const DOC_PATH = new URL('../../specs/noviapi.json', import.meta.url).pathname;
const HAVE_DOC = existsSync(DOC_PATH);
const DOC: any = HAVE_DOC ? await Bun.file(DOC_PATH).json() : null;
const withDoc = test.skipIf(!HAVE_DOC);
const resolveDoc = (ref: string): Schema => DOC.components.schemas[ref.split('/').pop()!];

const DEC = new Date(2026, 11, 17, 10, 30);
type Mode = 'print_no_send' | 'no_print_send_later' | 'print_send_later' | 'always_print_and_send_later';
const MODES: Mode[] = ['print_no_send', 'no_print_send_later', 'print_send_later', 'always_print_and_send_later'];

/**
 * Domyślne oczekiwanie na wysyłkę (30 s przy serwerze bez odpowiedzi) skrócone 100× — stany i kolejność zdarzeń bez zmian;
 * test, który mierzy sam czas oczekiwania, ustawia `edocTimeScale = 1`.
 */
async function boot() {
	const printer = new Printer(() => DEC);
	const tcp = startNoviapi({ host: '127.0.0.1', port: 0, printer, timeScale: 0.01 });
	const c = new NoviClient(tcp.port);
	expect(await c.auth()).toBe(true);
	return { printer, c, stop: () => tcp.stop() };
}
type Boot = Awaited<ReturnType<typeof boot>>;
const withPrinter = (name: string, fn: (b: Boot) => Promise<void>) =>
	test(name, async () => {
		const b = await boot();
		try {
			await fn(b);
		} finally {
			b.stop();
		}
	});

const eDocument = (transaction_id: string, extra: Record<string, unknown> = {}) => ({ transaction_id, ...extra });
const receiptWith = (e_document: object | undefined) => ({
	receipt: {
		items: [{ article: { name: 'towar', ptu: 'A', price: '1.00', quantity: '1', value: '1.00' } }],
		summary: { total: '1.00', pay_in: '1.00' },
		...(e_document ? { buyer: { e_document } } : {})
	}
});
const paper = (p: Printer) => p.tape.filter((d) => d.kind === 'receipt').length;
const edocs = (p: Printer) => p.tape.filter((d) => d.kind === 'edoc');

describe('e-dokument — przykłady i schemat z dokumentu', () => {
	withDoc('żądanie `e_receipt` z dokumentu → DONE z `e_document` równym przykładowi `done` (code 0, not_printed_and_sent)', async () => {
		const b = await boot();
		try {
			const body = DOC.components.examples.e_receipt.value;
			expect(validate(RECEIPT, body)).toEqual([]);
			const o = await b.c.document('receipt', body);
			expect(o.final?.json.request.status).toBe('DONE');
			expect(o.final?.json.request.e_document).toEqual(DOC.components.examples.done.value.request.e_document);
			expect(o.final?.json.request.e_document).toEqual({ code: 0, status: 'not_printed_and_sent' });
			expect(paper(b.printer)).toBe(0);
			expect(edocs(b.printer)).toHaveLength(1);
		} finally {
			b.stop();
		}
	});

	withDoc('każdy z sześciu statusów i odpowiedź GET przechodzą schemat `get-2` z dokumentu', async () => {
		const seen = new Set<string>();
		for (const [faults, mode] of [
			[{}, 'print_no_send'],
			[{}, 'always_print_and_send_later'],
			[{ edocServerDown: true }, 'print_no_send'],
			[{ edocServerDown: true }, 'no_print_send_later'],
			[{ edocServerDown: true }, 'print_send_later'],
			[{ edocBadId: true }, 'print_no_send']
		] as const) {
			const b = await boot();
			try {
				b.printer.setFaults(faults);
				const o = await b.c.document('receipt', receiptWith(eDocument('abc', { print_send_mode: mode })));
				const json = o.final!.json;
				expect({ faults, mode, errors: validate(DOC.components.schemas['get-2'], json, resolveDoc) }).toEqual({ faults, mode, errors: [] });
				seen.add(json.request.e_document.status);
			} finally {
				b.stop();
			}
		}
		expect([...seen].sort()).toEqual(['not_printed_and_added_to_db', 'not_printed_and_sent', 'printed', 'printed_and_added_to_db', 'printed_and_invalid_kid', 'printed_and_sent']);
	});

	withDoc('`transaction_id` w paragonie: 1–100 znaków (e_document_obj); 101 i pusty → 400', async () => {
		const b = await boot();
		try {
			expect((await b.c.req('POST', '/api/v1/receipt', receiptWith(eDocument('x'.repeat(100)))))?.status).toBe(201);
			const long = await b.c.req('POST', '/api/v1/receipt', receiptWith(eDocument('x'.repeat(101))));
			expect([long?.status, long?.json.exception.errors]).toEqual([400, ['receipt/buyer/e_document/transaction_id : Length']]);
			expect((await b.c.req('POST', '/api/v1/receipt', receiptWith(eDocument(''))))?.status).toBe(400);
			expect((await b.c.req('POST', '/api/v1/receipt', receiptWith({ protocol: 'NOVITUS' })))?.json.exception.errors).toEqual(['receipt/buyer/e_document/transaction_id : Required']);
			expect((await b.c.req('POST', '/api/v1/receipt', receiptWith(eDocument('a', { protocol: 'XML' }))))?.json.exception.errors).toEqual(['receipt/buyer/e_document/protocol : Enum']);
			expect((await b.c.req('POST', '/api/v1/receipt', receiptWith(eDocument('a', { print_send_mode: 'nigdy' }))))?.json.exception.errors).toEqual(['receipt/buyer/e_document/print_send_mode : Enum']);
		} finally {
			b.stop();
		}
	});
});

describe('e-dokument — statusy w trybach print_send_mode', () => {
	// [awarie] → tryb → [status, code, papier na taśmie, w bazie do późniejszego wysłania]
	const table: [string, object, Mode, string, number, boolean, boolean][] = [
		['serwer działa', {}, 'print_no_send', 'not_printed_and_sent', 0, false, false],
		['serwer działa', {}, 'no_print_send_later', 'not_printed_and_sent', 0, false, false],
		['serwer działa', {}, 'print_send_later', 'not_printed_and_sent', 0, false, false],
		['serwer działa', {}, 'always_print_and_send_later', 'printed_and_sent', 0, true, false],
		['serwer nieosiągalny', { edocServerDown: true }, 'print_no_send', 'printed', 1, true, false],
		['serwer nieosiągalny', { edocServerDown: true }, 'no_print_send_later', 'not_printed_and_added_to_db', 1, false, true],
		['serwer nieosiągalny', { edocServerDown: true }, 'print_send_later', 'printed_and_added_to_db', 1, true, true],
		['serwer nieosiągalny', { edocServerDown: true }, 'always_print_and_send_later', 'printed_and_added_to_db', 1, true, true],
		['zły identyfikator', { edocBadId: true }, 'print_no_send', 'printed_and_invalid_kid', 1, true, false],
		['zły identyfikator', { edocBadId: true }, 'no_print_send_later', 'printed_and_invalid_kid', 1, true, false],
		['zły identyfikator', { edocBadId: true }, 'print_send_later', 'printed_and_invalid_kid', 1, true, false],
		['zły identyfikator', { edocBadId: true }, 'always_print_and_send_later', 'printed_and_invalid_kid', 1, true, false]
	];
	for (const [label, faults, mode, status, code, onPaper, queued] of table) {
		withPrinter(`${label} + ${mode} → ${status}`, async (b) => {
			b.printer.setFaults(faults);
			const o = await b.c.document('receipt', receiptWith(eDocument('klient-1', { print_send_mode: mode })));
			expect(o.final?.json.request.status).toBe('DONE');
			expect(o.final?.json.request.e_document).toEqual({ status, code });
			expect(paper(b.printer)).toBe(onPaper ? 1 : 0);
			expect(b.printer.totals.receipts).toBe(1); // dokument fiskalny powstaje zawsze, raz
			expect(b.printer.jpkid).toBe(1);
			expect(b.printer.edocs.map((e) => e.queued)).toEqual([queued]);
			expect(edocs(b.printer)[0].lines).toContain('transaction_id: klient-1');
		});
	}

	withPrinter('wybór: brak print_send_mode = print_no_send; protokół z konfiguracji drukarki (wybór: NOVITUS)', async (b) => {
		b.printer.setFaults({ edocServerDown: true });
		const o = await b.c.document('receipt', receiptWith(eDocument('a')));
		expect(o.final?.json.request.e_document.status).toBe('printed');
		expect(b.printer.edocs[0].protocol).toBe('NOVITUS');
	});

	withPrinter('paragon bez e_document: GET bez pola e_document, papier jak dotąd, taśma bez wpisu edoc', async (b) => {
		const o = await b.c.document('receipt', receiptWith(undefined));
		expect(o.final?.json.request).not.toHaveProperty('e_document');
		expect(paper(b.printer)).toBe(1);
		expect(edocs(b.printer)).toHaveLength(0);
	});

	withPrinter('e-dokument na taśmie: bez papieru pokazuje treść paragonu, z papierem — „Papier TAK”', async (b) => {
		await b.c.document('receipt', receiptWith(eDocument('a', { print_send_mode: 'print_no_send' })));
		let lines = edocs(b.printer)[0].lines;
		expect(lines.find((l) => l.startsWith('Papier'))).toContain('NIE (tylko elektroniczny)');
		expect(lines.some((l) => l.includes('TREŚĆ E-PARAGONU'))).toBe(true);
		expect(lines.some((l) => l.startsWith('towar'))).toBe(true);
		b.printer.setFaults({ edocServerDown: true });
		await b.c.document('receipt', receiptWith(eDocument('b', { print_send_mode: 'print_no_send' })));
		lines = edocs(b.printer)[1].lines;
		expect(lines.find((l) => l.startsWith('Papier'))).toContain('TAK');
		expect(lines.some((l) => l.includes('TREŚĆ E-PARAGONU'))).toBe(false);
	});
});

describe('e-dokument — usługa wyłączona, identyfikator, papier', () => {
	withPrinter('usługa wyłączona → ERROR 1504, nic nie drukuje się i nie liczy; totalizery bez zmian (wybór)', async (b) => {
		b.printer.setFaults({ edocServiceOff: true });
		const o = await b.c.document('receipt', receiptWith(eDocument('a', { print_send_mode: 'print_send_later' })));
		expect(o.final?.json.request.status).toBe('ERROR');
		expect(o.final?.json.request.error).toEqual({ code: 1504, description: 'Obsługa e-paragonu nie jest aktywna' });
		expect(o.final?.json.request).not.toHaveProperty('e_document');
		expect([b.printer.tape.length, b.printer.totals.receipts, b.printer.jpkid]).toEqual([0, 0, 0]);
		// ten sam paragon bez e_document przechodzi — usługa dotyczy tylko e-dokumentu
		const plain = await b.c.document('receipt', receiptWith(undefined));
		expect(plain.final?.json.request.status).toBe('DONE');
	});

	withPrinter('priorytet awarii: wyłączona usługa przed niedostępnym serwerem przed złym identyfikatorem', async (b) => {
		b.printer.setFaults({ edocServiceOff: true, edocServerDown: true, edocBadId: true });
		const o = await b.c.document('receipt', receiptWith(eDocument('a')));
		expect(o.final?.json.request.error.code).toBe(1504);
		b.printer.setFaults({ edocServiceOff: false });
		const p = await b.c.document('receipt', receiptWith(eDocument('a', { print_send_mode: 'no_print_send_later' })));
		// po zdjęciu awarii usługi: niedostępny serwer ma pierwszeństwo przed złym identyfikatorem
		expect(p.final?.json.request.e_document.status).toBe('not_printed_and_added_to_db');
	});

	withPrinter('protokół MF: identyfikator nie będący liczbą → ERROR 1522 (wybór); NOVITUS przyjmuje dowolny tekst', async (b) => {
		const bad = await b.c.document('receipt', receiptWith(eDocument('abc', { protocol: 'MF' })));
		expect(bad.final?.json.request.error).toEqual({ code: 1522, description: 'ID transakcji nie jest liczbą' });
		const ok = await b.c.document('receipt', receiptWith(eDocument('1234567890', { protocol: 'MF' })));
		expect(ok.final?.json.request.status).toBe('DONE');
		const text = await b.c.document('receipt', receiptWith(eDocument('identyfikator transakcji', { protocol: 'NOVITUS' })));
		expect(text.final?.json.request.status).toBe('DONE');
	});

	withPrinter('brak papieru: udany e-dokument bez papieru przechodzi, tryby z papierem → ERROR 1037 i nic nie powstaje', async (b) => {
		b.printer.setFaults({ noPaper: true });
		const sent = await b.c.document('receipt', receiptWith(eDocument('a', { print_send_mode: 'print_no_send' })));
		expect(sent.final?.json.request.e_document.status).toBe('not_printed_and_sent');
		const always = await b.c.document('receipt', receiptWith(eDocument('a', { print_send_mode: 'always_print_and_send_later' })));
		expect(always.final?.json.request.error.code).toBe(1037);
		b.printer.setFaults({ edocServerDown: true });
		const down = await b.c.document('receipt', receiptWith(eDocument('a', { print_send_mode: 'print_send_later' })));
		expect(down.final?.json.request.error.code).toBe(1037);
		const later = await b.c.document('receipt', receiptWith(eDocument('a', { print_send_mode: 'no_print_send_later' })));
		expect(later.final?.json.request.e_document.status).toBe('not_printed_and_added_to_db');
		expect(b.printer.totals.receipts).toBe(2);
		expect(b.printer.edocs).toHaveLength(2);
	});

	withPrinter('zerwanie po PUT: paragon z e-dokumentem wykonany raz, status do odczytania po ponownym połączeniu', async (b) => {
		b.printer.setFaults({ dropAfterPut: true });
		const o = await b.c.document('receipt', receiptWith(eDocument('a', { print_send_mode: 'print_no_send' })));
		expect(o.put).toBeNull();
		b.printer.setFaults({ dropAfterPut: false });
		const final = await b.c.settle('receipt', o.id!);
		expect(final?.json.request.e_document).toEqual({ code: 0, status: 'not_printed_and_sent' });
		expect(b.printer.totals.receipts).toBe(1);
		expect(b.printer.jpkid).toBe(1);
	});
});

describe('e-dokument — wysyłka później', () => {
	withPrinter('retry po powrocie serwera: odłożone → wysłane, wpis na taśmie zaktualizowany, status w GET bez zmian (wybór)', async (b) => {
		b.printer.setFaults({ edocServerDown: true });
		const o = await b.c.document('receipt', receiptWith(eDocument('a', { print_send_mode: 'print_send_later' })));
		expect(b.printer.retryEdocuments()).toBe(0);
		b.printer.setFaults({ edocServerDown: false });
		expect(b.printer.retryEdocuments()).toBe(1);
		expect(b.printer.edocs[0].queued).toBe(false);
		expect(edocs(b.printer)[0].lines.find((l) => l.startsWith('Stan wysyłki'))).toContain('WYSŁANY PÓŹNIEJ');
		const again = await b.c.settle('receipt', o.id!);
		expect(again?.json.request.e_document.status).toBe('printed_and_added_to_db');
		expect(b.printer.retryEdocuments()).toBe(0);
	});

	withPrinter('retry przy odrzuconym identyfikatorze → odrzucony, nie wysłany; strona: akcja i awarie są w kontrolkach', async (b) => {
		b.printer.setFaults({ edocServerDown: true });
		await b.c.document('receipt', receiptWith(eDocument('a', { print_send_mode: 'no_print_send_later' })));
		b.printer.setFaults({ edocServerDown: false, edocBadId: true });
		expect(b.printer.retryEdocuments()).toBe(1);
		expect(b.printer.edocs[0].status).toBe('printed_and_invalid_kid');
		const view = b.printer.view();
		expect(view.controls.map((c) => c.key)).toEqual(expect.arrayContaining(['edocServiceOff', 'edocServerDown', 'edocBadId', 'edocRetry']));
		b.printer.applySettings({ edocServerDown: true, edocRetry: false });
		expect(b.printer.faults.edocServerDown).toBe(true);
		expect(() => b.printer.applySettings({ edocRetry: 'tak' })).toThrow();
	});
});

// Dwa rodzaje: ustawienie drukarki, którego dokument nie podaje (`edocDefaultProtocol`: wartość z konfiguracji drukarki, sterownik nie może jej
// zakładać — oba warianty muszą przechodzić), i awaria na przełączniku, domyślnie wyłączona (`edocIdError`). Domyślny wariant gorszy dla
// sterownika to czas oczekiwania na wysyłkę (`edocSendDelaySeconds`, 30 s) — testy „wysyłka: czas oczekiwania”.
describe('e-dokument — ustawienie drukarki (protokół) i awaria na przełączniku (kod ID); noviapi.json i s. 299–300 milczą o warunkach', () => {
	withPrinter('brak pola protocol = protokół z konfiguracji drukarki: domyślnie NOVITUS (ID dowolne), po przestawieniu na MF — 1522 dla nie-cyfr', async (b) => {
		const o1 = await b.c.document('receipt', receiptWith(eDocument('klient@example.invalid')));
		expect(o1.final?.json.request.status).toBe('DONE');
		b.printer.setFaults({ edocDefaultProtocol: 'MF' });
		const o2 = await b.c.document('receipt', receiptWith(eDocument('klient@example.invalid')));
		expect(o2.final?.json.request.error.code).toBe(1522);
		expect(paper(b.printer)).toBe(0);
		// jawny protokół wygrywa z konfiguracją w obie strony
		expect((await b.c.document('receipt', receiptWith(eDocument('klient@example.invalid', { protocol: 'NOVITUS' }))) ).final?.json.request.status).toBe('DONE');
		const o3 = await b.c.document('receipt', receiptWith(eDocument('12345678', { protocol: 'MF' })));
		expect(o3.final?.json.request.status).toBe('DONE');
		expect(edocs(b.printer).at(-1)!.lines.join('\n')).toContain('NoviAPI/MF');
		b.printer.setFaults({ edocDefaultProtocol: 'NOVITUS' });
		expect((await b.c.document('receipt', receiptWith(eDocument('abc', { protocol: 'MF' })))).final?.json.request.error.code).toBe(1522);
	});

	withPrinter('edocDefaultProtocol poza NOVITUS i MF: odmowa ustawienia', async (b) => {
		expect(() => b.printer.setFaults({ edocDefaultProtocol: 'XML' as never })).toThrow(/NOVITUS albo MF/);
		expect(b.printer.faults.edocDefaultProtocol).toBe('NOVITUS');
	});

	for (const code of [1521, 1523] as const) {
		withPrinter(`edocIdError ${code}: rozkaz kończy się ERROR ${code}, nic nie powstaje (ani papier, ani e-dokument); bez e_document ten sam paragon przechodzi`, async (b) => {
			b.printer.setFaults({ edocIdError: String(code) as '1521' | '1523' });
			const o = await b.c.document('receipt', receiptWith(eDocument('1234')));
			expect(o.final?.json.request.status).toBe('ERROR');
			expect(o.final?.json.request.error.code).toBe(code);
			expect([paper(b.printer), edocs(b.printer).length, b.printer.totals.receipts]).toEqual([0, 0, 0]);
			expect((await b.c.document('receipt', receiptWith(undefined))).final?.json.request.status).toBe('DONE');
		});
	}

	withPrinter('edocIdError: ustawienie spoza listy odrzucone; kontrolki mają przełączniki', async (b) => {
		expect(() => b.printer.setFaults({ edocIdError: '1524' as never })).toThrow(/1521 albo 1523/);
		const keys = b.printer.view().controls.map((c) => c.key);
		expect(keys).toEqual(expect.arrayContaining(['edocSendDelaySeconds', 'edocIdError', 'edocDefaultProtocol']));
	});

	withPrinter('edocSendDelaySeconds: e-paragon czeka na serwer w PENDING, zwykły paragon nie; po upływie DONE z e_document', async (b) => {
		b.printer.edocTimeScale = 1;
		b.printer.setFaults({ edocSendDelaySeconds: 0.4 });
		const plain = await b.c.document('receipt', receiptWith(undefined));
		expect(plain.final?.json.request.status).toBe('DONE');
		const post = await b.c.req('POST', '/api/v1/receipt', receiptWith(eDocument('a')));
		const id = post!.json.request.id;
		await b.c.req('PUT', `/api/v1/receipt/${id}`);
		const t0 = Date.now();
		const mid = await b.c.req('GET', `/api/v1/receipt/${id}`);
		expect(mid?.json.request.status).toBe('PENDING');
		expect(mid?.json.request.e_document).toBeUndefined(); // wynik wysyłki jeszcze nie istnieje
		expect(edocs(b.printer)).toHaveLength(0);
		const done = await b.c.settle('receipt', id);
		expect(done?.json.request.status).toBe('DONE');
		expect(done?.json.request.e_document.status).toBe('not_printed_and_sent');
		expect(Date.now() - t0).toBeGreaterThanOrEqual(350);
	});

	withPrinter('edocSendDelaySeconds domyślnie 30 s: serwer bez odpowiedzi czeka 30 s, osiągalny (też odrzucający ID) 2 s, wyłączona usługa nie czeka', async (b) => {
		expect(b.printer.faults.edocSendDelaySeconds).toBe(30);
		const slept: number[] = [];
		b.printer.edocTimeScale = 1;
		b.printer.sleep = async (ms) => void slept.push(ms);
		const run = async (faults: Record<string, boolean>) => {
			b.printer.setFaults({ edocServiceOff: false, edocServerDown: false, edocBadId: false, ...faults });
			slept.length = 0;
			await b.c.document('receipt', receiptWith(eDocument('a')));
			return [...slept];
		};
		expect(await run({})).toEqual([2000]);
		expect(await run({ edocBadId: true })).toEqual([2000]);
		expect(await run({ edocServerDown: true })).toEqual([30_000]);
		expect(await run({ edocServiceOff: true })).toEqual([]);
		b.printer.edocTimeScale = 0.1;
		expect(await run({ edocServerDown: true })).toEqual([3000]);
		expect((await b.c.document('receipt', receiptWith(undefined))).final?.json.request.status).toBe('DONE');
		expect(slept).toEqual([3000]); // zwykły paragon nie czeka
	});

	withPrinter('edocSendDelaySeconds nie opóźnia wyłączonej usługi: 1504 od razu', async (b) => {
		b.printer.setFaults({ edocSendDelaySeconds: 5, edocServiceOff: true });
		const t0 = Date.now();
		const o = await b.c.document('receipt', receiptWith(eDocument('a')));
		expect(o.final?.json.request.error.code).toBe(1504);
		expect(Date.now() - t0).toBeLessThan(2000);
	});

	withPrinter('edocSendDelaySeconds poza 0–120: odmowa ustawienia', async (b) => {
		expect(() => b.printer.setFaults({ edocSendDelaySeconds: 121 })).toThrow();
		expect(() => b.printer.setFaults({ edocSendDelaySeconds: -1 })).toThrow();
	});
});
