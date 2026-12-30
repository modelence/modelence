import { openAsBlob } from 'fs';
import type { AppSpec } from './appSpec';
import type { CliTarget } from './deployTarget';
import type { Session } from './deploySession';
import type { ResolvedSpec } from './deploySpec';
import { waitForEnvironmentReady } from './deployStatus';
import { studioRequest } from './studioApi';
import { describeMissingEnvVars } from './missingEnv';
import type { SourceRevision } from './revision';
import type { DeployApproval, DeployReport } from './deployReport';
import { printNote } from './output';

export type UploadKind = 'bundle' | 'source';

export type StartedDeploy = Omit<DeployReport, 'status' | 'siteUrl' | 'errors'>;

interface UploadUrl {
  uploadUrl: string;
  bundleName: string;
  appAlias: string;
  envAlias: string;
  environmentId: string;
}

interface UploadRequest {
  session: Session;
  target: CliTarget;
  kind: UploadKind;
}

function requestUploadUrl({ session, target, kind }: UploadRequest): Promise<UploadUrl> {
  return studioRequest<UploadUrl>(session.host, '/api/upload-bundle', {
    method: 'POST',
    token: session.token,
    body: { ...target, kind },
  });
}

/*
  Before anything is built: Studio checks the login for changes to this
  target (it answers 401 for one that expired, was revoked, or can't change
  the environment) and resolves an alias target to its environment, which
  may not exist. It only signs a URL, so asking early creates nothing, and
  a refused login costs no build.
*/
export async function prepareUpload(request: UploadRequest): Promise<string> {
  const upload = await requestUploadUrl(request);
  /*
    Studio versions before source deploys answer without the environment
    id, ignore `kind` and `spec`, and would build the upload as a prebuilt
    Modelence bundle. Stopping here beats deploying something else.
  */
  if (!upload.environmentId) {
    throw new Error(
      'Modelence Cloud is too old for this CLI version (no environment id from /api/upload-bundle). ' +
        'Try again later, or deploy with modelence@0.25.'
    );
  }
  return upload.environmentId;
}

export async function runDeploy({
  session,
  target,
  kind,
  environmentId,
  archivePath,
  spec,
  checkEnv,
  rebuildAll,
  sizes,
  revision,
}: UploadRequest & {
  // From prepareUpload.
  environmentId: string;
  archivePath: string;
  // The project's modelence.config.json; required by Studio for source uploads.
  spec?: AppSpec;
  // Have Studio refuse the deploy before building while a required declared
  // variable has no value.
  checkEnv: boolean;
  /*
    Have Studio build and roll out every service of a multi-service app,
    including the ones it would keep because nothing they are built from
    changed. A Studio from before that ignores it.
  */
  rebuildAll: boolean;
  // The size of each database or cache the deploy adds, by name (--size).
  sizes?: Record<string, string>;
  revision: SourceRevision;
}): Promise<StartedDeploy> {
  const { host, token } = session;
  await waitForEnvironmentReady(host, token, environmentId);
  // Signed now: the URL from prepareUpload lasts minutes, less than a long
  // build plus provisioning.
  const upload = await requestUploadUrl({ session, target, kind });

  console.log(`Uploading to ${upload.appAlias}/${upload.envAlias}...`);
  const archive = await openAsBlob(archivePath, { type: 'application/zip' });
  const uploadResponse = await fetch(upload.uploadUrl, {
    method: 'PUT',
    body: archive,
    headers: { 'Content-Type': 'application/zip' },
  });
  if (!uploadResponse.ok) {
    throw new Error(`Failed to upload: ${await describeUploadFailure(uploadResponse)}`);
  }

  const result = await studioRequest<{
    deploymentUrl: string;
    appAlias: string;
    envAlias: string;
    environmentId: string;
    buildId: string | null;
    // The spec Studio resolved the file against its runtime defaults to.
    spec?: ResolvedSpec | null;
    // Absent on Studio versions before it was reported.
    missingEnvVars?: string[];
    configUrl?: string;
    // Set when the deploy waits for approval: it starts once approved there.
    approvalUrl?: string;
    // What to approve. A Studio from before it was sent asks only for paid databases.
    approval?: DeployApproval;
  }>(host, '/api/deploy', {
    method: 'POST',
    token,
    body: {
      environmentId: upload.environmentId,
      bundleName: upload.bundleName,
      kind,
      spec,
      ...(checkEnv ? { checkEnv } : {}),
      ...(rebuildAll ? { rebuildAll } : {}),
      ...(sizes ? { sizes } : {}),
      ...revision,
    },
  });

  const approval = result.approvalUrl ? readApproval(result.approvalUrl, result.approval) : null;
  console.log(
    `${approval ? 'Uploaded, waiting for approval' : 'Deployment started'}: ${result.deploymentUrl}`
  );
  // On stderr, so it shows at once even when stdout is held, and whether or
  // not this command waits for the deploy.
  if (approval) {
    printNote(approval.message);
  }
  const missing = describeMissingEnvVars(result.missingEnvVars, result.configUrl);
  if (missing) {
    console.warn(`Warning: ${missing}`);
  }
  return {
    app: result.appAlias,
    env: result.envAlias,
    environmentId: result.environmentId,
    buildId: result.buildId,
    deploymentUrl: result.deploymentUrl,
    approval,
  };
}

function readApproval(
  url: string,
  approval: DeployApproval | undefined
): NonNullable<DeployReport['approval']> {
  if (approval) {
    return { url, message: approval.message, changes: approval.changes };
  }
  return {
    url,
    message:
      `This deploy adds paid databases. It starts once someone approves them at ${url} ` +
      '(within 30 minutes).',
    changes: [],
  };
}

// S3 reports an expired or malformed signature as a 403 with an XML body;
// the status text alone reads like a permissions problem.
async function describeUploadFailure(response: Response): Promise<string> {
  const detail = await response.text().catch(() => '');
  const code = detail.match(/<Code>([^<]+)<\/Code>/)?.[1];
  const message = detail.match(/<Message>([^<]+)<\/Message>/)?.[1];
  const status = response.statusText || `HTTP ${response.status}`;
  if (!code) {
    return status;
  }
  return `${status} (${code}${message ? `: ${message}` : ''})`;
}
