# Novitus Thermal — rozkazy dla sterownika

> Sterownik Front Desku (TrainOne) nie używa Thermal — dla drukarek Novitus mówi NoviAPI
> ([docs/noviapi.md](noviapi.md), decyzja 2026-12-17, TO-2017). Emulator Thermal zostaje i działa.

Specyfikacja sterownika programu sprzedaży (TrainOne) dla drukarek Novitus w protokole
Thermal („protokół klasyczny”). Źródło: `specs/novitus-113-online.pdf` (wersja 1.13 online),
numery stron w kolumnie „s.”. Emulator `src/thermal` zachowuje się tak samo; miejsca, w których
PDF milczy, są w kodzie oznaczone „wybór” i nie są gwarancją zachowania prawdziwej drukarki.

## Ramka

- Rozkaz: `ESC P` · parametry `P1;P2;…` · identyfikator (np. `$h`) · teksty zakończone `CR`,
  liczby zakończone `/` · suma kontrolna · `ESC \` (s. 9).
- Suma: 255 XOR każdy bajt po `ESC P` aż do sumy, zapisana dwiema cyframi szesnastkowymi,
  wielkimi literami. Przykład z s. 10: `0#i100/` → `9B`.
- Bez sumy: `#s`, `#n`, `#v`, `#c`, `$d` (s. 10, uwaga 1).
- Kwota: do 8 cyfr, kropka, do 2 cyfr (`13`, `13.5`, `13.50`) (s. 9). Przecinek to błąd.
- `ESC P` w środku rozkazu zaczyna rozkaz od nowa; inny znak po `ESC` unieważnia rozkaz do
  `ESC \`; `CAN` przerywa rozkaz (s. 10).
- Strona kodowa tekstu: ustawiana w drukarce (Mazovia, Windows 1250, ISO 8859-2, CP-852;
  opcje 91/92 rozkazu `^c`, s. 200). Sterownik musi wysyłać tę samą.

## Kody sterujące (jeden bajt, bez ramki)

| Bajt | Odpowiedź | Znaczenie | s. |
|---|---|---|---|
| `ENQ` 0x05 | bajt `0110 FSK CMD PAR TRF` | CMD — ostatni rozkaz wykonany; PAR — otwarta transakcja; TRF — ostatnia transakcja zatwierdzona (pamięć nieulotna, kasowany przez `$h`) | 7–8 |
| `DLE` 0x10 | bajt `0111 0 ONL PE ERR` | PE — brak papieru, ERR — błąd mechanizmu; odpowiada także, gdy drukarka stoi na błędzie | 8 |
| `DLE2` 0x1A | `@s błąd;nr wydruku;nr paragonu;bity;` + suma | numer ostatniego paragonu bez wchodzenia w kolejkę rozkazów | 8–9 |

ENQ jest obsługiwany po kolei z rozkazami: gdy drukarka stoi na komunikacie błędu, ENQ czeka
(s. 8, uwaga 4). DLE i DLE2 są asynchroniczne.

## Rozkazy

| Rozkaz | Sekwencja | Odpowiedź | Błędy | s. |
|---|---|---|---|---|
| tryb błędów | `3#e` + suma | `0#Z#e` (w trybie 3) | 4 — tryb spoza 0..4 | 12 |
| kod ostatniego błędu | `#n` | `1#E` kod | brak; nie zmienia kodu | 13 |
| typ i wersja | `#v` | `1#R` typ `/` wersja | 1 — zegar | 20 |
| informacje kasowe | `23#s` | `2#X` błąd;fisk;trans;trans OK;1;zerowania;rr;mm;dd `/` 7 stawek `/` liczba paragonów `/` 7 totalizerów `/` 0 `/` nr unikatowy + suma | brak; zeruje kod błędu | 14–15 |
| numer ostatniego dokumentu | `50#s` | `50#X` nr `/` zerowe totalizery `/0/0/0/` + suma | brak | 16 |
| początek transakcji | `0$h` + suma (0 = ON-LINE, n = tryb blokowy, n pozycji) | — | 4 — zła liczba pozycji | 88–90 |
| pozycja | `n$l` nazwa `CR` ilość `CR` stawka `/` cena `/` brutto `/` + suma | — | 4 numer linii (ciągły od 1, storno = 0), 16 nazwa, 17 ilość, 18 stawka, 19 cena, 20 brutto ≠ cena × ilość (zaokr. do grosza) lub rabat, 21 brak transakcji, 22 storno | 90–94 |
| pozycja z rabatem | `n;r;o$l` … brutto `/` rabat `/` nazwa rabatu `CR` + suma; r: 1 rabat kwotowy, 2 rabat %, 3 dopłata kwotowa, 4 dopłata % | — | jak wyżej; % w zakresie 0,01–99,99, rabat nie może dać wartości ujemnej (20) | 90–93 |
| anulowanie | `0$e` nr kasy `CR` kasjer `CR` + suma | — | — | 97–98 |
| zatwierdzenie (gotówka) | `1;0$e` kasjer `CR` wpłata `/` razem `/` + suma | — | 23 liczba pozycji, 26 wpłata, 27 razem ≠ suma pozycji, 28 przepełnienie, 29 brak transakcji | 98–99 |
| zatwierdzenie z formami (2) | `l;z;p;d;r;0;0;s;f;R;W;typ…;n$y` kasa `CR` kasjer `CR` nr systemowy `CR` [linie, nazwy form, nazwa rabatu] razem `/` DSP `/` rabat `/` wpłata `/` kwoty form `/` reszta `/` + suma | — | 4 liczba parametrów ≠ 12 + f, 23, 25, 26, 27, 28, 29 | 102–106 |
| raport dobowy | `1;rr;mm;dd#r` kasa `CR` kasjer `CR` + suma | — | 7 data ≠ zegar drukarki, 36 drugi raport zerowy tego dnia, 37 przerwany z klawiatury | 133–135 |
| raport miesięczny | `rr;mm;1;rr;mm;dd;6#o` kasjer `CR` kasa `CR` + suma | — | 3 liczba parametrów, 4 zła data lub brak raportów w zakresie | 135–136 |
| ostatni paragon | `0;0?l` + suma | `0?l` stan `/` typ `/` nr paragonu `/` data `CR` nr wydruku `/` … + suma; stan: 0 pusty, 1 otwarty, 2 zamknięty, 3 anulowany | brak | 185–186 |
| pozycje ostatniego paragonu | `1;n?l` + suma | `1?l` n `/` nazwa `CR` … ; poza zakresem `1?l` + suma | brak | 186–187 |

`#r` bez daty wymaga potwierdzenia klawiszem na drukarce (s. 135, uwaga 1) — sterownik używa
wariantu z datą. Wartość „razem” to suma pozycji po ich rabatach, przed rabatem na cały
paragon (s. 105). Stawki w `#s`: zwolniona `98.99`, nieaktywna `99.99` (s. 19).

## Tryb obsługi błędów

Po włączeniu zasilania drukarka jest w trybie 0: błąd wyświetla komunikat i **wstrzymuje
przetwarzanie do naciśnięcia OK** (s. 12). Sterownik zaczyna każde połączenie od `3#e`:
bez komunikatów, po każdym rozkazie odpowiedź `kod#Zid` (0 = wykonany). Wyjątki trybu 3 —
bez `#Z`: `#n`, `#v`, `#s` w trybach 0..21 i 23 (s. 13–21). Po nieznanym rozkazie kod błędu
zostaje 0 (s. 19); emulator nie wysyła wtedy `#Z` (wybór) — sterownik rozpoznaje go po ciszy
i bicie CMD = 0 w ENQ.

## Zalecana sekwencja paragonu

1. Połączenie TCP. `DLE` → sprawdź PE i ERR (brak papieru, mechanizm).
2. `3#e`, czekaj na `0#Z#e`.
3. `ENQ` → jeśli PAR = 1, poprzednia transakcja wisi: `0$e`, potem dalej.
4. `23#s` → zapamiętaj **liczbę paragonów N** i sprawdź stawki z kartoteki.
5. `0$h` → `0#Z$h`.
6. Każda pozycja `n$l …` z numerem 1, 2, 3… → `0#Z$l`. Kod ≠ 0: `0$e` i zgłoś błąd.
7. Zatwierdzenie `1;0$e …` albo `…$y …` → `0#Z$e` / `0#Z$y`. Paragon ma numer N + 1.

## Wynik nieznany (cisza, zerwane połączenie, zła suma w odpowiedzi)

Nigdy nie wysyłaj paragonu drugi raz, zanim nie ustalisz, czy pierwszy wyszedł.

1. Połącz się ponownie (ten sam adres i port; drukarka trzyma stan między połączeniami).
2. `DLE` — jeśli PE/ERR, czekaj na człowieka; nic nie powtarzaj.
3. `ENQ`:
   - PAR = 1 → transakcja wciąż otwarta, paragon **nie** wyszedł: `0$e`, potem cały paragon od nowa.
   - PAR = 0 → idź dalej (TRF = 1 znaczy tylko „ostatnia transakcja zatwierdzona”, nie mówi która).
4. `0;0?l` (albo `DLE2`, pole „numer paragonu”):
   - stan 2 i numer = N + 1 → paragon wyszedł; zapisz sukces, nie powtarzaj;
   - numer = N → paragon nie wyszedł; wyślij go od nowa;
   - stan 3 → ostatni dokument to anulowanie; paragon nie wyszedł.
5. Brak odpowiedzi także na DLE → drukarka niedostępna; oznacz paragon „do sprawdzenia ręcznie”.

## Czego ta specyfikacja nie wie

- Zachowania prawdziwego urządzenia w miejscach „wybór” (np. kod błędu `$h` w otwartej
  transakcji, numer anulowanego paragonu w `?l`, kodowanie bitów `DLE2`).
- Różnic między modelami (długość nazwy: 40 albo 60 znaków, s. 92 — emulator przyjmuje 40).
- Wersji 1.15 (`specs/novitus-1.15.pdf`) — różni się m.in. tym, że `#n` też kasuje kod błędu,
  a `$e` ma rabat kwotowy; sterownik ma działać z obiema, więc nie polega na tych różnicach.
