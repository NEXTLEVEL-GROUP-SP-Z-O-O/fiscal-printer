# Novitus NoviAPI — rozkazy dla sterownika

Specyfikacja sterownika programu sprzedaży (TrainOne) dla drukarek Novitus w protokole NoviAPI
1.0.4 (REST/JSON po HTTP). Źródło: `specs/noviapi.json` (OpenAPI, poza repozytorium) — w kolumnie
„źródło” nazwa ścieżki, schematu albo przykładu. Modele wg dokumentu: POINT 1.00, HD II Online 3.50,
Deon Online 310, Bono Online 300, INFIS 1.30. Emulator `src/noviapi` zachowuje się tak samo; miejsca
oznaczone w kodzie „wybór” nie są gwarancją zachowania prawdziwej drukarki — sterownik nie może na
nich polegać (sekcja „Dokument milczy”).

## Połączenie i dane

- HTTP (HTTPS po wgraniu certyfikatu), UTF-8, JSON. Port serwera 1 = 8888, kolejne do 8897; jeden
  serwer = jedno stanowisko POS (info.description „Uruchomienie protokołu NoviApi”).
- Każde żądanie poza `GET /api/v1` i `GET /api/v1/token`: nagłówek `Authorization: Bearer <token>`.
- **Kwoty, ceny, ilości i stawki to napisy w złotych z kropką**: `"3.49"`, `"1.5"`, `"23.00"`.
  Liczba JSON zamiast napisu = 400. Kwota: do 9 cyfr i 2 po kropce; ilość do 6 po kropce.
- Sterownik zawsze wysyła `Content-Length` (także `0` przy `PATCH /token`).
- Identyfikator rozkazu: 32 znaki (`created.request.id`). Sterownik zapisuje go trwale **przed** PUT.

## Rozkazy

| Rozkaz | Żądanie | Odpowiedź | Błędy | Źródło |
|---|---|---|---|---|
| test komunikacji | `GET /api/v1` | 200 | — | `CommTest` |
| token | `GET /api/v1/token` | 200 `{token, expiration_date}` (UTC `yyyy-MM-ddThh:mm:ssZ`, 20 min) | 429 kod 2 + `allowed_refresh_date`; **aktualny token skasowany** | `GetToken`, `token-2`, `too_many_token_requests` |
| odświeżenie | `PATCH /api/v1/token`, ostatni token (może być po terminie), ciało puste | 200 nowy token; nie liczy się do limitu 10/h | 401 | `RefreshToken` |
| paragon | `POST /api/v1/receipt` `{receipt:{items, payments?, summary:{total, pay_in, change?}, buyer?:{nip}, system_info?}}` | 201 `{request:{id, status:"STORED"}}` | 400 kod 7 (JSON) / 8 (`errors[]`), 401, 409 kod 11 (raport czeka), 500, 507 | `PostReceipt`, schemat `post` |
| potwierdzenie | `PUT /api/v1/receipt/{id}` | 200 `CONFIRMED` | 401, 403 kod 6 (inny rozkaz potwierdzony — **token skasowany**), 404, 409 | `PutReceipt` |
| status | `GET /api/v1/receipt/{id}?timeout=ms` | 200 `{device:{status, error?}, request:{id, status, jpkid?, error?}}` | 401, 404, 500 | `GetReceipt`, `get-2` |
| usunięcie | `DELETE /api/v1/receipt/{id}` — tylko STORED/QUEUED | 200 `DELETED` | 400 kod 9 | `DeleteReceipt` |
| kolejka | `GET` / `DELETE /api/v1/queue` | `{requests_in_queue}` / `{status:"DELETED"}` — DELETE kasuje **niepotwierdzone** | 401 | `GetQueue`, `DeleteQueue` |
| raport dobowy | `POST /api/v1/daily_report` `{daily_report:{date:"dd/MM/yyyy"}}`, potem PUT/GET jak paragon | GET bez pola `id` | 409 kod 10 — w kolejce są rozkazy | `PostDailyReport`, `post-4`, `get-3` |
| odczyt stanu | `POST /api/v1/status` `{status:{type}}`: `device` (stawki, totalizery), `fiscal_memory`, `protected_memory` (`last_jpkid`) | `request.response.status.<type>` | jak paragon | `post-8`, `get-7` |
| raport miesięczny | `POST /api/v1/direct_io` `{direct_io:{nov_cmd:{base64}}}` z pakietem `#o` protokołu klasycznego (docs/thermal.md, s. 135–136) | DONE | ERROR z kodem protokołu klasycznego | `post-9`, `get-8` |

Pozycja: `{article:{name (1–60), ptu "A"…"G", quantity, price, value = quantity×price, unit?,
discount_markup?:{type: percent_discount|percent_markup|value_discount|value_markup, value, name?}}}`.
Płatności: `cash` `{value}`, `card`/`transfer`/`other`/`credit`/`account`/`cheque`/`coupon`/`mobile`/
`voucher` `{value, name?}`. NIP nabywcy: `buyer.nip` (1–16 znaków). Stany rozkazu: STORED → (PUT) QUEUED
→ PENDING → DONE | ERROR; poza tym UNKNOWN (dokument go nie opisuje). Drukarka wykonuje rozkaz dopiero po PUT.

## Sekwencja paragonu

1. Token: `GET` raz przy starcie; potem `PATCH` przed `expiration_date` albo po 401. `GET` tylko,
   gdy `PATCH` odda 401. Nigdy pętla `GET` (11. w godzinie = 429 i blokada do `allowed_refresh_date`).
2. `GET /api/v1/queue`. Gdy > 0, najpierw rozstrzygnij zapisane id z poprzednich prób (krok 6); obce
   niepotwierdzone usuń `DELETE /api/v1/queue`; gdy dalej > 0, czekaj — coś jest potwierdzone.
3. Migawka: `status device` → totalizery `receipt` każdej stawki (dowód, czy paragon wszedł do pamięci).
4. `POST /api/v1/receipt` z `value`, `total`, `pay_in` policzonymi przez sterownik do grosza.
   Bezpiecznie: `pay_in = total`, suma `payments` = `pay_in`, bez `summary.discount_markup` i `change`.
   Nazwa do 40 znaków, NIP po sprawdzeniu sumy kontrolnej. Zapisz `id`.
5. `PUT /api/v1/receipt/{id}`.
6. `GET /api/v1/receipt/{id}?timeout=1000` w pętli aż do DONE/ERROR/UNKNOWN; `device.status = ERROR`
   (np. 1037 brak papieru) pokazuje operatorowi, ale **nie przerywa** czekania.

## Co się stało → co robi sterownik

| Sytuacja | Sterownik | Dlaczego bezpieczne |
|---|---|---|
| POST: brak odpowiedzi, 500, 401 | `GET /queue`; > 0 → `DELETE /api/v1/queue`; nowy POST | niepotwierdzony rozkaz nigdy się nie drukuje; DELETE kasuje tylko niepotwierdzone |
| POST: 400 | błąd danych, nic nie zapisane — popraw i wyślij nowy | walidacja przed zapisem (tag „Wykonywanie rozkazów”) |
| POST/PUT: 409 kod 11 | czekaj na `daily_report_id` (GET), potem powtórz | raport blokuje kolejkę |
| PUT: brak odpowiedzi, 500 | **nie** PUT, **nie** POST — `GET` id | 500 może przyjść po potwierdzeniu |
| PUT: 401 | odśwież token, `GET` id; PUT tylko przy STORED | nie potwierdzaj drugi raz w ciemno |
| PUT: 403 | nowy token (`GET`), czekaj aż kolejka nie ma potwierdzonych, `GET` id; PUT tylko przy STORED | — |
| GET: STORED | PUT | potwierdzenie nie dotarło |
| GET: QUEUED / PENDING | czekaj (bez limitu z punktu widzenia paragonu; operator może przerwać) | ponowny POST przy PENDING = dwa paragony, gdy drukarka dokończy (np. po włożeniu papieru) |
| GET: DONE | sukces; zapisz `jpkid` | — |
| GET: ERROR | migawka totalizerów bez zmian → pokaż błąd, nowy paragon wolno; zmiana → stop, operator | dokument nie mówi, czy ERROR wyklucza wydruk |
| GET: UNKNOWN, 404 przed DONE | jak ERROR, ale bez automatycznej powtórki | znaczenie nieopisane |
| GET: brak odpowiedzi | ponów GET (status żyje w bazie drukarki) | — |
| restart drukarki | token pusty → `GET /token`; dalej jak wyżej po zapisanym id | — |
| anulowanie koszyka | przed POST nic; po POST, przed PUT → `DELETE` id; po PUT tylko gdy QUEUED → `DELETE` (200 = nie wydrukuje) | DELETE odmawia (400) przy PENDING/DONE |

Raport dobowy: kolejka pusta → POST → PUT → GET do DONE/ERROR. ERROR 36 (drugi zerowy) i 7 (data) to
odmowa bez druku. Raport nie przechodzi w kolejce przed niepotwierdzonymi rozkazami (409 kod 10).

## Dokument milczy albo sobie przeczy (emulator: „wybór”; sterownik: droga obok)

| Miejsce | Wybór emulatora | Droga sterownika |
|---|---|---|
| kody `request.error.code` — tylko przykład 1521 | numery z tabeli protokołu klasycznego (s. 297–300; 1521 ma tam ten sam tekst): 17 ilość, 18 stawka, 19 cena, 20 wartość, 26 płatność, 27 suma, 1004 rabat, 1037 papier, 7 data, 36 zerowy raport; 0 = nieemulowane | kod tylko do komunikatu; decyzja po statusie i migawce |
| brak papieru przy wykonaniu | do wyboru: ERROR 1037 albo PENDING do włożenia papieru | obsłuż oba (tabela wyżej) |
| ERROR po częściowym druku, znaczenie UNKNOWN | ERROR = nic nie wydrukowane; UNKNOWN po restarcie w trakcie | migawka totalizerów |
| restart: los kolejki | baza zostaje, PENDING → UNKNOWN, token pusty | rozstrzygaj po zapisanym id |
| ponowny PUT potwierdzonego id | bez skutku, 200 | PUT tylko przy STORED |
| 401: kod dla „Token expired”/„not found” | 4 jak „Token incorrect” | rozróżniaj po HTTP 401 |
| PATCH bez ciała | 400 | zawsze `Content-Length: 0` |
| 500 na POST/PUT — zapisany? potwierdzony? | do wyboru w awariach (POST nic, PUT potwierdzony) | tabela wyżej |
| `summary.discount_markup` przed/po `total` | total = suma pozycji, do zapłaty = total ± rabat | rabat tylko w pozycji |
| `pay_in` ↔ `payments` ↔ `change`; reszta z karty | suma płatności = pay_in; reszta tylko z gotówki; `change` = pay_in − do zapłaty | pay_in = total, bez change |
| zaokrąglenie rabatu procentowego, `value` „wg protokołu Novitus” | połówka w górę | wysyłaj rabat kwotowy policzony u siebie |
| stawki nieaktywne w `status device` (przykład ma 5 liter) | brak litery = nieaktywna; zwolniona `ZW` | litera nieobecna = nie sprzedawaj |
| `daily_report.date`: opis podaje 3 formaty, wzorzec bez `^` i z kropką | data ≠ zegar drukarki → ERROR 7 | dzisiejsza data `dd/MM/yyyy` w strefie klubu |
| raport miesięczny — w NoviAPI go nie ma | `direct_io` z `#o`; `packet.value` = `""` | DONE = wydrukowany; ERROR = nie |
| tryb błędów protokołu klasycznego w `direct_io` | pakiet bez własnej odpowiedzi | nie polegaj na `packet.value` |
| `jpkid` — które dokumenty, czy kolejne | każdy wydruk (paragon, raporty) +1 | nie wnioskuj z różnicy numerów |
| „numer ostatniego paragonu” | brak; S7 liczy `last_jpkid` | wynik po id rozkazu |
| znaczenie numerów opcji `configuration` | magazyn klucz → wartość | nie używać |
| górna granica `timeout`, pierwszy GET | 30 s; pierwszy GET odpowiada od razu | `timeout` ≤ 1000, pętla |
| nazwa: schemat 60 znaków, protokół klasyczny dla Bono/Deon 40 (s. 92) | 60 | ≤ 40 znaków |
| wpis błędu walidacji: przykład `type : Enum` bez korzenia, `receipt/…` z korzeniem | zawsze od korzenia | `errors[]` tylko do logu |
| wzorzec kwoty dopuszcza `""` i `"."`; element `items` `{}` przechodzi schemat | ERROR przy wykonaniu (19 / 1005) | zawsze pełne kwoty |
| przykład `done` bez `id`, `error` z `id` | `id` zawsze (poza raportem dobowym, gdzie schemat go nie ma) | nie wymagaj `id` w odpowiedzi |
| nieznana ścieżka, `Transfer-Encoding` | 404 jak „Not found”, 411 | tylko ścieżki z tej tabeli, Content-Length |
| czy kolejka jest wspólna dla 10 serwerów | jeden serwer | jedno stanowisko na port |

## Scenariusze S1–S7, których NoviAPI nie ma

NoviAPI wysyła cały dokument (info.description „Ogólne informacje”) — w drukarce nie ma otwartej
transakcji. Dlatego nie ma: S2 anulowania po pozycji z licznikiem anulowanych (anulowanie = `DELETE`
rozkazu STORED/QUEUED, nic się nie drukuje), S4 „w trakcie pozycji” (odpowiednik: zerwanie po POST,
przed PUT), S5 „transakcja zostaje po odmowie” i S6 odmowy pozycji w chwili jej dodania (odmowa
przychodzi jako ERROR całego dokumentu). Brak sumy kontrolnej: S6 „zła suma” = uszkodzony JSON (400
kod 7); „nieznany rozkaz” = nieznana ścieżka (404). Odpowiedniki sprawdza `src/noviapi/noviapi.test.ts`.

## Emulator

`bun start` (port 8888) albo `--noviapi-port N`. Awarie na stronie: brak papieru (dwa tryby), opóźniony
druk, opóźnienie odpowiedzi, zerwanie po POST i po PUT, 500 (POST/PUT/GET), 507, cisza, unieważnienie
tokena, restart. `bun test` porównuje schematy żądań emulatora z `specs/noviapi.json` i sprawdza każdą
odpowiedź schematem odpowiedzi z dokumentu; bez pliku te testy są pominięte z podanym powodem.
Nieemulowane: faktura, wydruk niefiskalny, EFT, grafika, tryb blokady, eDokument, zaliczki, kaucje,
waluty, XML w `direct_io`.
