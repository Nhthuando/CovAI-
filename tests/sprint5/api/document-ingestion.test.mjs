import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, test } from '@jest/globals';
import { expect as pollingExpect } from '@playwright/test';
import { evaluationFixture, knowledgeCase, responseData } from '../evaluation-fixture.mjs';
import { textPdf } from '../pdf-fixture.mjs';

const shortAnswer = 'Returns within 7 days';
const localizedAnswer = 'Đổi trả trong 7 ngày.';
const formatFiles = {
  'faq.md': ' # FAQ\n| Đổi trả |',
  'info.txt': shortAnswer,
  'openapi.json': JSON.stringify({ openapi: '3.0.3', info: { title: 'FAQ', version: '1.0.0' }, paths: {} }),
  'policy.yaml': 'refundDays: 7',
  'policy.yml': 'refundDays: 7',
};
const answerA = 'a'.repeat(100);
const answerB = 'b'.repeat(100);
const refundCase = knowledgeCase({
  caseKey: 'refund', title: 'Refund', taskType: 'HAPPY_PATH', turns: [{ content: 'Can I get a refund?' }],
  criteria: [{ key: 'refundWindow', rule: { type: 'containsAll', expected: ['7 days'] } }],
});
const confirmed = { scoring: { threshold: 70, confirmed: true } };
let fixture, workspace, snapshot, sharedSource, sharedProfile;
const api = (...args) => fixture.api(...args);
const createSource = (name, content = shortAnswer) => responseData(api('post', '/sources').send({ name, content }), 201);
const sourceDetail = id => responseData(api('get', `/sources/${id}`), 200);
const importSource = (name, filePath, additional = {}) => api('post', '/sources').send({ name, filePath, snapshotId: snapshot.id, ...additional });
const draft = async () => (await fixture.createDraft()).versions[0];
const patch = (id, body) => api('patch', `/profile-versions/${id}`).send(body);
const approve = (id, revision) => api('post', `/profile-versions/${id}/approve`).send({ revision });

async function expectError(response, status, code, message) {
  expect((await response.expect(status)).body).toMatchObject({ code, message });
}

beforeAll(async () => {
  fixture = await evaluationFixture();
  sharedSource = await createSource('Shared FAQ');
  sharedProfile = await fixture.createDraft('Shared benchmark');
}, 240_000);

afterAll(async () => {
  try {
    await fixture?.close();
  } finally {
    if (workspace) await rm(workspace, { recursive: true, force: true });
  }
});

test('TC_DIP_01 hashes the exact pasted UTF-8 content', async () => {
  const content = `${localizedAnswer} Returns within 7 days.`;
  const source = await createSource('Paste UTF-8 FAQ', content);
  expect((await sourceDetail(source.id)).contentHash).toBe(createHash('sha256').update(content, 'utf8').digest('hex'));
});

describe('Snapshot imports', () => {
  beforeAll(async () => {
    workspace = await mkdtemp(join(tmpdir(), 'covai-s5-knowledge-'));
    const files = {
      ...formatFiles,
      'policy.md': '# Policy',
      'policy.pdf': await textPdf(['Đổi trả', 'Bảo hành']),
      'faqSeed.js': `const faq = [{title:'Returns',answer:'${answerA}'},{title:'Warranty',answer:'${answerB}'}];`,
      'sample.exe': 'sample',
      'broken.json': '{',
      'broken.yaml': 'key: [1,',
    };
    await Promise.all(Object.entries(files).map(([filename, content]) => writeFile(join(workspace, filename), content)));
    snapshot = await fixture.db.projectSnapshot.create({ data: {
      projectId: fixture.project.id, source: 'ZIP', rootDir: workspace, storagePath: workspace,
    } });
  });

  test('TC_DIP_02 imports every supported text file with its format', async () => {
    for (const name of Object.keys(formatFiles)) {
      expect((await responseData(importSource(name, name), 201)).format).toBe(name.split('.').at(-1));
    }
  });

  test('TC_DIP_03 extracts two Unicode PDF pages with page markers', async () => {
    const source = await responseData(importSource('Policy', 'policy.pdf'), 201);
    expect((await sourceDetail(source.id)).content).toBe('[Page 1]\nĐổi trả\n\n[Page 2]\nBảo hành');
  });

  test('TC_DIP_04 extracts seed records as Markdown', async () => {
    const source = await responseData(importSource('Seed FAQ', 'faqSeed.js', { extract: 'SEEDED_KNOWLEDGE' }), 201);
    expect((await sourceDetail(source.id)).content).toBe(`# Knowledge\n\n## Returns\n\n${answerA}\n\n## Warranty\n\n${answerB}`);
  });

  test('TC_DIP_05 rejects an unsupported file extension', async () => {
    await expectError(importSource('Sample', 'sample.exe'), 422, 'UNSUPPORTED_SOURCE',
      'Use TXT, Markdown, DOCX, JSON, YAML, text PDF or a source file');
  });

  test('TC_DIP_07 rejects malformed JSON and YAML', async () => {
    for (const [file, code, message] of [
      ['broken.json', 'INVALID_JSON_SOURCE', 'JSON source file is malformed'],
      ['broken.yaml', 'INVALID_YAML_SOURCE', 'YAML source file is malformed'],
    ]) await expectError(importSource(file, file), 422, code, message);
  });

  test('TC_DIP_08 rejects parent-relative and absolute snapshot paths', async () => {
    for (const path of ['../policy.md', join(workspace, 'policy.md')]) {
      expect((await importSource('Policy', path).expect(400)).body.message).toBe('Invalid file path');
    }
  });
});

test('TC_DIP_06 rejects an upload over 10 MiB', async () => {
  await api('post', '/sources/upload').attach('file', Buffer.alloc(10_485_761, 'a'), 'large.txt').expect(413);
});

test('TC_DIP_09 preserves literal markup in the JSON content', async () => {
  const content = '<strong>Returns</strong> — Đổi trả';
  const source = await createSource('Markup sample', content);
  expect((await sourceDetail(source.id)).content).toBe(content);
});

test('TC_DIP_10 masks a bearer value in the project profile purpose', async () => {
  const source = await responseData(api('post', '/sources/from-project').send({
    description: 'FAQ assistant. Example header: Bearer fixture-token-123',
  }), 201);
  const { content } = await sourceDetail(source.id);
  const purpose = content.split('## What the chatbot is for\n')[1]?.split('\n## ')[0];
  expect(purpose).toContain('FAQ assistant. Example header: Bearer [REDACTED]');
});

test('TC_DIP_11 rejects a repeated save with a stale revision', async () => {
  const { id } = await draft();
  const body = { revision: 0, definition: { rules: 'Answer in Vietnamese.' }, cases: [] };
  await patch(id, body).expect(200);
  await expectError(patch(id, body), 409, 'STALE_REVISION', 'Benchmark changed. Reload before saving.');
});

test('TC_DIP_12 requires scoring confirmation before approval', async () => {
  const { id } = sharedProfile.versions[0];
  await expectError(approve(id, 0), 422, 'SCORING_UNCONFIRMED', 'Confirm the scoring weights and pass mark before approving.');
});

test('TC_DIP_13 queues a consented benchmark proposal', async () => {
  const { id } = await draft();
  await fixture.saveDraft(id, {
    revision: 0, cases: [], definition: {
      sourceIds: [sharedSource.id], scenarioCount: 4, repetitions: 1,
      judge: { generationConsent: true, generatorModel: 'gemini-3.5-flash-lite', model: 'gemini-3.8-flash' },
    },
  });
  const body = await responseData(api('post', `/profile-versions/${id}/propose`), 202);
  try {
    expect(body.jobId).toEqual(expect.any(String));
    expect(body.jobId).not.toHaveLength(0);
  } finally {
    if (typeof body.jobId === 'string' && body.jobId) {
      await fixture.db.job.updateMany({ where: { id: body.jobId, status: 'QUEUED' }, data: { status: 'CANCELED', finishedAt: new Date() } });
    }
  }
}, 240_000);

test('TC_DIP_14 requires a description for a project without profile material', async () => {
  const emptyProject = await fixture.db.project.create({ data: { name: 'Empty project', ownerId: fixture.owner.id } });
  await expectError(api('post', '/sources/from-project', 'owner', emptyProject.id).send({}), 422, 'PROFILE_EMPTY',
    'No system prompt or README was found in this project. Describe your chatbot in a few sentences, then try again.');
});

test('TC_DIP_15 lists two ready versions for duplicate source names', async () => {
  await createSource('DuplicatePolicy');
  await createSource('DuplicatePolicy', 'Returns within 14 days');
  const sources = await responseData(api('get', '/sources'), 200);
  expect(sources.filter(source => source.name === 'DuplicatePolicy' && source.status === 'READY')
    .map(source => source.version).sort()).toEqual([1, 2]);
});

test('TC_DIP_17 rejects edits to an approved version', async () => {
  const { id } = await fixture.benchmark([refundCase], { ...confirmed, sourceIds: [sharedSource.id] });
  await expectError(patch(id, { revision: 2, definition: { rules: 'Change the policy.' }, cases: [] }),
    409, 'IMMUTABLE_VERSION', 'Approved benchmark versions cannot be edited');
});

test('TC_DIP_18 denies all source and profile mutations to viewers', async () => {
  const profile = `/profiles/${sharedProfile.id}`;
  const version = `/profile-versions/${sharedProfile.versions[0].id}`;
  for (const [method, path, body] of [
    ['post', '/sources', { name: 'Policy', content: shortAnswer }],
    ['post', '/sources/upload'],
    ['delete', `/sources/${sharedSource.id}`],
    ['post', '/profiles', { name: 'Refund benchmark' }],
    ['patch', profile, { archived: true }],
    ['post', `${profile}/versions`],
    ['patch', version, { revision: 0, definition: {}, cases: [] }],
    ['post', `${version}/approve`, { revision: 0 }],
    ['post', `${version}/propose`],
  ]) {
    const request = api(method, path, 'viewer');
    if (path === '/sources/upload') request.attach('file', Buffer.from(shortAnswer), 'policy.txt');
    else if (body) request.send(body);
    await expectError(request, 403, 'CAPABILITY_DENIED', 'Your role does not allow this action');
  }
});

test('TC_DIP_19 hides project sources and profiles from non-members', async () => {
  const source = `/sources/${sharedSource.id}`;
  for (const [method, path, body] of [
    ...['/sources', source, '/profiles', `/profiles/${sharedProfile.id}`].map(path => ['get', path]),
    ['post', '/sources', { name: 'Policy', content: 'Returns in 7 days' }],
    ['post', '/profiles', { name: 'Refund benchmark' }],
    ['delete', source],
  ]) {
    const request = api(method, path, 'outsider');
    await expectError(body ? request.send(body) : request, 404, 'PROJECT_NOT_FOUND', 'Project not found');
  }
});

test('TC_DIP_20 hides both versions when the latest is removed', async () => {
  const first = await createSource('Refund policy');
  const second = await createSource('Refund policy', 'Returns within 14 days');
  await api('delete', `/sources/${second.id}`).expect(200);
  const sources = await responseData(api('get', '/sources'), 200);
  expect(sources.filter(source => [first.id, second.id].includes(source.id))).toEqual([]);
});

test('TC_DIP_21 requires the multipart file field', async () => {
  await expectError(api('post', '/sources/upload').field('name', 'FAQ'), 422, 'FILE_REQUIRED', 'Choose a knowledge file');
});

test('TC_DIP_22 validates the source name', async () => {
  for (const name of [undefined, 7, '   ', 'a'.repeat(201)]) {
    await expectError(api('post', '/sources').send({ name, content: 'Returns in 7 days' }), 422, 'INVALID_NAME', 'Enter a source name');
  }
});

test('TC_DIP_23 enforces the pasted content length and type', async () => {
  for (const content of [undefined, 7, '', '   ', 'a'.repeat(200001)]) {
    await expectError(api('post', '/sources').send({ name: 'Paste boundary', content }),
      422, 'INVALID_SOURCE_SIZE', 'Enter 1 to 200,000 characters');
  }
});

test('TC_DIP_24 prepares an uploaded text file as a ready source', async () => {
  const { jobId, sourceId } = await responseData(api('post', '/sources/upload')
    .attach('file', Buffer.from(localizedAnswer), 'live-upload.txt'), 202);
  await fixture.prepare(jobId);
  await pollingExpect.poll(async () => (
    await responseData(api('get', `/preparations/${jobId}`), 200)
  ).status, { timeout: 180_000 }).toBe('SUCCESS');
  expect((await sourceDetail(sourceId)).status).toBe('READY');
}, 240_000);

test('TC_DIP_26 validates the benchmark name', async () => {
  for (const name of [undefined, 42, '   ', 'a'.repeat(151)]) {
    await expectError(api('post', '/profiles').send({ name }), 422, 'INVALID_NAME', 'Enter a benchmark name (1-150 characters)');
  }
});

test('TC_DIP_27 requires a draft revision to save', async () => {
  await expectError(patch(sharedProfile.versions[0].id, { definition: {}, cases: [] }),
    422, 'REVISION_REQUIRED', 'Provide the current draft revision');
});

test('TC_DIP_28 rejects duplicate case keys', async () => {
  const duplicate = {
    caseKey: 'refund', title: 'Refund', taskType: 'HAPPY_PATH', turns: [{ content: 'Can I get a refund?' }],
    criteria: [{ key: 'refundWindow', rule: { type: 'containsAll', expected: ['7 days'] } }],
  };
  await expectError(patch((await draft()).id, { revision: 0, definition: {}, cases: [duplicate, duplicate] }),
    422, 'DUPLICATE_CASE', 'Case keys must be unique');
});

test('TC_DIP_29 approves a valid confirmed draft', async () => {
  const { id } = await draft();
  await fixture.saveDraft(id, { revision: 0, definition: { ...confirmed, sourceIds: [sharedSource.id] }, cases: [refundCase] });
  expect((await responseData(approve(id, 1), 200)).status).toBe('APPROVED');
});

test('TC_DIP_30 rejects approval of a confirmed draft with no cases', async () => {
  const { id } = await draft();
  await fixture.saveDraft(id, { revision: 0, definition: confirmed, cases: [] });
  await expectError(approve(id, 1), 422, 'EMPTY_BENCHMARK', 'Add at least one benchmark case');
});

test('TC_DIP_31 requires authentication for source and profile requests', async () => {
  for (const request of [api('get', '/sources', 'anonymous'), api('post', '/profiles', 'anonymous').send({ name: 'Refund benchmark' })]) {
    expect((await request.expect(401)).body.message).toBe('Token not found!');
  }
});

test('TC_DIP_32 cannot remove a source while it is processing', async () => {
  const { sourceId } = await responseData(api('post', '/sources/upload').attach('file', Buffer.from(shortAnswer), 'Pending FAQ'), 202);
  await expectError(api('delete', `/sources/${sourceId}`), 409, 'SOURCE_PROCESSING',
    'Wait until the document finishes processing, then remove it');
}, 240_000);

test('TC_DIP_33 allows a viewer to read sources and profiles', async () => {
  for (const path of ['/sources', `/sources/${sharedSource.id}`, '/profiles', `/profiles/${sharedProfile.id}`]) {
    await api('get', path, 'viewer').expect(200);
  }
});
