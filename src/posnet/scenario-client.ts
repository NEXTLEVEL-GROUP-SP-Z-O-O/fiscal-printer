// Klient POSNET Online dla wspólnych scenariuszy (src/core/scenarios.test.ts).
// Mówi z emulatorem przez gniazdo TCP, wyłącznie rozkazami z POT-I-DEV-37.
import type { CreateRig, Item, Res, ScenarioClient } from '../core/scenario.ts';
import { fmtDate } from '../core/tape.ts';
import { Wire } from '../core/wire.ts';
import { FrameStream, corruptCrc, encodeCp1250, showBytes, wrapFrame } from './protocol.ts';
import { Printer } from './printer.ts';
import { startPosnet } from './server.ts';

const frame = (text: string) => wrapFrame(encodeCp1250(text.replaceAll('|', '\t')));
const parse = () => {
	const stream = new FrameStream();
	return (chunk: Uint8Array) =>
		stream
			.push(chunk)
			.flatMap((i) => (i.kind === 'frame' ? [showBytes(i.content).replaceAll('<TAB>', '|').replace(/#[0-9A-F]{4}$/, '')] : []));
};

/** `id|…` → przyjęty; `id|?nnnn` → odmowa; `ERR|erN` → błąd ramki. */
function result(reply: string | null): Res {
	if (reply === null) return { ok: false, noReply: true };
	const refusal = /\|\?(\d+)$/.exec(reply);
	if (refusal) return { ok: false, code: refusal[1] };
	const err = /^ERR\|(?:@\d+\|)?(er\d+)/.exec(reply);
	if (err) return { ok: false, code: err[1] };
	return { ok: true };
}

const rate = (v: string) => (v === '101,00' ? '-' : v === '100,00' ? 'zw' : v.replace(',', '.'));

export const createRig: CreateRig = async (start) => {
	let t = start.getTime();
	const printer = new Printer(() => new Date(t));
	const tcp = startPosnet({ host: '127.0.0.1', port: 0, printer });
	let wire: Wire<string> | null = null;

	const ask = async (text: string): Promise<string | null> => {
		wire!.write(frame(text));
		return (await wire!.take(1))?.[0] ?? null;
	};

	const client: ScenarioClient = {
		async connect() {
			wire = await Wire.open(tcp.port, parse());
		},
		async disconnect() {
			wire?.end();
			await Bun.sleep(20);
		},
		open: async () => result(await ask('trinit|')),
		line: async (item: Item) => {
			const discount = item.discount ? `rp${(item.discount / 100).toFixed(2)}|` : '';
			return result(await ask(`trline|na${item.name}|vt${item.slot}|pr${item.price}|il${item.qty}|${discount}`));
		},
		commit: async (total, payment) => {
			if (payment?.card) return { ok: false, code: 'nie emulowane' };
			return result(await ask(`trend|to${total}|${payment?.cash ? `fp${payment.cash}|` : ''}`));
		},
		cancel: async () => result(await ask('prncancel|')),
		daily: async () => result(await ask(`dailyrep|da${fmtDate(new Date(t))}|`)),
		monthly: async (month) => result(await ask(`monthlyrep|da${month}-01|`)),
		async lastDocument() {
			const reply = await ask('eclastdocnoget|ty0|');
			return Number(/\|di(\d+)\|/.exec(reply ?? '')?.[1] ?? NaN);
		},
		async inTransaction() {
			return /\|tl1\|/.test((await ask('sdev|')) ?? '');
		},
		async vat() {
			const reply = (await ask('vatget|')) ?? '';
			return [...reply.matchAll(/\|v[a-g]([\d,]+)/g)].map((m) => rate(m[1]));
		},
		unknownCommand: async () => result(await ask('foo|')),
		async badChecksum() {
			wire!.write(corruptCrc(frame('vatget|')));
			return result((await wire!.take(1))?.[0] ?? null);
		},
		async chunked() {
			const f = frame('vatget|');
			wire!.write(f.slice(0, 4));
			await Bun.sleep(20);
			wire!.write(f.slice(4));
			return result((await wire!.take(1))?.[0] ?? null);
		},
		async glued() {
			wire!.write(Uint8Array.from([...frame('sprn|'), ...frame('vatget|')]));
			const replies = await wire!.take(2);
			return replies ? replies.map(result) : [{ ok: false, noReply: true }];
		},
		ping: async () => result(await ask('sprn|'))
	};

	return {
		client,
		setFault(fault, on) {
			if (fault === 'noPaper') printer.setFaults({ mechanism: on ? 5 : 0 });
			else if (fault === 'dropAfterCommit') printer.setFaults({ dropAfterTrend: on });
			else printer.setFaults({ delaySeconds: on ? 0.3 : 0 });
		},
		tape: () => printer.tape,
		totals: () => printer.totals,
		setVat: (values) => printer.setVat(values),
		advance: (ms) => (t += ms),
		codes: {
			inactiveRate: '2000',
			badTotal: '2805',
			zeroPrice: '2006',
			wrongState: '2005',
			unknown: 'er1',
			badChecksum: 'er5',
			zeroDailyRepeat: '0382',
			noPaper: '0050'
		},
		unsupported: {
			discount: 'rabat w pozycji (trline rp/rw, s. 295) — emulator POSNET odmawia go kodem ?2063',
			card: 'formy płatności (trpayment, s. 314) — emulator POSNET zna tylko gotówkę (trend fp)'
		},
		stop: () => {
			wire?.end();
			tcp.stop();
		}
	};
};
