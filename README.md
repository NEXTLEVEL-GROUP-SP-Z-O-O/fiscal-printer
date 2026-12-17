# fiscal-printer

Symulator sieciowy (TCP/IP) drukarek fiskalnych do testów programów sprzedaży. **To nie jest urządzenie fiskalne** — każdy wydruk ma napis „NIEFISKALNY — EMULATOR”.

Zachowanie wynika z dokumentów producentów ([specs/README.md](specs/README.md)), nie z pomiaru na urządzeniach.

## Uruchomienie

Wymaga [Bun](https://bun.sh). Zależności zewnętrznych nie ma.

```sh
bun start                                   # wszystkie drukarki i strona
bun run src/main.ts --only posnet --posnet-port 0 --web 0
bun test
```

| Opcja | Domyślnie | Znaczenie |
|---|---|---|
| `--only posnet,thermal` | wszystkie | które drukarki uruchomić |
| `--posnet-port N` | 9100 | gniazdo POSNET Online |
| `--thermal-port N` | 6001 | gniazdo Novitus Thermal |
| `--noviapi-port N` | 8888 | serwer HTTP Novitus NoviAPI |
| `--web N` | 9180 | strona z taśmą, dziennikiem i awariami |
| `--lan` | wyłączone | nasłuch na 0.0.0.0 zamiast 127.0.0.1 — **bez żadnego hasła**; każdy w sieci może drukować i zmieniać stan |

Port 0 = losowy wolny. Po starcie każda drukarka wypisuje jeden wiersz, który czytają testy programów sprzedaży:

```
POSNET_EMULATOR_READY printer=127.0.0.1:53185 web=http://127.0.0.1:53186/?device=posnet
THERMAL_EMULATOR_READY printer=127.0.0.1:53202 web=http://127.0.0.1:53186/?device=thermal
```

## Drukarki

| Katalog | Protokół | Dokument | Opis rozkazów |
|---|---|---|---|
| `src/posnet` | POSNET Online (ramka `STX … #CRC ETX`) | `posnet-pot-i-dev-37.pdf` | komentarze w `src/posnet/printer.ts` |
| `src/thermal` | Novitus Thermal, „protokół klasyczny” (`ESC P … ESC \`, suma XOR) | `novitus-113-online.pdf` | [docs/thermal.md](docs/thermal.md) |
| `src/noviapi` | Novitus NoviAPI 1.0.4 (REST/JSON po HTTP, token JWT, kolejka rozkazów) | `noviapi.json` | [docs/noviapi.md](docs/noviapi.md) — także awarie |

Każda drukarka ma osobny stan (stawki, liczniki, taśma, awarie). Wspólne części — taśma, dziennik, stawki PTU, strona — leżą w `src/core`. Kolejna drukarka to nowy katalog `src/<id>` z serwerem i klientem scenariuszy plus jeden wpis w rejestrze `src/main.ts`; `src/core` się nie zmienia.

## Strona

`http://127.0.0.1:9180/` — przełącznik drukarek, taśma z paragonami i raportami, dziennik rozkazów i odpowiedzi, stawki PTU, awarie, reset. Dla Novitusa także wyświetlacz i klawisze OK / TAK / NIE (komunikat błędu w trybie 0 i potwierdzenie raportu dobowego czekają na klawisz). Zmiany stanu przyjmuje tylko `POST` z nagłówkiem `Origin` zgodnym z `Host` i treścią JSON.

## Awarie

| Awaria | POSNET | Novitus Thermal |
|---|---|---|
| brak papieru / błąd mechanizmu | kod `sprn`, druk odmawia `?0050` | bity PE/ERR w `DLE`, druk odmawia 1037 / 1086 |
| odmowa wybranego rozkazu kodem | tak | tak (np. `$e` kodem 2 = „zła suma kontrolna”) |
| opóźnienie odpowiedzi | tak | tak (DLE odpowiada od razu) |
| wydrukowano bez odpowiedzi | cisza po `trend` | brak `#Z` po zatwierdzeniu |
| zerwanie po zatwierdzeniu | po `trend` | po `$e` / `$x` / `$y` |
| zła suma kontrolna w odpowiedzi | CRC (wszystkie albo `trend`) | odpowiedzi z sumą (`@s`, `2#X`, `50#X`, `?l`) |
| cisza | „nie mówi Online” | „nie odpowiada” (także ENQ i DLE) |

## Testy

`bun test` uruchamia testy każdej drukarki (reguły z numerem strony PDF) i wspólne scenariusze `src/core/scenarios.test.ts` — ten sam zestaw dla każdego protokołu: paragon, anulowanie, raporty, zerwane połączenie, brak papieru, odmowy, numer ostatniego paragonu. Drukarka bez klienta scenariuszy (`src/<id>/scenario-client.ts`) daje czerwony test. Lista kroków do sprawdzenia na prawdziwej drukarce: [docs/test-na-urzadzeniu.md](docs/test-na-urzadzeniu.md).

## Czego symulator nie dowodzi

- Że prawdziwa drukarka zachowuje się tak samo. Tam, gdzie dokument milczy, emulator wybiera (komentarze „wybór” w kodzie) — sterownik nie może na tym polegać.
- Niczego o fiskalizacji, pamięci fiskalnej, JPK ani e-paragonach — tych rozkazów nie ma.
- Zgodności z innymi modelami i wersjami oprogramowania (np. długość nazwy towaru 40 albo 60 znaków).
- Obsługi kaucji, faktur, kasjerów i protokołu XML — poza zakresem (w NoviAPI emulowane są paragon, raporty, odczyt stanu, kolejka i token).
- Działania przez RS-232/USB — tylko TCP.
