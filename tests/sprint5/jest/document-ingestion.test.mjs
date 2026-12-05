import { expect, test } from '@jest/globals';
import { zipFiles } from '../../helpers/archive.mjs';
import { mockGemini } from '../mock-gemini.mjs';
import { textPdf } from '../pdf-fixture.mjs';

mockGemini();
const { generateChatbotScenarios } = await import('../../../server/src/services/aiEvaluation/judge.service.js');
const { DEFAULT_EVALUATION_CONFIG } = await import('../../../server/src/services/aiEvaluation/common.js');
const { extractKnowledge } = await import('../../../server/src/services/aiEvaluation/knowledge.service.js');

test('TC_DIP_16 rejects an oversized compacted bundle', async () => {
  const { generatorModel, judgeModel: model } = DEFAULT_EVALUATION_CONFIG;
  const sources = ['s1', 's2', 's3', 's4', 's5'].map(id => ({ id, name: id, content: 'a'.repeat(45000) }));
  await expect(generateChatbotScenarios({ generationConsent: true, generatorModel, model }, { sources })).rejects.toMatchObject({
    statusCode: 422,
    code: 'JUDGE_INPUT_TOO_LARGE',
    message: 'Select fewer sources or shorten the evaluation documents',
  });
});

test('TC_DIP_25 enforces file, text, page, ZIP entry, and XML limits', async () => {
  const xml = text => `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>${text}</w:t></w:r></w:p></w:body></w:document>`;
  const entries = Object.fromEntries(Array.from({ length: 2000 }, (_, index) => [`entry-${index}.txt`, 'a']));
  const xmlArchive = zipFiles({ 'word/document.xml': xml('a'.repeat(20_971_521)) });
  for (const [name, buffer, code] of [
    ['large.txt', Buffer.alloc(10_485_761, 'a'), 'SOURCE_TOO_LARGE'],
    ['long.txt', Buffer.alloc(200_001, 'a'), 'INVALID_SOURCE_SIZE'],
    ['pages.pdf', await textPdf(Array(101).fill('')), 'PDF_PAGE_LIMIT'],
    ['entries.docx', zipFiles({ ...entries, 'word/document.xml': xml('a') }), 'INVALID_DOCX'],
    ['xml.docx', xmlArchive, 'SOURCE_TOO_LARGE'],
  ]) await expect(extractKnowledge(buffer, name)).rejects.toMatchObject({ code });
});
