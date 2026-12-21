import { beforeEach, describe, expect, test, vi } from 'vitest';
import type { MockedFunction } from 'vitest';
import { MongoBulkWriteError } from 'mongodb';
import { dbDisposableEmailDomains } from './db';
import { isDisposableEmail, updateDisposableEmailListCron } from './disposableEmails';

describe('auth/disposableEmails', () => {
  const findOneSpy = vi.spyOn(dbDisposableEmailDomains, 'findOne');
  const insertMany = vi.fn();
  vi.spyOn(dbDisposableEmailDomains, 'rawCollection').mockReturnValue({ insertMany } as never);

  const bulkWriteError = (...codes: number[]) =>
    new MongoBulkWriteError(
      {
        message: 'bulk write error',
        code: codes[0],
        writeErrors: codes.map((code, index) => ({ code, index })) as never,
      },
      { insertedCount: 0 } as never
    );

  beforeEach(() => {
    vi.clearAllMocks();
    global.fetch = vi.fn() as unknown as typeof fetch;
  });

  test('isDisposableEmail queries domains collection', async () => {
    findOneSpy.mockResolvedValueOnce({ domain: 'temp-mail.org' } as never);

    expect(await isDisposableEmail('user@temp-mail.org')).toBe(true);
    expect(findOneSpy).toHaveBeenCalledWith({ domain: { $in: ['temp-mail.org'] } });

    findOneSpy.mockResolvedValueOnce(null);
    expect(await isDisposableEmail('user@example.com')).toBe(false);
  });

  test('isDisposableEmail rejects arbitrary subdomains of disposable domains', async () => {
    findOneSpy.mockResolvedValueOnce({ domain: 'mailinator.com' } as never);

    expect(await isDisposableEmail('user@team.mailinator.com')).toBe(true);
    expect(findOneSpy).toHaveBeenCalledWith({
      domain: { $in: ['team.mailinator.com', 'mailinator.com'] },
    });
  });

  test('cron handler downloads domain list and stores batches', async () => {
    (global.fetch as MockedFunction<typeof fetch>).mockResolvedValue({
      ok: true,
      text: () => Promise.resolve('temp-mail.org\nexample.org\n'),
    } as Response);

    await updateDisposableEmailListCron.handler();

    expect(global.fetch).toHaveBeenCalled();
    expect(insertMany.mock.calls[0][0]).toEqual([
      expect.objectContaining({ domain: 'temp-mail.org' }),
      expect.objectContaining({ domain: 'example.org' }),
    ]);
  });

  test('cron handler stores new domains listed after an existing one', async () => {
    (global.fetch as MockedFunction<typeof fetch>).mockResolvedValue({
      ok: true,
      text: () => Promise.resolve('existing.com\nnew.com'),
    } as Response);
    const stored = new Set(['existing.com']);
    // Like MongoDB with a unique index: an ordered insert stops at the first duplicate.
    insertMany.mockImplementationOnce(
      async (documents: { domain: string }[], options?: { ordered?: boolean }) => {
        let hasDuplicate = false;
        for (const { domain } of documents) {
          if (stored.has(domain)) {
            hasDuplicate = true;
            if (options?.ordered !== false) break;
          }
          stored.add(domain);
        }
        if (hasDuplicate) throw bulkWriteError(11000);
      }
    );

    await updateDisposableEmailListCron.handler();

    expect([...stored]).toEqual(['existing.com', 'new.com']);
  });

  test('cron handler ignores duplicate insert errors', async () => {
    (global.fetch as MockedFunction<typeof fetch>).mockResolvedValue({
      ok: true,
      text: () => Promise.resolve('temp-mail.org'),
    } as Response);
    insertMany.mockRejectedValueOnce(bulkWriteError(11000, 11000));

    await expect(updateDisposableEmailListCron.handler()).resolves.toBeUndefined();
  });

  test.each([
    ['a validation error among duplicates', bulkWriteError(11000, 121)],
    ['a bulk error without write errors, like a write concern failure', bulkWriteError()],
    ['an error that is not a bulk write error', new Error('not primary')],
  ])('cron handler rethrows %s', async (_, error) => {
    (global.fetch as MockedFunction<typeof fetch>).mockResolvedValue({
      ok: true,
      text: () => Promise.resolve('temp-mail.org'),
    } as Response);
    insertMany.mockRejectedValueOnce(error);

    await expect(updateDisposableEmailListCron.handler()).rejects.toBe(error);
  });

  test('updateDisposableEmailListCron uses daily interval', () => {
    expect(updateDisposableEmailListCron.interval).toBe(86400000);
  });
});
