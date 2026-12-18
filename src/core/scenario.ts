// Kontrakt klienta testowego dla wspólnych scenariuszy (src/core/scenarios.test.ts).
// Każda drukarka dostarcza `src/<id>/scenario-client.ts` z `createRig` — klientem,
// który mówi z emulatorem przez prawdziwe gniazdo TCP jak program sprzedaży.
import type { TapeDoc } from './tape.ts';
import type { Totals } from './vat.ts';

/** Wynik rozkazu: przyjęty, odmowa z kodem protokołu albo brak odpowiedzi (zerwanie, cisza). */
export type Res = { ok: boolean; code?: string; noReply?: boolean };

export type Item = {
	name: string;
	/** Ilość jako napis z kropką, np. `1.5`. */
	qty: string;
	/** Indeks stawki 0–6 (A–G). */
	slot: number;
	/** Cena jednostkowa w groszach. */
	price: number;
	/** Rabat procentowy w setnych procenta (1000 = 10%). */
	discount?: number;
};

export type Payment = { cash?: number; card?: number };

export type Fault = 'noPaper' | 'dropAfterCommit' | 'delay';

/** Awarie e-paragonu (src/core/edoc.ts): usługa wyłączona, serwer nieosiągalny, zły identyfikator klienta. */
export type EdocFault = 'edocServiceOff' | 'edocServerDown' | 'edocBadId';

/**
 * Los e-dokumentu według odpowiedzi drukarki (nie stanu emulatora): `sent` — serwer przyjął,
 * `pending` — drukarka trzyma w buforze do późniejszej wysyłki, `failed` — odrzucony albo wysyłka
 * nieudana bez ponowień, `unknown` — drukarka nie podała stanu.
 */
export type Delivery = 'sent' | 'pending' | 'failed' | 'unknown';

export type ESale = { res: Res; delivery: Delivery };

/**
 * Nazwy scenariuszy, których protokół (albo emulator) nie ma — z numerem strony PDF albo
 * miejscem w dokumencie `.json`. `openTransaction`: protokół dokumentowy (paragon w całości,
 * bez otwartej transakcji w drukarce) — odmowa pozycji, anulowanie po pozycji, stan „w transakcji”.
 */
export type Unsupported = Partial<Record<'discount' | 'card' | 'zeroDailyRepeat' | 'openTransaction' | 'eDocument', string>>;

/** Kody odmów protokołu dla scenariusza S6 i powtórzonego raportu zerowego (S3). */
export type Codes = {
	inactiveRate: string;
	badTotal: string;
	zeroPrice: string;
	wrongState: string;
	unknown: string;
	badChecksum: string;
	zeroDailyRepeat: string;
	noPaper: string;
};

export interface ScenarioClient {
	connect(): Promise<void>;
	/** Zamyka gniazdo po stronie klienta (zerwanie „przed” albo „w trakcie”). */
	disconnect(): Promise<void>;
	open(): Promise<Res>;
	line(item: Item): Promise<Res>;
	/** Zatwierdzenie; [total] to suma pozycji po ich rabatach. */
	commit(total: number, payment?: Payment): Promise<Res>;
	cancel(): Promise<Res>;
	daily(): Promise<Res>;
	/** Raport miesięczny za `rrrr-mm`. */
	monthly(month: string): Promise<Res>;
	/** Numer ostatniego paragonu — z odpowiedzi drukarki, nie ze stanu emulatora. */
	lastDocument(): Promise<number>;
	/** Czy drukarka jest w trakcie transakcji — z odpowiedzi drukarki. */
	inTransaction(): Promise<boolean>;
	/** Stawki A–G: `23.00`, `zw` albo `-`. */
	vat(): Promise<string[]>;
	unknownCommand(): Promise<Res>;
	badChecksum(): Promise<Res>;
	/** Jeden rozkaz wysłany w dwóch kawałkach. */
	chunked(): Promise<Res>;
	/** Dwa rozkazy sklejone w jednym zapisie; wynik każdego. */
	glued(): Promise<Res[]>;
	/** Rozkaz bez skutków ubocznych (do pomiaru opóźnienia). */
	ping(): Promise<Res>;
	/**
	 * Sprzedaż [MILK] jako e-paragon (S8): klient deklaruje identyfikator, drukuje i czyta los
	 * e-dokumentu z odpowiedzi drukarki. `paperToo` — wariant „elektroniczny + papier”.
	 * Brak metody = protokół nie ma e-paragonu (`unsupported.eDocument`).
	 */
	eSale?(total: number, paperToo: boolean): Promise<ESale>;
	/** Los ostatniego e-dokumentu odczytany po ponownym połączeniu. */
	eLookup?(): Promise<Delivery>;
	/** Czy usługa e-paragonu jest włączona — z odpowiedzi drukarki. Brak = protokół nie ma odczytu stanu (NoviAPI). */
	eServiceOn?(): Promise<boolean>;
}

export type Rig = {
	client: ScenarioClient;
	setFault(fault: Fault, on: boolean): void;
	/** Awarie e-paragonu; brak pola = drukarka bez e-paragonu. */
	setEdocFault?(fault: EdocFault, on: boolean): void;
	/**
	 * Ustawienia drukarki, których dokument nie podaje, a które zmieniają przebieg e-paragonu (nazwa → przestawienie na wariant inny niż
	 * domyślny). S8 przechodzi dla konfiguracji domyślnej i dla każdej z tych. Brak pola = drukarka nie ma takiego ustawienia.
	 */
	edocConfigs?: Record<string, () => void>;
	/** Wywołuje późniejszą wysyłkę odłożonych e-dokumentów; brak pola = protokół nie ma bufora zaległych (ELZAB). */
	retryEdocs?(): void;
	tape(): TapeDoc[];
	totals(): Totals;
	setVat(values: string[]): void;
	/** Przesuwa zegar emulatora. */
	advance(ms: number): void;
	codes: Codes;
	unsupported: Unsupported;
	/**
	 * Drukarka sama anuluje paragon, gdy brakuje papieru przy pozycji albo zamknięciu (drukarki
	 * online ELZAB) — z numerem strony PDF. Brak pola = paragon zostaje otwarty.
	 */
	noPaperCancels?: string;
	/**
	 * Dokument każe drukarce wydrukować paragon, gdy wysyłka e-dokumentu się nie uda (nawet przy sprzedaży „tylko elektronicznej”)
	 * — z numerem strony PDF. Brak pola = protokół wybiera klient (NoviAPI, `print_send_mode`) albo dokument milczy (ELZAB).
	 */
	paperOnEdocFailure?: string;
	stop(): void;
};

export type CreateRig = (start: Date) => Promise<Rig>;
