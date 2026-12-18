# Novitus NoviAPI — rozkazy dla sterownika

Specyfikacja sterownika programu sprzedaży (TrainOne) dla drukarek Novitus w protokole NoviAPI
1.0.4 (REST/JSON po HTTP). Źródło: `specs/noviapi.json` (OpenAPI, poza repozytorium) — w kolumnie
„źródło” nazwa ścieżki, schematu albo przykładu; „s.” to strona protokołu klasycznego
`novitus-113-online.pdf` (pakiety `direct_io`). Modele wg dokumentu: POINT 1.00, HD II Online 3.50,
Deon Online 310, Bono Online 300, INFIS 1.30. Wzorem 1:1 dla sterownika Dart jest klient
referencyjny `src/noviapi/reference-client.ts`; macierz zgodności: `docs/zgodnosc-noviapi.md`.
Miejsca oznaczone w emulatorze „wybór” nie są gwarancją zachowania prawdziwej drukarki.

## Połączenie i dane

- HTTP (HTTPS po wgraniu certyfikatu), UTF-8, JSON. Port serwera 1 = 8888, kolejne do 8897; jeden
  serwer = jedno stanowisko POS (info.description „Uruchomienie protokołu NoviApi”).
- Nagłówki: `User-Agent: NoviApi` (przykłady cURL i Python), `Content-Type: application/json`,
  `Content-Length` przy każdym ciele (także `0` przy `PATCH /token`), `Authorization: Bearer <token>`
  wszędzie poza `GET /api/v1` i `GET /api/v1/token`.
- **Kwoty, ceny, ilości i stawki to napisy z kropką**: `"3.49"`, `"1.5"`, `"23.00"`. Liczba JSON
  zamiast napisu = 400. Sterownik wysyła kwoty zawsze z cyfrą przed kropką i dwiema po niej.
- Id rozkazu: 32 znaki (`created.request.id`), zapisane trwale razem z id sprzedaży.

## Rozkazy

| Rozkaz | Żądanie | Odpowiedź | Błędy | Źródło |
|---|---|---|---|---|
| test komunikacji | `GET /api/v1` | 200 | — | `CommTest` |
| token | `GET /api/v1/token` | 200 `{token, expiration_date}` (UTC, domyślnie 20 min) | 429 kod 2 + `allowed_refresh_date`; **aktualny token skasowany** | `token-2`, `too_many_token_requests` |
| odświeżenie | `PATCH /api/v1/token`, ostatni token (może być po terminie), ciało puste | 200 nowy token; nie liczy się do limitu (domyślnie 10/h) | 401 | `RefreshToken` |
| paragon | `POST /api/v1/receipt` `{receipt:{items, payments, summary:{total, pay_in}, buyer?:{nip}}}` | 201 `{request:{id, status:"STORED"}}` | 400 kod 7/8, 401, 409 kod 11, 500, 507 kod 14 | schemat `post` |
| potwierdzenie | `PUT /api/v1/receipt/{id}` | 200 `CONFIRMED` | 401, 403 kod 6 (**token skasowany**), 404, 409 kod 11 + `daily_report_id`, 500 | `PutReceipt` |
| stan | `GET /api/v1/receipt/{id}?timeout=ms` | 200 `{device:{status, error?}, request:{status, id?, jpkid?, e_document?, error?}}` (`e_document` tylko przy DONE paragonu z `buyer.e_document`, patrz „E-dokument”) | 401, 404, 500 | `get-2` |
| usunięcie | `DELETE /api/v1/receipt/{id}` — tylko STORED/QUEUED | 200 `DELETED` | 400 kod 9, 404 | `DeleteReceipt` |
| odczyt stanu | `POST /api/v1/status` `{status:{type:"device"}}` → PUT → GET | `request.response.status.device`: `tax_rates`, `totals`, `name` | jak paragon | `post-8`, `get-7` |
| tryb fiskalny | `POST /api/v1/direct_io` z `nov_cmd.base64` = `G1AyMyNzG1w=` (`ESC P 23#s ESC \`, s. 13) | `packet.value` = `ESC P 2#X <błąd>;<fiskalizacja>;…<suma> ESC \` (s. 14–15; 0 szkoleniowy, 1 fiskalny — s. 19) | jak paragon | `post-9`, `packet_obj`, przykład `novitus_response` |
| raport miesięczny | `direct_io` z `#o` rodzaj 6 (s. 135), np. 11/2026: `G1AyNjsxMTsxOzI2OzExOzMwOzYjbw0NQjcbXA==` | DONE = **przyjęty** (nie „wydrukowany”) | ERROR → do sprawdzenia | `get-8` |
| raport dobowy | `POST /api/v1/daily_report` `{daily_report:{date:"dd/MM/yyyy"}}` → PUT → GET | GET bez `id` | 409 kod 10 — w kolejce są rozkazy | `post-4`, `get-3` |
| kolejka | `GET`/`DELETE /api/v1/queue` | — | — | **sterownik nie używa**: opis DELETE („nieprzetworzone”) przeczy odpowiedzi („niepotwierdzone”) |

Pozycja: `{article:{name, ptu, quantity, price, value, discount_markup?:{type:"value_discount", value}}}`.
Płatności: klucze `cash` `{value}` oraz `card`, `transfer`, `other`, `credit`, `account`, `cheque`,
`coupon`, `mobile`, `voucher` `{value, name?}` (nazwa 1–24). NIP nabywcy: `buyer.nip`. Stany rozkazu:
STORED → (PUT) QUEUED → PENDING → DONE | ERROR; poza tym UNKNOWN. Drukuje dopiero rozkaz po PUT.

## Klient referencyjny — trzy kroki

Magazyn zapisanych id (`IdStore`: `list`, `save`, `remove`) jest wstrzykiwany — w Dart plik albo baza,
który przeżywa restart POS. Wpis: `{id, saleId, mayBeConfirmed, before}`; `mayBeConfirmed` zapisany
**przed** wysłaniem PUT, cofnięty po odmowie z odpowiedzią (401/403/404/409); `before` = totalizery.

1. **`check(saleId, receipt)` — przed pobraniem pieniędzy.**
   1. Rozstrzyga każde zapisane id z poprzednich prób: STORED → `DELETE {id}` (nigdy PUT); inny stan →
      wynik tamtej sprzedaży (zwracany w `previous`). Gdy coś zostaje w toku — odmowa.
   2. `GET /api/v1` → 200; token (`PATCH`, `GET` tylko w budżecie); `23#s` → tryb fiskalny;
      `status device` → `device.status = OK`, stawki i totalizery (odczyt tuż przed POST).
   3. Własna walidacja i wyliczenie kwot (niżej), potem `POST /api/v1/receipt` → id do magazynu.
      Odmowa POST (400, 409, 507, 500, cisza) = odmowa przed płatnością. Rozkaz STORED bez PUT się
      nie drukuje („Ogólne informacje”), więc sierota po zgubionej odpowiedzi jest bezpieczna.
2. **Płatność.** Nieudana → `cancel(saleId)` = `DELETE {id}` (inaczej usunie go następny `check`).
3. **`print(saleId)` — po płatności.** PUT wyłącznie dla id **tej** próby i wyłącznie przy STORED,
   potem `GET ?timeout` aż do stanu końcowego albo limitu sterownika; wynik według tabeli niżej.

`resolvePending()` rozstrzyga magazyn bez nowej sprzedaży (start sterownika, odłożony odczyt).
Metody idą po kolei: najwyżej jeden potwierdzony rozkaz naraz, **łącznie z odczytami stanu** —
odczyt wysłany w czasie wykonania paragonu dostaje 403, a 403 kasuje token.

**Walidacja przed POST** (sterownik liczy sam, bo schemat przepuszcza `{}`, `""`, `"."`, `ptu` spoza
A–G i złą sumę, a drukarka odrzuca je dopiero przy wykonaniu): 1–255 pozycji; nazwa 1–40 znaków
drukowalnych (Bono Online 1.10 i Deon Online 1.40 — s. 92); stawka podana **wartością** (`23.00`,
`ZW`) i zamieniona na literę z `tax_rates` — brak wartości = odmowa; ilość dodatnia,
`^\d{1,9}(\.\d{1,6})?$`; `value` = ilość × cena do grosza, połówka w górę (s. 93, 284, 288); rabat tylko kwotowy
w pozycji, mniejszy od wartości; `total` = suma po rabatach; `pay_in` = `total` = suma płatności
(1–16); bez `change` i `summary.discount_markup`; NIP = 10 cyfr z poprawną sumą kontrolną.

**Token**: `GET` raz, potem `PATCH` przed `expiration_date` i po każdym 401. Budżet `GET`: 10 na
godzinę (wartość domyślna — może być mniejsza). 429 → do `allowed_refresh_date` żadnego `GET`;
sprzedaż w tym czasie: odmowa w `check`, po płatności wynik „ręcznie”, nigdy nowy paragon.

## Co się stało → co robi sterownik

| Sytuacja | Sterownik | Wynik |
|---|---|---|
| GET: DONE (bez `e_document` albo `printed…`) | zapisz `jpkid` | **wyszedł** — sukces papierowy |
| GET: DONE z `e_document` `not_printed…`, a sterownik **nie** żądał e-dokumentu | — | ręcznie (odpowiedź niezgodna z żądaniem; S15) |
| GET: DONE, sterownik żądał `buyer.e_document` | status z `e_document` → tabela „E-dokument” niżej | wyszedł z `eDocument {status, paper, delivery}` albo ręcznie |
| GET: ERROR | `status device`: totalizery = `before` | nie wyszedł; inne albo brak odczytu → ręcznie |
| GET: UNKNOWN | — | ręcznie, bez powtórki (np. restart w PENDING) |
| GET: 404 po PUT, który mógł dojść | — | ręcznie (zerowanie kolejki, `DELETE /queue` innego POS) |
| GET: QUEUED/PENDING do limitu | id zostaje w magazynie | ręcznie z komunikatem o papierze; `resolvePending` może dać DONE |
| GET: brak odpowiedzi, 500 | ponawiaj GET do limitu | ręcznie, id zostaje |
| PUT: brak odpowiedzi, 500 | **nie** PUT, **nie** POST — GET tego id | wg stanu (STORED → PUT, najwyżej 3) |
| PUT: 401 | odśwież token, ten sam PUT raz | wg GET |
| PUT: 403 kod 6 | nowy token (budżet), GET | STORED → nie wyszedł (usunie go następny `check`) |
| PUT: 404 (żaden PUT nie dostał 200/500/ciszy) | — | nie wyszedł — rozkaz nigdy nie potwierdzony |
| PUT: 409 kod 11 | czekaj na `daily_report_id`, GET | STORED → PUT; 404 → nie wyszedł (raport skasował niepotwierdzony) |
| brak tokenu przed PUT (429, budżet) | PUT nie wysłany | ręcznie, odczyt odłożony; potem STORED → DELETE |
| zapisane id poprzedniej próby | STORED → DELETE; reszta jak wyżej | nigdy PUT |

## Dokument milczy albo sobie przeczy (emulator: „wybór”; sterownik: droga obok)

| Miejsce | Wybór emulatora | Droga sterownika |
|---|---|---|
| znaczenie QUEUED/PENDING/ERROR/UNKNOWN; czy ERROR wyklucza wydruk | ERROR = nic; UNKNOWN po restarcie | tabela wyżej; ERROR tylko z totalizerami |
| kody `request.error.code` | numery z tabeli protokołu klasycznego (s. 297–300) | kod tylko do komunikatu |
| brak papieru przy wykonaniu | ERROR 1037 albo PENDING do włożenia papieru | obsłuż oba |
| restart: los kolejki | baza zostaje, PENDING → UNKNOWN, tokeny puste | rozstrzygaj po zapisanym id |
| ponowny PUT potwierdzonego id | bez skutku | PUT tylko przy STORED |
| zapis rozkazu przy 500/409 na POST | 500 nic, 409 nic | id nieznane → nigdy PUT |
| `DELETE /api/v1/queue`: „nieprzetworzone” kontra „niepotwierdzone” | oba warianty (`queueDelete`) | nie używać; własne id `DELETE {id}` |
| 409 kod 10 a STORED | ustawienie `dailyCountsStored` | raport przy pustym magazynie |
| raport dobowy a STORED | kasuje niepotwierdzone (jak raport z menu) | 404 bez potwierdzenia = nie wyszedł |
| kolejka i token przy kilku serwerach | kolejka wspólna, token i limit na serwer | 403 liczy się na serwer; totalizery widzą cudze paragony → ręcznie |
| `summary.discount_markup`, `pay_in` ↔ `payments` ↔ `change` | total = suma pozycji; reszta z gotówki | rabat w pozycji; pay_in = total, bez change |
| zaokrąglenie `value` i rabatu procentowego | połówka w górę | rabat kwotowy liczony u siebie |
| stawka nieaktywna w `status device` | litera pominięta | stawka po wartości; brak = odmowa |
| tryb szkoleniowy (NoviAPI nie ma pola) | `23#s` z polem „Fiskalizacja” | `23#s` przy każdym `check`; nieczytelny = odmowa. Wynik `23#s` w `direct_io` na urządzeniu niepotwierdzony; Tryb 23 opisany dla 7 stawek (s. 14) |
| wynik `#o` w `direct_io` | DONE, `packet.value` = `""` | DONE = przyjęty |
| `daily_report.date`: 3 formaty, wzorzec z kropką | data ≠ zegar → ERROR 7 | `dd/MM/yyyy` w strefie klubu |
| PATCH bez ciała; kod 401 dla „expired”/„not found” | 400; kod 4 | `Content-Length: 0`; rozróżniaj po HTTP 401 |
| górna granica `timeout`, nieznana ścieżka | 30 s; 404 | `timeout` ≤ 1000 w pętli |
| nazwa: schemat 60, protokół klasyczny dla Bono/Deon 40 | 60 | ≤ 40 |
| przykład `done` bez `id` | `id` poza raportem dobowym | nie wymagaj `id` w odpowiedzi |

## Scenariusze S1–S7, których NoviAPI nie ma

NoviAPI wysyła cały dokument (info.description „Ogólne informacje”) — w drukarce nie ma otwartej
transakcji. Nie ma więc: S2 anulowania po pozycji (anulowanie = `DELETE` rozkazu STORED/QUEUED), S4 „w
trakcie pozycji” (odpowiednik: zerwanie po POST, przed PUT), S5 transakcji po odmowie i S6 odmowy
pozycji w chwili dodania (odmowa przychodzi jako ERROR całego dokumentu). Odpowiednik złej sumy to
uszkodzony JSON (400 kod 7), nieznanego rozkazu — nieznana ścieżka (404). Sprawdza je `noviapi.test.ts`.

## Emulator

`bun start` (port 8888) albo `--noviapi-port N`. Awarie na stronie: brak papieru (dwa tryby), opóźniony
druk, opóźnienie odpowiedzi, zerwanie po POST i po PUT, 500 (POST/PUT/GET), 507, cisza, unieważnienie
tokenów, restart, tryb szkoleniowy (`23#s`), wariant `DELETE /queue`, 409 kod 10 przy STORED, raport
dobowy z menu (kasuje STORED) i zerowanie kolejki z menu (kasuje wszystko). Drugi POS:
`startNoviapi({…, printer, server: 2})` — druga instancja serwera na tej samej drukarce (osobny token i
limit, wspólna kolejka); z linii poleceń niedostępny. `bun test` porównuje schematy żądań emulatora
z `specs/noviapi.json` i każdą odpowiedź ze schematem odpowiedzi (bez pliku — jawny skip).
`reference-client.test.ts` przechodzi scenariusze S1–S15 audytu przez prawdziwe gniazdo.
Nieemulowane: faktura, wydruk niefiskalny, EFT, grafika, tryb blokady, zaliczki, kaucje,
waluty, XML w `direct_io`, inne pakiety `#s` niż `23#s`.

## E-dokument (`buyer.e_document`) — noviapi.json: `e_document_obj`, `definitions-e_document_obj`, przykłady `e_receipt` i `done`

Emulacja: `src/noviapi/printer.ts` (`edocPlan`, `registerEdoc`), testy `src/noviapi/edoc.test.ts`, klient `src/noviapi/reference-client.ts`
(`Receipt.eDocument`). Dokument opisuje tylko pola żądania (`transaction_id` 1–100 znaków, `protocol` `NOVITUS`/`MF`, `print_send_mode`)
oraz listę statusów w odpowiedzi (`request.e_document {code, status}`); jedyny przykład wyniku to `code 0`, `not_printed_and_sent`.
Wszystko ponad to jest wyborem emulatora (tabela niżej) — sterownik nie może na tym polegać.

### Tryby i statusy emulatora (dla żądania z `buyer.e_document`)

| Warunek | `print_no_send` | `no_print_send_later` | `print_send_later` | `always_print_and_send_later` |
|---|---|---|---|---|
| serwer osiągalny, identyfikator dobry | `not_printed_and_sent`, code 0, bez papieru | j.w. | j.w. | `printed_and_sent`, code 0, papier |
| serwer nieosiągalny | `printed`, code 1, papier, bez kolejki | `not_printed_and_added_to_db`, code 1, bez papieru, kolejka | `printed_and_added_to_db`, code 1, papier, kolejka | j.w. |
| serwer odrzuca identyfikator | `printed_and_invalid_kid`, code 1, papier | j.w. | j.w. | j.w. |
| usługa wyłączona | ERROR 1504, nic się nie drukuje, licznik i `jpkid` bez zmian | j.w. | j.w. | j.w. |

- Brak `print_send_mode` = `print_no_send`. Brak `protocol` = protokół z konfiguracji drukarki (tak mówi opis pola) — emulator ma go jako
  ustawienie `edocDefaultProtocol` (domyślnie `NOVITUS`; wartości konfiguracji dokument nie podaje). Przy efektywnym protokole `MF`
  identyfikator nie będący liczbą → ERROR 1522.
- Rozkaz z e-dokumentem zawsze tworzy dokument fiskalny (licznik, `jpkid`) — jedno `POST`/`PUT`, jeden paragon, niezależnie od
  tego, czy papier wyszedł. Brak papieru w drukarce blokuje tylko warianty, które drukują (ERROR 1037, nic nie powstaje); udany
  e-dokument bez papieru przechodzi.
- `GET` zwraca `e_document` tylko przy DONE; zerwanie po `PUT` nie zgubi wyniku — odczyt po ponownym połączeniu zwraca ten sam
  status. Późniejsza wysyłka z kolejki (przełącznik strony „ponów teraz”, `Printer.retryEdocuments()`) zmienia wpis na taśmie, a **nie**
  status zwrócony wcześniej przez `GET` (dokument nie mówi, że status się odświeża).
- Odpowiedzi przechodzą schemat `get-2` z dokumentu (test z `specs/noviapi.json`, bez pliku — jawny skip).

### Przełączniki scenariuszy NoviAPI (strona drukarki; z kodu `printer.setFaults({...})`)

| Nazwa | Wartości | Domyślnie | Skutek |
|---|---|---|---|
| `edocDefaultProtocol` | `NOVITUS` / `MF` (ustawienie drukarki, „Wyłącz awarie” go nie zmienia) | `NOVITUS` | protokół, gdy żądanie nie ma pola `protocol`; przy `MF` ID nie będące liczbą → ERROR 1522. To konfiguracja drukarki, nie wybór emulatora: sterownik i S8 muszą przechodzić dla obu wartości |
| `edocIdError` | `off` / `1521` / `1523` | `off` (awaria wyłączona) | rozkaz z e-dokumentem kończy się ERROR 1521 (długość ID niepoprawna) albo 1523 (suma kontrolna ID); nic się nie drukuje. Kiedy prawdziwa drukarka je zgłasza — dokument milczy (kody są tylko w tabeli błędów protokołu klasycznego, s. 300, i w przykładzie `error` w `noviapi.json`) |
| `edocSendDelaySeconds` | liczba 0–120 | **30** (wariant gorszy) | rozkaz z e-dokumentem czeka na wynik wysyłki w `PENDING`: przy serwerze bez odpowiedzi tyle sekund, przy serwerze osiągalnym (dobry albo odrzucający ID) najwyżej 2 s (wybór), zwykły paragon nie czeka, usługa wyłączona — 1504 od razu. W protokole klasycznym serwer odpowiada do 30 s (`@EPAR`, s. 61–62). Skrócenie na potrzeby testów: `--time-scale` w `src/main.ts`, `startNoviapi({ timeScale })`, `Printer.edocTimeScale` (mnoży czas oczekiwania, stany bez zmian) |
| `edocServiceOff`, `edocServerDown`, `edocBadId` | tak / nie | nie | awarie wspólne z POSNET i ELZAB |

### Sterownik (klient referencyjny)

`Receipt.eDocument = { transactionId, mode?, protocol? }`. **Wybór protokołu jest jawny:** klient wysyła `protocol` ZAWSZE (domyślnie `NOVITUS`) —
bez pola drukarka użyłaby swojej konfiguracji (wybór projektu: jawne pole zamiast odczytu `?EPAR` przez `direct_io`); przy `MF` identyfikator musi być liczbą.
**Wymóg dla sterownika Front Desku:** `protocol` w każdym e-paragonie, jawnie. Dokument odsyła brak pola do konfiguracji drukarki (`MF` albo `NOVITUS`)
i jej nie opisuje; przy MF żądanie bez pola z identyfikatorem z liter dostaje ERROR 1522 (paragon nie powstaje). Konfigurację dałoby się odczytać (`?EPAR` przez `direct_io`, pole „Protokół”, s. 63–64 — niesprawdzone na urządzeniu), ale mogłaby się
zmienić między odczytem a sprzedażą, więc sterownik jej nie czyta i nie zakłada żadnej — klient referencyjny i S8 przechodzą dla `edocDefaultProtocol` NOVITUS i MF dzięki jawnemu polu. Domyślny tryb `print_no_send` — jedyny, w którym przy awarii serwera
klient dostaje papier i niczego nie czeka w kolejce. Wyniki (`Outcome.eDocument`): `sent` (e-dokument przyjęty), `queued`
(drukarka wyśle później — tylko przy świadomie wybranym `no_print_send_later` jest „wyszedł”, inaczej „ręcznie”), `none` (nie wysłany
i nie będzie; papier jest). Brak `e_document` w odpowiedzi na żądanie z e-dokumentem, nieznany status albo sprzeczność z trybem
(brak papieru przy `always_print_and_send_later`) → „ręcznie”. Usługa wyłączona nie ma odczytu stanu w NoviAPI — o 1504 sterownik
dowiaduje się z `ERROR` rozkazu (totalizery bez zmian → „nie wyszedł”).

### Nieemulowane

Konfiguracja usługi e-paragonu w drukarce (serwery, harmonogram, grafika) — poza zakresem; protokół `MF` ogranicza się do kontroli
„same cyfry” identyfikatora. Długość i suma kontrolna ID (1521, 1523) tylko na przełączniku `edocIdError`.

### Niejednoznaczności NoviAPI istotne dla sterownika

1. Dokument nie mówi, czy e-paragon wymaga wcześniejszej konfiguracji usługi ani umowy z operatorem — emulator zakłada, że usługa
   jest włączona (przełącznik „usługa wyłączona” = 1504, numer z tabeli błędów protokołu klasycznego novitus-113-online.pdf s. 299–300).
2. `transaction_id`: 1–100 znaków w schematach `receipt` i `invoice`, ale 16 w schemacie wydruku (`post-3`) — przy paragonie emulator
   stosuje 100; przykład z dokumentu ma identyfikator ze spacjami, więc kształt (cyfry) wymusza tylko `protocol: MF` (błąd 1522 z tabeli klasycznej).
3. Kody `code` poza `0` (u emulatora `1` dla awarii) i statusy poza `not_printed_and_sent` nie mają przykładu w dokumencie; mapowanie
   trybów na statusy to wybór (tabela wyżej). Szczególnie: czy `always_print_and_send_later` kończy się `printed_and_sent`, czy
   statusem „odłożone” przy sukcesie.
4. Co drukarka robi z paragonem bez identyfikatora: dokument milczy (pole `transaction_id` jest wymagane w schemacie) — brak = 400 z walidacji.
5. Czy `GET` odświeża `e_document` po późniejszej wysyłce — dokument milczy, emulator nie odświeża (wariant gorszy dla sterownika).
6. „Tylko elektroniczny” przy nieosiągalnym serwerze: dopiero `no_print_send_later` daje brak papieru z kolejką; inne tryby drukują.
7. Domyślny protokół drukarki (brak pola `protocol`): dokument odsyła do konfiguracji drukarki, której nie opisuje — **sterownik MUSI wysyłać pole zawsze**
   (decyzja projektu, nie wymóg dokumentu: odczyt `?EPAR` przez `direct_io` istnieje, s. 63–64, ale nie chroni przed zmianą konfiguracji); testy chodzą dla obu wartości ustawienia.
8. Błąd 1521 (długość ID): przykład w `noviapi.json` i tabela klasyczna go znają, ale nie podają, kiedy (jaka długość jest poprawna dla `MF`, a jaka
   dla `NOVITUS`); emulator zgłasza go tylko na przełączniku `edocIdError` (razem z 1523).
9. Czas oczekiwania na serwer: odpowiedź `?EPAR` (s. 63–64) podaje maksimum 30 s (programowanie `@EPAR`, s. 62, maksimum nie podaje), NoviAPI nie podaje czasu — `GET` może zwracać `PENDING` dłużej niż przy
   zwykłym paragonie; emulator domyślnie czeka (`edocSendDelaySeconds` = 30 s przy serwerze bez odpowiedzi, do 2 s przy osiągalnym — wybór); sterownik nie może uznać `PENDING` za porażkę po zwykłym limicie wydruku.
10. Paragon odłożony bez papieru (`no_print_send_later`), który serwer później odrzuci przez błędne ID: dokument nie mówi, czy drukarka wtedy drukuje.
    Emulator nie drukuje (wpis na taśmie dostaje etykietę `printed_and_invalid_kid` i dopisek „papier nie wyszedł”), a `status` zwrócony przez `GET`
    zostaje z chwili wykonania — sterownik nie ma jak się dowiedzieć, że klient został bez paragonu (wariant najgorszy).

### E-mail i link (ustalenia audytu TO-2019)

- **E-mail jako odbiorca:** z dokumentu nie wynika. `transaction_id` (1–100 znaków) identyfikuje klienta, `protocol` wybiera serwer Novitus albo
  HUB MF. W klasycznym `@e` (s. 116) identyfikator to litery i cyfry — e-mail (`@`, `.`) nie jest tym objęty; przy `MF` same cyfry.
- **Link:** w odpowiedzi jest tylko `jpkid` i `request.e_document {code, status}` — linku brak. Jedyna droga do treści e-paragonu (JWS albo PNG
  w base64 po JPKID, `!e`, s. 63–64) to `direct_io` z pakietem klasycznym; symulator jej nie emuluje.
