// Gniazdo TCP emulatora POSNET Online (TO-2015). Stronę i linię poleceń daje
// src/main.ts; tu tylko rozbiór strumienia i kolejka rozkazów połączenia.
import { FrameStream, PROTO, errFrame, showBytes } from './protocol.ts';
import { Printer } from './printer.ts';
import type { Emulator } from '../core/web.ts';

type Conn = { id: number; stream: FrameStream; chain: Promise<void>; closed: boolean };

export type Listener = Emulator & { printer: Printer };

export function startPosnet(opts: { host: string; port: number; printer?: Printer; timeScale?: number }): Listener {
	const host = opts.host;
	const printer = opts.printer ?? new Printer(() => new Date(), { host, port: 0 });
	if (opts.timeScale !== undefined) printer.edocTimeScale = opts.timeScale;
	let nextConn = 1;

	const tcp = Bun.listen<Conn>({
		hostname: host,
		port: opts.port,
		socket: {
			open(socket) {
				socket.data = { id: nextConn++, stream: new FrameStream(), chain: Promise.resolve(), closed: false };
				printer.log(socket.data.id, 'info', `Połączenie otwarte (${socket.remoteAddress}).`);
			},
			data(socket, chunk) {
				const conn = socket.data;
				// Rozkazy jednego połączenia wykonują się po kolei (s. 15), także gdy awaria
				// opóźnia odpowiedź.
				for (const item of conn.stream.push(chunk)) {
					conn.chain = conn.chain.then(async () => {
						if (item.kind === 'frame') {
							const reply = printer.handle(item.content, conn.id);
							if (reply.delayMs) await Bun.sleep(reply.delayMs);
							if (reply.settleHa) printer.finishSend(reply.settleHa);
							if (conn.closed) return;
							if (reply.frame) socket.write(reply.frame);
							if (reply.close) socket.terminate();
						} else if (item.kind === 'ops') {
							// Odpowiedź na OPS istnieje tylko w trybie awarii „nie mówi Online" i jest ciszą;
							// poza nim emulator też nie mówi binarnie (sterownik schodzi na OPS tylko po awarii).
							printer.log(conn.id, 'rx', showBytes(item.raw));
							printer.log(conn.id, 'info', 'Ramka OPS (binarna): emulator jej nie obsługuje — cisza.');
						} else if (item.kind === 'garbage') {
							printer.log(conn.id, 'info', `Bajty poza ramką Online: ${showBytes(item.raw)}`);
						} else if (!printer.faults.offline) {
							printer.log(conn.id, 'info', 'Przepełniony bufor odbiorczy (er11).');
							socket.write(errFrame(null, PROTO.BUFFER_OVERRUN));
						}
					});
				}
			},
			close(socket) {
				socket.data.closed = true;
				printer.log(socket.data.id, 'info', 'Połączenie zamknięte.');
			},
			error(socket, error) {
				printer.log(socket.data?.id ?? 0, 'info', `Błąd gniazda: ${error.message}`);
			}
		}
	});
	printer.info.port = tcp.port;
	return { printer, port: tcp.port, stop: () => tcp.stop(true) };
}
