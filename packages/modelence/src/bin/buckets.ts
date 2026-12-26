import { describeTargetFlags } from './deployTarget';
import { openEnvironment, type EnvironmentOptions } from './environmentSession';
import { formatTable, printJson, printLine, printNote } from './output';

/*
  `modelence buckets`: the S3 buckets of a cloud environment, named as in
  modelence.config.json. Coding agents run these, so a key's secret is never
  printed (the app gets it through its variables), and `delete` only prints a
  link: a person confirms the deletion in the dashboard.
*/

export interface BucketSummary {
  name: string;
  status: string;
  declared: boolean | null;
  bucket: string | null;
  region: string | null;
  publicUrl: string | null;
  publicPaths: string[];
  blockedFor: string | null;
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

const BLOCK_REASONS: Record<string, string> = {
  plan: 'the organization has no paid plan; subscribe again to restore access',
  suspended: 'the app is suspended',
};

function formatCost(dollars: number): string {
  return dollars > 0 && dollars < 0.01 ? '<$0.01' : `$${dollars.toFixed(2)}`;
}

function describeEstimate({ estimatedMonthlyCost }: BucketSummary): string {
  return estimatedMonthlyCost === null ? 'not yet known' : `${formatCost(estimatedMonthlyCost)}/mo`;
}

function describeStatus({ status, blockedFor, declared }: BucketSummary): string {
  const state = blockedFor ? 'blocked' : status;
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
  const rows = result.buckets.map((bucket) => [
    bucket.name,
    describeStatus(bucket),
    describeEstimate(bucket),
    formatCost(bucket.monthCost),
    bucket.publicPaths.join(', ') || 'none',
  ]);
  formatTable([['NAME', 'STATUS', 'ESTIMATE', 'THIS MONTH', 'PUBLIC'], ...rows]).forEach((line) =>
    printLine(line)
  );
}

export function formatBucket(bucket: BucketSummary, keys: BucketKey[]): string[] {
  const blocked = bucket.blockedFor && (BLOCK_REASONS[bucket.blockedFor] ?? bucket.blockedFor);
  return [
    `${bucket.name}: ${describeStatus(bucket)}`,
    ...(blocked ? [`Nobody can reach its files: ${blocked}.`] : []),
    ...(bucket.bucket ? [`Bucket: ${bucket.bucket} (${bucket.region})`] : []),
    ...(bucket.publicPaths.length > 0
      ? bucket.publicPaths.map((path) => `Public: ${bucket.publicUrl}/${path}`)
      : ['Public: none']),
    `Cost: ${formatCost(bucket.monthCost)} this month so far, estimate ${describeEstimate(bucket)}`,
    ...keys.map(describeKey),
  ];
}

export async function bucketsShow(name: string, options: BucketOptions): Promise<void> {
  const session = await openEnvironment(options);
  const { buckets } = await session.get<{ buckets: BucketSummary[] }>('/api/cli/buckets');
  const named = buckets.filter((candidate) => candidate.name === name);
  // Failed attempts can linger beside the bucket that works.
  const bucket = named.find(({ status }) => status === 'ready') ?? named.at(-1);
  if (!bucket) {
    throw new Error(`This environment has no S3 bucket "${name}".`);
  }
  const { keys } =
    bucket.status === 'ready'
      ? await session.get<{ keys: BucketKey[] }>('/api/cli/buckets/keys', { name })
      : { keys: [] };
  if (options.json) {
    printJson({ ...bucket, keys });
    return;
  }
  formatBucket(bucket, keys).forEach((line) => printLine(line));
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
  if (options.json) {
    printJson(result);
    return;
  }
  printLine(`Nothing is deleted yet. A person confirms deleting ${name} at ${result.url}`);
}
