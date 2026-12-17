// HTTP/1.1 na gołym gnieździe TCP: emulator musi umieć zerwać połączenie po przyjęciu
// rozkazu albo zamilknąć — tego `Bun.serve` nie daje. Tylko to, czego używa NoviAPI:
// żądanie z `Content-Length`, keep-alive, żądania sklejone w jednym zapisie i w kawałkach.
// Dokument (noviapi.json) podaje tylko „REST API”, HTTP/HTTPS i UTF-8 (info.description,
// „Ograniczenia”); reszta to zwykłe HTTP/1.1 (RFC 9112).

export type HttpRequest = {
	method: string;
	path: string;
	query: URLSearchParams;
	/** Nagłówki małymi literami. */
	headers: Record<string, string>;
	body: Uint8Array;
	/** Czy klient podał `Content-Length` (PATCH /token wymaga ciała, choćby pustego). */
	hasLength: boolean;
	close: boolean;
};

export type ParseError = { error: string; status: number };

// wybór: dokument nie podaje limitów. 512 KiB mieści 255 pozycji i direct_io (100 000 znaków).
const MAX_HEAD = 16 * 1024;
export const MAX_BODY = 512 * 1024;
const CRLF2 = [13, 10, 13, 10];

function indexOfHeadEnd(buf: Uint8Array): number {
	outer: for (let i = 0; i + 4 <= buf.length; i++) {
		for (let j = 0; j < 4; j++) if (buf[i + j] !== CRLF2[j]) continue outer;
		return i;
	}
	return -1;
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
	const out = new Uint8Array(a.length + b.length);
	out.set(a);
	out.set(b, a.length);
	return out;
}

function parseHead(text: string): { start: string; headers: Record<string, string> } | null {
	const lines = text.split('\r\n');
	const headers: Record<string, string> = {};
	for (const line of lines.slice(1)) {
		const i = line.indexOf(':');
		if (i <= 0) return null;
		headers[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim();
	}
	return { start: lines[0], headers };
}

/** Strumień bajtów połączenia → kolejne żądania (sklejone i w kawałkach). */
export class RequestParser {
	private buf: Uint8Array = new Uint8Array(0);
	failed = false;

	push(chunk: Uint8Array): (HttpRequest | ParseError)[] {
		if (this.failed) return [];
		this.buf = concat(this.buf, chunk);
		const out: (HttpRequest | ParseError)[] = [];
		for (;;) {
			const end = indexOfHeadEnd(this.buf);
			if (end < 0) {
				if (this.buf.length > MAX_HEAD) out.push(this.fail('Za długi nagłówek.', 431));
				return out;
			}
			const head = parseHead(new TextDecoder().decode(this.buf.subarray(0, end)));
			const m = head && /^([A-Z]+) (\S+) HTTP\/1\.[01]$/.exec(head.start);
			if (!head || !m) return [...out, this.fail('Niepoprawny wiersz żądania.', 400)];
			if (head.headers['transfer-encoding']) return [...out, this.fail('Transfer-Encoding nieobsługiwany — wyślij Content-Length.', 411)];
			const lenText = head.headers['content-length'];
			if (lenText !== undefined && !/^\d{1,9}$/.test(lenText)) return [...out, this.fail('Zły Content-Length.', 400)];
			const length = lenText === undefined ? 0 : Number(lenText);
			if (length > MAX_BODY) return [...out, this.fail('Za duże ciało żądania.', 413)];
			const total = end + 4 + length;
			if (this.buf.length < total) return out;
			const url = new URL(m[2], 'http://emulator');
			out.push({
				method: m[1],
				path: url.pathname,
				query: url.searchParams,
				headers: head.headers,
				body: this.buf.slice(end + 4, total),
				hasLength: lenText !== undefined,
				close: (head.headers.connection ?? '').toLowerCase() === 'close'
			});
			this.buf = this.buf.slice(total);
		}
	}

	private fail(error: string, status: number): ParseError {
		this.failed = true;
		return { error, status };
	}
}

const REASONS: Record<number, string> = {
	200: 'OK',
	201: 'Created',
	400: 'Bad Request',
	401: 'Unauthorized',
	403: 'Forbidden',
	404: 'Not Found',
	409: 'Conflict',
	411: 'Length Required',
	413: 'Content Too Large',
	429: 'Too Many Requests',
	431: 'Request Header Fields Too Large',
	500: 'Internal Server Error',
	507: 'Insufficient Storage'
};

/** Odpowiedź z JSON-em (albo pustym ciałem) i zawsze z `Content-Length`. */
export function serializeResponse(status: number, json: unknown, close: boolean): Uint8Array {
	const body = json === undefined ? new Uint8Array(0) : new TextEncoder().encode(JSON.stringify(json));
	const head =
		`HTTP/1.1 ${status} ${REASONS[status] ?? 'Status'}\r\n` +
		(json === undefined ? '' : 'Content-Type: application/json; charset=utf-8\r\n') +
		`Content-Length: ${body.length}\r\n` +
		`Connection: ${close ? 'close' : 'keep-alive'}\r\n\r\n`;
	return concat(new TextEncoder().encode(head), body);
}

export type HttpResponse = { status: number; headers: Record<string, string>; text: string; json: any };

/** Strona klienta (testy): bajty z gniazda → odpowiedzi. */
export function responseParser(): (chunk: Uint8Array) => HttpResponse[] {
	let buf: Uint8Array = new Uint8Array(0);
	return (chunk) => {
		buf = concat(buf, chunk);
		const out: HttpResponse[] = [];
		for (;;) {
			const end = indexOfHeadEnd(buf);
			if (end < 0) return out;
			const head = parseHead(new TextDecoder().decode(buf.subarray(0, end)));
			const status = Number(/^HTTP\/1\.1 (\d{3})/.exec(head?.start ?? '')?.[1] ?? NaN);
			const length = Number(head?.headers['content-length'] ?? 0);
			if (buf.length < end + 4 + length) return out;
			const text = new TextDecoder().decode(buf.subarray(end + 4, end + 4 + length));
			let json: unknown = undefined;
			try {
				json = text ? JSON.parse(text) : undefined;
			} catch {
				json = undefined;
			}
			out.push({ status, headers: head?.headers ?? {}, text, json });
			buf = buf.slice(end + 4 + length);
		}
	};
}

/** Surowe żądanie HTTP/1.1 z `Content-Length` (klient testowy). */
export function rawRequest(method: string, path: string, opts: { token?: string; body?: string; headers?: Record<string, string> } = {}): Uint8Array {
	const body = opts.body === undefined ? undefined : new TextEncoder().encode(opts.body);
	const headers: Record<string, string> = { host: '127.0.0.1', 'user-agent': 'NoviApi', ...opts.headers };
	if (opts.token) headers.authorization = `Bearer ${opts.token}`;
	if (body) {
		headers['content-type'] ??= 'application/json';
		headers['content-length'] = String(body.length);
	}
	const head = `${method} ${path} HTTP/1.1\r\n${Object.entries(headers)
		.map(([k, v]) => `${k}: ${v}\r\n`)
		.join('')}\r\n`;
	return body ? concat(new TextEncoder().encode(head), body) : new TextEncoder().encode(head);
}
