// E-dokument (eParagon) — część wspólna emulatorów POSNET, NoviAPI i ELZAB: trzy awarie
// z tej samej strony, wpis na taśmie i czas w formacie ISO 8601. Protokoły różnią się tym,
// co drukarka robi z papierem i jak zgłasza wynik, więc ta decyzja leży w każdej drukarce.
import { BANNER, DIVIDER, center, lr, pad2 } from './tape.ts';
import type { Control } from './web.ts';

export type EdocFaults = {
	/** Usługa e-dokumentu wyłączona (POSNET `eparagonstatusget` st0, ELZAB `YSS` stan 0, NoviAPI błąd 1504). */
	edocServiceOff: boolean;
	/** Serwer e-paragonów nieosiągalny (połączenie się nie udaje). */
	edocServerDown: boolean;
	/** Serwer odrzuca identyfikator klienta (drukarka przyjęła go bez zastrzeżeń). */
	edocBadId: boolean;
};

export const NO_EDOC_FAULTS: EdocFaults = { edocServiceOff: false, edocServerDown: false, edocBadId: false };

/** Typy pól do `pickTyped`. `edocRetry` to akcja strony, nie stan. */
export const EDOC_FAULT_TYPES = { edocServiceOff: 'boolean', edocServerDown: 'boolean', edocBadId: 'boolean', edocRetry: 'boolean' } as const;

export const EDOC_CONTROLS: Control[] = [
	{ key: 'edocServiceOff', label: 'E-paragon: usługa wyłączona', type: 'checkbox', group: 'fault' },
	{ key: 'edocServerDown', label: 'E-paragon: serwer e-paragonów nieosiągalny', type: 'checkbox', group: 'fault' },
	{ key: 'edocBadId', label: 'E-paragon: serwer odrzuca identyfikator klienta', type: 'checkbox', group: 'fault' },
	{ key: 'edocRetry', label: 'E-paragon: ponów wysyłkę zaległych e-dokumentów teraz', type: 'checkbox', group: 'fault' }
];

export const edocFaultsOf = (next: Partial<EdocFaults>): EdocFaults => ({
	edocServiceOff: !!next.edocServiceOff,
	edocServerDown: !!next.edocServerDown,
	edocBadId: !!next.edocBadId
});

export type Reach = 'ok' | 'serviceOff' | 'serverDown' | 'badId';

/** Co zrobi serwer z dokumentem: pierwsza z awarii w kolejności wyłączona → niedostępny → zły identyfikator. */
export const reach = (f: EdocFaults): Reach => (f.edocServiceOff ? 'serviceOff' : f.edocServerDown ? 'serverDown' : f.edocBadId ? 'badId' : 'ok');

/**
 * Domyślny czas próby wysyłki e-dokumentu przy serwerze, który nie odpowiada: limit `tt` z POSNET (s. 330, domyślnie 30 s)
 * i „do 30 s” z protokołu klasycznego Novitus (odpowiedź `?EPAR`, s. 63–64 — samo `@EPAR` na s. 62 maksimum nie podaje). Wybór emulatora: dokumenty nie podają czasu przy serwerze osiągalnym.
 */
export const EDOC_SEND_TIMEOUT_S = 30;
/** Wybór: próba wysyłki do serwera, który odpowiada (przyjmuje albo odrzuca identyfikator), trwa krótko, ale nie zero. */
export const EDOC_REACHABLE_WAIT_S = 2;

/**
 * Ile sekund drukarka czeka na wynik wysyłki przy danym stanie serwera; [setting] to `edocSendDelaySeconds`. Wyłączona usługa
 * nie próbuje wysyłać (0), serwer bez odpowiedzi trwa pełne [setting], serwer osiągalny — najwyżej `EDOC_REACHABLE_WAIT_S`.
 */
export const edocWaitSeconds = (setting: number, r: Reach): number => (r === 'serviceOff' ? 0 : r === 'serverDown' ? setting : Math.min(setting, EDOC_REACHABLE_WAIT_S));

/** `rrrr-mm-ddThh:mm:ss±hh:mm` w czasie lokalnym zegara drukarki (typ „Data i czas ISO8601”, POSNET s. 14). */
export function isoLocal(d: Date): string {
	const off = -d.getTimezoneOffset();
	const abs = Math.abs(off);
	return (
		`${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}` +
		`${off < 0 ? '-' : '+'}${pad2(Math.trunc(abs / 60))}:${pad2(abs % 60)}`
	);
}

export type EdocTape = {
	/** Protokół i nazwa identyfikatora klienta, np. `IDZ`, `transaction_id`, `kod klienta`. */
	protocol: string;
	idLabel: string;
	id: string;
	/** Identyfikator e-dokumentu nadany przez drukarkę (POSNET `ha`, NoviAPI `jpkid`, ELZAB numer paragonu). */
	ref: string;
	/** Czy paragon wyszedł też na papierze. */
	paper: boolean;
	/** Stan wysyłki słowami (z odpowiedzi protokołu). */
	state: string;
	/** Dodatkowe wiersze (kody, serwer, tryb). */
	extra?: string[];
	/** Treść paragonu — pokazywana tylko, gdy nie wyszedł na papierze. */
	body?: string[];
};

/**
 * Wpis e-dokumentu na taśmie. To nie jest wydruk, tylko podgląd emulatora: pokazuje, czy paragon
 * wyszedł jako papier, e-dokument czy oba, z identyfikatorem, oraz — przy braku papieru — treść
 * e-paragonu, którą dostałby klient.
 */
export function edocTapeLines(e: EdocTape): string[] {
	return [
		BANNER,
		center(`E-DOKUMENT (${e.protocol}) — EMULACJA`),
		`${e.idLabel}: ${e.id}`,
		lr('Id e-dokumentu', e.ref),
		lr('Papier', e.paper ? 'TAK' : 'NIE (tylko elektroniczny)'),
		lr('Stan wysyłki', e.state),
		...(e.extra ?? []),
		...(!e.paper && e.body ? [DIVIDER, center('TREŚĆ E-PARAGONU'), ...e.body] : []),
		BANNER
	];
}
