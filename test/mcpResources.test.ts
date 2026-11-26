import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { McpStdioClient } from '../server/mcp/client.js';

const FIXTURE = `
let buffer = '';
const resources = [
  { uri: 'openmotion://workflow/director/start', name: 'Director start', mimeType: 'text/markdown' },
  { uri: 'openmotion://project/state', name: 'Project state', mimeType: 'application/json' },
  { uri: 'openmotion://asset/pixel', name: 'Pixel', mimeType: 'image/png' },
];
const templates = [
  { uriTemplate: 'openmotion://workflow/{name}/start', name: 'Workflow start', mimeType: 'text/markdown' },
];
const bodies = {
  'openmotion://workflow/director/start': {
    mimeType: 'text/markdown',
    text: '# Director\\n\\nStep 1: read the brief.\\nStep 2: storyboard.',
  },
  'openmotion://project/state': {
    mimeType: 'application/json',
    blob: Buffer.from('{"project":"demo","ok":true}', 'utf8').toString('base64'),
  },
  'openmotion://asset/pixel': {
    mimeType: 'image/png',
    blob: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02]).toString('base64'),
  },
};
function send(message) {
  process.stdout.write(JSON.stringify(message) + '\\n');
}
function handle(message) {
  if (message.id === undefined) return;
  switch (message.method) {
    case 'initialize':
      send({
        jsonrpc: '2.0',
        id: message.id,
        result: {
          protocolVersion: '2026-07-28',
          capabilities: { resources: {} },
          serverInfo: { name: 'resources-fixture', version: '1.0.0' },
        },
      });
      return;
    case 'tools/list':
      send({ jsonrpc: '2.0', id: message.id, result: { tools: [] } });
      return;
    case 'resources/list':
      send({ jsonrpc: '2.0', id: message.id, result: { resources } });
      return;
    case 'resources/templates/list':
      send({ jsonrpc: '2.0', id: message.id, result: { resourceTemplates: templates } });
      return;
    case 'resources/read': {
      const body = bodies[message.params.uri];
      if (!body) {
        send({ jsonrpc: '2.0', id: message.id, error: { code: -32602, message: 'unknown uri' } });
        return;
      }
      send({
        jsonrpc: '2.0',
        id: message.id,
        result: { contents: [{ uri: message.params.uri, ...body }] },
      });
      return;
    }
    default:
      send({ jsonrpc: '2.0', id: message.id, result: {} });
  }
}
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let newline = buffer.indexOf('\\n');
  while (newline >= 0) {
    const line = buffer.slice(0, newline).trim();
    buffer = buffer.slice(newline + 1);
    if (line) handle(JSON.parse(line));
    newline = buffer.indexOf('\\n');
  }
});
setInterval(() => {}, 1000);
`;

test('stdio MCP client lists resources/templates and reads text, json and binary contents', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'moriko-mcp-resources-'));
  const script = path.join(dir, 'resources-server.cjs');
  writeFileSync(script, FIXTURE, 'utf8');

  const client = new McpStdioClient(process.execPath, [script], undefined, 'resources-fixture');
  try {
    const tools = await client.connect();
    assert.deepEqual(tools, [], 'the fixture exposes no tools');

    const listing = await client.listResources();
    assert.equal(listing.resources.length, 3, 'every advertised resource must be listed');
    assert.equal(listing.templates.length, 1, 'URI templates must be listed');
    assert.equal(listing.templates[0].uriTemplate, 'openmotion://workflow/{name}/start');
    assert.ok(
      listing.resources.some((entry) => entry.uri === 'openmotion://workflow/director/start'),
      'openmotion workflow resource must be discoverable',
    );

    const text = await client.readResource('openmotion://workflow/director/start');
    assert.equal(text.isError, false);
    assert.equal(text.contents.length, 1);
    assert.equal(text.contents[0].mimeType, 'text/markdown');
    assert.equal(
      text.contents[0].text,
      '# Director\n\nStep 1: read the brief.\nStep 2: storyboard.',
      'text contents must arrive intact',
    );
    assert.equal(text.contents[0].truncated, false);
    assert.ok(text.text.includes('openmotion://workflow/director/start'));

    const json = await client.readResource('openmotion://project/state');
    assert.equal(json.contents[0].text, '{"project":"demo","ok":true}', 'textual base64 blobs are decoded');

    const binary = await client.readResource('openmotion://asset/pixel');
    assert.ok(
      binary.contents[0].text.startsWith('[Binary resource'),
      'non-text blobs must be described, never inlined as base64',
    );
    assert.equal(binary.contents[0].mimeType, 'image/png');

    await assert.rejects(
      () => client.readResource('openmotion://missing'),
      /unknown uri/,
      'a server error must surface as a rejection',
    );
  } finally {
    await client.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
