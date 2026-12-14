import { describe, expect, it } from '@jest/globals';
import { pruneOutdatedDrafts, splitDraftsByFreshness } from '../../../client/src/services/unitDraftFreshness.js';

const draft = (testFile, workspaceRevision, extra = {}) => ({ testFile, status: 'GENERATED', proposalBase: { workspaceRevision }, ...extra });

describe('unit draft freshness', () => {
  it('keeps new drafts applicable when older drafts are still listed', () => {
    const drafts = [draft('a', 8), draft('b', 4), draft('c', 8)];
    const { current, outdated } = splitDraftsByFreshness(drafts);
    expect(current.map(item => item.testFile)).toEqual(['a', 'c']);
    expect(outdated.map(item => item.testFile)).toEqual(['b']);
  });

  it('treats every draft as outdated when the project moved on', () => {
    expect(splitDraftsByFreshness([draft('a', 8)], 9).current).toEqual([]);
  });

  it('keeps drafts without a recorded revision', () => {
    expect(splitDraftsByFreshness([{ testFile: 'a' }], 9).current).toHaveLength(1);
  });

  it('removes only outdated drafts that were not applied', () => {
    const map = { 'a.js': [draft('a', 4)], 'b.js': [draft('b', 4, { status: 'PASSED' })], 'c.js': [draft('c', 9)] };
    expect(Object.keys(pruneOutdatedDrafts(map, 9))).toEqual(['b.js', 'c.js']);
    expect(pruneOutdatedDrafts(map, 4)).toBe(map);
  });
});
