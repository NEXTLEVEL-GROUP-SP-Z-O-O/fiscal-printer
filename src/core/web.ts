// Strona emulatora: taśma, dziennik, stawki, awarie i klawiatura każdej emulowanej
// drukarki, z przełącznikiem drukarek. Każda drukarka ma osobny stan; strona zna je
// tylko przez interfejs `Device`.
import type { JournalEntry } from './journal.ts';
import type { TapeDoc } from './tape.ts';

export type Control = {
	key: string;
	label: string;
	type: 'select' | 'checkbox' | 'number' | 'text';
	/** `fault` wyłącza przycisk „Wyłącz awarie”; `setting` zostaje. */
	group: 'fault' | 'setting';
	options?: [string, string][];
	/** Wartość listy wysyłana jako liczba. */
	numeric?: boolean;
	min?: number;
	max?: number;
	step?: number;
	placeholder?: string;
};

export type Value = string | number | boolean;

export type DeviceView = {
	id: string;
	title: string;
	endpoint: string;
	startedAt: string;
	counters: string;
	vat: string[];
	controls: Control[];
	values: Record<string, Value>;
	faultDefaults: Record<string, Value>;
	resetHint: string;
	/** Klawisze kasy; pusta lista — drukarka nie ma klawiatury w emulacji. */
	keys: string[];
	prompt: { text: string; keys: string[] } | null;
	tape: TapeDoc[];
	journal: JournalEntry[];
};

export interface Device {
	id: string;
	title: string;
	view(): DeviceView;
	setVat(values: string[]): void;
	applySettings(body: Record<string, unknown>): void;
	reset(): void;
	press(key: string): void;
}

/** Uruchomiony emulator jednej drukarki: urządzenie dla strony i jego gniazdo TCP. */
export type Emulator = { printer: Device; port: number; stop: () => void };

const JSON_HEADERS = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' };
const MAX_BODY = 4096;
const ACTIONS = ['vat', 'settings', 'reset', 'key'];

export function startWeb(opts: { host: string; port: number; lan: boolean; devices: Device[] }) {
	const server: ReturnType<typeof Bun.serve> = Bun.serve({
		hostname: opts.host,
		port: opts.port,
		fetch: (req) => handleWeb(req, opts.devices, opts.lan, () => server.port)
	});
	return server;
}

async function handleWeb(req: Request, devices: Device[], lan: boolean, port: () => number | undefined): Promise<Response> {
	const url = new URL(req.url);
	const hostHeader = req.headers.get('host') ?? '';
	// Poza `--lan` strona odpowiada tylko na adresy pętli zwrotnej: odcina DNS rebinding.
	if (!lan && ![`127.0.0.1:${port()}`, `localhost:${port()}`, `[::1]:${port()}`].includes(hostHeader)) {
		return new Response('Zły nagłówek Host.', { status: 421 });
	}

	if (req.method === 'GET' && url.pathname === '/') return page();
	if (req.method === 'GET' && url.pathname === '/api/devices') {
		return json(devices.map((d) => ({ id: d.id, title: d.title })), 200);
	}
	if (req.method === 'GET' && url.pathname === '/api/state') {
		const id = url.searchParams.get('device');
		const device = id ? devices.find((d) => d.id === id) : devices[0];
		if (!device) return new Response('Nie ma takiej drukarki.', { status: 404 });
		return json(device.view(), 200);
	}

	const m = /^\/api\/([a-z]+)\/([a-z]+)$/.exec(url.pathname);
	const device = m ? devices.find((d) => d.id === m[1]) : undefined;
	if (!m || !device || !ACTIONS.includes(m[2])) return new Response('Nie ma takiej strony.', { status: 404 });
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
	if (typeof body !== 'object' || body === null || Array.isArray(body)) return json({ error: 'Oczekiwano obiektu JSON.' }, 400);

	try {
		const action = m[2];
		if (action === 'reset') device.reset();
		else if (action === 'vat') {
			if (!Array.isArray(body.values) || !body.values.every((v: unknown) => typeof v === 'string')) {
				throw new Error('Pole values: siedem napisów.');
			}
			device.setVat(body.values);
		} else if (action === 'key') {
			if (typeof body.key !== 'string') throw new Error('Pole key: napis.');
			device.press(body.key);
		} else device.applySettings(body);
	} catch (e) {
		return json({ error: (e as Error).message }, 400);
	}
	return json(device.view(), 200);
}

function json(data: unknown, status: number) {
	return new Response(JSON.stringify(data), { status, headers: JSON_HEADERS });
}

/** Wyciąga z ciała tylko pola o oczekiwanym typie; wartości sprawdza urządzenie. */
export function pickTyped<T extends Record<string, Value>>(body: Record<string, unknown>, types: { [K in keyof T]: 'number' | 'string' | 'boolean' }): Partial<T> {
	const out: Partial<T> = {};
	for (const key of Object.keys(types) as (keyof T & string)[]) {
		if (key in body) {
			if (typeof body[key] !== types[key]) throw new Error(`Pole ${key}: zły typ.`);
			out[key] = body[key] as T[typeof key];
		}
	}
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
<title>Emulator drukarek fiskalnych</title>
<style nonce="__NONCE__">
:root { --bg:#f4f1ea; --card:#ffffff; --ink:#1b1b1b; --muted:#555049; --line:#c9c2b4; --accent:#0b5a8f; --danger:#a12020; --paper:#fffdf5; --head:#1f2a33; --head-ink:#d5dde3; --warn-bg:#fff4d6; --warn-line:#a86b00; }
* { box-sizing: border-box; }
body { margin:0; background:var(--bg); color:var(--ink); font:15px/1.45 system-ui, sans-serif; }
header { padding:12px 16px; background:var(--head); color:#fff; display:flex; flex-wrap:wrap; gap:8px 16px; align-items:center; }
header h1 { margin:0; font-size:18px; }
header p { margin:0; color:var(--head-ink); font-size:13px; flex-basis:100%; }
#devices { display:flex; flex-wrap:wrap; gap:6px; }
#devices button { background:transparent; color:#fff; border-color:var(--head-ink); }
#devices button[aria-pressed="true"] { background:#fff; color:var(--head); }
#lan { display:none; background:#8a1c1c; color:#fff; padding:8px 16px; font-weight:600; }
main { display:grid; grid-template-columns: minmax(0,1fr) minmax(0,1fr); gap:16px; padding:16px; align-items:start; }
@media (max-width: 800px) { main { grid-template-columns: minmax(0,1fr); } }
section { background:var(--card); border:1px solid var(--line); border-radius:8px; padding:12px 14px; min-width:0; }
.stack > section + section { margin-top:16px; }
h2 { margin:0 0 8px; font-size:15px; }
.mono { font:13px/1.35 ui-monospace, Menlo, Consolas, monospace; }
.doc { margin:0 0 14px; background:var(--paper); border:1px solid var(--line); box-shadow:0 1px 3px rgba(0,0,0,.15); padding:10px 12px; overflow-x:auto; }
.doc pre { margin:0; white-space:pre; }
.doc .meta { color:var(--muted); font-size:12px; margin-bottom:4px; }
label { display:block; margin:6px 0 2px; font-weight:600; font-size:13px; }
input[type=text], input[type=number], select { width:100%; min-height:44px; padding:6px 8px; border:1px solid #6d675c; border-radius:6px; background:#fff; color:var(--ink); font:inherit; }
.row { display:grid; grid-template-columns: repeat(auto-fill, minmax(110px, 1fr)); gap:8px; }
.check { display:flex; align-items:center; gap:8px; min-height:44px; font-weight:400; }
.check input { width:20px; height:20px; flex:none; }
button { min-height:44px; padding:6px 14px; border:1px solid var(--accent); border-radius:6px; background:var(--accent); color:#fff; font:inherit; font-weight:600; cursor:pointer; }
button:disabled { opacity:.45; cursor:not-allowed; }
button.secondary { background:#fff; color:var(--accent); }
button.danger { background:var(--danger); border-color:var(--danger); }
button:focus-visible { outline:3px solid #f0b400; outline-offset:2px; }
.actions { display:flex; flex-wrap:wrap; gap:8px; margin-top:10px; }
#status { min-height:22px; margin:8px 0 0; font-weight:600; }
#status.err { color:var(--danger); }
.hint { color:var(--muted); font-size:13px; margin:4px 0 0; }
#prompt { margin:0 0 8px; padding:8px 10px; border:1px solid var(--line); border-radius:6px; }
#prompt.on { background:var(--warn-bg); border-color:var(--warn-line); font-weight:600; }
#journal { max-height:420px; overflow:auto; }
.entry { display:grid; grid-template-columns: 7.5em 2.5em 3em minmax(0,1fr); gap:6px; padding:2px 0; border-bottom:1px solid #ece7dc; overflow-wrap:anywhere; }
@media (max-width: 480px) { .entry { grid-template-columns: 12.5ch 3ch 2ch minmax(0,1fr); gap:4px; } }
.entry.rx .kind { color:#0b5a8f; } .entry.tx .kind { color:#2d6a1f; } .entry.info .kind { color:#7a4a00; }
.wide { grid-column: 1 / -1; }
</style>
</head>
<body>
<header>
<h1>Emulator drukarek fiskalnych</h1>
<nav id="devices" aria-label="Drukarka"></nav>
<p id="where">Łączenie…</p>
</header>
<div id="lan" role="alert"></div>
<main>
<section aria-labelledby="h-tape">
<h2 id="h-tape">Taśma — paragony i raporty</h2>
<p class="hint" id="counters"></p>
<div id="tape"></div>
</section>
<div class="stack">
<section aria-labelledby="h-keys" id="keys-section" hidden>
<h2 id="h-keys">Wyświetlacz i klawiatura kasy</h2>
<p id="prompt" role="status" aria-live="polite"></p>
<div class="actions" id="keys"></div>
</section>
<section aria-labelledby="h-vat">
<h2 id="h-vat">Stawki PTU</h2>
<div class="row" id="vat"></div>
<p class="hint">Liczba 0–99,99, „zw" (zwolniona) albo „-" (nieaktywna). Nie wszystkie mogą być nieaktywne.</p>
<div class="actions"><button id="save-vat" type="button">Zapisz stawki</button></div>
</section>
<section aria-labelledby="h-faults">
<h2 id="h-faults">Awarie i ustawienia</h2>
<div id="controls"></div>
<div class="actions"><button id="save-settings" type="button">Zastosuj</button><button id="clear-faults" class="secondary" type="button">Wyłącz awarie</button></div>
</section>
<section aria-labelledby="h-reset">
<h2 id="h-reset">Stan kasy</h2>
<p class="hint" id="reset-hint"></p>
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
let device = new URLSearchParams(location.search).get('device') || '';
let current = null, loaded = false, lastTape = '', lastJournal = '';

function el(tag, cls, text) { const e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; }
function say(text, isErr) { statusEl.textContent = text; statusEl.className = isErr ? 'err' : ''; }

function fill(state) {
  current = state;
  const vat = $('vat'); vat.replaceChildren();
  state.vat.forEach((v, i) => {
    const wrap = el('div'); const l = el('label', '', 'PTU ' + 'ABCDEFG'[i]); l.htmlFor = 'vat-' + i;
    const input = el('input'); input.type = 'text'; input.id = 'vat-' + i; input.value = v; input.autocomplete = 'off';
    wrap.append(l, input); vat.append(wrap);
  });
  const box = $('controls'); box.replaceChildren();
  for (const c of state.controls) {
    const id = 'c-' + c.key, value = state.values[c.key];
    if (c.type === 'checkbox') {
      const l = el('label', 'check'); const input = el('input'); input.type = 'checkbox'; input.id = id; input.checked = !!value;
      l.append(input, document.createTextNode(' ' + c.label)); box.append(l); continue;
    }
    const l = el('label', '', c.label); l.htmlFor = id; box.append(l);
    let input;
    if (c.type === 'select') {
      input = el('select');
      for (const [v, label] of c.options) { const o = el('option', '', label); o.value = v; input.append(o); }
    } else {
      input = el('input'); input.type = c.type; input.autocomplete = 'off';
      if (c.placeholder) input.placeholder = c.placeholder;
      for (const k of ['min', 'max', 'step']) if (c[k] !== undefined) input[k] = String(c[k]);
    }
    input.id = id; input.value = String(value); box.append(input);
  }
  $('reset-hint').textContent = state.resetHint;
  const keys = $('keys'); keys.replaceChildren();
  $('keys-section').hidden = !state.keys.length;
  for (const k of state.keys) {
    const b = el('button', 'secondary', k); b.type = 'button'; b.dataset.key = k;
    b.onclick = () => post('key', { key: k }, 'Klawisz ' + k + '.'); keys.append(b);
  }
  loaded = true;
}

function settingsBody(onlyFaults) {
  const body = {};
  for (const c of current.controls) {
    if (onlyFaults) { if (c.group === 'fault') body[c.key] = current.faultDefaults[c.key]; continue; }
    const input = $('c-' + c.key);
    if (c.type === 'checkbox') body[c.key] = input.checked;
    else if (c.type === 'number' || c.numeric) body[c.key] = Number(input.value);
    else body[c.key] = input.value.trim();
  }
  return body;
}

function draw(state) {
  $('where').textContent = state.title + ' · gniazdo TCP ' + state.endpoint + ' · uruchomiony ' + state.startedAt;
  $('counters').textContent = state.counters;
  const p = $('prompt');
  p.textContent = state.prompt ? state.prompt.text : 'Brak komunikatu — kasa przetwarza rozkazy.';
  p.className = state.prompt ? 'on' : '';
  for (const b of $('keys').children) b.disabled = !(state.prompt && state.prompt.keys.includes(b.dataset.key));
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

async function devices() {
  const list = await (await fetch('/api/devices', { cache: 'no-store' })).json();
  if (!list.some((d) => d.id === device)) device = list[0].id;
  const nav = $('devices'); nav.replaceChildren();
  for (const d of list) {
    const b = el('button', '', d.title); b.type = 'button'; b.setAttribute('aria-pressed', String(d.id === device));
    b.onclick = () => {
      device = d.id; loaded = false; lastTape = ''; lastJournal = ''; say('', false);
      history.replaceState(null, '', '?device=' + encodeURIComponent(device));
      for (const x of nav.children) x.setAttribute('aria-pressed', String(x === b));
      refresh();
    };
    nav.append(b);
  }
}

async function refresh() {
  try {
    const res = await fetch('/api/state?device=' + encodeURIComponent(device), { cache: 'no-store' });
    const state = await res.json();
    if (state.id !== device) return;
    if (!loaded) fill(state);
    draw(state);
  } catch (e) { $('where').textContent = 'Brak połączenia z emulatorem: ' + e.message; }
}

async function post(action, body, okText) {
  try {
    const res = await fetch('/api/' + device + '/' + action, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const data = await res.json();
    if (!res.ok) { say(data.error || ('Błąd ' + res.status), true); return; }
    fill(data); draw(data); say(okText, false);
  } catch (e) { say('Błąd: ' + e.message, true); }
}

$('save-vat').onclick = () => post('vat', { values: [0,1,2,3,4,5,6].map((i) => $('vat-' + i).value) }, 'Stawki zapisane.');
$('save-settings').onclick = () => post('settings', settingsBody(false), 'Zastosowano.');
$('clear-faults').onclick = () => post('settings', settingsBody(true), 'Awarie wyłączone.');
$('reset').onclick = () => post('reset', {}, 'Stan kasy zresetowany.');

if (location.hostname !== '127.0.0.1' && location.hostname !== 'localhost' && location.hostname !== '[::1]') {
  const lan = $('lan'); lan.style.display = 'block';
  lan.textContent = 'Strona otwarta spoza tego komputera (tryb --lan): każdy w sieci może zmieniać stan kasy i awarie.';
}
devices().then(refresh).catch((e) => { $('where').textContent = 'Brak połączenia z emulatorem: ' + e.message; });
setInterval(refresh, 1000);
</script>
</body>
</html>`;
