import { expect, test } from '@jest/globals';
import { limitVersionHistory } from '../services/unitTestVersion.service.js';

const version = (id, extra = {}) => ({ versionId: id, type: 'APPLIED', isActive: false, content: 'x'.repeat(1000), ...extra });

test('the oldest batches leave a history that became too large, the baseline and the active version stay', () => {
    const manifest = {
        activeBatchId: 'b3',
        batches: ['b1', 'b2', 'b3'].map(batchId => ({ batchId, fileVersions: { 'a.test.js': `${batchId}_a` } })),
        files: { 'a.test.js': { versions: [version('v1', { type: 'ORIGINAL' }), version('b1_a'), version('b2_a'), version('b3_a', { isActive: true })] } },
    };
    limitVersionHistory(manifest, 4500);
    expect(manifest.batches.map(batch => batch.batchId)).toEqual(['b2', 'b3']);
    expect(manifest.files['a.test.js'].versions.map(item => item.versionId)).toEqual(['v1', 'b2_a', 'b3_a']);

    limitVersionHistory(manifest, 10);
    expect(manifest.batches.map(batch => batch.batchId)).toEqual(['b3']);
    expect(manifest.files['a.test.js'].versions.map(item => item.versionId)).toEqual(['v1', 'b3_a']);
});
