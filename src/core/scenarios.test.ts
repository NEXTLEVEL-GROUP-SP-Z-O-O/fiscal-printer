// Wspólne scenariusze — obowiązkowe dla każdej drukarki z rejestru src/main.ts.
// Klient każdej drukarki leży w src/<id>/scenario-client.ts; brak pliku = czerwony test.
// Scenariusz, którego protokół (emulator) nie ma, drukarka deklaruje w `unsupported`
// z numerem strony PDF — cisza jest błędem.
import { describe, expect, test } from 'bun:test';
import { PROTOCOLS } from '../main.ts';
import type { CreateRig, EdocFault, Item, Rig, Unsupported } from './scenario.ts';
import { lr, money } from './tape.ts';
import { EXEMPT, LETTERS, defaultVat, rateText, taxOf } from './vat.ts';

const loaded = await Promise.all(
	PROTOCOLS.map(async (id) => {
		try {
			const mod = (await import(`../${id}/scenario-client.ts`)) as { createRig?: CreateRig };
			return { id, createRig: mod.createRig, error: mod.createRig ? null : 'brak eksportu createRig' };
		} catch (e) {
			return { id, createRig: undefined, error: (e as Error).message };
		}
	})
);

test('każda drukarka z rejestru ma klienta scenariuszy', () => {
	for (const l of loaded) expect({ id: l.id, error: l.error }).toEqual({ id: l.id, error: null });
});

const DEC = new Date(2026, 11, 17, 10, 30);

/** cena × ilość zaokrąglone do grosza połówką w górę (liczone niezależnie od emulatorów). */
function value(item: Item): number {
	const [whole, frac = ''] = item.qty.split('.');
	const scale = 10 ** frac.length;
	const gross = Math.floor((item.price * Number(whole + frac) * 2 + scale) / (2 * scale));
	return item.discount ? gross - Math.round((gross * item.discount) / 10000) : gross;
}

const MILK: Item = { name: 'Mleko', qty: '1', slot: 0, price: 349 };
const BASKET: Item[] = [
	{ name: 'Mleko 2% Łaciate', qty: '1', slot: 0, price: 349 },
	{ name: 'Chleb żytni', qty: '2', slot: 1, price: 450 },
	{ name: 'Jabłka', qty: '1.5', slot: 2, price: 399 }, // 5,985 → 5,99
	{ name: 'Usługa zwolniona', qty: '1', slot: 6, price: 1000 }
];

const receipts = (rig: Rig) => rig.tape().filter((d) => d.kind === 'receipt');

async function sell(rig: Rig, items: Item[] = [MILK], payment?: { cash?: number; card?: number }) {
	expect(await rig.client.open()).toEqual({ ok: true });
	for (const item of items) expect(await rig.client.line(item)).toEqual({ ok: true });
	const total = items.reduce((s, i) => s + value(i), 0);
	expect(await rig.client.commit(total, payment)).toEqual({ ok: true });
	return total;
}

/** Suma i podatek każdej stawki na taśmie zgadzają się co do grosza z wyliczonymi. */
function checkTape(rig: Rig, items: Item[]) {
	const doc = receipts(rig).at(-1)!;
	const vat = defaultVat();
	const gross = Array(7).fill(0);
	for (const i of items) gross[i.slot] += value(i);
	expect(doc.lines).toContain(lr('SUMA PLN', money(gross.reduce((s, g) => s + g, 0))));
	gross.forEach((g, slot) => {
		if (g && vat[slot] < EXEMPT) expect(doc.lines).toContain(lr(`PTU ${LETTERS[slot]} ${rateText(vat[slot])} %`, money(taxOf(g, vat[slot]))));
	});
	expect(doc.lines.some((l) => l.includes('NIEFISKALNY — EMULATOR'))).toBe(true);
	return doc;
}

for (const { id, createRig } of loaded) {
	if (!createRig) continue;
	const run = (name: string, fn: (rig: Rig) => Promise<void>, start = DEC) =>
		test(`${id}: ${name}`, async () => {
			const rig = await createRig(start);
			try {
				await rig.client.connect();
				await fn(rig);
			} finally {
				rig.stop();
			}
		});
	/** Scenariusz, którego protokół nie ma: deklaracja musi podać stronę PDF albo miejsce w pliku `.json`. */
	const optional = (key: keyof Unsupported, name: string, fn: (rig: Rig) => Promise<void>) =>
		test(`${id}: ${name}`, async () => {
			const rig = await createRig(DEC);
			try {
				const reason = rig.unsupported[key];
				if (reason) {
					expect(reason).toMatch(/s\. \d+|\.json/);
					return;
				}
				await rig.client.connect();
				await fn(rig);
			} finally {
				rig.stop();
			}
		});

	describe(`${id} — S1 paragon`, () => {
		run('jedna pozycja', async (rig) => {
			await sell(rig, [MILK], { cash: 500 });
			checkTape(rig, [MILK]);
		});
		run('kilka pozycji, kilka stawek, zwolniona, polskie znaki, ilość ułamkowa', async (rig) => {
			await sell(rig, BASKET, { cash: 5000 });
			const doc = checkTape(rig, BASKET);
			expect(doc.lines.some((l) => l.startsWith('Mleko 2% Łaciate'))).toBe(true);
			expect(doc.lines.some((l) => l.startsWith('SPRZEDAŻ ZWOLNIONA G'))).toBe(true);
		});
		optional('discount', 'rabat w pozycji', async (rig) => {
			const items = [{ ...MILK, price: 1000, discount: 1000 }, BASKET[1]];
			expect(await sell(rig, items)).toBe(1800);
			checkTape(rig, items);
		});
		optional('card', 'forma płatności: karta z dopłatą gotówką', async (rig) => {
			const items = [BASKET[1]];
			await sell(rig, items, { card: 500, cash: 400 });
			checkTape(rig, items);
		});
	});

	describe(`${id} — S2 anulowanie`, () => {
		optional('openTransaction', 'po otwarciu, po pozycji i przed zatwierdzeniem; licznik anulowanych; następny paragon przechodzi', async (rig) => {
			const c = rig.client;
			expect(await c.open()).toEqual({ ok: true });
			expect(await c.cancel()).toEqual({ ok: true });
			expect(rig.totals().cancelledCount).toBe(0); // pusta transakcja niczego nie drukuje
			expect(await c.open()).toEqual({ ok: true });
			expect(await c.line(MILK)).toEqual({ ok: true });
			expect(await c.cancel()).toEqual({ ok: true });
			expect(rig.totals().cancelledCount).toBe(1);
			expect(await c.open()).toEqual({ ok: true });
			for (const item of BASKET.slice(0, 2)) expect(await c.line(item)).toEqual({ ok: true });
			expect(await c.cancel()).toEqual({ ok: true });
			expect(rig.totals().cancelledCount).toBe(2);
			expect(await c.inTransaction()).toBe(false);
			await sell(rig);
			expect(receipts(rig)).toHaveLength(1);
		});
	});

	describe(`${id} — S3 raport dobowy`, () => {
		run('po sprzedaży zeruje liczniki', async (rig) => {
			await sell(rig);
			expect(await rig.client.daily()).toEqual({ ok: true });
			expect(rig.totals().gross.every((g) => g === 0)).toBe(true);
			expect(rig.totals().receipts).toBe(0);
			expect(rig.tape().at(-1)!.lines).toContain(lr('ŁĄCZNA SPRZEDAŻ BRUTTO', money(value(MILK))));
		});
		run('zerowy przechodzi, powtórzony zerowy jest odrzucany kodem protokołu', async (rig) => {
			expect(await rig.client.daily()).toEqual({ ok: true });
			const results = [await rig.client.daily(), await rig.client.daily()];
			const reason = rig.unsupported.zeroDailyRepeat;
			if (reason) {
				// Dokument nie opisuje odmowy: emulator drukuje kolejne raporty zerowe.
				expect(reason).toMatch(/s\. \d+/);
				expect(results).toEqual([{ ok: true }, { ok: true }]);
			} else expect(results).toContainEqual({ ok: false, code: rig.codes.zeroDailyRepeat });
		});
		run(
			'raport miesięczny za zamknięty miesiąc',
			async (rig) => {
				await sell(rig, BASKET);
				expect(await rig.client.daily()).toEqual({ ok: true });
				rig.advance(2 * 24 * 3600 * 1000); // 2 grudnia
				expect(await rig.client.monthly('2026-11')).toEqual({ ok: true });
				const total = BASKET.reduce((s, i) => s + value(i), 0);
				expect(rig.tape().at(-1)!.lines).toContain(lr('ŁĄCZNA SPRZEDAŻ BRUTTO', money(total)));
			},
			new Date(2026, 10, 30, 10, 0)
		);
	});

	describe(`${id} — S4 zerwane połączenie`, () => {
		run('przed otwarciem: po ponownym połączeniu paragon przechodzi', async (rig) => {
			await rig.client.disconnect();
			await rig.client.connect();
			await sell(rig);
			expect(receipts(rig)).toHaveLength(1);
		});
		optional('openTransaction', 'w trakcie pozycji: drukarka mówi „w transakcji”, klient anuluje i powtarza — jeden paragon', async (rig) => {
			const c = rig.client;
			await c.open();
			await c.line(MILK);
			await c.disconnect();
			await c.connect();
			expect(await c.inTransaction()).toBe(true);
			expect(await c.cancel()).toEqual({ ok: true });
			await sell(rig);
			expect(receipts(rig)).toHaveLength(1);
		});
		run('po zatwierdzeniu przed odpowiedzią: numer ostatniego paragonu mówi, że wyszedł — klient nie powtarza', async (rig) => {
			const c = rig.client;
			const before = await c.lastDocument();
			rig.setFault('dropAfterCommit', true);
			await c.open();
			await c.line(MILK);
			expect((await c.commit(value(MILK))).noReply).toBe(true);
			rig.setFault('dropAfterCommit', false);
			await c.connect();
			const after = await c.lastDocument();
			expect(after).toBe(before + 1);
			expect(await c.inTransaction()).toBe(false);
			if (after === before) await sell(rig); // logika klienta: powtarza tylko, gdy paragonu nie ma
			expect(receipts(rig)).toHaveLength(1);
		});
	});

	describe(`${id} — S5 brak papieru`, () => {
		/** Po przywróceniu papieru klient domyka: anuluje otwartą transakcję i powtarza paragon. */
		async function recover(rig: Rig) {
			rig.setFault('noPaper', false);
			if (await rig.client.inTransaction()) expect(await rig.client.cancel()).toEqual({ ok: true });
			await sell(rig);
		}
		run('przed paragonem: zatwierdzenie odrzucone, nic nie wychodzi', async (rig) => {
			rig.setFault('noPaper', true);
			const c = rig.client;
			await c.open();
			await c.line(MILK);
			expect(await c.commit(value(MILK))).toMatchObject({ ok: false });
			expect(receipts(rig)).toHaveLength(0);
			await recover(rig);
			expect(receipts(rig)).toHaveLength(1);
		});
		run('w trakcie pozycji', async (rig) => {
			const c = rig.client;
			await c.open();
			await c.line(MILK);
			rig.setFault('noPaper', true);
			await c.line(BASKET[1]); // POSNET przyjmuje, Thermal ON-LINE odmawia — obie odpowiedzi poprawne
			expect(await c.commit(value(MILK) + value(BASKET[1]))).toMatchObject({ ok: false });
			expect(receipts(rig)).toHaveLength(0);
			await recover(rig);
			expect(receipts(rig)).toHaveLength(1);
		});
		optional('openTransaction', 'przy zatwierdzeniu: odmowa kodem brak papieru; transakcja zostaje albo drukarka ją anuluje', async (rig) => {
			const c = rig.client;
			await c.open();
			await c.line(MILK);
			rig.setFault('noPaper', true);
			expect(await c.commit(value(MILK))).toEqual({ ok: false, code: rig.codes.noPaper });
			if (rig.noPaperCancels) {
				expect(rig.noPaperCancels).toMatch(/s\. \d+/);
				expect(await c.inTransaction()).toBe(false);
				expect(rig.totals().cancelledCount).toBe(1);
				rig.setFault('noPaper', false);
				await sell(rig); // paragon od nowa
			} else {
				expect(await c.inTransaction()).toBe(true);
				rig.setFault('noPaper', false);
				expect(await c.commit(value(MILK))).toEqual({ ok: true });
			}
			expect(receipts(rig)).toHaveLength(1);
		});
	});

	describe(`${id} — S6 odmowy`, () => {
		optional('openTransaction', 'nieaktywna stawka, zła suma, cena 0, rozkaz w złym stanie', async (rig) => {
			const c = rig.client;
			expect(await c.line(MILK)).toEqual({ ok: false, code: rig.codes.wrongState });
			await c.open();
			expect(await c.line({ ...MILK, slot: 4 })).toEqual({ ok: false, code: rig.codes.inactiveRate });
			expect(await c.line({ ...MILK, price: 0 })).toEqual({ ok: false, code: rig.codes.zeroPrice });
			expect(await c.line(MILK)).toEqual({ ok: true });
			expect(await c.commit(value(MILK) - 1)).toEqual({ ok: false, code: rig.codes.badTotal });
			expect(await c.inTransaction()).toBe(true);
			expect(await c.commit(value(MILK))).toEqual({ ok: true });
		});
		run('nieznany rozkaz i zła suma kontrolna', async (rig) => {
			expect(await rig.client.unknownCommand()).toEqual({ ok: false, code: rig.codes.unknown });
			expect(await rig.client.badChecksum()).toEqual({ ok: false, code: rig.codes.badChecksum });
		});
		run('rozkaz w kawałkach i rozkazy sklejone', async (rig) => {
			expect(await rig.client.chunked()).toEqual({ ok: true });
			expect(await rig.client.glued()).toEqual([{ ok: true }, { ok: true }]);
		});
		run('opóźnienie odpowiedzi', async (rig) => {
			rig.setFault('delay', true);
			const t0 = Date.now();
			expect(await rig.client.ping()).toEqual({ ok: true });
			expect(Date.now() - t0).toBeGreaterThanOrEqual(280);
		});
	});

	describe(`${id} — S7 numer ostatniego paragonu i stawki`, () => {
		run('numer rośnie o jeden z każdym paragonem', async (rig) => {
			const n0 = await rig.client.lastDocument();
			await sell(rig);
			expect(await rig.client.lastDocument()).toBe(n0 + 1);
			await sell(rig);
			expect(await rig.client.lastDocument()).toBe(n0 + 2);
		});
		run('odczyt stawek, także po zmianie', async (rig) => {
			expect(await rig.client.vat()).toEqual(['23.00', '8.00', '5.00', '0.00', '-', '-', 'zw']);
			rig.setVat(['22', '7', '-', '-', 'zw', '0', '5,5']);
			expect(await rig.client.vat()).toEqual(['22.00', '7.00', '-', '-', 'zw', '0.00', '5.50']);
		});
	});

	// S8 e-paragon: tylko niezmienniki wspólne dla protokołów (szczegóły każdej drukarki — src/<id>/edoc.test.ts).
	// Główna zasada: sterownik nie może zobaczyć sukcesu, gdy klient nie dostał ani e-dokumentu, ani papieru,
	// i nigdy nie powstają dwa paragony za jedną sprzedaż.
	describe(`${id} — S8 e-paragon`, () => {
		// Każdy scenariusz idzie w konfiguracji domyślnej i w każdej z `rig.edocConfigs` (np. NoviAPI: protokół drukarki NOVITUS i MF).
		const eRun = (name: string, fn: (rig: Rig) => Promise<void>) =>
			optional('eDocument', name, async (rig) => {
				expect(rig.client.eSale && rig.client.eLookup && rig.setEdocFault).toBeTruthy();
				await fn(rig);
				for (const config of Object.keys(rig.edocConfigs ?? {})) {
					const other = await createRig(DEC);
					try {
						other.edocConfigs![config]();
						await other.client.connect();
						await fn(other);
					} catch (e) {
						throw new Error(`konfiguracja e-paragonu „${config}”: ${(e as Error).message}`, { cause: e });
					} finally {
						other.stop();
					}
				}
			});
		const edocs = (rig: Rig) => rig.tape().filter((d) => d.kind === 'edoc');
		const total = value(MILK);

		eRun('usługa włączona; sprzedaż tylko elektroniczna: wysłany, jeden dokument na taśmie z identyfikatorem, licznik +1', async (rig) => {
			// NoviAPI nie ma odczytu stanu usługi — o wyłączeniu mówi dopiero błąd rozkazu (docs/noviapi.md)
			if (rig.client.eServiceOn) expect(await rig.client.eServiceOn()).toBe(true);
			const sale = await rig.client.eSale!(total, false);
			expect(sale.res).toEqual({ ok: true });
			expect(sale.delivery).toBe('sent');
			expect(edocs(rig)).toHaveLength(1);
			expect(edocs(rig)[0].lines.join('\n')).toMatch(/E-DOKUMENT/);
			expect(receipts(rig)).toHaveLength(0);
			expect(rig.totals().receipts).toBe(1);
		});
		eRun('sprzedaż z papierem i e-dokumentem: dokument jest raz, papier najwyżej raz', async (rig) => {
			const sale = await rig.client.eSale!(total, true);
			expect(sale.res.ok).toBe(true);
			expect(sale.delivery).toBe('sent');
			expect(receipts(rig).length).toBeLessThanOrEqual(1);
			expect(rig.totals().receipts).toBe(1);
		});
		for (const fault of ['edocServiceOff', 'edocServerDown', 'edocBadId'] as EdocFault[]) {
			for (const paperToo of [false, true]) {
				eRun(`awaria ${fault}${paperToo ? ' + papier' : ''}: nigdy „wysłany”; z papierem papier wychodzi; odmowa jest czysta; nigdy dwa paragony`, async (rig) => {
					rig.setEdocFault!(fault, true);
					if (fault === 'edocServiceOff' && rig.client.eServiceOn) expect(await rig.client.eServiceOn()).toBe(false);
					const sale = await rig.client.eSale!(total, paperToo);
					expect(sale.delivery).not.toBe('sent');
					expect(receipts(rig).length).toBeLessThanOrEqual(1);
					if (!sale.res.ok) {
						// odmowa musi być czysta: nic na taśmie, żadnego licznika
						expect([receipts(rig).length, edocs(rig).length, rig.totals().receipts]).toEqual([0, 0, 0]);
					} else if (paperToo) {
						// klient prosił o papier: przy awarii e-dokumentu papier musi wyjść (inaczej klient zostaje z niczym)
						expect(receipts(rig)).toHaveLength(1);
					} else if (fault === 'edocServerDown' && rig.paperOnEdocFailure) {
						// dokument sam każe drukować przy nieudanej wysyłce — emulator bez papieru w tym wariancie łamie dokument
						expect(receipts(rig)).toHaveLength(1);
					}
					// przy samym e-dokumencie protokoły różnie traktują nieudaną wysyłkę (drukarka drukuje papier albo
					// nie); wspólna jest tylko zasada, że `delivery` mówi prawdę — sprawdzone wyżej (nie „sent”).
					expect(['pending', 'failed', 'unknown']).toContain(sale.delivery);
					expect(rig.totals().receipts).toBe(sale.res.ok ? 1 : 0);
				});
			}
		}
		eRun('awaria serwera: po powrocie serwera i ponowieniu odłożony e-dokument nie jest „nieudany”; papier nie powstaje drugi raz', async (rig) => {
			rig.setEdocFault!('edocServerDown', true);
			const sale = await rig.client.eSale!(total, false);
			expect(sale.res.ok).toBe(true);
			const papers = receipts(rig).length;
			rig.setEdocFault!('edocServerDown', false);
			rig.retryEdocs?.(); // ELZAB nie ma bufora zaległych e-dokumentów
			// NoviAPI nie aktualizuje statusu rozkazu po późniejszej wysyłce (docs/noviapi.md) — wolno `pending`, nie `failed`
			if (sale.delivery === 'pending') expect(['sent', 'pending']).toContain(await rig.client.eLookup!());
			expect(receipts(rig)).toHaveLength(papers);
			expect(rig.totals().receipts).toBe(1);
		});
		eRun('zerwanie po zatwierdzeniu przed odpowiedzią: po ponownym połączeniu odczyt mówi, że e-dokument wyszedł — jeden paragon', async (rig) => {
			rig.setFault('dropAfterCommit', true);
			const sale = await rig.client.eSale!(total, false);
			expect(sale.res.noReply).toBe(true);
			rig.setFault('dropAfterCommit', false);
			await rig.client.connect();
			expect(await rig.client.eLookup!()).toBe('sent');
			expect(rig.totals().receipts).toBe(1);
			expect(edocs(rig)).toHaveLength(1);
		});
	});
}
