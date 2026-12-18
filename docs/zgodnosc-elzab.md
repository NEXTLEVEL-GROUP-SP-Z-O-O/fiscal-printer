# Zgodność protokołu ELZAB ElzabSTX (drukarki online) z dokumentacją producenta

Audyt niezależny, 2026-12-17, na kopii repo z commitu `9a97f7c` (runda 1). Przeniesiony do repo
w rundzie 2: kolumna „Symulator”, statusy przy `docs/elzab.md` i §3 mają dopisany stan po rundzie 2,
a §8 mówi, jak klient referencyjny przechodzi scenariusze z §4. Tekst zawiera wyłącznie własny opis
i numery stron — bez fragmentów dokumentów producenta (własność COMP S.A.).

Reguła: `.ape/_adhoc/emulator/zgodnosc.md` w repo TrainOne. Macierz z §2 powstała najpierw z samych
PDF-ów (`pdftotext -layout`). Strony 5 i 8 dokumentu „Podstawy” obejrzałem też jako obraz. Żaden
z ośmiu PDF-ów nie ma osadzonych rysunków (`pdfimages -list` jest pusty), więc tekst jest pełny.
Dopiero potem porównałem macierz z `docs/elzab.md` i `src/elzab/*`.

Źródła i skróty stron (numer w stopce jest równy numerowi strony PDF):

- **p. s.** — `elzab-stx-podstawy.pdf`, ed. 0.17 (9 s.), warstwa ramek;
- **s.** — `elzab-stx-drukarki.pdf`, ed. 0.37 z 02.12.2026 (174 s.), dokument główny;
- **online s.** — `elzab-drukarki-online.pdf` (4 s., bez numeru wydania);
- **błędy s.** — `elzab-stx-bledy-drukarki.pdf` (5 s.);
- **zalety s.** — `elzab-stx-zalety.pdf` (4 s.);
- **en s.** — `elzab-stx-d10-zeta-en.pdf`. Przejrzane, nic nie rozstrzyga ponad wydanie polskie.
- `elzab-esc-drukarki.pdf` i `elzab-stx-kasy-wirtualne.pdf` przeszukane pod kątem ramek, CRC, portu
  i TCP. Nie zawierają ramki STX z policzoną sumą.

Statusy:

- **ZGODNE** — PDF rozstrzyga, a `docs/elzab.md` i emulator mówią to samo.
- **ROZBIEŻNE** — PDF przeczy sam sobie, modele się różnią albo `docs/elzab.md` mówi co innego niż PDF.
- **DOKUMENT MILCZY** — PDF tego nie rozstrzyga, więc sterownik nie może na tym polegać.

Kolumna „Symulator” podaje wynik moich bajtów wysłanych do emulatora na `127.0.0.1` (runda 1;
dopiski „R2” — stan po rundzie 2). Zgodność emulatora nie dowodzi zachowania prawdziwej drukarki.
Skrypty i logi audytu zostały poza repo.

## 1. Niezależny kalkulator ramek i zakres CRC

Napisałem własny skrypt w Pythonie (`stx.py`), bez funkcji z repo. Liczy CRC-16/ARC: wielomian
x16+x15+x2+1, wejście i wyjście odbite (0xA001), start 0, bez XOR na końcu (p. s. 8). Kontrola
algorytmu: `123456789` daje `BB3D`.

**Przykładu ramki z policzoną sumą nie ma w żadnym z ośmiu dokumentów.** Przeszukałem wszystkie pod
kątem STX/ETX/FS z sumą i wszystkie przykłady w `s.`. Przykłady w dokumencie głównym pokazują
wyłącznie blok `<data>`, bez nagłówka i sumy. Zakresu nie da się więc potwierdzić przykładem
producenta.

Co mówi tekst (p. s. 8): suma obejmuje znaki od pierwszego znaku bloku nagłówka do ostatniego znaku
bloku danych. FS leży między tymi blokami (p. s. 5), więc w tym zakresie się mieści. STX i ETX są
poza nim. Przy pustym nagłówku nie ma znaku, od którego suma miałaby się zaczynać, więc sterownik
zawsze wysyła niepusty nagłówek (`command_id`).

Sprawdzenie na emulatorze. Ten sam odczyt `SER` wysłałem w dwóch wariantach:

- bez FS (`…SERA509`) → cisza;
- z FS (`02 31 30 32 1C 53 45 52 31 42 35 38 03`) → odpowiedź.

Wszystkie 65 odpowiedzi emulatora przeliczone moim skryptem zgadzają się z wariantem z FS:
42 w `elzab-probe1.log` i 23 w `elzab-literal.log`. W tych 42 sprawdziłem też wariant bez FS i
żaden nie pasuje. Emulator przyjmuje też sumę zapisaną małymi literami. To zgodne
z p. s. 4: liczby szesnastkowe nie rozróżniają wielkości liter.

## 2. Macierz

### 2.1 Ramka, nagłówek, statusy transmisji

| Element | Co mówi PDF (własny opis) | Strony | Symulator | Status |
|---|---|---|---|---|
| Ramka | Postać `STX [nagłówek] FS [dane] CRC16 ETX`. STX i ETX nie mogą wystąpić w nagłówku ani w danych. FS nie może wystąpić w nagłówku (w danych może). Ramka ma do 1024 bajtów (więcej → `SB`), dane do 956 bajtów. Rozkaz może zajmować wiele ramek. | p. s. 5, 8 | przyjmuje | ZGODNE. Czy 1024 obejmuje STX/ETX: DOKUMENT MILCZY. Sterownik trzyma się ≤ 1022 |
| Ramka pusta | Ramka bez danych nie dostaje odpowiedzi. | p. s. 5 | cisza | ZGODNE |
| Odpowiedzi nieproszone | Urządzenie nie wysyła nic bez rozkazu. | p. s. 5 | — | ZGODNE |
| `command_id` | Liczba dziesiętna 0..999 999 999, do 9 znaków, domyślnie 1. Błąd → `SF`. Zalecane: nowy id dla każdego rozkazu. Odpowiedź ma id swojego rozkazu. | p. s. 5, 7 | id wraca; pusty nagłówek → id 1 | ZGODNE |
| `receiver_status` w rozkazie | Do 9 znaków, domyślnie `ALL`. Każde urządzenie przyjmuje `ALL`. Drukarka przyjmuje swój numer modelu, podgrupę, grupę, `ALL` albo pusty. Ramka do innego odbiorcy albo z polem > 9 znaków jest pomijana. | p. s. 5–6; s. 7 | `ALL` i pusty → odpowiedź; `ZETA` i 10 znaków → cisza | ZGODNE. Wysyłać pusty albo `ALL` |
| `receiver_status` w odpowiedzi | Status transmisji, domyślnie `SA`. | p. s. 6, 8–9 | `SA` | ZGODNE |
| `frame_no`, `max_frame_no` | Domyślnie 1/1. Błędy `SG`, `SH`, `SI`, `SK`. Limit ramek zależy od urządzenia i nie jest podany. | p. s. 6 | — | ZGODNE. Limit `SK`: DOKUMENT MILCZY, więc jeden rozkaz = jedna ramka |
| Kompletowanie | Ramki o tym samym id składają jeden rozkaz. Ramka z identycznym id i numerem zastępuje starą. Inny id kasuje niedokończony rozkaz. | p. s. 7 | — | ZGODNE |
| `data_transformation` | `NDT` znają wszystkie urządzenia i jest domyślne. Błąd → `SJ`. | p. s. 6–7 | — | ZGODNE |
| `direction`, `sender` | Pomija się je, jeśli opis urządzenia ich nie opisuje. Dokument drukarek ich nie opisuje. | p. s. 7 | — | ZGODNE. Nie wysyłać |
| Skrócony nagłówek | Sam `command_id` jest poprawnym nagłówkiem. | p. s. 7–8 | `7<GS>ALL`, `8<GS><GS><GS><GS>`, `1` → odpowiedź | ZGODNE |
| CRC | Patrz §1. Cztery znaki hex, starszy bajt pierwszy. Zły format → `SC`. Zła wartość → cisza. | p. s. 8 | jak §1 | ZGODNE co do algorytmu. **Zakres z FS: tekst na to wskazuje, przykładu brak** (DOKUMENT MILCZY co do dowodu, rozstrzygnięcie w §5) |
| `SA` | Transmisja bez błędu; wynik rozkazu jest w danych. | p. s. 8 | — | ZGODNE |
| `SB` `SC` `SE`–`SK` `SM` `SN` | Błędy długości, formatu ramki, CRC i pól nagłówka. | p. s. 8–9 | — | ZGODNE. To, że rozkaz nie został wykonany, wynika z opisu (drukarka odsyła sam status), nie z wprost zapisanego zdania |
| `SL` | Rozkaz w tej chwili nie zostaje przyjęty. | p. s. 9 | drugie połączenie w trakcie rozkazu → `SL` | ZGODNE (nie przyjęty, więc ponowienie jest bezpieczne). Kiedy występuje: DOKUMENT MILCZY |
| Budowa odpowiedzi z `SA` | Sukces: pusty deskryptor błędu i pola po GS. Błąd: kod błędu i opcjonalna informacja po GS. Kod `0` i pusty napis znaczą brak błędu. | s. 23, 54 | zgodnie | ZGODNE |
| Retransmisja | Dokument dopuszcza retransmisje. Nie jest opisane, czy drukarka rozpozna powtórzony rozkaz o tym samym id. | p. s. 5, 7 | wykonuje drugi raz | DOKUMENT MILCZY. Nigdy nie powtarzać rozkazu zmieniającego stan |
| Timeout | Ramka jest kompletna po ETX, a timeout odbioru domyślnie nie jest liczony. Opcjonalny timeout transmisji 1–10 s, wartość domyślna nie jest podana. | zalety s. 3; s. 50–51 | — | DOKUMENT MILCZY (domyślne ustawienie). Ramkę wysyłać jednym zapisem do gniazda |
| Separatory i liczby | GS dzieli pola, RS subpola, US elementy. Każda część zaczyna się jednoznakowym deskryptorem. Kolejność pól dowolna, bez powtórzeń. DP to przecinek. Kwota ma zawsze 2 cyfry po przecinku. Ilość ma do 5 cyfr po przecinku. Procent 0–100. | p. s. 8; s. 7, 9–11, 53–54 | `2,50` przyjęte | ZGODNE. Kropka jako DP: błąd (p. s. 4 mówi, że DP zależy od urządzenia; s. 7 ustala przecinek) |
| Błędy składni 1–20 | Lista z opisem i informacją o deskryptorze pola. | s. 54–55; błędy s. 1 | `1<GS>XHR`, `6<GS>GA` | ZGODNE. Postać deskryptora subpola (`GA`?): DOKUMENT MILCZY |

### 2.2 Odczyty

| Rozkaz | Dane / odpowiedź (własny opis) | Strony | Symulator (moje bajty) | Status |
|---|---|---|---|---|
| `LPC` | Bez pól albo `A` (1 paragon, 0 faktura). Odpowiedź: pole `B` z kodem błędu, który uniemożliwia wystawienie (0 = można). | s. 56–57 | `02 34 1C 4C 50 43 37 32 30 41 03` → `<GS>B0` | ZGODNE. Jakie kody LPC sprawdza: DOKUMENT MILCZY |
| `SER` | Bez pól. Odpowiedź: `J` = numer ostatnio wystawionego paragonu. | s. 84–85 | `02 31 1C 53 45 52 32 38 33 39 03` → `<GS>J4` | ZGODNE co do składni. **DOKUMENT MILCZY:** czy paragon anulowany dostaje numer, czy numeracja zaczyna się od nowa po raporcie dobowym. Paragon wskazuje się parą „numer doby, numer paragonu” (s. 87, 153–154), co sugeruje numerację w obrębie doby |
| `SQR` (online) | `A` rodzaj 1..21. Między innymi: 1 dobowy licznik paragonów, 2 dobowy licznik anulowanych, 6 numer doby, do której wpada bieżąca sprzedaż. | s. 163–164 | `A1`, `A2`, `A6` zgodnie | **ROZBIEŻNE między modelami:** s. 83 opisuje `SQR` dla urządzeń innych niż ONLINE, z innym znaczeniem rodzaju 5 i 10. Online: tylko s. 163–164. Czy licznik 1 obejmuje anulowane: DOKUMENT MILCZY |
| `SAR` | `C` rodzaj; dla ONLINE 1..8 bez 4. Rodzaj 1: kwoty paragonów od raportu dobowego. Rodzaj 5: wartość anulowanych. | s. 13, 84 | runda 1: nieobsługiwany. R2: `C1` (brutto, netto, podatek per stawka, `D`, `E`), `C3`, `C5`, `C4` → 12 | ZGODNE |
| `STR` | Totalizery A–G. | s. 85–86 | zgodnie | ZGODNE co do składni. Od kiedy liczone: DOKUMENT MILCZY |
| `RNR` | `A` = numer następnego raportu dobowego. | s. 88 | `<GS>A1` | ZGODNE |
| `FTR` | `A` = 7 subpól A–G. Stawka: liczba z 2 miejscami po przecinku, `=` zwolniona, `?` nieużywana. | s. 11–12, 50, 102 | `AA23,00^B8,00^…^G=` | ZGODNE |
| `ySR` (online) | `R` 1..3 opcjonalne. Odpowiedź: `S` = `A` numer zestawu, RS, `B` liczba szesnastkowa. Zestawy 1 i 2 mają bity do 127, zestaw 3 bity 0–31. Zestaw 2: 3 tryb szkoleniowy, 68 paragon otwarty, 71 paragon anulowany, 74 ostatnia transakcja poprawna, 79 raport dobowy do wykonania, 87 sprzedaż zablokowana, 90 działanie ograniczone, 115 raport dobowy zaległy. Zestaw 3: 0 trwa druk, 1 brak papieru, 2 awaria, 3 przerwany brakiem papieru wydruk czeka w drukarce, 4 głowica podniesiona, 5 drukarka sprawna, 6 papier się kończy. | s. 141, 156–163, 170–171 | `B00000000000004000000000000000000` = bit 74. R2: bity 3 (zestaw 2) i 3 (zestaw 3) emulowane | ZGODNE. Szerokość zapisu i zera wiodące: DOKUMENT MILCZY, więc parsować jako liczbę (p. s. 4). Słowo „transakcja” w opisie bitu 74 — czy obejmuje raport albo wydruk niefiskalny: DOKUMENT MILCZY |
| `YSR` | Zestawy 1..6 innych drukarek, inne numery bitów. | s. 44–48, 132 | — | ROZBIEŻNE z `ySR`. Na drukarce online używać tylko `ySR` |
| `YLE` | `T` = ostatni błąd rozkazu z komputera, `G` = opcjonalna informacja. Pozwala ustalić, dlaczego paragon anulowano. | s. 132–133 | po `SER`/`ySR` → `T0` | DOKUMENT MILCZY: czy kolejny poprawny rozkaz zeruje „ostatni błąd”. Emulator zeruje. Czytać zaraz po błędzie |
| `XHR` `w` | Ustawienia językowe: `A` = strona kodowa transmisji (`CP852`, `CP1250`, `MAZOVIA`). Rozkaz jest dostępny dla ONLINE. | s. 30, 51, 108, 113–114 | runda 1: nieobsługiwany. R2: `<GS>wACP1250` (wg ustawienia) | ZGODNE |
| `XHR` `n` | Ustawienia drukowania. SIGMA, MERA+ i nowsze mają w subpolu `C` długość linii generatora głównego. | s. 34, 108, 113 | R2: `C64`; pozostałe subpola — wartości emulatora | ZGODNE |
| `XTR` | Nazwa i numer modelu, wersja, grupa, podgrupa. | s. 114–115 | R2: pola `B`–`M`, model 999, grupa `FP`, podgrupa `EMU` (wybór) | ZGODNE. Numer modelu nie mówi, czy urządzenie jest „ONLINE”: s. 151 definiuje ONLINE bez odniesienia do numerów (DOKUMENT MILCZY) |
| `YiR` | Dla interfejsu (1 socket, 2 BT, 3 serial, 4 USB) zwraca usługę. Protokół na sockecie ma parametry: protokół (`ELZAB`/`STX`/`THERMAL`), port TCP 1..65534, host, tryb klient/serwer i szyfrowanie wł./wył. | s. 52, 151, 154–155, 172 | R2: `<GS>A1<GS>B1<GS>DASTX^B`port`^C`host`^D1^E0`; tryb klienta i szyfrowanie jako ustawienie | ZGODNE. Wartości domyślne: DOKUMENT MILCZY |

### 2.3 Paragon

| Rozkaz | Pola, typy, zakresy (własny opis) | Strony | Symulator (moje bajty) | Status |
|---|---|---|---|---|
| `LOR` | Bez pól. Opcjonalnie `C` (tryb blokowy, SIGMA/MERA+ i nowsze) oraz `Z` i `Y` (tylko e-paragon, kod QR; ONLINE_ver_2). Pominięcie `Z` daje papier i postać elektroniczną. | s. 57–58 | `02 39 1C 4C 4F 52 38 46 45 46 03` → pusty błąd | ZGODNE. Kody błędów nie są podane przy rozkazie (448 to lista błędów, błędy s. 3) |
| `LNP` NIP nabywcy | `O` = `A` NIP (1..długość linii, znaki drukowalne, przykład z kreskami) oraz opcjonalnie `B` linia dodatkowa. | s. 38, 73–74 | R2: przyjmowany przy otwartym paragonie (bez paragonu 449), NIP na wydruku | ZGODNE. Kiedy wysłać (przed pozycjami, po nich, przed `LCL`): DOKUMENT MILCZY — sterownik zaraz po `LOR`. R2: jest w `docs/elzab.md` |
| `LIT` | `G` pozycja, powtarzalne w jednym rozkazie. Pozycja: `A` nazwa, `B` stawka A–G, `C` ilość, `D` cena, `E` wartość liczona przez komputer. Opcjonalnie: `F` (1 normalna, **0 korekcyjna**), `G` jednostka do 6 znaków, `H` opis do 3 linii, `I` rabat lub narzut (`A` 1 rabat / 0 narzut, US, `B` kwota albo `C` procent, opcjonalnie US `D` opis), `J` wyłączenie z rabatu, `K` tylko apteka. Niezgodna wartość → 464 z wartością urządzenia. | s. 14, 21–22, 31, 50, 55, 60–64 | `…GAKARNET OPEN^BA^C1^D150,00^E150,00` i pozycja z rabatem `IA1~B1,00` → pusty błąd; `C3 D0,33 E1,00` → `464<GS>0,99` | ZGODNE. **Brak w `docs` (R2: opisane):** nazwa ma 1..długość linii znaków i drukarka ją przekształca (zamiana na wielkie litery; znak spoza liter, cyfr, `,` `.` `/` `\` → spacja; ciąg spacji → jedna), s. 14. Sposób zaokrąglenia: DOKUMENT MILCZY. Niepodzielność kilku pozycji w jednym rozkazie: DOKUMENT MILCZY |
| Długość nazwy | Długość linii = długość linii generatora głównego: 42 (D10, ZETA, MERA+, OMEGA), 48 (SIGMA 2″), 64 (SIGMA 3″ i ONLINE). | s. 8, 14, 30 | 65 znaków → `6<GS>GA` | **ROZBIEŻNE:** MERA w wersji ONLINE_ver_2 (s. 151) to jednocześnie MERA+ (42) i ONLINE (64). Sterownik R2: odczyt `XHR n C` przed płatnością |
| `LBP` | `K` = `A` numer płatności 1..7, `B` nazwa (1..długość linii − 22), `C` kwota, opcjonalnie `D` (1 płatność, 0 reszta), `G` (1 ustaw, 2 dodaj, 3 odejmij), `X` rodzaj online 1..10 bez 3 (1 gotówka, 2 karta, 4 bon, 5 czek, 6 kredyt, 7 przelew, 8 voucher, 9 mobilna, 10 inna; bez `X` gotówka). Nazwa inna niż rodzaj drukuje się w nawiasie. | s. 15, 32–33, 68–70; online s. 1–2 | `…KA1^BKARTA^C154,00^X2` → pusty błąd | ZGODNE. Znaczenie numeru 1..7 i to, czy `LBP` jest obowiązkowe przed `LCL`: DOKUMENT MILCZY. Wspólna długość nazwy: 20 (42 − 22) |
| `LCL` zamknięcie | `R` = `A` suma paragonu (kwota). Suma niezgodna → 465, bilans płatności → 475, bez pozycji → 482, suma zerowa → 1008. | s. 40, 79; błędy s. 3, 5 | `…RA154,00` → pusty błąd, SER +1, bit 74 | ZGODNE. R2: sterownik sprawdza dowody także po pustej odpowiedzi. **DOKUMENT MILCZY:** czy pusta odpowiedź znaczy „wydrukowany”, czy tylko „przyjęty” (przy `RRP`/`RPP` dokument wprost mówi, że to tylko przyjęcie rozkazu, s. 88, 165). Stan paragonu po 465/475: DOKUMENT MILCZY |
| `LCL` anulowanie | `R` = `B`. Subpola `A` i `B` się wykluczają. | s. 79–80 | `…RB` → pusty błąd; bez paragonu → 449 | ZGODNE. Czy anulowany zajmuje numer `SER`: DOKUMENT MILCZY |
| Brak papieru | W drukarce online pozycja albo zakończenie bez papieru **anuluje paragon**. | online s. 1 | 710, bit 71, SER bez zmian. R2: awaria `paperOutDuringPrint` → 711, bit 3 zestawu 3, `LCP` | **ROZBIEŻNE w PDF:** jednocześnie istnieją bit przerwanego brakiem papieru wydruku, który czeka w drukarce (s. 163), rozkaz wznowienia `LCP` bez wyłączenia ONLINE (s. 80) i błąd 711 o wstrzymanym wydruku (błędy s. 4). Papier, który skończy się **w trakcie** wydruku zamkniętego paragonu, nie jest opisany |
| Rozkaz z innego interfejsu | 483: transakcję otwarto przez inny interfejs; 484: z tego interfejsu nie wolno otwierać paragonu. | błędy s. 3 | — | ZGODNE (lista). Liczba połączeń TCP naraz: DOKUMENT MILCZY |

### 2.4 Raporty

| Rozkaz | Opis | Strony | Symulator | Status |
|---|---|---|---|---|
| `RRP` dobowy | `I` rodzaj (1 = dobowy fiskalny), `J` miejsce (1 = urządzenie). Pole `O` dla rodzaju 1 trzeba pominąć. Pozytywna odpowiedź znaczy tylko „przyjęty”. Druk na papierze zależy od ustawienia `daily_report_print`. | s. 152–154, 165–166 | `02 31 37 1C 52 52 50 1D 49 31 1D 4A 31 44 33 31 45 03` → pusty błąd, SER od 0 | ZGODNE. Potwierdzenie na urządzeniu, raport przy otwartym paragonie, raport zerowy: DOKUMENT MILCZY. Numeracja `SER` po raporcie: wybór emulatora (od nowa) |
| `RPP` okresowy | `E` rodzaj 1..8 bez 4 (1 szczegółowy, 2 i 8 rozliczeniowe, 3 skrócony, 5–7 zdarzeń). `F` zakres: `A` całość, `B` miesiąc RRMM, `C`/`D` numery, `E`/`F` daty. `G` tylko przy rozliczeniowym. `S` = 0 synchronicznie (domyślnie), 1 asynchronicznie. | s. 44, 152, 166 | `RPP\|E1\|FB` rrmm zgodnie | ZGODNE. Który raport kasuje bit 80 (raport miesięczny do wykonania): DOKUMENT MILCZY |

### 2.5 Środowisko i różnice modeli

| Temat | Co mówi PDF | Strony | Status |
|---|---|---|---|
| Port TCP | Dla ONLINE: parametr usługi „protokół” na interfejsie socket, 1..65534, **bez wartości domyślnej**. Do tego tryb klient/serwer i szyfrowanie. `<eth_ip_port>` dotyczy tylko MERA+ (`XHR F`). | s. 24, 154–155 | DOKUMENT MILCZY (wartość domyślna). Runda 1: `docs` powoływał się na `eth_ip_port` z s. 24 (pole MERA+). R2: `docs` opiera się na s. 154–155 |
| Tryb klienta | W trybie klienta drukarka sama łączy się z serwerem pod adresem z konfiguracji. | s. 24, 53, 154–155 | Sterownik, który tylko łączy się z drukarką, nie zadziała. R2: w `docs`, sterownik sprawdza `YiR` (tryb 1) |
| Szyfrowanie | Subpole szyfrowania (wł./wył.) istnieje. Sposób szyfrowania nie jest opisany. | s. 155 | DOKUMENT MILCZY. Przy włączonym sterownik musi odmówić — R2: odmawia (`YiR` `E1`) |
| Protokół na sockecie | Do wyboru `ELZAB`, `STX`, `THERMAL`. Dla D10/ZETA STX działa zawsze przez USB, Wi-Fi i BT. Dla socketu ONLINE ustawionego na inny protokół nie jest to opisane. | s. 52; zalety s. 4 | DOKUMENT MILCZY |
| Zerwanie połączenia | Los otwartego paragonu i rozkazu w toku nie jest opisany. | — | DOKUMENT MILCZY |
| Strona kodowa | `CP852`, `CP1250` albo `MAZOVIA`. Odczyt przez `XHR w`. Wartość domyślna nie jest podana. | s. 11, 30, 51, 108, 113–114 | DOKUMENT MILCZY (wartość domyślna). R2: sterownik czyta `XHR w` i koduje tą stroną |
| ONLINE a ONLINE_ver_2 | ver_2 dziedziczy wszystko po ONLINE i dodaje pola (`LOR Z/Y`, `LCD`, `dER`, `YJR`, rodzaje `RRP` 14 i 17). | s. 57, 86–88, 151–153 | ZGODNE. Sterownik używa części wspólnej |
| Zalecenie producenta | Producent zaleca swoje biblioteki zamiast bezpośredniego użycia protokołu. | zalety s. 2 | informacja |

## 3. Porównanie z `docs/elzab.md` (runda 1; stan po rundzie 2 w dopiskach „R2”)

Zgodne z PDF są: ramka, nagłówek i statusy; tabela rozkazów co do składni (`LPC`, `LOR`, `LIT`, `LBP`,
`LCL`, `SER`, `STR`, `SQR`, `RNR`, `FTR`, `ySR`, `YLE`, `RRP`, `RPP`); rodzaje płatności; bity `ySR`;
zasada „nie powtarzać rozkazu zmieniającego stan”; obsługa `SL`. Rozbieżności i braki:

1. **Krok 2 procedury „wynik nieznany”** każe po bicie 68 = 1 wysłać `LCL|RB` i wystawić paragon od nowa,
   ale nie każe sprawdzić odpowiedzi na `LCL|RB`. Patrz S1 w §4. **R2: poprawione** — wynik `RB`
   niczego nie rozstrzyga, po nim `ySR` i dowody; nigdy wystawienie od nowa.
2. **Krok 3** rozstrzyga samym `SER` i bitem 74. Nie porównuje numeru doby (`SQR A6`/`RNR`) ani liczników
   (`SQR A1`/`A2`, `SAR C1`/`C5`). Patrz S2 i S3. **R2: poprawione** — doba, `SER`, `A1`, `A2`,
   `SAR C1 E` i bit 74 przed i po.
3. **Krok 3 nie ma gałęzi „numer N + 1 i bit 74 = 0”.** Taki stan powstaje, jeśli anulowany paragon
   zajmuje numer, a dokument tego nie rozstrzyga. Patrz S4. **R2: poprawione** — każdy układ poza
   dwoma kompletami dowodów to „do sprawdzenia ręcznie”.
4. Akapit o samoczynnym anulowaniu bez papieru („nie ma czego dokończyć”) przeczy s. 80, 163
   i błędy s. 4. Patrz S5. **R2: poprawione** — każdy błąd po `LCL|RA` to rozstrzyganie, bit 3
   zestawu 3 = 1 daje „ręcznie”.
5. Sekwencja nie sprawdza: trybu szkoleniowego (zestaw 2, bit 3), blokady sprzedaży (87, 90), zaległego
   raportu (79, 115) ani `LPC`. `LPC` stoi w tabeli, ale nie w sekwencji. **R2: poprawione** —
   kontrola przed płatnością (bity 3, 68, 79, 87, 90, 115; zestaw 3: 1–4, 5; `LPC`).
6. Brak: NIP nabywcy (`LNP`, s. 73–74), limitów długości nazwy i nazwy płatności (s. 8, 14, 15, 30)
   i przekształcenia nazwy przez drukarkę (s. 14). **R2: poprawione.**
7. Strona kodowa: brak odczytu `XHR w`. Port: zła podstawa (`eth_ip_port`, s. 24). Brak trybu
   klienta i szyfrowania (s. 154–155). **R2: poprawione** (`XHR w`, `YiR`, s. 154–155).
8. `YLE` w procedurze odzyskiwania stoi po `ySR` i `SER`. Dokument nie mówi, czy one nie nadpiszą
   ostatniego błędu, a emulator nadpisuje (`T0`). **R2:** `YLE` wypadł z procedury.
9. Brak zasady: odpowiedź z innym `command_id` niż wysłany albo ze statusem ≠ `SA` to nie odpowiedź na
   ten rozkaz. Dokument wiąże odpowiedź z rozkazem przez id (p. s. 7). **R2: poprawione** — ramka
   z innym id pomijana, status ≠ `SA` = rozkaz nie wykonany.
10. `RRP`: w tabeli brak uwagi, że pozytywna odpowiedź znaczy tylko przyjęcie rozkazu (s. 165).
    W sekcji o miejscach, w których dokument milczy, jest za to dobra zasada `RNR` przed i po.
    **R2: poprawione.**

Emulator (`src/elzab`) w każdym miejscu, w którym PDF milczy, ma komentarz „wybór”. Sprzeczności z
wyraźnym zapisem PDF nie znalazłem. Nie obsługuje jednak `XHR`, `XTR`, `YiR`, `SAR` ani `LNP`
(odpowiada błędem 1). Kontroli, które zalecam w §5, nie da się więc sprawdzić e2e na emulatorze —
tylko testami na dosłownych bajtach (reguła, pkt 5). `bun test src/elzab`: 36 pass, 0 fail.
**R2:** emulator obsługuje `XHR` (`w`, `n`), `XTR`, `YiR`, `SAR`, `LNP` i `LCP`; kontrole z §5 idą
e2e przez klienta referencyjnego, a ramki klienta są porównywane z bajtami z §6.

## 4. Sekwencja paragonu i „wynik nieznany” pod każdą reakcją dopuszczoną przez PDF

| # | Reakcja dopuszczona przez PDF | Co robi procedura z `docs/elzab.md` | Skutek |
|---|---|---|---|
| S1 | `LCL\|RA` w toku, połączenie zerwane. Odczyt `ySR` z nowego połączenia trafia przed zakończeniem `LCL`, więc bit 68 = 1. Współbieżność między połączeniami nie jest opisana. | `LCL\|RB`. Ono trafia już po zamknięciu i dostaje 449. Procedura i tak każe „cały paragon od nowa”. | **DRUGI PARAGON.** Po `RB` wymagać pustego błędu i ponownie `ySR` bit 68 = 0. 449 → krok 3, nigdy ponowienie |
| S2 | N = 0 (pierwszy paragon w dobie). Nasz paragon wyszedł. Raport dobowy z menu albo z innej aplikacji przyszedł przed odczytem. Numeracja od nowa w dobie jest możliwa (s. 87, 153–154). | `SER` = 0 = N → „nie wyszedł, od nowa”. Bit 74 = 1 jest pominięty. | **DRUGI PARAGON** (odtworzone na emulatorze: `SER J0`, bit 74). Porównywać parę (numer doby z `SQR A6`, `SER`); zmiana numeru doby → „do sprawdzenia ręcznie” |
| S3 | Nasz `LCL` → 710, odpowiedź zgubiona. Paragon anulowany. Potem cudzy paragon (menu, inna aplikacja; błędy s. 3 zna kilka interfejsów). | `SER` = N + 1, bit 74 = 1 → „wyszedł” | **FAŁSZYWY SUKCES** (odtworzone na emulatorze). Sprawdzać różnice `SQR A1`/`A2` i `SAR C1` przed i po: dokładnie +1 paragon, +0 anulowanych i +nasza kwota; inaczej „do sprawdzenia ręcznie” |
| S4 | Anulowany paragon zajmuje numer (dokument milczy). | N + 1 i bit 74 = 0 — gałęzi brak | Zależy od implementacji. Bezpiecznie: „do sprawdzenia ręcznie”, bez powtórki |
| S5 | Papier kończy się w trakcie wydruku zamkniętego paragonu. Odpowiedź 710/711, bit 3 zestawu 3, wznowienie `LCP` (s. 80, 163; błędy s. 4). | „brak papieru anuluje” → wystaw od nowa | **Możliwy DRUGI PARAGON**, jeśli paragon jest już w pamięci chronionej. Każdy błąd po `LCL\|RA` traktować jak wynik nieznany. Bit 3 zestawu 3 = 1 → „do sprawdzenia ręcznie” |
| S6 | Spóźniona odpowiedź na poprzedni rozkaz (np. `LIT` po timeoucie). | `docs` nadaje nowe id, ale nie każe odrzucać cudzych | Bez kontroli id odpowiedź `LIT` zostanie wzięta za `LCL` → **FAŁSZYWY SUKCES**. Odrzucać odpowiedź o id ≠ wysłanemu. Id nie mogą się powtarzać po restarcie sterownika |
| S7 | Błąd `LIT` z kilkoma pozycjami. Niepodzielność nie jest opisana, a drukarka może paragon anulować (zalety s. 3). | „po odmowie sprawdza `ySR`” | Bez drugiego paragonu, jeśli po każdym błędzie `LIT` jest `LCL\|RB` i potwierdzenie bitem 68 = 0. Jedna pozycja na rozkaz upraszcza |
| S8 | Pozycja bez papieru → auto-anulowanie (online s. 1) | bit 71, od nowa | Bezpieczne, jeśli N jest czytane przed każdą próbą |
| S9 | `SL` | czeka i ponawia | Bezpieczne: według p. s. 9 rozkaz nie został przyjęty |
| S10 | Tryb szkoleniowy (zestaw 2, bit 3) | nie sprawdza | **FAŁSZYWY SUKCES** w sensie prawnym (wydruk niefiskalny) |
| S11 | `LCL\|RA` → 465/475 (suma, bilans). Stan paragonu nie jest opisany. | brak gałęzi | Bez drugiego paragonu, jeśli: `ySR`; bit 68 = 1 → `RB`; potem procedura |
| S12 | `YLE` czytany po innych rozkazach | przyczyna = 0 | Tylko komunikat; bez wpływu na pieniądze |

## 5. „Dokument milczy”, od którego zależy, czy druk ruszy — rozstrzygnięcie nieszkodliwym odczytem

| Niewiadoma | Odczyt nieszkodliwy | Czy dokument gwarantuje rozstrzygnięcie |
|---|---|---|
| Zakres CRC (z FS / bez) | (a) Przy pierwszej odpowiedzi policzyć sumę w obu wariantach. Pasuje dokładnie jeden. (b) `SER` w dwóch wariantach sumy: zły wariant daje ciszę. | **Tak.** Zła suma = brak odpowiedzi (p. s. 8). `SER` niczego nie zmienia (s. 84). Odpowiedzi mają tę samą budowę ramki (p. s. 5). Nigdy nie sondować rozkazem zmieniającym stan |
| Wielkość liter sumy | wysyłać wielkie, przyjmować obie | **Tak** (p. s. 4) |
| `receiver_status` | wysyłać `ALL` albo pusty | **Tak** (p. s. 6, s. 7), bez sondy |
| Port, tryb, szyfrowanie | Port i tryb zna tylko konfiguracja: bez połączenia nie ma odczytu. Po połączeniu `SER` → odpowiedź potwierdza STX. Potem `YiR\|A1` podaje protokół, port, tryb i szyfrowanie. | **Częściowo.** Cisza nie rozróżnia złego portu, innego protokołu, szyfrowania i trybu klienta. Sterownik odmawia przed sprzedażą. `YiR` istnieje tylko dla ONLINE (s. 172) |
| Czy urządzenie jest ONLINE | `ySR`: odpowiedź → ONLINE albo INFIS; błąd 1 → nie | **Tak.** Nieznany rozkaz daje błąd 1 (s. 54) |
| Strona kodowa | `XHR\|w` → `A` = strona | **Tak** (s. 108, 113–114). Albo nazwy w czystym ASCII — to działa przy każdej stronie |
| Długość nazwy | `XHR\|n` subpole `C`; inaczej 42 | **Tak** dla SIGMA/MERA+ i nowszych (s. 34). 42 to minimum z s. 8 |
| Możliwość sprzedaży | `LPC`, `FTR`, `ySR` zestaw 2 (3, 79, 87, 90, 115) i zestaw 3 (1, 2, 4, 5) | **Tak** co do odczytu. Które warunki `LPC` obejmuje — milczy, więc sprawdzać wszystkie bity |
| Numeracja `SER` po anulowaniu i po raporcie | para (`SQR A6`, `SER`) oraz `SQR A1`/`A2` i `SAR C1` przed i po | **Nie wprost.** Liczniki pokazują, co się zmieniło, ale ich związek z `SER` nie jest opisany. Niezgodność → „do sprawdzenia ręcznie” |

## 6. Przykładowe bajty (mój skrypt, nagłówek = sam `command_id`, CRC z FS)

Wszystkie wysłałem dosłownie do emulatora. Odczyty i paragon dały pusty błąd. `XHR`, `YiR`, `SAR`
i `LNP` dały błąd 1, bo emulator (runda 1) ich nie znał. R2: test „ramki klienta = bajty z macierzy”
w `src/elzab/reference-client.test.ts` porównuje z tą tabelą wiersze 1, 2, 4, 5, 6, 7, 10, 13, 14,
15 i 18. Kolumna „bez FS” to suma do testu negatywnego.

| id | Dane (`\|` GS, `^` RS, `~` US) | CRC | CRC bez FS | Bajty |
|---|---|---|---|---|
| 1 | `SER` | 2839 | 804D | `02 31 1C 53 45 52 32 38 33 39 03` |
| 2 | `ySR\|R2` | A2EC | 6DA0 | `02 32 1C 79 53 52 1D 52 32 41 32 45 43 03` |
| 3 | `ySR\|R3` | AEEC | 6D71 | `02 33 1C 79 53 52 1D 52 33 41 45 45 43 03` |
| 4 | `LPC` | 720A | 16B2 | `02 34 1C 4C 50 43 37 32 30 41 03` |
| 5 | `XHR\|w` | 95B9 | 6FDB | `02 35 1C 58 48 52 1D 77 39 35 42 39 03` |
| 6 | `YiR\|A1` | 057F | F977 | `02 36 1C 59 69 52 1D 41 31 30 35 37 46 03` |
| 7 | `SQR\|A6` | 645E | 9487 | `02 37 1C 53 51 52 1D 41 36 36 34 35 45 03` |
| 8 | `RNR` | D9B3 | EC18 | `02 38 1C 52 4E 52 44 39 42 33 03` |
| 9 | `LOR` | 8FEF | 8678 | `02 39 1C 4C 4F 52 38 46 45 46 03` |
| 10 | `LNP\|OA5260250995` | 841D | 49E2 | `02 31 30 1C 4C 4E 50 1D 4F 41 35 32 36 30 32 35 30 39 39 35 38 34 31 44 03` |
| 11 | `LIT\|GAKARNET OPEN^BA^C1^D150,00^E150,00` | C7FC | 898C | `02 31 31 1C 4C 49 54 1D 47 41 4B 41 52 4E 45 54 20 4F 50 45 4E 1E 42 41 1E 43 31 1E 44 31 35 30 2C 30 30 1E 45 31 35 30 2C 30 30 43 37 46 43 03` |
| 12 | `LIT\|GAWODA^BA^C2^D2,50^E5,00^IA1~B1,00` | 946F | 5B68 | `02 31 32 1C 4C 49 54 1D 47 41 57 4F 44 41 1E 42 41 1E 43 32 1E 44 32 2C 35 30 1E 45 35 2C 30 30 1E 49 41 31 1F 42 31 2C 30 30 39 34 36 46 03` |
| 13 | `LBP\|KA1^BKARTA^C154,00^X2` | 9B25 | 21A7 | `02 31 33 1C 4C 42 50 1D 4B 41 31 1E 42 4B 41 52 54 41 1E 43 31 35 34 2C 30 30 1E 58 32 39 42 32 35 03` |
| 14 | `LCL\|RA154,00` | 8471 | BDE5 | `02 31 34 1C 4C 43 4C 1D 52 41 31 35 34 2C 30 30 38 34 37 31 03` |
| 15 | `LCL\|RB` | 7F37 | DFD7 | `02 31 35 1C 4C 43 4C 1D 52 42 37 46 33 37 03` |
| 16 | `YLE` | 95EE | 6C57 | `02 31 36 1C 59 4C 45 39 35 45 45 03` |
| 17 | `RRP\|I1\|J1` | D31E | 57CD | `02 31 37 1C 52 52 50 1D 49 31 1D 4A 31 44 33 31 45 03` |
| 18 | `SAR\|C1` | D4C6 | 2D3B | `02 31 38 1C 53 41 52 1D 43 31 44 34 43 36 03` |
| 19 | `FTR` | 5CC1 | B02F | `02 31 39 1C 46 54 52 35 43 43 31 03` |

## 7. Wniosek

Na tej dokumentacji da się napisać sterownik, który albo drukuje poprawnie, albo odmawia przed
pobraniem pieniędzy. Warunek: wszystkie warunki statyczne rozstrzyga nieszkodliwymi odczytami
z gwarancją dokumentu (§5) przed płatnością. Są to: zakres CRC, odbiorca, ONLINE, strona kodowa,
długość nazwy, stawki, `LPC` i bity statusu.

Dwóch rzeczy żaden dokument nie wyklucza: zdarzenia **po** pobraniu pieniędzy (koniec papieru, utrata
połączenia w trakcie `LCL`) oraz numeracji `SER` przy anulowaniu i raporcie dobowym. Wtedy sterownik
może tylko poprawnie powiedzieć „wyszedł”, „nie wyszedł” albo „do sprawdzenia ręcznie”, nigdy nie
ponawiając automatycznie.

Procedura z `docs/elzab.md` w obecnym brzmieniu tego nie spełnia: S1, S2 i S5 dają drugi paragon,
a S3, S6 i S10 fałszywy sukces.

## 8. Stan po rundzie 2 — klient referencyjny pod scenariuszami z §4

Klient: `src/elzab/reference-client.ts` (wzór dla sterownika Dart). Testy:
`src/elzab/reference-client.test.ts`, każda reakcja odtworzona awarią emulatora. Procedura:
`docs/elzab.md` §1–3. „Wyszedł” wymaga kompletu: `SER` +1, `SQR A1` +1, `SQR A2` +0, `SAR C1 E`
+ suma, bit 74 = 1, ta sama doba, bit 3 zestawu 3 = 0. „Nie wyszedł”: odpowiedź z błędem albo jej
brak i `SER`, `A1`, `SAR C1 E` bez zmian, `A2` +0 lub +1. Reszta — „do sprawdzenia ręcznie”.

| # | Awaria emulatora | Wynik klienta | Status |
|---|---|---|---|
| S1 | `lateCommit`: `LCL` kończy się po odczycie z nowego połączenia, `RB` → 449 | wyszedł, jeden paragon | ZGODNE (bez drugiego paragonu) |
| S2 | `dropAfterCommit` + `dailyAfterCommit`, pierwszy paragon doby | ręcznie (zmiana doby) | ZGODNE |
| S3 | `paperOutOn: LCL` + `foreignReceipt` | ręcznie (anulowane +1) | ZGODNE (bez fałszywego sukcesu) |
| S4 | `paperOutOn: LCL` + `cancelTakesNumber` | ręcznie | ZGODNE |
| S5 | `paperOutDuringPrint` (711, bit 3 zestawu 3) | ręcznie | ZGODNE |
| S6 | `staleReply` (stara odpowiedź przed każdą) | ramka pominięta; z `paperOutOn: LCL` — nie wyszedł | ZGODNE |
| S7 | `refuseCommand: LIT` | nie wyszedł (anulowany, bit 68 = 0) | ZGODNE |
| S8 | `paperOutOn: LIT` | nie wyszedł; po wymianie papieru następny wychodzi | ZGODNE |
| S9 | `busy` (`SL` na wszystko) | odmowa przed płatnością | ZGODNE |
| S10 | `training` | odmowa przed płatnością | ZGODNE |
| S11 | `refuseCommand: LCL` 475 (także `RB` odrzucone) | ręcznie (paragon dalej otwarty) | ZGODNE |
| S12 | `YLE` | wypadł z procedury | — |

Nadal DOKUMENT MILCZY i nie da się tego rozstrzygnąć odczytem: numeracja `SER` przy anulowaniu
i raporcie, znaczenie pustej odpowiedzi na `LCL`, zdarzenia po pobraniu pieniędzy. Sterownik
odpowiada na nie wynikiem „do sprawdzenia ręcznie”, nigdy powtórką.

## 9. E-paragon (eReceipt) — macierz funkcja → strona → stan symulatora

Dopisane w zleceniu TO-2019. Źródło: `elzab-stx-drukarki.pdf` ed. 0.37 (własne opisy, bez cytatów); numery stron jak w §2.
Wymaga drukarki ONLINE_ver_2 lub nowszej (oraz DF6/INFIS). Testy: `src/elzab/edoc.test.ts` (ramki bajt po bajcie), scenariusze wspólne S8
(`src/core/scenarios.test.ts`), klient `src/elzab/reference-client.ts`. Kolumna „Status”: ZGODNE — dokument rozstrzyga, a symulator robi to samo;
DOKUMENT MILCZY — wybór symulatora w wariancie najgorszym dla sterownika, sterownik nie może na tym polegać. Dwa rodzaje ustawień symulatora:
**wybór domyślny = wariant gorszy** (`edocYjrLagReads` = 1, `edocServerAcceptsAll`, trwałość danych klienta po paragonie) oraz **awaria na przełączniku,
domyślnie wyłączona** (`edocServiceOff`, `edocServerDown`, `edocBadId`) — S8 włącza je jawnie.

| Funkcja | Rozkaz i pola | Strona | Symulator | Status |
|---|---|---|---|---|
| dane klienta dla e-paragonu | `LCD` + `A`(`A` typ 1–6 `B` wartość `C` bit druku), wiele w jednej ramce | 86–87, typy 42–43 | ZGODNE: typ 1–6 (inaczej 12), telefon ≤ 20 znaków, reszta ≤ 200 (inaczej 6), ponowny typ nadpisuje, pusta wartość kasuje | ZGODNE |
| wymagane pola danej | `A`, `B`, `C` | 86 | wszystkie trzy wymagane (brak → 2), nieznane pole → 3 | DOKUMENT MILCZY (nie oznacza opcjonalnych) |
| atomowość `LCD` z wieloma danymi | — | 86 | błąd jednej danej odrzuca całość | DOKUMENT MILCZY |
| trwałość danych po paragonie | — | 86 | dane zostają po zamknięciu i anulowaniu, do skasowania pustą wartością | DOKUMENT MILCZY (wybrany wariant gorszy dla sterownika). **Wymóg twardy dla sterownika:** `LCD` kasujący wszystkie typy 1–6 przed każdą sprzedażą (także bez e-paragonu) i po anulowaniu; test S12 w `reference-client.test.ts` |
| wydruk danych klienta | bit `C` = 1 | 42–43 | napis wg typu + wartość w jednej linii, na końcu paragonu | DOKUMENT MILCZY (miejsce i układ linii) |
| paragon tylko elektroniczny | `LOR` + `Z`1 | 57–58 | papier nie wychodzi, numer i liczniki jak zwykle | ZGODNE (brak `Z` = papier i e-postać) |
| kod QR z linkiem | `LOR` + `Y`1 | 57–58 | na papierze kod i link własnego kształtu | ZGODNE co do pola; format linku DOKUMENT MILCZY |
| odczyt linku | `dER` bez pól lub `A` + `B` | 87 | link tylko dla paragonu z wydrukowanym kodem; inaczej błąd 466 | ZGODNE (warunek); kod błędu DOKUMENT MILCZY |
| JWS paragonu | `dJR` | 87 | poza zakresem: błąd 1 | — nieobsługiwane |
| status dostarczenia | `YJR` + `A` | 88 | `A<numer>` RS `B<doba>` ostatniego dostarczonego; zera przed pierwszym | ZGODNE (kształt) |
| `YJR`: które paragony przyjmuje serwer | — | 88 (decyduje Serwer Producenta, np. tylko z NIP; anulowane nie aktualizują) | domyślnie wszystkie, także bez danych klienta (`edocServerAcceptsAll`); wyłączony = tylko z danymi klienta | DOKUMENT MILCZY (wariant gorszy: `YJR` nie dowodzi dostarczenia do klienta) |
| `YJR`: kiedy się aktualizuje | — | 88 | domyślnie po pierwszym odczycie po sprzedaży (`edocYjrLagReads` = 1; 0 = natychmiast przy `LCL`) | DOKUMENT MILCZY (wariant gorszy: jeden odczyt bez zmiany nie dowodzi porażki) |
| kod klienta MF (typ 3/4) | rozpoznawany po długości i sumie kontrolnej | 87 | brak walidacji, przyjmuje każdy tekst ≤ 200 znaków | DOKUMENT MILCZY (długość i algorytm sumy niepodane) |
| stan usługi | `YSS` + `A` 1/2 | 141, typy 41 | 1 „eReceipt” 0/1, 2 „extendedQR” zawsze 0 | ZGODNE |
| odczyt kodu QR po paragonie | `LQR` | 165 | poza zakresem: błąd 1 | — nieobsługiwane |
| awaria: usługa wyłączona | przełącznik strony | — | `YSS` stan 0; `LCD`, `LOR` przyjęte; `LCL` OK, `YJR` bez zmian, przy `Z`1 bez papieru | DOKUMENT MILCZY |
| awaria: serwer nieosiągalny / odrzuca dane | przełączniki strony | błędy s. 5 (11502, 721) | `LCL` OK, `YJR` bez zmian, przy `Z`1 bez papieru; kody 11502/721 nie są zwracane | DOKUMENT MILCZY |
| zerwanie po zamknięciu paragonu | istniejąca awaria `dropAfterCommit` | — | e-dokument i paragon powstają raz; po powrocie `SER`, `RNR`, `YJR` mówią prawdę | — |
| `Z`1 bez papieru w drukarce | — | online s. 1 | paragon nadal anulowany (710) | DOKUMENT MILCZY (brak wyjątku dla „tylko elektronicznie”) |

Przełączniki scenariuszy `edocServerAcceptsAll` i `edocYjrLagReads` — tabela w [elzab.md](elzab.md) („Przełączniki scenariuszy ELZAB”).

Nieobsługiwane w symulatorze (konfiguracja, nie sprzedaż): ustawienia generowania i druku linku QR w trybach tekstowym/graficznym
(s. 43–44 pojęcia `<qr_code_with_link_to_eReceipt_*>`), konfiguracja serwerów i usług, `dJR`, `LQR`.
