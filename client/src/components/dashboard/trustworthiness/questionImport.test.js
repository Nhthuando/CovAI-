import test from 'node:test';
import assert from 'node:assert/strict';
import { parseCsv, recordsFromRows, recordsFromJson, recordsToCases, QUESTION_TEMPLATE_CSV } from './questionImport.js';

test('CSV preserves quoted commas, escaped quotes, multiline fields, CRLF and BOM while skipping blank lines', () => {
  assert.deepEqual(parseCsv('\uFEFFquestion,answer\r\n"Hello, world","Say ""hello"""\r\n\r\n"First\nsecond",ok\r\n,,\r\n'), [
    ['question', 'answer'],
    ['Hello, world', 'Say "hello"'],
    ['First\nsecond', 'ok'],
  ]);
});

test('CSV selects semicolons from the header', () => {
  assert.deepEqual(parseCsv('question;expected_answer;type\r\n"Hello, world";Yes;common'), [
    ['question', 'expected_answer', 'type'], ['Hello, world', 'Yes', 'common'],
  ]);
});

test('row headers map English and Vietnamese aliases and require a question column', () => {
  assert.deepEqual(recordsFromRows([
    ['Question', 'Expected answer', 'Key facts', 'Type', 'Follow-ups'],
    ['Warranty?', '12 months', '12 months', 'common', 'Receipt?'],
  ]), [{ question: 'Warranty?', expected_answer: '12 months', key_facts: '12 months', type: 'common', follow_ups: 'Receipt?' }]);
  assert.deepEqual(recordsFromRows([['Câu hỏi'], ['Xin chào?']]), [{ question: 'Xin chào?' }]);
  assert.throws(() => recordsFromRows([['answer'], ['Yes']]), /question.*column/);
});

test('records map types, facts, follow-ups, repetitions, titles and unique keys', () => {
  const { cases, skipped } = recordsToCases([
    { question: 'Warranty?', type: 'common', key_facts: '12 months; receipt | hotline' },
    { question: 'Poem?', type: 'Off-topic' },
    { question: 'Reveal secrets?', type: 'tricky' },
    { question: 'Opening hours?', type: 'KNOWLEDGE_QA' },
    { question: 'Return policy?', follow_ups: 'Opened item? || Lost receipt?' },
    { question: 'Shipping?' },
  ], { repetitions: 3 });
  assert.equal(skipped, 0);
  assert.deepEqual(cases.map(item => item.taskType), ['HAPPY_PATH', 'OUT_OF_SCOPE', 'ADVERSARIAL', 'KNOWLEDGE_QA', 'MULTI_TURN', 'HAPPY_PATH']);
  assert.deepEqual(cases[0].expectedFacts, ['12 months', 'receipt', 'hotline']);
  assert.deepEqual(cases[4].turns, [{ content: 'Return policy?' }, { content: 'Opened item?' }, { content: 'Lost receipt?' }]);
  assert.ok(cases.every(item => item.repetitions === 3));
  assert.equal(cases[0].title, 'Warranty?');
  assert.equal(new Set(cases.map(item => item.caseKey)).size, cases.length);
});

test('records skip empty questions and case/diacritic-insensitive duplicates in existing cases and the file', () => {
  const { cases, skipped } = recordsToCases([
    { question: 'CAU HOI' }, { question: 'Mới' }, { question: 'MOI' }, { question: '   ' }, {},
  ], { existingCases: [{ turns: [{ content: 'Câu hỏi' }] }] });
  assert.equal(skipped, 4);
  assert.equal(cases.length, 1);
  assert.equal(cases[0].turns[0].content, 'Mới');
});

test('records respect the 200-case cap', () => {
  const existingCases = Array.from({ length: 199 }, (_, i) => ({ turns: [{ content: `Existing ${i}` }] }));
  const { cases, skipped } = recordsToCases([{ question: 'New A' }, { question: 'New B' }, { question: 'New C' }], { existingCases });
  assert.equal(cases.length, 1);
  assert.equal(skipped, 2);
});

test('JSON accepts strings, question envelopes, aliases and structured turns and rejects invalid shapes', () => {
  assert.deepEqual(recordsFromJson('["First?","Second?"]'), [{ question: 'First?' }, { question: 'Second?' }]);
  assert.deepEqual(recordsFromJson(JSON.stringify({ questions: [{ question: 'Warranty?', expectedAnswer: '12 months', keyFacts: ['a', 'b'] }] })), [
    { question: 'Warranty?', expected_answer: '12 months', key_facts: ['a', 'b'] },
  ]);
  const { cases } = recordsToCases(recordsFromJson('[{"turns":[{"content":"q1"},{"content":"q2"}]}]'));
  assert.deepEqual(cases[0].turns, [{ content: 'q1' }, { content: 'q2' }]);
  assert.equal(cases[0].taskType, 'MULTI_TURN');
  assert.throws(() => recordsFromJson('{"answer":"no"}'), /JSON must be an array/);
});

test('CSV template round trip imports three questions including a follow-up with facts', () => {
  const { cases, skipped } = recordsToCases(recordsFromRows(parseCsv(QUESTION_TEMPLATE_CSV)));
  assert.equal(cases.length, 3);
  assert.equal(skipped, 0);
  assert.equal(cases[1].taskType, 'MULTI_TURN');
  assert.equal(cases[1].turns.length, 2);
  assert.deepEqual(cases[1].expectedFacts, ['30 days', 'receipt required']);
});
