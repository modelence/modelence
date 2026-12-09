import { createHash, randomBytes } from 'crypto';
import open from 'open';

/*
  Browser device authorization: the CLI mints a code, the user approves it in
  the browser, and the CLI polls until approval binds a token to the code.

  The code is printed, so it ends up in scrollback and agent transcripts; it
  must not be enough to collect the token. Each sign-in has a secret (the
  PKCE verifier) of which Studio gets only the hash, and the CLI proves it
  when collecting. It stays in this process, except for a sign-in left
  pending in an agent's shell, which saves it with the code in the private
  auth.json (authCache.ts) so the next run can collect the token. Studio
  hands the token out once. A Studio that doesn't report accepting the hash
  predates all this, and is polled by the code alone.

  What the page asks for:
    `purpose: 'cli'` — `modelence deploy` and the environment commands: which
                    app, and what the CLI may do in each of its environments
                    (signIn.ts). `hint` preselects the app by alias and the
                    environment, which the page offers to create when the
                    app has none by that name; `services` sizes a new one.
    `pickEnvironment` — `modelence setup`: which local environment to
                    connect the project to (an existing one, or one created
                    there in an existing or new app). The choice is stamped
                    on the token; /api/setup derives its target from there.
                    `createOnly` (`setup --new`) leaves out existing ones.
  `appId` is the app from .modelence/project.json, preselected.
*/

// What a 'cli' login covers, as Studio reports it when the token is collected.
export interface CliAuthLogin {
  appId: string;
  appAlias: string;
  environments: { id: string; alias: string; access: 'read' | 'write' }[];
}

export interface CliAuthResult {
  token: string;
  // Absent for setup tokens and on Studio versions before scoped logins.
  login?: CliAuthLogin;
}

// `modelence deploy` and the environment commands: a login for one app.
export interface CliLoginRequest {
  purpose: 'cli';
  appId?: string;
  hint?: { appAlias?: string; envAlias?: string };
  // The services modelence.config.json declares, by name.
  services?: string[];
  pickEnvironment?: never;
  createOnly?: never;
}

// `modelence setup`: the local environment to connect the project to.
export interface SetupPickerRequest {
  pickEnvironment: true;
  createOnly?: boolean;
  appId?: string;
  purpose?: never;
  hint?: never;
  services?: never;
}

// One kind of sign-in or the other, never a mix of their fields.
export type CliAuthOptions = CliLoginRequest | SetupPickerRequest;

// A sign-in waiting for approval in the browser.
export interface StartedSignIn {
  code: string;
  verificationUrl: string;
  // Absent for a Studio that predates PKCE, which is polled by the code alone.
  codeVerifier?: string;
}

// Opens the browser too, for a person at the terminal; waits for the approval.
export async function authenticateCli(
  host: string,
  options?: CliAuthOptions
): Promise<CliAuthResult> {
  const started = await startSignIn(host, options);
  try {
    await open(started.verificationUrl);
  } catch {
    // Headless/SSH/container — no browser to open. The URL and code are
    // already printed, so authentication can proceed manually.
    process.stderr.write(
      'Could not open a browser automatically. Please open the URL above manually.\n'
    );
  }
  return await waitForAuth(host, started.code, started.codeVerifier);
}

/*
  Creates the code and prints the link, before anything else and on stderr:
  stdout may be piped through something that holds it until the command
  exits (`| tail`), and an agent then never sees the link it has to pass on.
*/
export async function startSignIn(host: string, options?: CliAuthOptions): Promise<StartedSignIn> {
  const login = options?.purpose === 'cli' ? options : undefined;
  const picker = options?.pickEnvironment ? options : undefined;
  // A new environment created on the page is sized for every service, so a
  // free size that can't hold them all isn't offered.
  const declaredServices =
    login?.services && login.services.length > 0 ? login.services : undefined;
  const codeVerifier = randomBytes(32).toString('base64url');
  const codeChallenge = createHash('sha256').update(codeVerifier).digest('base64url');
  const response = await fetch(`${host}/api/cli/auth`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      codeChallenge,
      ...(declaredServices ? { services: declaredServices } : {}),
    }),
  });

  if (!response.ok) {
    // e.g. a 429, whose message says that waiting helps.
    const reason =
      studioError(await response.text().catch(() => '')) ??
      `${response.status} ${response.statusText}`;
    throw new Error(`Failed to create CLI authentication code: ${reason}`);
  }

  const { code, verificationUrl, codeChallengeAccepted } = await response.json();
  const url = new URL(verificationUrl);
  if (picker) {
    url.searchParams.set('pick', 'environment');
    if (picker.createOnly) {
      url.searchParams.set('new', '1');
    }
  }
  if (login) {
    url.searchParams.set('purpose', login.purpose);
    for (const [key, value] of Object.entries(login.hint ?? {})) {
      if (value) {
        url.searchParams.set(key, value);
      }
    }
  }
  if (options?.appId) {
    url.searchParams.set('appId', options.appId);
  }

  process.stderr.write(`Sign in to Modelence Cloud: ${url}\nCode: ${code}\n`);

  return {
    code,
    verificationUrl: url.toString(),
    ...(codeChallengeAccepted ? { codeVerifier } : {}),
  };
}

// The code can no longer be approved: it expired, was used, or never existed.
export class DeadCodeError extends Error {}

export async function waitForAuth(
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

// One poll: the token once approved, null while still pending.
export async function pollForToken(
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

  const { token, login } = await response.json();
  if (!token) {
    return null;
  }
  return { token, login: login ?? undefined };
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

function withPeriod(message: string): string {
  return /[.!?]$/.test(message) ? message : `${message}.`;
}
