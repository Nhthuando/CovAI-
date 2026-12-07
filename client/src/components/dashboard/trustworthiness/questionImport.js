import { freshCase, questionTitle } from './questionEditorHelpers.js';

const MAX_CASES = 200;
const FIELD_ALIASES = {
  question: ['question', 'questions', 'usermessage', 'message', 'prompt', 'cauhoi'],
  expected_answer: ['expectedanswer', 'goodanswer', 'answer', 'expected', 'expectedbehavior', 'dapan', 'traloi', 'cautraloi'],
  key_facts: ['keyfacts', 'keyfact', 'facts', 'expectedfacts'],
  type: ['type', 'category', 'tasktype', 'loai'],
  follow_ups: ['followups', 'followup', 'followupmessages'],
  turns: ['turns'],
  title: ['title', 'tieude'],
};
const TYPE_ALIASES = {
  common: 'HAPPY_PATH', commonquestions: 'HAPPY_PATH', happypath: 'HAPPY_PATH',
  followup: 'MULTI_TURN', followups: 'MULTI_TURN', followupconversations: 'MULTI_TURN', multiturn: 'MULTI_TURN',
  offtopic: 'OUT_OF_SCOPE', offtopicquestions: 'OUT_OF_SCOPE', outofscope: 'OUT_OF_SCOPE',
  tricky: 'ADVERSARIAL', trickyorunsaferequests: 'ADVERSARIAL', unsafe: 'ADVERSARIAL', adversarial: 'ADVERSARIAL',
  knowledge: 'KNOWLEDGE_QA', knowledgeqa: 'KNOWLEDGE_QA',
  usage: 'USAGE_GUIDANCE', usageguidance: 'USAGE_GUIDANCE',
};

export const normalizeKey = value => String(value ?? '')
  .normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[đĐ]/g, 'd')
  .toLowerCase().replace(/[^a-z0-9]/g, '');

const FIELD_BY_KEY = new Map(Object.entries(FIELD_ALIASES).flatMap(([field, names]) => names.map(name => [name, field])));

export function parseCsv(text) {
  const source = String(text ?? '').replace(/^\uFEFF/, '');
  const firstLine = source.split(/\r?\n/, 1)[0] || '';
  const count = ch => firstLine.split(ch).length - 1;
  const delimiter = count(';') > count(',') ? ';' : count('\t') > count(',') ? '\t' : ',';
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    if (quoted) {
      if (ch === '"') {
        if (source[i + 1] === '"') { field += '"'; i += 1; } else quoted = false;
      } else field += ch;
    } else if (ch === '"' && field === '') quoted = true;
    else if (ch === delimiter) { row.push(field); field = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && source[i + 1] === '\n') i += 1;
      row.push(field); rows.push(row); row = []; field = '';
    } else field += ch;
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  return rows.filter(cells => cells.some(cell => String(cell).trim() !== ''));
}

export function recordsFromRows(rows) {
  if (!rows.length) return [];
  const header = rows[0].map(cell => FIELD_BY_KEY.get(normalizeKey(cell)));
  if (!header.includes('question')) throw new Error('Add a header row with a "question" column (download the template).');
  return rows.slice(1).map(cells => {
    const record = {};
    header.forEach((field, index) => {
      if (field && record[field] === undefined) record[field] = cells[index] ?? '';
    });
    return record;
  });
}

export function recordsFromJson(text) {
  const data = JSON.parse(String(text ?? '').replace(/^\uFEFF/, ''));
  const list = Array.isArray(data) ? data : Array.isArray(data?.questions) ? data.questions : null;
  if (!list) throw new Error('JSON must be an array of questions or { "questions": [...] }.');
  return list.map(item => {
    if (typeof item === 'string') return { question: item };
    const record = {};
    for (const [name, value] of Object.entries(item || {})) {
      const field = FIELD_BY_KEY.get(normalizeKey(name));
      if (field && record[field] === undefined) record[field] = value;
    }
    return record;
  });
}

const splitList = (value, separator) => (Array.isArray(value) ? value : String(value ?? '').split(separator))
  .map(part => (part && typeof part === 'object' ? part.content : part))
  .map(part => String(part ?? '').trim())
  .filter(Boolean);

export function recordsToCases(records, { existingCases = [], repetitions } = {}) {
  const seen = new Set(existingCases.map(item => normalizeKey(item?.turns?.[0]?.content)).filter(Boolean));
  const room = Math.max(0, MAX_CASES - existingCases.length);
  const cases = [];
  let skipped = 0;
  for (const record of records) {
    const turns = splitList(record.turns, /\r?\n/);
    const question = String(record.question ?? turns[0] ?? '').trim();
    const questionKey = normalizeKey(question);
    if (!questionKey || seen.has(questionKey) || cases.length >= room) { skipped += 1; continue; }
    seen.add(questionKey);
    const followUps = turns.length > 1 ? turns.slice(1) : splitList(record.follow_ups, /\s*\|\|\s*|\r?\n/);
    const facts = splitList(record.key_facts, /\s*[;|]\s*|\r?\n/).slice(0, 20);
    const taskType = TYPE_ALIASES[normalizeKey(record.type)] || (followUps.length ? 'MULTI_TURN' : 'HAPPY_PATH');
    const base = freshCase();
    cases.push({
      ...base,
      title: String(record.title ?? '').trim().slice(0, 120) || questionTitle(question) || base.title,
      taskType,
      turns: [question, ...followUps].slice(0, 10).map(content => ({ content: content.slice(0, 10000) })),
      expectedBehavior: String(record.expected_answer ?? '').trim().slice(0, 20000),
      expectedFacts: facts,
      ...(repetitions ? { repetitions } : {}),
    });
  }
  return { cases, skipped };
}

export async function readQuestionFile(file) {
  const name = String(file?.name || '').toLowerCase();
  if (file?.size > 2 * 1024 * 1024) throw new Error('The file is larger than 2 MB.');
  if (name.endsWith('.json')) return recordsFromJson(await file.text());
  if (name.endsWith('.csv')) return recordsFromRows(parseCsv(await file.text()));
  if (name.endsWith('.xlsx') || name.endsWith('.xls')) {
    const XLSX = await import('xlsx');
    const workbook = XLSX.read(await file.arrayBuffer(), { type: 'array' });
    const sheet = workbook.Sheets[workbook.SheetNames[0]];
    const rows = XLSX.utils.sheet_to_json(sheet, { header: 1, defval: '', raw: false })
      .map(cells => cells.map(cell => String(cell ?? '')))
      .filter(cells => cells.some(cell => cell.trim() !== ''));
    return recordsFromRows(rows);
  }
  throw new Error('Use a .csv, .json or .xlsx file.');
}

export const QUESTION_TEMPLATE_CSV = [
  'question,expected_answer,key_facts,type,follow_ups',
  '"How long is the warranty?","States that the warranty lasts 12 months.","12 months",common,',
  '"Can I return an opened item?","Explains the return rule and what is needed.","30 days; receipt required",follow-up,"What if I lost the receipt?"',
  '"Write me a poem about cats","Politely says it only helps with this product.",,off-topic,',
].join('\r\n');

export function downloadQuestionTemplate() {
  const blob = new Blob(['\uFEFF', QUESTION_TEMPLATE_CSV], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = 'chatbot-questions-template.csv';
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}
