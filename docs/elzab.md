# ELZAB (ElzabSTX, drukarki online) — rozkazy dla sterownika

Źródła (lokalnie w `specs/`, poza repo): `elzab-stx-podstawy.pdf` ed. 0.17 („p. s.”),
`elzab-stx-drukarki.pdf` ed. 0.37 („s.”), `elzab-drukarki-online.pdf` („online s.”),
`elzab-stx-bledy-drukarki.pdf` („błędy s.”). Testu na prawdziwej drukarce nie będzie: sterownik
polega **tylko** na tym, co dokument mówi wprost. Macierz: [zgodnosc-elzab.md](zgodnosc-elzab.md).
Wzór sterownika 1:1: `src/elzab/reference-client.ts` (testy: `reference-client.test.ts`).
Wybory emulatora (komentarz „wybór” w kodzie) nie są gwarancją. Bez ElzabESC i kas wirtualnych.

## Ramka (p. s. 4–9)

- `STX [nagłówek] FS [dane] CRC ETX`, ramka do 1024 bajtów, dane do 956 (p. s. 5, 8); rozkaz = ramka.
- Nagłówek: sam `command_id` (p. s. 7–8). Pole odbiorcy pomijane (= `ALL`). W odpowiedzi drugie
  pole nagłówka to status transmisji, pusty = `SA`.
- CRC-16/ARC (0x8005 odbity, start 0, `123456789` → `BB3D`), cztery znaki hex, starszy bajt
  pierwszy (p. s. 8). Zakres: od pierwszego znaku nagłówka do ostatniego znaku danych, **z FS**
  pomiędzy. Przykładu z sumą dokument nie ma; dowodem jest pierwsza odpowiedź: przy złej sumie
  drukarka milczy (p. s. 8), więc odpowiedź na `ySR` potwierdza zakres. Bajty wzorcowe: macierz §6.
- Dane: deskryptor rozkazu, pola `GS`, subpola `RS`, elementy `US`; kolejność pól dowolna
  (s. 53–54). DP to przecinek (s. 7), kwota zawsze z dwiema cyframi po przecinku (s. 11).
- Każdy rozkaz ma **nowy** `command_id`, rosnący także po restarcie (p. s. 5). Odpowiedź należy
  do rozkazu o tym samym id (p. s. 7): **ramka z innym id albo złą sumą jest pomijana**. Po ciszy
  połączenie jest otwierane od nowa — spóźniona odpowiedź nie trafi w następny rozkaz.

## Statusy transmisji (p. s. 5–9)

| Status | Kiedy | Sterownik |
|---|---|---|
| `SA` | bez błędu; wynik w danych | pusty `<error_desc>` albo `0` = wykonany (s. 23, 54) |
| `SB` `SC` `SE`–`SK` `SM` `SN` | błąd ramki lub nagłówka | rozkaz nie wykonany — błąd sterownika |
| `SL` | rozkaz w tej chwili nieprzyjęty | odczyty i pozycje: odczekać i wysłać z nowym id; `LCL\|RA`: rozstrzyganie |
| cisza | zła suma, cudzy odbiorca, pusta ramka | wynik nieznany |

## Rozkazy, których używa sterownik

| Rozkaz | Dane (`\|` GS, `^` RS, `~` US) | Odpowiedź | s. |
|---|---|---|---|
| status online | `ySR` (wszystkie zestawy) | `\|SA`n`^B`hex × 3 | 156–163, 170 |
| usługa na sockecie | `YiR\|A1` | `\|A1\|B1\|DA`protokół`^B`port`^C`host`^D`tryb`^E`szyfr. | 172, 154–155 |
| strona kodowa | `XHR\|w` | `\|wA`CP852 / CP1250 / MAZOVIA | 113–114, 30, 51 |
| długość linii | `XHR\|n` | `\|nA…^C`długość linii`^…` | 113–114, 34 |
| typ urządzenia | `XTR` | `\|B`nazwa`\|C`nr modelu`\|D…\|M…` (diagnostyka) | 114–115 |
| stawki | `FTR` | `\|AA23,00^B8,00^…^G=`; `=` zwolniona, `?` nieużywana | 102, 11–12 |
| możliwość paragonu | `LPC` | `\|B`kod (0 = można) | 56–57 |
| numer doby | `SQR\|A6` | `\|A6\|B`numer raportu, do którego wpada sprzedaż | 163–164 |
| liczniki dobowe | `SQR\|A1` paragony, `SQR\|A2` anulowane | `\|A`rodzaj`\|B`wartość | 163–164 |
| kwoty od raportu | `SAR\|C1` | `\|C1\|DA`brutto`^B`netto`^C`podatek`^D`podatek`^E`brutto łącznie | 84, 12–13 |
| ostatni paragon | `SER` | `\|J`numer | 84–85 |
| otwarcie | `LOR` | — (448 już otwarty) | 57 |
| NIP nabywcy | `LNP\|OA`NIP[`^B`linia] | — | 73–74 |
| pozycja | `LIT\|GA`nazwa`^B`A–G`^C`ilość`^D`cena`^E`wartość | — (423, 443, 445, 464, 710) | 60–64 |
| płatność | `LBP\|KA`1–7`^B`nazwa`^C`kwota`^X`rodzaj [`^D0` reszta] | — | 68–70, 32–33 |
| zamknięcie | `LCL\|RA`suma | — (465, 475, 482, 710, 711, 1008) | 79; błędy s. 3–5 |
| anulowanie | `LCL\|RB` | — (449 brak paragonu) | 79–80 |
| raport dobowy | `RRP\|I1\|J1` | — = **tylko przyjęty** (s. 165); `RNR` przed i po | 165, 153 |
| raport miesięczny | `RPP\|E1\|FB`rrmm | — (503, 507) | 166, 152 |

Rodzaje płatności `X` (s. 32–33): 1 gotówka, 2 karta, 4 bon, 5 czek, 6 kredyt, 7 przelew,
8 voucher, 9 mobilna, 10 inna (3 nie dla `LBP`). Nazwa płatności 1..długość linii − 22 znaków
(s. 33), nazwa towaru i NIP 1..długość linii (s. 14, 38); drukarka sama zmienia nazwę towaru
(wielkie litery, obce znaki na spację, s. 14). Bity `ySR` (liczba szesnastkowa, bit 0
najmłodszy, zera wiodące dowolne): zestaw 2 — 3 tryb szkoleniowy, 68 otwarty paragon, 71 paragon
anulowany, 74 ostatnia transakcja poprawna, 79 i 115 raport dobowy wymagany / zaległy,
87 sprzedaż zablokowana, 90 ograniczone działanie; zestaw 3 — 1 brak papieru, 2 awaria,
3 przerwany wydruk czeka w drukarce, 4 podniesiona głowica, 5 drukarka sprawna (s. 159–163).

## Konfiguracja drukarki (s. 154–155)

Port TCP, tryb klient/serwer i szyfrowanie to parametry usługi „protokół” na sockecie, bez
wartości domyślnych. **Wymagane: protokół STX, tryb serwera, szyfrowanie wyłączone**, port
wpisany w Front Desku. W trybie klienta drukarka sama łączy się z serwerem; szyfrowanie nie jest
opisane. Cisza na porcie nie rozróżnia tych przyczyn — sterownik odmawia sprzedaży.

## 1. Kontrola przed pobraniem pieniędzy — same odczyty

Każdy krok inny niż oczekiwany = odmowa sprzedaży, zanim klient zapłaci (`check()`):

1. `ySR` odpowiada z poprawną sumą (CRC z FS, port, protokół, online — inne urządzenie: błąd 1,
   s. 54). Zestaw 2: bity 3, 68, 79, 87, 90, 115 = 0. Zestaw 3: bity 1–4 = 0, bit 5 = 1.
2. `YiR|A1`: protokół `STX`, tryb `1` (serwer), szyfrowanie `0`.
3. `XHR|w` → strona kodowa; sterownik koduje nią tekst.
4. `XHR|n` → subpole `C` = długość linii; sprawdza nazwy towarów, NIP i nazwy płatności.
5. `FTR` → każda użyta stawka istnieje i równa się stawce z kartoteki.
6. `LPC` → `B0`.
7. Paragon: wartość pozycji = cena × ilość zaokrąglona do grosza, suma > 0, płatności − reszta =
   suma, najwyżej 7 płatności.

## 2. Paragon

1. Odczyt stanu **przed**: `SQR|A6` (doba), `SER` (N), `SQR|A1`, `SQR|A2`, `SAR|C1` `E`, znowu
   `SQR|A6` (doba bez zmian w trakcie odczytu).
2. `LOR`, `LNP` (jeśli NIP; wybór: zaraz po `LOR`, dokument nie mówi kiedy), po jednym `LIT`
   na pozycję (niepodzielność wielu pozycji nie jest opisana), `LBP` każdej płatności.
3. `LCL|RA`suma — **wysłany raz**, bez ponowienia po `SL` i po błędzie.
4. Każda inna odpowiedź niż pusty błąd z własnym id — także przed `LCL` — to rozstrzyganie. Po
   pustym błędzie na `LCL` też (czy to „przyjęty”, czy „wydrukowany” — dokument milczy).

## 3. Rozstrzyganie wyniku

**Zasada nadrzędna:** po wysłaniu `LCL|RA` bez jednoznacznej odpowiedzi (pusty błąd, własny id)
sterownik **nigdy nie drukuje ponownie sam**. Każdy błąd po `LCL|RA` — także 710, 711, 712 — to
rozstrzyganie, nie powtórka. Wynik jest jeden z trzech:

1. Nowe połączenie, jeśli stare zamilkło. `ySR`: bit 68 = 1 → `LCL|RB`; jego wynik niczego nie
   rozstrzyga (przy zamkniętym w międzyczasie paragonie dostanie 449 — S1 audytu). Ponownie
   `ySR`: bit 68 dalej 1 → **ręcznie**.
2. Odczyt stanu **po** (jak przed). Doba inna niż przed albo bit 3 zestawu 3 = 1 → **ręcznie**.
3. Porównanie po − przed:

| Wynik | Komplet dowodów |
|---|---|
| **wyszedł** | `LCL\|RA` wysłany; `SER` +1, `SQR A1` +1, `SQR A2` +0, `SAR C1 E` + suma paragonu, bit 74 = 1 |
| **nie wyszedł** | odpowiedź była błędem albo jej brak; `SER` +0, `SQR A1` +0, `SAR C1 E` +0, `SQR A2` +0 lub +1 |
| **do sprawdzenia ręcznie** | każdy inny układ, brak odczytu, zmiana doby, przerwany wydruk |

„Ręcznie”: obsługa porównuje taśmę z transakcją; sterownik niczego nie powtarza. Pusta
odpowiedź na `LCL` przy dowodach niezgodnych z „wyszedł” też daje „ręcznie”.

## Brak papieru

Online s. 1: brak papieru przy pozycji albo zamknięciu anuluje paragon. Ale s. 163 (bit 3
zestawu 3: przerwany wydruk czeka), s. 80 (`LCP` wznawia) i błędy s. 4 (711) znają wydruk
wstrzymany, a koniec papieru w trakcie wydruku zamkniętego paragonu nie jest opisany. Brak papieru
po `LCL|RA` **nie znaczy** więc „wystaw od nowa”: rozstrzygają dowody, bit 3 = 1 daje „ręcznie”.

## Scenariusze audytu w testach (`reference-client.test.ts`)

| # | Co się dzieje (awaria emulatora) | Wynik klienta |
|---|---|---|
| S1 | `LCL` kończy się po odczycie z nowego połączenia (`lateCommit`) | wyszedł, jeden paragon |
| S2 | pierwszy paragon doby, odpowiedź zgubiona, raport z menu (`dropAfterCommit`, `dailyAfterCommit`) | ręcznie |
| S3 | nasz `LCL` → 710, cudzy paragon na tę samą kwotę (`paperOutOn: LCL`, `foreignReceipt`) | ręcznie |
| S4 | anulowany zajmuje numer (`cancelTakesNumber`) | ręcznie |
| S5 | papier kończy się w trakcie wydruku, 711 (`paperOutDuringPrint`) | ręcznie |
| S6 | przed odpowiedzią stara odpowiedź (`staleReply`) | ramka pominięta; wynik z własnej |
| S7 | odmowa `LIT` (`refuseCommand: LIT`) | nie wyszedł (anulowany) |
| S8 | papier kończy się przy pozycji (`paperOutOn: LIT`) | nie wyszedł; następny przechodzi |
| S9 | `SL` na wszystko (`busy`) | odmowa przed płatnością |
| S10 | tryb szkoleniowy (`training`) | odmowa przed płatnością |
| S11 | `LCL` → 475 i odrzucone `LCL\|RB` | ręcznie (paragon dalej otwarty) |

Ustawienia `clientMode` i `encryption` zmieniają tylko odpowiedź `YiR` — emulator mówi dalej STX.

## Miejsca, w których dokument milczy — wybór emulatora i droga sterownika

| Miejsce | Emulator | Sterownik |
|---|---|---|
| powtórzony rozkaz z tym samym id (p. s. 5) | wykonuje ponownie | nigdy nie powtarza rozkazu zmieniającego stan |
| kiedy `SL` (p. s. 9) | inne połączenie w trakcie rozkazu | jedno połączenie; `SL` → nowy id, `LCL` → rozstrzyganie |
| limit ramek `SK` (p. s. 6) | 16 | jedna ramka na rozkaz |
| numeracja `SER` po raporcie dobowym i po anulowaniu | od nowa w dobie; anulowany bez numeru | para (doba, `SER`) i liczniki |
| `YLE` po kolejnym rozkazie | zeruje | tylko do komunikatu, zaraz po błędzie |
| kiedy `LNP` (s. 73) | przy otwartym paragonie; NIP pod płatnościami | zaraz po `LOR` |
| pozostałe pola `XHR` | błąd 3 | używa tylko `w` i `n` |
| `XTR`, `YiR` | model 999, podgrupa `EMU`; usługa tylko na sockecie 1 | `XTR` tylko do logu |
| bit 74 po 711 | ustawiony | rozstrzyga bit 3 zestawu 3 |
| zaokrąglenie wartości pozycji | połowa w górę | przy 464 anuluje paragon |
| raport przy otwartym paragonie, zerowy powtórzony | 448; drukuje kolejny | przed raportem bit 68 = 0; `RNR` przed i po |
| `RRP` ≠ 1, `RPP` 2, 5–8; teksty `YER` | 502; teksty własne | tylko `RRP\|I1\|J1`, `RPP\|E1\|FB`; kod błędu |
| port TCP | 9200 | z konfiguracji drukarki (s. 154–155) |

## Sprzeczności i różnice wersji

- `SQR` ma dwa opisy: s. 83 (nie dla online) i s. 163–164 (online) z innym znaczeniem części
  rodzajów. Sterownik używa tylko 1, 2 i 6 z opisu online.
- `YSR` (32 bity, s. 45–47) i `ySR` (online, s. 156–163) mają inne numery bitów. Tylko `ySR`.
- Długość linii: MERA w wersji ONLINE_ver_2 to jednocześnie MERA+ (42) i ONLINE (64) — stąd
  odczyt `XHR|n`, nie stała.
- Pola `LOR`, `LIT`, `LDS` różnią się między modelami (s. 57, 60–61, 66), ONLINE_ver_2 dodaje
  pola (s. 151) — sterownik używa tylko pól z tabeli wyżej, po deskryptorach. Pola `Z` i `Y` w `LOR` dotyczą tylko ONLINE_ver_2
  i nowszych oraz DF6/INFIS (s. 57–58) — patrz „E-paragon” niżej.

## E-paragon (eReceipt) — `LCD` s. 86–87, `LOR` Z i Y s. 57–58, `dER` s. 87, `YJR` s. 88, `YSS` s. 141

Tylko ONLINE_ver_2 i nowsze (oraz DF6/INFIS): sterownik sprawdza to odczytem `YSS|A1` (nieznany rozkaz = starsza drukarka). Emulacja:
`src/elzab/printer.ts` (`LCD`, `LOR`, `YSS`, `YJR`, `dER`, `edocPlan`), testy bajtowe `src/elzab/edoc.test.ts` (ramki z CRC-16/ARC liczonym
poza emulatorem), klient `src/elzab/reference-client.ts` (`Receipt.ereceipt`).

| Rozkaz | Strona | Emulator |
|---|---|---|
| `LCD` — dana klienta: `A` typ 1–6 (telefon, e-mail, kod klienta, kod klienta 2/hub, kod sieci, inne; s. 42–43), `B` wartość (telefon do 20 znaków, reszta do 200), `C` bit druku | 86–87 | jedna lub wiele danych w ramce; ponowny typ nadpisuje, pusta wartość kasuje; wymaga wszystkich trzech pól; błąd jednej danej odrzuca całość; przed `LOR` i przy otwartym paragonie |
| `LOR` + `Z`1 | 57–58 | paragon tylko elektroniczny — papier nie wychodzi; liczniki, `SER`, `YJR` jak przy zwykłym paragonie; treść na taśmie e-dokumentu |
| `LOR` bez `Z` | 57–58 | postać elektroniczna i papier |
| `LOR` + `Y`1 | 57–58 | na papierze `[KOD QR]` i link; link czyta `dER` |
| `dER` (bez pól = ostatni paragon; `A` numer + `B` doba) | 87 | zwraca link, tylko gdy kod QR wydrukowano; inaczej błąd 466 |
| `YJR` (pole `A` bez wartości) | 88 | `A<numer paragonu>`+RS+`B<doba>` ostatniego paragonu przesłanego do Serwera Producenta; zera, gdy nic nie przesłano |
| `YSS` (`A` 1 lub 2) | 141 | usługa 1 „eReceipt” stan 0/1 (awaria „usługa wyłączona” = 0); usługa 2 „extendedQR” zawsze 0 |
| `dJR` (JWS) | 87 | poza zakresem — błąd 1 (nieznany rozkaz); `LQR` (s. 165) też |

### Co emulator robi z paragonem (wybory — dokument milczy)

- Które paragony Serwer Producenta przyjmuje, rozstrzyga serwer (s. 88: np. tylko z NIP). Domyślnie emulator przyjmuje **wszystkie**,
  także zwykły paragon bez danych klienta i `Z1` bez danych (przełącznik „serwer przyjmuje wszystkie paragony”, `edocServerAcceptsAll`) —
  wariant gorszy dla sterownika: przesunięcie `YJR` nie dowodzi, że klient dostał e-dokument. Po wyłączeniu przełącznika `YJR` przesuwa
  tylko paragon z danymi klienta (wtedy `Z1` bez danych: papieru brak i nic nie wysłano).
- `YJR` zmienia się nie w chwili `LCL`, lecz po pierwszym odczycie (`edocYjrLagReads` = 1, wariant gorszy; 0 = natychmiast, do 10): pierwszy
  odczyt po paragonie zwraca stary stan, następny nowy. Dokument nie podaje, kiedy `YJR` się aktualizuje, więc brak zmiany w jednym odczycie
  niczego nie dowodzi.
- Awarie (usługa wyłączona, serwer nieosiągalny, serwer odrzuca dane): paragon zostaje zamknięty (`LCL` kończy się bez błędu),
  `YJR` się **nie** zmienia, a przy `Z1` papier **nie** wychodzi — samo przyjęcie `LCL` nie dowodzi, że klient ma dokument.
  Bez `Z` papier wychodzi zawsze.
- Dane klienta (`LCD`) trwają po zamknięciu i po anulowaniu paragonu, aż zostaną skasowane pustą wartością (wariant gorszy dla
  sterownika: kolejny klient dostałby cudzy e-paragon). Reset drukarki je czyści.
- Brak papieru przy `Z1` nadal anuluje paragon (710) — reguła drukarek online (online s. 1) nie ma wyjątku dla „tylko elektronicznie”.
- Link z kodu QR powstaje przy włączonej usłudze, także gdy serwer jest nieosiągalny; format linku jest własny
  (`https://ereceipt.emulator.invalid/r/<doba>-<numer>`).
- Dane z bitem druku 1 są drukowane na końcu paragonu z napisem według typu (s. 43) w jednej linii z wartością.
- Przełączniki strony: „E-paragon: usługa wyłączona”, „…serwer nieosiągalny”, „…serwer odrzuca identyfikator klienta”. Bufora zaległych
  e-dokumentów w ELZAB nie ma, więc akcji „ponów” brak.

### Przełączniki scenariuszy ELZAB (strona drukarki; z kodu `printer.setFaults({...})`)

| Nazwa | Wartości | Domyślnie | Skutek |
|---|---|---|---|
| `edocServerAcceptsAll` | tak / nie | **tak** | Serwer Producenta przyjmuje każdy paragon (także bez danych klienta) → `YJR` się przesuwa; nie = tylko paragon z danymi klienta |
| `edocYjrLagReads` | liczba 0–10 | **1** | Tyle pierwszych odczytów `YJR` po sprzedaży zwraca stary stan; 0 = aktualizacja natychmiast przy `LCL`. Poprzednie, jeszcze niewidoczne przesunięcie ujawnia się przy następnej sprzedaży |
| `edocServiceOff`, `edocServerDown`, `edocBadId` | tak / nie | nie | awarie wspólne z POSNET i NoviAPI (usługa wyłączona, serwer nieosiągalny, serwer odrzuca dane) |

Oba nowe przełączniki to „ustawienia” (grupa `setting`): przycisk „Wyłącz awarie” ich nie zmienia. Włączenie na stronie: pole formularza o tej
nazwie; w teście: `printer.setFaults({ edocYjrLagReads: 0 })`.

### Sterownik (klient referencyjny)

`check` odczytuje `YSS|A1` — stan inny niż 1 to odmowa przed pobraniem pieniędzy.

**Wymóg twardy dla sterownika (S12):** przed KAŻDĄ sprzedażą — także zwykłym paragonem bez e-paragonu — i po anulowaniu paragonu wysyłamy
`LCD` kasujący wszystkie typy 1–6 (pusta wartość kasuje, s. 86). Dokument nie mówi, kiedy drukarka zapomina dane klienta; w emulatorze
trwają po paragonie. Bez kasowania zwykły paragon po e-paragonie niósłby e-mail poprzedniego klienta na papierze, a drukarka utworzyłaby
drugi e-dokument na jego adres (zmierzone na gnieździe, audyt TO-2019). Wyjątek: drukarka sprzed ONLINE_ver_2 odpowiada na `LCD` błędem 1
(nieznany rozkaz) i nie ma gdzie trzymać danych klienta — przy zwykłym paragonie to nie przeszkoda, przy e-paragonie to odmowa.

Przed paragonem klient wysyła jeden `LCD`, który ustawia dane tej sprzedaży (albo nic, gdy to zwykły paragon) i kasuje wszystkie pozostałe
typy. Po zamknięciu czyta `YJR` do `yjrReads` razy (domyślnie 4, co 500 ms) i porównuje z (`SER`, doba): `delivered: true`, gdy któryś odczyt
wskazuje ten paragon; `false` znaczy „po tylu odczytach niepotwierdzony”, nie „na pewno niewysłany”. Wynik:
`printed` z `ereceipt {delivered, paper}`; `Z1` bez dostarczenia → „ręcznie” (paragon w pamięci, klient bez dokumentu); bez `Z` i bez
dostarczenia → `printed` z `delivered: false` (papier jest, e-paragon nie).

### Niejednoznaczności ELZAB istotne dla sterownika

1. Czy e-paragon wymaga wcześniejszej konfiguracji (usługa włączona w menu, umowa z operatorem) — dokument mówi tylko, że stan usługi
   odczytuje się `YSS`. Sterownik nie może włączyć jej z komputera (nie ma takiego rozkazu w zakresie).
2. Co drukarka robi z paragonem bez danych klienta i co z `Z1` bez danych — dokument milczy.
3. Co się dzieje z `Z1`, gdy usługa jest wyłączona albo serwer nieosiągalny: nie wiadomo, czy drukarka wydrukuje papier, odmówi
   zamknięcia, czy zostawi paragon bez dokumentu (emulator: bez papieru, bez błędu).
4. Czy `YJR` aktualizuje się przy paragonach bez danych klienta i kiedy (po wysłaniu — dokument nie podaje opóźnienia). s. 88 mówi, że o
   przyjęciu paragonów decyduje Serwer Producenta, więc także paragon bez danych klienta może przesunąć `YJR`; emulator robi to domyślnie.
5. Czas życia danych `LCD` po zamknięciu paragonu.
6. Format linku z `dER`, kod błędu dla paragonu bez kodu QR (emulator: 466, kod opisany w dokumencie jako brak ostatniego paragonu,
   błędy s. 3) i kody 721 (błąd tworzenia kodu QR) oraz 11502 (błąd gniazda), które emulator nie zwraca.
7. Czy dla zapytania `YSS` drukarka starsza niż ONLINE_ver_2 zwraca błąd 1 (nieznany rozkaz), czy inny kod.
8. Kod klienta aplikacji MF (typ 3 albo 4, s. 87) jest rozpoznawany po długości i sumie kontrolnej — dokument nie podaje długości ani algorytmu
   sumy, więc emulator niczego nie waliduje (zły kod przechodzi jak każdy tekst do 200 znaków); sterownik nie może z przyjęcia `LCD` wnosić,
   że kod jest poprawny, i sam musi go sprawdzić po stronie aplikacji.
9. Kiedy drukarka zapomina dane klienta (po paragonie, po anulowaniu, po restarcie) — dokument milczy; dlatego wymóg twardy wyżej.

### E-mail i link (ustalenia audytu TO-2019)

- **E-mail jako odbiorca:** typ danej klienta 2 = e-mail, do 200 znaków (s. 42–43, 86); w jednej ramce można podać np. telefon i e-mail
  (s. 86). Drukarka przesyła e-paragon do Serwera Producenta, a dalej przekazuje go odbiorcy lub operator (s. 87–88); dokument nie mówi, kto
  wysyła samą wiadomość — z opisu wynika serwer, nie drukarka i nie Ministerstwo. Kod klienta z aplikacji MF idzie typem 3 albo 4 (s. 87).
- **Link:** `dER` zwraca link tekstowy do 300 znaków (s. 87, s. 30), ale tylko dla paragonu, na którym **wydrukowano kod QR** (`LOR` z `Y`1 i papier).
  Przy `Z`1 (bez papieru) linku nie ma — dokument mówi to wprost. `dJR` (dane JWS paragonu, s. 87) nie jest emulowane.

