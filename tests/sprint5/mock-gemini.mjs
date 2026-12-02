import { jest } from '@jest/globals';

export function unexpectedGemini() {
  throw new Error('Unexpected Gemini request in a deterministic Sprint 5 fixture');
}

export function mockGemini() {
  jest.unstable_mockModule('../../server/src/services/gemini.service.js', () => ({
    getGeminiApiKey: unexpectedGemini,
    generateText: unexpectedGemini,
    generateTextWithTelemetry: unexpectedGemini,
    generateMultimodalText: unexpectedGemini,
  }));
}
