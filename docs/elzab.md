# ELZAB (ElzabSTX, drukarki online) — rozkazy dla sterownika

Źródła (lokalnie w `specs/`, poza repozytorium): `elzab-stx-podstawy.pdf` ed. 0.17 („p. s.”),
`elzab-stx-drukarki.pdf` ed. 0.37 („s.” — dokument główny), `elzab-drukarki-online.pdf`
(„online s.”), `elzab-stx-bledy-drukarki.pdf` („błędy s.”). Testu na prawdziwej drukarce nie
będzie, więc sterownik polega **tylko** na tym, co dokument mówi wprost. Emulator `src/elzab`
w miejscach, w których dokument milczy, wybiera (komentarz „wybór” w kodzie, lista niżej) —
na tych wyborach sterownik nie może polegać. ElzabESC i kasy wirtualne są poza zakresem.

## Ramka (p. s. 4–9)

- `STX [nagłówek] FS [dane] CRC ETX`, ramka do 1024 bajtów, dane do 956 (p. s. 5, 8).
- Nagłówek: `command_id GS receiver_status GS frame_no GS max_frame_no GS data_transformation`
  `[GS direction GS sender]`; puste pola mają wartości domyślne (1, `ALL`, 1, 1, `NDT`), a sam
  `command_id` to poprawny nagłówek (p. s. 7–8). W odpowiedzi drugie pole to status transmisji.
- CRC: CRC-16/ARC (wielomian 0x8005 odbity, start 0, wartość kontrolna `123456789` → `BB3D`),
  cztery znaki hex (p. s. 8). Zakres: od pierwszego znaku nagłówka do ostatniego znaku danych.
- Dane: deskryptor rozkazu, potem pola `GS`, subpola `RS`, elementy `US`; każda część zaczyna się
  jednoznakowym deskryptorem; kolejność pól dowolna, bez powtórzeń (s. 53–54). DP to przecinek (s. 7),
  kwoty zawsze z dwiema cyframi po przecinku (`3,49`, s. 11), ilość do 5 miejsc (s. 9).
- Strona kodowa transmisji: CP852, CP1250 albo MAZOVIA — ustawienie drukarki (s. 51).
- Każdy rozkaz dostaje nowy `command_id` (zalecenie, p. s. 5); odpowiedź ma ten sam id (p. s. 7).

## Statusy transmisji (p. s. 5–9)

| Status | Kiedy | Sterownik |
|---|---|---|
| `SA` | bez błędu; wynik rozkazu w danych | czyta `<error_desc>`: pusty albo `0` = wykonany (s. 23, 54) |
| `SB` `SC` `SE` `SF` `SG` `SH` `SI` `SJ` `SK` `SM` `SN` | błąd ramki lub nagłówka | rozkaz **nie** wykonany — błąd sterownika, nie powtarzać bez poprawki |
| `SL` | „chwilowo nie może zostać przyjęty” | rozkaz nie wykonany; odczekać i wysłać ponownie |
| cisza | zła suma CRC, ramka nie do tej drukarki, ramka pusta (p. s. 5–6, 8) | wynik nieznany — sekcja niżej |

## Rozkazy, których używa sterownik

| Rozkaz | Dane (`\|` = GS, `^` = RS, `~` = US) | Odpowiedź | Błędy | s. |
|---|---|---|---|---|
| możliwość paragonu | `LPC` | `\|B` kod (0 = można) | — | 56 |
| otwarcie paragonu | `LOR` | — | 448 paragon już otwarty | 57 |
| pozycja (jedna lub kilka) | `LIT\|GA`nazwa`^B`stawka A–G`^C`ilość`^D`cena`^E`wartość [`^IA1~C`procent albo `^IA1~B`kwota] | — | 449, 423 stawka nieużywana, 443 cena, 445 ilość, 464 + wartość urządzenia, 437, 435, 710 | 60–64, 22, 55 |
| płatność | `LBP\|KA`nr 1–7`^B`nazwa`^C`kwota [`^D0` reszta] [`^X`rodzaj] | — | 449, 475 przy zamknięciu | 68–69, 32–33 |
| zamknięcie | `LCL\|RA`suma | — | 449, 482 bez pozycji, 465 suma, 475 bilans, 710 | 79 |
| anulowanie | `LCL\|RB` | — | 449 | 79 |
| numer ostatniego paragonu | `SER` | `\|J`numer | — | 84 |
| totalizery A–G | `STR` | `\|KA`kwota`^B`… | — | 85 |
| liczniki dobowe | `SQR\|A1` (paragony), `A2` (anulowane), `A6` (nr raportu) | `\|A`rodzaj`\|B`wartość | — | 164 |
| numer następnego raportu | `RNR` | `\|A`numer | — | 88 |
| stawki | `FTR` | `\|AA23,00^B8,00^…^G=`; `=` zwolniona, `?` nieużywana | — | 102, 11–12 |
| status online | `ySR\|R2`, `ySR\|R3` | `\|SA`n`^B`hex | — | 170, 156–163 |
| ostatni błąd | `YLE` | `\|T`kod [`\|G`informacja] | — | 132–133 |
| raport dobowy | `RRP\|I1\|J1` | — | — | 165, 153 |
| raport miesięczny | `RPP\|E1\|FB`rrmm | — | 503 brak raportów, 507 miesiąc trwa | 166, 152–153 |

Rodzaje płatności online `X` (s. 32–33): 1 gotówka, 2 karta, 4 bon, 5 czek, 6 kredyt, 7 przelew,
8 voucher, 9 mobilna, 10 inna (3 wyłączone z `LBP`). Nazwa inna niż typ drukuje się w nawiasie
za typem (online s. 1–2). Bity `ySR`: zestaw 2 — 68 otwarty paragon, 71 paragon anulowany,
74 ostatnia transakcja zakończona prawidłowo; zestaw 3 — 1 brak papieru, 2 awaria, 5 drukarka
sprawna, 6 bliski koniec papieru (s. 161–163). Liczba szesnastkowa, bit 0 najmłodszy.

## Drukarka online: brak papieru anuluje paragon (online s. 1)

Próba pozycji albo zamknięcia bez papieru **sama anuluje paragon**. Inaczej niż POSNET i Novitus:
po włożeniu papieru nie ma czego dokończyć — paragon trzeba wystawić od nowa. `YLE` podaje
przyczynę anulowania (s. 133), `ySR` zestaw 2 bit 71 = anulowany, bit 68 = 0.

## Zalecana sekwencja paragonu

1. `ySR|R3` → brak papieru (bit 1) albo awaria (bit 2): nie zaczynaj, pokaż komunikat.
2. `ySR|R2` → bit 68 = 1: wisi poprzedni paragon — `LCL|RB`, potem dalej.
3. `SER` → zapamiętaj numer **N**; `FTR` → sprawdź stawki z kartoteki.
4. `LOR`, potem każda pozycja `LIT` (wartość = cena × ilość zaokrąglona do grosza).
5. Płatności `LBP` (suma płatności − reszta = suma paragonu), potem `LCL|RA`suma.
6. Odpowiedź z pustym `<error_desc>` → paragon wydrukowany.

## Wynik nieznany (cisza, zerwane połączenie, zła suma w odpowiedzi)

Nigdy nie wysyłaj paragonu drugi raz, zanim nie ustalisz z odpowiedzi drukarki, czy pierwszy
wyszedł. **Nie powtarzaj `LIT`, `LBP` ani `LCL` z tym samym `command_id`** — dokument mówi, że
protokół „umożliwia retransmisje” (p. s. 5), ale nie, że drukarka rozpozna powtórkę.

1. Połącz się ponownie, nowy `command_id`.
2. `ySR|R2`:
   - bit 68 = 1 → paragon dalej otwarty, nie wyszedł: `LCL|RB` i cały paragon od nowa;
   - bit 68 = 0 → idź dalej.
3. `SER`: numer = **N + 1** i bit 74 = 1 → paragon wyszedł, zapisz sukces, nie powtarzaj.
   Numer = **N** → nie wyszedł (anulowany, np. bit 71 = 1, przyczyna w `YLE`) — wystaw od nowa.
4. Raport dobowy między krokami zmienia numerację (wybór emulatora: od nowa w dobie, niżej) —
   sterownik nie robi raportu w trakcie rozstrzygania. Gdy numer jest inny niż N i N + 1 albo
   drukarka dalej milczy: paragon „do sprawdzenia ręcznie”, bez powtórki.

## Miejsca, w których dokument milczy — wybór emulatora i bezpieczna droga sterownika

| Miejsce | Emulator | Sterownik (bezpieczny przy każdej reakcji) |
|---|---|---|
| zakres CRC przy FS (p. s. 8) | liczy z FS | liczy tak samo; potwierdza na bajtach z macierzy zgodności |
| powtórzony rozkaz z tym samym id (p. s. 5) | wykonuje ponownie | nigdy nie powtarza rozkazu zmieniającego stan; rozstrzyga `ySR` + `SER` |
| kiedy `SL` (p. s. 9) | inne połączenie w trakcie rozkazu | jedno połączenie; po `SL` czeka i ponawia **ten** rozkaz (nie był przyjęty) |
| budowa odpowiedzi ze statusem ≠ SA | pełny nagłówek, puste dane | patrzy tylko na status |
| limit ramek rozkazu `SK` (p. s. 6) | 16 | jeden rozkaz = jedna ramka (wszystkie użyte rozkazy mieszczą się w 956 bajtach) |
| receiver_status (s. 7) | `''`, `ALL`, `FP` | wysyła pusty albo `ALL` |
| zaokrąglenie wartości pozycji i rabatu % | połowa w górę | wysyła rabat kwotowy `B`; przy 464 bierze wartość z `<error_info>` tylko do logu, paragon anuluje |
| pozycja korekcyjna `F0` (s. 61) | nieemulowana (12) | sterownik jej nie używa (anuluje cały paragon) |
| tryb blokowy `LOR\|C1`, pola `Z`/`Y` | nieemulowane | wysyła goły `LOR` |
| brak papieru przy `LOR` i przy `LCL\|RB` | przyjmuje | po każdej odmowie sprawdza `ySR`; nie zakłada, że paragon jest otwarty |
| awaria mechanizmu (712) w paragonie | paragon zostaje | traktuje jak wynik nieznany: `ySR` bit 68 rozstrzyga |
| numer błędu raportu przy otwartym paragonie | 448 | przed raportem `ySR` bit 68 = 0, inaczej `LCL\|RB` |
| powtórzony raport dobowy zerowy | drukuje kolejny | każdą odmowę raportu uznaje za „raport nie wykonany”; przed i po raporcie `RNR` |
| numeracja paragonów po raporcie dobowym (s. 87, 154: para „doba, numer”) | od nowa | porównuje numer tylko w obrębie doby; po raporcie nowy N z `SER` |
| rodzaje raportów `RRP` ≠ 1, `RPP` 2, 5–8 | 502 | używa tylko `RRP\|I1\|J1` i `RPP\|E1\|FB` |
| raport miesięczny za bieżący miesiąc | 507 | wysyła tylko za zamknięty miesiąc; 507/503 = „nie wykonany” |
| sposób kodowania bitów `ySR` | hex wielkimi, pełna szerokość | przyjmuje obie wielkości liter i zera wiodące lub ich brak (p. s. 4) |
| pusty paragon anulowany | nie liczy się jako anulowany | nie wysyła `LCL\|RB` po samym `LOR`, gdy nie musi |
| `<field_subf_el_desc>` dla subpola | deskryptor pola + subpola (`GD`) | traktuje `<error_info>` jako tekst do logu |
| teksty `YER` | własne emulatora | pokazuje kod, tekst tylko pomocniczo |
| port TCP | 9200 (dokument podaje tylko zakres `<eth_ip_port>`, s. 24) | port z konfiguracji drukarki |

## Sprzeczności i różnice wersji

- Spis treści dokumentu głównego numeruje część punktów dwa razy (np. „2.1.1” LPC i LOI) —
  sterownik odwołuje się do rozkazów po deskryptorze, nie po numerze punktu.
- `YSR` (zestawy po 32 bity, s. 45–47) i `ySR` (online, 128/128/32 bity, s. 156–163) mają inne
  numery bitów dla tych samych zdarzeń. Sterownik drukarek online używa wyłącznie `ySR`.
- Pola `LOR`, `LIT`, `LDS` różnią się między modelami (D10/ZETA, SIGMA/MERA+, ONLINE, INFIS,
  s. 57, 60–61, 66) — sterownik używa tylko pól wspólnych z tabeli wyżej.
