import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

test('moriko_customize validates ids, writes a v2 addon and loads its tool', async () => {
  const home = mkdtempSync(path.join(tmpdir(), 'moriko-customize-'));
  process.env.MORIKO_HOME = home;

  try {
    const { morikoCustomizeTool } = await import('../server/agents/tools/morikoCustomize.js');
    const { decidePermission } = await import('../server/agents/permissions.js');
    const registry = await import('../server/addons/registry.js');

    const ctx = {
      onRequest: (request: { id: string }) => {
        decidePermission(request.id, true, false);
      },
    };

    const traversal = await morikoCustomizeTool(
      { action: 'create', id: '../evil', name: 'Evil', description: 'nope' },
      ctx,
    );
    assert.equal(traversal.ok, false);
    assert.ok(traversal.text.includes('not a valid addon id'));
    assert.equal(existsSync(path.join(home, 'evil')), false);
    assert.equal(existsSync(path.join(home, '..', 'evil')), false);

    const slash = await morikoCustomizeTool(
      { action: 'create', id: 'Bad/Id', name: 'Bad', description: 'nope' },
      ctx,
    );
    assert.equal(slash.ok, false);
    assert.ok(slash.text.includes('not a valid addon id'));

    const created = await morikoCustomizeTool(
      {
        action: 'create',
        id: 'my-tools',
        name: 'My Tools',
        description: 'Custom tools for this workspace.',
        tools: [
          {
            name: 'ping',
            description: 'Return a fixed reply.',
            readOnly: true,
            execute: "return { ok: true, isError: false, text: 'pong' };",
          },
        ],
      },
      ctx,
    );
    assert.equal(created.ok, true, created.text);
    assert.ok(created.text.includes('agent__my-tools_ping'));

    const dir = path.join(home, 'addons', 'my-tools');
    assert.ok(existsSync(path.join(dir, 'addon.json')));
    assert.ok(existsSync(path.join(dir, 'main.ts')));

    const manifest = JSON.parse(readFileSync(path.join(dir, 'addon.json'), 'utf8'));
    assert.equal(manifest.apiVersion, '2');
    assert.equal(manifest.id, 'my-tools');
    assert.equal(manifest.main, 'main.ts');
    assert.equal(manifest.permissions[0], 'tools.register');
    assert.equal(manifest.contributes.tools[0].name, 'ping');

    const main = readFileSync(path.join(dir, 'main.ts'), 'utf8');
    assert.ok(main.includes('export function activate'));
    assert.ok(main.includes('api.tool.register'));
    assert.ok(main.includes("text: 'pong'"));

    assert.ok(
      registry.listAddonToolDefs().some((def: { wireName: string }) => def.wireName === 'agent__my-tools_ping'),
      'the loader must register the new tool',
    );
    const handler = registry.getAddonToolHandler('agent__my-tools_ping');
    assert.ok(handler);
    const result = await handler!({}, {});
    assert.equal(result.ok, true);
    assert.equal(result.text, 'pong');

    const updated = await morikoCustomizeTool(
      {
        action: 'update',
        id: 'my-tools',
        tools: [
          {
            name: 'ping',
            description: 'Return a fixed reply.',
            readOnly: true,
            execute: "return { ok: true, isError: false, text: 'pong' };",
          },
          {
            name: 'echo',
            description: 'Echo the input text.',
            execute: "return { ok: true, isError: false, text: String(args.text ?? '') };",
          },
        ],
      },
      ctx,
    );
    assert.equal(updated.ok, true, updated.text);
    assert.ok(
      registry.listAddonToolDefs().some((def: { wireName: string }) => def.wireName === 'agent__my-tools_echo'),
      'update must register the added tool',
    );
    const echo = registry.getAddonToolHandler('agent__my-tools_echo');
    const echoed = await echo!({ text: 'hi' }, {});
    assert.equal(echoed.text, 'hi');

    const refused = await morikoCustomizeTool({ action: 'reload', id: 'my-tools' }, {
      onRequest: (request: { id: string }) => {
        decidePermission(request.id, false, false);
      },
    });
    assert.equal(refused.ok, false);
    assert.ok(refused.text.includes('did not approve'));

    const removal = await morikoCustomizeTool({ action: 'remove', id: 'my-tools' }, ctx);
    assert.equal(removal.ok, false);
    assert.ok(removal.text.includes('user-only'));
  } finally {
    delete process.env.MORIKO_HOME;
    rmSync(home, { recursive: true, force: true });
  }
});
