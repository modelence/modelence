import { beforeEach, describe, expect, test, vi } from 'vitest';
import { callCloudApi } from './backendApi';
import { managedEmailProvider } from './managedEmailProvider';

vi.mock('./backendApi', () => ({ callCloudApi: vi.fn() }));

const email = {
  from: 'Support <team@example.org>',
  to: 'dev@example.org',
  subject: 'Build finished',
  text: 'Ready for review',
};

describe('managedEmailProvider', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  test('accepts empty defaults without sending unsupported fields to the relay', async () => {
    await managedEmailProvider.sendEmail({
      ...email,
      cc: [],
      bcc: [],
      headers: {},
      attachments: [],
      replyTo: [],
    });

    expect(callCloudApi).toHaveBeenCalledTimes(1);
    expect(callCloudApi).toHaveBeenCalledWith('/api/email/send', 'POST', {
      fromName: 'Support',
      to: [email.to],
      subject: email.subject,
      text: email.text,
      html: undefined,
      replyTo: undefined,
    });
  });

  test.each([{ cc: [] }, { bcc: [] }, { attachments: [] }, { headers: {} }, { replyTo: [] }])(
    'normalizes %j independently',
    async (options) => {
      await managedEmailProvider.sendEmail({ ...email, ...options });
      expect(vi.mocked(callCloudApi).mock.calls[0][2]).toEqual(
        expect.objectContaining({ to: [email.to], replyTo: undefined })
      );
    }
  );

  test.each([
    { cc: 'cc@example.org' },
    { bcc: ['bcc@example.org'] },
    { attachments: [{ filename: 'note.txt', content: 'note', contentType: 'text/plain' }] },
    { headers: { 'X-Tag': '' } },
  ])('still refuses unsupported data before sending %j', async (options) => {
    await expect(managedEmailProvider.sendEmail({ ...email, ...options })).rejects.toThrow(
      'does not support'
    );
    expect(callCloudApi).not.toHaveBeenCalled();
  });

  test('keeps explicit reply addresses and relay rejection details', async () => {
    const replyTo = ['team@example.org', 'help@example.org'];
    vi.mocked(callCloudApi).mockRejectedValueOnce(
      Object.assign(new Error('failed'), {
        responseBody: { error: { code: 'rejected', message: 'Invalid recipient' } },
      })
    );
    await expect(managedEmailProvider.sendEmail({ ...email, replyTo })).rejects.toThrow(
      'Managed email rejected (rejected): Invalid recipient'
    );
    expect(vi.mocked(callCloudApi).mock.calls[0][2]).toMatchObject({ replyTo });
  });
});
