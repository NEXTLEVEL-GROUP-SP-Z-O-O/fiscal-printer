// Symulator drukarek fiskalnych — uruchomienie wszystkich emulatorów i strony.
// bun start [--only posnet,thermal,noviapi,elzab] [--posnet-port 9100] [--thermal-port 6001] [--noviapi-port 8888] [--elzab-port 9200] [--web 9180] [--lan] [--time-scale 1]
// Domyślnie wyłącznie 127.0.0.1; `--lan` otwiera gniazda i stronę na 0.0.0.0 bez
// żadnego uwierzytelniania.
import { networkInterfaces } from 'node:os';
import { startWeb, type Emulator } from './core/web.ts';
import { startElzab } from './elzab/server.ts';
import { startPosnet } from './posnet/server.ts';
import { startThermal } from './thermal/server.ts';
import { startNoviapi } from './noviapi/server.ts';

/**
 * Rejestr emulatorów: kolejna drukarka to katalog `src/<id>` z serwerem zwracającym
 * `Emulator` i jeden wpis tutaj — core i strona się nie zmieniają. Flaga portu: `--<id>-port`.
 */
const EMULATORS: Record<string, { port: number; start: (o: { host: string; port: number; timeScale: number }) => Emulator }> = {
	posnet: { port: 9100, start: startPosnet },
	thermal: { port: 6001, start: startThermal },
	noviapi: { port: 8888, start: startNoviapi },
	// Port: dokument ELZAB go nie podaje (<eth_ip_port> to tylko zakres 1–65534, s. 24).
	elzab: { port: 9200, start: startElzab }
};
export const PROTOCOLS = Object.keys(EMULATORS);

/** `timeScale`: mnożnik czasu oczekiwania na wysyłkę e-dokumentu (POSNET, NoviAPI); 1 = pełny czas (do 30 s), 0 = bez czekania. */
export type Options = { only: string[]; ports: Record<string, number>; web: number; lan: boolean; timeScale: number };

const USAGE = `Użycie: bun start [--only ${PROTOCOLS.join(',')}] ${PROTOCOLS.map((id) => `[--${id}-port ${EMULATORS[id].port}]`).join(' ')} [--web 9180] [--lan] [--time-scale 1]`;

export function parseArgs(argv: string[]): Options {
	const opts: Options = {
		only: [...PROTOCOLS],
		ports: Object.fromEntries(PROTOCOLS.map((id) => [id, EMULATORS[id].port])),
		web: 9180,
		lan: false,
		timeScale: 1
	};
	const port = (flag: string, value: string | undefined) => {
		const n = Number(value);
		if (value === undefined || !Number.isInteger(n) || n < 0 || n > 65535) throw new Error(`${flag}: oczekiwano portu 0–65535.`);
		return n;
	};
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i];
		const portOf = /^--([a-z]+)-port$/.exec(a)?.[1];
		if (a === '--lan') opts.lan = true;
		else if (a === '--web') opts.web = port(a, argv[++i]);
		else if (a === '--time-scale') {
			const n = Number(argv[++i]);
			if (!Number.isFinite(n) || n < 0 || n > 1) throw new Error('--time-scale: oczekiwano liczby 0–1.');
			opts.timeScale = n;
		}
		else if (portOf && portOf in EMULATORS) opts.ports[portOf] = port(a, argv[++i]);
		else if (a === '--only') {
			const list = (argv[++i] ?? '').split(',').filter(Boolean);
			if (!list.length || !list.every((p) => p in EMULATORS)) throw new Error(`--only: lista z ${PROTOCOLS.join(', ')}.`);
			opts.only = [...new Set(list)];
		} else throw new Error(`Nieznany argument: ${a}\n${USAGE}`);
	}
	return opts;
}

export function startAll(opts: Options) {
	const host = opts.lan ? '0.0.0.0' : '127.0.0.1';
	const running = opts.only.map((id) => ({ id, ...EMULATORS[id].start({ host, port: opts.ports[id], timeScale: opts.timeScale }) }));
	const web = startWeb({ host, port: opts.web, lan: opts.lan, devices: running.map((r) => r.printer) });
	return {
		host,
		running,
		webPort: web.port!,
		stop: () => {
			for (const r of running) r.stop();
			web.stop(true);
		}
	};
}

if (import.meta.main) {
	let opts: Options;
	try {
		opts = parseArgs(Bun.argv.slice(2));
	} catch (e) {
		console.error((e as Error).message);
		process.exit(2);
	}
	const run = startAll(opts);
	const web = `http://${run.host}:${run.webPort}/`;
	if (opts.lan) {
		console.error(
			'UWAGA: --lan — gniazda drukarek i strona nasłuchują na 0.0.0.0 bez uwierzytelniania.\n' +
				'Każdy w sieci może drukować na emulatorze i zmieniać jego stan. Używaj tylko w zaufanej sieci.'
		);
		for (const list of Object.values(networkInterfaces())) {
			for (const nic of list ?? []) {
				if (nic.family === 'IPv4' && !nic.internal) console.error(`  strona http://${nic.address}:${run.webPort}/`);
			}
		}
	}
	// Po jednym wierszu na drukarkę — czytają je testy end-to-end programów sprzedaży
	// (np. TrainOne): `<PROTOKÓŁ>_EMULATOR_READY printer=host:port web=adres`.
	for (const r of run.running) {
		console.log(`${r.id.toUpperCase()}_EMULATOR_READY printer=${run.host}:${r.port} web=${web}?device=${r.printer.id}`);
	}
	const stop = () => {
		run.stop();
		process.exit(0);
	};
	process.on('SIGINT', stop);
	process.on('SIGTERM', stop);
}
