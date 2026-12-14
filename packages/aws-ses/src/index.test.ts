import { describe, expect, test, vi } from 'vitest';

const sent: Array<{ Source?: string; Destinations?: string[]; RawMessage: { Data: Uint8Array } }> = [];

vi.mock('modelence/server', () => ({
  getConfig: (key: string) =>
    ({
      '_system.email.awsSes.region': 'us-east-1',
      '_system.email.awsSes.accessKeyId': 'id',
      '_system.email.awsSes.secretAccessKey': 'secret',
    })[key],
}));

vi.mock('@aws-sdk/client-ses', () => ({
  SESClient: class {
    async send(command: { input: (typeof sent)[number] }) {
      sent.push(command.input);
    }
  },
  SendRawEmailCommand: class {
    constructor(public input: unknown) {}
  },
}));

const { sendEmail } = await import('./index');

describe('sendEmail', () => {
  test('delivers to bcc recipients without exposing them in the message headers', async () => {
    await sendEmail({
      from: 'Team <noreply@example.com>',
      to: 'user@example.com',
      cc: 'cc@example.com',
      bcc: ['hidden@example.com', 'audit@example.com'],
      subject: 'Hello',
      text: 'hello',
    });

    const [input] = sent;
    const headers = Buffer.from(input.RawMessage.Data).toString('utf8').split('\r\n\r\n')[0];

    expect(headers).not.toMatch(/^bcc:/im);
    expect(headers).not.toContain('hidden@example.com');
    expect(input.Source).toBe('noreply@example.com');
    expect(input.Destinations).toEqual([
      'user@example.com',
      'cc@example.com',
      'hidden@example.com',
      'audit@example.com',
    ]);
  });
});
