// Klient TCP dla testów: zbiera odpowiedzi drukarki rozebrane przez parser protokołu
// i pozwala czekać na kolejne, z limitem czasu i wykryciem zerwania.

export class Wire<T> {
	private items: T[] = [];
	private cursor = 0;
	closed = false;
	private socket!: Awaited<ReturnType<typeof Bun.connect>>;

	static async open<T>(port: number, parse: (chunk: Uint8Array) => T[]): Promise<Wire<T>> {
		const wire = new Wire<T>();
		wire.socket = await Bun.connect({
			hostname: '127.0.0.1',
			port,
			socket: {
				data(_s, data) {
					wire.items.push(...parse(data));
				},
				close() {
					wire.closed = true;
				}
			}
		});
		return wire;
	}

	write(bytes: Uint8Array) {
		this.socket.write(bytes);
	}

	/** Czeka na [n] nowych odpowiedzi; `null`, gdy nie przyszły w [ms] albo gniazdo się zamknęło. */
	async take(n: number, ms = 1500): Promise<T[] | null> {
		const end = Date.now() + ms;
		while (this.items.length - this.cursor < n) {
			if (this.closed || Date.now() > end) {
				this.cursor = this.items.length;
				return null;
			}
			await Bun.sleep(2);
		}
		const out = this.items.slice(this.cursor, this.cursor + n);
		this.cursor += n;
		return out;
	}

	end() {
		this.socket.end();
		this.closed = true;
	}
}
