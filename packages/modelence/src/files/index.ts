import { Module } from '../app/module';
import { callCloudApi } from '../app/backendApi';
export type { FileVisibility, GetUploadUrlResult } from './types';
import type { FileVisibility, GetUploadUrlResult } from './types';

type DownloadFileResult = {
  downloadUrl: string;
};

type GetFileUrlResult = {
  url: string;
};

/**
 * Returns a presigned URL to upload one file to Modelence Cloud storage. The
 * URL expires after 60 seconds and accepts files up to 50 MB.
 *
 * @param maxSizeBytes - A lower cap for this upload, in bytes (1 to 50 MB),
 *   for example when the URL goes to someone outside the app. Storage refuses
 *   a larger file, so the uploader can't lift it.
 */
export async function getUploadUrl({
  filePath,
  contentType,
  visibility,
  maxSizeBytes,
}: {
  filePath: string;
  contentType: string;
  visibility: FileVisibility;
  maxSizeBytes?: number;
}): Promise<GetUploadUrlResult> {
  const result = await callCloudApi<GetUploadUrlResult>('/api/files/upload', 'POST', {
    filePath,
    contentType,
    visibility,
    maxSizeBytes,
  });
  // A Cloud that predates maxSizeBytes ignores it and signs its 50 MB default.
  if (maxSizeBytes !== undefined && result.maxSizeBytes !== maxSizeBytes) {
    throw new Error(
      'Modelence Cloud did not apply maxSizeBytes to this upload URL, so it was not returned. ' +
        'Try again later or call getUploadUrl without maxSizeBytes.'
    );
  }
  return result;
}

export async function deleteFile(filePath: string): Promise<void> {
  await callCloudApi<void>('/api/files/delete', 'POST', { filePath });
}

export async function downloadFile(filePath: string): Promise<DownloadFileResult> {
  return await callCloudApi<DownloadFileResult>('/api/files/download', 'POST', { filePath });
}

export async function getFileUrl(filePath: string): Promise<GetFileUrlResult> {
  return await callCloudApi<GetFileUrlResult>('/api/files/url', 'POST', { filePath });
}

// The file operations above are server-only. They proxy to Modelence Cloud
// using the app's service token and accept any `filePath`, so they must NOT be
// callable directly from an untrusted client — exposing them would let any
// caller mint signed URLs for, download, or delete arbitrary paths. Apps reach
// these through their own queries/mutations, which enforce authorization. The
// module therefore registers no client-callable methods.
export default new Module('_system.files', {});
