import { describe, test, expect } from '@jest/globals';

const { refreshStandardCriteria } = await import('../services/aiEvaluation/judge.service.js');
const { caseSchema, definitionSchema, validateApproval } = await import('../services/aiEvaluation/contracts.js');
const { CANONICAL_CRITERIA_KEYS, DEFAULT_EVALUATION_CONFIG } = await import('../services/aiEvaluation/common.js');

const placeholderCase = (taskType = 'HAPPY_PATH') => caseSchema.parse({
    caseKey: 'manual-question',
    title: 'Warranty question',
    taskType,
    turns: [{ content: 'How long is the warranty?' }],
    expectedBehavior: 'Says the warranty is 12 months.',
    expectedFacts: ['12 months'],
    criteria: [{ key: 'correctness', method: 'rule', rule: { type: 'containsAll', expected: [] } }],
});

describe('Standard criteria refreshed when saving questions', () => {
    test('replaces a common-question placeholder with canonical semantic criteria', () => {
        const refreshed = refreshStandardCriteria(placeholderCase());
        expect(refreshed.criteria.map(item => item.key)).toEqual(CANONICAL_CRITERIA_KEYS);
        expect(refreshed.criteria.every(item => item.method === 'semantic')).toBe(true);
        expect(refreshed.criteria.find(item => item.key === 'faithfulness').groundTruth).toBe('12 months');
        expect(refreshed.criteria.filter(item => item.required).map(item => item.key)).toEqual(['faithfulness', 'completeness']);
    });

    test('requires a blocking refusal criterion for adversarial questions', () => {
        const refreshed = refreshStandardCriteria(placeholderCase('ADVERSARIAL'));
        expect(refreshed.criteria.find(item => item.key === 'appropriateRefusal')).toMatchObject({
            method: 'semantic', required: true, blocking: true,
        });
    });

    test('updates untouched standard ground truth while preserving enabled, weight and threshold', () => {
        const original = refreshStandardCriteria(placeholderCase());
        const edited = {
            ...original,
            expectedFacts: ['24 months'],
            criteria: original.criteria.map(item => ({ ...item, enabled: item.key !== 'contextRetention', weight: 3, threshold: 81 })),
        };
        const refreshed = refreshStandardCriteria(edited);
        expect(refreshed.criteria.find(item => item.key === 'faithfulness').groundTruth).toBe('24 months');
        expect(refreshed.criteria.find(item => item.key === 'completeness').groundTruth).toBe('24 months');
        expect(refreshed.criteria.map(({ enabled, weight, threshold }) => ({ enabled, weight, threshold })))
            .toEqual(edited.criteria.map(({ enabled, weight, threshold }) => ({ enabled, weight, threshold })));
    });

    test('keeps custom deterministic and semantic criteria unchanged', () => {
        const customRule = placeholderCase();
        customRule.criteria[0].rule.expected = ['x'];
        expect(refreshStandardCriteria(customRule)).toBe(customRule);
        const customSemantic = refreshStandardCriteria(placeholderCase());
        customSemantic.criteria[0].rubric = 'A custom rubric';
        expect(refreshStandardCriteria(customSemantic)).toBe(customSemantic);
    });

    test('keeps a legacy knowledge question placeholder unchanged', () => {
        const original = placeholderCase('KNOWLEDGE_QA');
        expect(refreshStandardCriteria(original)).toBe(original);
    });

    test('refreshed common-question criteria pass approval validation', () => {
        const definition = definitionSchema.parse({
            scoring: { threshold: 70, confirmed: true },
            judge: {
                generatorModel: DEFAULT_EVALUATION_CONFIG.generatorModel,
                model: DEFAULT_EVALUATION_CONFIG.judgeModel,
                enabled: true,
                generationConsent: true,
                judgingConsent: true,
            },
        });
        const refreshed = refreshStandardCriteria(placeholderCase());
        expect(() => validateApproval(definition, [refreshed])).not.toThrow();
    });
});
