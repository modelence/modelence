import { AppConfig, ConfigKey, Configs } from './types';

let config: Record<ConfigKey, AppConfig> = {};

type SsrConfigResolver = (key: ConfigKey) => string | number | boolean | undefined;

// Shared via globalThis: ssrLoadModule loads the user's entry in a separate
// module graph from the framework runtime.
const SSR_CONFIG_RESOLVER_KEY = '__modelence_ssr_config_resolver__';

type GlobalWithSsrConfigResolver = typeof globalThis & {
  [SSR_CONFIG_RESOLVER_KEY]?: SsrConfigResolver | null;
};

/** @internal SSR resolver reads from AsyncLocalStorage (per-request scoped). */
export function _setSsrConfigResolver(resolver: SsrConfigResolver | null) {
  (globalThis as GlobalWithSsrConfigResolver)[SSR_CONFIG_RESOLVER_KEY] = resolver;
}

/**
 * @sidebarTitle getConfig (client)
 *
 * @param key
 * @returns
 */
export function getConfig(key: ConfigKey): string | number | boolean | undefined {
  const ssrConfigResolver = (globalThis as GlobalWithSsrConfigResolver)[SSR_CONFIG_RESOLVER_KEY];
  if (typeof window === 'undefined' && ssrConfigResolver) {
    return ssrConfigResolver(key);
  }
  return config[key]?.value;
}

export function _setConfig(configs: Configs) {
  config = configs;
}
