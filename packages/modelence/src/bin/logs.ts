import {
  openEnvironment,
  type EnvironmentOptions,
  type EnvironmentSession,
} from './environmentSession';
import { parseCount, printLine, printNote } from './output';
import { isTransientError } from './studioApi';

/*
  `modelence logs`: the recent output of an environment's containers, crashed
  ones included. --json prints one object per line, so it can be followed too.
*/

export interface LogsOptions extends EnvironmentOptions {
  service?: string;
  lines?: string;
  since?: string;
  follow?: boolean;
  json?: boolean;
}

export interface LogLine {
  timestamp: string;
  service: string;
  containerId: string;
  message: string;
}

// Studio shares CloudWatch's read limit between everyone, so not faster.
const FOLLOW_INTERVAL_MS = 5000;
// Per container: one with more lines continues on the next poll.
const FOLLOW_LINES = 1000;

const DURATION_MS: Record<string, number> = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };

// "10m", "2h", or a time.
export function parseSince(value: string, now: Date): string {
  const duration = /^(\d+)([smhd])$/.exec(value);
  if (duration) {
    return new Date(now.getTime() - Number(duration[1]) * DURATION_MS[duration[2]]).toISOString();
  }
  const time = new Date(value);
  if (Number.isNaN(time.getTime())) {
    throw new Error(`--since takes a duration (10m, 2h, 1d) or an ISO time, not "${value}".`);
  }
  return time.toISOString();
}

export function formatLogLine({ timestamp, service, containerId, message }: LogLine): string {
  return `${timestamp} ${service}/${containerId} ${message.replace(/\r?\n$/, '')}`;
}

export async function logs(options: LogsOptions): Promise<void> {
  const limit = parseCount(options.lines, '--lines');
  const since = options.since ? parseSince(options.since, new Date()) : undefined;
  const session = await openEnvironment(options);
  const read = (query: LogQuery) => fetchLines(session, { service: options.service, ...query });
  const print = (line: LogLine) =>
    printLine(options.json ? JSON.stringify(line) : formatLogLine(line));

  const first = await read({ limit, since });
  first.lines.forEach(print);
  noteUnread(first.unreadServices);
  if (options.follow) {
    if (!first.cursor) {
      throw new Error('This Modelence Studio does not support --follow yet.');
    }
    await follow({ read, print, cursor: first.cursor });
  } else if (first.lines.length === 0) {
    printNote('No log lines.');
  }
}

interface LogQuery {
  service?: string;
  limit?: number;
  since?: string;
  cursor?: string;
}

interface LogPage {
  lines: LogLine[];
  unreadServices: string[];
  // Where this read left off: the next read returns exactly the lines after it.
  cursor?: string;
}

async function fetchLines(
  session: EnvironmentSession,
  { service, limit, since, cursor }: LogQuery
): Promise<LogPage> {
  return await session.get<LogPage>('/api/cli/logs', {
    ...(service ? { service } : {}),
    ...(limit ? { limit } : {}),
    ...(since ? { since } : {}),
    ...(cursor ? { cursor } : {}),
  });
}

function noteUnread(services: string[]): void {
  if (services.length > 0) {
    printNote(`Could not read the logs of ${services.join(', ')} just now.`);
  }
}

/*
  Until interrupted. Each poll sends the cursor the previous one returned and
  prints what Studio returns: the lines written after it, each container's
  from where it left off, and a container that started since from its first.
  A poll that fails keeps the cursor, so the next one loses nothing.
*/
async function follow({
  read,
  print,
  cursor,
}: {
  read: (query: LogQuery) => Promise<LogPage>;
  print: (line: LogLine) => void;
  cursor: string;
}): Promise<never> {
  let position = cursor;
  let warnedUnread = false;
  let warnedOffline = false;
  for (;;) {
    await new Promise((resolve) => setTimeout(resolve, FOLLOW_INTERVAL_MS));
    try {
      const page = await read({ limit: FOLLOW_LINES, cursor: position });
      page.lines.forEach(print);
      position = page.cursor ?? position;
      // Each is said once, until it has cleared, rather than on every poll.
      if (!warnedUnread) {
        noteUnread(page.unreadServices);
      }
      warnedUnread = page.unreadServices.length > 0;
      warnedOffline = false;
    } catch (error) {
      if (!isTransientError(error)) {
        throw error;
      }
      if (!warnedOffline) {
        warnedOffline = true;
        printNote(`Could not read the logs, retrying: ${String(error)}`);
      }
    }
  }
}
