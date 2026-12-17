// Testy emulatora drukarki POSNET (TO-2015). Przykłady ramek i CRC pochodzą wprost
// z POT-I-DEV-37 (numer strony przy każdym), nie ze sterownika Front Desku.
import { describe, expect, test } from 'bun:test';
import {
	DLE,
	ETX,
	FrameStream,
	STX,
	crc16,
	decodeCp1250,
	encodeCp1250,
	errFrame,
	parseFrame,
	showBytes,
	wrapFrame
} from './protocol.ts';
import { Printer } from './printer.ts';
import { startPosnet } from './server.ts';
import { startWeb } from '../core/web.ts';
import { lr } from '../core/tape.ts';
import { createRig } from './scenario-client.ts';

/** Gniazdo POSNET i strona na losowych portach — jak `bun start --only posnet`. */
function startEmulator() {
	const tcp = startPosnet({ host: '127.0.0.1', port: 0 });
	const web = startWeb({ host: '127.0.0.1', port: 0, lan: false, devices: [tcp.printer] });
	return {
		printer: tcp.printer,
		printerPort: tcp.port,
		webPort: web.port!,
		stop: () => {
			tcp.stop();
			web.stop(true);
		}
	};
}

// Tablice crc16htab/crc16ltab z s. 12–13 specyfikacji i pętla z s. 13 — niezależny
// wzorzec dla bitowego crc16() (te same bajty, inny algorytm).
const SPEC_HTAB = '00102030405060708191a1b1c1d1e1f112023222524272629383b3a3d3c3f3e32434041464744454a5b58595e5f5c5d53626160676665646b7a79787f7e7d7c74858687808182838c9d9e9f98999a9b95a4a7a6a1a0a3a2adbcbfbeb9b8bbbab6c7c4c5c2c3c0c1cedfdcdddadbd8d9d7e6e5e4e3e2e1e0effefdfcfbfaf9f8f9181b1a1d1c1f1e110003020504070608393a3b3c3d3e3f30212223242526272b5a59585f5e5d5c53424140474645444a7b78797e7f7c7d72636061666764656d9c9f9e99989b9a95848786818083828cbdbebfb8b9babbb4a5a6a7a0a1a2a3afdedddcdbdad9d8d7c6c5c4c3c2c1c0cefffcfdfafbf8f9f6e7e4e5e2e3e0e1e';
const SPEC_LTAB = '0021426384a5c6e708294a6b8cadceef31107352b594f7d639187b5abd9cffde62432001e6c7a4856a4b2809eecfac8d53721130d7f695b45b7a1938dffe9dbcc4e586a740610223cced8eaf48690a2bf5d4b79671503312fddcbf9e79583b1aa687e4c522036041ae8feccd2a0b684997b6d5f4133251709fbeddfc1b3a597888a9caeb0c2d4e6f80a1c2e304254667b998fbda3d1c7f5eb190f3d235147756eacba8896e4f2c0de2c3a08166472405dbfa99b85f7e1d3cd3f291b0577615344c6d0e2fc8e98aab44650627c0e182a37d5c3f1ef9d8bb9a75543716f1d0b3922e0f6c4daa8be8c926076445a283e0c11f3e5d7c9bbad9f81736557493b2d1f0';
const hex = (s: string) => Uint8Array.from(s.match(/../g)!.map((b) => parseInt(b, 16)));
function specCrc(bytes: number[]): number {
	const htab = hex(SPEC_HTAB);
	const ltab = hex(SPEC_LTAB);
	let hi = 0;
	let lo = 0;
	for (const c of bytes) {
		const index = hi ^ c;
		hi = lo ^ htab[index];
		lo = ltab[index];
	}
	return (hi << 8) | lo;
}

const NOW = new Date(2026, 11, 17, 10, 30);
const TAB_CHAR = '\t';
/** Ramka z `|` zamiast TAB i poprawnym CRC. */
const fr = (s: string) => wrapFrame(encodeCp1250(s.replaceAll('|', TAB_CHAR)));

/** Wysyła rozkaz do drukarki i oddaje odpowiedź jako tekst z `|` zamiast TAB, bez wartości CRC. */
function ask(p: Printer, s: string, conn = 1) {
	const reply = p.handle(fr(s).slice(1, -1), conn);
	const text = reply.frame
		? showBytes(reply.frame.slice(1, -1)).replaceAll('<TAB>', '|').replace(/#[0-9A-F]{4}$/, '#')
		: null;
	return { text, reply };
}

const fresh = () => new Printer(() => NOW);

/** Paragon z jedną pozycją za [grosze] w slocie [vt]. */
function sell(p: Printer, name = 'Mleko', price = 245, vt = 2) {
	expect(ask(p, 'trinit|').text).toBe('trinit|#');
	expect(ask(p, `trline|na${name}|vt${vt}|pr${price}|`).text).toBe('trline|#');
	expect(ask(p, `trend|to${price}|`).text).toBe('trend|#');
}

describe('CRC and encoding (p. 12–14)', () => {
	test('123456789 gives 0x31C3 (p. 12)', () => {
		expect(crc16(encodeCp1250('123456789'))).toBe(0x31c3);
	});

	test('trinit TAB bm0 TAB gives 0x4825, the frame from p. 13', () => {
		const frame = wrapFrame(encodeCp1250('trinit\tbm0\t'));
		expect(showBytes(frame)).toBe('<STX>trinit<TAB>bm0<TAB>#4825<ETX>');
		const parsed = parseFrame(frame.slice(1, -1));
		expect(parsed.ok && parsed.id).toBe('trinit');
	});

	test('bitwise crc16 matches the loop and tables from the spec (p. 12–13)', () => {
		for (const text of ['Ala ma kota.', 'vatget\t', 'trline\tnaŻółć\tvt1\tpr100\t@0042\t', '']) {
			const bytes = encodeCp1250(text);
			expect(crc16(bytes)).toBe(specCrc(bytes));
		}
	});

	test('Polish letters survive CP1250 both ways', () => {
		const text = 'ąćęłńóśźżĄĆĘŁŃÓŚŹŻ €';
		expect(decodeCp1250(encodeCp1250(text))).toBe(text);
		expect(encodeCp1250('ą')).toEqual([0xb9]);
	});
});

describe('byte stream', () => {
	const stream = () => new FrameStream();
	const frames = (items: ReturnType<FrameStream['push']>) => items.filter((i) => i.kind === 'frame');

	test('two frames glued in one chunk', () => {
		const both = new Uint8Array([...fr('vatget|'), ...fr('sprn|')]);
		expect(frames(stream().push(both))).toHaveLength(2);
	});

	test('a frame in chunks (byte by byte) comes out only at ETX', () => {
		const s = stream();
		const bytes = fr('trinit|bm1|');
		let got = 0;
		bytes.forEach((b, i) => {
			const out = frames(s.push(Uint8Array.of(b)));
			got += out.length;
			if (i < bytes.length - 1) expect(got).toBe(0);
		});
		expect(got).toBe(1);
	});

	test('bare ACK and an orphan ETX are bytes outside a frame, the next frame passes', () => {
		const items = stream().push(new Uint8Array([0x06, ETX, ...fr('sprn|')]));
		expect(items.map((i) => i.kind)).toEqual(['garbage', 'frame']);
	});

	test('second STX before ETX: the last fragment counts', () => {
		const items = stream().push(new Uint8Array([STX, 0x41, ...fr('sprn|')]));
		const frame = items.find((i) => i.kind === 'frame');
		expect(frame && frame.kind === 'frame' && showBytes(frame.content)).toBe('sprn<TAB>#' + crc16(encodeCp1250('sprn\t')).toString(16).toUpperCase().padStart(4, '0'));
	});

	test('an OPS frame with a doubled DLE is one ops event', () => {
		const ops = [DLE, STX, 0x01, DLE, DLE, 0x03, 0x04, DLE, ETX];
		const items = stream().push(new Uint8Array([...ops, ...fr('sprn|')]));
		expect(items.map((i) => i.kind)).toEqual(['ops', 'frame']);
	});
});

describe('frame errors (p. 14, table p. 441)', () => {
	test('bad CRC gives ERR er5', () => {
		const frame = Uint8Array.from(fr('vatget|'));
		frame[frame.length - 2] ^= 1;
		const reply = fresh().handle(frame.slice(1, -1), 1);
		expect(showBytes(reply.frame!.slice(1, -1)).replaceAll('<TAB>', '|')).toMatch(/^ERR\|er5\|#/);
	});

	test('missing #CRC gives ERR er15', () => {
		const reply = fresh().handle(Uint8Array.from(encodeCp1250('vatget\t')), 1);
		expect(showBytes(reply.frame!.slice(1, -1)).replaceAll('<TAB>', '|')).toMatch(/^ERR\|er15\|#/);
	});

	test('unknown command gives ERR er1 with cm and token', () => {
		expect(ask(fresh(), 'foo|').text).toBe('ERR|er1|cmfoo|#');
		expect(ask(fresh(), 'foo|@0007|').text).toBe('ERR|@0007|er1|cmfoo|#');
	});

	test('missing mandatory field gives er2 with fd; bad amount gives er3', () => {
		const p = fresh();
		ask(p, 'trinit|');
		expect(ask(p, 'trline|vt0|pr100|').text).toBe('ERR|er2|cmtrline|fdna|#');
		expect(ask(p, 'trline|naX|vt0|pr12,34|').text).toBe('ERR|er3|cmtrline|fdpr|#');
	});

	test('token other than @four digits gives er4, a field without a mnemonic gives er6', () => {
		expect(ask(fresh(), 'vatget|@12|').text).toBe('ERR|er4|cmvatget|#');
		expect(ask(fresh(), 'vatget|x|').text).toBe('ERR|er6|cmvatget|#');
	});

	test('name longer than 80 characters gives er10 (p. 295)', () => {
		const p = fresh();
		ask(p, 'trinit|');
		expect(ask(p, `trline|na${'a'.repeat(81)}|vt0|pr100|`).text).toBe('ERR|er10|cmtrline|fdna|#');
		expect(ask(p, `trline|na${'a'.repeat(80)}|vt0|pr100|`).text).toBe('trline|#');
	});
});

describe('examples from the spec in receipt order', () => {
	test('s. 21, 275, 295, 325, 100, 211, 216, 221, 222, 326, 384, 93', () => {
		const p = fresh();
		expect(ask(p, 'vatget|').text).toBe('vatget|va23,00|vb8,00|vc5,00|vd0,00|ve101,00|vf101,00|vg100,00|#'); // s. 21
		expect(ask(p, 'trinit|bm1|').text).toBe('trinit|#'); // s. 275
		expect(ask(p, 'trline|naMleko|vt2|pr245|').text).toBe('trline|#'); // s. 295
		// s. 325: `trend to123 fp123` — kwota z przykładu nie zgadza się z paragonem 2,45 (uwaga 1).
		expect(ask(p, 'trend|to123|fp123|').text).toBe('trend|?2805#');
		expect(ask(p, 'trend|to245|fp245|').text).toBe('trend|#');
		expect(ask(p, 'eclastdocnoget|ty0|').text).toBe('eclastdocnoget|di1|#'); // s. 100
		expect(ask(p, 'dailyrep|da2007-02-19|').text).toBe('dailyrep|#'); // s. 211
		expect(ask(p, 'monthlyrep|da2021-06-19|').text).toBe('monthlyrep|#'); // s. 216
		expect(ask(p, 'hardwarecfgrep|').text).toBe('hardwarecfgrep|#'); // s. 221
		expect(ask(p, 'commcfgrep|').text).toBe('commcfgrep|#'); // s. 222
		expect(ask(p, 'prncancel|').text).toBe('prncancel|#'); // s. 326
		expect(ask(p, '!sprn|').text).toBe('sprn|pr0|#'); // s. 384
		expect(ask(p, 'rpt|@8765|').text).toBe('ERR|@8765|er13|cmrpt|#'); // s. 93
	});

	test('p. 93: rpt returns the reply to the command with the same token', () => {
		const p = fresh();
		expect(ask(p, 'currget|@8765|').text).toBe('ERR|@8765|er1|cmcurrget|#'); // nieobsługiwany — też trafia do bufora
		const first = ask(p, 'vatget|@8765|');
		expect(first.text).toContain('vatget|@8765|va23,00|');
		expect(ask(p, 'rpt|@8765|').text).toBe(first.text);
	});

	test('p. 93: the buffer holds 32 replies', () => {
		const p = fresh();
		for (let i = 1; i <= 33; i++) ask(p, `sprn|@${String(i).padStart(4, '0')}|`);
		expect(ask(p, 'rpt|@0001|').text).toBe('ERR|@0001|er13|cmrpt|#');
		expect(ask(p, 'rpt|@0002|').text).toContain('sprn|@0002|');
		expect(ask(p, 'rpt|@0033|').text).toContain('sprn|@0033|');
	});

	test('p. 93: the buffer also has a 1 KiB limit, so long replies push out the oldest', () => {
		const p = fresh();
		for (let i = 1; i <= 15; i++) ask(p, `vatget|@${String(i).padStart(4, '0')}|`);
		expect(ask(p, 'rpt|@0001|').text).toBe('ERR|@0001|er13|cmrpt|#');
		expect(ask(p, 'rpt|@0015|').text).toContain('vatget|@0015|');
	});
});

describe('receipt', () => {
	test('tape printout with VAT, total and document number', () => {
		const p = fresh();
		sell(p, 'Mleko ąę', 245, 2);
		const doc = p.tape[0];
		expect(doc.kind).toBe('receipt');
		expect(doc.lines.some((l) => l.includes('NIEFISKALNY — EMULATOR'))).toBe(true);
		expect(doc.lines.some((l) => /^Mleko ąę\s+1 x2,45 2,45C$/.test(l))).toBe(true);
		expect(doc.lines.some((l) => /^PTU C 5,00 %\s+0,12$/.test(l))).toBe(true);
		expect(doc.lines.some((l) => /^SUMA PLN\s+2,45$/.test(l))).toBe(true);
		expect(doc.lines.every((l) => [...l].length <= 40)).toBe(true);
	});

	test('trline without trinit gives ?2005, trinit during a transaction gives ?2038', () => {
		const p = fresh();
		expect(ask(p, 'trline|naX|vt0|pr100|').text).toBe('trline|?2005#');
		expect(ask(p, 'trend|to100|').text).toBe('trend|?2005#');
		ask(p, 'trinit|');
		expect(ask(p, 'trinit|').text).toBe('trinit|?2038#');
	});

	test('inactive rate, bad number, price 0, quantity 0, storno are refused', () => {
		const p = fresh();
		ask(p, 'trinit|');
		expect(ask(p, 'trline|naX|vt4|pr100|').text).toBe('trline|?2000#'); // E nieaktywna
		expect(ask(p, 'trline|naX|vt7|pr100|').text).toBe('trline|?2000#');
		expect(ask(p, 'trline|naX|vt0|pr0|').text).toBe('trline|?2006#');
		expect(ask(p, 'trline|naX|vt0|pr100|il0.000|').text).toBe('trline|?2007#');
		expect(ask(p, 'trline|naX|vt0|pr100|st1|').text).toBe('trline|?2063#');
	});

	test('wa must match price × quantity, with rounding tolerance', () => {
		const p = fresh();
		ask(p, 'trinit|');
		expect(ask(p, 'trline|naX|vt0|pr100|il2.000|wa150|').text).toBe('trline|?2802#');
		expect(ask(p, 'trline|naX|vt0|pr100|il2.000|wa200|').text).toBe('trline|#');
		expect(ask(p, 'trline|naX|vt0|pr245|il1.500|wa368|').text).toBe('trline|#'); // 367,5 → 368
		expect(ask(p, 'trline|naX|vt0|pr245|il1.500|wa369|').text).toBe('trline|?2802#');
	});

	test('trend: empty receipt gives ?1992, wrong total gives ?2805 (transaction stays), payment too small gives ?2054', () => {
		const p = fresh();
		ask(p, 'trinit|');
		expect(ask(p, 'trend|to0|').text).toBe('trend|?1992#');
		ask(p, 'trline|naX|vt0|pr100|');
		expect(ask(p, 'trend|to99|').text).toBe('trend|?2805#');
		expect(p.snapshot().transaction).toEqual({ lines: 1, total: 100 });
		expect(ask(p, 'trend|to100|fp50|').text).toBe('trend|?2054#');
		expect(ask(p, 'trend|to100|').text).toBe('trend|#');
		expect(p.snapshot().transaction).toBeNull();
	});

	test('prncancel after lines prints a cancelled receipt and frees the transaction', () => {
		const p = fresh();
		ask(p, 'trinit|');
		ask(p, 'trline|naX|vt0|pr100|');
		expect(ask(p, 'prncancel|').text).toBe('prncancel|#');
		expect(p.tape[0].kind).toBe('cancelled');
		expect(p.tape[0].lines.some((l) => l.includes('TRANSAKCJA ANULOWANA'))).toBe(true);
		expect(ask(p, 'trinit|').text).toBe('trinit|#');
		expect(ask(p, 'prncancel|').text).toBe('prncancel|#');
		expect(p.tape).toHaveLength(1); // pusta transakcja niczego nie drukuje
		expect(p.snapshot().counters.cancelled).toBe(1);
	});

	test('eclastdocnoget: last document number of a type, 0 when none, ?2917 for a bad type', () => {
		const p = fresh();
		expect(ask(p, 'eclastdocnoget|ty0|').text).toBe('eclastdocnoget|di0|#');
		sell(p);
		ask(p, 'dailyrep|da2026-12-17|');
		expect(ask(p, 'eclastdocnoget|ty0|').text).toBe('eclastdocnoget|di1|#');
		expect(ask(p, 'eclastdocnoget|ty4|').text).toBe('eclastdocnoget|di2|#');
		expect(ask(p, 'eclastdocnoget|').text).toBe('eclastdocnoget|di2|#');
		expect(ask(p, 'eclastdocnoget|ty14|').text).toBe('eclastdocnoget|?2917#');
		expect(ask(p, 'eclastdocnoget|tyx|').text).toBe('ERR|er3|cmeclastdocnoget|fdty|#');
	});

	test('vatget returns the rates set on the page; not all can be inactive', () => {
		const p = fresh();
		p.setVat(['22', '7,5', '-', '', 'zw', '0', '99.99']);
		expect(ask(p, 'vatget|').text).toBe('vatget|va22,00|vb7,50|vc101,00|vd101,00|ve100,00|vf0,00|vg99,99|#');
		expect(() => p.setVat(['-', '-', '-', '-', '-', '-', ''])).toThrow();
		expect(() => p.setVat(['100', '1', '1', '1', '1', '1', '1'])).toThrow();
		expect(() => p.setVat(['1'])).toThrow();
	});

	test('an HTML name stays text in the state (the page inserts it via textContent)', () => {
		const p = fresh();
		sell(p, '<script>alert(1)</script>', 100, 0);
		expect(p.tape[0].lines.some((l) => l.includes('<script>alert(1)</script>'.slice(0, 20)))).toBe(true);
	});
});

describe('payment forms: trpayment, trpaymentdelete, trpaymentcanc, trend fp/re (p. 314–320, 325)', () => {
	/** Transakcja z jedną pozycją 2,00 (vt1 = B 8%) — jak w przykładzie ze s. 314. */
	function open(p: Printer, price = 200) {
		ask(p, 'trinit|bm0|');
		ask(p, `trline|naJabłka|vt1|pr${price}|wa${price}|`);
	}
	const settlement = (p: Printer) => {
		const lines = p.tape.filter((d) => d.kind === 'receipt').at(-1)!.lines;
		return lines.slice(lines.findIndex((l) => l === 'ROZLICZENIE PŁATNOŚCI') + 1, -3);
	};

	test('the example from p. 314–315: card 5,00 and cash change 3,00 (re1)', () => {
		const p = fresh();
		open(p);
		expect(ask(p, 'trpayment|ty2|wa500|re0|').text).toBe('trpayment|#');
		expect(ask(p, 'trpayment|ty0|wa300|re1|').text).toBe('trpayment|#');
		expect(ask(p, 'trend|to200|re300|fp500|').text).toBe('trend|#');
		expect(settlement(p)).toEqual([lr('KARTA', '5,00 PLN'), lr('RESZTA GOTÓWKA', '3,00 PLN')]);
		expect(p.tape[0].lines).toContain(lr('SUMA PLN', '2,00'));
		expect(p.snapshot().transaction).toBeNull();
	});

	test('a receipt without trpayment settles in cash as before, also with trend fp', () => {
		const p = fresh();
		sell(p);
		expect(settlement(p)).toEqual([lr('GOTÓWKA', '2,45 PLN')]);
		open(p, 245);
		expect(ask(p, 'trend|to245|fp300|').text).toBe('trend|#');
		expect(settlement(p)).toEqual([lr('GOTÓWKA', '2,45 PLN')]);
	});

	test('several forms print in the order sent; na replaces the label except for cash (p. 314, note 2)', () => {
		const p = fresh();
		open(p, 1000);
		expect(ask(p, 'trpayment|ty2|wa300|naVisa|').text).toBe('trpayment|#');
		expect(ask(p, 'trpayment|ty3|wa200|').text).toBe('trpayment|#');
		expect(ask(p, 'trpayment|ty0|wa500|naNie drukuj|').text).toBe('trpayment|#');
		expect(ask(p, 'trend|to1000|fp1000|').text).toBe('trend|#');
		expect(settlement(p)).toEqual([lr('Visa', '3,00 PLN'), lr('CZEK', '2,00 PLN'), lr('GOTÓWKA', '5,00 PLN')]);
	});

	test('p. 325, note 5: payments above the amount without re give the change automatically', () => {
		const p = fresh();
		open(p);
		ask(p, 'trpayment|ty0|wa500|');
		expect(ask(p, 'trend|to200|').text).toBe('trend|#');
		expect(settlement(p)).toEqual([lr('GOTÓWKA', '5,00 PLN'), lr('RESZTA GOTÓWKA', '3,00 PLN')]);
	});

	test('trpayment needs a transaction with a line (?2005, ?2060 — wybór)', () => {
		const p = fresh();
		expect(ask(p, 'trpayment|ty2|wa100|').text).toBe('trpayment|?2005#');
		ask(p, 'trinit|');
		expect(ask(p, 'trpayment|ty2|wa100|').text).toBe('trpayment|?2060#');
	});

	test('field validation: type, amount, name length, flag (p. 314, 441–450)', () => {
		const p = fresh();
		open(p);
		expect(ask(p, 'trpayment|wa100|').text).toBe('ERR|er2|cmtrpayment|fdty|#');
		expect(ask(p, 'trpayment|ty2|').text).toBe('ERR|er2|cmtrpayment|fdwa|#');
		expect(ask(p, 'trpayment|tyx|wa100|').text).toBe('ERR|er3|cmtrpayment|fdty|#');
		expect(ask(p, 'trpayment|ty2|wa1,5|').text).toBe('ERR|er3|cmtrpayment|fdwa|#');
		expect(ask(p, 'trpayment|ty2|wa100|rex|').text).toBe('ERR|er3|cmtrpayment|fdre|#');
		expect(ask(p, `trpayment|ty2|wa100|na${'a'.repeat(26)}|`).text).toBe('ERR|er10|cmtrpayment|fdna|#');
		expect(ask(p, 'trpayment|ty1|wa100|').text).toBe('trpayment|?2705#'); // 1 = waluta, uwaga 1
		expect(ask(p, 'trpayment|ty9|wa100|').text).toBe('trpayment|?2705#');
		expect(ask(p, 'trpayment|ty2|wa0|').text).toBe('trpayment|?1962#');
		expect(ask(p, 'trpayment|ty2|wa10000000000|').text).toBe('trpayment|?1951#');
		for (const ty of [0, 2, 3, 4, 5, 6, 7, 8]) {
			expect(ask(p, `trpayment|ty${ty}|wa1|na${'a'.repeat(25)}|re0|`).text).toBe('trpayment|#');
			ask(p, 'trpaymentcanc|');
		}
	});

	test('payments cover the amount: another form is refused (?1953); change only once (?2094) and not above the payments (?1961)', () => {
		const p = fresh();
		open(p);
		expect(ask(p, 'trpayment|ty0|wa300|re1|').text).toBe('trpayment|?1961#'); // nic jeszcze nie wpłacono
		ask(p, 'trpayment|ty0|wa500|');
		expect(ask(p, 'trpayment|ty2|wa100|').text).toBe('trpayment|?1953#');
		expect(ask(p, 'trpayment|ty0|wa600|re1|').text).toBe('trpayment|?1961#');
		expect(ask(p, 'trpayment|ty0|wa300|re1|').text).toBe('trpayment|#');
		expect(ask(p, 'trpayment|ty0|wa1|re1|').text).toBe('trpayment|?2094#');
		ask(p, 'trpaymentcanc|');
		ask(p, 'trpayment|ty2|wa199|');
		expect(ask(p, 'trpayment|ty2|wa1|').text).toBe('trpayment|#'); // 1 grosz do końca: jeszcze nie pokryte
		expect(ask(p, 'trpayment|ty0|wa1|').text).toBe('trpayment|?1953#'); // pokryte co do grosza
	});

	test('trend checks fp and re against the forms sent (?2808, ?2809) and the amount (?2054)', () => {
		const p = fresh();
		open(p);
		ask(p, 'trpayment|ty2|wa500|');
		ask(p, 'trpayment|ty0|wa300|re1|');
		expect(ask(p, 'trend|to200|fp400|re300|').text).toBe('trend|?2808#');
		expect(ask(p, 'trend|to200|fp500|re200|').text).toBe('trend|?2809#');
		expect(p.snapshot().transaction).toEqual({ lines: 1, total: 200 }); // odmowa nie zamyka transakcji
		expect(ask(p, 'trend|to200|').text).toBe('trend|#'); // fp i re opcjonalne

		open(p);
		ask(p, 'trpayment|ty2|wa100|');
		expect(ask(p, 'trend|to200|fp100|').text).toBe('trend|?2054#'); // uwaga 3
		ask(p, 'trpaymentcanc|');
		ask(p, 'trpayment|ty2|wa500|');
		ask(p, 'trpayment|ty0|wa400|re1|'); // 500 − 400 < 200: reszta za duża
		expect(ask(p, 'trend|to200|').text).toBe('trend|?2054#');
		ask(p, 'trpaymentdelete|ty0|wa400|re1|');
		ask(p, 'trpayment|ty0|wa100|re1|'); // 500 − 100 > 200: reszta za mała (uwaga 4)
		expect(ask(p, 'trend|to200|').text).toBe('trend|?2809#');
	});

	test('trpaymentdelete removes one matching form, trpaymentcanc all (p. 316, 320)', () => {
		const p = fresh();
		open(p);
		expect(ask(p, 'trpaymentdelete|ty2|wa500|').text).toBe('trpaymentdelete|?2063#'); // wybór: nie ma czego usunąć
		ask(p, 'trpayment|ty2|wa500|naKarta|');
		expect(ask(p, 'trpaymentdelete|ty2|wa500|').text).toBe('trpaymentdelete|?2063#'); // inna nazwa
		expect(ask(p, 'trpaymentdelete|ty2|wa500|naKarta|').text).toBe('trpaymentdelete|#');
		expect(ask(p, 'trend|to200|fp500|').text).toBe('trend|#'); // brak form → jak bez trpayment
		expect(settlement(p)).toEqual([lr('GOTÓWKA', '2,00 PLN')]);

		open(p);
		ask(p, 'trpayment|ty2|wa100|');
		ask(p, 'trpayment|ty0|wa100|');
		expect(ask(p, 'trpaymentcanc|').text).toBe('trpaymentcanc|#');
		expect(ask(p, 'trend|to200|').text).toBe('trend|#');
		expect(settlement(p)).toEqual([lr('GOTÓWKA', '2,00 PLN')]);
		expect(ask(p, 'trpaymentcanc|').text).toBe('trpaymentcanc|?2005#');
		expect(ask(p, 'trpaymentdelete|ty2|wa1|').text).toBe('trpaymentdelete|?2005#');
	});

	test('prncancel and reset drop the forms; the next receipt starts clean', () => {
		const q = fresh();
		open(q);
		ask(q, 'trpayment|ty2|wa200|');
		q.reset();
		expect(q.snapshot().transaction).toBeNull();
		expect(ask(q, 'trpayment|ty2|wa200|').text).toBe('trpayment|?2005#');
		const p = fresh();
		open(p);
		ask(p, 'trpayment|ty2|wa200|');
		ask(p, 'prncancel|');
		open(p);
		expect(ask(p, 'trend|to200|').text).toBe('trend|#');
		expect(settlement(p)).toEqual([lr('GOTÓWKA', '2,00 PLN')]);
	});

	test('the shared scenario client pays by card through trpayment (S1 „forma płatności"), with change when over', async () => {
		const cases: [{ card: number; cash?: number }, string[]][] = [
			[{ card: 500, cash: 400 }, [lr('KARTA', '5,00 PLN'), lr('GOTÓWKA', '4,00 PLN')]],
			[{ card: 500, cash: 800 }, [lr('KARTA', '5,00 PLN'), lr('GOTÓWKA', '8,00 PLN'), lr('RESZTA GOTÓWKA', '4,00 PLN')]],
			[{ card: 900 }, [lr('KARTA', '9,00 PLN')]]
		];
		for (const [payment, expected] of cases) {
			const rig = await createRig(NOW);
			try {
				await rig.client.connect();
				await rig.client.open();
				await rig.client.line({ name: 'Chleb', qty: '2', slot: 1, price: 450 });
				expect(await rig.client.commit(900, payment)).toEqual({ ok: true });
				const lines = rig.tape().at(-1)!.lines;
				expect(lines.slice(lines.indexOf('ROZLICZENIE PŁATNOŚCI') + 1, -3)).toEqual(expected);
			} finally {
				rig.stop();
			}
		}
	});

	test('p. 100 is silent about eclastdocnoget in an open transaction: it answers, the number moves only at trend (wybór)', () => {
		const p = fresh();
		sell(p);
		open(p);
		ask(p, 'trpayment|ty2|wa200|');
		expect(ask(p, 'eclastdocnoget|ty0|').text).toBe('eclastdocnoget|di1|#');
		expect(ask(p, 'eclastdocnoget|').text).toBe('eclastdocnoget|di1|#');
		ask(p, 'trend|to200|');
		expect(ask(p, 'eclastdocnoget|ty0|').text).toBe('eclastdocnoget|di2|#');
	});
});

describe('reports', () => {
	test('two zero daily reports in a row give ?0382 (p. 211, note 1)', () => {
		const p = fresh();
		expect(ask(p, 'dailyrep|da2026-12-17|').text).toBe('dailyrep|#'); // pierwszy zerowy
		expect(ask(p, 'dailyrep|da2026-12-17|').text).toBe('dailyrep|?0382#');
		sell(p);
		expect(ask(p, 'dailyrep|da2026-12-17|').text).toBe('dailyrep|#'); // niezerowy
		expect(ask(p, 'dailyrep|da2026-12-17|').text).toBe('dailyrep|#'); // pierwszy zerowy po niezerowym
		expect(ask(p, 'dailyrep|da2026-12-17|').text).toBe('dailyrep|?0382#');
	});

	test('dailyrep: bad date gives er3, nonexistent gives ?2024; the report carries receipt totals', () => {
		const p = fresh();
		expect(ask(p, 'dailyrep|da17-12-2026|').text).toBe('ERR|er3|cmdailyrep|fdda|#');
		expect(ask(p, 'dailyrep|da2026-13-01|').text).toBe('dailyrep|?2024#');
		sell(p, 'Mleko', 1000, 0);
		ask(p, 'dailyrep|da2026-12-17|');
		const doc = p.tape.find((d) => d.kind === 'daily')!;
		expect(doc.lines.some((l) => /^PARAGONY\s+1$/.test(l))).toBe(true);
		expect(doc.lines.some((l) => /^ŁĄCZNA SPRZEDAŻ BRUTTO\s+10,00$/.test(l))).toBe(true);
		expect(doc.lines.some((l) => /^KWOTA PTU A\s+1,87$/.test(l))).toBe(true); // 10,00 przy 23% (s. 212)
	});

	test('monthlyrep sums daily reports of the month; su1 has no detail', () => {
		const p = fresh();
		sell(p, 'A', 1000, 0);
		ask(p, 'dailyrep|da2026-12-17|');
		sell(p, 'B', 500, 0);
		ask(p, 'dailyrep|da2026-12-17|');
		expect(ask(p, 'monthlyrep|da2026-12-01|su0|').text).toBe('monthlyrep|#');
		const full = p.tape.find((d) => d.kind === 'monthly')!;
		expect(full.lines.some((l) => /^RAPORT FISKALNY DOBOWY\s+2$/.test(l))).toBe(true);
		expect(full.lines.some((l) => /^ŁĄCZNA SPRZEDAŻ BRUTTO\s+15,00$/.test(l))).toBe(true);
		ask(p, 'monthlyrep|da2026-12-01|su1|');
		const summary = p.tape.filter((d) => d.kind === 'monthly')[1];
		expect(summary.lines.some((l) => l.startsWith('RAPORT FISKALNY DOBOWY'))).toBe(false);
		ask(p, 'monthlyrep|da2025-01-01|su1|');
		const empty = p.tape.filter((d) => d.kind === 'monthly')[2];
		expect(empty.lines.some((l) => /^ŁĄCZNA SPRZEDAŻ BRUTTO\s+0,00$/.test(l))).toBe(true);
	});

	test('configuration reports land on the tape as non-fiscal', () => {
		const p = fresh();
		ask(p, 'hardwarecfgrep|');
		ask(p, 'commcfgrep|');
		expect(p.tape.map((d) => d.kind)).toEqual(['config', 'config']);
	});
});

describe('faults', () => {
	test('mechanism error: sprn shows the code, printing is refused with ?0050, the transaction stays', () => {
		const p = fresh();
		p.setFaults({ mechanism: 5 });
		expect(ask(p, 'sprn|').text).toBe('sprn|pr5|#');
		expect(ask(p, 'dailyrep|da2026-12-17|').text).toBe('dailyrep|?0050#');
		expect(ask(p, 'hardwarecfgrep|').text).toBe('hardwarecfgrep|?0050#');
		ask(p, 'trinit|');
		ask(p, 'trline|naX|vt0|pr100|');
		expect(ask(p, 'trend|to100|').text).toBe('trend|?0050#');
		expect(p.tape).toHaveLength(0);
		p.setFaults({ mechanism: 0 });
		expect(ask(p, 'trend|to100|').text).toBe('trend|#');
	});

	test('refusal of a chosen command with a code, without executing it', () => {
		const p = fresh();
		p.setFaults({ refuseCommand: 'trinit', refuseCode: 2038 });
		expect(ask(p, 'trinit|').text).toBe('trinit|?2038#');
		expect(ask(p, 'trline|naX|vt0|pr100|').text).toBe('trline|?2005#'); // transakcja się nie otworzyła
	});

	test('delay comes back in the reply as delayMs', () => {
		const p = fresh();
		p.setFaults({ delaySeconds: 1.5 });
		expect(ask(p, 'vatget|').reply.delayMs).toBe(1500);
	});

	test('silence after trend: receipt printed, no frame, rpt replays it', () => {
		const p = fresh();
		p.setFaults({ silentAfterTrend: true });
		ask(p, 'trinit|');
		ask(p, 'trline|naX|vt0|pr100|');
		const trend = ask(p, 'trend|to100|@0042|');
		expect(trend.reply.frame).toBeNull();
		expect(trend.reply.close).toBe(false);
		expect(p.tape[0].kind).toBe('receipt');
		expect(ask(p, 'rpt|@0042|').text).toBe('trend|@0042|#');
	});

	test('drop after trend: receipt printed, connection to be closed', () => {
		const p = fresh();
		p.setFaults({ dropAfterTrend: true });
		ask(p, 'trinit|');
		ask(p, 'trline|naX|vt0|pr100|');
		const trend = ask(p, 'trend|to100|');
		expect(trend.reply).toMatchObject({ frame: null, close: true });
		expect(p.tape).toHaveLength(1);
	});

	test('silence and drop do not apply to a refused trend', () => {
		const p = fresh();
		p.setFaults({ silentAfterTrend: true, dropAfterTrend: true });
		ask(p, 'trinit|');
		ask(p, 'trline|naX|vt0|pr100|');
		expect(ask(p, 'trend|to1|').text).toBe('trend|?2805#');
	});

	test('bad CRC: every reply or trend only; the result fails the CRC check', () => {
		const p = fresh();
		p.setFaults({ badCrc: 'trend' });
		expect(parseFrame(ask(p, 'vatget|').reply.frame!.slice(1, -1)).ok).toBe(true);
		ask(p, 'trinit|');
		ask(p, 'trline|naX|vt0|pr100|');
		const bad = parseFrame(ask(p, 'trend|to100|').reply.frame!.slice(1, -1));
		expect(bad.ok).toBe(false);
		expect(p.tape).toHaveLength(1); // paragon wyszedł mimo zepsutej odpowiedzi
		p.setFaults({ badCrc: 'all' });
		expect(parseFrame(ask(p, 'vatget|').reply.frame!.slice(1, -1)).ok).toBe(false);
	});

	test('does not speak Online: silence on every frame', () => {
		const p = fresh();
		p.setFaults({ offline: true });
		expect(ask(p, 'vatget|').reply.frame).toBeNull();
		expect(ask(p, 'foo|').reply.frame).toBeNull();
	});

	test('invalid fault settings are rejected', () => {
		const p = fresh();
		expect(() => p.setFaults({ mechanism: 4 })).toThrow();
		expect(() => p.setFaults({ refuseCode: 0 })).toThrow();
		expect(() => p.setFaults({ delaySeconds: 500 })).toThrow();
		expect(() => p.setFaults({ badCrc: 'x' as never })).toThrow();
		expect(() => p.setFaults({ refuseCommand: 'a b' })).toThrow();
	});

	test('reset clears the tape and counters, keeps the faults', () => {
		const p = fresh();
		p.setFaults({ delaySeconds: 2 });
		sell(p);
		p.reset();
		expect(p.tape).toHaveLength(0);
		expect(p.snapshot().counters.documents).toBe(0);
		expect(p.faults.delaySeconds).toBe(2);
		expect(ask(p, 'eclastdocnoget|ty0|').text).toBe('eclastdocnoget|di0|#');
	});
});

describe('socket and page', () => {
	/** Klient TCP zbierający ramki; `closed` rozwiązuje się po zamknięciu połączenia. */
	async function connect(port: number) {
		const stream = new FrameStream();
		const frames: string[] = [];
		let closeResolve!: () => void;
		const closed = new Promise<void>((r) => (closeResolve = r));
		const socket = await Bun.connect({
			hostname: '127.0.0.1',
			port,
			socket: {
				data(_s, data) {
					for (const i of stream.push(data)) if (i.kind === 'frame') frames.push(showBytes(i.content).replaceAll('<TAB>', '|').replace(/#[0-9A-F]{4}$/, '#'));
				},
				close() {
					closeResolve();
				}
			}
		});
		const waitFor = async (n: number, ms = 3000) => {
			const end = Date.now() + ms;
			while (frames.length < n && Date.now() < end) await Bun.sleep(10);
			return frames.length >= n;
		};
		return { socket, frames, closed, waitFor };
	}

	test('a frame in two chunks, two glued, faults through the page', async () => {
		const emu = startEmulator();
		try {
			const c = await connect(emu.printerPort);
			const frame = fr('vatget|');
			c.socket.write(frame.slice(0, 4));
			await Bun.sleep(30);
			expect(c.frames).toHaveLength(0);
			c.socket.write(frame.slice(4));
			expect(await c.waitFor(1)).toBe(true);
			expect(c.frames[0]).toContain('vatget|va23,00|');

			c.socket.write(new Uint8Array([...fr('trinit|'), ...fr('sprn|')]));
			expect(await c.waitFor(3)).toBe(true);
			expect(c.frames.slice(1)).toEqual(['trinit|#', 'sprn|pr0|#']);

			const base = `http://127.0.0.1:${emu.webPort}`;
			const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
				fetch(base + path, { method: 'POST', headers: { origin: base, 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });

			// zerwanie po trend przez stronę
			expect((await post('/api/posnet/settings', { dropAfterTrend: true })).status).toBe(200);
			c.socket.write(new Uint8Array([...fr('trline|naX|vt0|pr100|'), ...fr('trend|to100|@0001|')]));
			await c.closed;
			expect(emu.printer.tape[0].kind).toBe('receipt');
			expect(((await (await fetch(base + '/api/state?device=posnet')).json()) as { tape: unknown[] }).tape).toHaveLength(1);
		} finally {
			emu.stop();
		}
	});

	test('the delay fault postpones the reply; later commands wait', async () => {
		const emu = startEmulator();
		try {
			emu.printer.setFaults({ delaySeconds: 0.4 });
			const c = await connect(emu.printerPort);
			const t0 = Date.now();
			c.socket.write(new Uint8Array([...fr('sprn|'), ...fr('sprn|')]));
			expect(await c.waitFor(1)).toBe(true);
			expect(Date.now() - t0).toBeGreaterThanOrEqual(380);
			expect(await c.waitFor(2)).toBe(true);
			expect(Date.now() - t0).toBeGreaterThanOrEqual(780);
			c.socket.end();
		} finally {
			emu.stop();
		}
	});

	test('OPS and bytes outside a frame go to the journal, with no reply', async () => {
		const emu = startEmulator();
		try {
			const c = await connect(emu.printerPort);
			c.socket.write(new Uint8Array([DLE, STX, 0x01, 0x02, DLE, ETX, 0x06]));
			await Bun.sleep(150);
			expect(c.frames).toHaveLength(0);
			const info = emu.printer.journal.map((j) => j.text).join('\n');
			expect(info).toContain('Ramka OPS');
			expect(info).toContain('Bajty poza ramką Online');
			c.socket.end();
		} finally {
			emu.stop();
		}
	});

	test('page: CSP with a nonce, no innerHTML, POST only with Origin matching Host and JSON', async () => {
		const emu = startEmulator();
		try {
			const base = `http://127.0.0.1:${emu.webPort}`;
			const page = await fetch(base + '/');
			const csp = page.headers.get('content-security-policy')!;
			expect(csp).toContain("default-src 'none'");
			expect(csp).toMatch(/script-src 'nonce-[^']+'/);
			const html = await page.text();
			expect(html).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(/);
			expect(html).toContain('textContent');
			expect(html).not.toContain('__NONCE__');

			const body = JSON.stringify({ mechanism: 5 });
			const json = { 'content-type': 'application/json' };
			expect((await fetch(base + '/api/posnet/settings', { method: 'POST', headers: json, body })).status).toBe(403); // brak Origin
			expect((await fetch(base + '/api/posnet/settings', { method: 'POST', headers: { ...json, origin: 'http://evil.example' }, body })).status).toBe(403);
			expect((await fetch(base + '/api/posnet/settings', { method: 'POST', headers: { origin: base, 'content-type': 'text/plain' }, body })).status).toBe(415);
			expect(emu.printer.faults.mechanism).toBe(0);
			expect((await fetch(base + '/api/posnet/settings', { method: 'POST', headers: { ...json, origin: base }, body })).status).toBe(200);
			expect(emu.printer.faults.mechanism).toBe(5);
			expect((await fetch(base + '/api/posnet/settings', { method: 'GET' })).status).toBe(405);
			const bad = await fetch(base + '/api/posnet/vat', { method: 'POST', headers: { ...json, origin: base }, body: JSON.stringify({ values: ['x', '', '', '', '', '', ''] }) });
			expect(bad.status).toBe(400);
			expect(((await bad.json()) as { error: string }).error).toContain('Stawka A');
			expect((await fetch(base + '/api/posnet/reset', { method: 'POST', headers: { ...json, origin: base }, body: '{}' })).status).toBe(200);
		} finally {
			emu.stop();
		}
	});

	test('without --lan the page rejects a foreign Host header (DNS rebinding)', async () => {
		const emu = startEmulator();
		try {
			const res = await fetch(`http://127.0.0.1:${emu.webPort}/api/state?device=posnet`, { headers: { host: 'evil.example' } });
			expect(res.status).toBe(421);
		} finally {
			emu.stop();
		}
	});

	test('errFrame and reply frames have a valid CRC', () => {
		const parsed = parseFrame(errFrame('0001', 5, 'trend').slice(1, -1));
		expect(parsed.ok).toBe(true);
		expect(parsed.ok && parsed.id).toBe('ERR');
	});
});
