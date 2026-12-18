// Klient Novitus Thermal dla wspólnych scenariuszy (src/core/scenarios.test.ts).
// Pracuje w trybie błędów 3 (#Z po każdym rozkazie, s. 12) — tak, jak zaleca docs/thermal.md.
import { encodeText } from '../core/codepage.ts';
import type { CreateRig, Res, ScenarioClient } from '../core/scenario.ts';
import { Wire } from '../core/wire.ts';
import { DLE2, ENQ, ThermalStream, corruptChecksum, formatAmount, lineValue, parseQuantity, sequence } from './protocol.ts';
import { Printer } from './printer.ts';
import { startThermal } from './server.ts';

const seq = (text: string, withCc = true) => sequence(encodeText(text.replaceAll('|', '\r'), 'cp1250'), withCc);
/** Odpowiedzi: bajt statusu jako liczba, sekwencja jako tekst z `|` zamiast CR. */
type Reply = number | string;
const parse = () => {
	const stream = new ThermalStream();
	return (chunk: Uint8Array): Reply[] =>
		stream.push(chunk).flatMap((i): Reply[] => {
			if (i.kind === 'garbage') return [...i.raw];
			if (i.kind === 'seq') return [String.fromCharCode(...i.body).replaceAll('\r', '|')];
			return [];
		});
};

/** `kod#Zid` (s. 12): 0 przyjęty, inny — odmowa z kodem. */
function result(replies: Reply[] | null): Res {
	const z = replies?.find((r): r is string => typeof r === 'string' && /^\d+#Z/.test(r));
	if (!z) return { ok: false, noReply: true };
	const code = z.slice(0, z.indexOf('#Z'));
	return code === '0' ? { ok: true } : { ok: false, code };
}

const rate = (v: string) => (v === '99.99' ? '-' : v === '98.99' ? 'zw' : v);

export const createRig: CreateRig = async (start) => {
	let t = start.getTime();
	const printer = new Printer(() => new Date(t));
	const tcp = startThermal({ host: '127.0.0.1', port: 0, printer });
	let wire: Wire<Reply> | null = null;
	let lineNo = 0;

	const ask = async (bytes: Uint8Array, n = 1) => {
		wire!.write(bytes);
		return wire!.take(n);
	};
	const run = async (text: string) => result(await ask(seq(text)));

	const client: ScenarioClient = {
		async connect() {
			wire = await Wire.open(tcp.port, parse());
			await run('3#e');
		},
		async disconnect() {
			wire?.end();
			await Bun.sleep(20);
		},
		async open() {
			lineNo = 0;
			return run('0$h');
		},
		async line(item) {
			const gross = lineValue(item.price, parseQuantity(item.qty)!);
			const head = item.discount ? `${lineNo + 1};2` : `${lineNo + 1}`;
			const tail = item.discount ? `${formatAmount(item.discount)}/` : '';
			const res = await run(`${head}$l${item.name}|${item.qty}|${'ABCDEFG'[item.slot]}/${formatAmount(item.price)}/${formatAmount(gross)}/${tail}`);
			if (res.ok) lineNo += 1;
			return res;
		},
		async commit(total, payment) {
			if (payment?.card) {
				// $y: jedna forma płatności (karta, typ 1), gotówka jako Wpłata, reszta wyliczana.
				const cash = payment.cash ?? 0;
				return run(`0;0;0;0;0;0;0;0;1;0;${cash ? 1 : 0};1;0$y|||KARTA|${formatAmount(total)}/0/0/${formatAmount(cash)}/${formatAmount(payment.card)}/0/`);
			}
			return run(`1;0$eKasjer|${formatAmount(payment?.cash ?? 0)}/${formatAmount(total)}/`);
		},
		cancel: () => run('0$e||'),
		daily: () => run('0#r||'),
		async monthly(month) {
			const [y, m] = month.split('-').map(Number);
			const last = new Date(y, m, 0).getDate();
			return run(`${y % 100};${m};1;${y % 100};${m};${last};6#o||`);
		},
		async lastDocument() {
			// DLE2 (s. 8): @s ostatni błąd;numer wydruku;numer paragonu;…
			const replies = await ask(Uint8Array.of(DLE2));
			const s = replies?.find((r): r is string => typeof r === 'string' && r.startsWith('@s'));
			return Number(s?.slice(2).split(';')[2] ?? NaN);
		},
		async inTransaction() {
			const [byte] = (await ask(Uint8Array.of(ENQ))) ?? [0];
			return ((byte as number) & 0x02) !== 0; // bit PAR (s. 7)
		},
		async vat() {
			const [r] = (await ask(seq('23#s', false))) ?? [''];
			return String(r).split('/').slice(1, 8).map(rate);
		},
		async unknownCommand() {
			// Nieznana sekwencja nie dostaje #Z (s. 19: błąd 0, rozkaz nierozpoznany); ENQ mówi CMD = 0.
			wire!.write(seq('%q'));
			const [byte] = (await ask(Uint8Array.of(ENQ))) ?? [0xff];
			return (byte as number) & 0x04 ? { ok: true } : { ok: false, code: 'CMD=0' };
		},
		badChecksum: async () => result(await ask(corruptChecksum(seq('0$h')))),
		async chunked() {
			const s = seq('0$e||');
			wire!.write(s.slice(0, 3));
			await Bun.sleep(20);
			return result(await ask(s.slice(3)));
		},
		async glued() {
			const replies = await ask(Uint8Array.from([...seq('4#e'), ...seq('3#e')]), 2);
			if (!replies) return [{ ok: false, noReply: true }];
			// Pierwszy rozkaz przełącza w tryb 4 — tam #Z przychodzi, bo #e nie ma własnej odpowiedzi.
			return replies.map((r) => result([r]));
		},
		ping: () => run('3#e')
	};

	return {
		client,
		setFault(fault, on) {
			if (fault === 'noPaper') printer.setFaults({ noPaper: on });
			else if (fault === 'dropAfterCommit') printer.setFaults({ dropAfterCommit: on });
			else printer.setFaults({ delaySeconds: on ? 0.3 : 0 });
		},
		tape: () => printer.tape,
		totals: () => printer.totals,
		setVat: (values) => printer.setVat(values),
		advance: (ms) => (t += ms),
		codes: {
			inactiveRate: '18',
			badTotal: '27',
			zeroPrice: '19',
			wrongState: '21',
			unknown: 'CMD=0',
			badChecksum: '2',
			zeroDailyRepeat: '36',
			noPaper: '1037'
		},
		unsupported: {
			eDocument: 'e-paragon w protokole klasycznym (rozkazy obsługi e-paragonu, novitus-113-online.pdf s. 58–62, tryby wysyłki przy zamknięciu s. 116, błędy s. 299–300) jest poza zakresem zlecenia TO-2019 — emulator Thermal go nie obsługuje; e-dokument obsługuje emulacja NoviAPI (noviapi.json, e_document_obj)'
		},
		stop: () => {
			wire?.end();
			tcp.stop();
		}
	};
};
