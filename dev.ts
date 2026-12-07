/**
 * Moriko Studio — Centralized Dev & Port Configuration
 *
 * Edit `devConfig` below to customize the API server port or Vite web dev port
 * in one place, without touching `server/index.ts` or `vite.config.ts`.
 *
 * Optional runtime overrides (shell environment or `.env`):
 * - `API_PORT` or `PORT`       → overrides `devConfig.apiPort`
 * - `API_HOST`                 → overrides `devConfig.apiHost`
 * - `WEB_PORT` or `VITE_PORT`  → overrides `devConfig.webPort`
 * - `PROXY_TARGET`             → overrides full Vite `/api` proxy URL
 */

export interface DevConfig {
  /** Port for the Express API / proxy server (`server/index.ts`). */
  apiPort: number;
  /** Hostname used by Vite's `/api` proxy and internal loopback calls. */
  apiHost: string;
  /** Port for the Vite web dev server (`vite.config.ts`). */
  webPort: number;
  /** When false, Vite picks the next available port if `webPort` is already in use. */
  strictWebPort: boolean;
}

export const devConfig: DevConfig = {
  apiPort: 8826,
  apiHost: '127.0.0.1',
  webPort: 5588,
  strictWebPort: false,
};

type EnvLike = Record<string, string | undefined>;

const FALLBACK_API_PORT = 8826;
const FALLBACK_API_HOST = '127.0.0.1';
const FALLBACK_WEB_PORT = 5588;

function getDefaultEnv(): EnvLike {
  const proc = (globalThis as { process?: { env?: EnvLike } }).process;
  return proc?.env ?? {};
}

function firstNonEmpty(...values: Array<string | undefined>): string | undefined {
  for (const value of values) {
    const trimmed = value?.trim();
    if (trimmed) return trimmed;
  }
  return undefined;
}

function parsePort(value: unknown, fallback: number): number {
  if (value === undefined || value === null || value === '') return fallback;
  const parsed = Number(value);
  if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 65535) {
    return parsed;
  }
  return fallback;
}

export function resolveApiPort(env: EnvLike = getDefaultEnv()): number {
  const configured = parsePort(devConfig.apiPort, FALLBACK_API_PORT);
  return parsePort(firstNonEmpty(env.API_PORT, env.PORT), configured);
}

export function resolveApiHost(env: EnvLike = getDefaultEnv()): string {
  const explicit = firstNonEmpty(env.API_HOST);
  if (explicit) return explicit;
  return firstNonEmpty(devConfig.apiHost) ?? FALLBACK_API_HOST;
}

export function resolveApiOrigin(env: EnvLike = getDefaultEnv()): string {
  const host = resolveApiHost(env);
  const formattedHost = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  return `http://${formattedHost}:${resolveApiPort(env)}`;
}

export function resolveWebPort(env: EnvLike = getDefaultEnv()): number {
  const configured = parsePort(devConfig.webPort, FALLBACK_WEB_PORT);
  return parsePort(firstNonEmpty(env.WEB_PORT, env.VITE_PORT), configured);
}

export function resolveProxyTarget(env: EnvLike = getDefaultEnv()): string {
  const explicit = firstNonEmpty(env.PROXY_TARGET);
  if (explicit) return explicit;
  return resolveApiOrigin(env);
}

export default devConfig;
