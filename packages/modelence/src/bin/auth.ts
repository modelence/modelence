import { createHash, randomBytes } from 'crypto';
import open from 'open';
import type { AppSpec, EnvDeclaration } from './appSpec';
import type { CliTarget } from './deployTarget';

/*
  Browser device authorization: the CLI mints a code, the user approves it in
  the browser, and the CLI polls until approval binds a token to the code.

  The code is printed, so it ends up in scrollback and agent transcripts; it
  must not be enough to collect the token. Each sign-in keeps a secret in this
  process, sends Studio only its hash, and proves it when collecting. Studio
  hands the token out once. A Studio that doesn't report accepting the hash
  predates all this, and is polled by the code alone.

  Two approval modes, chosen by `pick`:
    'environment' — `modelence setup`: the page also asks which local
                    environment to connect the project to (an existing one,
                    or one created there in an existing or new app). The
                    choice is stamped on the token; /api/setup derives its
                    target from there.
                    `createOnly` (`setup --new`) leaves out existing ones.
    'deploy'      — `modelence deploy`: the page asks where to deploy (an
                    existing or newly created app / cloud environment) and the
                    token route reports the pick back so the CLI deploys
                    there (and records the app in .modelence/project.json).
  Without `pick` the page only authorizes the device.

  `purpose: 'deploy'` asks for a deploy-lifetime token (one hour) without a
  picker — for signing in again during a deploy whose target is already
  picked. `pick: 'deploy'` implies it.

  `appId` is the hint from .modelence/project.json used to preselect the app.
  `hint` is the deploy target -a/-e name (the app may come from
  .modelence/project.json), which the deploy picker preselects.

  `env` is what modelence.config.json declares. With the deploy picker, the
  page asks for those variables' values as a separate step after the target,
  so a new environment has them before its first build. Studio versions
  without that step ignore the body.

  `spec` is the whole modelence.config.json a source deploy will send. Studio
  checks it before creating the code, so a file the deploy would refuse is
  refused before the browser opens, and no build is started for it. Studio
  versions without that check ignore it, and refuse the file at upload.
*/

export type CliAuthPick = 'environment' | 'deploy';

export interface CliAuthTarget {
  appId: string;
  appAlias: string;
  environmentId: string;
  envAlias: string;
}

export interface CliAuthResult {
  token: string;
  // Absent on older Studio versions (tokens then last one hour).
  expiresAt?: string;
  target?: CliAuthTarget;
}

export async function authenticateCli(
  host: string,
  {
    pick,
    purpose,
    pickEnvironment = false,
    createOnly = false,
    appId,
    hint,
    env,
    services,
    spec,
  }: {
    pick?: CliAuthPick;
    purpose?: 'deploy';
    pickEnvironment?: boolean;
    createOnly?: boolean;
    appId?: string;
    hint?: CliTarget;
    env?: Record<string, EnvDeclaration>;
    // The services modelence.config.json declares, by name.
    services?: string[];
    spec?: AppSpec;
  } = {}
): Promise<CliAuthResult> {
  // Only the picker has a variables step; nothing is sent otherwise.
  const declaredEnv = pick === 'deploy' && env && Object.keys(env).length > 0 ? env : undefined;
  // The picker sizes a new environment for every service, so a free size that
  // can't hold them all isn't offered.
  const declaredServices =
    pick === 'deploy' && services && services.length > 0 ? services : undefined;
  const deploySpec = pick === 'deploy' ? spec : undefined;
  const codeVerifier = randomBytes(32).toString('base64url');
  const codeChallenge = createHash('sha256').update(codeVerifier).digest('base64url');
  const response = await fetch(`${host}/api/cli/auth`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      codeChallenge,
      ...(declaredEnv ? { env: declaredEnv } : {}),
      ...(declaredServices ? { services: declaredServices } : {}),
      ...(deploySpec ? { spec: deploySpec } : {}),
    }),
  });

  if (!response.ok) {
    const body = await response.text().catch(() => '');
    // The project's own file is wrong: Studio's reason names the key to fix.
    if (isInvalidSpec(body)) {
      throw new Error(studioError(body) ?? 'Invalid modelence.config.json');
    }
    // e.g. a 429, whose message says that waiting helps.
    const reason = studioError(body) ?? `${response.status} ${response.statusText}`;
    throw new Error(`Failed to create CLI authentication code: ${reason}`);
  }

  const { code, verificationUrl, codeChallengeAccepted } = await response.json();
  const url = new URL(verificationUrl);
  const resolvedPick = pick ?? (pickEnvironment ? 'environment' : undefined);
  if (resolvedPick) {
    url.searchParams.set('pick', resolvedPick);
  }
  if (resolvedPick === 'environment' && createOnly) {
    url.searchParams.set('new', '1');
  }
  if (purpose) {
    url.searchParams.set('purpose', purpose);
  }
  if (appId) {
    url.searchParams.set('appId', appId);
  }
  for (const [key, value] of Object.entries(hint ?? {})) {
    url.searchParams.set(key, value);
  }

  // On stderr, which isn't buffered and leaves stdout to the command's output.
  process.stderr.write(`Please visit ${url} to authenticate\nCode: ${code}\n`);

  try {
    await open(url.toString());
  } catch {
    // Headless/SSH/container — no browser to open. The URL and code above
    // are already printed, so authentication can proceed manually.
    process.stderr.write(
      'Could not open a browser automatically. Please open the URL above manually.\n'
    );
  }

  return await waitForAuth(host, code, codeChallengeAccepted ? codeVerifier : undefined);
}

// The code can no longer be approved: it expired, was used, or never existed.
class DeadCodeError extends Error {}

async function waitForAuth(
  host: string,
  code: string,
  codeVerifier: string | undefined
): Promise<CliAuthResult> {
  // Short, since the browser moves on to the deployment page right away.
  const pollInterval = 2 * 1000;
  const pollTimeout = 10 * 60 * 1000; // 10 minutes
  const pollExpireTs = Date.now() + pollTimeout;
  let reportedError = false;
  while (Date.now() < pollExpireTs) {
    try {
      const result = await pollForToken(host, code, codeVerifier);
      if (result) {
        return result;
      }
    } catch (error) {
      if (error instanceof DeadCodeError) {
        throw error;
      }
      // Network trouble or a server hiccup: keep polling, and say so once
      // rather than on every poll.
      if (!reportedError) {
        reportedError = true;
        console.error('Error polling for CLI token (retrying):', error);
      }
    }
    await new Promise((resolve) => setTimeout(resolve, pollInterval));
  }

  throw new Error('Unable to authenticate CLI - timed out. Please try again.');
}

async function requestToken(host: string, code: string, codeVerifier: string | undefined) {
  if (!codeVerifier) {
    return await fetch(`${host}/api/cli/token?code=${code}`, { method: 'GET' });
  }
  // In the body, since URLs end up in proxy logs.
  return await fetch(`${host}/api/cli/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code, codeVerifier }),
  });
}

async function pollForToken(
  host: string,
  code: string,
  codeVerifier: string | undefined
): Promise<CliAuthResult | null> {
  const response = await requestToken(host, code, codeVerifier);

  if (!response.ok) {
    const body = await response.text().catch(() => '');
    // Studio answers a dead code with a 4xx, or — older versions — a 500
    // carrying this message; polling longer cannot revive it.
    // A 404 or 405 here is an older Studio instance, reached mid-rollout, that
    // has no POST route yet; the next poll can reach a newer one.
    const missingRoute = Boolean(codeVerifier) && [404, 405].includes(response.status);
    const clientError =
      response.status >= 400 && response.status < 500 && response.status !== 429 && !missingRoute;
    // Studio's reason, when it gives one, tells e.g. a verifier mismatch (403)
    // apart from an expired code.
    const reason = studioError(body);
    if (clientError || body.includes('Invalid or expired code')) {
      throw new DeadCodeError(
        `${withPeriod(reason ?? 'The sign-in code has expired or is no longer valid')} ` +
          'Please run the command again.'
      );
    }
    throw new Error(
      `CLI token polling failed: ${response.status} ${response.statusText}` +
        (reason ? ` (${reason})` : '')
    );
  }

  const { token, expiresAt, target } = await response.json();
  if (!token) {
    return null;
  }
  return { token, expiresAt, target };
}

// Studio's `{ error }` message from a failed response body. Anything else
// (HTML from a proxy, plain text) is not shown as-is.
function studioError(body: string): string | undefined {
  try {
    const { error } = JSON.parse(body);
    return typeof error === 'string' && error.trim() ? error.trim() : undefined;
  } catch {
    return undefined;
  }
}

function isInvalidSpec(body: string): boolean {
  try {
    return JSON.parse(body).code === 'invalid-spec';
  } catch {
    return false;
  }
}

function withPeriod(message: string): string {
  return /[.!?]$/.test(message) ? message : `${message}.`;
}
