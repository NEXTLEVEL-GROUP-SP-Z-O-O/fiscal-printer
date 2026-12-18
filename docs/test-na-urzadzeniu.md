# Test na prawdziwej drukarce — lista do odhaczenia

Te same scenariusze, które symulator sprawdza automatycznie (`src/core/scenarios.test.ts`).
Tu wykonuje je człowiek na prawdziwej drukarce, z programu sprzedaży. Przy każdym kroku
zapisz, co się stało, i porównaj z „Powinno”. Inny wynik niż w symulatorze to najcenniejsza
informacja — opisz go dokładnie (zdjęcie wydruku, komunikat na ekranie, godzina).

**Przed startem**

- [ ] Drukarka w trybie szkoleniowym albo testowym, jeśli to możliwe. Każdy paragon na
      drukarce po fiskalizacji jest prawdziwym dokumentem sprzedaży.
- [ ] Zapisz: model, numer unikatowy, wersję oprogramowania (z wydruku konfiguracji).
- [ ] Zapisz stawki PTU zaprogramowane w drukarce.
- [ ] Program sprzedaży połączony z drukarką (adres i port wpisane, test połączenia przechodzi).

## S1 — paragon

- [ ] Paragon z jedną pozycją. **Powinno:** wydruk z jedną pozycją, suma się zgadza.
- [ ] Paragon z kilkoma pozycjami w różnych stawkach (np. 23%, 8%, 5%) i jedną zwolnioną.
      **Powinno:** każda stawka ma osobny wiersz podatku; suma jak w programie co do grosza.
- [ ] Pozycja z polskimi literami w nazwie (np. „Jabłka żółte”). **Powinno:** litery
      wydrukowane poprawnie, bez znaków zapytania.
- [ ] Pozycja z ilością ułamkową (np. 1,5 kg po 3,99). **Powinno:** wartość 5,99.
- [ ] Pozycja z rabatem (np. 10%). **Powinno:** wiersz rabatu, wartość po rabacie.
- [ ] Płatność kartą (i część gotówką). **Powinno:** forma płatności i reszta na wydruku.

## S2 — anulowanie

- [ ] Rozpocznij paragon i anuluj, zanim dodasz pozycję. **Powinno:** nic się nie drukuje.
- [ ] Dodaj pozycję i anuluj. **Powinno:** wydruk z napisem o anulowaniu.
- [ ] Dodaj kilka pozycji i anuluj tuż przed zatwierdzeniem. **Powinno:** jak wyżej.
- [ ] Zaraz potem zwykły paragon. **Powinno:** drukuje się normalnie.
- [ ] Na raporcie dobowym (S3) liczba anulowanych zgadza się z liczbą prób.

## S3 — raporty

- [ ] Raport dobowy po sprzedaży. **Powinno:** sumy jak w programie; potem liczniki od zera.
- [ ] Drugi raport dobowy bez sprzedaży, tego samego dnia. **Powinno:** odmowa (zapisz
      komunikat i kod błędu z programu).
- [ ] Raport miesięczny za poprzedni, zamknięty miesiąc. **Powinno:** suma raportów dobowych.

## S4 — zerwane połączenie

- [ ] Odłącz kabel sieciowy (albo wyłącz Wi-Fi komputera) przed rozpoczęciem paragonu,
      podłącz, wydrukuj paragon. **Powinno:** jeden paragon.
- [ ] Rozpocznij paragon, dodaj pozycję, odłącz kabel, podłącz. Program ma rozpoznać
      niedokończony paragon i go dokończyć albo anulować. **Powinno:** dokładnie jeden
      wydrukowany paragon (ewentualnie jeden anulowany).
- [ ] Odłącz kabel w chwili zatwierdzania (tuż po kliknięciu „Drukuj”). Podłącz.
      **Powinno:** program sam ustala, czy paragon wyszedł, i **nie drukuje go drugi raz**.
      Policz paragony na taśmie.

## S5 — brak papieru

- [ ] Wyjmij papier przed paragonem i spróbuj drukować. **Powinno:** czytelny komunikat
      w programie, nic się nie drukuje; po włożeniu papieru paragon przechodzi raz.
- [ ] Wyjmij papier w trakcie dodawania pozycji. **Powinno:** jak wyżej, bez podwójnego paragonu.
- [ ] Wyjmij papier tuż przed zatwierdzeniem. **Powinno:** komunikat; po włożeniu papieru
      paragon kończy się raz. Zapisz, czy drukarka sama anulowała paragon.
- [ ] **ELZAB (drukarki online):** brak papieru przy dodawaniu pozycji albo przy zatwierdzeniu
      **sam anuluje paragon** (wydruk z napisem o anulowaniu, jeśli było co drukować). Program
      wystawia paragon od nowa tylko wtedy, gdy sam ustalił „nie wyszedł”. **Powinno:** dokładnie
      jeden wydrukowany paragon i jeden anulowany. Gdy papier skończy się w trakcie wydruku
      zamkniętego paragonu, program pokazuje „do sprawdzenia ręcznie” i niczego nie powtarza.

## S6 — odmowy

- [ ] Sprzedaż w stawce, której drukarka nie ma (nieaktywnej). **Powinno:** odmowa z komunikatem.
- [ ] Cena 0. **Powinno:** odmowa.
- [ ] Zmień w programie sumę tak, by nie zgadzała się z pozycjami (jeśli program na to
      pozwala w trybie testowym). **Powinno:** odmowa, paragon dalej otwarty albo anulowany.
- [ ] Przy wolnej sieci (albo dużym paragonie) program czeka na odpowiedź i nie wysyła
      drugi raz. **Powinno:** jeden paragon.
- [ ] Nieznany rozkaz, zła suma kontrolna, rozkaz w kawałkach — tego człowiek nie wywoła;
      sprawdza to symulator. Odhacz tylko, jeśli program ma tryb diagnostyczny.

## S7 — numer paragonu i stawki

- [ ] Zapisz numer ostatniego paragonu z wydruku, wydrukuj dwa paragony. **Powinno:** numery
      rosną o jeden; program pokazuje ten sam numer co wydruk.
- [ ] Odczyt stawek w programie zgadza się z wydrukiem konfiguracji drukarki.

## S8 — e-paragon (POSNET, NoviAPI, ELZAB; nie Thermal)

Tylko drukarki z włączoną usługą e-paragonu i umową z operatorem; numery stron w `docs/zgodnosc-*.md`.

- [ ] Sprzedaż z e-paragonem przy działającym serwerze. **Powinno:** dokument dotarł do klienta, program zapisał jego los
      (wysłany / odłożony / nieudany) z odpowiedzi drukarki, a papier wyszedł tylko tam, gdzie program go zażądał albo drukarka drukuje przy awarii.
- [ ] Odłącz sieć drukarki od serwera e-paragonów i powtórz. **Powinno:** program nie ogłasza sukcesu e-paragonu; klient ma papier albo program
      pokazuje „do sprawdzenia ręcznie”. Zapisz, co faktycznie wyszło — to dane do uzupełnienia tabel „DOKUMENT MILCZY”.
- [ ] Wyłącz usługę e-paragonu w drukarce i powtórz. **Powinno:** program wykrywa to przed sprzedażą (POSNET `eparagonstatusget`, ELZAB `YSS`)
      albo odpowiedzią NoviAPI z błędem 1504. Sprawdź, czy sprzedaż „tylko elektroniczna” coś drukuje.
- [ ] Zły identyfikator klienta (np. za krótki numer). **Powinno:** program widzi, że e-dokument nie dotarł.
- [ ] ELZAB: po e-paragonie z e-mailem sprzedaj zwykły paragon bez e-paragonu. **Powinno:** na papierze nie ma e-maila poprzedniego klienta i nie
      powstaje drugi e-dokument (sterownik kasuje dane klienta `LCD` przed każdą sprzedażą). Zapisz, po jakim czasie i ilu odczytach `YJR` wskazuje
      nowy paragon, oraz czy `YJR` przesuwa się także przy paragonie bez danych klienta.
- [ ] POSNET: zmierz, po ilu sekundach `trend` z IDZ odpowiada przy nieosiągalnym serwerze (limit `tt`), jaki błąd (4251–4254?) wraca i czy papier
      wyszedł. Sprawdź też, w jakiej postaci drukarka zapisuje BOOL (`1`/`T`/`Y`) w odpowiedzi na `eparagonstatusget`.
- [ ] NoviAPI: wyślij e-paragon bez pola `protocol` i zapisz, którego protokołu użyła drukarka; zmierz, kiedy wraca 1521 i 1523 oraz ile `PENDING`
      trwa przy wolnym serwerze.
- [ ] Zerwij połączenie tuż po zatwierdzeniu paragonu z e-dokumentem. **Powinno:** po ponownym połączeniu program odczytuje los e-dokumentu
      i nie wystawia drugiego paragonu.

## Po teście

- [ ] Raport dobowy na koniec dnia.
- [ ] Zdjęcia wydruków i notatki dołączone do zgłoszenia.
- [ ] Każda różnica względem symulatora wpisana jako osobny punkt.
