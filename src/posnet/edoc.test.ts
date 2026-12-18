// Testy e-dokumentu (eParagon) w emulatorze POSNET Online — POT-I-DEV-37, rozdział „Polecenia
// eDokument” (s. 328–358), `eparagonrep` (s. 228) i błędy 4250–4277 (s. 450). Sumy CRC literałów
// policzył osobny skrypt Pythona (XMODEM: poly 0x1021, start 0, kontrola `123456789` → 0x31C3),
// nie funkcje z repo. Zachowania, których dokument nie opisuje, są oznaczone „wybór” (docs/posnet.md).
import { describe, expect, test } from 'bun:test';
import { Printer } from './printer.ts';
import { encodeCp1250, showBytes, wrapFrame } from './protocol.ts';
import { RESERVED_DATE } from './edoc.ts';
import { startPosnet } from './server.ts';
import { startWeb } from '../core/web.ts';

const NOW = new Date(2026, 11, 17, 10, 30);
const fr = (s: string) => wrapFrame(encodeCp1250(s.replaceAll('|', '\t')));
/**
 * Drukarka w wariancie najprostszym: `trend` z IDZ kończy wysyłkę od razu (`edocSendDelaySeconds` 0). Domyślne ustawienie to wariant
 * gorszy (odpowiedź po próbie wysyłki, rekord st0 w trakcie) — jego testy są w „czas wysyłki” i w scenariuszu S8 (src/core/scenarios.test.ts).
 */
const fresh = () => {
	const p = new Printer(() => NOW);
	p.setFaults({ edocSendDelaySeconds: 0 });
	return p;
};

/** Rozkaz → odpowiedź jako tekst z `|` zamiast TAB, bez sumy CRC (`null` — cisza). */
function ask(p: Printer, s: string, conn = 1) {
	const reply = p.handle(fr(s).slice(1, -1), conn);
	return reply.frame ? showBytes(reply.frame.slice(1, -1)).replaceAll('<TAB>', '|').replace(/#[0-9A-F]{4}$/, '#') : null;
}
const raw = (p: Printer, s: string) => showBytes(p.handle(fr(s).slice(1, -1), 1).frame!);

const sell = (p: Printer, price = 245) => {
	expect(ask(p, 'trinit|')).toBe('trinit|#');
	expect(ask(p, `trline|naMleko|vt2|pr${price}|`)).toBe('trline|#');
	expect(ask(p, `trend|to${price}|`)).toBe('trend|#');
};
const kinds = (p: Printer) => p.tape.map((d) => d.kind);
const rec = (p: Printer, hd: number) => ask(p, `eparagonbufferget|hd${hd}|`)!;

describe('literały ramek (s. 328–358)', () => {
	test('eparagonstatusget: ramka z przykładu s. 331 → st1, bajty i CRC', () => {
		expect(raw(fresh(), 'eparagonstatusget|')).toBe('<STX>eparagonstatusget<TAB>st1<TAB>#FA4D<ETX>');
		expect(showBytes(fr('eparagonstatusget|'))).toBe('<STX>eparagonstatusget<TAB>#E15F<ETX>');
	});

	test('eparagonidznext: ramka z przykładu s. 334 → ha1 (zakres `ha` wg s. 334 to pełny `uint32`)', () => {
		expect(showBytes(fr('eparagonidznext|id11|adeparag.mf.gov.pl|'))).toBe('<STX>eparagonidznext<TAB>id11<TAB>adeparag.mf.gov.pl<TAB>#8BA2<ETX>');
		expect(raw(fresh(), 'eparagonidznext|id11|adeparag.mf.gov.pl|')).toBe('<STX>eparagonidznext<TAB>ha1<TAB>#D518<ETX>');
	});

	test('eparagonidznext po raz drugi → ?4258 (s. 450), bajty odmowy', () => {
		const p = fresh();
		ask(p, 'eparagonidznext|id11|');
		expect(raw(p, 'eparagonidznext|id12|')).toBe('<STX>eparagonidznext<TAB>?4258#96B3<ETX>');
	});

	test('eparagonconnectiontest → ap0, ht200, cu0 (s. 352)', () => {
		expect(raw(fresh(), 'eparagonconnectiontest|')).toBe('<STX>eparagonconnectiontest<TAB>ap0<TAB>ht200<TAB>cu0<TAB>#9101<ETX>');
	});

	test('eparagonbuffersummaryget: odpowiedź z przykładu s. 358 (fr470 ne10 ok10 fi10 ft0 re0)', () => {
		const p = fresh();
		const base = { ad: 'https://x', id: 'a', di: 1, rd: RESERVED_DATE, uc: '', hc: 0, cc: 0, ac: 0, sd: RESERVED_DATE, pr: false, body: [] as string[], doc: null } as const;
		for (const st of [0, 1, 2] as const) for (let i = 0; i < 10; i++) p.edoc.buffer.push({ ...base, ha: p.edoc.buffer.length + 1, st });
		expect(raw(p, 'eparagonbuffersummaryget|')).toBe('<STX>eparagonbuffersummaryget<TAB>fr470<TAB>ne10<TAB>ok10<TAB>fi10<TAB>ft0<TAB>re0<TAB>#635D<ETX>');
	});
});

describe('stan usługi (s. 331–332)', () => {
	test('domyślnie aktywna (wybór); statusset zmienia, awaria „usługa wyłączona” wygrywa', () => {
		const p = fresh();
		expect(ask(p, 'eparagonstatusget|')).toBe('eparagonstatusget|st1|#');
		expect(ask(p, 'eparagonstatusset|st0|')).toBe('eparagonstatusset|#');
		expect(ask(p, 'eparagonstatusget|')).toBe('eparagonstatusget|st0|#');
		ask(p, 'eparagonstatusset|st1|');
		p.setFaults({ edocServiceOff: true });
		expect(ask(p, 'eparagonstatusget|')).toBe('eparagonstatusget|st0|#');
	});

	test('statusset bez st → ERR er2; BOOL spoza zbioru → ERR er3 (s. 14)', () => {
		const p = fresh();
		expect(ask(p, 'eparagonstatusset|')).toMatch(/^ERR\|er2\|cmeparagonstatusset\|fdst\|#$/);
		expect(ask(p, 'eparagonstatusset|st2|')).toMatch(/^ERR\|er3\|/);
	});

	test('eparagondefaultset/get: adres bez https:// dostaje przedrostek, wielkie litery przedrostka → małe (s. 330 uw. 3–4)', () => {
		const p = fresh();
		expect(ask(p, 'eparagondefaultset|adHTTPS://Eparag.example|ct2|tp' + 'ab'.repeat(20) + '|gi1|ft0|td1|hd0|ex0|gb1|ts20|tt40|')).toBe('eparagondefaultset|#');
		expect(ask(p, 'eparagondefaultget|')).toBe(`eparagondefaultget|adhttps://Eparag.example|ct2|tp${'ab'.repeat(20)}|gi1|ft0|td1|hd0|ex0|gb1|ts20|tt40|#`);
		expect(ask(p, 'eparagondefaultset|adeparag.mf.gov.pl|ct1|')).toBe('eparagondefaultset|#');
		expect(ask(p, 'eparagondefaultget|')).toContain('|adhttps://eparag.mf.gov.pl|ct1|');
	});

	test('eparagondefaultset: długość adresu 80/72 (s. 329), typ certyfikatu, odcisk, czasy 0–120', () => {
		const p = fresh();
		const host = (n: number) => 'a'.repeat(n);
		expect(ask(p, `eparagondefaultset|ad${host(72)}|`)).toBe('eparagondefaultset|#');
		expect(ask(p, `eparagondefaultset|ad${host(73)}|`)).toBe('eparagondefaultset|?4259#');
		expect(ask(p, `eparagondefaultset|adhttps://${host(72)}|`)).toBe('eparagondefaultset|#');
		expect(ask(p, `eparagondefaultset|adhttps://${host(73)}|`)).toBe('eparagondefaultset|?4259#');
		expect(ask(p, 'eparagondefaultset|ad|')).toBe('eparagondefaultset|?4272#');
		expect(ask(p, 'eparagondefaultset|adhttp://x.pl|')).toBe('eparagondefaultset|?4255#');
		expect(ask(p, 'eparagondefaultset|ct3|')).toBe('eparagondefaultset|?4260#');
		expect(ask(p, 'eparagondefaultset|tp123|')).toBe('eparagondefaultset|?4271#');
		expect(ask(p, 'eparagondefaultset|ts121|')).toBe('eparagondefaultset|?2063#');
	});
});

describe('deklaracja IDZ (s. 333–335)', () => {
	test('idznext przed trinit: rekord zarezerwowany st4, rd/sd z uwagi 2 (s. 346), di0, pr0', () => {
		const p = fresh();
		expect(ask(p, 'eparagonidznext|id11|adeparag.mf.gov.pl|')).toBe('eparagonidznext|ha1|#');
		expect(rec(p, 1)).toBe(`eparagonbufferget|adhttps://eparag.mf.gov.pl|di0|id11|hd1|rd${RESERVED_DATE}|uc|hc0|cc0|ac0|st4|sd${RESERVED_DATE}|pr0|#`);
		expect(RESERVED_DATE).toBe('2000-01-01T01:00:00+01:00');
	});

	test('idznext bez ad: adres serwera domyślnego (s. 334 uw. 3)', () => {
		const p = fresh();
		ask(p, 'eparagonidznext|idABC|');
		expect(rec(p, 1)).toContain('|adhttps://eparagon.emulator.invalid|');
	});

	test('idznext: id wymagane (er2), do 128 znaków (er10), pusty → ?4277, druga deklaracja → ?4258', () => {
		const p = fresh();
		expect(ask(p, 'eparagonidznext|')).toMatch(/^ERR\|er2\|cmeparagonidznext\|fdid\|#$/);
		expect(ask(p, `eparagonidznext|id${'x'.repeat(129)}|`)).toMatch(/^ERR\|er10\|/);
		expect(ask(p, 'eparagonidznext|id|')).toBe('eparagonidznext|?4277#');
		expect(ask(p, `eparagonidznext|id${'x'.repeat(128)}|`)).toBe('eparagonidznext|ha1|#');
		expect(ask(p, 'eparagonidznext|idB|')).toBe('eparagonidznext|?4258#');
	});

	test('idznext z błędnym adresem: ?4255, ?4259, ?4272 — rekord nie powstaje', () => {
		const p = fresh();
		expect(ask(p, 'eparagonidznext|id1|adftp://x|')).toBe('eparagonidznext|?4255#');
		expect(ask(p, `eparagonidznext|id1|ad${'a'.repeat(73)}|`)).toBe('eparagonidznext|?4259#');
		expect(ask(p, 'eparagonidznext|id1|ad|')).toBe('eparagonidznext|?4272#');
		expect(ask(p, 'eparagonbuffersummaryget|')).toBe('eparagonbuffersummaryget|fr500|ne0|ok0|fi0|ft0|re0|#');
	});

	test('idznext między trinit a trend dotyczy obecnego dokumentu (s. 334 uw. 2)', () => {
		const p = fresh();
		ask(p, 'trinit|');
		ask(p, 'trline|naMleko|vt2|pr245|');
		expect(ask(p, 'eparagonidznext|id11|')).toBe('eparagonidznext|ha1|#');
		expect(ask(p, 'trend|to245|')).toBe('trend|#');
		expect(rec(p, 1)).toContain('|st1|');
		expect(p.tape.map((d) => d.kind)).toEqual(['edoc']);
	});

	test('idzcancel kasuje deklarację i rekord (s. 333); bez deklaracji — zwykłe potwierdzenie (wybór)', () => {
		const p = fresh();
		expect(ask(p, 'eparagonidzcancel|')).toBe('eparagonidzcancel|#');
		ask(p, 'eparagonidznext|id11|');
		expect(ask(p, 'eparagonidzcancel|')).toBe('eparagonidzcancel|#');
		expect(ask(p, 'eparagonbufferget|hd1|')).toBe('eparagonbufferget|?2063#');
		sell(p);
		expect(kinds(p)).toEqual(['receipt']); // paragon bez e-dokumentu
		expect(ask(p, 'eparagonidznext|id12|')).toBe('eparagonidznext|ha2|#'); // numer eDokumentu rośnie, nie wraca
	});

	test('wybór: deklaracja przeżywa anulowanie transakcji — kolejny paragon trafi do tego klienta, dopóki sterownik nie wyśle idzcancel', () => {
		const p = fresh();
		ask(p, 'eparagonidznext|idStary|');
		ask(p, 'trinit|');
		ask(p, 'trline|naMleko|vt2|pr245|');
		expect(ask(p, 'prncancel|')).toBe('prncancel|#');
		expect(rec(p, 1)).toContain('|st4|');
		sell(p);
		expect(rec(p, 1)).toContain('|idStary|hd1|');
		expect(rec(p, 1)).toContain('|st1|');
	});

	test('eDokument tylko dla trend: trend odrzucony zostawia deklarację (transakcja dalej otwarta)', () => {
		const p = fresh();
		ask(p, 'eparagonidznext|id11|');
		ask(p, 'trinit|');
		ask(p, 'trline|naMleko|vt2|pr245|');
		expect(ask(p, 'trend|to999|')).toBe('trend|?2805#');
		expect(rec(p, 1)).toContain('|st4|');
		expect(ask(p, 'trend|to245|')).toBe('trend|#');
		expect(rec(p, 1)).toContain('|st1|');
	});
});

describe('wysyłka e-dokumentu przy trend', () => {
	test('udana: brak papieru, rekord st1 pr0 hc200, wpis e-dokumentu na taśmie, liczniki jak przy zwykłym paragonie', () => {
		const p = fresh();
		ask(p, 'eparagonidznext|id11|');
		sell(p);
		expect(kinds(p)).toEqual(['edoc']);
		expect(rec(p, 1)).toMatch(/^eparagonbufferget\|adhttps:\/\/eparagon\.emulator\.invalid\|di1\|id11\|hd1\|rd\d{4}-12-17T10:30:00[+-]\d\d:\d\d\|uc\|hc200\|cc0\|ac0\|st1\|sd\d{4}-12-17T10:30:00[+-]\d\d:\d\d\|pr0\|#$/);
		expect(p.totals.receipts).toBe(1);
		expect(ask(p, 'eclastdocnoget|ty0|')).toBe('eclastdocnoget|di1|#');
		const doc = p.tape[0];
		expect(doc.lines).toContain('IDZ: 11');
		expect(doc.lines.find((l) => l.startsWith('Papier'))).toContain('NIE (tylko elektroniczny)');
		expect(doc.lines.some((l) => l.includes('Mleko'))).toBe(true); // treść e-paragonu, bo nie wyszedł na papierze
	});

	test('serwer nieosiągalny: paragon drukowany (s. 330 uw. 5), rekord st2 pr1 cc7, wpis na taśmie z papierem TAK', () => {
		const p = fresh();
		p.setFaults({ edocServerDown: true });
		ask(p, 'eparagonidznext|id11|');
		sell(p);
		expect(kinds(p)).toEqual(['receipt', 'edoc']);
		expect(rec(p, 1)).toContain('|hc0|cc7|ac1|st2|');
		expect(rec(p, 1)).toMatch(/\|pr1\|#$/);
		expect(ask(p, 'eparagonbuffersummaryget|')).toBe('eparagonbuffersummaryget|fr499|ne0|ok0|fi1|ft0|re0|#');
		expect(p.tape[1].lines.find((l) => l.startsWith('Papier'))).toContain('TAK');
	});

	test('retry po powrocie serwera: st2 → st1, pr zostaje 1 (papier już wyszedł), wpis na taśmie zaktualizowany', () => {
		const p = fresh();
		p.setFaults({ edocServerDown: true });
		ask(p, 'eparagonidznext|id11|');
		sell(p);
		expect(p.retryEdocuments()).toBe(0); // serwer dalej nieosiągalny
		p.setFaults({ edocServerDown: false });
		expect(p.retryEdocuments()).toBe(1);
		expect(rec(p, 1)).toContain('|hc200|cc0|ac0|st1|');
		expect(rec(p, 1)).toMatch(/\|pr1\|#$/);
		expect(p.tape[1].lines.find((l) => l.startsWith('Stan wysyłki'))).toContain('WYSŁANY');
	});

	test('usługa wyłączona (wybór): idznext przyjęty, paragon drukowany, rekord st3 bez ponowień', () => {
		const p = fresh();
		ask(p, 'eparagonstatusset|st0|');
		expect(ask(p, 'eparagonidznext|id11|')).toBe('eparagonidznext|ha1|#');
		sell(p);
		expect(kinds(p)).toEqual(['receipt', 'edoc']);
		expect(rec(p, 1)).toContain('|hc0|cc0|ac1|st3|');
		expect(rec(p, 1)).toMatch(/\|pr1\|#$/);
		p.setFaults({ edocServerDown: false });
		expect(p.retryEdocuments()).toBe(0);
	});

	test('serwer odrzuca identyfikator (wybór): st3, hc400, paragon drukowany, bez ponowień', () => {
		const p = fresh();
		p.setFaults({ edocBadId: true });
		ask(p, 'eparagonidznext|idzly|');
		sell(p);
		expect(kinds(p)).toEqual(['receipt', 'edoc']);
		expect(rec(p, 1)).toContain('|hc400|cc0|ac1|st3|');
		expect(p.retryEdocuments()).toBe(0);
	});

	test('priorytet awarii: usługa wyłączona przed serwerem nieosiągalnym przed złym identyfikatorem', () => {
		const p = fresh();
		p.setFaults({ edocServiceOff: true, edocServerDown: true, edocBadId: true });
		ask(p, 'eparagonidznext|id11|');
		sell(p);
		expect(rec(p, 1)).toContain('|ac1|st3|');
		expect(rec(p, 1)).toContain('|hc0|cc0|');
	});

	test('zerwanie albo cisza po trend nie psują stanu e-dokumentu: po ponownym połączeniu rekord ma st1', () => {
		for (const fault of ['dropAfterTrend', 'silentAfterTrend'] as const) {
			const p = fresh();
			p.setFaults({ [fault]: true });
			ask(p, 'eparagonidznext|id11|');
			ask(p, 'trinit|');
			ask(p, 'trline|naMleko|vt2|pr245|');
			expect(ask(p, 'trend|to245|')).toBeNull();
			p.setFaults({ [fault]: false });
			expect(rec(p, 1)).toContain('|st1|');
			expect(p.totals.receipts).toBe(1);
			expect(ask(p, 'eclastdocnoget|ty0|')).toBe('eclastdocnoget|di1|#'); // numer tylko jeden raz
		}
	});

	test('papier przy braku e-dokumentu bez zmian: zwykły paragon nie zostawia wpisu edoc', () => {
		const p = fresh();
		sell(p);
		expect(kinds(p)).toEqual(['receipt']);
		expect(ask(p, 'eparagonbuffersummaryget|')).toBe('eparagonbuffersummaryget|fr500|ne0|ok0|fi0|ft0|re0|#');
	});

	test('mechanizm w błędzie: trend odmawia (?0050), deklaracja i rekord zostają zarezerwowane', () => {
		const p = fresh();
		p.setFaults({ mechanism: 5 });
		ask(p, 'eparagonidznext|id11|');
		ask(p, 'trinit|');
		ask(p, 'trline|naMleko|vt2|pr245|');
		expect(ask(p, 'trend|to245|')).toBe('trend|?0050#');
		expect(rec(p, 1)).toContain('|st4|');
		expect(p.tape).toHaveLength(0);
	});
});

describe('eparagonidzprev (s. 335)', () => {
	test('bez poprzedniego dokumentu → ?4000; w transakcji → ?2038 (wybór)', () => {
		const p = fresh();
		expect(ask(p, 'eparagonidzprev|id11|')).toBe('eparagonidzprev|?4000#');
		ask(p, 'trinit|');
		expect(ask(p, 'eparagonidzprev|id11|')).toBe('eparagonidzprev|?2038#');
	});

	test('po paragonie: e-dokument z poprzedniego dokumentu, papier już wyszedł (pr1), st1; drugi raz → ?4257', () => {
		const p = fresh();
		sell(p);
		expect(ask(p, 'eparagonidzprev|id11|adeparag.mf.gov.pl|')).toBe('eparagonidzprev|ha1|#');
		expect(rec(p, 1)).toMatch(/\|di1\|id11\|hd1\|rd\S+\|uc\|hc200\|cc0\|ac0\|st1\|sd\S+\|pr1\|#$/);
		expect(kinds(p)).toEqual(['receipt', 'edoc']);
		expect(ask(p, 'eparagonidzprev|id12|')).toBe('eparagonidzprev|?4257#');
	});

	test('idzprev przy serwerze nieosiągalnym: rekord st2, ponowienie po powrocie serwera', () => {
		const p = fresh();
		sell(p);
		p.setFaults({ edocServerDown: true });
		expect(ask(p, 'eparagonidzprev|id11|')).toBe('eparagonidzprev|ha1|#');
		expect(rec(p, 1)).toContain('|st2|');
		p.setFaults({ edocServerDown: false });
		p.retryEdocuments();
		expect(rec(p, 1)).toContain('|st1|');
	});

	test('wybór: ostatni dokument to nie paragon (raport) → ?2917; trwająca deklaracja → ?4258', () => {
		const p = fresh();
		sell(p);
		expect(ask(p, 'dailyrep|da2026-12-17|')).toBe('dailyrep|#');
		expect(ask(p, 'eparagonidzprev|id11|')).toBe('eparagonidzprev|?2917#');
		const q = fresh();
		sell(q);
		ask(q, 'eparagonidznext|id1|');
		expect(ask(q, 'eparagonidzprev|id2|')).toBe('eparagonidzprev|?4258#');
	});
});

describe('bufor (s. 345–358)', () => {
	test('eparagonbufferget: nieznany hd → ?2063 (wybór), brak hd → ERR er2', () => {
		const p = fresh();
		expect(ask(p, 'eparagonbufferget|hd99|')).toBe('eparagonbufferget|?2063#');
		expect(ask(p, 'eparagonbufferget|')).toMatch(/^ERR\|er2\|/);
	});

	test('bufferdelrec kasuje rekord, bufferdelall — wszystkie (także zarezerwowany); freecnt i summary', () => {
		const p = fresh();
		ask(p, 'eparagonidznext|ida|');
		sell(p);
		ask(p, 'eparagonidznext|idb|');
		expect(ask(p, 'eparagonbufferfreecntget|')).toBe('eparagonbufferfreecntget|rc498|#');
		expect(ask(p, 'eparagonbuffersummaryget|')).toBe('eparagonbuffersummaryget|fr498|ne0|ok1|fi0|ft0|re1|#');
		expect(ask(p, 'eparagonbufferdelrec|hd1|')).toBe('eparagonbufferdelrec|#');
		expect(ask(p, 'eparagonbufferdelrec|hd1|')).toBe('eparagonbufferdelrec|?2063#');
		expect(ask(p, 'eparagonbufferdelall|')).toBe('eparagonbufferdelall|#');
		expect(ask(p, 'eparagonbufferfreecntget|')).toBe('eparagonbufferfreecntget|rc500|#');
		sell(p); // deklaracja „b” skasowana razem z buforem — paragon zwykły
		expect(kinds(p).at(-1)).toBe('receipt');
	});

	const fill = (p: Printer, states: number[]) => {
		const base = { ad: 'https://x', id: 'a', di: 1, rd: RESERVED_DATE, uc: '', hc: 0, cc: 0, ac: 0, sd: RESERVED_DATE, pr: false, body: [] as string[], doc: null } as const;
		for (const st of states) p.edoc.buffer.push({ ...base, ha: p.edoc.buffer.length + 1, st: st as 0 | 1 | 2 | 3 | 4 });
	};

	test('pełny bufor 500: nadpisuje najstarszy rekord st1/st3 poza ostatnimi 10 (s. 355 uw. 2)', () => {
		const p = fresh();
		fill(p, Array.from({ length: 500 }, (_, i) => (i < 5 ? 2 : 1)));
		p.edoc.nextHa = 501;
		expect(ask(p, 'eparagonidznext|id1|')).toBe('eparagonidznext|ha501|#');
		expect(p.edoc.buffer).toHaveLength(500);
		expect(p.edoc.buffer.some((r) => r.ha === 6)).toBe(false); // najstarszy z st1 (ha 1–5 to st2)
		expect(p.edoc.buffer.some((r) => r.ha === 1)).toBe(true);
	});

	test('pełny bufor: rekordy st2 nadpisywane tylko przy ov1; same st0/st2/st4 → ?4250', () => {
		const p = fresh();
		fill(p, Array(500).fill(2));
		expect(ask(p, 'eparagonidznext|id1|')).toBe('eparagonidznext|?4250#');
		expect(ask(p, 'eparagonbufferoverrideget|')).toBe('eparagonbufferoverrideget|ov0|#');
		ask(p, 'eparagonbufferoverrideset|ov1|');
		expect(ask(p, 'eparagonbufferoverrideget|')).toBe('eparagonbufferoverrideget|ov1|#');
		expect(ask(p, 'eparagonidznext|id1|')).toBe('eparagonidznext|ha1|#');
	});

	test('ochrona ostatnich 10 rekordów st1/st3: bufor z samych 10 rekordów st1 i 490 st4 → ?4250', () => {
		const p = fresh();
		fill(p, [...Array(490).fill(4), ...Array(10).fill(1)]);
		expect(ask(p, 'eparagonidznext|id1|')).toBe('eparagonidznext|?4250#');
	});

	test('eparagonconnectiontest: serwer nieosiągalny → ?4275 (wybór), adres sprawdzany jak w idznext', () => {
		const p = fresh();
		expect(ask(p, 'eparagonconnectiontest|adexample.pl|')).toBe('eparagonconnectiontest|ap0|ht200|cu0|#');
		expect(ask(p, 'eparagonconnectiontest|adhttp://x|')).toBe('eparagonconnectiontest|?4255#');
		p.setFaults({ edocServerDown: true });
		expect(ask(p, 'eparagonconnectiontest|')).toBe('eparagonconnectiontest|?4275#');
	});
});

describe('raport konfiguracji eDokumentu (s. 228)', () => {
	test('eparagonrep drukuje status, bufor i rekordy; mechanizm w błędzie odmawia', () => {
		const p = fresh();
		ask(p, 'eparagonidznext|idWojtek|');
		expect(ask(p, 'eparagonrep|')).toBe('eparagonrep|#');
		const lines = p.tape.at(-1)!.lines;
		expect(p.tape.at(-1)!.kind).toBe('config');
		expect(lines.some((l) => l.includes('RAPORT E-PARAGONU'))).toBe(true);
		expect(lines.some((l) => l.startsWith('Usługa') && l.endsWith('aktywna'))).toBe(true);
		expect(lines.some((l) => l.startsWith('Zajęte miejsca') && l.endsWith('1/500'))).toBe(true);
		expect(lines.some((l) => l.startsWith('Nadpisywanie najstarszych') && l.endsWith('NIE'))).toBe(true);
		expect(lines.some((l) => l.startsWith('#1 Wojtek'))).toBe(true);
		p.setFaults({ mechanism: 5 });
		expect(ask(p, 'eparagonrep|')).toBe('eparagonrep|?0050#');
	});

	test('polecenia poza zakresem (serwery dodatkowe, harmonogram, grafiki) → ERR er1 jak nieznany rozkaz', () => {
		const p = fresh();
		for (const cmd of ['eparagonserverins|rn1|', 'eparagonserverget|', 'eparagonscheduleget|', 'eparagongraphicsend|id1|', 'eparagonbuffercontextget|']) {
			expect(ask(p, cmd)).toMatch(/^ERR\|er1\|/);
		}
	});
});

describe('strona i awarie', () => {
	test('trzy awarie e-dokumentu i akcja ponowienia są na stronie; „Wyłącz awarie” je zeruje', async () => {
		const tcp = startPosnet({ host: '127.0.0.1', port: 0 });
		const web = startWeb({ host: '127.0.0.1', port: 0, lan: false, devices: [tcp.printer] });
		try {
			const base = `http://127.0.0.1:${web.port}`;
			const post = (body: object) => fetch(`${base}/api/posnet/settings`, { method: 'POST', headers: { 'content-type': 'application/json', origin: base }, body: JSON.stringify(body) });
			const view = await (await fetch(`${base}/api/state?device=posnet`)).json();
			const keys = view.controls.map((c: { key: string }) => c.key);
			for (const k of ['edocServiceOff', 'edocServerDown', 'edocBadId', 'edocRetry']) expect(keys).toContain(k);
			expect(view.faultDefaults.edocServerDown).toBe(false);
			const res = await post({ edocServerDown: true });
			expect(res.status).toBe(200);
			expect(tcp.printer.faults.edocServerDown).toBe(true);
			expect((await post({ edocServerDown: 'tak' })).status).toBe(400);
		} finally {
			tcp.stop();
			web.stop(true);
		}
	});
});

describe('ustawienia i przełączniki, których dokument nie rozstrzyga (s. 14–15, 330, 345, 450)', () => {
	const declareAndSell = (p: Printer, id = 'a1') => {
		expect(ask(p, `eparagonidznext|id${id}|`)).toMatch(/^eparagonidznext\|ha\d+\|#$/);
		expect(ask(p, 'trinit|')).toBe('trinit|#');
		expect(ask(p, 'trline|naMleko|vt2|pr245|')).toBe('trline|#');
		return ask(p, 'trend|to245|');
	};
	const receipts = (p: Printer) => p.tape.filter((d) => d.kind === 'receipt').length;

	describe('awaria na przełączniku, domyślnie wyłączona: błędy 4251–4254 w odpowiedzi na trend (s. 450 nie wskazuje polecenia)', () => {
		for (const [code, st] of [[4251, 2], [4252, 3], [4253, 3], [4254, 3]] as const) {
			test(`${code} PO wydruku: papier wyszedł i jest w pamięci chronionej, odpowiedź to odmowa, rekord st${st}, transakcja zamknięta`, () => {
				const p = fresh();
				p.setFaults({ edocTrendError: code, edocTrendErrorWhen: 'after' });
				expect(declareAndSell(p)).toBe(`trend|?${code}#`);
				expect(receipts(p)).toBe(1);
				expect(p.totals.receipts).toBe(1);
				expect(p.snapshot().transaction).toBeNull();
				expect(rec(p, 1)).toContain(`|st${st}|`);
				expect(rec(p, 1)).toContain('|pr1|');
				expect(p.tape.find((d) => d.kind === 'edoc')!.lines).toContain(`Błąd trend: ${code}`);
				// sterownik, który z błędu trend wnioskuje „paragon nie wyszedł” i ponawia sprzedaż, drukuje drugi paragon
				expect(ask(p, 'trend|to245|')).toMatch(/\|\?\d+#$/);
				expect(receipts(p)).toBe(1);
			});
		}

		test('4251 PO wydruku: rekord st2 wysyła się ponownie po ponowieniu, papier nie powstaje drugi raz', () => {
			const p = fresh();
			p.setFaults({ edocTrendError: 4251 });
			declareAndSell(p);
			p.setFaults({ edocTrendError: 0 });
			expect(p.retryEdocuments()).toBe(1);
			expect(rec(p, 1)).toContain('|st1|');
			expect(receipts(p)).toBe(1);
		});

		test('4253 PRZED wydrukiem: nic nie wyszło, transakcja i deklaracja IDZ zostają; po wyłączeniu błędu ten sam trend kończy sprzedaż', () => {
			const p = fresh();
			p.setFaults({ edocTrendError: 4253, edocTrendErrorWhen: 'before' });
			expect(declareAndSell(p)).toBe('trend|?4253#');
			expect([receipts(p), p.totals.receipts, p.tape.filter((d) => d.kind === 'edoc').length]).toEqual([0, 0, 0]);
			expect(p.snapshot().transaction).not.toBeNull();
			expect(ask(p, 'eparagonidznext|idb|')).toBe('eparagonidznext|?4258#');
			p.setFaults({ edocTrendError: 0 });
			expect(ask(p, 'trend|to245|')).toBe('trend|#');
			expect(receipts(p)).toBe(0); // wysyłka udana, bez papieru
			expect(p.totals.receipts).toBe(1);
			expect(rec(p, 1)).toContain('|st1|');
		});

		test('bez deklaracji IDZ przełącznik nie działa: zwykły paragon przechodzi', () => {
			const p = fresh();
			p.setFaults({ edocTrendError: 4251 });
			sell(p);
			expect(receipts(p)).toBe(1);
		});

		test('wartość spoza 0 i 4251–4254, kiedy spoza after/before: odmowa ustawienia', () => {
			const p = fresh();
			expect(() => p.setFaults({ edocTrendError: 4255 as never })).toThrow(/4251/);
			expect(() => p.setFaults({ edocTrendErrorWhen: 'during' as never })).toThrow(/after albo before/);
			expect(p.faults.edocTrendError).toBe(0);
		});
	});

	describe('wybór domyślny = wariant gorszy: czas wysyłki — trend czeka na próbę, rekord jest st0, 4256 (s. 15, 330, 345, 450)', () => {
		const clocked = () => {
			let t = NOW.getTime();
			const p = new Printer(() => new Date(t));
			return { p, advance: (ms: number) => (t += ms) };
		};
		const trendDelay = (p: Printer) => {
			ask(p, 'eparagonidznext|ida|');
			ask(p, 'trinit|');
			ask(p, 'trline|naMleko|vt2|pr245|');
			const r = p.handle(fr('trend|to245|').slice(1, -1), 1);
			return r.delayMs;
		};

		test('domyślnie odpowiedź na trend z IDZ czeka na próbę wysyłki: serwer bez odpowiedzi tt = 30 s, serwer osiągalny 2 s; zwykły trend bez opóźnienia', () => {
			expect(new Printer(() => NOW).faults.edocSendDelaySeconds).toBe(30);
			const down = clocked();
			down.p.setFaults({ edocServerDown: true });
			expect(trendDelay(down.p)).toBe(30_000);
			expect(trendDelay(clocked().p)).toBe(2_000);
			const bad = clocked();
			bad.p.setFaults({ edocBadId: true });
			expect(trendDelay(bad.p)).toBe(2_000);
			const { p } = clocked();
			const plain = p.handle(fr('trinit|').slice(1, -1), 1);
			p.handle(fr('trline|naMleko|vt2|pr245|').slice(1, -1), 1);
			expect(plain.delayMs).toBe(0);
			expect(p.handle(fr('trend|to245|').slice(1, -1), 1).delayMs).toBe(0);
		});

		test('edocSendDelaySeconds: serwer bez odpowiedzi czeka tyle, serwer osiągalny najwyżej 2 s; skala czasu skraca oba, rekord i odpowiedź zgodnie', () => {
			const down = clocked();
			down.p.setFaults({ edocSendDelaySeconds: 20, edocServerDown: true });
			expect(trendDelay(down.p)).toBe(20_000);
			const ok = clocked();
			ok.p.setFaults({ edocSendDelaySeconds: 1 });
			expect(trendDelay(ok.p)).toBe(1_000);
			const scaled = clocked();
			scaled.p.edocTimeScale = 0.1;
			scaled.p.setFaults({ edocServerDown: true });
			expect(trendDelay(scaled.p)).toBe(3_000);
			scaled.advance(2_999);
			expect(rec(scaled.p, 1)).toContain('|st0|');
			scaled.advance(1);
			expect(rec(scaled.p, 1)).toContain('|st2|');
			const none = clocked();
			none.p.edocTimeScale = 0;
			expect(trendDelay(none.p)).toBe(0);
		});

		test('po odpowiedzi z oczekiwania (finishSend) rekord ma wynik mimo stojącego zegara; zerwanie po trend zostawia st0', () => {
			const { p } = clocked();
			const reply = (() => {
				ask(p, 'eparagonidznext|ida|');
				ask(p, 'trinit|');
				ask(p, 'trline|naMleko|vt2|pr245|');
				return p.handle(fr('trend|to245|').slice(1, -1), 1);
			})();
			expect(reply.settleHa).toBe(1);
			expect(rec(p, 1)).toContain('|st0|');
			p.finishSend(reply.settleHa!);
			expect(rec(p, 1)).toContain('|st1|');
			const drop = clocked();
			drop.p.setFaults({ dropAfterTrend: true });
			ask(drop.p, 'eparagonidznext|ida|');
			ask(drop.p, 'trinit|');
			ask(drop.p, 'trline|naMleko|vt2|pr245|');
			const cut = drop.p.handle(fr('trend|to245|').slice(1, -1), 1);
			expect([cut.close, cut.settleHa]).toEqual([true, undefined]);
			expect(rec(drop.p, 1)).toContain('|st0|');
		});

		test('w trakcie wysyłki rekord ma st0, idznext i idzprev → ?4256, podsumowanie liczy „nowe”; po upływie czasu st1 i polecenia znów działają', () => {
			const { p, advance } = clocked();
			trendDelay(p);
			expect(rec(p, 1)).toContain('|st0|');
			expect(ask(p, 'eparagonidznext|idb|')).toBe('eparagonidznext|?4256#');
			expect(ask(p, 'eparagonidzprev|idb|')).toBe('eparagonidzprev|?4256#');
			expect(ask(p, 'eparagonbuffersummaryget|')).toContain('|ne1|ok0|');
			expect(p.tape.find((d) => d.kind === 'edoc')!.lines).toContain('Wysyłka w toku (st 0)');
			advance(1_999);
			expect(rec(p, 1)).toContain('|st0|');
			advance(1);
			expect(rec(p, 1)).toContain('|st1|');
			expect(p.tape.find((d) => d.kind === 'edoc')!.lines).not.toContain('Wysyłka w toku (st 0)');
			expect(ask(p, 'eparagonidznext|idb|')).toMatch(/^eparagonidznext\|ha2\|#$/);
		});

		test('serwer nieosiągalny + opóźnienie: po czasie rekord st2, papier wyszedł (s. 330 uw. 5); wyłączona usługa nie czeka', () => {
			const { p, advance } = clocked();
			p.setFaults({ edocServerDown: true });
			expect(trendDelay(p)).toBe(30_000);
			advance(30_000);
			expect(rec(p, 1)).toContain('|st2|');
			expect(rec(p, 1)).toContain('|pr1|');
			const off = clocked();
			off.p.setFaults({ edocSendDelaySeconds: 30, edocServiceOff: true });
			expect(trendDelay(off.p)).toBe(0);
			expect(rec(off.p, 1)).toContain('|st3|');
		});

		test('edocSendDelaySeconds poza 0–120: odmowa ustawienia', () => {
			const p = fresh();
			for (const bad of [-1, 121, Number.NaN]) expect(() => p.setFaults({ edocSendDelaySeconds: bad })).toThrow(/0–120/);
		});
	});

	describe('postać BOOL w odpowiedziach (s. 14 dopuszcza 1 t T Y y oraz 0 n N)', () => {
		const forms = { digits: ['1', '0'], TN: ['T', 'N'], YN: ['Y', 'N'], lower: ['t', 'n'] } as const;
		for (const [format, [yes, no]] of Object.entries(forms)) {
			test(`${format}: st, flagi defaultget, pr i ov w tej postaci; stan numeryczny st rekordu bez zmian`, () => {
				const p = fresh();
				p.setFaults({ edocBoolFormat: format as keyof typeof forms });
				expect(ask(p, 'eparagonstatusget|')).toBe(`eparagonstatusget|st${yes}|#`);
				ask(p, 'eparagonstatusset|st0|');
				expect(ask(p, 'eparagonstatusget|')).toBe(`eparagonstatusget|st${no}|#`);
				expect(ask(p, 'eparagondefaultget|')).toContain(`|gi${no}|ft${yes}|td${yes}|hd${yes}|ex${no}|gb${no}|`);
				expect(ask(p, 'eparagonbufferoverrideget|')).toBe(`eparagonbufferoverrideget|ov${no}|#`);
				ask(p, 'eparagonbufferoverrideset|ov1|');
				expect(ask(p, 'eparagonbufferoverrideget|')).toBe(`eparagonbufferoverrideget|ov${yes}|#`);
				ask(p, 'eparagonstatusset|st1|');
				declareAndSell(p);
				expect(rec(p, 1)).toContain(`|st1|`);
				expect(rec(p, 1)).toContain(`|pr${no}|`);
			});
		}

		test('wejście przyjmuje każdą dopuszczoną postać niezależnie od formatu odpowiedzi', () => {
			const p = fresh();
			p.setFaults({ edocBoolFormat: 'YN' });
			for (const v of ['1', 't', 'T', 'Y', 'y']) expect(ask(p, `eparagonstatusset|st${v}|`)).toBe('eparagonstatusset|#');
			for (const v of ['0', 'n', 'N']) expect(ask(p, `eparagonstatusset|st${v}|`)).toBe('eparagonstatusset|#');
		});

		test('format spoza listy: odmowa ustawienia', () => {
			expect(() => fresh().setFaults({ edocBoolFormat: 'yes' as never })).toThrow(/digits/);
		});
	});

	test('przełączniki są w kontrolkach strony i przechodzą przez applySettings', () => {
		const p = fresh();
		const keys = p.view().controls.map((c) => c.key);
		expect(keys).toEqual(expect.arrayContaining(['edocSendDelaySeconds', 'edocTrendError', 'edocTrendErrorWhen', 'edocBoolFormat']));
		p.applySettings({ edocTrendError: 4252, edocTrendErrorWhen: 'before', edocBoolFormat: 'TN', edocSendDelaySeconds: 3 });
		expect([p.faults.edocTrendError, p.faults.edocTrendErrorWhen, p.faults.edocBoolFormat, p.faults.edocSendDelaySeconds]).toEqual([4252, 'before', 'TN', 3]);
	});
});
