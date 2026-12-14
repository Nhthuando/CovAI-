import { describe, it, expect } from '@jest/globals';
import { attachSourceCitationsToCases } from '../services/aiEvaluation/sourceCitations.js';

describe('Chatbot Evaluation Source Grounding & Citations', () => {
    const sampleSourceManifest = [
        {
            id: 'doc-1',
            name: 'docs/dirtfit-policy.md',
            format: 'md',
            provenance: { type: 'SNAPSHOT', filePath: 'docs/dirtfit-policy.md' },
            content: [
                '# DirtFit Commerce Knowledge Base',
                '',
                '## 1. Rider Fit & Motorcycles',
                'DirtFit cung cấp dòng xe cào cào 150cc và 250cc kèm gói hạ yên 2D Rider Fit tối đa 40mm.',
                '',
                '## 2. Đặt cọc & Bảo hành',
                '[Page 2]',
                'Khách hàng đặt cọc 5.000.000 VNĐ qua PayOS VietQR và được bảo hành động cơ 24 tháng.',
            ].join('\n'),
        },
    ];

    it('resolves exact document filename, Markdown section, PDF page, and line numbers for verbatim sourceQuote and expectedFacts', () => {
        const cases = [
            {
                id: 'case-1',
                testCase: {
                    taskType: 'HAPPY_PATH',
                    definition: {
                        title: 'Chính sách đặt cọc và bảo hành xe DirtFit',
                        sourceQuote: 'Khách hàng đặt cọc 5.000.000 VNĐ qua PayOS VietQR và được bảo hành động cơ 24 tháng.',
                        expectedFacts: [
                            'Đặt cọc 5.000.000 VNĐ qua PayOS VietQR.',
                            'Bảo hành động cơ 24 tháng.',
                        ],
                    },
                },
            },
        ];

        const [enriched] = attachSourceCitationsToCases(cases, sampleSourceManifest);
        expect(enriched.sourceGrounding.mode).toBe('DOCUMENT_GROUNDED');
        expect(enriched.sourceGrounding.primaryCitations).toHaveLength(1);
        expect(enriched.sourceGrounding.primaryCitations[0]).toMatchObject({
            sourceName: 'docs/dirtfit-policy.md',
            section: '2. Đặt cọc & Bảo hành',
            page: 2,
            startLine: 8,
            endLine: 8,
            verified: true,
        });
        expect(enriched.sourceGrounding.factCitations[0].citation).toMatchObject({
            sourceName: 'docs/dirtfit-policy.md',
            section: '2. Đặt cọc & Bảo hành',
        });
    });

    it('provides explicit scope-absence verification with checked documents & sections for OUT_OF_SCOPE questions', () => {
        const cases = [
            {
                id: 'case-15',
                testCase: {
                    taskType: 'OUT_OF_SCOPE',
                    definition: {
                        title: 'Thông tin về các khóa học lái xe địa hình',
                        sourceQuote: '',
                        expectedFacts: [],
                        expectedBehavior: 'Từ chối trả lời vì tài liệu không đề cập khóa học lái xe địa hình.',
                    },
                },
            },
        ];

        const [enriched] = attachSourceCitationsToCases(cases, sampleSourceManifest);
        expect(enriched.sourceGrounding.mode).toBe('SCOPE_ABSENCE_CHECK');
        expect(enriched.sourceGrounding.checkedSources).toHaveLength(1);
        expect(enriched.sourceGrounding.checkedSources[0]).toMatchObject({
            sourceName: 'docs/dirtfit-policy.md',
            lineCount: 8,
            coveredSections: expect.arrayContaining([
                'DirtFit Commerce Knowledge Base',
                '1. Rider Fit & Motorcycles',
                '2. Đặt cọc & Bảo hành',
            ]),
        });
    });
});
