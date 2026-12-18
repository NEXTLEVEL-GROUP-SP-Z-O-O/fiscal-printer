// Klient ElzabSTX dla wspólnych scenariuszy (src/core/scenarios.test.ts). Każdy rozkaz dostaje
// nowy command_id (p. s. 5: zalecane), jedna ramka na rozkaz.
import { encodeText } from '../core/codepage.ts';
import type { CreateRig, Delivery, ESale, Item, Res, ScenarioClient } from '../core/scenario.ts';
import { Wire } from '../core/wire.ts';
import { ElzabStream, buildFrame, corruptCrc, formatPrice, lineValue, quantity } from './protocol.ts';
import { Printer } from './printer.ts';
import { startElzab } from './server.ts';

/** Odpowiedź: identyfikator, status transmisji, blok danych jako tekst; `crc` false — zła suma. */
type Reply = { id: string; status: string; data: string; crc: boolean };

const parse = () => {
	const stream = new ElzabStream();
	return (chunk: Uint8Array): Reply[] =>
		stream.push(chunk).flatMap((i): Reply[] => {
			if (i.kind !== 'frame') return [];
			const [id = '', status = ''] = String.fromCharCode(...i.header).split('\x1d');
			return [{ id, status: status || 'SA', data: String.fromCharCode(...i.data), crc: i.crcOk }];
		});
};

/** SA i pusty `<error_desc>` (albo „0”) — przyjęty (d. s. 54); inaczej kod statusu albo błędu. */
function result(reply: Reply | null): Res {
	if (!reply || !reply.crc) return { ok: false, noReply: true };
	if (reply.status !== 'SA') return { ok: false, code: reply.status };
	const err = reply.data.split('\x1d')[0];
	return err === '' || err === '0' ? { ok: true } : { ok: false, code: err };
}

/** Pole odpowiedzi o deskryptorze [desc] (bez deskryptora). */
const field = (reply: Reply | null, desc: string) =>
	reply?.data
		.split('\x1d')
		.slice(1)
		.find((f) => f.startsWith(desc))
		?.slice(1);

const rate = (v: string) => (v === '=' ? 'zw' : v === '?' ? '-' : v.replace(',', '.'));

export const createRig: CreateRig = async (start) => {
	let t = start.getTime();
	const printer = new Printer(() => new Date(t));
	const tcp = startElzab({ host: '127.0.0.1', port: 0, printer });
	let wire: Wire<Reply> | null = null;
	let id = 0;

	const frame = (data: string) => buildFrame(String(++id), encodeText(data, 'cp1250'));
	const ask = async (data: string, ms?: number) => {
		wire!.write(frame(data));
		return (await wire!.take(1, ms))?.[0] ?? null;
	};
	const run = async (data: string) => result(await ask(data));

	const client: ScenarioClient = {
		async connect() {
			wire = await Wire.open(tcp.port, parse());
		},
		async disconnect() {
			wire?.end();
			await Bun.sleep(20);
		},
		open: () => run('LOR'),
		line(item: Item) {
			const qty = item.qty.replace('.', ',');
			const value = lineValue(item.price, quantity(qty, 'GC').scaled);
			const discount = item.discount ? `\x1eIA1\x1fC${formatPrice(item.discount)}` : '';
			return run(`LIT\x1dGA${item.name}\x1eB${'ABCDEFG'[item.slot]}\x1eC${qty}\x1eD${formatPrice(item.price)}\x1eE${formatPrice(value)}${discount}`);
		},
		async commit(total, payment) {
			// LBP (s. 68–69): A numer płatności, B nazwa, C kwota, D 0 = reszta, X rodzaj online.
			const pays: string[] = [];
			if (payment?.card) pays.push(`A2\x1eBKARTA\x1eC${formatPrice(payment.card)}\x1eX2`);
			if (payment?.cash) {
				pays.push(`A1\x1eBGOTÓWKA\x1eC${formatPrice(payment.cash)}\x1eX1`);
				const change = payment.cash + (payment.card ?? 0) - total;
				if (change > 0) pays.push(`A1\x1eBRESZTA\x1eC${formatPrice(change)}\x1eD0\x1eX1`);
			}
			for (const p of pays) {
				const r = await run(`LBP\x1dK${p}`);
				if (!r.ok) return r;
			}
			return run(`LCL\x1dRA${formatPrice(total)}`);
		},
		cancel: () => run('LCL\x1dRB'),
		daily: () => run('RRP\x1dI1\x1dJ1'),
		monthly: (month) => run(`RPP\x1dE1\x1dFB${month.slice(2, 4)}${month.slice(5, 7)}`),
		async lastDocument() {
			return Number(field(await ask('SER'), 'J') ?? NaN);
		},
		async inTransaction() {
			// ySR zestaw 2, bit 68 „otwarty paragon” (s. 161).
			const hex = field(await ask('ySR\x1dR2'), 'S')?.split('\x1e')[1]?.slice(1) ?? '0';
			return ((BigInt(`0x${hex}`) >> 68n) & 1n) === 1n;
		},
		async vat() {
			return (field(await ask('FTR'), 'A') ?? '').split('\x1e').map((s) => rate(s.slice(1)));
		},
		unknownCommand: () => run('XYZ'),
		async badChecksum() {
			// p. s. 8: przy niezgodnym CRC16 drukarka nie odpowiada. Cisza → kod umowny „cisza”.
			wire!.write(corruptCrc(frame('SER')));
			const reply = await wire!.take(1, 300);
			return reply ? result(reply[0]) : { ok: false, code: 'cisza' };
		},
		async chunked() {
			const f = frame('SER');
			wire!.write(f.slice(0, 4));
			await Bun.sleep(20);
			wire!.write(f.slice(4));
			return result((await wire!.take(1))?.[0] ?? null);
		},
		async glued() {
			wire!.write(Uint8Array.from([...frame('SER'), ...frame('FTR')]));
			const replies = await wire!.take(2);
			return replies ? replies.map(result) : [{ ok: false, noReply: true }];
		},
		ping: () => run('SER'),
		// ELZAB (s. 57–58, 86–88): dane klienta LCD, LOR z Z (tylko elektroniczny) albo bez Z (też papier),
		// los paragonu z YJR porównanego z numerem paragonu (SER) i dobą (RNR). Sprawdzenie YSS przed sprzedażą
		// jest po stronie sterownika (src/elzab/reference-client.ts), scenariusz mierzy samą drukarkę.
		async eSale(total, paperToo): Promise<ESale> {
			const steps = [`LCD\x1dAA2\x1eBklient@example.invalid\x1eC0`, `LOR${paperToo ? '' : '\x1dZ1'}`];
			for (const step of steps) {
				const r = await run(step);
				if (!r.ok) return { res: r, delivery: 'unknown' };
			}
			const res = await client.line({ name: 'Mleko', qty: '1', slot: 0, price: 349 });
			if (!res.ok) return { res, delivery: 'unknown' };
			const closed = await run(`LCL\x1dRA${formatPrice(total)}`);
			return { res: closed, delivery: closed.ok ? await client.eLookup!() : 'unknown' };
		},
		async eLookup(): Promise<Delivery> {
			const no = field(await ask('SER'), 'J');
			const day = field(await ask('RNR'), 'A');
			if (no === undefined || day === undefined) return 'unknown';
			// s. 88 nie mówi, kiedy YJR się aktualizuje (emulator domyślnie po pierwszym odczycie) — jeden odczyt bez zmiany nie dowodzi porażki.
			let last: string[] | undefined;
			for (let i = 0; i < 4; i++) {
				last = field(await ask('YJR\x1dA'), 'A')?.split('\x1e');
				if (last && last[0].slice(1) === no && last[1]?.slice(1) === day) return 'sent';
			}
			return last ? 'failed' : 'unknown';
		},
		async eServiceOn() {
			return field(await ask('YSS\x1dA1'), 'C') === '1';
		}
	};

	return {
		client,
		setFault(fault, on) {
			if (fault === 'noPaper') printer.setFaults({ noPaper: on });
			else if (fault === 'dropAfterCommit') printer.setFaults({ dropAfterCommit: on });
			else printer.setFaults({ delaySeconds: on ? 0.3 : 0 });
		},
		setEdocFault: (fault, on) => printer.setFaults({ [fault]: on }),
		tape: () => printer.tape,
		totals: () => printer.totals,
		setVat: (values) => printer.setVat(values),
		advance: (ms) => (t += ms),
		codes: {
			inactiveRate: '423',
			badTotal: '465',
			zeroPrice: '443',
			wrongState: '449',
			unknown: '1',
			badChecksum: 'cisza',
			zeroDailyRepeat: '-', // nieużywany: patrz unsupported.zeroDailyRepeat
			noPaper: '710'
		},
		unsupported: {
			zeroDailyRepeat:
				'powtórzony raport dobowy zerowy — elzab-stx-drukarki.pdf (RRP, s. 165) i elzab-stx-bledy-drukarki.pdf (s. 1–5) nie opisują odmowy; emulator drukuje kolejny raport'
		},
		noPaperCancels: 'elzab-drukarki-online.pdf s. 1: brak papieru przy pozycji i zakończeniu anuluje paragon',
		stop: () => {
			wire?.end();
			tcp.stop();
		}
	};
};
