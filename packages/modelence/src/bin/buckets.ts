import { ACTION_REQUIRED_EXIT_CODE } from './actionRequired';
import { describeTargetFlags } from './deployTarget';
import { openEnvironment, type EnvironmentOptions } from './environmentSession';
import { formatTable, printJson, printLine, printNote } from './output';

/*
  `modelence buckets`: the S3 buckets of a cloud environment, named as in
  modelence.config.json. Coding agents run these, so a key's secret is never
  printed (the app gets it through its variables), and `delete` only prints a
  link: a person confirms the deletion in the dashboard, so it exits with the
  code for that and not with 0.
*/

export interface BucketSummary {
  name: string;
  status: 'provisioning' | 'ready' | 'failed' | 'deleting';
  // Whether the running build's config has it; null when that build is from
  // before resources were in the config, so nobody can tell.
  declared: boolean | null;
  // Null until it is created. The status doesn't tell: a bucket can exist
  // while it is still being set up.
  bucket: CreatedBucket | null;
}

type BlockReason = 'plan' | 'suspended' | 'deleted';

export interface CreatedBucket {
  name: string;
  region: string;
  publicUrl: string;
  publicPaths: string[];
  blockedFor: BlockReason | null;
  // In dollars; the estimate is null until a whole day of usage is reported.
  monthCost: number;
  estimatedMonthlyCost: number | null;
  hasOldKey: boolean;
}

export interface BucketKey {
  accessKeyId: string;
  isCurrent: boolean;
  createdAt: string | null;
  lastUsedAt: string | null;
}

type KeyReplacement = { restarted: true } | { restarted: false; reason: string };

export interface BucketOptions extends EnvironmentOptions {
  json?: boolean;
}

const BLOCK_REASONS: Record<BlockReason, string> = {
  plan: 'the organization has no paid plan; subscribe again to restore access',
  suspended: 'the app is suspended',
  deleted: 'it was deleted',
};

function formatCost(dollars: number): string {
  return dollars > 0 && dollars < 0.01 ? '<$0.01' : `$${dollars.toFixed(2)}`;
}

function describeEstimate({ estimatedMonthlyCost }: CreatedBucket): string {
  return estimatedMonthlyCost === null ? 'not yet known' : `${formatCost(estimatedMonthlyCost)}/mo`;
}

function describeStatus({ status, bucket, declared }: BucketSummary): string {
  const state = bucket?.blockedFor ? 'blocked' : status;
  return declared === false ? `${state} (not in config)` : state;
}

function describeKey({ accessKeyId, isCurrent, createdAt, lastUsedAt }: BucketKey): string {
  const details = [
    createdAt ? `created ${createdAt}` : null,
    lastUsedAt ? `last used ${lastUsedAt}` : 'never used',
  ].filter(Boolean);
  return `${isCurrent ? 'Key' : 'Old key'}: ${accessKeyId}, ${details.join(', ')}`;
}

// The command to run next, for the same environment.
function nextCommand(command: string, options: EnvironmentOptions): string {
  return ['npx modelence@latest buckets', command, describeTargetFlags(options)]
    .filter(Boolean)
    .join(' ');
}

function describeColumns(bucket: CreatedBucket): string[] {
  return [
    describeEstimate(bucket),
    formatCost(bucket.monthCost),
    bucket.publicPaths.join(', ') || 'none',
  ];
}

export async function bucketsList(options: BucketOptions): Promise<void> {
  const session = await openEnvironment(options);
  const result = await session.get<{ buckets: BucketSummary[] }>('/api/cli/buckets');
  if (options.json) {
    printJson(result);
    return;
  }
  if (result.buckets.length === 0) {
    printNote('No S3 buckets. Declare one in modelence.config.json and deploy.');
    return;
  }
  const rows = result.buckets.map((summary) => [
    summary.name,
    describeStatus(summary),
    ...(summary.bucket ? describeColumns(summary.bucket) : ['-', '-', '-']),
  ]);
  formatTable([['NAME', 'STATUS', 'ESTIMATE', 'THIS MONTH', 'PUBLIC'], ...rows]).forEach((line) =>
    printLine(line)
  );
}

export function formatBucket(summary: BucketSummary, keys: BucketKey[]): string[] {
  const title = `${summary.name}: ${describeStatus(summary)}`;
  const { bucket } = summary;
  if (!bucket) {
    return [title, 'Bucket: none yet'];
  }
  const { blockedFor, publicPaths } = bucket;
  return [
    title,
    ...(blockedFor
      ? [`Nobody can reach its files: ${BLOCK_REASONS[blockedFor] ?? blockedFor}.`]
      : []),
    `Bucket: ${bucket.name} (${bucket.region})`,
    ...(publicPaths.length > 0
      ? publicPaths.map((path) => `Public: ${bucket.publicUrl}/${path}`)
      : ['Public: none']),
    `Cost: ${formatCost(bucket.monthCost)} this month so far, estimate ${describeEstimate(bucket)}`,
    ...keys.map(describeKey),
  ];
}

export async function bucketsShow(name: string, options: BucketOptions): Promise<void> {
  const session = await openEnvironment(options);
  const { buckets } = await session.get<{ buckets: BucketSummary[] }>('/api/cli/buckets');
  const summary = buckets.find((candidate) => candidate.name === name);
  if (!summary) {
    throw new Error(`This environment has no S3 bucket "${name}".`);
  }
  const { keys } =
    summary.status === 'ready'
      ? await session.get<{ keys: BucketKey[] }>('/api/cli/buckets/keys', { name })
      : { keys: [] };
  if (options.json) {
    printJson({ ...summary, keys });
    return;
  }
  formatBucket(summary, keys).forEach((line) => printLine(line));
}

export async function bucketsReplaceKey(name: string, options: BucketOptions): Promise<void> {
  const session = await openEnvironment(options, 'write');
  const result = await session.post<KeyReplacement>('/api/cli/buckets/replace-key', { name });
  if (options.json) {
    printJson(result);
    return;
  }
  printLine(
    result.restarted
      ? `Replaced the key of ${name}. The environment is restarting to get it.`
      : `Replaced the key of ${name}. ${result.reason} The app gets the new key with the next deploy or restart.`
  );
  printNote(
    `The old key works until you delete it. ${nextCommand(`show ${name}`, options)} shows when it was last used, and ${nextCommand(`delete-old-key ${name}`, options)} deletes it.`
  );
}

export async function bucketsDeleteOldKey(name: string, options: BucketOptions): Promise<void> {
  const session = await openEnvironment(options, 'write');
  const result = await session.post<{ success: boolean }>('/api/cli/buckets/delete-old-key', {
    name,
  });
  if (options.json) {
    printJson(result);
    return;
  }
  printLine(`Deleted the old key of ${name}.`);
}

export async function bucketsDelete(name: string, options: BucketOptions): Promise<void> {
  const session = await openEnvironment(options);
  const result = await session.post<{ url: string }>('/api/cli/buckets/delete', { name });
  // Set, not thrown: the link is the command's output, on stdout.
  process.exitCode = ACTION_REQUIRED_EXIT_CODE;
  if (options.json) {
    printJson(result);
    return;
  }
  printLine(`Nothing is deleted yet. A person confirms deleting ${name} at ${result.url}`);
}
