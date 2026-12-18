// Serwer HTTP emulatora NoviAPI na gołym gnieździe TCP (http.ts). Domyślny port drukarki
// to 8888 („Port serwera 1”, info.description „Uruchomienie protokołu NoviApi”); stronę
// i linię poleceń daje src/main.ts. Jeden listener = jeden serwer NoviAPI = jedno stanowisko
// POS; drugi POS to drugi listener z tą samą drukarką i `server: 2` (osobny token, wspólna kolejka).
import type { Emulator } from '../core/web.ts';
import { RequestParser, serializeResponse } from './http.ts';
import { Printer } from './printer.ts';

type Conn = { id: number; parser: RequestParser; chain: Promise<void>; closed: boolean };

export type Listener = Emulator & { printer: Printer };

export function startNoviapi(opts: { host: string; port: number; printer?: Printer; server?: number; timeScale?: number }): Listener {
	const printer = opts.printer ?? new Printer(() => new Date(), { host: opts.host, port: 0 });
	if (opts.timeScale !== undefined) printer.edocTimeScale = opts.timeScale;
	let nextConn = 1;

	const tcp = Bun.listen<Conn>({
		hostname: opts.host,
		port: opts.port,
		socket: {
			open(socket) {
				socket.data = { id: nextConn++, parser: new RequestParser(), chain: Promise.resolve(), closed: false };
				printer.log(socket.data.id, 'info', `Połączenie otwarte (${socket.remoteAddress}).`);
			},
			data(socket, chunk) {
				const conn = socket.data;
				for (const item of conn.parser.push(chunk)) {
					// Odpowiedzi idą w kolejności żądań (żądania sklejone w jednym zapisie).
					conn.chain = conn.chain.then(async () => {
						if (conn.closed) return;
						if ('error' in item) {
							printer.log(conn.id, 'info', `Błąd HTTP: ${item.error}`);
							socket.write(serializeResponse(item.status, { error: item.error }, true));
							socket.end();
							return;
						}
						const reply = await printer.handle(item, conn.id, opts.server ?? 1);
						if (conn.closed) return;
						if ('drop' in reply) return void socket.terminate();
						if ('silent' in reply) return;
						socket.write(serializeResponse(reply.status, reply.json, item.close));
						if (item.close) socket.end();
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
	if (!opts.server || opts.server === 1) printer.info.port = tcp.port;
	return { printer, port: tcp.port, stop: () => tcp.stop(true) };
}
