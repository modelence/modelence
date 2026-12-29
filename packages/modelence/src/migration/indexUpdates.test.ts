import { beforeEach, describe, expect, test, vi } from 'vitest';

const mockFindOne = vi.fn();
const mockUpsertOne = vi.fn();

vi.doMock('./db', () => ({
  dbIndexUpdates: { findOne: mockFindOne, upsertOne: mockUpsertOne },
}));

const { claimIndexUpdate } = await import('./indexUpdates');

describe('migration/indexUpdates', () => {
  const startedAt = new Date(1000);

  beforeEach(() => {
    vi.clearAllMocks();
  });

  test.each([
    ['no instance has updated the indexes', null],
    ['an older instance updated them last', { startedAt: new Date(999) }],
    ['an instance started at the same time updated them last', { startedAt }],
  ])('records the instance when %s', async (_, lastUpdate) => {
    mockFindOne.mockResolvedValue(lastUpdate);

    expect(await claimIndexUpdate(startedAt)).toBe(true);
    expect(mockUpsertOne).toHaveBeenCalledWith({ _id: 'indexes' }, { $set: { startedAt } });
  });

  test('refuses when a newer instance updated them last', async () => {
    mockFindOne.mockResolvedValue({ startedAt: new Date(1001) });

    expect(await claimIndexUpdate(startedAt)).toBe(false);
    expect(mockUpsertOne).not.toHaveBeenCalled();
  });
});
