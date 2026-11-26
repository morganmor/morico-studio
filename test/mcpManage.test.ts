import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

test('mcp_manage writes servers and never leaks env, headers or tokens', async () => {
  const home = mkdtempSync(path.join(tmpdir(), 'moriko-mcp-manage-'));
  process.env.MORIKO_HOME = home;

  try {
    const config = await import('../server/mcp/config.js');
    const { mcpManageTool } = await import('../server/agents/tools/mcpManage.js');
    const { decidePermission } = await import('../server/agents/permissions.js');

    config.upsertServer({
      name: 'remote-secret',
      transport: 'http',
      url: 'https://user:TOPSECRET@mcp.example.com/mcp?token=TOPSECRET',
      headers: { Authorization: 'Bearer TOPSECRET' },
    });
    config.upsertServer({
      name: 'local-secret',
      transport: 'stdio',
      command: 'node',
      args: ['server.js'],
      env: { API_KEY: 'TOPSECRET' },
    });

    const ctx = {
      onRequest: (request: { id: string }) => {
        decidePermission(request.id, true, false);
      },
    };

    const listed = await mcpManageTool({ action: 'list' }, ctx);
    assert.equal(listed.ok, true);
    assert.ok(!listed.text.includes('TOPSECRET'), 'list must not leak secrets');
    assert.ok(!listed.text.includes('Bearer'), 'list must not leak headers');
    assert.ok(!listed.text.includes('mcp.example.com'), 'list must not leak URLs');
    assert.ok(listed.text.includes('- remote-secret (http, enabled)'));
    assert.ok(listed.text.includes('- local-secret (stdio, enabled)'));

    const added = await mcpManageTool(
      {
        action: 'add',
        name: 'openmotion',
        transport: 'stdio',
        command: 'node',
        args: ['--experimental-strip-types', 'C:/tools/openmotion/mcp.ts'],
        env: { MOTION_DATA_DIR: 'C:/tools/openmotion-data' },
      },
      ctx,
    );
    assert.equal(added.ok, true, added.text);
    assert.ok(!added.text.includes('MOTION_DATA_DIR'), 'add summary must not echo env');

    const created = config.listServers().find((server: { name: string }) => server.name === 'openmotion');
    assert.ok(created, 'the new server must be persisted');
    assert.equal(created.transport, 'stdio');
    assert.equal(created.command, 'node');
    assert.equal(created.enabled, true);
    assert.deepEqual(created.args, ['--experimental-strip-types', 'C:/tools/openmotion/mcp.ts']);
    assert.equal(created.env.MOTION_DATA_DIR, 'C:/tools/openmotion-data');

    const updated = await mcpManageTool(
      { action: 'update', name: 'remote-secret', url: 'https://mcp.example.com/v2' },
      ctx,
    );
    assert.equal(updated.ok, true, updated.text);
    assert.ok(!updated.text.includes('TOPSECRET'));
    const afterUpdate = config.listServers().find((server: { name: string }) => server.name === 'remote-secret');
    assert.equal(afterUpdate.url, 'https://mcp.example.com/v2');
    assert.equal(afterUpdate.headers.Authorization, 'Bearer TOPSECRET', 'untouched fields survive an update');

    const toggled = await mcpManageTool({ action: 'toggle', name: 'local-secret', enabled: false }, ctx);
    assert.equal(toggled.ok, true, toggled.text);
    assert.equal(
      config.listServers().find((server: { name: string }) => server.name === 'local-secret').enabled,
      false,
    );

    const refused = await mcpManageTool({ action: 'remove', name: 'openmotion' }, {
      onRequest: (request: { id: string }) => {
        decidePermission(request.id, false, false, 'not now');
      },
    });
    assert.equal(refused.ok, false);
    assert.ok(refused.text.includes('did not approve'));
    assert.ok(config.listServers().some((server: { name: string }) => server.name === 'openmotion'));

    const removed = await mcpManageTool({ action: 'remove', name: 'openmotion' }, ctx);
    assert.equal(removed.ok, true, removed.text);
    assert.ok(!config.listServers().some((server: { name: string }) => server.name === 'openmotion'));

    assert.ok(existsSync(path.join(home, 'mcp.json')));
    const raw = readFileSync(path.join(home, 'mcp.json'), 'utf8');
    assert.ok(raw.includes('TOPSECRET'), 'the config still stores the secret — only the tool output is redacted');
  } finally {
    delete process.env.MORIKO_HOME;
    rmSync(home, { recursive: true, force: true });
  }
});
