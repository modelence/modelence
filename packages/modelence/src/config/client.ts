import { AppConfig, ConfigKey, Configs } from './types';

let config: Record<ConfigKey, AppConfig> = {};

type SsrConfigResolver = (key: ConfigKey) => string | number | boolean | undefined;

// Shared via globalThis: ssrLoadModule loads user components in a separate
// module graph from the framework SSR runtime.
const SSR_CONFIG_RESOLVER_KEY = '__modelence_ssr_config_resolver__';

type GlobalWithSsrConfigResolver = typeof globalThis & {
  [SSR_CONFIG_RESOLVER_KEY]?: SsrConfigResolver | null;
};

/** @internal SSR resolver reads from AsyncLocalStorage (per-request scoped). */
export function _setSsrConfigResolver(resolver: SsrConfigResolver | null) {
  (globalThis as GlobalWithSsrConfigResolver)[SSR_CONFIG_RESOLVER_KEY] = resolver;
}

function getSsrConfigResolver(): SsrConfigResolver | null {
  return (globalThis as GlobalWithSsrConfigResolver)[SSR_CONFIG_RESOLVER_KEY] ?? null;
}

/**
 * @sidebarTitle getConfig (client)
 *
 * @param key
 * @returns
 */
export function getConfig(key: ConfigKey): string | number | boolean | undefined {
  if (typeof window === 'undefined') {
    const ssrConfigResolver = getSsrConfigResolver();
    if (ssrConfigResolver) {
      return ssrConfigResolver(key);
    }
  }
  return config[key]?.value;
}

export function _setConfig(configs: Configs) {
  config = configs;
}
