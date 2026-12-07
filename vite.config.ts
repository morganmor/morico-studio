import 'dotenv/config';
import { createLogger, defineConfig } from 'vite';
import { resolve } from 'node:path';
import { homedir } from 'node:os';
import react from '@vitejs/plugin-react';
import { devConfig, resolveApiPort, resolveProxyTarget, resolveWebPort } from './dev.ts';

const apiPort = resolveApiPort();
const webPort = resolveWebPort();
const proxyTarget = resolveProxyTarget();
const MORIKO_HOME = process.env.MORIKO_HOME ?? resolve(homedir(), '.moriko-studio');
const ADDONS_DIR = resolve(MORIKO_HOME, 'addons');
const VITE_CACHE_DIR = resolve(homedir(), 'node_modules', '.vite-cache');

// Closing or reloading a browser tab mid-frame aborts the proxied WebSocket TCP
// socket on Windows with ECONNABORTED / ECONNRESET / EPIPE. Suppress only those
// benign client-disconnect events while forwarding all real proxy/build errors.
const BENIGN_WS_ABORT_CODES = new Set(['ECONNABORTED', 'ECONNRESET', 'EPIPE']);
const viteLogger = createLogger();
const origLoggerError = viteLogger.error.bind(viteLogger);
viteLogger.error = (msg, options) => {
  const code = (options?.error as NodeJS.ErrnoException | undefined)?.code;
  if (msg.includes('ws proxy socket error:') && code && BENIGN_WS_ABORT_CODES.has(code)) {
    return;
  }
  origLoggerError(msg, options);
};

export default defineConfig({
  customLogger: viteLogger,
  plugins: [react()],
  cacheDir: VITE_CACHE_DIR,
  define: {
    __MORIKO_API_PORT__: JSON.stringify(apiPort),
    __MORIKO_WEB_PORT__: JSON.stringify(webPort),
  },
  server: {
    port: webPort,
    strictPort: devConfig.strictWebPort,
    hmr: {
      overlay: false,
    },
    allowedHosts: ['.trycloudflare.com'],
    host: true,
    fs: {
      allow: ['.', ADDONS_DIR],
    },
    proxy: {
      // SSE chat streams stay open for the whole agent run (tools can take
      // minutes). Without these the proxy's own socket timeouts can close the
      // response mid-run — the UI then loses the tool_call frames already sent
      // and Vite logs `ws proxy socket error: read ECONNRESET`.
      '/api': {
        target: proxyTarget,
        changeOrigin: true,
        ws: true,
        timeout: 0,
        proxyTimeout: 0,
      },
    },
  },
  resolve: {
    alias: {
      '/addon-modules': ADDONS_DIR,
    },
  },
  build: {
    outDir: 'dist',
    sourcemap: false,
    rollupOptions: {
      input: {
        main: resolve(__dirname, 'index.html'),
        'browser-view': resolve(__dirname, 'browser-view.html'),
      },
      output: {
        manualChunks: {
          'react-vendor': ['react', 'react-dom'],
        },
      },
    },
  },
});
