import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openEnvironment } from './environmentSession';
import { logs, parseSince, type LogLine } from './logs';
import { StudioApiError } from './studioApi';

vi.mock('./environmentSession', () => ({ openEnvironment: vi.fn() }));

const get = vi.fn();
const target = { app: 'shop', env: 'prod' };
let printed: string[];
let noted: string[];

const line = (second: number, message: string): LogLine => ({
  timestamp: new Date(Date.UTC(2026, 10, 25, 10, 0, second)).toISOString(),
  service: 'web',
  containerId: 'c1',
  message,
});

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(openEnvironment).mockResolvedValue({ host: 'https://h', get, post: vi.fn() });
  printed = [];
  noted = [];
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk) =>
    Boolean(printed.push(`${chunk}`))
  );
  vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => Boolean(noted.push(`${chunk}`)));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('parseSince', () => {
  const now = new Date('2026-11-25T10:00:00.000Z');
  it.each([
    ['10m', '2026-11-25T09:50:00.000Z'],
    ['2h', '2026-11-25T08:00:00.000Z'],
    ['2026-11-24T00:00:00Z', '2026-11-24T00:00:00.000Z'],
  ])('reads %s', (value, expected) => {
    expect(parseSince(value, now)).toBe(expected);
  });

  it('refuses anything else', () => {
    expect(() => parseSince('a while', now)).toThrow('--since takes');
  });
});

describe('logs', () => {
  it('asks for what the flags say and prints one line each', async () => {
    get.mockResolvedValue({ lines: [line(1, 'hello\n')], unreadServices: [] });
    await logs({ ...target, service: 'web', lines: '50' });
    expect(get).toHaveBeenCalledWith('/api/cli/logs', { service: 'web', limit: 50 });
    expect(printed).toEqual(['2026-11-25T10:00:01.000Z web/c1 hello\n']);
  });

  it('prints JSON lines', async () => {
    get.mockResolvedValue({ lines: [line(1, 'a'), line(2, 'b')], unreadServices: [] });
    await logs({ ...target, json: true });
    expect(printed.map((text) => JSON.parse(text).message)).toEqual(['a', 'b']);
  });

  it('refuses a bad count before signing in', async () => {
    await expect(logs({ ...target, lines: 'x' })).rejects.toThrow('--lines must be');
    expect(openEnvironment).not.toHaveBeenCalled();
  });

  it('follows from the cursor, printing what comes after it and riding out a busy Studio', async () => {
    vi.useFakeTimers();
    get
      .mockResolvedValueOnce({ lines: [line(1, 'a')], unreadServices: [], cursor: 'c1' })
      .mockRejectedValueOnce(new StudioApiError('busy', 503))
      // Lines can arrive late and repeat: each one Studio returns is printed.
      .mockResolvedValueOnce({
        lines: [line(0, 'late'), line(2, 'tick'), line(2, 'tick')],
        unreadServices: [],
        cursor: 'c2',
      })
      .mockRejectedValueOnce(new StudioApiError('no access', 400));
    const following = logs({ ...target, since: '2026-11-25T09:00:00Z', follow: true }).catch(
      (error: Error) => error
    );
    await vi.advanceTimersByTimeAsync(15_000);
    expect(String(await following)).toContain('no access');
    expect(printed.map((text) => text.trim().split(' ').at(-1))).toEqual([
      'a',
      'late',
      'tick',
      'tick',
    ]);
    expect(noted.join('')).toContain('retrying');
    // The failed poll's cursor is sent again, and --since only shapes the first read.
    expect(get.mock.calls.slice(1).map(([, query]) => query)).toEqual([
      { limit: 1000, cursor: 'c1' },
      { limit: 1000, cursor: 'c1' },
      { limit: 1000, cursor: 'c2' },
    ]);
  });

  it('refuses to follow a Studio that returns no cursor', async () => {
    get.mockResolvedValue({ lines: [line(1, 'a')], unreadServices: [] });
    await expect(logs({ ...target, follow: true })).rejects.toThrow('does not support --follow');
    expect(get).toHaveBeenCalledTimes(1);
  });
});

it('says that a service is unread even after a network warning', async () => {
  vi.useFakeTimers();
  const page = (unreadServices: string[]) => ({ lines: [], unreadServices, cursor: 'c' });
  get
    .mockResolvedValueOnce({ lines: [line(1, 'a')], unreadServices: [], cursor: 'c' })
    .mockRejectedValueOnce(new StudioApiError('busy', 503))
    .mockResolvedValueOnce(page(['worker']))
    .mockResolvedValueOnce(page(['worker']))
    .mockRejectedValueOnce(new StudioApiError('no access', 400));
  const following = logs({ ...target, follow: true }).catch((error: Error) => error);
  await vi.advanceTimersByTimeAsync(20_000);
  await following;
  expect(noted.filter((text) => text.includes('retrying'))).toHaveLength(1);
  expect(noted.filter((text) => text.includes('worker'))).toHaveLength(1);
  expect(printed).toHaveLength(1);
});

it('says which services could not be read', async () => {
  get.mockResolvedValue({ lines: [line(1, 'a')], unreadServices: ['worker'] });
  await logs(target);
  expect(printed).toHaveLength(1);
  expect(noted.join('')).toContain('worker');
});
