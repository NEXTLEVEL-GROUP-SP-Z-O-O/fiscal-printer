// Gniazdo TCP emulatora Thermal. Stronę i linię poleceń daje src/main.ts; tu tylko
// strumień bajtów połączenia i zapis odpowiedzi w kolejności zdarzeń.
import { ThermalStream } from './protocol.ts';
import { Printer } from './printer.ts';
import type { Emulator } from '../core/web.ts';

type Conn = { id: number; stream: ThermalStream; closed: boolean };

export type Listener = Emulator & { printer: Printer };

export function startThermal(opts: { host: string; port: number; printer?: Printer }): Listener {
	const printer = opts.printer ?? new Printer(() => new Date(), { host: opts.host, port: 0 });
	let nextConn = 1;

	const tcp = Bun.listen<Conn>({
		hostname: opts.host,
		port: opts.port,
		socket: {
			open(socket) {
				socket.data = { id: nextConn++, stream: new ThermalStream(), closed: false };
				printer.log(socket.data.id, 'info', `Połączenie otwarte (${socket.remoteAddress}).`);
			},
			data(socket, chunk) {
				const conn = socket.data;
				for (const item of conn.stream.push(chunk)) {
					printer.submit(item, conn.id).then((out) => {
						if (conn.closed) return;
						for (const r of out.replies) socket.write(r);
						if (out.close) socket.terminate();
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
