// Emulator drukarki fiskalnej POSNET Online — narzędzie deweloperskie (TO-2015).
// Uruchomienie: bun scripts/fiscal-emulator/main.ts [--port 9100] [--web 9180] [--lan]
// Gniazdo drukarki (TCP) i strona z paragonami/awariami (HTTP). Domyślnie wyłącznie
// 127.0.0.1; `--lan` otwiera oba na 0.0.0.0 bez żadnego uwierzytelniania.
import { networkInterfaces } from 'node:os';
import { FrameStream, PROTO, errFrame, showBytes } from './protocol.ts';
import { Printer, type Faults } from './printer.ts';

type Conn = { id: number; stream: FrameStream; chain: Promise<void>; closed: boolean };

export type Emulator = {
	printer: Printer;
	printerPort: number;
	webPort: number;
	stop: () => void;
};

export function startEmulator(opts: { port: number; web: number; lan: boolean }): Emulator {
	const host = opts.lan ? '0.0.0.0' : '127.0.0.1';
	const printer = new Printer(() => new Date(), { host, port: 0 });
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

	const web = Bun.serve({
		hostname: host,
		port: opts.web,
		fetch: (req) => handleWeb(req, printer, opts.lan, () => web.port)
	});

	return {
		printer,
		printerPort: tcp.port,
		webPort: web.port!,
		stop: () => {
			tcp.stop(true);
			web.stop(true);
		}
	};
}

// ─── Strona ────────────────────────────────────────────────────────────────

const JSON_HEADERS = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' };
const MAX_BODY = 4096;

async function handleWeb(req: Request, printer: Printer, lan: boolean, port: () => number | undefined) {
	const url = new URL(req.url);
	const hostHeader = req.headers.get('host') ?? '';
	// Poza `--lan` strona odpowiada tylko na adresy pętli zwrotnej: odcina DNS rebinding.
	if (!lan && ![`127.0.0.1:${port()}`, `localhost:${port()}`, `[::1]:${port()}`].includes(hostHeader)) {
		return new Response('Zły nagłówek Host.', { status: 421 });
	}

	if (req.method === 'GET' && url.pathname === '/') return page();
	if (req.method === 'GET' && url.pathname === '/api/state') {
		return new Response(JSON.stringify(printer.snapshot()), { headers: JSON_HEADERS });
	}

	const actions = ['/api/vat', '/api/faults', '/api/reset'];
	if (!actions.includes(url.pathname)) return new Response('Nie ma takiej strony.', { status: 404 });
	if (req.method !== 'POST') return new Response('Tylko POST.', { status: 405, headers: { allow: 'POST' } });

	// Zmiana stanu: tylko POST z Origin zgodnym z Host (ochrona przed cudzą stroną
	// w przeglądarce) i JSON-em, którego formularz z innej domeny nie wyśle.
	const origin = req.headers.get('origin');
	let originHost: string | null = null;
	try {
		originHost = origin ? new URL(origin).host : null;
	} catch {
		originHost = null;
	}
	if (!originHost || originHost !== hostHeader) return new Response('Zły Origin.', { status: 403 });
	if (!(req.headers.get('content-type') ?? '').startsWith('application/json')) {
		return new Response('Wymagany application/json.', { status: 415 });
	}
	if (Number(req.headers.get('content-length') ?? 0) > MAX_BODY) return new Response('Za duże.', { status: 413 });

	let body: any;
	try {
		const text = await req.text();
		if (text.length > MAX_BODY) return new Response('Za duże.', { status: 413 });
		body = text ? JSON.parse(text) : {};
	} catch {
		return json({ error: 'Niepoprawny JSON.' }, 400);
	}

	try {
		if (url.pathname === '/api/reset') printer.reset();
		else if (url.pathname === '/api/vat') {
			if (!Array.isArray(body.values) || !body.values.every((v: unknown) => typeof v === 'string')) {
				throw new Error('Pole values: siedem napisów.');
			}
			printer.setVat(body.values);
		} else printer.setFaults(parseFaults(body));
	} catch (e) {
		return json({ error: (e as Error).message }, 400);
	}
	return json(printer.snapshot(), 200);
}

function json(data: unknown, status: number) {
	return new Response(JSON.stringify(data), { status, headers: JSON_HEADERS });
}

/** Wyciąga z ciała tylko znane pola awarii o właściwym typie; resztę waliduje `setFaults`. */
function parseFaults(body: any): Partial<Faults> {
	const out: Partial<Faults> = {};
	const pick = <K extends keyof Faults>(key: K, type: 'number' | 'string' | 'boolean') => {
		if (key in body) {
			if (typeof body[key] !== type) throw new Error(`Pole ${key}: zły typ.`);
			out[key] = body[key];
		}
	};
	pick('mechanism', 'number');
	pick('refuseCommand', 'string');
	pick('refuseCode', 'number');
	pick('delaySeconds', 'number');
	pick('silentAfterTrend', 'boolean');
	pick('dropAfterTrend', 'boolean');
	pick('badCrc', 'string');
	pick('offline', 'boolean');
	return out;
}

function page(): Response {
	const nonce = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16))));
	const html = PAGE.replaceAll('__NONCE__', nonce);
	return new Response(html, {
		headers: {
			'content-type': 'text/html; charset=utf-8',
			'cache-control': 'no-store',
			'x-content-type-options': 'nosniff',
			'content-security-policy': `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`
		}
	});
}

// Treść z gniazda (nazwy pozycji, rozkazy w dzienniku) trafia do DOM wyłącznie przez
// `textContent` — nigdy `innerHTML` — więc `<script>` w nazwie towaru jest tylko tekstem.
const PAGE = /* html */ `<!doctype html>
<html lang="pl">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Emulator drukarki POSNET</title>
<style nonce="__NONCE__">
:root { --bg:#f4f1ea; --card:#ffffff; --ink:#1b1b1b; --muted:#555049; --line:#c9c2b4; --accent:#0b5a8f; --danger:#a12020; --paper:#fffdf5; }
* { box-sizing: border-box; }
body { margin:0; background:var(--bg); color:var(--ink); font:15px/1.45 system-ui, sans-serif; }
header { padding:12px 16px; background:#1f2a33; color:#fff; }
header h1 { margin:0; font-size:18px; }
header p { margin:2px 0 0; color:#d5dde3; font-size:13px; }
#lan { display:none; background:#8a1c1c; color:#fff; padding:8px 16px; font-weight:600; }
main { display:grid; grid-template-columns: minmax(0,1fr) minmax(0,1fr); gap:16px; padding:16px; align-items:start; }
@media (max-width: 800px) { main { grid-template-columns: minmax(0,1fr); } }
section { background:var(--card); border:1px solid var(--line); border-radius:8px; padding:12px 14px; min-width:0; }
h2 { margin:0 0 8px; font-size:15px; }
.mono { font:13px/1.35 ui-monospace, Menlo, Consolas, monospace; }
.doc { margin:0 0 14px; background:var(--paper); border:1px solid var(--line); box-shadow:0 1px 3px rgba(0,0,0,.15); padding:10px 12px; overflow-x:auto; }
.doc pre { margin:0; white-space:pre; }
.doc .meta { color:var(--muted); font-size:12px; margin-bottom:4px; }
label { display:block; margin:6px 0 2px; font-weight:600; font-size:13px; }
input[type=text], input[type=number], select { width:100%; min-height:44px; padding:6px 8px; border:1px solid #6d675c; border-radius:6px; background:#fff; color:var(--ink); font:inherit; }
.row { display:grid; grid-template-columns: repeat(auto-fill, minmax(110px, 1fr)); gap:8px; }
.check { display:flex; align-items:center; gap:8px; min-height:44px; font-weight:400; }
.check input { width:20px; height:20px; }
button { min-height:44px; padding:6px 14px; border:1px solid var(--accent); border-radius:6px; background:var(--accent); color:#fff; font:inherit; font-weight:600; cursor:pointer; }
button.secondary { background:#fff; color:var(--accent); }
button.danger { background:var(--danger); border-color:var(--danger); }
.actions { display:flex; flex-wrap:wrap; gap:8px; margin-top:10px; }
#status { min-height:22px; margin:8px 0 0; font-weight:600; }
#status.err { color:var(--danger); }
.hint { color:var(--muted); font-size:13px; margin:4px 0 0; }
#journal { max-height:420px; overflow:auto; }
.entry { display:grid; grid-template-columns: 7.5em 2.5em 3em minmax(0,1fr); gap:6px; padding:2px 0; border-bottom:1px solid #ece7dc; overflow-wrap:anywhere; }
.entry.rx .kind { color:#0b5a8f; } .entry.tx .kind { color:#2d6a1f; } .entry.info .kind { color:#7a4a00; }
.wide { grid-column: 1 / -1; }
</style>
</head>
<body>
<header>
<h1>Emulator drukarki POSNET Online</h1>
<p id="where">Łączenie…</p>
</header>
<div id="lan" role="alert"></div>
<main>
<section aria-labelledby="h-tape">
<h2 id="h-tape">Taśma — paragony i raporty</h2>
<p class="hint" id="counters"></p>
<div id="tape"></div>
</section>
<div>
<section aria-labelledby="h-vat">
<h2 id="h-vat">Stawki PTU (vatget)</h2>
<div class="row" id="vat"></div>
<p class="hint">Liczba 0–99,99, „zw" (zwolniona) albo „-" (nieaktywna). Nie wszystkie mogą być nieaktywne.</p>
<div class="actions"><button id="save-vat" type="button">Zapisz stawki</button></div>
</section>
<section aria-labelledby="h-faults" style="margin-top:16px">
<h2 id="h-faults">Awarie</h2>
<label for="f-mech">Mechanizm (sprn) — druk odmawia, gdy ≠ brak błędu</label>
<select id="f-mech"></select>
<div class="row">
<div><label for="f-refcmd">Odmów rozkazu</label><input type="text" id="f-refcmd" placeholder="np. trend" autocomplete="off"></div>
<div><label for="f-refcode">Kodem</label><input type="number" id="f-refcode" min="1" max="9999"></div>
<div><label for="f-delay">Opóźnienie [s]</label><input type="number" id="f-delay" min="0" max="120" step="0.5"></div>
</div>
<label class="check"><input type="checkbox" id="f-silent"> Cisza po trend (paragon wydrukowany, brak odpowiedzi)</label>
<label class="check"><input type="checkbox" id="f-drop"> Zerwanie połączenia po trend</label>
<label class="check"><input type="checkbox" id="f-offline"> Nie mówi Online (cisza na każdą ramkę i OPS)</label>
<label for="f-crc">Zły CRC w odpowiedzi</label>
<select id="f-crc"><option value="off">wyłączony</option><option value="all">każda odpowiedź</option><option value="trend">tylko odpowiedź na trend</option></select>
<div class="actions"><button id="save-faults" type="button">Zastosuj awarie</button><button id="clear-faults" class="secondary" type="button">Wyłącz wszystkie</button></div>
</section>
<section aria-labelledby="h-reset" style="margin-top:16px">
<h2 id="h-reset">Stan kasy</h2>
<p class="hint">Reset czyści taśmę, liczniki, raporty i transakcję, przywraca stawki A 23 / B 8 / C 5 / D 0 / G zw. Awarie i dziennik zostają.</p>
<div class="actions"><button id="reset" class="danger" type="button">Reset stanu</button></div>
</section>
<p id="status" role="status"></p>
</div>
<section class="wide" aria-labelledby="h-journal">
<h2 id="h-journal">Dziennik rozkazów i odpowiedzi</h2>
<div id="journal" class="mono"></div>
</section>
</main>
<script nonce="__NONCE__">
const $ = (id) => document.getElementById(id);
const statusEl = $('status');
let loaded = false, lastTape = '', lastJournal = '';

function el(tag, cls, text) { const e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; }
function say(text, isErr) { statusEl.textContent = text; statusEl.className = isErr ? 'err' : ''; }

function fill(state) {
  const vat = $('vat'); vat.replaceChildren();
  state.vat.forEach((v, i) => {
    const wrap = el('div'); const l = el('label', '', 'PTU ' + 'ABCDEFG'[i]); l.htmlFor = 'vat-' + i;
    const input = el('input'); input.type = 'text'; input.id = 'vat-' + i; input.value = v; input.autocomplete = 'off';
    wrap.append(l, input); vat.append(wrap);
  });
  const mech = $('f-mech'); mech.replaceChildren();
  for (const [code, label] of Object.entries(state.mechanismCodes)) {
    const o = el('option', '', code + ' — ' + label); o.value = code; mech.append(o);
  }
  const f = state.faults;
  mech.value = String(f.mechanism); $('f-refcmd').value = f.refuseCommand; $('f-refcode').value = f.refuseCode;
  $('f-delay').value = f.delaySeconds; $('f-silent').checked = f.silentAfterTrend; $('f-drop').checked = f.dropAfterTrend;
  $('f-offline').checked = f.offline; $('f-crc').value = f.badCrc;
  loaded = true;
}

function draw(state) {
  $('where').textContent = 'Drukarka (TCP): ' + state.info.host + ':' + state.info.port + ' · uruchomiony ' + state.startedAt;
  const c = state.counters;
  $('counters').textContent = 'Paragony: ' + c.receipts + ' · anulowane: ' + c.cancelled + ' · raporty dobowe: ' + c.dailyReports +
    ' · dokumenty w pamięci chronionej: ' + c.documents + (state.transaction ? ' · OTWARTA TRANSAKCJA (' + state.transaction.lines + ' poz.)' : '');
  const tapeKey = JSON.stringify(state.tape);
  if (tapeKey !== lastTape) {
    lastTape = tapeKey; const tape = $('tape'); tape.replaceChildren();
    if (!state.tape.length) tape.append(el('p', 'hint', 'Brak wydruków.'));
    for (const doc of state.tape) {
      const d = el('article', 'doc');
      d.append(el('div', 'meta', '#' + doc.seq + ' · ' + doc.kind + ' · ' + doc.at));
      const pre = el('pre', 'mono'); pre.textContent = doc.lines.join('\\n');
      d.append(pre); tape.append(d);
    }
  }
  const jKey = JSON.stringify(state.journal);
  if (jKey !== lastJournal) {
    lastJournal = jKey; const j = $('journal'); j.replaceChildren();
    for (const e of state.journal) {
      const row = el('div', 'entry ' + e.kind);
      row.append(el('span', '', e.at), el('span', '', '#' + e.conn), el('span', 'kind', e.kind === 'rx' ? 'RX' : e.kind === 'tx' ? 'TX' : 'i'), el('span', '', e.text));
      j.append(row);
    }
  }
}

async function refresh() {
  try {
    const res = await fetch('/api/state', { cache: 'no-store' });
    const state = await res.json();
    if (!loaded) fill(state);
    draw(state);
  } catch (e) { $('where').textContent = 'Brak połączenia z emulatorem: ' + e.message; }
}

async function post(path, body, okText) {
  try {
    const res = await fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const data = await res.json();
    if (!res.ok) { say(data.error || ('Błąd ' + res.status), true); return; }
    fill(data); draw(data); say(okText, false);
  } catch (e) { say('Błąd: ' + e.message, true); }
}

$('save-vat').onclick = () => post('/api/vat', { values: [0,1,2,3,4,5,6].map((i) => $('vat-' + i).value) }, 'Stawki zapisane.');
const faultsBody = () => ({
  mechanism: Number($('f-mech').value), refuseCommand: $('f-refcmd').value.trim().toLowerCase(), refuseCode: Number($('f-refcode').value),
  delaySeconds: Number($('f-delay').value), silentAfterTrend: $('f-silent').checked, dropAfterTrend: $('f-drop').checked,
  offline: $('f-offline').checked, badCrc: $('f-crc').value
});
$('save-faults').onclick = () => post('/api/faults', faultsBody(), 'Awarie zastosowane.');
$('clear-faults').onclick = () => post('/api/faults', { mechanism: 0, refuseCommand: '', delaySeconds: 0, silentAfterTrend: false, dropAfterTrend: false, offline: false, badCrc: 'off' }, 'Awarie wyłączone.');
$('reset').onclick = () => post('/api/reset', {}, 'Stan kasy zresetowany.');

if (location.hostname !== '127.0.0.1' && location.hostname !== 'localhost' && location.hostname !== '[::1]') {
  const lan = $('lan'); lan.style.display = 'block';
  lan.textContent = 'Strona otwarta spoza tego komputera (tryb --lan): każdy w sieci może zmieniać stan kasy i awarie.';
}
refresh(); setInterval(refresh, 1000);
</script>
</body>
</html>`;

// ─── Uruchomienie z linii poleceń ──────────────────────────────────────────

function parseArgs(argv: string[]) {
	const opts = { port: 9100, web: 9180, lan: false };
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i];
		if (a === '--lan') opts.lan = true;
		else if (a === '--port' || a === '--web') {
			const n = Number(argv[++i]);
			if (!Number.isInteger(n) || n < 0 || n > 65535) throw new Error(`${a}: oczekiwano portu 0–65535.`);
			opts[a === '--port' ? 'port' : 'web'] = n;
		} else throw new Error(`Nieznany argument: ${a}\nUżycie: bun main.ts [--port 9100] [--web 9180] [--lan]`);
	}
	return opts;
}

if (import.meta.main) {
	let opts;
	try {
		opts = parseArgs(Bun.argv.slice(2));
	} catch (e) {
		console.error((e as Error).message);
		process.exit(2);
	}
	const emulator = startEmulator(opts);
	const host = opts.lan ? '0.0.0.0' : '127.0.0.1';
	if (opts.lan) {
		console.error(
			'UWAGA: --lan — gniazdo drukarki i strona nasłuchują na 0.0.0.0 bez uwierzytelniania.\n' +
				'Każdy w sieci może drukować na emulatorze i zmieniać jego stan. Używaj tylko w zaufanej sieci.'
		);
		for (const list of Object.values(networkInterfaces())) {
			for (const nic of list ?? []) {
				if (nic.family === 'IPv4' && !nic.internal) {
					console.error(`  drukarka ${nic.address}:${emulator.printerPort} · strona http://${nic.address}:${emulator.webPort}/`);
				}
			}
		}
	}
	// Wiersz czytany przez test end-to-end (apps/frontdesk/test/services/fiscal).
	console.log(`POSNET_EMULATOR_READY printer=${host}:${emulator.printerPort} web=http://${host}:${emulator.webPort}/`);
	const stop = () => {
		emulator.stop();
		process.exit(0);
	};
	process.on('SIGINT', stop);
	process.on('SIGTERM', stop);
}
