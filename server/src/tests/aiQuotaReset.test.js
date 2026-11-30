import { jest, it, expect } from '@jest/globals';
const user = { findUnique: jest.fn(), update: jest.fn() };
await jest.unstable_mockModule('../config/prisma.js', () => ({ default: { user } }));
const { checkAndIncrementQuota } = await import('../services/aiQuota.service.js');

it('does not block AI requests with a daily application quota', async () => {
    await expect(checkAndIncrementQuota('owner')).resolves.toBe(true);
    expect(user.findUnique).not.toHaveBeenCalled();
    expect(user.update).not.toHaveBeenCalled();
});
