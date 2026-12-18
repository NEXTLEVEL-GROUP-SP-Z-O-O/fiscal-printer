# Zgodność sterownika Novitus NoviAPI z dokumentacją producenta

Audyt niezależny, 2026-12-17. Kopia repo symulatora w `/private/tmp/fp-noviapi` (runda 1, commit
`1738707`). Przeniesiony do repo w rundzie 2: §3 i §5 mają dopisany stan po rundzie 2 („**R2:**”),
kolumna „Symulator” w §2 opisuje emulator po rundzie 2, a §8 mówi, jak klient referencyjny
`src/noviapi/reference-client.ts` przechodzi scenariusze z §4. Tekst zawiera własny opis, nazwy
ścieżek i schematów oraz numery stron — bez obszernych fragmentów dokumentów producenta.

Reguła: `.ape/_adhoc/emulator/zgodnosc.md` w repo TrainOne. Macierz powstała najpierw z samego
dokumentu `specs/noviapi.json`. Przeczytałem `info.description`, opisy tagów, ścieżek, odpowiedzi,
schematów i przykładów. Dopiero potem porównałem ją z `docs/noviapi.md` i `src/noviapi/*`.

- **Dokument** = Novitus NoviAPI **1.0.4** (OpenAPI 3, `info.version`). Log zmian: tag „Log zmian”.
- **Aktualność.** `https://noviapi.novitus.pl/dist.json` pobrany 2026-12-17 ma SHA-256
  `9515778196aba002…` i jest bajt w bajt równy `specs/noviapi.json`. Nowszej wersji niż 1.0.4 nie
  ma. Wersja angielska (`/en/dist.json`) też ma 1.0.4. Schematy paragonu, statusu i tokena są w niej
  te same. Różni się tylko jednym zdaniem (patrz §2.7, `@NA`).
- Kody błędów wykonania pomocniczo z `novitus-113-online.pdf` (protokół klasyczny 1.13), lista
  błędów s. 297–300. Strona = numer w stopce.
- Miejsce w dokumencie podaję jako ścieżkę w JSON, np. `paths./api/v1/queue.delete` albo
  `components.schemas.request_obj`.
- `x-tagGroups` w dokumencie **nie ma** (klucze główne: `openapi, info, servers, security, tags,
  externalDocs, paths, components`). `servers` = `[{"url": ""}]`, więc adres nie jest podany.

Statusy:

- **ZGODNE** — dokument rozstrzyga, a `docs/noviapi.md` i emulator mówią to samo.
- **ROZBIEŻNE** — dokument przeczy sam sobie, wersje PL i EN się różnią albo `docs/noviapi.md`
  mówi co innego niż dokument.
- **DOKUMENT MILCZY** — dokument tego nie rozstrzyga, więc sterownik nie może na tym polegać.

Przy e-paragonie (§ „e-paragon”) DOKUMENT MILCZY ma dwa rodzaje ustawień symulatora: **wybór domyślny = wariant gorszy** (`edocSendDelaySeconds`
= 30 s przy serwerze bez odpowiedzi, przy osiągalnym najwyżej 2 s) i **awaria na przełączniku, domyślnie wyłączona** (`edocServiceOff`,
`edocServerDown`, `edocBadId`, `edocIdError`); do tego **ustawienie drukarki** (`edocDefaultProtocol`: konfiguracja, której sterownik nie czyta —
S8 i klient referencyjny przechodzą dla obu wartości).

Sterownika NoviAPI w Front Desku jeszcze nie ma: `grep -rliE "noviapi|api/v1/receipt"
apps/frontdesk/lib` daje rc 1 przy pustym stderr, a kontrola pozytywna (`posnet`) trafia. Oceniam
więc specyfikację sterownika z `docs/noviapi.md` i klienta odniesienia `src/noviapi/scenario-client.ts`.
**R2:** wzorem dla sterownika jest teraz `src/noviapi/reference-client.ts`; `scenario-client.ts` służy
już tylko wspólnym scenariuszom emulatora.

## 1. Własny walidator i przykładowy paragon

Napisałem własny walidator JSON Schema w Pythonie (`val.py`, bez zależności i bez kodu repo). Obsługuje
podzbiór słów użytych w dokumencie: `$ref`, `type`, `properties`, `required`, `additionalProperties`,
`anyOf`, `oneOf`, `allOf`, `not`, `if/then`, `enum`, `pattern` (wyszukiwanie jak w ECMA-262, ASCII),
`min/maxLength`, `min/maxItems`, `minimum/maximum`. Wzorzec: `components.schemas.post` (paragon) i
`components.schemas.post-4` (raport dobowy).

Kontrola walidatora: 4 przykłady producenta (`basic_receipt`, `receipt_with_advance_and_container`,
`e_receipt`, `receipt_with_nonfiscal_section`) i przykład `daily_report` dają OK. Osiem celowo złych
żądań daje FAIL z właściwą ścieżką: liczba zamiast napisu, przecinek w cenie, brak `total`, pole
spoza schematu, nazwa 61 znaków, `code` razem z `description`, pusta tablica `payments`, pozycja z
dwoma kluczami.

Mój paragon (gotówka z resztą, rabat kwotowy na pozycji, NIP, numer systemowy):

```json
{"receipt":{"items":[
  {"article":{"name":"Karnet OPEN","ptu":"A","quantity":"1","price":"150.00","value":"150.00"}},
  {"article":{"name":"Woda","ptu":"A","quantity":"2","price":"2.50","value":"5.00","unit":"szt.",
    "discount_markup":{"type":"value_discount","value":"1.00","name":"Rabat"}}}],
 "payments":[{"cash":{"value":"200.00"}}],
 "summary":{"total":"154.00","pay_in":"200.00","change":"46.00"},
 "buyer":{"nip":"1111111111"},
 "system_info":{"cashier_name":"Jan","cash_number":"1","system_number":{"print_as":"text","value":"TO-123"}}}}
```

Wynik walidacji: OK. Warianty `card`, `transfer` i `other` (każdy `pay_in = total = 154.00`, bez
`change`) też dają OK. Własne wyliczenie: `value` = 2 × 2.50 = 5.00; `total` = 150.00 + (5.00 − 1.00)
= 154.00, bo opis `summary_obj.total` mówi, że total „uwzględnia rabaty narzuty do pozycji”.

**Schemat przepuszcza żądania, których drukarka nie wydrukuje** (mój walidator: OK):

| Żądanie | Dlaczego przechodzi | Emulator po PUT |
|---|---|---|
| pozycja `{}` | gałęzie `anyOf` w `items_array_item_obj` nie mają `required` | ERROR 1005 |
| `quantity: ""`, `price: "."` | wzorzec `^\d{0,9}(\.\d{0,2})?$` dopuszcza pusty napis i samą kropkę | ERROR 17 / 19 |
| `ptu: "X"` | schemat sprawdza tylko długość 1; „A do G” jest tylko w opisie | ERROR 18 |
| `total: "999.00"` przy pozycjach 154.00 | równość to tylko opis pola | ERROR 27 |
| rabat `value: "."` | `minLength: 1` i ten sam wzorzec | ERROR 1004 |
| `date: "xx17.12.2026"` w raporcie | wzorzec daty bez `^`, z kropką, choć opis podaje `:`, `/`, `-` | — |

Wniosek: **POST 201 nie znaczy, że paragon się wydrukuje.** Drukarka sprawdza przy POST tylko
schemat (tag „Wykonywanie rozkazów”). Sprawdzenie sum, stawek i ilości przy wykonaniu: DOKUMENT
MILCZY. Sterownik musi sam policzyć i sprawdzić każde pole, zanim pobierze pieniądze.

## 2. Macierz

### 2.1 Transport, token, nagłówki

| Rozkaz / pole | Co mówi dokument | Odpowiedź / błędy | Miejsce | Symulator (moje żądania) | Status |
|---|---|---|---|---|---|
| Protokół | HTTP albo HTTPS. HTTPS wymaga wgrania certyfikatu (`?NAAK`, `@NASCP`) i wyboru w menu. Wybór pokazuje pole „Protokół” w `?NA`. | — | `info.description` „Ograniczenia”, tagi „Certyfikat” i „HTTPS” | tylko HTTP | ZGODNE. Wartość domyślna HTTP/HTTPS: **DOKUMENT MILCZY** |
| Kodowanie | UTF-8; `direct_io` z XML w Windows-1250 | — | „Ograniczenia”, tag „Direct IO” | — | ZGODNE |
| Porty | serwer 1 = 8888 … serwer 10 = 8897, każdy inny, 0..65535 (`@NA`: 1..65535); filtr MAC na serwer | — | „Uruchomienie protokołu NoviApi” | `--noviapi-port` | ZGODNE. Zakres 0 kontra 1: drobna sprzeczność |
| Stanowiska | domyślnie 1, do 10; „Ilość dostępnych stanowisk” | — | j.w. | jeden serwer | ZGODNE. Czy kolejka jest wspólna dla serwerów: **DOKUMENT MILCZY**, choć „Ogólne informacje” sugeruje wspólną („z kilku stanowisk POS do jednej drukarki”) |
| Aktywacja | menu albo `@NA`; zmiana wymaga zerowych totalizerów | — | j.w.; PDF 1.13 s. 84 | — | ZGODNE. EN: `@NA` „0 - NoviApi on, 1 - off” — **ROZBIEŻNE z PL** (PL i PDF: 1 = włączone). Sterownik nie używa `@NA` |
| `GET /api/v1` | bez tokena; 200 = komunikacja | 200, ciało nieopisane | `paths./api/v1.get` | 200, puste | ZGODNE |
| `GET /api/v1/token` | bez tokena; `{token, expiration_date}`; „ważny przez 20 minut”; limit pobrań domyślnie 10/h; ponad limit **kasuje aktualny token** | 200 `token-2`; 429 kod 2 + `allowed_refresh_date` | `paths./api/v1/token.get`, `too_many_token_requests` | 7 udanych + 429 przy 11. pobraniu w godzinie; po 429 GET statusu i PATCH dają 401 | ZGODNE. Czas 20 min i limit 10/h to wartości **domyślne**, zmienne konfiguracją z serwera Novitus — sterownik bierze `expiration_date`, nie stałą |
| `PATCH /api/v1/token` | nagłówek z „ostatnio wygenerowanym” tokenem, także po terminie; ciało wymagane, może być puste; nie liczy się do limitu | 200 `token-2`; 401 | `paths./api/v1/token.patch` (1.0.3) | 200; stary token potem daje 401 „Token incorrect” | ZGODNE. Czy PATCH działa po tokenie **skasowanym** (403, 429, restart): **DOKUMENT MILCZY**. Emulator: 401 |
| Token JWT | HS256; `iss` nr unikatowy, `sub` NoviApi, `exp` UTC, `jti` | — | `components.securitySchemes.bearerAuth` | zgodnie | **ROZBIEŻNE w przykładach**: `exp` raz `2023-06-06T07:38:17Z`, raz `2023-05-30 10:45:47`. Sterownik nie parsuje JWT, bierze `expiration_date` |
| `expiration_date` | UTC `yyyy-MM-ddThh:mm:ssZ`, zegar drukarki | — | `token-2` | zgodnie | ZGODNE. Rozjazd zegara drukarki i POS: DOKUMENT MILCZY, więc odświeżaj także po 401 |
| `Authorization` | `Bearer <token>` przy wszystkim poza `/api/v1` i `GET /token` | 401 `token`: kod, opis `Token expired / not found / incorrect` | tag „Wykonywanie rozkazów”, `components.responses.401` | 401 z opisem | ZGODNE. Kod liczbowy podany tylko dla „Token incorrect” (4) |
| Kilka tokenów na serwer | — | — | — | nowy GET unieważnia poprzedni; R2: token i limit osobno na serwer (drugi POS = `server: 2`) | **DOKUMENT MILCZY** |
| `User-Agent: NoviApi` | jest we wszystkich przykładach cURL i Python, nie ma w C#, Java, Go | — | `x-codeSamples` | nie sprawdza | **DOKUMENT MILCZY**. Wysyłać zawsze — R2: klient wysyła (test na bajtach) |
| `Content-Type` | nieopisany; przykład C# wysyła JSON jako `text/plain` | — | `x-codeSamples` | nie sprawdza | DOKUMENT MILCZY. Wysyłać `application/json` |
| Limity ciała, `Transfer-Encoding` | brak | — | — | 512 KiB, 411 | DOKUMENT MILCZY. Wysyłać `Content-Length` |

### 2.2 Paragon — pola (`components.schemas.post` → `receipt`)

Każdy obiekt ma `additionalProperties: false`. Kwoty, ceny i ilości to **napisy**.

| Pole | Typ, format | Wymagane | Miejsce | Status |
|---|---|---|---|---|
| `receipt.items` | tablica 1..255, element = dokładnie jeden z `article`, `advance`, `advance_return`, `container`, `container_return` | tak | `items_array`, `items_array_item_obj` | ZGODNE. `{}` przechodzi (§1) |
| `article.name` | napis 1..60. Nazwa fiskalna ignoruje wielkość liter, spacje i znaki specjalne. Schodek: po obniżeniu stawki nie wolno jej podwyższyć | tak | `article_obj.name` | ZGODNE. Limit 40 znaków dla Bono/Deon (PDF 1.13 s. 90): **DOKUMENT MILCZY** w NoviAPI; Bono Online 300 i Deon Online 310 są na liście modeli. Część wspólna: ≤ 40 |
| `article.ptu` | napis długości 1; „od A do G” tylko w opisie | tak | `article_obj.ptu` | ZGODNE |
| `article.quantity` | `^\d{0,9}(\.\d{0,6})?$`, „precyzja do 6 miejsc” | tak | `article_obj.quantity` | ZGODNE |
| `article.price` | `^\d{0,9}(\.\d{0,2})?$` | tak | `article_obj.price` | ZGODNE |
| `article.value` | ten sam wzorzec; „równa quantity × price”, zaokrąglenie „opisane w protokole Novitus” | tak | `article_obj.value` | ZGODNE. PDF 1.13 s. 90–93: do grosza, od 0,005 w górę |
| `article.unit` | 1..4 | nie | `article_obj.unit` | ZGODNE |
| `article.discount_markup` | `type` ∈ `percent_discount, percent_markup, value_discount, value_markup`; `value` (≥ 1 znak, wzorzec kwoty); `name` 1..20. Procent 0,01..99,99; rabat kwotowy nie może dać wyniku ujemnego | `type`, `value` | `discount_markup_obj` | ZGODNE. Zaokrąglenie rabatu procentowego: **DOKUMENT MILCZY** — wysyłać rabat kwotowy |
| `article.code` / `description` | wykluczają się (`not required [code, description]`); `description` ≤ 177 (80 mm) / 117 (57 mm) | nie | `article_obj` | ZGODNE |
| `receipt.payments` | 1..16, element = jeden z `cash {value}`, `card`, `cheque`, `coupon`, `other`, `credit`, `account`, `transfer`, `mobile`, `voucher` (`{value, name?}`, nazwa 1..24), `currency` | nie | `payments_array_item_obj` | ZGODNE. Przelew ma własny klucz `transfer`; nie zależy od opcji protokołu jak typ 8 w `$y` |
| bez `payments` | przykład `basic_receipt` nie ma płatności | — | `components.examples.basic_receipt` | **DOKUMENT MILCZY**, co wtedy drukuje forma płatności (emulator: gotówka) |
| `summary.total` | wzorzec kwoty; „wartość wszystkich pozycji … uwzględnia rabaty narzuty do pozycji, zaliczki, kaucje” | tak | `summary_obj.total` | ZGODNE. Czy `total` jest przed, czy po `summary.discount_markup`: **DOKUMENT MILCZY** |
| `summary.pay_in` | „wartość wpłat do paragonu” | tak | `summary_obj.pay_in` | ZGODNE. Związek `pay_in` z sumą `payments`: **DOKUMENT MILCZY** |
| `summary.change` | „wartość reszty w walucie lokalnej” | nie | `summary_obj.change` | ZGODNE. Reszta z karty, `change` ≠ `pay_in − do zapłaty`: **DOKUMENT MILCZY** |
| `summary.discount_markup` | jak w pozycji | nie | `summary_obj` | DOKUMENT MILCZY (podział na stawki). Nie używać |
| `buyer.nip` | napis 1..16, „do wydrukowania na paragonie”; przykład `PL123-123-12-12` | nie | `buyer_obj.nip` | ZGODNE. Format (prefiks, kreski, suma kontrolna) i reakcja na zły NIP (PDF: 1098): **DOKUMENT MILCZY**. Wysyłać 10 cyfr po sprawdzeniu sumy |
| `buyer.e_document` | `transaction_id` 1..100; `protocol` NOVITUS/MF; `print_send_mode` | — | `e_document_obj` | ZGODNE. Od TO-2019 emulowane i obsługiwane przez klienta referencyjnego (§9); bez żądania e-dokumentu odpowiedź `not_printed…` nadal daje „ręcznie” (S15) |
| `system_info` | `cashier_name` 1..32, `cash_number` 1..8, `system_number {print_as text/barcode/qrcode, value 1..512}`, `qr_code {qr_type 0/1, value 1..271}` | nie | `system_info_obj` | ZGODNE |
| `device_control` | `open_drawer`, `feed_after_printout`, `paper_cut none/full/part`, `send_to_activity_monitor` (tylko D21) | nie | `device_control_obj` | ZGODNE |
| `printout_lines` | część niefiskalna | nie | `printout_lines_array` | nie używać |
| paragon biletowy, apteczny | „NoviApi obecnie nie obsługuje” | — | „Ogólne informacje” | ZGODNE |

### 2.3 Cykl rozkazu: POST → PUT → GET → DELETE (każdy rozkaz drukujący)

| Krok | Statusy HTTP i kody `exception.code` z przykładów | Miejsce | Symulator (moje żądania) | Status |
|---|---|---|---|---|
| POST | 201 `{request:{id (32), status:"STORED"}}`; 400 kod 7 `JSON Parse Error` (+`parse_error`) albo 8 `JSON Validation Error` (+`errors[]`, do 10); 401; 409 kod 11 `Waiting for execute daily report` + `daily_report_id`; 500 kod 13; 507 kod 14 `No space in protected memory` | `paths./api/v1/receipt.post`, `components.responses.*` | 201, 400/8 dla liczby i przecinka, 409/11 w trakcie raportu, 507/14 | ZGODNE. Czy przy 500 i 409 rozkaz jest zapisany: **DOKUMENT MILCZY** |
| „Dopiero po PUT” | rozkaz STORED czeka; „dopiero po otrzymaniu takiego potwierdzenia drukarka kolejkuje … i podejmie próbę” | tag „Wykonywanie rozkazów”, „Ogólne informacje” | STORED nigdy nie drukuje sam | ZGODNE — to fundament bezpieczeństwa |
| PUT | 200 `CONFIRMED`; 401; **403 kod 6** „jednocześnie dla konkretnego serwera może być potwierdzony wyłącznie jeden rozkaz … Token has been deleted, download a new one”; 404 kod 1; 409 kod 11; 500 | `paths./api/v1/receipt/{id}.put`, `components.responses.403` | 403 przy drugim PUT, gdy pierwszy PENDING; potem 401 „Token not found” dla GET i PATCH | ZGODNE. 403 dotyczy **każdego** rozkazu, także odczytu stanu. Zmierzone pośrednio: `direct_io` wysłany w czasie wykonania paragonu nie dostał CONFIRMED, następny GET dał 401 „Token not found”, a w kolejce został jego STORED |
| PUT ponowiony | — | — | na DONE: 200 bez skutku | **DOKUMENT MILCZY** (idempotencja). Nie ponawiać w ciemno |
| GET `?timeout=ms` | 200 `{device:{status OK/ERROR, error?}, request:{status, id?, jpkid?, e_document?, error?}}`; 401; 404; 500. Serwer „pamięta ostatni odesłany status aktualnie przetwarzanego rozkazu” i odpowiada przy zmianie albo po czasie | `paths./api/v1/receipt/{id}.get`, `get-2`, `request_obj` | zgodnie | ZGODNE. Górna granica `timeout`: DOKUMENT MILCZY. Przykład `done` nie ma `id`, `error` ma |
| Statusy | `STORED, QUEUED, PENDING, DONE, ERROR, UNKNOWN` | `request_obj.status` | — | **DOKUMENT MILCZY** o znaczeniu QUEUED, PENDING, ERROR i UNKNOWN. Opisany jest tylko STORED. Nie wiadomo, czy ERROR wyklucza wydruk ani kiedy pada UNKNOWN |
| `device.status` | OK/ERROR + `{code, description}` | `device_obj`, `error_dev_obj` | ERROR 1037 przy braku papieru | DOKUMENT MILCZY, co oznacza ERROR (papier, pokrywa, mechanizm?) |
| DELETE `{id}` | „wyłącznie … STORED lub QUEUED”; 200 `DELETED`; 400 kod 9 `Deletion not allowed.`; 404 | `paths./api/v1/receipt/{id}.delete` | PENDING → 400/9, QUEUED → 200 | ZGODNE |
| Retencja | fiskalizacja i zerowanie RAM kasują wszystko; raport dobowy kasuje rozkazy zapisane **przed poprzednim** raportem; raport z menu ostrzega przed niepotwierdzonymi i po wymuszeniu je kasuje; raport pakietem NOVITUS/XML kasuje niepotwierdzone | „Ograniczenia”, tag „Raport dobowy” | STORED po raporcie → 404; R2: raport dobowy z menu i zerowanie kolejki z menu jako akcje | ZGODNE. Co robi z STORED raport z NoviAPI: **DOKUMENT MILCZY** (emulator kasuje). Los kolejki po restarcie zasilania: **DOKUMENT MILCZY** |

### 2.4 Raporty

| Rozkaz | Dokument | Miejsce | Symulator | Status |
|---|---|---|---|---|
| raport dobowy | `{daily_report:{date, system_info?{cashier_name, cash_number}, device_control?{send_to_activity_monitor}}}`. Formaty daty `dd:MM:yyyy`, `dd/MM/yyyy`, `dd-MM-yyyy`. POST 409 kod 10 `Stored requests in queue` — „w kolejce są rozkazy, które muszą zostać wykonane”. GET bez pola `id` (`definitions-request_obj`). Przed raportem upewnij się, że kolejka nie ma rozkazów do wykonania | `paths./api/v1/daily_report`, `post-4`, `get-3`, tag „Raport dobowy” | `17-12-2026` OK; POST przy STORED → 409/10; DONE z `jpkid` | ZGODNE co do kształtu. **ROZBIEŻNE:** wzorzec daty dopuszcza kropkę i dowolny prefiks. **DOKUMENT MILCZY:** czy data musi być równa zegarowi, drugi raport zerowy, czy 409/10 liczy też QUEUED/PENDING |
| raport miesięczny | **w NoviAPI nie ma**; jedyna droga to `direct_io` z pakietem protokołu klasycznego (`#o`, PDF 1.13 s. 135–136) | — | `#o` → DONE, `packet.value = ""` | DOKUMENT MILCZY o wyniku `#o` w `direct_io` (patrz 2.6) |

### 2.5 Odczyt stanu (`POST /api/v1/status`, `type` = `device | fiscal_memory | protected_memory`)

Odczyt też jest rozkazem z kolejki: POST → PUT → GET. Wynik leży w `request.response.status.<type>`.
Schemat GET statusu (`get_definitions-request_obj-4`) **nie ma pola `error`**.

| Odczyt | Pola | Miejsce | Status |
|---|---|---|---|
| `device` | `name`, `version`, `characters_per_line`, `tax_rates[{name, value}]` („dla stawki zwolnionej 'ZW'”), `totals[{tax_rate, receipt, invoice}]` | `status_device_obj`, przykład `device_response` (POINT 1.01: A 23, B 8, C 5, D 1.00, E ZW) | ZGODNE. **DOKUMENT MILCZY:** jak wygląda stawka nieaktywna (przykład pomija F i G), od kiedy liczą się totalizery |
| `fiscal_memory` | `unique_number` (13), `tax_id`, `size`, `max_daily_reports`, `daily_reports_count`, `last_daily_report_date`, `start_fiscal_date` | `fiscal_memory_obj` | ZGODNE. Znacznik **trybu fiskalnego/szkoleniowego: DOKUMENT MILCZY** (błąd 1519 „Urządzenie w trybie niefiskalnym” jest tylko w PDF s. 300) |
| `protected_memory` | `number`, `label`, `last_jpkid` (napis), `size`, `free` | `protected_memory_obj` | ZGODNE. Ile miejsca zajmuje paragon: DOKUMENT MILCZY |
| papier | **brak pola** | — | **DOKUMENT MILCZY**. Jedyny ślad to `device.status`/`error` w odpowiedzi GET |
| licznik paragonów, otwarta transakcja | brak | — | DOKUMENT MILCZY (w NoviAPI nie ma otwartej transakcji) |

### 2.6 `direct_io`, kolejka, konfiguracja, inne

| Rozkaz | Dokument | Miejsce | Symulator | Status |
|---|---|---|---|---|
| `direct_io` | `{direct_io:{nov_cmd:{base64}}}` albo `xml_cmd` (`oneOf`); pakiet „łącznie z sumą kontrolną i znacznikami otwarcia i zamknięcia”; tylko 1 komenda; „zaleca się … sporadycznie”; wynik w `request.response.packet {protocol, value base64}` | `post-9`, `get-8`, przykłady `novitus`, `novitus_response` | `#v` (`1B 50 23 76 1B 5C`, przykład producenta) → `1#R…`; `0;0?l` → ERROR 0 (nieemulowane). R2: `23#s` → `2#X` z polem „Fiskalizacja” (awaria „tryb szkoleniowy” daje 0) | ZGODNE co do kształtu. **DOKUMENT MILCZY:** tryb błędów `#e` w `direct_io`, czy `#Z` wraca w `value`, jak wygląda odmowa (ERROR czy DONE z kodem w pakiecie) |
| `GET /api/v1/queue` | `{requests_in_queue}` = „ilość nieprzetworzonych żądań” | `paths./api/v1/queue.get`, schemat `get` | liczy STORED+QUEUED+PENDING | **DOKUMENT MILCZY**, czy STORED to „nieprzetworzone” i czy liczą się rozkazy innych serwerów |
| `DELETE /api/v1/queue` | opis: „wykasowania **nieprzetworzonych** żądań”; odpowiedź 200: „usunięto **niepotwierdzone** żądania” | `paths./api/v1/queue.delete` | kasuje tylko STORED; R2: oba warianty (`queueDelete`: `unconfirmed` / `unprocessed` = też QUEUED, także cudze) | **ROZBIEŻNE** (opis kontra odpowiedź). R2: sterownik nie używa „Nieprzetworzone” obejmuje QUEUED, czyli rozkazy już potwierdzone, także cudze |
| `configuration` | `program / read_array / read_range / read_all`, klucz liczbowy → napis | `post-7`, `get-6` | magazyn klucz → wartość | DOKUMENT MILCZY o znaczeniu kluczy. Nie używać |
| `invoice`, `nf_printout`, `eft`, `graphic`, `lock` | `lock` tylko INFIS 1.30 | tagi | nieemulowane (404) | poza zakresem |

### 2.7 Modele i wersje

| Temat | Dokument | Miejsce | Status |
|---|---|---|---|
| Modele z NoviAPI | POINT 1.00, HD II Online 3.50, Deon Online 310, Bono Online 300, INFIS 1.30 | `info.description` | ZGODNE z `docs`. Różnice funkcji między modelami poza `lock` (INFIS) i `send_to_activity_monitor` (D21): DOKUMENT MILCZY. Odczyt modelu: `status device` → `name`, `version` (format wersji nieopisany) |
| Wersja dokumentu | 1.0.4 z 10.02.2026; 1.0.2 zmienił `nf_printout`, 1.0.3 — ciało PATCH, 1.0.4 — `lock` | tag „Log zmian” | ZGODNE. Dla paragonu wersje 1.0.1–1.0.4 nic nie zmieniły |
| Wersja PL a EN | schematy paragonu, statusu, tokena i raportu takie same; różnią się nazwy `$ref` w odpowiedziach i zdanie o `@NA` | `/en/dist.json` | ROZBIEŻNE tylko w `@NA` |

## 3. Porównanie z `docs/noviapi.md` i emulatorem

Składnię żądań i odpowiedzi `docs` podaje zgodnie z dokumentem. Emulator odsyła kształty ze schematów
odpowiedzi. `bun test src/noviapi src/core` → 108 pass, 0 fail (811 expect), rc 0. Każde miejsce, w
którym dokument milczy, emulator oznacza w kodzie komentarzem „wybór”. Rozbieżności i braki:

1. **`DELETE /api/v1/queue` opisane jako „kasuje niepotwierdzone”** (tabela rozkazów i krok 2). Dokument
   przeczy sam sobie (§2.6). Emulator kasuje tylko STORED, ale w tym miejscu nie ma komentarza „wybór”.
   Sterownik oparty na tym zdaniu przy innej reakcji drukarki kasuje potwierdzone rozkazy (§4, S8).
   **R2: rozwiązane.** Klient nie wysyła `DELETE /queue`; emulator ma oba warianty z komentarzem „wybór”.
2. **„GET: STORED → PUT” bez warunku, czyje to id** (tabela „Co się stało”, wiersz STORED). Krok 2 każe
   rozstrzygać zapisane id „z poprzednich prób” krokiem 6. Zmierzyłem: stary STORED po PUT drukuje się
   (`jpkid` 9). To jest drugi paragon (§4, S1).
   **R2: rozwiązane.** PUT tylko dla id bieżącej próby; zapisane id poprzednich prób: STORED → `DELETE {id}`.
3. **Brak wiersza „PUT: 404”** i „GET: 500”. Po 409 kod 11 na PUT zalecenie brzmi „powtórz”, a po raporcie
   rozkaz STORED może już nie istnieć.
   **R2: rozwiązane.** PUT 404 i 404 po 409 → „nie wyszedł” tylko, gdy żaden PUT nie dostał 200, 500 ani
   ciszy (`mayBeConfirmed` zapisany przed PUT); inaczej „ręcznie”. GET 500 → ponawiany, potem „ręcznie”.
4. **„ERROR → migawka totalizerów bez zmian → nowy paragon wolno”.** Dokument nie mówi, od kiedy liczą się
   totalizery, a odczyt `status device` sam jest rozkazem z kolejki i może dostać 403. Reguła jest
   bezpieczna tylko przy warunkach z §4, S5.
   **R2: rozwiązane.** Migawka tuż przed POST zapisana z id; porównanie po ERROR dopiero, gdy żaden nasz
   rozkaz nie jest QUEUED/PENDING; zmiana albo brak odczytu → „ręcznie”, bez powtórki.
5. **Brak sprawdzenia stawek po wartości.** `docs` sprawdza tylko, czy litera jest obecna. Litery nadaje
   konfiguracja drukarki (przykład: D = 1.00). Litera A przy stawce 8% daje paragon z błędnym VAT.
   **R2: rozwiązane.** Pozycja niesie wartość stawki; litera z `tax_rates`; brak wartości → odmowa.
6. **Brak sprawdzenia trybu fiskalnego, wolnego miejsca i stanu urządzenia przed pobraniem pieniędzy**
   (§5). **R2: rozwiązane** w `check`: `GET /api/v1`, token, `23#s`, `status device`, POST przed płatnością.
7. **Raport miesięczny: „DONE = wydrukowany”.** Dokument tego nie mówi (§2.6). `docs` sam pisze obok „nie
   polegaj na `packet.value`”. **R2: rozwiązane.** DONE = „przyjęty”, ERROR i reszta = „ręcznie”.
8. **Brak `User-Agent: NoviApi`** w opisie nagłówków (§2.1). **R2: rozwiązane** (docs i klient).
9. **Kolejka i token przy kilku stanowiskach.** `docs` przyjmuje „jedno stanowisko na port”, ale
   `GET/DELETE /queue` może widzieć cudze rozkazy. Nowy `GET /token` z innego klienta na tym samym porcie
   może unieważnić nasz token (emulator tak robi, dokument milczy).
   **R2: rozwiązane** w tym, co zależy od sterownika: kolejki nie używa, odczyty i PUT tylko po kolei,
   401 → PATCH, budżet `GET`; drugi POS w emulatorze (osobny serwer, wspólna kolejka).
10. Drobne: tabela tokenów podaje „20 min” i „10/h” bez słowa „domyślnie” (sekwencja słusznie bierze
    `expiration_date`). Przykład `done` bez `id` jest w `docs` opisany poprawnie. **R2: rozwiązane.**

Sprzeczności emulatora z wyraźnym zapisem dokumentu nie znalazłem. Pozycja `{}`, puste kwoty i
`ptu` spoza A–G przechodzą u niego schemat i padają przy wykonaniu, tak jak pozwala dokument.

## 4. Sekwencja paragonu — każda reakcja dopuszczona przez dokument

Ocena dotyczy sekwencji z `docs/noviapi.md` (kroki 1–6) i tabeli „Co się stało → co robi sterownik”.
Kolumna „Symulator” to moje żądania (`probe.py`, własny klient HTTP).

| # | Reakcja dopuszczona przez dokument | Co zrobi sterownik z `docs` | Drugi paragon / fałszywy sukces? | Symulator |
|---|---|---|---|---|
| S1 | **Stary STORED z poprzedniej próby** (awaria POS po POST, przed PUT; operator wybił sprzedaż od nowa albo ją porzucił) | krok 2 → krok 6 → „GET: STORED → PUT” | **DRUGI PARAGON** albo paragon dla porzuconej sprzedaży. Id spoza bieżącej próby wolno tylko `DELETE {id}` (dozwolone dla STORED), nigdy PUT | stary STORED → PUT 200 → DONE, `jpkid` 9 |
| S2 | **PUT zgubiony** (brak odpowiedzi) | GET id; STORED → PUT; QUEUED/PENDING → czekaj | Bez drugiego paragonu: to ten sam id. PUT tylko w tej samej próbie | zerwanie po PUT → GET DONE; drugi PUT → 200 bez druku |
| S3 | **500 po PUT** (potwierdzony albo nie — milczy) | GET id, bez PUT i POST | bezpieczne | 500 → GET DONE |
| S4 | **POST bez odpowiedzi albo 500** (zapisany albo nie) | `GET /queue` > 0 → `DELETE /queue` → nowy POST | Bez drugiego paragonu, bo STORED bez PUT nie drukuje. Ryzyko z S8. Wyścig: POST w drodze zapisze się **po** `GET /queue = 0` i zostanie sierotą. Sierota zablokuje raport dobowy (409/10), ale nie drukuje | zerwanie po POST → kolejka 1 → DELETE → 0 |
| S5 | **ERROR / UNKNOWN / 404 przed DONE** (czy ERROR drukował — milczy) | migawka totalizerów: bez zmian → błąd, nowy paragon wolno | Bezpieczne tylko wtedy, gdy migawkę zrobiono tuż przed POST, nikt inny nie drukował, nie było raportu i odczyt po ERROR się udał. Każda zmiana totalizerów (także spadek po raporcie) albo nieudany odczyt → „do sprawdzenia ręcznie”, bez automatycznej powtórki. UNKNOWN zawsze ręcznie | ERROR 27/18/17/19/1005/1037 → totalizery bez zmian |
| S6 | **409 kod 11** na POST albo PUT | czekaj na `daily_report_id`, „powtórz” | Bez drugiego paragonu. Po raporcie nasz STORED może zniknąć → PUT 404 → nowy POST (wiersza brak w `docs`). Paragon trafi na nowy dzień | POST w trakcie raportu → 409/11 z id raportu |
| S7 | **403 kod 6** (inny rozkaz tego serwera potwierdzony) | nowy `GET /token`, czekaj, GET id, PUT tylko przy STORED | Bez drugiego paragonu. **Każde 403 kasuje token** i zużywa jedno z 10 pobrań na godzinę. 403 łapie też odczyt `status`/`direct_io` w czasie druku. Sterownik musi mieć najwyżej jeden potwierdzony rozkaz na raz, łącznie z odczytami | 403 → GET i PATCH 401 „Token not found” |
| S8 | **`DELETE /queue` kasuje „nieprzetworzone”**, czyli także QUEUED (dokument sprzeczny), w tym cudze | krok 2 i wiersz „POST: brak odpowiedzi” | Rozkaz już potwierdzony (zapłacony u drugiego POS albo nasz poprzedni) **znika bez druku**. Właściciel dostaje 404 → ręcznie. To brak paragonu za zapłaconą sprzedaż, nie dubel. Bezpiecznie: `DELETE {id}` dla własnych zapisanych id; `DELETE /queue` tylko przy jednym stanowisku i tylko gdy żaden znany rozkaz nie jest QUEUED/PENDING | emulator kasuje tylko STORED |
| S9 | **Token wygasł w połowie** | 401 → PATCH → dalej GET | Bezpieczne. PATCH działa po terminie (dokument) | 401 „Token expired” → PATCH 200 → GET STORED |
| S10 | **429** (limit pobrań; aktualny token skasowany) | „nigdy pętla GET” | Rozkaz PENDING nie da się odczytać do `allowed_refresh_date` (do godziny), a PATCH nie działa. Nie ma dubla, jeśli sterownik w tym czasie nie ponawia i nie oznacza sprzedaży jako nieudanej. Przed pobraniem pieniędzy: mieć ważny token | 11. GET → 429; GET statusu i PATCH → 401 |
| S11 | **Restart drukarki w PENDING** (los kolejki milczy) | token pusty → GET token → GET id | UNKNOWN → ręcznie (S5). Jeśli realna drukarka po restarcie **dokończy** rozkaz, ponowiony paragon byłby drugim. Dlatego UNKNOWN nigdy nie daje automatycznej powtórki | PENDING → UNKNOWN, nic nie wydrukowane |
| S12 | **PENDING bez papieru** albo **ERROR 1037** (dokument milczy, które) | czekaj bez limitu; `device.status = ERROR` tylko pokazuje | Bezpieczne: DELETE odmawia przy PENDING, a ponowny POST nie pada. Operator nie może „anulować” paragonu PENDING. Pieniądze już są pobrane, więc paragon wyjdzie po włożeniu papieru | wait: PENDING, DELETE 400/9, po papierze DONE; error: ERROR 1037 |
| S13 | **507** | brak w tabeli `docs` | Odmowa przed zapisem, bez druku. Wykrywalne przed pieniędzmi, jeśli POST idzie **przed** płatnością (§5) | 507/14 |
| S14 | **Drugi POS** na innym porcie, kolejka wspólna (milczy) | `GET /queue` > 0 → czekaj | Bez dubla. Zator: krok 2 czeka, dopóki drugi POS drukuje. Cudzy STORED kasuje S8. Migawka S5 widzi cudzy paragon → ręcznie (bezpiecznie, ale uciążliwie) | jeden serwer w emulatorze |
| S15 | **DONE bez wydruku** (`e_document.status = not_printed_and_sent`) | sukces | Fałszywy sukces papierowy tylko przy eParagonie; sterownik go nie wysyła. Sukces = DONE i brak `e_document` albo `e_document.status` z `printed` | — |

### Bezpieczna droga

1. **POST przed pobraniem pieniędzy, PUT po.** STORED nie drukuje bez PUT, a POST wyłapuje 400, 401,
   409, 507 i 500 bez skutku. Po nieudanej płatności → `DELETE {id}`. Po udanej → PUT w tej samej próbie.
2. **Id ma właściciela i próbę.** Zapisz `id` razem z identyfikatorem sprzedaży i numerem próby, zanim
   wyślesz PUT. PUT wolno tylko dla id bieżącej próby. Każde inne zapisane id w stanie STORED → `DELETE
   {id}`. QUEUED/PENDING/DONE/ERROR/UNKNOWN → rozstrzygnij, nie potwierdzaj.
3. **Jeden potwierdzony rozkaz naraz na serwer**, łącznie z `status` i `direct_io`. Migawkę totalizerów
   rób przed POST paragonu, nie w trakcie jego wykonania.
4. **Token:** `GET` raz, potem PATCH. Licz pobrania. Po 403, 429 i restarcie pokaż operatorowi stan „czekam
   na drukarkę” i nie oznaczaj sprzedaży jako nieudanej.
5. **Wynik:** DONE = sukces. ERROR z niezmienionymi totalizerami (odczyt po ERROR udany) = nie wydrukowano.
   Wszystko inne (UNKNOWN, 404 po PUT, zmienione totalizery, brak odczytu) = „do sprawdzenia ręcznie”,
   bez automatycznej powtórki.
6. **`DELETE /queue` tylko przy jednym stanowisku** i tylko gdy żaden znany rozkaz nie jest QUEUED ani
   PENDING. Najlepiej wcale: własne id kasuj pojedynczo.
7. **Kwoty liczy sterownik:** `value` = ilość × cena, do grosza od 0,005 w górę. `total` = suma `value` po
   rabatach pozycji. `pay_in` = `total` = suma `payments`. Bez `change` i bez `summary.discount_markup`.
   Rabat tylko kwotowy, w pozycji. Kwoty zawsze z cyfrą przed kropką i dwiema po kropce. Nazwa ≤ 40 znaków,
   `ptu` z odczytu.

## 5. Ustawienia, które blokują druk — co sterownik wykryje odczytem przed pobraniem pieniędzy

| Przeszkoda | Odczyt przed pieniędzmi | Wykrywalne? |
|---|---|---|
| NoviAPI wyłączone, zły port, filtr MAC, HTTP kontra HTTPS | `GET /api/v1` → 200 | **tak** |
| limit tokenów, token skasowany | ważny token (PATCH 200) przed sprzedażą | **tak** |
| stawka nieaktywna albo **litera o innej wartości** | `status device` → `tax_rates`; litera wybrana **po wartości** (np. `23.00`), zwolniona `ZW`; inna wartość albo brak → odmowa | **tak** — R2: klient mapuje po wartości |
| brak miejsca w pamięci chronionej | POST przed płatnością (507); `status protected_memory.free` tylko orientacyjnie | **tak** przez POST |
| raport dobowy w kolejce | POST przed płatnością (409/11) | **tak** przez POST |
| błąd danych w schemacie | POST przed płatnością (400/8) | **tak** |
| błąd danych poza schematem (`{}`, pusta kwota, zła suma, zły NIP, ptu spoza A–G) | żaden odczyt — wychodzi jako ERROR po PUT | **tylko** przez własne sprawdzenie w sterowniku (§4, pkt 7) |
| tryb szkoleniowy / niefiskalny (1519) | NoviAPI nie ma pola. Pośrednio: `direct_io` z `23#s` (pole „Fiskalizacja” s. 14–15, znaczenie 0/1 s. 19) | **DOKUMENT MILCZY** o wyniku `23#s` w `direct_io`. R2: `packet_obj.value` to „rezultat wykonania” w base64, a przykład `novitus_response` oddaje pakiet `1#R…` na `#v` — więc odpowiedź da się odczytać. Klient wysyła `23#s` przy każdym `check`; 0 albo odpowiedź nieczytelna → odmowa. Uwaga: Tryb 23 jest opisany dla drukarki z 7 stawkami (s. 14). Sprawdzić na urządzeniu przy wdrożeniu |
| brak raportu dobowego z poprzedniego dnia (1520) | `fiscal_memory.last_daily_report_date` i `totals` dają tylko poszlakę | **DOKUMENT MILCZY**. Bezpiecznie: raport dobowy przy zamknięciu dnia |
| brak papieru, pokrywa, mechanizm | GET dowolnego id niesie `device.status`; świeży `status device` przed sprzedażą pokaże ERROR | **częściowo**: brak pola papieru, znaczenie ERROR milczy |
| nazwa > 40 znaków na Bono/Deon | `status device.name` | **tak** przy limicie 40 — R2: klient zawsze ≤ 40 (s. 92) |
| eParagon domyślnie w konfiguracji | — | sterownik nie wysyła `e_document`, sprawdza `e_document` w DONE |

## 6. Komendy

- `curl https://noviapi.novitus.pl/dist.json` → 200, 479932 B, SHA-256 równy `specs/noviapi.json`;
  `/en/dist.json` → 1.0.4.
- `python3 -I val.py noviapi.json '#/components/schemas/post' …` → 5 moich paragonów OK, 4 przykłady
  producenta OK, 8 złych FAIL, 6 luk schematu OK (§1).
- `bun test src/noviapi src/core` → 108 pass, 0 fail, rc 0.
- `bun run src/main.ts --only noviapi --noviapi-port 0 --web 0` → emulator na `127.0.0.1:49839`;
  `probe.py` (własny klient) → wyniki w §4. Emulator zatrzymany po PID.
- `pdftotext -layout novitus-113-online.pdf` → kody 1037 (s. 299), 1519, 1520, 1521, 1528 (s. 300), `@NA` s. 84.

## 7. Werdykt

**Pewne z dokumentu:** kształt paragonu i jego pól, napisy zamiast liczb, POST → STORED → PUT jako
warunek druku, statusy HTTP i kody wyjątków z przykładów, 403 kasujące token, PATCH po terminie, DELETE
tylko STORED/QUEUED, kształt raportu dobowego i odczytów stanu, `direct_io` z `#v`.

**Dokument tego nie rozstrzyga (sterownik nie może na tym polegać):** znaczenie QUEUED, PENDING, ERROR i
UNKNOWN; czy ERROR wyklucza wydruk; los kolejki po restarcie; zapis rozkazu przy 500 i 409;
idempotencja PUT; zakres `DELETE /queue` (sprzeczność) i licznika kolejki; wspólna kolejka serwerów;
`total` kontra rabat całego paragonu; `pay_in` kontra `payments` i `change`; postać stawki nieaktywnej;
tryb fiskalny i papier w odczytach; data raportu dobowego; wynik `#o` w `direct_io`; limit nazwy 40
znaków; domyślny HTTP/HTTPS.

**Sterownik według `docs/noviapi.md`** w typowym przebiegu nie drukuje drugiego paragonu. Ma jednak
lukę S1: stary STORED z poprzedniej próby zostaje potwierdzony i drukuje się drugi raz. Do tego S8
(`DELETE /queue` oparte na sprzecznym zdaniu), brak mapowania stawek po wartości i brak odczytów przed
pobraniem pieniędzy (§5). Bezpieczna droga dla każdej z nich jest w §4 i §5.

Da się napisać sterownik, który drukuje poprawnie albo odmawia przed pobraniem pieniędzy, z dwoma
wyjątkami. Tryb niefiskalny trzeba potwierdzić na urządzeniu. Papier i mechanizm mogą odmówić już po
płatności — wtedy rozkaz czeka w PENDING albo kończy się ERROR, a rozstrzyga S5.

## 8. Runda 2 — klient referencyjny wobec scenariuszy z §4

`src/noviapi/reference-client.ts`, testy `src/noviapi/reference-client.test.ts` (prawdziwe gniazdo
emulatora, sonda mutacyjna: 16 mutacji, każda zabita). Żaden scenariusz nie daje drugiego paragonu ani
„wyszedł” bez DONE.

| # | Klient | Wynik w teście |
|---|---|---|
| S1 | zapisane id spoza bieżącej próby: STORED → `DELETE {id}`, nigdy PUT | poprzednia sprzedaż „nie wyszedł”, nowa drukuje raz; poprzednia potwierdzona → „wyszedł”, bez PUT |
| S2 | PUT bez odpowiedzi → GET tego id | „wyszedł”, jeden paragon |
| S3 | 500 po PUT → GET, bez drugiego PUT | „wyszedł”, jeden PUT |
| S4 | POST bez odpowiedzi / 500 → odmowa w `check` (przed płatnością) | sierota STORED nie drukuje się |
| S5 | ERROR + totalizery równe migawce → „nie wyszedł”; UNKNOWN, 404 po PUT, zmienione totalizery → „ręcznie” | ERROR 1037, restart w PENDING, zerowanie kolejki z menu, drugi POS |
| S6 | 409 kod 11 na POST → odmowa; na PUT → czekanie na raport, potem GET: STORED → PUT, 404 bez potwierdzenia → „nie wyszedł” | raport drugiego POS i raport z menu |
| S7 | 403 → nowy token, GET; STORED → „nie wyszedł”, bez kolejnego PUT | jeden PUT po 403, rozkaz usunięty przy następnym `check` |
| S8 | `DELETE /queue` nieużywane; cudzy `DELETE /queue` kasujący QUEUED → 404 po PUT → „ręcznie” | wariant `unprocessed` |
| S9 | 401 → PATCH (po terminie), bez GET | „wyszedł”, jeden GET tokenu |
| S10 | 429 → do `allowed_refresh_date` żadnego GET; budżet GET; bez tokenu przed PUT → „ręcznie”, odczyt odłożony | odmowa w `check`; po płatności PUT bez potwierdzenia, potem STORED → DELETE |
| S11 | UNKNOWN → „ręcznie”, bez powtórki | zero paragonów, jeden POST |
| S12 | PENDING do limitu → „ręcznie” z komunikatem o papierze, id zostaje; `resolvePending` po włożeniu papieru → „wyszedł”; następny `check` odmawia, dopóki poprzedni w toku | bez odczytu stanu w czasie PENDING (zero 403) |
| S13 | 507 na POST → odmowa w `check` | nic nie zapisane |
| S14 | drugi POS: osobny serwer, wspólna kolejka; cudzy paragon zmienia totalizery → ERROR „ręcznie” | wariant w emulatorze |
| S15 | DONE z `e_document` spoza `printed…` → „ręcznie” | atrapa odpowiedzi |

Raport miesięczny `#o`: DONE → „przyjęty”, ERROR → „ręcznie”. Bajty `23#s` (`G1AyMyNzG1w=`) i `#o`
(suma `B7` dla 11/2026) oraz nagłówki HTTP są w teście jako literały policzone poza repo.

Zostaje do potwierdzenia na urządzeniu (dokument nie rozstrzyga): odpowiedź `23#s` w `direct_io`,
zachowanie przy mniej niż 7 stawkach, czy raport dobowy z NoviAPI kasuje STORED, los kolejki po
restarcie zasilania.

## 9. E-dokument (`buyer.e_document`) — macierz funkcja → miejsce w dokumencie → stan symulatora

Dopisane w zleceniu TO-2019. Źródło: `specs/noviapi.json` (własne opisy, bez cytatów): `e_document_obj`, `definitions-e_document_obj`,
przykłady `e_receipt` (żądanie) i `done` (odpowiedź); kody 1504 i 1521–1526 z tabeli błędów protokołu klasycznego (novitus-113-online.pdf
s. 299–300, `@EPAR` s. 58–62, tryby przy zamknięciu `@e` s. 116) — to kontekst, nie część NoviAPI. Testy: `src/noviapi/edoc.test.ts`,
`src/noviapi/reference-client.test.ts` (sekcja e-paragon), scenariusze wspólne S8.

| Funkcja | Pole / miejsce | Symulator | Status |
|---|---|---|---|
| identyfikator klienta | `buyer.e_document.transaction_id` 1..100 znaków, wymagane | brak → 400, 101 znaków → 400 | ZGODNE |
| protokół | `protocol` NOVITUS / MF; brak pola = domyślny protokół z konfiguracji drukarki | inna wartość → 400; efektywny protokół = pole albo `edocDefaultProtocol` (domyślnie NOVITUS, do przestawienia na MF); przy MF nie-liczba → ERROR 1522 | ZGODNE (pole i reguła „brak = konfiguracja”); wartość konfiguracji drukarki i 1522 w NoviAPI — DOKUMENT MILCZY (kod z tabeli klasycznej). **Wymóg dla sterownika:** wysyłać `protocol` jawnie w każdym e-paragonie — bez pola drukarka skonfigurowana na MF odrzuca ID z liter błędem 1522, a konfiguracji sterownik nie odczyta. Klient referencyjny i S8 wysyłają `protocol` zawsze i przechodzą dla `edocDefaultProtocol` NOVITUS oraz MF |
| błędy 1521 / 1523 | długość / suma kontrolna ID transakcji | **awaria na przełączniku, domyślnie wyłączona:** `edocIdError` (rozkaz kończy się ERROR, nic się nie drukuje) | DOKUMENT MILCZY (kody są w przykładzie `error` i w tabeli klasycznej, bez warunku) |
| czas oczekiwania na serwer | odpowiedź `?EPAR`: maksimum 30 s (s. 63–64); programowanie `@EPAR` (s. 62) maksimum nie podaje | **wybór domyślny = wariant gorszy:** `edocSendDelaySeconds` = 30 s — rozkaz z e-dokumentem w `PENDING` przy serwerze bez odpowiedzi, przy osiągalnym najwyżej 2 s, wyłączona usługa 0 | DOKUMENT MILCZY dla NoviAPI (czas z protokołu klasycznego; czas przy serwerze osiągalnym to wybór) |
| tryb wysyłki | `print_send_mode`: `print_no_send`, `no_print_send_later`, `print_send_later`, `always_print_and_send_later` | tabela w `docs/noviapi.md` | nazwy ZGODNE; ich skutki DOKUMENT MILCZY |
| wynik w odpowiedzi | `request.e_document {code, status}` w GET przy DONE | zgodne ze schematem `get-2`; `code` 0 przy sukcesie (przykład `done`), 1 przy awarii (wybór) | status `not_printed_and_sent`+0 ZGODNE; reszta DOKUMENT MILCZY |
| sześć statusów | `printed`, `printed_and_sent`, `printed_and_added_to_db`, `printed_and_invalid_kid`, `not_printed_and_sent`, `not_printed_and_added_to_db` | wszystkie osiągalne awariami | nazwy ZGODNE |
| usługa wyłączona | brak odczytu stanu w NoviAPI | ERROR 1504, nic nie powstaje (wybór; kod z tabeli klasycznej) | DOKUMENT MILCZY |
| serwer nieosiągalny / zły identyfikator | przełączniki strony | statusy `printed…`, `…added_to_db`, `…invalid_kid` | DOKUMENT MILCZY (mapowanie) |
| wysyłka z kolejki później | przełącznik „ponów teraz” | wpis na taśmie się aktualizuje, status GET nie; odrzucenie ID po fakcie przy `no_print_send_later` — papier nie wychodzi | DOKUMENT MILCZY (także co z paragonem odrzuconym po fakcie) |
| zerwanie po PUT | istniejąca awaria `dropAfterPut` | e-dokument wykonany raz; odczyt po powrocie zwraca status | — |
| `transaction_id` w innych schematach | paragon/faktura 100, wydruk (`post-3`) 16 | stosowane 100 przy paragonie | ROZBIEŻNE w dokumencie |

Klient referencyjny: `Receipt.eDocument`; wynik `Outcome.eDocument {status, paper, delivery}`; sprzeczność z trybem, brak `e_document`
w odpowiedzi i nieznany status → „ręcznie”. Nieobsługiwane: konfiguracja usługi e-paragonu w drukarce.
