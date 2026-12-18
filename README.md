# fiscal-printer

Symulator sieciowy (TCP/IP) drukarek fiskalnych do testów programów sprzedaży. **To nie jest urządzenie fiskalne** — każdy wydruk ma napis „NIEFISKALNY — EMULATOR”.

Zachowanie wynika z dokumentów producentów ([specs/README.md](specs/README.md)), nie z pomiaru na urządzeniach.

## Uruchomienie

Wymaga [Bun](https://bun.sh). Zależności zewnętrznych nie ma.

```sh
bun start                                   # wszystkie drukarki i strona
bun run src/main.ts --only elzab --elzab-port 0 --web 0
bun test
```

| Opcja | Domyślnie | Znaczenie |
|---|---|---|
| `--only posnet,thermal,noviapi,elzab` | wszystkie | które drukarki uruchomić |
| `--posnet-port N` | 9100 | gniazdo POSNET Online |
| `--thermal-port N` | 6001 | gniazdo Novitus Thermal |
| `--elzab-port N` | 9200 | gniazdo ELZAB (ElzabSTX); dokument nie podaje portu domyślnego |
| `--noviapi-port N` | 8888 | serwer HTTP Novitus NoviAPI |
| `--web N` | 9180 | strona z taśmą, dziennikiem i awariami |
| `--time-scale X` | 1 | skala czasu oczekiwania na wysyłkę e-paragonu w POSNET i NoviAPI (domyślnie do 30 s przy serwerze bez odpowiedzi, 2 s przy osiągalnym): `0.1` = dziesięć razy krócej, `0` = bez czekania; semantyka stanów (rekord st0, PENDING) bez zmian |
| `--lan` | wyłączone | nasłuch na 0.0.0.0 zamiast 127.0.0.1 — **bez żadnego hasła**; każdy w sieci może drukować i zmieniać stan |

Port 0 = losowy wolny. Po starcie każda drukarka wypisuje jeden wiersz, który czytają testy programów sprzedaży:

```
POSNET_EMULATOR_READY printer=127.0.0.1:53185 web=http://127.0.0.1:53186/?device=posnet
THERMAL_EMULATOR_READY printer=127.0.0.1:53202 web=http://127.0.0.1:53186/?device=thermal
ELZAB_EMULATOR_READY printer=127.0.0.1:53203 web=http://127.0.0.1:53186/?device=elzab
```

## Drukarki

| Katalog | Protokół | Dokument | Opis rozkazów |
|---|---|---|---|
| `src/posnet` | POSNET Online (ramka `STX … #CRC ETX`) | `posnet-pot-i-dev-37.pdf` | komentarze w `src/posnet/printer.ts`, [docs/posnet.md](docs/posnet.md), e-paragon: [docs/zgodnosc-posnet.md](docs/zgodnosc-posnet.md) |
| `src/thermal` | Novitus Thermal, „protokół klasyczny” (`ESC P … ESC \`, suma XOR) | `novitus-113-online.pdf` | [docs/thermal.md](docs/thermal.md) |
| `src/elzab` | ELZAB ElzabSTX, drukarki online (`STX … FS … CRC16 ETX`, CRC-16/ARC) | `elzab-stx-drukarki.pdf`, `elzab-stx-podstawy.pdf`, `elzab-drukarki-online.pdf` | [docs/elzab.md](docs/elzab.md) |
| `src/noviapi` | Novitus NoviAPI 1.0.4 (REST/JSON po HTTP, token JWT, kolejka rozkazów) | `noviapi.json` | [docs/noviapi.md](docs/noviapi.md) — także awarie |

Każda drukarka ma osobny stan (stawki, liczniki, taśma, awarie). Wspólne części — taśma, dziennik, stawki PTU, strona — leżą w `src/core`. Kolejna drukarka to nowy katalog `src/<id>` z serwerem i klientem scenariuszy plus jeden wpis w rejestrze `src/main.ts`. Zachowanie, którego wspólny scenariusz nie zna, drukarka deklaruje w swoim kliencie z numerem strony (`unsupported`, `noPaperCancels`) — tak ELZAB zgłasza samoczynne anulowanie paragonu bez papieru.

## Strona

`http://127.0.0.1:9180/` — przełącznik drukarek, taśma z paragonami i raportami, dziennik rozkazów i odpowiedzi, stawki PTU, awarie, reset. Dla Novitusa także wyświetlacz i klawisze OK / TAK / NIE (komunikat błędu w trybie 0 i potwierdzenie raportu dobowego czekają na klawisz). Zmiany stanu przyjmuje tylko `POST` z nagłówkiem `Origin` zgodnym z `Host` i treścią JSON.

## Awarie

| Awaria | POSNET | Novitus Thermal | ELZAB |
|---|---|---|---|
| brak papieru / błąd mechanizmu | kod `sprn`, druk odmawia `?0050` | bity PE/ERR w `DLE`, druk odmawia 1037 / 1086 | bity `ySR`; pozycja i zamknięcie bez papieru **anulują paragon** (710), awaria 712 |
| odmowa wybranego rozkazu kodem | tak | tak (np. `$e` kodem 2 = „zła suma kontrolna”) | tak (np. `LCL`) |
| opóźnienie odpowiedzi | tak | tak (DLE odpowiada od razu) | tak; drugie połączenie dostaje `SL` |
| wydrukowano bez odpowiedzi | cisza po `trend` | brak `#Z` po zatwierdzeniu | cisza po `LCL` |
| zerwanie po zatwierdzeniu | po `trend` | po `$e` / `$x` / `$y` | po `LCL` |
| zła suma kontrolna w odpowiedzi | CRC (wszystkie albo `trend`) | odpowiedzi z sumą (`@s`, `2#X`, `50#X`, `?l`) | CRC16 każdej odpowiedzi |
| cisza | „nie mówi Online” | „nie odpowiada” (także ENQ i DLE) | „nie odpowiada”; status `SL` na wszystko — „zajęta” |
| e-paragon: usługa wyłączona / serwer nieosiągalny / serwer odrzuca identyfikator | tak (`eparagon…`, `idznext`) + „ponów teraz” | — (Thermal bez e-paragonu); w NoviAPI (`buyer.e_document`) jak obok | tak (`LCD`, `LOR` Z/Y, `YSS`, `YJR`); bez bufora, więc bez „ponów” |

## Testy

`bun test` uruchamia testy każdej drukarki (reguły z numerem strony PDF) i wspólne scenariusze `src/core/scenarios.test.ts` — ten sam zestaw dla każdego protokołu: paragon, anulowanie, raporty, zerwane połączenie, brak papieru, odmowy, numer ostatniego paragonu, e-paragon (S8: tylko niezmienniki wspólne dla POSNET, NoviAPI i ELZAB; Thermal deklaruje brak z numerem strony). Drukarka bez klienta scenariuszy (`src/<id>/scenario-client.ts`) daje czerwony test. Lista kroków do sprawdzenia na prawdziwej drukarce: [docs/test-na-urzadzeniu.md](docs/test-na-urzadzeniu.md).

## Czego symulator nie dowodzi

- Że prawdziwa drukarka zachowuje się tak samo. Tam, gdzie dokument milczy, emulator wybiera (komentarze „wybór” w kodzie) — sterownik nie może na tym polegać.
- Niczego o fiskalizacji, pamięci fiskalnej ani JPK — tych rozkazów nie ma. E-paragon (eDokument) emulują POSNET, NoviAPI i ELZAB (nie Thermal) według opisów w `docs/` — bez pomiaru na prawdziwej drukarce; jego niejednoznaczności i wybory są w `docs/zgodnosc-*.md`.
- Zgodności z innymi modelami i wersjami oprogramowania (np. długość nazwy towaru 40 albo 60 znaków).
- Obsługi kaucji, faktur, kasjerów i protokołu XML — poza zakresem; dla ELZAB także ElzabESC, kas wirtualnych, pozycji korekcyjnych i rabatów `LDS`/`LIS` (w NoviAPI emulowane są paragon, raporty, odczyt stanu, kolejka i token).
- Działania przez RS-232/USB — tylko TCP.
