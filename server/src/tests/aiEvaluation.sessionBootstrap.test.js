import { test, expect, afterAll } from '@jest/globals';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { analyzeChatbotWorkspace } from '../services/aiEvaluation/designAudit.service.js';
import { executeTurn } from '../services/aiEvaluation/httpJson.adapter.js';
import { targetSchema } from '../services/aiEvaluation/contracts.js';

const tempDirs = [];
function fixture(files, dependencies = { express: '*', openai: '*', mongoose: '*' }) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'covai-session-'));
    tempDirs.push(dir);
    const entries = { 'package.json': JSON.stringify({ scripts: { start: 'node server.js' }, dependencies }), ...files };
    for (const [name, content] of Object.entries(entries)) {
        const destination = path.join(dir, name);
        fs.mkdirSync(path.dirname(destination), { recursive: true });
        fs.writeFileSync(destination, content);
    }
    return dir;
}
afterAll(() => { for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true }); });

const supportHub = {
    'server.js': `const express = require('express');
const conversationRoutes = require('./routes/conversations');
const messageRoutes = require('./routes/messages');
const app = express();
app.use(express.json());
app.use('/api/conversations', conversationRoutes);
app.use('/api/messages', messageRoutes);
app.listen(process.env.PORT || 3000);`,
    'routes/conversations.js': `const express = require('express');
const { v4: uuidv4 } = require('uuid');
const Conversation = require('../models/Conversation');
const router = express.Router();
router.post('/', async (req, res) => {
    try {
        const { customerId = uuidv4(), customerName = 'Guest Customer', customerEmail = '' } = req.body;
        let conversation = await Conversation.findOne({ customerId, status: 'active' });
        let isNew = false;
        if (!conversation) { conversation = await Conversation.create({ customerId, customerName, customerEmail }); isNew = true; }
        res.status(isNew ? 201 : 200).json({ success: true, conversation, isNew });
    } catch (error) { res.status(500).json({ success: false, error: error.message }); }
});
module.exports = router;`,
    'routes/messages.js': `const express = require('express');
const Message = require('../models/Message');
const { generateAIResponse } = require('../services/aiService');
const router = express.Router();
router.post('/:conversationId', async (req, res) => {
    try {
        const { conversationId } = req.params;
        const { content, senderType = 'customer' } = req.body;
        if (!content) return res.status(400).json({ success: false, error: 'Content is required' });
        const userMsg = await Message.create({ conversationId, senderType, content });
        let aiMessage = null;
        const aiResult = await generateAIResponse(conversationId, content);
        aiMessage = await Message.create({ conversationId, senderType: 'ai', content: aiResult.content });
        const conversation = { _id: conversationId };
        res.status(201).json({ success: true, message: userMsg, aiMessage, conversation });
    } catch (error) { res.status(500).json({ success: false, error: error.message }); }
});
module.exports = router;`,
    'services/aiService.js': `const OpenAI = require('openai');
const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
async function generateAIResponse(conversationId, content) {
    const r = await openai.chat.completions.create({ model: 'gpt-4o-mini', messages: [{ role: 'system', content: 'You are a support agent.' }, { role: 'user', content }] });
    return { content: r.choices[0].message.content };
}
module.exports = { generateAIResponse };`,
};

test('audit detects create-conversation + templated message route (CommonJS SupportHub)', async () => {
    const dir = fixture(supportHub);
    const result = await analyzeChatbotWorkspace(dir);
    const fill = result.autoFillConfig;
    expect(fill.endpointPath).toBe('/api/messages/{conversationId}');
    expect(fill.conversationMode).toBe('session');
    expect(fill.bindings).toEqual({ '/content': 'latestUserMessage' });
    expect(fill.responsePointer).toBe('/aiMessage/content');
    expect(fill.session).toEqual({ createPath: '/api/conversations', requestTemplate: {}, bindings: { '/customerId': 'generatedConversationId' }, conversationIdPointer: '/conversation/_id' });
    expect(fill.requestTemplate).toEqual({});
    expect(fill.responseConversationIdPointer).toBeUndefined();
});

const managed = { executionMode: 'MANAGED_PROJECT', endpointPath: '/api/messages/{conversationId}', conversationMode: 'session', bindings: { '/content': 'latestUserMessage' }, response: { format: 'json', answer: '/aiMessage/content' }, session: { createPath: '/api/conversations', bindings: { '/customerId': 'generatedConversationId' } } };

test('schema: placeholder needs session; session needs no response.conversationId; other braces rejected', () => {
    const { session, ...noSession } = managed;
    expect(targetSchema.safeParse(noSession).success).toBe(false);
    expect(targetSchema.safeParse(managed).success).toBe(true);
    expect(targetSchema.safeParse({ ...managed, endpointPath: '/api/{other}/x' }).success).toBe(false);
    const normalized = targetSchema.parse({ ...managed, conversationMode: 'messages' });
    expect(normalized.conversationMode).toBe('session');
    expect(targetSchema.safeParse({ ...noSession, conversationMode: 'session' }).success).toBe(false);
});

function recorder(createReply = { success: true, conversation: { _id: 'abc/1' } }) {
    const calls = [];
    const transport = async request => {
        calls.push(request);
        if (request.endpointPath === '/api/conversations') return createReply;
        return { success: true, aiMessage: { content: 'hello' } };
    };
    return { calls, transport };
}
const turn = (extra = {}) => ({ requestId: 'r1', conversationKey: 'key-1', messages: [{ role: 'user', content: 'Hi' }], signal: undefined, ...extra });

test('adapter bootstraps once, substitutes the id and sends the unique customerId', async () => {
    const { calls, transport } = recorder();
    const first = await executeTurn({ ...managed, session: { ...managed.session, conversationIdPointer: '/conversation/_id' } }, turn(), { transport });
    expect(calls.map(call => call.endpointPath)).toEqual(['/api/conversations', '/api/messages/abc%2F1']);
    expect(calls[0].body).toEqual({ customerId: 'key-1' });
    expect(calls[1].body).toEqual({ content: 'Hi' });
    expect(first.answer).toBe('hello');
    expect(first.conversationId).toBe('abc/1');
    // Later turn: the runner passes the previous id, so there is no second bootstrap.
    const later = recorder();
    await executeTurn(managed, turn({ conversationId: 'abc/1' }), { transport: later.transport });
    expect(later.calls.map(call => call.endpointPath)).toEqual(['/api/messages/abc%2F1']);
    // Another attempt gets another customerId.
    await executeTurn(managed, turn({ conversationKey: 'key-2' }), { transport });
    expect(calls[2].body).toEqual({ customerId: 'key-2' });
});

test('adapter falls back to common id pointers and stringifies numbers', async () => {
    const { calls, transport } = recorder({ data: { id: 42 } });
    const result = await executeTurn(managed, turn(), { transport });
    expect(calls[1].endpointPath).toBe('/api/messages/42');
    expect(result.conversationId).toBe('42');
});

test('adapter reports SESSION_UNAVAILABLE when the create reply has no id', async () => {
    const { calls, transport } = recorder({ success: true });
    await expect(executeTurn(managed, turn(), { transport })).rejects.toMatchObject({ code: 'SESSION_UNAVAILABLE', message: 'Could not read the conversation ID from the create-conversation response' });
    expect(calls).toHaveLength(1);
});

test('external mode resolves createPath against the endpoint origin', async () => {
    const urls = [];
    const transport = async request => { urls.push(request.endpoint); return request.endpoint.endsWith('/api/conversations') ? { id: 'z' } : { aiMessage: { content: 'ok' } }; };
    const config = { ...managed, executionMode: 'EXTERNAL_URL', endpoint: 'https://bot.example.com/api/messages/{conversationId}' };
    delete config.endpointPath;
    await executeTurn(config, turn(), { transport });
    expect(urls).toEqual(['https://bot.example.com/api/conversations', 'https://bot.example.com/api/messages/z']);
});
