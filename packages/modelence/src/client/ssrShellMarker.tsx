/** @internal */
export const SSR_SHELL_MARKER_ID = '__modelence_shell_start__';

/**
 * @internal
 * Server: marks where React's hoisted head tags end, so they can be moved into <head>.
 * Browser: renders nothing, but must stay in the same position so useId() values match on hydration.
 */
export function SsrShellMarker({ server = false }: { server?: boolean }) {
  return server ? <template id={SSR_SHELL_MARKER_ID} /> : null;
}
