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
