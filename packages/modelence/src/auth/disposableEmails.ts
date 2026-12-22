import { MongoBulkWriteError } from 'mongodb';
import { time } from '../time';
import { dbDisposableEmailDomains } from './db';

export async function isDisposableEmail(email: string): Promise<boolean> {
  const emailParts = email.toLowerCase().trim().split('@');
  if (emailParts.length !== 2) {
    return false;
  }

  const domain = emailParts[1];
  // Disposable providers commonly accept mail on arbitrary subdomains too
  // (for example, user@team.mailinator.com). Check each suffix so the result
  // does not depend on the downloaded list enumerating every subdomain.
  const labels = domain.split('.');
  const candidates = labels.slice(0, -1).map((_, i) => labels.slice(i).join('.'));
  const result = await dbDisposableEmailDomains.findOne({ domain: { $in: candidates } });
  return Boolean(result);
}

export const updateDisposableEmailListCron = {
  interval: time.days(1),
  async handler() {
    const response = await fetch(
      'https://disposable.github.io/disposable-email-domains/domains.txt'
    );

    if (!response.ok) {
      throw new Error(`HTTP ${response.status}: ${response.statusText}`);
    }

    const domainsText = await response.text();

    const domains = domainsText
      .split('\n')
      .map((domain) => domain.trim().toLowerCase())
      .filter((domain) => domain.length > 0);

    const now = new Date();

    // Insert domains in batches to avoid overwhelming the database
    const batchSize = 500;
    for (let i = 0; i < domains.length; i += batchSize) {
      const batch = domains.slice(i, i + batchSize);

      try {
        // Unordered, so a domain stored by an earlier run doesn't stop the rest of its batch.
        await dbDisposableEmailDomains.rawCollection().insertMany(
          batch.map((domain) => ({
            domain,
            addedAt: now,
          })),
          { ordered: false }
        );
      } catch (error: unknown) {
        // Ignore only duplicate keys from domains stored by an earlier run.
        const writeErrors = error instanceof MongoBulkWriteError ? [error.writeErrors].flat() : [];
        if (writeErrors.length === 0 || !writeErrors.every((e) => e.code === 11000)) {
          throw error;
        }
      }
    }
  },
};
