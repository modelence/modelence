import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  bucketsDelete,
  bucketsList,
  bucketsShow,
  formatBucket,
  type BucketSummary,
  type CreatedBucket,
} from './buckets';
import { openEnvironment } from './environmentSession';

vi.mock('./environmentSession', () => ({ openEnvironment: vi.fn() }));

const created: CreatedBucket = {
  name: 'modelence-prod-1',
  region: 'us-west-2',
  publicUrl: 'https://modelence-prod-1.s3.us-west-2.amazonaws.com',
  publicPaths: [],
  blockedFor: null,
  monthCost: 1.234,
  estimatedMonthlyCost: null,
  hasOldKey: false,
};
const summary: BucketSummary = {
  name: 'uploads',
  status: 'ready',
  declared: true,
  bucket: created,
};
const failed: BucketSummary = { name: 'assets', status: 'failed', declared: true, bucket: null };

describe('formatBucket', () => {
  it('shows a private bucket', () => {
    expect(formatBucket(summary, [])).toEqual([
      'uploads: ready',
      'Bucket: modelence-prod-1 (us-west-2)',
      'Public: none',
      'Cost: $1.23 this month so far, estimate not yet known',
    ]);
  });

  it('shows public folders, tiny costs, and both keys with their last use', () => {
    const bucket = {
      ...created,
      publicPaths: ['images/'],
      monthCost: 0.0004,
      estimatedMonthlyCost: 0.02,
    };
    const lines = formatBucket({ ...summary, bucket }, [
      { accessKeyId: 'AK2', isCurrent: true, createdAt: '2026-12-25', lastUsedAt: null },
      { accessKeyId: 'AK1', isCurrent: false, createdAt: null, lastUsedAt: '2026-12-24' },
    ]);
    expect(lines.slice(2)).toEqual([
      'Public: https://modelence-prod-1.s3.us-west-2.amazonaws.com/images/',
      'Cost: <$0.01 this month so far, estimate $0.02/mo',
      'Key: AK2, created 2026-12-25, never used',
      'Old key: AK1, last used 2026-12-24',
    ]);
  });

  it('says why a bucket is blocked and that the config dropped it', () => {
    const bucket: CreatedBucket = { ...created, blockedFor: 'plan' };
    const lines = formatBucket({ ...summary, declared: false, bucket }, []);
    expect(lines[0]).toBe('uploads: blocked (not in config)');
    expect(lines[1]).toContain('no paid plan');
  });

  it('shows one that was never created', () => {
    expect(formatBucket(failed, [])).toEqual(['assets: failed', 'Bucket: none yet']);
  });
});

describe('buckets commands', () => {
  const get = vi.fn();
  const post = vi.fn();
  let output = '';

  beforeEach(() => {
    vi.resetAllMocks();
    output = '';
    vi.mocked(openEnvironment).mockResolvedValue({ get, post } as never);
    vi.spyOn(process.stdout, 'write').mockImplementation((text) => {
      output += String(text);
      return true;
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.exitCode = undefined;
  });

  it('lists a bucket that was never created without a cost', async () => {
    get.mockResolvedValue({ buckets: [summary, failed] });
    await bucketsList({});
    const rows = output.trim().split('\n');
    expect(rows).toHaveLength(3);
    expect(rows[1]).toMatch(/^uploads +ready +not yet known +\$1\.23 +none$/);
    expect(rows[2]).toMatch(/^assets +failed +- +- +-$/);
  });

  it('asks for the keys of a ready bucket only', async () => {
    get.mockImplementation(async (path: string) =>
      path.endsWith('/keys') ? { keys: [] } : { buckets: [summary, failed] }
    );
    await bucketsShow('assets', {});
    expect(get).toHaveBeenCalledTimes(1);
    await bucketsShow('uploads', {});
    expect(get).toHaveBeenLastCalledWith('/api/cli/buckets/keys', { name: 'uploads' });
    await expect(bucketsShow('nope', {})).rejects.toThrow('no S3 bucket "nope"');
  });

  it.each([{ json: true }, {}])('exits with 2 after printing the deletion link (%o)', async (o) => {
    post.mockResolvedValue({ url: 'https://studio/confirm' });
    await bucketsDelete('uploads', o);
    expect(output).toContain('https://studio/confirm');
    expect(process.exitCode).toBe(2);
  });
});
