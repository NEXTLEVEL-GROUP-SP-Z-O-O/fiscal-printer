# Zgodność POSNET Online z dokumentacją producenta — e-paragon

Plik powstał w zleceniu TO-2019 i na razie obejmuje tylko e-paragon (eDokument). Źródło: POSNET POT-I-DEV-37 (lokalnie w `specs/`, poza
repo), własne opisy z numerami stron, bez cytatów. Opis działania i lista wyborów: [posnet.md](posnet.md) (sekcja „E-paragon”).
Testy: `src/posnet/edoc.test.ts` (ramki bajt po bajcie, CRC-16/XMODEM liczone poza emulatorem, wartość kontrolna `123456789` = `31C3`),
scenariusze wspólne S8 (`src/core/scenarios.test.ts`). Klienta referencyjnego POSNET w repo nie ma.

Statusy: **ZGODNE** — dokument rozstrzyga i symulator robi to samo; **DOKUMENT MILCZY** — wybór symulatora w wariancie najgorszym dla
sterownika, sterownik nie może na tym polegać; **NIEOBSŁUGIWANE** — polecenie konfiguracyjne, symulator odpowiada jak na nieznany rozkaz.

Przy DOKUMENT MILCZY rozróżniam dwa rodzaje ustawień symulatora (tabela w [posnet.md](posnet.md), „Przełączniki scenariuszy POSNET”):
**wybór domyślny = wariant gorszy** — symulator startuje w wariancie gorszym dla sterownika (`edocSendDelaySeconds` > 0; `edocBoolFormat` to jedna
z postaci dopuszczonych przez dokument) i sterownik ma przechodzić testy w tym wariancie; **awaria na przełączniku, domyślnie wyłączona** —
zdarzenie, które drukarka zgłasza tylko przy usterce (`edocTrendError` + `edocTrendErrorWhen`, awarie serwera i usługi); nie jest to zwykłe
zachowanie, więc bez przełącznika nie występuje, a wspólny scenariusz S8 (`src/core/scenarios.test.ts`) włącza je jawnie.

## Macierz: funkcja → strona → stan symulatora

| Funkcja | Polecenie | Strona | Symulator | Status |
|---|---|---|---|---|
| odczyt konfiguracji domyślnego serwera | `eparagondefaultget` | 328 | zwraca adres, `ct`, `tp` (gdy ustawiony), flagi, `ts`, `tt` | ZGODNE (pola); pominięcie pustego `tp` i wartości domyślne — DOKUMENT MILCZY |
| ustawienie konfiguracji | `eparagondefaultset` | 329–330 | adres: przedrostek `https://` dopisany, 72/80 znaków (`?4259`), pusty (`?4272`), `ct` 0–2 (`?4260`), `tp` 40 szesnastkowych (`?4271`), `ts` 0–120 | ZGODNE; co jest „nieprawidłowym adresem” (4255) DOKUMENT MILCZY |
| stan usługi | `eparagonstatusget/set` | 331–332 | `st` 0/1 (albo T/N, Y/N, t/n — `edocBoolFormat`); przełącznik awarii wymusza 0 | ZGODNE (wejście); postać BOOL w odpowiedzi — DOKUMENT MILCZY |
| deklaracja IDZ przed paragonem | `eparagonidznext` | 334 | zwraca `ha`; druga deklaracja → `?4258`; `id` ≤ 128 znaków (dłuższy: `ERR er10`); `ad` z regułą 72/80 i dopisaniem `https://` | ZGODNE (pola, `ha`, położenie w transakcji); numer 4258 to dopasowanie po nazwie błędu, reguła 72/80 dla `ad` i błąd dla `id` > 128 — DOKUMENT MILCZY (dokument podaje przy idznext tylko ≤ 80); kiedy deklaracja wygasa — DOKUMENT MILCZY (przeżywa anulowanie) |
| deklaracja dla ostatniego paragonu | `eparagonidzprev` | 335 | poza transakcją; błędy 2038, 4000, 2917, 4257, 4258 | ZGODNE (poza transakcją); przyporządkowanie błędów DOKUMENT MILCZY |
| skasowanie deklaracji | `eparagonidzcancel` | 333 | kasuje; bez deklaracji — potwierdzenie | DOKUMENT MILCZY (bez deklaracji) |
| odczyt rekordu bufora | `eparagonbufferget` | 345–346 | 12 pól rekordu; nieznany `hd` → `?2063` | ZGODNE; nieznany `hd` DOKUMENT MILCZY |
| kasowanie bufora | `eparagonbufferdelall`, `…delrec` | 347, 348 | j.w. | ZGODNE |
| nadpisywanie, wolne miejsca, podsumowanie | `eparagonbufferoverrideset/get`, `…freecntget`, `…summaryget` | 355–356, 357, 358 | pojemność 500; chronione ostatnie 10 rekordów st 1 i 3; przykład ze s. 358 odtworzony co do bajta | ZGODNE |
| test połączenia | `eparagonconnectiontest` | 352 | `ap0 ht200 cu0`; awaria serwera → `?4275` | ZGODNE (pola); awaria — dokument dopuszcza oba warianty |
| raport konfiguracji | `eparagonrep` | 228 | wydruk konfiguracji i stanu bufora na taśmie | ZGODNE (układ wydruku własny) |
| wysyłka przy `trend` | — | 330 uw. 5, 345–346 | sukces: `st1`, bez papieru; serwer nieosiągalny: `st2`, papier; wyłączona usługa i zły identyfikator: `st3`, papier | uwaga 5 (papier przy nieudanej wysyłce) ZGODNE; **brak papieru przy udanej wysyłce to wniosek, nie fakt** — DOKUMENT MILCZY; reszta DOKUMENT MILCZY |
| czas wysyłki, stan „w trakcie” | `trend` z IDZ; rekord `st0` | 15, 330 (`tt` domyślnie 30 s, do 120 s), 345–346, 450 (4256) | **wybór domyślny = wariant gorszy:** odpowiedź po próbie wysyłki — serwer bez odpowiedzi 30 s (`tt`), serwer osiągalny 2 s, wyłączona usługa 0; w tym czasie rekord `st0`, `idznext`/`idzprev` → `?4256`; `edocSendDelaySeconds` zmienia czas | DOKUMENT MILCZY (po jakim czasie, czas przy serwerze osiągalnym i które polecenia zwracają 4256) |
| błędy 4251–4254 | `trend` z IDZ (wybór; s. 450 nie wskazuje polecenia) | 450 | **awaria na przełączniku, domyślnie wyłączona:** `edocTrendError` + `edocTrendErrorWhen` (po wydruku / przed wydrukiem) | DOKUMENT MILCZY (które polecenie, kiedy względem wydruku); sterownik nie wnioskuje z błędu `trend`, że paragon nie wyszedł |
| `ex` | `eparagondefaultset` / `get` | 329 | przyjmuje, odsyła zapisaną wartość | DOKUMENT MILCZY (pole ignorowane, należy wysyłać 0) |
| zerwanie / cisza po `trend` | awarie `dropAfterTrend`, `silentAfterTrend` | — | rekord czytelny po ponownym połączeniu przez `ha` | — |
| serwery dodatkowe, harmonogram, grafika, kontekst bufora | `eparagonserver*`, `…schedule*`, `…graphicsend/all`, `…buffercontext*` | 336–344, 349–351, 353–354 | odpowiedź `er1` jak na nieznany rozkaz | NIEOBSŁUGIWANE |

## Niejednoznaczności POSNET istotne dla sterownika kasowego

1. Czy e-paragon wymaga wcześniejszej konfiguracji serwera i umowy z operatorem — symulator domyślnie ma ją gotową. Sterownik czyta
   `eparagonstatusget` i `eparagondefaultget` przed sprzedażą.
2. Co drukarka robi z paragonem **bez** deklaracji IDZ przy aktywnej usłudze — dokument milczy; symulator drukuje zwykły paragon.
3. Czy „tylko elektroniczny” jest możliwy przy nieosiągalnym serwerze — uwaga 5 przy `eparagondefaultset` (s. 330) mówi, że przy
   nieudanej wysyłce paragon drukuje się; symulator tak robi. Że POSNET nie ma wariantu „papier + e-dokument na żądanie” przy udanej wysyłce, wnioskujemy z braku takiego parametru — to wniosek, nie stwierdzenie dokumentu.
4. Zachowanie przy wyłączonej usłudze i zdeklarowanym IDZ (symulator: paragon na papierze, rekord `st3`) oraz przy odrzuconym identyfikatorze
   (`st3`, `hc400`) — dokument nie podaje kodów poza `0`/`200`.
5. Czas życia deklaracji IDZ po `prncancel` i odmowie `trend`.
6. Harmonogram ponowień (s. 342–343) nie jest emulowany — rekord `st2` zmienia stan dopiero na przełączniku „ponów teraz” albo w teście.
7. Czas odpowiedzi na `trend` z deklaracją IDZ: tryb synchroniczny odsyła odpowiedź po wykonaniu (s. 15), a uwaga 5 (s. 330) wiąże wydruk z upływem
   `tt` (domyślnie 30 s, do 120 s, plus `ts`, domyślnie 15 s na s. 329 — łącznie do 45 s; symulator świadomie bierze samo `tt`, sterownik ma
   mieć limit odczytu powyżej `tt`+`ts`). Prawdziwa drukarka może milczeć do `tt` — symulator domyślnie odpowiada po próbie wysyłki:
   przy serwerze bez odpowiedzi po `edocSendDelaySeconds` = 30 s (wartość `tt` z dokumentu), przy serwerze osiągalnym po 2 s (dokument nie podaje
   czasu przy serwerze osiągalnym — **wybór**, niezerowy, bo prawdziwa wysyłka nigdy nie jest natychmiastowa), przy wyłączonej usłudze od razu. Sterownik
   z krótkim limitem odczytu nie uznaje ciszy za zerwanie. Skrócenie na potrzeby testów i uruchomienia: `--time-scale` w `src/main.ts`, `timeScale` w
   `startPosnet`, `Printer.edocTimeScale` — mnoży czas oczekiwania i moment zmiany `st0` → wynik, bez zmiany semantyki.
8. Stan „w trakcie wysyłki”: rekord `st0` i błąd 4256 (s. 345–346, 450). Dokument nie podaje, które polecenia zwracają 4256 ani jak długo `st0` trwa;
   symulator (domyślnie, `edocSendDelaySeconds` > 0) odmawia `eparagonidznext` i `eparagonidzprev` i kończy wysyłkę po upływie czasu zegara drukarki.
9. Błędy 4251 (wysyłanie danych), 4252–4253 (plik) i 4254 (podpis): s. 450 podaje nazwy, nie wskazuje polecenia ani kolejności względem wydruku.
   `edocTrendError` + `edocTrendErrorWhen` odtwarzają oba skrajne warianty: błąd PO wydruku (papier wyszedł, e-dokument nie — sterownik ponawiający
   sprzedaż z powodu błędu `trend` wydrukowałby drugi paragon) i PRZED (nic nie wyszło, transakcja otwarta).
10. Postać BOOL w odpowiedziach: s. 14 dopuszcza na wejściu 1 t T Y y oraz 0 n N; dokument nie mówi, jak drukarka zapisuje BOOL w odpowiedzi.
    `edocBoolFormat` (1/0, T/N, Y/N, t/n); klient scenariuszy czyta wszystkie dopuszczone postaci (`src/posnet/scenario-client.ts`).
11. `eparagonidznext`: `ad` ≤ 80 (s. 334) bez reguły 72/80 ani dopisania przedrostka; `id` > 128 znaków — który błąd. Szczegóły: [posnet.md](posnet.md), wybory 18–19.
12. `eparagondefaultget`: czy pusty odcisk `tp` jest w odpowiedzi (symulator pomija).
13. `eparagonidznext` zdeklarowany dwukrotnie → numer błędu 4258 to dopasowanie po nazwie błędu, nie opis polecenia.
14. Udana wysyłka nie drukuje papieru i brak wariantu „papier + e-dokument” (punkt 3) to wnioski z braku parametru, nie stwierdzenia dokumentu.

## Ustawienia i przełączniki scenariuszy

Tabela nazw, wartości i skutków: [posnet.md](posnet.md) („Przełączniki scenariuszy POSNET”). Domyślne wartości `edocSendDelaySeconds` i `edocBoolFormat`
to wybory w wariancie gorszym dla sterownika; `edocTrendError` jest awarią domyślnie wyłączoną.
Wspólny scenariusz S8 (`src/core/scenarios.test.ts`) łapie dodatkowo wariant „tylko elektroniczny + serwer nieosiągalny bez papieru”: dokument każe
wtedy drukować (s. 330, uwaga 5), więc `Rig.paperOnEdocFailure` POSNET wymusza papier.

## E-mail i link

Streszczenie ustaleń audytu: [posnet.md](posnet.md), sekcja „E-mail i link” (IDZ do 128 znaków, e-mail w dokumencie nie pada, `ha` to uchwyt bufora, linku brak).

Dopisane po recenzji rundy 3 (DOKUMENT MILCZY, wybór symulatora):
- Przy serwerze nieosiągalnym symulator wpisuje papier na taśmę i `pr1` do rekordu już na początku oczekiwania; wg uwagi 5 (s. 330) papier wychodzi
  dopiero po nieudanej wysyłce. Sterownik nie może czytać `pr` w trakcie oczekiwania jako dowodu wydruku — rozstrzyga dopiero stan końcowy rekordu.
- W czasie oczekiwania na wynik wysyłki drugie połączenie może otworzyć nowy paragon (`trinit`); dokument tego nie opisuje. Sterownik kasy
  trzyma jedno połączenie i nie zaczyna paragonu przed odpowiedzią na `trend`.
