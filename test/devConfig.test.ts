import assert from 'node:assert/strict';
import test from 'node:test';
import {
  devConfig,
  resolveApiHost,
  resolveApiOrigin,
  resolveApiPort,
  resolveProxyTarget,
  resolveWebPort,
} from '../dev.js';

test('devConfig defaults and env overrides', () => {
  assert.equal(devConfig.apiPort, 8826);
  assert.equal(devConfig.apiHost, '127.0.0.1');
  assert.equal(devConfig.webPort, 5588);
  assert.equal(devConfig.strictWebPort, false);

  assert.equal(resolveApiPort({}), 8826);
  assert.equal(resolveApiPort({ PORT: '9100' }), 9100);
  assert.equal(resolveApiPort({ PORT: '9100', API_PORT: '9200' }), 9200);
  assert.equal(resolveApiPort({ API_PORT: '   ', PORT: '9100' }), 9100);
  assert.equal(resolveApiPort({ PORT: 'invalid' }), 8826);
  assert.equal(resolveApiPort({ PORT: '70000' }), 8826);
  assert.equal(resolveApiPort({ PORT: '0' }), 8826);

  assert.equal(resolveWebPort({}), 5588);
  assert.equal(resolveWebPort({ VITE_PORT: '4000' }), 4000);
  assert.equal(resolveWebPort({ VITE_PORT: '4000', WEB_PORT: '4100' }), 4100);
  assert.equal(resolveWebPort({ WEB_PORT: 'bad' }), 5588);

  assert.equal(resolveApiHost({}), '127.0.0.1');
  assert.equal(resolveApiHost({ API_HOST: 'localhost' }), 'localhost');

  assert.equal(resolveApiOrigin({}), 'http://127.0.0.1:8826');
  assert.equal(resolveApiOrigin({ API_HOST: '::1', API_PORT: '9001' }), 'http://[::1]:9001');

  assert.equal(resolveProxyTarget({}), 'http://127.0.0.1:8826');
  assert.equal(resolveProxyTarget({ API_PORT: '9300' }), 'http://127.0.0.1:9300');
  assert.equal(
    resolveProxyTarget({ API_PORT: '9300', PROXY_TARGET: 'http://127.0.0.1:9999' }),
    'http://127.0.0.1:9999',
  );
});

test('mutating devConfig propagates to all resolvers without env vars', () => {
  const original = { ...devConfig };
  try {
    devConfig.apiPort = 9456;
    devConfig.apiHost = 'localhost';
    devConfig.webPort = 6123;

    assert.equal(resolveApiPort({}), 9456);
    assert.equal(resolveApiHost({}), 'localhost');
    assert.equal(resolveApiOrigin({}), 'http://localhost:9456');
    assert.equal(resolveProxyTarget({}), 'http://localhost:9456');
    assert.equal(resolveWebPort({}), 6123);
  } finally {
    Object.assign(devConfig, original);
  }
});
