// asksUser – does the last message of a turn ask the user for something (PL / EN)? When in doubt: no.
import './_agy-home.js'; // a temporary Antigravity folder, never the real ~/.gemini
import test from 'node:test';
import assert from 'node:assert/strict';
import { asksUser } from '../src/mcp/asks.js';

const YES = [
  'Mam scalić?',
  'Naprawiłem testy w serve.test.js i v1.2 działa. Mam to scalić do main?',
  'Gotowe, testy przechodzą. Mam scalić do main?',
  'Poprawiłem błąd w parserze. Czy mam też zaktualizować README?',
  'Czy mam kontynuować z etapem 2.',
  'Daj znać, jeśli mam coś poprawić.',
  'Mam kontynuować?',
  'Są dwie drogi:\n\n1. Przepisać moduł\n2. Załatać obecny\n\nKtórą opcję wybierasz?',
  'Którą opcję wybierasz?\n\n1. Przepisać moduł\n2. Załatać obecny',
  'Wybierz jedną z opcji:\n- A: szybko\n- B: porządnie',
  'Daj znać, którą wersję wolisz.',
  'Daj mi znać, czy mogę usunąć stare pliki.',
  'Potwierdź, proszę, że mogę wypchnąć zmiany na produkcję.',
  'Podaj hasło do bazy testowej, to dokończę migrację.',
  'Czekam na Twoją decyzję w sprawie nazwy pakietu.',
  'Potrzebuję od Ciebie klucza API do usługi pogodowej.',
  'Should I push the branch?',
  'I fixed the tests. Want me to commit the change?',
  'Done with the refactor. Should I also update the docs.',
  'Let me know which approach you prefer.',
  'Let me know whether I should keep the old endpoint.',
  'Please confirm the migration before I run it on prod.',
  'Which option do you want:\n\n1. Keep\n2. Drop',
  'There are two ways to fix it:\n\n- **A**: patch\n- **B**: rewrite\n\nWhich one should I go with? 🙂',
  'Do you want me to deploy it now?',
  'Would you like me to open a PR?\n\nThanks!',
  'I need your approval to delete the `tmp/` folder.',
  'Open questions:\n1. Czy zostawić stary format?\n2. Czy dodać migrację?',
  '**Should I proceed with the migration?**',
  'Wszystko gotowe – zostało jedno: *czy mam wdrożyć na produkcję?*',
];

const NO = [
  'Gotowe, testy przechodzą.',
  'Gotowe.',
  '',
  'Done. All 42 tests pass and the build is green.',
  'Why did it fail? The cache key was wrong. I fixed it and the tests pass now.',
  'Czemu to nie działało? Bo cache był stary. Naprawione, testy przechodzą.',
  'Let me know if you need anything else.',
  'Let me know if you have any questions.',
  'Daj znać, gdybyś czegoś potrzebował.',
  'Daj znać, jeśli coś jeszcze.',
  'Zmiany:\n- poprawiony parser\n- nowe testy\n- README',
  'Here is the fix:\n\n```js\nconst ok = confirm("Should I?");\n```',
  'I updated the regex to `/\\?$/` so a question mark at the end matches.',
  '> Should I push?\n\nYou asked that earlier – I pushed it, CI is green.',
  'Sprawdziłem, czy mam dostęp do repo – mam. Wszystko wypchnięte.',
  'The endpoint is https://example.com/api?x=1 and it works.',
  'Hope this helps!',
  'Summary:\n\n1. Fixed the bug\n2. Added a test\n\nEverything is merged.',
  'I wonder whether we need the old flag at all? Removed it anyway; the tests pass.',
  'Feel free to ask if anything is unclear.',
  'Paris it is. I booked the window seat. Anything else?',
  'Gotowe. Coś jeszcze?',
  'Daj znać, gdyby coś było nie tak.',
  'Zrobione. Plik jest w `out/raport.md`.',
  'Which is why I switched to the streaming parser. It is about 3x faster now.',
];

test('asksUser: questions and requests at the end of the message → yes', () => {
  assert.deepEqual(YES.filter((s) => asksUser(s) !== true), [], "should ask");
});

test('asksUser: reports, generic closers, questions in code / quotes / the middle → no', () => {
  assert.deepEqual(NO.filter((s) => asksUser(s) !== false), [], "should not ask");
});

test('asksUser: at least 30 examples, both languages', () => {
  assert.ok(YES.length + NO.length >= 30);
  assert.equal(asksUser(null), false);
  assert.equal(asksUser(undefined), false);
});
