import { 
  SendRawEmailCommand,
  SESClient,
 } from '@aws-sdk/client-ses';
import MailComposer from 'nodemailer/lib/mail-composer/index.js';
import type { EmailProvider } from 'modelence/types';
import { getConfig } from 'modelence/server';

// types are duplicated for typedoc
export type EmailAttachment = {
  filename: string;
  content: Buffer | string;
  contentType: string;
};

export type EmailPayload = {
  from: string;
  to: string | string[];
  subject: string;
  html?: string;
  text?: string;
  cc?: string | string[];
  bcc?: string | string[];
  replyTo?: string | string[];
  headers?: Record<string, string>;
  attachments?: EmailAttachment[];
} & ({ html: string } | { text: string });

let sesClient: SESClient | null = null;

function initializeSESClient() {
  if (sesClient) {
    return sesClient;
  }
  const region = getConfig('_system.email.awsSes.region') as string | undefined;
  const accessKeyId = getConfig('_system.email.awsSes.accessKeyId') as string | undefined;
  const secretAccessKey = getConfig('_system.email.awsSes.secretAccessKey') as string | undefined;
  if (!accessKeyId || !secretAccessKey) {
    throw new Error('Amazon SES credentials are not configured. Please set MODELENCE_EMAIL_AWS_SES_REGION, MODELENCE_EMAIL_AWS_SES_ACCESS_KEY_ID and MODELENCE_EMAIL_AWS_SES_SECRET_ACCESS_KEY in your environment variables or configure them from cloud.modelence.com');
  }
  sesClient = new SESClient({
    region,
    credentials: {
      accessKeyId,
      secretAccessKey,
    },
  });

  return sesClient;
}

/**
 * Sends an email via Resend.
 * 
 * @example
 * ```ts
 * import { sendEmail } from '@modelence/aws-ses';
 * 
 * sendEmail({
 *  from: 'test@example.com',
 *  to: 'test@example.com',
 *  subject: 'Test Email',
 *  html: '<h1>Hello World</h1>'
 * })
 * ```
 * 
 * @param payload - The email payload object.
 */
export async function sendEmail(
  {
    from,
    to,
    subject,
    html,
    text,
    cc,
    bcc,
    replyTo,
    headers,
    attachments,
  }: EmailPayload,
) {
  const client = initializeSESClient();
  // MailComposer leaves Bcc out of the headers; the envelope still lists those
  // recipients, so SES gets them as Destinations without anyone seeing them.
  const mail = new MailComposer({
    from,
    to,
    subject,
    html,
    text,
    cc,
    bcc,
    replyTo,
    headers,
    attachments,
  }).compile();
  const envelope = mail.getEnvelope();
  const message = await mail.build();

  await client.send(new SendRawEmailCommand({
    Source: envelope.from || undefined,
    Destinations: envelope.to,
    RawMessage: {
      Data: message,
    },
  }));
}

export default {
  sendEmail,
} as EmailProvider;
