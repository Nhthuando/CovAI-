import { describe, test, expect } from '@jest/globals';

const { detectChatbotModels } = await import('../services/aiEvaluation/designAudit.service.js');

describe('Chatbot model detection', () => {
    test('detects a Gemini model fallback in source code', () => {
        expect(detectChatbotModels([{ path: 'src/ai.js', content: "const model = process.env.GEMINI_MODEL || 'gemini-2.5-flash';" }]))
            .toEqual([{ id: 'gemini-2.5-flash', origin: 'src/ai.js' }]);
    });

    test('ranks models by frequency', () => {
        expect(detectChatbotModels([{ path: 'src/ai.js', content: `"gpt-4o-mini"; "gpt-4o-mini"; 'gpt-4o';` }]))
            .toEqual([{ id: 'gpt-4o-mini', origin: 'src/ai.js' }, { id: 'gpt-4o', origin: 'src/ai.js' }]);
    });

    test('ignores non-chat models and package names', () => {
        expect(detectChatbotModels([{ path: 'src/ai.js', content: `'text-embedding-3-small'; 'gemini-embedding-001'; "whisper-1"; import x from 'mistralai'; 'llamaindex';` }]))
            .toEqual([]);
    });

    test('detects models in Python content', () => {
        expect(detectChatbotModels([{ path: 'app.py', content: 'client.chat.completions.create(model="deepseek-chat")' }]))
            .toEqual([{ id: 'deepseek-chat', origin: 'app.py' }]);
    });

    test('limits results and handles empty or invalid file contents', () => {
        const files = [{ path: 'src/ai.js', content: `'gpt-4o'; 'gemini-2.5-flash'; 'deepseek-chat'; 'claude-3-haiku';` }];
        expect(detectChatbotModels(files)).toHaveLength(3);
        expect(detectChatbotModels(files, { limit: 1 })).toHaveLength(1);
        expect(detectChatbotModels()).toEqual([]);
        expect(detectChatbotModels([])).toEqual([]);
        expect(detectChatbotModels([{}])).toEqual([]);
        expect(detectChatbotModels([{ content: 5 }])).toEqual([]);
    });
});
