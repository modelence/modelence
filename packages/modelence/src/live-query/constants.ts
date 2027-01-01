/** Sent as a `liveQueryError` when a subscription's captured access is no longer valid. */
export const ACCESS_REVOKED_ERROR = 'Access revoked';

/** digest of the error a live query throws during ssr, so the client can skip reporting it. */
export const LIVE_QUERY_SSR_DIGEST = 'MODELENCE_LIVE_QUERY_SSR';

export function hasLiveQuerySsrDigest(error: unknown): boolean {
  return (error as { digest?: unknown } | null)?.digest === LIVE_QUERY_SSR_DIGEST;
}
