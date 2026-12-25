import { describe, expect, it } from 'vitest';
import { formatBucket, type BucketSummary } from './buckets';

const bucket: BucketSummary = {
  name: 'uploads',
  status: 'ready',
  declared: true,
  bucket: 'modelence-prod-1',
  region: 'us-west-2',
  publicUrl: 'https://modelence-prod-1.s3.us-west-2.amazonaws.com',
  publicPaths: [],
  blockedFor: null,
  monthCost: 1.234,
  estimatedMonthlyCost: null,
  hasOldKey: false,
};

describe('formatBucket', () => {
  it('shows a private bucket', () => {
    expect(formatBucket(bucket, [])).toEqual([
      'uploads: ready',
      'Bucket: modelence-prod-1 (us-west-2)',
      'Public: none',
      'Cost: $1.23 this month so far, estimate not yet known',
    ]);
  });

  it('shows public folders, tiny costs, and both keys with their last use', () => {
    const lines = formatBucket(
      { ...bucket, publicPaths: ['images/'], monthCost: 0.0004, estimatedMonthlyCost: 0.02 },
      [
        { accessKeyId: 'AK2', isCurrent: true, createdAt: '2026-12-25', lastUsedAt: null },
        { accessKeyId: 'AK1', isCurrent: false, createdAt: null, lastUsedAt: '2026-12-24' },
      ]
    );
    expect(lines.slice(2)).toEqual([
      'Public: https://modelence-prod-1.s3.us-west-2.amazonaws.com/images/',
      'Cost: <$0.01 this month so far, estimate $0.02/mo',
      'Key: AK2, created 2026-12-25, never used',
      'Old key: AK1, last used 2026-12-24',
    ]);
  });

  it('says why a bucket is blocked and that the config dropped it', () => {
    const lines = formatBucket({ ...bucket, blockedFor: 'plan', declared: false }, []);
    expect(lines[0]).toBe('uploads: blocked (not in config)');
    expect(lines[1]).toContain('no paid plan');
  });

  it('shows one that was never created', () => {
    const failed = { ...bucket, status: 'failed', bucket: null, region: null, publicUrl: null };
    expect(formatBucket(failed, [])[1]).toBe('Public: none');
  });
});
