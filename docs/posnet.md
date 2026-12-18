# POSNET Online — formy płatności i wybory emulatora

Źródło: `specs/posnet-pot-i-dev-37.pdf` („s.”). Testy: `src/posnet/emulator.test.ts`
(blok „payment forms”). „Wybór” = dokument milczy, emulator zdecydował sam — to nie gwarancja
zachowania prawdziwej drukarki, tylko miejsce do sprawdzenia na urządzeniu.

## Formy płatności (s. 314–320, 325)

- `trpayment`: `ty` 0 gotówka, 2 karta, 3 czek, 4 bon, 5 kredyt, 6 inna, 7 voucher, 8 przelew
  (1 = waluta odpada: s. 314 uw. 1); `wa` kwota; `na` do 25 znaków; `re` 1 = `wa` to reszta.
- `trpaymentdelete` zdejmuje jedną formę o tych samych `ty`/`wa`/`na`/`re`; `trpaymentcanc` — wszystkie.
  `trpaymentcurr` i `trpaymentcurrdelete` (waluty) nie są emulowane (odpowiedź jak na nieznany rozkaz).
- `trend`: gdy przesłano formy, `fp` musi równać się sumie wpłat (`?2808`), `re` sumie reszt
  (`?2809`), wpłaty pokrywać należność (`?2054`), a przy przesłanej reszcie `wpłaty − reszta = należność`
  (s. 325 uw. 2–4). Wpłaty ponad należność bez reszty: kasa liczy resztę sama (uw. 5).
- Bez żadnego `trpayment` paragon rozlicza się gotówką jak dotąd: `fp` tylko nie może być mniejsze
  od należności, `re` nie jest sprawdzane, wydruk to `GOTÓWKA`.
- Wydruk (s. 315): sekcja `ROZLICZENIE PŁATNOŚCI`, wpłaty w kolejności przesłania, potem
  `RESZTA <forma>`. Nazwy `GOTÓWKA` i `KARTA` pochodzą z przykładu, pozostałe z tabeli typów.
- Kody błędów (s. 441+): 2005 brak transakcji, 2060 błędny stan, 2705 typ formy, 1962 wpłata 0,
  1951/1952/1954 przekroczenie max., 1953 formy już pokrywają należność, 1961 reszta zbyt duża,
  2094 druga reszta, 2808/2809/2054 weryfikacja przy `trend`; błędy ramki: pole brak `er2`, zła
  liczba `er3`, za długie `na` `er10`.

## Odczyt numeru dokumentu

`eclastdocnoget` (s. 100): bez `ty` — numer ostatniego dokumentu z pamięci chronionej, z `ty0`
— ostatniego paragonu; `di0`, gdy takiego nie ma. Numer rośnie dopiero przy przyjętym `trend`
(przy `trcancel` po pozycjach — przy wydruku anulowania, typ 1). Odpowiedź przychodzi przed
`trinit`, po nim i po odmowie `trend`, więc numer sprzed transakcji można porównać z numerem po niej.

## Lista wyborów (dokument milczy)

1. `eclastdocnoget` w otwartej transakcji: s. 100 oznacza tylko „tryb tylko do odczytu: TAK”
   i nie ma uwagi o niedostępności w trybie transakcji (inne rozkazy mają ją wprost, np. `quantitysigncfgset`, `dbtrdelall`),
   więc emulator odpowiada normalnie i numer się nie zmienia, dopóki `trend` nie przejdzie.
2. `trpayment` bez transakcji → `?2005`; transakcja bez pozycji → `?2060`.
3. Typ spoza listy (także waluta 1) → `?2705`.
4. Limit „max. wpłaty”: 99 999 999,99 (tyle co suma paragonu); dokument podaje tylko nazwy błędów.
5. Kolejność wysyłania: reszta (`re1`) nie może przekraczać dotychczasowych wpłat (`?1961`) i jest
   jedna (`?2094`); forma wysłana po pokryciu należności → `?1953`.
6. `na` zastępuje nazwę typu na wydruku (poza gotówką, s. 314 uw. 2); przy reszcie: `RESZTA <na>`.
7. `trpaymentdelete` formy, której nie ma → `?2063`; `trpaymentcanc` poza transakcją → `?2005`.
8. Opakowania (`op`, `om`) w `trend` są tylko parsowane; należność = suma pozycji.
9. `fp` pominięte przy przesłanych formach: bez sprawdzenia (parametr jest opcjonalny, s. 325).

## E-paragon (eDokument) — s. 328–358, `eparagonrep` s. 228, błędy 4250–4277 s. 450

Implementacja: `src/posnet/edoc.ts` (stan i polecenia), `src/core/edoc.ts` (awarie i wpis na taśmie wspólne dla
POSNET, NoviAPI i ELZAB), testy `src/posnet/edoc.test.ts` (ramki co do bajta, CRC liczone poza emulatorem).
Nie ma pomiaru na prawdziwej drukarce — wszystko, czego opis pól i uwagi przy poleceniach nie rozstrzygają,
jest wyborem emulatora w najgorszym dla sterownika wariancie (lista niżej).

### Co emulator robi

| Polecenie | Strona | Zachowanie emulatora |
|---|---|---|
| `eparagondefaultget` / `eparagondefaultset` | 328 / 329–330 | konfiguracja domyślnego serwera: adres (bez `https://` drukarka je dopisuje, ponad 72 znaki bez przedrostka albo ponad 80 z nim → `?4259`, pusty `?4272`, inny schemat lub białe znaki `?4255`), typ certyfikatu `ct` 0–2 (inaczej `?4260`), `tp` odcisk 40 znaków szesnastkowych (inaczej `?4271`), flagi `gi ft td hd ex gb` (BOOL 0/1), `ts` 0–120 s (inaczej `?2063`), `tt` |
| `eparagonstatusget` / `eparagonstatusset` | 331 / 332 | stan usługi `st` 0/1; przełącznik strony „usługa wyłączona” wymusza `st0` bez zmiany zapisanego ustawienia |
| `eparagonidznext` | 334 | deklaracja identyfikatora klienta (`id`, opcjonalnie `ad`) przed `trinit` albo w transakcji; odpowiedź `ha` = uchwyt rekordu w buforze; druga deklaracja przed zużyciem pierwszej → `?4258` |
| `eparagonidzprev` | 335 | deklaracja dla ostatniego paragonu, tylko poza transakcją (w transakcji `?2038`); brak dokumentu `?4000`, ostatni dokument nie jest paragonem `?2917`, paragon już ma e-dokument `?4257` |
| `eparagonidzcancel` | 333 | kasuje deklarację |
| `eparagonbufferget` | 345–346 | rekord po `hd`: `ad di id hd rd uc hc cc ac st sd pr`; nieznany `hd` → `?2063` |
| `eparagonbufferdelall` / `eparagonbufferdelrec` | 347 / 348 | kasowanie całego bufora / jednego rekordu |
| `eparagonbufferoverrideset` / `…get`, `eparagonbufferfreecntget`, `eparagonbuffersummaryget` | 355–356, 357, 358 | nadpisywanie najstarszych rekordów (chronionych jest ostatnie 10 o stanie 1 i 3), liczba wolnych miejsc, podsumowanie (przykład ze s. 358 jest w teście co do bajta); pojemność bufora 500 (`eparagonrep`, s. 228) |
| `eparagonconnectiontest` | 352 | zwraca `ap0 ht200 cu0`; przy awarii „serwer nieosiągalny” `?4275` |
| `eparagonrep` | 228 | raport konfiguracji e-paragonu na taśmie |

Stany rekordu `st` (s. 345–346), po naszemu: 0 czeka na wysyłkę, 1 wysłany, 2 nieudany i będzie ponawiany, 3 nieudany i porzucony, 4 miejsce zarezerwowane pod IDZ.

### Przepływ paragonu z deklaracją IDZ

`eparagonidznext` → `trinit` → `trline`… → `trend`. Wynik wysyłki zależy od awarii (strona, pole „E-paragon: …”):

| Awaria | Rekord | Papier | Wybór |
|---|---|---|---|
| brak (usługa włączona, serwer osiągalny) | `st1 hc200 cc0 ac0` | **nie** — `pr0`, na taśmie wpis e-dokumentu z treścią paragonu | tak |
| serwer nieosiągalny | `st2 hc0 cc7 ac1` | tak (`pr1`) — uwaga 5 przy `eparagondefaultset` (s. 330) mówi, że nieudana wysyłka kończy się wydrukiem | ponowienie przez przełącznik „ponów teraz” (harmonogram s. 342–343 nie jest emulowany) |
| usługa wyłączona | `st3 hc0 cc0 ac1` | tak | wybór: deklaracja przyjęta, bez ponowień |
| serwer odrzuca identyfikator | `st3 hc400 cc0 ac1` | tak | wybór |

Pierwszeństwo awarii: usługa wyłączona > serwer nieosiągalny > zły identyfikator. Zerwanie połączenia i cisza po `trend`
to istniejące awarie POSNET (`dropAfterTrend`, `silentAfterTrend`): po powrocie sterownik czyta rekord przez `eparagonbufferget`
po zapamiętanym `ha`.

### Poza zakresem (odpowiadają jak na nieznany rozkaz, `er1`)

Serwery dodatkowe `eparagonserverins/get/del/search/contextset` (s. 336–341, 344), harmonogram `eparagonscheduleset/get`
(s. 342–343), grafika `eparagongraphicsend/all` (s. 353–354), kontekst odczytu bufora `eparagonbuffercontextset/get`
(s. 349–351). Są poleceniami konfiguracji — sterownik kasowy ich nie potrzebuje.

### Lista wyborów e-paragonu (dokument milczy albo jest niejednoznaczny)

10. Domyślnie usługa aktywna i serwer ustawiony (bez tego każdy scenariusz zaczynałby od konfiguracji). Dokument nie mówi,
    czy prawdziwa drukarka wymaga wcześniejszej konfiguracji ani umowy z operatorem — sterownik musi to sprawdzić odczytem
    (`eparagonstatusget`, `eparagondefaultget`).
11. Usługa wyłączona + deklaracja IDZ: dokument nie podaje odpowiedzi ani błędu — emulator przyjmuje deklarację, drukuje papier
    i zapisuje rekord `st3`. Sterownik nie może zakładać, że wyłączona usługa odrzuci `eparagonidznext`.
12. Udana wysyłka nie drukuje papieru (`pr0`) — to **wniosek** z uwagi 5 (s. 330, papier przy nieudanej wysyłce) i pola `pr`, nie stwierdzenie
    dokumentu. Że POSNET nie ma wariantu „papier + e-dokument” przy udanej wysyłce, wnioskujemy z braku takiego parametru w poleceniach
    — też nie jest to fakt; sterownik, który potrzebuje papieru, nie może zakładać żadnej z dwóch odpowiedzi.
13. Kody `hc` 400 i `ac` 1 dla odrzuconego identyfikatora oraz `cc` 7 (połączenie nieudane) to wartości emulatora; dokument
    opisuje tylko `0`/`200` jako pomyślne.
14. Deklaracja IDZ przeżywa `prncancel` i odmowę `trend` aż do `eparagonidzcancel` (wariant gorszy dla sterownika: kolejny paragon
    odziedziczyłby identyfikator poprzedniego klienta); dokument nie mówi, kiedy deklaracja wygasa.
15. `eparagonidzcancel` bez deklaracji = zwykłe potwierdzenie; nieznany `hd` w `eparagonbufferget`/`…delrec` = `?2063`.
16. `eparagonconnectiontest` przy niedostępnym serwerze: dokument dopuszcza odpowiedź z kodami albo błąd — emulator zwraca `?4275`.
17. `eparagonidznext` nie sprawdza mechanizmu drukującego: przy awarii mechanizmu odmawia dopiero `trend` (`?0050`, jak dla zwykłego
    paragonu), a rekord zostaje zarezerwowany (`st4`), bez wpisu na taśmie.
18. `eparagonidznext`: dla `ad` dokument podaje tylko „do 80 znaków” (s. 334). Emulator stosuje regułę z `defaultset` (80 z `https://`, 72 bez,
    dopisanie przedrostka) — surowszą; adres ≤ 72 znaki bez przedrostka przejdzie zawsze, dłuższy może prawdziwa drukarka przyjąć albo nie.
19. `id` dłuższy niż 128 znaków: dokument nie podaje błędu; emulator odpowiada błędem długości pola ramki (`ERR er10`), nie `4277`.
    Sterownik ścina IDZ do 128 znaków sam i nie zakłada żadnego z kodów odmowy.
20. `eparagondefaultget` bez pola `tp`, gdy odcisk jest pusty: dokument milczy, czy pusty `tp` jest w odpowiedzi — sterownik czyta `tp` jako opcjonalne.
21. Błędy 4251–4254 (s. 450 podaje tylko nazwy, nie polecenie): to awaria na przełączniku, **domyślnie wyłączona** — emulator nie zwraca ich bez niego. Przełączniki `edocTrendError` i
    `edocTrendErrorWhen` pozwalają, żeby `trend` z IDZ odpowiedział którymś z nich **po** wydruku (papier wyszedł, paragon w pamięci chronionej,
    e-dokument nie) albo **przed** wydrukiem (nic nie wyszło, transakcja otwarta). Sterownik nie może z błędu `trend` wnioskować, że paragon
    nie wyszedł — przed ponowieniem sprzedaży sprawdza `eclastdocnoget` i bufor `eparagonbufferget`.
22. Czas: `trend` z IDZ może odpowiedzieć dopiero po próbie wysyłki (do `tt`, domyślnie 30 s, maks. 120 s; s. 15 i 330). **Domyślnie emulator czeka**
    (wariant gorszy dla sterownika): `edocSendDelaySeconds` = 30 s przy serwerze bez odpowiedzi, 2 s przy serwerze osiągalnym (wybór — dokument nie podaje
    czasu przy serwerze osiągalnym), 0 przy wyłączonej usłudze. Odpowiedź przychodzi po tym czasie, a rekord jest do tego momentu w stanie `st0` (nowy);
    w tym czasie `eparagonidznext` i `eparagonidzprev` odpowiadają `?4256` (s. 450 nie wskazuje poleceń — wybór). Zerwanie albo cisza po `trend`
    zostawia `st0` do upływu czasu zegara drukarki — sterownik czyta rekord ponownie, aż dostanie wynik. Sterownik z krótkim limitem odczytu nie uznaje
    ciszy za zerwanie ani za porażkę. Skrócenie czasu (testy, uruchomienie): `--time-scale X` w `src/main.ts` (0–1), `startPosnet({ timeScale })`,
    `Printer.edocTimeScale` — mnoży czas oczekiwania i moment zmiany stanu rekordu, semantyka bez zmian.
23. Postać BOOL w odpowiedziach (`st`, `pr`, `ov`, flagi `defaultget`): s. 14 opisuje wejście (prawda: 1 t T Y y, fałsz: 0 n N); postać wyjścia
    zostaje otwarta. Przełącznik `edocBoolFormat` (1/0, T/N, Y/N, t/n); klient musi czytać każdą dopuszczoną postać.

### Przełączniki scenariuszy POSNET (strona drukarki; z kodu `printer.setFaults({...})` albo `printer.applySettings({...})`)

| Nazwa | Wartości | Domyślnie | Skutek |
|---|---|---|---|
| `edocTrendError` | 0 (brak), 4251, 4252, 4253, 4254 | 0 (awaria wyłączona) | `trend` z deklaracją IDZ odpowiada tym błędem; bez deklaracji nie działa. Po wydruku rekord `st2` (4251) albo `st3` (4252–4254), `pr1` |
| `edocTrendErrorWhen` | `after` / `before` | `after` | `after`: błąd po wydruku paragonu (papier wyszedł, licznik +1); `before`: nic nie wyszło, transakcja i IDZ zostają, ten sam `trend` można ponowić |
| `edocSendDelaySeconds` | liczba 0–120 | **30** (wariant gorszy) | czas próby wysyłki przy serwerze bez odpowiedzi; przy serwerze osiągalnym (dobry albo odrzucający identyfikator) najwyżej 2 s; usługa wyłączona nie czeka. Odpowiedź `trend` z IDZ po tym czasie; rekord `st0` do jego upływu; w tym czasie `idznext`/`idzprev` → `?4256`. 0 = bez czekania (wariant najprostszy, tylko w testach tego przypadku). W testach z zegarem stałym przesuń zegar albo wywołaj `Printer.finishSend` |
| `edocBoolFormat` | `digits` / `TN` / `YN` / `lower` (ustawienie) | `digits` | postać BOOL w odpowiedziach |
| `edocServiceOff`, `edocServerDown`, `edocBadId` | tak / nie | nie | awarie wspólne z NoviAPI i ELZAB |

### E-mail i link (ustalenia audytu TO-2019)

- **E-mail jako odbiorca:** dokument nie mówi. IDZ to identyfikator użytkownika do 128 znaków (s. 334; typ `Alfanum.` dopuszcza 0x20–0xFF, s. 14,
  więc `@` przejdzie), bez opisu, czym jest; e-mail nie pada w dokumencie nigdzie. Adres serwera w przykładach to serwer MF; kto doręcza —
  z dokumentu wynika tylko, że drukarka wysyła na skonfigurowany serwer.
- **Link:** brak. `ha` (s. 334–335) i `hd` (s. 345) to liczbowy uchwyt rekordu w buforze drukarki, nie link; żadne polecenie nie zwraca linku
  ani treści e-paragonu.
