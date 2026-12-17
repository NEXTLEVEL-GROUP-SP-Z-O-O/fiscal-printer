// Testy emulatora NoviAPI. Dwie części:
// 1. Wyrocznia: specs/noviapi.json (dokument producenta, poza repozytorium) wczytany w teście —
//    schematy żądań emulatora muszą się z nim zgadzać po normalizacji, każda odpowiedź
//    emulatora musi przejść schemat odpowiedzi z dokumentu, a kody wyjątków — przykłady.
//    Brak pliku = jawny skip z powodem (CI nie ma dokumentu).
// 2. Zachowanie z opisów prozą (nazwa ścieżki/schematu w nazwie testu).
import { describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { Wire } from '../core/wire.ts';
import { sequence } from '../thermal/protocol.ts';
import { rawRequest, responseParser, type HttpResponse } from './http.ts';
import { Printer } from './printer.ts';
import { validate, type Schema } from './schema.ts';
import { DAILY_REPORT, RECEIPT, REQUEST_SCHEMAS } from './schemas.ts';
import { NoviClient, articleOf, call } from './scenario-client.ts';
import { startNoviapi } from './server.ts';

const DOC_PATH = new URL('../../specs/noviapi.json', import.meta.url).pathname;
const HAVE_DOC = existsSync(DOC_PATH);
const DOC: any = HAVE_DOC ? await Bun.file(DOC_PATH).json() : null;
const withDoc = test.skipIf(!HAVE_DOC);
const DOC_NOTE = HAVE_DOC ? '' : ' [POMINIĘTY: brak specs/noviapi.json — pobierz go według specs/README.md]';

const resolveDoc = (ref: string): Schema => DOC.components.schemas[ref.split('/').pop()!];

const DEC = new Date(2026, 11, 17, 10, 30);
const HEX32 = /^[0-9a-f]{32}$/;
const MIN = 60_000;

async function boot(start = DEC) {
	let t = start.getTime();
	const printer = new Printer(() => new Date(t));
	const tcp = startNoviapi({ host: '127.0.0.1', port: 0, printer });
	const c = new NoviClient(tcp.port);
	expect(await c.auth()).toBe(true);
	return { printer, c, port: tcp.port, advance: (ms: number) => (t += ms), stop: () => tcp.stop() };
}
type Boot = Awaited<ReturnType<typeof boot>>;
const withPrinter = (name: string, fn: (b: Boot) => Promise<void>, start?: Date) =>
	test(name, async () => {
		const b = await boot(start);
		try {
			await fn(b);
		} finally {
			b.stop();
		}
	});

const receiptBody = (items: object[], total: string, extra: Record<string, unknown> = {}, summary: Record<string, unknown> = {}) => ({
	receipt: { items, summary: { total, pay_in: total, ...summary }, ...extra }
});
const MILK = { article: { name: 'Mleko', ptu: 'A', quantity: '1', price: '3.49', value: '3.49' } };
const receipts = (p: Printer) => p.tape.filter((d) => d.kind === 'receipt');
const errorOf = (r: HttpResponse | null) => r?.json.request.error;

// ─── 1. Wyrocznia: dokument producenta ─────────────────────────────────────

/**
 * Normalizacja schematu z dokumentu do porównania: rozwija `$ref` (pola obok `$ref` OpenAPI
 * 3.0 ignoruje), usuwa adnotacje (opisy, tytuły, `format`, przykłady) i słowa bez znaczenia
 * dla danego typu (`additionalProperties` przy tablicy i napisie, `additionalItems` bez krotki).
 */
function norm(n: any): any {
	if (Array.isArray(n)) return n.map(norm);
	if (!n || typeof n !== 'object') return n;
	if (n.$ref) return norm(resolveDoc(n.$ref));
	const out: any = {};
	for (const [k, v] of Object.entries(n)) {
		if (['description', 'title', 'format', 'example', 'examples', '$comment', 'default', 'definitions'].includes(k)) continue;
		out[k] = k === 'properties' ? Object.fromEntries(Object.entries(v as object).map(([p, s]) => [p, norm(s)])) : norm(v);
	}
	if (out.type && out.type !== 'object') delete out.additionalProperties;
	if (!Array.isArray(out.items)) delete out.additionalItems;
	if (out.required) out.required = [...out.required].sort();
	return out;
}

const requestSchemaOf = (kind: string) => DOC.paths[`/api/v1/${kind}`].post.requestBody.content['application/json'].schema;
const example = (name: string) => DOC.components.examples[name].value;

describe(`noviapi — zgodność ze specs/noviapi.json${DOC_NOTE}`, () => {
	for (const kind of Object.keys(REQUEST_SCHEMAS) as (keyof typeof REQUEST_SCHEMAS)[]) {
		withDoc(`schemat żądania POST /api/v1/${kind} = schemat z dokumentu (nazwy, typy, długości, wzorce, wymagane)`, () => {
			expect(norm(REQUEST_SCHEMAS[kind])).toEqual(norm(requestSchemaOf(kind)));
		});
	}

	withDoc('kontrola: jedna zmieniona granica długości daje różnicę (porównanie nie jest ślepe)', () => {
		const broken = structuredClone(RECEIPT) as any;
		broken.properties.receipt.properties.items.items.anyOf[0].properties.article.properties.name.maxLength = 40;
		expect(norm(broken)).not.toEqual(norm(requestSchemaOf('receipt')));
	});

	withDoc('każdy przykład żądania z dokumentu przechodzi walidację emulatora i jest przyjęty (201 STORED)', async () => {
		const b = await boot();
		try {
			for (const kind of Object.keys(REQUEST_SCHEMAS)) {
				const examples = DOC.paths[`/api/v1/${kind}`].post.requestBody.content['application/json'].examples;
				for (const ex of Object.values<any>(examples)) {
					const body = example(ex.$ref.split('/').pop());
					expect({ kind, errors: validate(REQUEST_SCHEMAS[kind as keyof typeof REQUEST_SCHEMAS], body) }).toEqual({ kind, errors: [] });
					const r = await b.c.req('POST', `/api/v1/${kind}`, body);
					expect({ kind, status: r?.status, s: r?.json?.request?.status }).toEqual({ kind, status: 201, s: 'STORED' });
					await b.c.req('DELETE', `/api/v1/${kind}/${r?.json.request.id}`); // inaczej raport dobowy dostałby 409
				}
			}
		} finally {
			b.stop();
		}
	});

	withDoc('wpisy błędów walidacji jak w przykładach validation_exception i validation_exception-4', async () => {
		const b = await boot();
		try {
			const ptu = await b.c.req('POST', '/api/v1/receipt', receiptBody([{ article: { ...MILK.article, ptu: 'AB' } }], '3.49'));
			expect(ptu?.status).toBe(400);
			expect(ptu?.json).toEqual(example('validation_exception'));
			const date = await b.c.req('POST', '/api/v1/daily_report', { daily_report: { date: '2023-05-29' } });
			expect(date?.json).toEqual(example('validation_exception-4'));
		} finally {
			b.stop();
		}
	});

	withDoc('wyjątki: kody i opisy jak w przykładach dokumentu', async () => {
		const b = await boot();
		try {
			const strip = (j: any) => JSON.parse(JSON.stringify(j, (k, v) => (k === 'allowed_refresh_date' || k === 'daily_report_id' ? undefined : v)));
			expect((await call(b.port, 'GET', '/api/v1/queue', { token: 'zly' }))?.json).toEqual(example('token'));
			expect((await b.c.req('GET', `/api/v1/receipt/${'0'.repeat(32)}`))?.json).toEqual(example('not_found'));
			expect((await b.c.req('POST', '/api/v1/receipt', '{"receipt":'))?.json.exception).toMatchObject({ code: 7, description: 'JSON Parse Error' });
			const done = await b.c.document('receipt', receiptBody([MILK], '3.49'));
			expect((await b.c.req('DELETE', `/api/v1/receipt/${done.id}`))?.json).toEqual(example('deletion_not_allowed'));
			const stored = await b.c.req('POST', '/api/v1/receipt', receiptBody([MILK], '3.49'));
			expect((await b.c.req('POST', '/api/v1/daily_report', { daily_report: { date: '17/12/2026' } }))?.json).toEqual(example('requests_in_queue'));
			expect((await b.c.req('DELETE', `/api/v1/receipt/${stored?.json.request.id}`))?.json).toEqual(example('deleted'));
			expect((await b.c.req('DELETE', '/api/v1/queue'))?.json).toEqual(example('delete'));
			expect((await b.c.req('GET', '/api/v1/queue'))?.json).toEqual({ requests_in_queue: 0 });
			b.printer.setFaults({ error500: 'post' });
			expect((await b.c.req('POST', '/api/v1/receipt', receiptBody([MILK], '3.49')))?.json).toEqual(example('internal_server_error'));
			b.printer.setFaults({ error500: 'off', noSpace: true });
			expect((await b.c.req('POST', '/api/v1/receipt', receiptBody([MILK], '3.49')))?.json).toEqual(example('no_space_in_protected_memory'));
			b.printer.setFaults({ noSpace: false, printDelaySeconds: 0.3 });
			const daily = await b.c.req('POST', '/api/v1/daily_report', { daily_report: { date: '17/12/2026' } });
			await b.c.req('PUT', `/api/v1/daily_report/${daily?.json.request.id}`);
			expect(strip((await b.c.req('POST', '/api/v1/receipt', receiptBody([MILK], '3.49')))?.json)).toEqual(strip(example('waiting_for_daily_report')));
			b.printer.setFaults({ printDelaySeconds: 0 });
			await b.c.settle('daily_report', daily?.json.request.id);
			const st = await b.c.req('POST', '/api/v1/status', { status: { type: 'device' } });
			const slow = await b.c.req('POST', '/api/v1/receipt', receiptBody([MILK], '3.49'));
			b.printer.setFaults({ printDelaySeconds: 0.3 });
			await b.c.req('PUT', `/api/v1/receipt/${slow?.json.request.id}`);
			expect((await b.c.req('PUT', `/api/v1/status/${st?.json.request.id}`))?.json).toEqual(example('multiple_access_denied'));
			for (let i = 0; i < 9; i++) await call(b.port, 'GET', '/api/v1/token');
			expect(strip((await call(b.port, 'GET', '/api/v1/token'))?.json)).toEqual(strip(example('too_many_token_requests')));
		} finally {
			b.stop();
		}
	});

	withDoc('każda odpowiedź emulatora przechodzi schemat odpowiedzi z dokumentu i ma udokumentowany kod HTTP', async () => {
		const b = await boot();
		const seen: { method: string; template: string; status: number; json: unknown }[] = [];
		const go = async (method: string, path: string, body?: unknown, token = b.c.token) => {
			const r = await call(b.port, method, path, { token, body });
			seen.push({ method, template: path.replace(/\?.*$/, '').replace(/\/[0-9a-f]{32}$/, '/{id}'), status: r!.status, json: r!.json });
			return r!;
		};
		const doc = async (kind: string, body: unknown) => {
			const id = (await go('POST', `/api/v1/${kind}`, body)).json.request.id;
			await go('PUT', `/api/v1/${kind}/${id}`);
			await go('GET', `/api/v1/${kind}/${id}?timeout=200`);
			return id;
		};
		try {
			await go('GET', '/api/v1');
			b.c.token = (await go('GET', '/api/v1/token')).json.token;
			b.c.token = (await go('PATCH', '/api/v1/token', '')).json.token;
			await go('PATCH', '/api/v1/token', '', 'zly');
			await go('GET', '/api/v1/queue');
			await go('GET', '/api/v1/queue', undefined, 'zly');
			const r1 = await doc('receipt', receiptBody([MILK], '3.49', { buyer: { nip: '5260250995' } }));
			await doc('receipt', receiptBody([MILK], '3.48')); // ERROR 27
			await go('DELETE', `/api/v1/receipt/${r1}`); // 400
			await go('POST', '/api/v1/receipt', { receipt: {} }); // 400 walidacja
			await go('POST', '/api/v1/receipt', '{'); // 400 parse
			const stored = (await go('POST', '/api/v1/receipt', receiptBody([MILK], '3.49'))).json.request.id;
			await go('GET', `/api/v1/receipt/${stored}`);
			await go('POST', '/api/v1/daily_report', { daily_report: { date: '17/12/2026' } }); // 409
			await go('DELETE', `/api/v1/receipt/${stored}`);
			await go('GET', `/api/v1/receipt/${stored}`); // 404
			await go('PUT', `/api/v1/receipt/${stored}`); // 404
			await go('DELETE', '/api/v1/queue');
			for (const type of ['device', 'fiscal_memory', 'protected_memory']) await doc('status', { status: { type } });
			await doc('configuration', { configuration: { operation: 'program', options: [{ key: 1, value: '30' }] } });
			await doc('configuration', { configuration: { operation: 'read_all' } });
			await doc('direct_io', example('novitus'));
			await doc('direct_io', example('xml')); // ERROR — XML nieemulowany
			b.printer.setFaults({ error500: 'post' });
			await go('POST', '/api/v1/status', { status: { type: 'device' } });
			b.printer.setFaults({ error500: 'get' });
			const st = (await go('POST', '/api/v1/status', { status: { type: 'device' } })).json.request.id;
			await go('PUT', `/api/v1/status/${st}`);
			await go('GET', `/api/v1/status/${st}`);
			b.printer.setFaults({ error500: 'off', noSpace: true });
			await go('POST', '/api/v1/daily_report', { daily_report: { date: '17/12/2026' } });
			b.printer.setFaults({ noSpace: false, noPaper: true });
			await doc('receipt', receiptBody([MILK], '3.49')); // ERROR 1037, device ERROR
			b.printer.setFaults({ noPaper: false });
			await doc('daily_report', { daily_report: { date: '17/12/2026' } });
			await doc('daily_report', { daily_report: { date: '17/12/2026' } }); // ERROR 36
			b.printer.setFaults({ printDelaySeconds: 0.3 });
			const d = (await go('POST', '/api/v1/daily_report', { daily_report: { date: '17/12/2026' } })).json.request.id;
			await go('PUT', `/api/v1/daily_report/${d}`);
			await go('POST', '/api/v1/receipt', receiptBody([MILK], '3.49')); // 409 raport czeka
			await b.c.settle('daily_report', d);
			await go('GET', `/api/v1/daily_report/${d}?timeout=100`);
			const a = (await go('POST', '/api/v1/receipt', receiptBody([MILK], '3.49'))).json.request.id;
			const z = (await go('POST', '/api/v1/receipt', receiptBody([MILK], '3.49'))).json.request.id;
			await go('PUT', `/api/v1/receipt/${a}`);
			await go('PUT', `/api/v1/receipt/${z}`); // 403
			await go('GET', '/api/v1/queue'); // 401 Token not found
			for (let i = 0; i < 10; i++) await go('GET', '/api/v1/token'); // ostatni 429

			const statuses = new Set<string>();
			for (const s of seen) {
				const op = DOC.paths[s.template]?.[s.method.toLowerCase()];
				expect({ at: `${s.method} ${s.template}`, documented: !!op }).toEqual({ at: `${s.method} ${s.template}`, documented: true });
				let res = op.responses[String(s.status)];
				expect({ at: `${s.method} ${s.template} ${s.status}`, documented: !!res }).toEqual({ at: `${s.method} ${s.template} ${s.status}`, documented: true });
				if (res.$ref) res = DOC.components.responses[res.$ref.split('/').pop()];
				const schema = res.content?.['application/json']?.schema;
				if (!schema) expect(s.json).toBeUndefined();
				else expect({ at: `${s.method} ${s.template} ${s.status}`, errors: validate(schema, s.json, resolveDoc) }).toEqual({ at: `${s.method} ${s.template} ${s.status}`, errors: [] });
				statuses.add(`${s.status}`);
			}
			expect([...statuses].sort()).toEqual(['200', '201', '400', '401', '403', '404', '409', '429', '500', '507']);
		} finally {
			b.stop();
		}
	});

	withDoc('kontrola wyroczni: odpowiedź z liczbą zamiast napisu nie przechodzi schematu dokumentu', () => {
		const schema = DOC.components.schemas['get-2'];
		expect(validate(schema, { device: { status: 'OK' }, request: { status: 'DONE', jpkid: 1 } }, resolveDoc)).toEqual([]);
		expect(validate(schema, { device: { status: 'OK' }, request: { status: 'DONE', jpkid: '1' } }, resolveDoc)).toEqual(['request/jpkid : Type']);
	});
});

// ─── 2. Zachowanie ─────────────────────────────────────────────────────────

describe('noviapi — komunikacja i token (GET/PATCH /api/v1/token, bearerAuth)', () => {
	withPrinter('GET /api/v1 bez tokena: 200', async (b) => {
		expect((await call(b.port, 'GET', '/api/v1'))?.status).toBe(200);
	});

	withPrinter('token JWT HS256: iss = numer unikatowy (13 znaków), sub NoviApi, exp = expiration_date za 20 minut, jti', async (b) => {
		const r = await call(b.port, 'GET', '/api/v1/token');
		const [head, payload] = r!.json.token.split('.').slice(0, 2).map((p: string) => JSON.parse(Buffer.from(p, 'base64url').toString() || '{}'));
		expect(head).toEqual({ typ: 'JWT', alg: 'HS256' });
		expect(payload.sub).toBe('NoviApi');
		expect(payload.iss).toHaveLength(13);
		expect(payload.jti).toMatch(HEX32);
		expect(payload.exp).toBe(r!.json.expiration_date);
		expect(r!.json.expiration_date).toBe(new Date(DEC.getTime() + 20 * MIN).toISOString().replace('.000Z', 'Z'));
	});

	withPrinter('bez tokena 401; po 20 minutach „Token expired”; PATCH starym (przeterminowanym) tokenem daje nowy', async (b) => {
		expect((await call(b.port, 'GET', '/api/v1/queue'))?.status).toBe(401);
		expect((await call(b.port, 'GET', '/api/v1/queue', { token: b.c.token }))?.status).toBe(200);
		b.advance(20 * MIN);
		const expired = await call(b.port, 'GET', '/api/v1/queue', { token: b.c.token });
		expect(expired?.json).toEqual({ exception: { code: 4, description: 'Token expired' } });
		const old = b.c.token;
		const patched = await call(b.port, 'PATCH', '/api/v1/token', { token: old, body: '', headers: { 'content-type': 'text/plain' } });
		expect(patched?.status).toBe(200);
		expect((await call(b.port, 'GET', '/api/v1/queue', { token: patched!.json.token }))?.status).toBe(200);
		expect((await call(b.port, 'GET', '/api/v1/queue', { token: old }))?.json.exception.description).toBe('Token incorrect');
		expect((await call(b.port, 'PATCH', '/api/v1/token', { token: old, body: '' }))?.status).toBe(401);
	});

	withPrinter('PATCH bez ciała (brak Content-Length) — dokument wymaga ciała: 400', async (b) => {
		expect((await call(b.port, 'PATCH', '/api/v1/token', { token: b.c.token }))?.status).toBe(400);
	});

	withPrinter('10 pobrań na godzinę: 11. GET → 429 i skasowanie aktualnego tokena; PATCH się nie liczy; po godzinie znowu można', async (b) => {
		for (let i = 0; i < 5; i++) expect(await b.c.auth()).toBe(true); // PATCH-e
		let last: HttpResponse | null = null;
		for (let i = 0; i < 9; i++) {
			last = await call(b.port, 'GET', '/api/v1/token'); // pobrania 2…10 (pierwsze w boot)
			expect(last?.status).toBe(200);
		}
		const denied = await call(b.port, 'GET', '/api/v1/token'); // 11.
		expect(denied?.status).toBe(429);
		expect(denied?.json.exception).toMatchObject({ code: 2, allowed_refresh_date: new Date(DEC.getTime() + 60 * MIN).toISOString().replace('.000Z', 'Z') });
		expect((await call(b.port, 'GET', '/api/v1/queue', { token: last!.json.token }))?.json.exception.description).toBe('Token not found');
		b.advance(60 * MIN);
		expect((await call(b.port, 'GET', '/api/v1/token'))?.status).toBe(200);
	});
});

describe('noviapi — paragon: POST → STORED → PUT → DONE (tag „Wykonywanie rozkazów”)', () => {
	withPrinter('nic nie drukuje się przed PUT; po PUT DONE z jpkid; id ma 32 znaki', async (b) => {
		const post = await b.c.req('POST', '/api/v1/receipt', receiptBody([MILK], '3.49'));
		expect(post?.status).toBe(201);
		const id = post!.json.request.id;
		expect(id).toMatch(HEX32);
		expect((await b.c.req('GET', `/api/v1/receipt/${id}`))?.json.request.status).toBe('STORED');
		expect(receipts(b.printer)).toHaveLength(0);
		expect((await b.c.req('PUT', `/api/v1/receipt/${id}`))?.json).toEqual({ request: { id, status: 'CONFIRMED' } });
		const done = await b.c.settle('receipt', id);
		expect(done?.json).toEqual({ device: { status: 'OK' }, request: { id, status: 'DONE', jpkid: 1 } });
		expect(receipts(b.printer)).toHaveLength(1);
	});

	withPrinter('kwoty są napisami w złotych: liczba JSON zamiast napisu → 400 Type, nic nie zapisane', async (b) => {
		const r = await b.c.req('POST', '/api/v1/receipt', receiptBody([{ article: { ...MILK.article, price: 3.49 } }], '3.49'));
		expect(r?.status).toBe(400);
		expect(r?.json.exception.errors).toEqual(['receipt/items/[0]/article/price : Type']);
		expect((await b.c.req('GET', '/api/v1/queue'))?.json.requests_in_queue).toBe(0);
	});

	withPrinter('ilość ułamkowa: 1.5 × 3.99 = 5.99 (połówka w górę); 5.98 → ERROR 20; polskie znaki w UTF-8; NIP nabywcy na wydruku', async (b) => {
		const apples = { article: { name: 'Jabłka łąckie', ptu: 'C', quantity: '1.5', price: '3.99', value: '5.99', unit: 'kg' } };
		const ok = await b.c.document('receipt', receiptBody([apples], '5.99', { buyer: { nip: '5260250995' } }));
		expect(ok.final?.json.request.status).toBe('DONE');
		const doc = receipts(b.printer)[0];
		expect(doc.lines.some((l) => l.startsWith('Jabłka łąckie') && l.includes('1,5 kg x3,99 5,99C'))).toBe(true);
		expect(doc.lines.some((l) => l.startsWith('NIP NABYWCY') && l.endsWith('5260250995'))).toBe(true);
		expect(doc.lines.some((l) => l.includes('NIEFISKALNY — EMULATOR'))).toBe(true);
		const bad = await b.c.document('receipt', receiptBody([{ article: { ...apples.article, value: '5.98' } }], '5.98'));
		expect(errorOf(bad.final)).toEqual({ code: 20, description: 'Nieprawidłowa wartość towaru' });
		expect(receipts(b.printer)).toHaveLength(1);
	});

	withPrinter('odmowy przy wykonaniu (ERROR, nic nie wydrukowane): nieaktywna stawka 18, litera spoza A–G 18, cena 0 i pusta 19, zła suma 27, ilość 0 17', async (b) => {
		const cases: [object, string, number][] = [
			[{ article: { ...MILK.article, ptu: 'E' } }, '3.49', 18],
			[{ article: { ...MILK.article, ptu: 'Z' } }, '3.49', 18],
			[{ article: { ...MILK.article, price: '0.00', value: '0.00' } }, '0.00', 19],
			[{ article: { ...MILK.article, price: '', value: '0.00' } }, '0.00', 19],
			[MILK, '3.48', 27],
			[{ article: { ...MILK.article, quantity: '0' } }, '3.49', 17]
		];
		for (const [item, total, code] of cases) {
			const o = await b.c.document('receipt', receiptBody([item], total));
			expect({ item, code: errorOf(o.final)?.code }).toEqual({ item, code });
		}
		expect(receipts(b.printer)).toHaveLength(0);
		expect(b.printer.totals.receipts).toBe(0);
	});

	withPrinter('formy płatności: karta, przelew, inna z nazwą, gotówka z resztą; suma płatności ≠ pay_in → 26; pay_in < suma → 26', async (b) => {
		const items = [{ article: { name: 'Karnet', ptu: 'A', quantity: '1', price: '100.00', value: '100.00' } }];
		const pay = (payments: object[], pay_in: string, change?: string) =>
			b.c.document('receipt', { receipt: { items, payments, summary: { total: '100.00', pay_in, ...(change ? { change } : {}) } } });
		expect((await pay([{ card: { value: '60.00' } }, { transfer: { value: '30.00' } }, { other: { name: 'Bon Multisport', value: '10.00' } }], '100.00')).final?.json.request.status).toBe('DONE');
		const doc = receipts(b.printer).at(-1)!;
		for (const label of ['KARTA', 'PRZELEW', 'Bon Multisport']) expect(doc.lines.some((l) => l.startsWith(label))).toBe(true);
		expect((await pay([{ cash: { value: '200.00' } }], '200.00', '100.00')).final?.json.request.status).toBe('DONE');
		expect(receipts(b.printer).at(-1)!.lines.some((l) => l.startsWith('RESZTA') && l.endsWith('100,00'))).toBe(true);
		expect(errorOf((await pay([{ card: { value: '90.00' } }], '100.00')).final)?.code).toBe(26);
		expect(errorOf((await pay([{ cash: { value: '90.00' } }], '90.00')).final)?.code).toBe(26);
		expect(errorOf((await pay([{ cash: { value: '200.00' } }], '200.00', '99.00')).final)?.code).toBe(26);
		expect(errorOf((await pay([{ card: { value: '150.00' } }], '150.00')).final)?.code).toBe(26); // reszta tylko z gotówki
		expect(receipts(b.printer)).toHaveLength(2);
	});

	withPrinter('rabat w pozycji: procentowy (10% z 10.00), kwotowy; kwotowy większy od wartości → 1004; procent 100 → 1004', async (b) => {
		const item = (d: object, value = '10.00') => ({ article: { name: 'Woda', ptu: 'B', quantity: '1', price: '10.00', value, discount_markup: d } });
		expect((await b.c.document('receipt', receiptBody([item({ type: 'percent_discount', value: '10.00' })], '9.00'))).final?.json.request.status).toBe('DONE');
		expect((await b.c.document('receipt', receiptBody([item({ type: 'value_discount', value: '2.50', name: 'Promocja' })], '7.50'))).final?.json.request.status).toBe('DONE');
		expect(receipts(b.printer).at(-1)!.lines.some((l) => l.includes('Promocja') && l.endsWith('-2,50'))).toBe(true);
		expect(errorOf((await b.c.document('receipt', receiptBody([item({ type: 'value_discount', value: '10.01' })], '0.00'))).final)?.code).toBe(1004);
		expect(errorOf((await b.c.document('receipt', receiptBody([item({ type: 'percent_discount', value: '100.00' })], '0.00'))).final)?.code).toBe(1004);
	});

	withPrinter('schodek podatkowy (article_obj.name): po obniżeniu stawki tej samej nazwy fiskalnej nie wolno podwyższyć → 18', async (b) => {
		const sell = (name: string, ptu: string) => b.c.document('receipt', receiptBody([{ article: { name, ptu, quantity: '1', price: '1.00', value: '1.00' } }], '1.00'));
		expect((await sell('Sok jabłkowy', 'A')).final?.json.request.status).toBe('DONE');
		expect((await sell('SOK  jabłkowy!', 'B')).final?.json.request.status).toBe('DONE'); // obniżenie, ta sama nazwa fiskalna
		expect(errorOf((await sell('sok jabłkowy', 'A')).final)?.code).toBe(18);
	});

	withPrinter('rozkaz STORED da się usunąć (nic nie drukuje); DONE nie (400, kod 9)', async (b) => {
		const id = (await b.c.req('POST', '/api/v1/receipt', receiptBody([MILK], '3.49')))!.json.request.id;
		expect((await b.c.req('DELETE', `/api/v1/receipt/${id}`))?.status).toBe(200);
		expect((await b.c.req('GET', `/api/v1/receipt/${id}`))?.status).toBe(404);
		expect((await b.c.req('PUT', `/api/v1/receipt/${id}`))?.status).toBe(404);
		expect(receipts(b.printer)).toHaveLength(0);
		const done = await b.c.document('receipt', receiptBody([MILK], '3.49'));
		expect((await b.c.req('DELETE', `/api/v1/receipt/${done.id}`))?.json.exception.code).toBe(9);
	});

	withPrinter('ponowny PUT rozkazu DONE nic nie drukuje (wybór)', async (b) => {
		const done = await b.c.document('receipt', receiptBody([MILK], '3.49'));
		expect((await b.c.req('PUT', `/api/v1/receipt/${done.id}`))?.status).toBe(200);
		expect(receipts(b.printer)).toHaveLength(1);
	});

	withPrinter('identyfikator innego endpointu: 404 (paragonu nie da się czytać przez /status)', async (b) => {
		const done = await b.c.document('receipt', receiptBody([MILK], '3.49'));
		expect((await b.c.req('GET', `/api/v1/status/${done.id}`))?.status).toBe(404);
	});
});

describe('noviapi — awarie i ustalanie wyniku (docs/noviapi.md „co się stało → co robi sterownik”)', () => {
	withPrinter('zgubiona odpowiedź po POST: rozkaz czeka jako STORED i sam się nie wydrukuje; DELETE /queue i ponowny POST — jeden paragon', async (b) => {
		b.printer.setFaults({ dropAfterPost: true });
		expect(await b.c.req('POST', '/api/v1/receipt', receiptBody([MILK], '3.49'))).toBeNull();
		b.printer.setFaults({ dropAfterPost: false });
		expect((await b.c.req('GET', '/api/v1/queue'))?.json.requests_in_queue).toBe(1);
		await Bun.sleep(50);
		expect(receipts(b.printer)).toHaveLength(0);
		expect((await b.c.req('DELETE', '/api/v1/queue'))?.status).toBe(200);
		expect((await b.c.req('GET', '/api/v1/queue'))?.json.requests_in_queue).toBe(0);
		expect((await b.c.document('receipt', receiptBody([MILK], '3.49'))).final?.json.request.status).toBe('DONE');
		expect(receipts(b.printer)).toHaveLength(1);
	});

	withPrinter('zgubiona odpowiedź po PUT: GET tego samego id mówi DONE — sterownik nie powtarza', async (b) => {
		const id = (await b.c.req('POST', '/api/v1/receipt', receiptBody([MILK], '3.49')))!.json.request.id;
		b.printer.setFaults({ dropAfterPut: true });
		expect(await b.c.req('PUT', `/api/v1/receipt/${id}`)).toBeNull();
		b.printer.setFaults({ dropAfterPut: false });
		expect((await b.c.settle('receipt', id))?.json.request.status).toBe('DONE');
		expect(receipts(b.printer)).toHaveLength(1);
	});

	withPrinter('500 na PUT przy potwierdzonym rozkazie: GET mówi DONE — 500 nie znaczy „nie wydrukowano”', async (b) => {
		const id = (await b.c.req('POST', '/api/v1/receipt', receiptBody([MILK], '3.49')))!.json.request.id;
		b.printer.setFaults({ error500: 'put' });
		expect((await b.c.req('PUT', `/api/v1/receipt/${id}`))?.status).toBe(500);
		b.printer.setFaults({ error500: 'off' });
		expect((await b.c.settle('receipt', id))?.json.request.status).toBe('DONE');
		expect(receipts(b.printer)).toHaveLength(1);
	});

	withPrinter('500 na POST i 507: nic nie zapisane', async (b) => {
		b.printer.setFaults({ error500: 'post' });
		expect((await b.c.req('POST', '/api/v1/receipt', receiptBody([MILK], '3.49')))?.status).toBe(500);
		b.printer.setFaults({ error500: 'off', noSpace: true });
		expect((await b.c.req('POST', '/api/v1/receipt', receiptBody([MILK], '3.49')))?.status).toBe(507);
		b.printer.setFaults({ noSpace: false });
		expect((await b.c.req('GET', '/api/v1/queue'))?.json.requests_in_queue).toBe(0);
	});

	withPrinter('opóźniony druk: PENDING; GET ?timeout czeka na zmianę; drugi PUT w tym czasie → 403 i skasowany token', async (b) => {
		b.printer.setFaults({ printDelaySeconds: 0.4 });
		const a = (await b.c.req('POST', '/api/v1/receipt', receiptBody([MILK], '3.49')))!.json.request.id;
		const z = (await b.c.req('POST', '/api/v1/receipt', receiptBody([MILK], '3.49')))!.json.request.id;
		await b.c.req('PUT', `/api/v1/receipt/${a}`);
		expect((await b.c.req('GET', `/api/v1/receipt/${a}`))?.json.request.status).toBe('PENDING');
		const t0 = Date.now();
		const quick = await b.c.req('GET', `/api/v1/receipt/${a}?timeout=100`);
		expect(quick?.json.request.status).toBe('PENDING'); // bez zmiany: po czasie z aktualnym statusem
		expect(Date.now() - t0).toBeGreaterThanOrEqual(90);
		const denied = await call(b.port, 'PUT', `/api/v1/receipt/${z}`, { token: b.c.token });
		expect(denied?.status).toBe(403);
		expect((await call(b.port, 'GET', '/api/v1/queue', { token: b.c.token }))?.json.exception.description).toBe('Token not found');
		expect(await b.c.auth()).toBe(true); // PATCH odmówiony (token skasowany), GET daje nowy
		expect((await b.c.req('GET', `/api/v1/receipt/${a}?timeout=2000`))?.json.request.status).toBe('DONE');
		expect((await b.c.req('GET', `/api/v1/receipt/${z}`))?.json.request.status).toBe('STORED'); // odmówiony PUT nic nie potwierdził
		expect(receipts(b.printer)).toHaveLength(1);
	});

	withPrinter('brak papieru, tryb „error”: ERROR 1037, device ERROR, nic nie wydrukowane, totalizery bez zmian', async (b) => {
		b.printer.setFaults({ noPaper: true, noPaperMode: 'error' });
		const o = await b.c.document('receipt', receiptBody([MILK], '3.49'));
		expect(o.final?.json).toMatchObject({ device: { status: 'ERROR', error: { code: 1037 } }, request: { status: 'ERROR', error: { code: 1037, description: 'Brak papieru' } } });
		expect(receipts(b.printer)).toHaveLength(0);
		expect(b.printer.totals.gross.every((g) => g === 0)).toBe(true);
		const st = await b.c.document('status', { status: { type: 'device' } }); // odczyt bez druku działa
		expect(st.final?.json.request.status).toBe('DONE');
	});

	withPrinter('brak papieru, tryb „wait”: PENDING z device ERROR 1037, po włożeniu papieru DONE — ponowny POST dałby dwa paragony', async (b) => {
		b.printer.setFaults({ noPaper: true, noPaperMode: 'wait' });
		const id = (await b.c.req('POST', '/api/v1/receipt', receiptBody([MILK], '3.49')))!.json.request.id;
		await b.c.req('PUT', `/api/v1/receipt/${id}`);
		const pending = await b.c.req('GET', `/api/v1/receipt/${id}?timeout=100`);
		expect(pending?.json).toMatchObject({ device: { status: 'ERROR', error: { code: 1037 } }, request: { status: 'PENDING' } });
		expect((await b.c.req('DELETE', `/api/v1/receipt/${id}`))?.status).toBe(400); // PENDING nie do usunięcia
		b.printer.setFaults({ noPaper: false });
		expect((await b.c.settle('receipt', id))?.json.request.status).toBe('DONE');
		expect(receipts(b.printer)).toHaveLength(1);
	});

	withPrinter('restart w trakcie druku: token pusty, przerwany rozkaz UNKNOWN (nic nie wydrukowane), STORED przeżywa restart', async (b) => {
		b.printer.setFaults({ printDelaySeconds: 0.3 });
		const kept = (await b.c.req('POST', '/api/v1/receipt', receiptBody([MILK], '3.49')))!.json.request.id;
		const a = (await b.c.req('POST', '/api/v1/receipt', receiptBody([MILK], '3.49')))!.json.request.id;
		await b.c.req('PUT', `/api/v1/receipt/${a}`);
		b.printer.applySettings({ restart: true });
		expect((await call(b.port, 'GET', '/api/v1/queue', { token: b.c.token }))?.json.exception.description).toBe('Token not found');
		await b.c.auth();
		await Bun.sleep(400);
		expect((await b.c.req('GET', `/api/v1/receipt/${a}`))?.json.request.status).toBe('UNKNOWN');
		expect(receipts(b.printer)).toHaveLength(0);
		b.printer.setFaults({ printDelaySeconds: 0 });
		expect((await b.c.req('GET', `/api/v1/receipt/${kept}`))?.json.request.status).toBe('STORED');
		await b.c.req('PUT', `/api/v1/receipt/${kept}`);
		expect((await b.c.settle('receipt', kept))?.json.request.status).toBe('DONE');
		expect(receipts(b.printer)).toHaveLength(1);
	});

	withPrinter('token wygasa między POST a PUT: 401 Token expired, odświeżenie, PUT — jeden paragon', async (b) => {
		const id = (await b.c.req('POST', '/api/v1/receipt', receiptBody([MILK], '3.49')))!.json.request.id;
		b.advance(21 * MIN);
		expect((await call(b.port, 'PUT', `/api/v1/receipt/${id}`, { token: b.c.token }))?.json.exception.description).toBe('Token expired');
		expect((await b.c.req('PUT', `/api/v1/receipt/${id}`))?.status).toBe(200);
		expect((await b.c.settle('receipt', id))?.json.request.status).toBe('DONE');
		expect(receipts(b.printer)).toHaveLength(1);
	});

	withPrinter('drukarka nie odpowiada: połączenie przyjęte, brak odpowiedzi', async (b) => {
		b.printer.setFaults({ offline: true });
		expect(await call(b.port, 'GET', '/api/v1', { wait: 300 })).toBeNull();
	});
});

describe('noviapi — raport dobowy (POST /api/v1/daily_report)', () => {
	withPrinter('data ≠ zegar drukarki → ERROR 7; dzisiejsza → DONE, totalizery zerowane; GET bez pola id (definitions-request_obj)', async (b) => {
		await b.c.document('receipt', receiptBody([MILK], '3.49'));
		expect(errorOf((await b.c.document('daily_report', { daily_report: { date: '16/12/2026' } })).final)?.code).toBe(7);
		const o = await b.c.document('daily_report', { daily_report: { date: '17-12-2026', system_info: { cashier_name: 'Anna', cash_number: '2' } } });
		expect(o.final?.json).toEqual({ device: { status: 'OK' }, request: { status: 'DONE', jpkid: 2 } });
		expect(b.printer.totals.gross.every((g) => g === 0)).toBe(true);
		expect(b.printer.tape.at(-1)!.lines.some((l) => l.includes('ŁĄCZNA SPRZEDAŻ BRUTTO') && l.endsWith('3,49'))).toBe(true);
	});

	withPrinter('POST raportu przy rozkazach w kolejce → 409 kod 10; raport czekający na wykonanie blokuje nowe rozkazy → 409 kod 11 z daily_report_id', async (b) => {
		const stored = (await b.c.req('POST', '/api/v1/status', { status: { type: 'device' } }))!.json.request.id;
		expect((await b.c.req('POST', '/api/v1/daily_report', { daily_report: { date: '17/12/2026' } }))?.json.exception.code).toBe(10);
		await b.c.req('DELETE', `/api/v1/status/${stored}`);
		b.printer.setFaults({ printDelaySeconds: 0.3 });
		const d = (await b.c.req('POST', '/api/v1/daily_report', { daily_report: { date: '17/12/2026' } }))!.json.request.id;
		await b.c.req('PUT', `/api/v1/daily_report/${d}`);
		const busy = await b.c.req('POST', '/api/v1/receipt', receiptBody([MILK], '3.49'));
		expect(busy?.status).toBe(409);
		expect(busy?.json).toEqual({ daily_report_id: d, exception: { code: 11, description: 'Waiting for execute daily report' } });
		expect((await b.c.settle('daily_report', d))?.json.request.status).toBe('DONE');
		expect((await b.c.req('POST', '/api/v1/receipt', receiptBody([MILK], '3.49')))?.status).toBe(201);
	});

	withPrinter('po raporcie kasowane rozkazy sprzed poprzedniego raportu („Ograniczenia”) i niepotwierdzone', async (b) => {
		const r0 = (await b.c.document('receipt', receiptBody([MILK], '3.49'))).id;
		await b.c.document('daily_report', { daily_report: { date: '17/12/2026' } });
		b.advance(24 * 60 * MIN);
		const r1 = (await b.c.document('receipt', receiptBody([MILK], '3.49'))).id;
		expect((await b.c.req('GET', `/api/v1/receipt/${r0}`))?.status).toBe(200); // sprzed ostatniego raportu — jeszcze jest
		await b.c.document('daily_report', { daily_report: { date: '18/12/2026' } });
		expect((await b.c.req('GET', `/api/v1/receipt/${r0}`))?.status).toBe(404);
		expect((await b.c.req('GET', `/api/v1/receipt/${r1}`))?.status).toBe(200);
	});

	withPrinter('drugi zerowy raport tego samego dnia → ERROR 36', async (b) => {
		expect((await b.c.document('daily_report', { daily_report: { date: '17/12/2026' } })).final?.json.request.status).toBe('DONE');
		expect(errorOf((await b.c.document('daily_report', { daily_report: { date: '17/12/2026' } })).final)?.code).toBe(36);
	});
});

describe('noviapi — status, direct_io, configuration', () => {
	withPrinter('status device: aktywne stawki jako napisy, zwolniona „ZW”, totalizery w złotych; protected_memory.last_jpkid jako napis', async (b) => {
		await b.c.document('receipt', receiptBody([MILK], '3.49'));
		const dev = (await b.c.document('status', { status: { type: 'device' } })).final?.json.request.response.status.device;
		expect(dev.tax_rates).toEqual([
			{ name: 'A', value: '23.00' },
			{ name: 'B', value: '8.00' },
			{ name: 'C', value: '5.00' },
			{ name: 'D', value: '0.00' },
			{ name: 'G', value: 'ZW' }
		]);
		expect(dev.totals[0]).toEqual({ invoice: '0.00', receipt: '3.49', tax_rate: 'A' });
		const pm = (await b.c.document('status', { status: { type: 'protected_memory' } })).final?.json.request.response.status.protected_memory;
		expect(pm.last_jpkid).toBe('1');
		const fm = (await b.c.document('status', { status: { type: 'fiscal_memory' } })).final?.json.request.response.status.fiscal_memory;
		expect(fm.unique_number).toHaveLength(13);
	});

	withPrinter('direct_io #v: pakiet odpowiedzi jak w przykładzie novitus_response (ESC P 1#R… ESC \\)', async (b) => {
		const o = await b.c.document('direct_io', { direct_io: { nov_cmd: { base64: 'G1Ajdhtc' } } }); // przykład `novitus`
		const packet = o.final?.json.request.response.packet;
		expect(packet.protocol).toBe('NOVITUS');
		expect(Buffer.from(packet.value, 'base64').toString('latin1')).toBe('\x1bP1#REMULATOR NOVIAPI/1.0.4\x1b\\');
	});

	withPrinter('direct_io #o: raport miesięczny po dobowych; zła suma → ERROR 2; brak raportów w zakresie → ERROR 4', async (b) => {
		const o = (body: string) => b.c.document('direct_io', { direct_io: { nov_cmd: { base64: Buffer.from(sequence(body, true)).toString('base64') } } });
		expect(errorOf((await o('26;12;1;26;12;31;6#o\r\r')).final)?.code).toBe(4);
		await b.c.document('receipt', receiptBody([MILK], '3.49'));
		await b.c.document('daily_report', { daily_report: { date: '17/12/2026' } });
		expect((await o('26;12;1;26;12;31;6#o\r\r')).final?.json.request.status).toBe('DONE');
		expect(b.printer.tape.at(-1)!.lines.some((l) => l.includes('RAPORT FISKALNY MIESIĘCZNY'))).toBe(true);
		const bad = Buffer.from(sequence('26;12;1;26;12;31;6#o\r\r', true));
		bad[bad.length - 3] ^= 1;
		expect(errorOf((await b.c.document('direct_io', { direct_io: { nov_cmd: { base64: bad.toString('base64') } } })).final)?.code).toBe(2);
	});

	withPrinter('configuration: zaprogramowane opcje wracają przy odczycie', async (b) => {
		await b.c.document('configuration', { configuration: { operation: 'program', options: [{ key: 3, value: 'x' }, { key: 1, value: '30' }] } });
		const read = await b.c.document('configuration', { configuration: { operation: 'read_range', range: { from: 0, to: 2 } } });
		expect(read.final?.json.request.response).toEqual({ configuration: [{ key: 1, value: '30' }] });
		const v = await b.c.req('POST', '/api/v1/configuration', { configuration: { operation: 'read_array' } });
		expect(v?.json.exception.errors).toEqual(['configuration/to_read : Required']); // if/then z dokumentu
	});
});

describe('noviapi — HTTP', () => {
	withPrinter('żądania sklejone w jednym zapisie i jedno żądanie w kawałkach', async (b) => {
		const wire = await Wire.open(b.port, responseParser());
		wire.write(Uint8Array.from([...rawRequest('GET', '/api/v1'), ...rawRequest('GET', '/api/v1/queue', { token: b.c.token })]));
		const both = await wire.take(2);
		expect(both?.map((r) => r.status)).toEqual([200, 200]);
		const raw = rawRequest('POST', '/api/v1/receipt', { token: b.c.token, body: JSON.stringify(receiptBody([MILK], '3.49')) });
		wire.write(raw.slice(0, 50));
		await Bun.sleep(20);
		wire.write(raw.slice(50));
		expect((await wire.take(1))?.[0].status).toBe(201);
		wire.end();
	});

	withPrinter('Transfer-Encoding → 411 (sterownik wysyła Content-Length); nieznana ścieżka → 404', async (b) => {
		const r = await call(b.port, 'POST', '/api/v1/receipt', { token: b.c.token, headers: { 'transfer-encoding': 'chunked' } });
		expect(r?.status).toBe(411);
		expect((await b.c.req('POST', '/api/v1/invoice', {}))?.status).toBe(404);
	});

	test('pozycja scenariusza → article_obj zgodny ze schematem', () => {
		const body = { receipt: { items: [articleOf({ name: 'Jabłka', qty: '1.5', slot: 2, price: 399, discount: 1000 })], summary: { total: '5.39', pay_in: '5.39' } } };
		expect(validate(RECEIPT, body)).toEqual([]);
		expect(body.receipt.items[0].article).toEqual({ name: 'Jabłka', ptu: 'C', quantity: '1.5', price: '3.99', value: '5.99', discount_markup: { type: 'percent_discount', value: '10.00' } });
		expect(validate(DAILY_REPORT, { daily_report: { date: '17/12/2026' } })).toEqual([]);
	});
});
