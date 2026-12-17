// Gniazdo TCP emulatora ELZAB. Stronę i linię poleceń daje src/main.ts; tu tylko strumień
// bajtów połączenia i zapis odpowiedzi w kolejności zdarzeń.
import { ElzabStream } from './protocol.ts';
import { Printer, Session } from './printer.ts';
import type { Emulator } from '../core/web.ts';

type Conn = { session: Session; stream: ElzabStream; chain: Promise<void>; closed: boolean };

export type Listener = Emulator & { printer: Printer };

export function startElzab(opts: { host: string; port: number; printer?: Printer }): Listener {
	const printer = opts.printer ?? new Printer(() => new Date(), { host: opts.host, port: 0 });
	let nextConn = 1;

	const tcp = Bun.listen<Conn>({
		hostname: opts.host,
		port: opts.port,
		socket: {
			open(socket) {
				socket.data = { session: new Session(nextConn++), stream: new ElzabStream(), chain: Promise.resolve(), closed: false };
				printer.log(socket.data.session.id, 'info', `Połączenie otwarte (${socket.remoteAddress}).`);
			},
			data(socket, chunk) {
				const conn = socket.data;
				// Odpowiedzi jednego połączenia wychodzą w kolejności ramek, także status SL czy SE
				// za rozkazem, który jeszcze się wykonuje.
				for (const item of conn.stream.push(chunk)) {
					const pending = printer.submit(item, conn.session);
					conn.chain = conn.chain.then(async () => {
						const out = await pending;
						if (conn.closed) return;
						for (const r of out.replies) socket.write(r);
						if (out.close) socket.terminate();
					});
				}
			},
			close(socket) {
				socket.data.closed = true;
				printer.log(socket.data.session.id, 'info', 'Połączenie zamknięte.');
			},
			error(socket, error) {
				printer.log(socket.data?.session.id ?? 0, 'info', `Błąd gniazda: ${error.message}`);
			}
		}
	});
	printer.info.port = tcp.port;
	return { printer, port: tcp.port, stop: () => tcp.stop(true) };
}
