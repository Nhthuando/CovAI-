import { describe, expect, test } from '@jest/globals';
import { targetErrorSnippet } from '../services/aiEvaluation/httpJson.adapter.js';

describe('targetErrorSnippet', () => {
    test('removes Google SDK prefixes before truncating the useful error', () => {
        const body = JSON.stringify({ error: '[GoogleGenerativeAI Error]: Error fetching from https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent: [400 Bad Request] API key not valid. Please pass a valid API key.' });
        expect(targetErrorSnippet(body).startsWith('[400 Bad Request] API key not valid')).toBe(true);
    });

    test('truncates plain text to 300 characters plus an ellipsis', () => {
        const snippet = targetErrorSnippet('x'.repeat(400));
        expect(snippet).toHaveLength(201);
        expect(snippet.endsWith('…')).toBe(true);
    });

    test('extracts nested provider error messages', () => {
        expect(targetErrorSnippet('{"error":{"message":"Incorrect API key provided"}}')).toBe('Incorrect API key provided');
    });
});
