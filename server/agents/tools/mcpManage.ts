import { mcpFile, morikoHome } from '../../paths.js';
import {
  listServers,
  removeServer,
  upsertServer,
  type McpServerConfig,
  type McpTransport,
} from '../../mcp/config.js';
import { dropConnection, ensureConnection } from '../../mcp/manager.js';
import { requestApproval } from '../permissions.js';
import { defineTool } from './registry.js';
import type { AgentToolContext, HarnessToolResult } from './shared.js';
import { bool, str } from './shared.js';


const MCP_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,63}$/;

const ok = (text: string): HarnessToolResult => ({ ok: true, isError: false, text });
const err = (text: string, errorCode = 'schema_error'): HarnessToolResult => ({
  ok: false,
  isError: true,
  errorCode,
  text,
});


function findServer(name: string): McpServerConfig | undefined {
  const trimmed = name.trim();
  const wanted = trimmed.toLowerCase();
  return listServers().find(
    (server) => server.id === trimmed || server.name.toLowerCase() === wanted,
  );
}

function parseTransport(raw: string): McpTransport | null {
  const value = raw.trim().toLowerCase();
  if (!value) return null;
  return value === 'stdio' || value === 'http' ? value : null;
}

function parseStringRecord(
  label: string,
  value: unknown,
): { ok: true; value: Record<string, string> } | { ok: false; error: string } {
  if (value === undefined) return { ok: true, value: {} };
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, error: `${label} must be an object of string values.` };
  }
  const out: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (typeof entry !== 'string') return { ok: false, error: `${label}.${key} must be a string.` };
    out[key] = entry;
  }
  return { ok: true, value: out };
}

function parseStringArray(label: string, value: unknown): { ok: true; value: string[] } | { ok: false; error: string } {
  if (value === undefined) return { ok: true, value: [] };
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string')) {
    return { ok: false, error: `${label} must be an array of strings.` };
  }
  return { ok: true, value: value as string[] };
}


async function gate(
  ctx: AgentToolContext,
  action: string,
  summary: string,
): Promise<{ granted: boolean; reason?: string }> {
  return requestApproval(
    {
      tool: 'mcp_manage',
      paths: [mcpFile],
      root: morikoHome,
      intent: 'write',
      command: `mcp_manage ${action} — ${summary}`,
    },
    ctx,
  );
}


export async function mcpManageTool(
  args: Record<string, unknown>,
  ctx: AgentToolContext = {},
): Promise<HarnessToolResult> {
  const action = str(args, 'action').trim().toLowerCase();
  const name = str(args, 'name').trim();
  try {
    switch (action) {
      case 'list': {
        const servers = listServers();
        if (servers.length === 0) return ok('No MCP servers configured. Use action "add" to create one.');
        return ok(
          servers
            .map((server) => `- ${server.name} (${server.transport}, ${server.enabled ? 'enabled' : 'disabled'})`)
            .join('\n'),
        );
      }

      case 'add': {
        if (!MCP_NAME_RE.test(name)) {
          return err('"name" is required: 1-64 characters, letters/digits/space/._- (e.g. "openmotion").');
        }
        if (findServer(name)) {
          return err(`An MCP server named "${name}" already exists — use action "update" or "toggle".`, 'conflict');
        }
        const transport = parseTransport(str(args, 'transport')) ?? (str(args, 'command').trim() ? 'stdio' : str(args, 'url').trim() ? 'http' : null);
        if (!transport) return err('"transport" must be "stdio" or "http".');

        const command = str(args, 'command').trim();
        const url = str(args, 'url').trim();
        if (transport === 'stdio' && !command) return err('stdio servers need "command" (e.g. "node").');
        if (transport === 'http') {
          if (!/^https?:\/\//i.test(url)) return err('http servers need "url" starting with http:// or https://.');
        }

        const argsList = parseStringArray('args', args.args);
        if (!argsList.ok) return err(argsList.error);
        const env = parseStringRecord('env', args.env);
        if (!env.ok) return err(env.error);
        const headers = parseStringRecord('headers', args.headers);
        if (!headers.ok) return err(headers.error);

        const enabled = args.enabled === undefined ? true : bool(args, 'enabled');
        const decision = await gate(ctx, 'add', `add ${transport} server "${name}"`);
        if (!decision.granted) {
          return err(
            `The user did not approve adding MCP server "${name}".` +
              (decision.reason ? ` Reason: "${decision.reason}".` : ''),
            'permission_denied',
          );
        }

        const server = upsertServer({
          name,
          transport,
          enabled,
          ...(transport === 'stdio'
            ? { command, args: argsList.value, env: env.value }
            : { url, headers: headers.value }),
        });
        await dropConnection(server.id);
        return ok(`Added MCP server "${server.name}" (${server.transport}, ${enabled ? 'enabled' : 'disabled'}).`);
      }

      case 'update': {
        const server = findServer(name);
        if (!server) return err(`No MCP server named "${name}".`, 'not_found');

        const nextTransport = args.transport === undefined ? server.transport : parseTransport(str(args, 'transport'));
        if (!nextTransport) return err('"transport" must be "stdio" or "http".');

        const patch: Record<string, unknown> = {};
        const command = str(args, 'command').trim();
        if (command) patch.command = command;
        const url = str(args, 'url').trim();
        if (url) {
          if (nextTransport === 'http' && !/^https?:\/\//i.test(url)) {
            return err('http servers need "url" starting with http:// or https://.');
          }
          patch.url = url;
        }
        if (args.args !== undefined) {
          const argsList = parseStringArray('args', args.args);
          if (!argsList.ok) return err(argsList.error);
          patch.args = argsList.value;
        }
        if (args.env !== undefined) {
          const env = parseStringRecord('env', args.env);
          if (!env.ok) return err(env.error);
          patch.env = env.value;
        }
        if (args.headers !== undefined) {
          const headers = parseStringRecord('headers', args.headers);
          if (!headers.ok) return err(headers.error);
          patch.headers = headers.value;
        }
        if (args.enabled !== undefined) patch.enabled = bool(args, 'enabled');

        if (Object.keys(patch).length === 0 && nextTransport === server.transport) {
          return err('Nothing to update — pass at least one field (command, args, url, env, headers, enabled, transport).');
        }

        const decision = await gate(ctx, 'update', `update server "${server.name}" (${nextTransport})`);
        if (!decision.granted) {
          return err(
            `The user did not approve updating MCP server "${server.name}".` +
              (decision.reason ? ` Reason: "${decision.reason}".` : ''),
            'permission_denied',
          );
        }

        const updated = upsertServer({
          id: server.id,
          name: server.name,
          transport: nextTransport,
          ...(patch as Partial<McpServerConfig>),
        });
        await dropConnection(updated.id);
        return ok(
          `Updated MCP server "${updated.name}" (${updated.transport}, ${updated.enabled ? 'enabled' : 'disabled'}). ` +
            'It will reconnect on the next call.',
        );
      }

      case 'toggle': {
        const server = findServer(name);
        if (!server) return err(`No MCP server named "${name}".`, 'not_found');
        const want = args.enabled === undefined ? !server.enabled : bool(args, 'enabled');

        const decision = await gate(ctx, 'toggle', `${want ? 'enable' : 'disable'} "${server.name}"`);
        if (!decision.granted) {
          return err(
            `The user did not approve ${want ? 'enabling' : 'disabling'} "${server.name}".` +
              (decision.reason ? ` Reason: "${decision.reason}".` : ''),
            'permission_denied',
          );
        }

        const updated = upsertServer({
          id: server.id,
          name: server.name,
          transport: server.transport,
          enabled: want,
        });
        await dropConnection(updated.id);
        return ok(`MCP server "${updated.name}" is now ${want ? 'enabled' : 'disabled'}.`);
      }

      case 'test': {
        const server = findServer(name);
        if (!server) return err(`No MCP server named "${name}".`, 'not_found');
        if (!server.enabled) {
          return err(`MCP server "${server.name}" is disabled — enable it with action "toggle" first.`, 'disabled');
        }
        try {
          const connection = await ensureConnection(server);
          const tools = connection.tools.map((tool) => tool.name);
          return ok(
            `test "${server.name}": ok=${connection.status === 'connected'}, toolCount=${tools.length}` +
              (tools.length ? `, tools: ${tools.slice(0, 40).join(', ')}${tools.length > 40 ? ', …' : ''}` : ''),
          );
        } catch (error) {
          return err(
            `test "${server.name}" failed: ${error instanceof Error ? error.message : 'connection failed'}`,
            'connect_failed',
          );
        }
      }

      case 'remove': {
        const server = findServer(name);
        if (!server) return err(`No MCP server named "${name}".`, 'not_found');
        const decision = await gate(ctx, 'remove', `remove "${server.name}" (${server.transport})`);
        if (!decision.granted) {
          return err(
            `The user did not approve removing MCP server "${server.name}".` +
              (decision.reason ? ` Reason: "${decision.reason}".` : ''),
            'permission_denied',
          );
        }
        if (!removeServer(server.id)) return err(`Could not remove "${server.name}".`, 'not_found');
        await dropConnection(server.id);
        return ok(`Removed MCP server "${server.name}".`);
      }

      default:
        return err('Unknown action. Use add | update | toggle | test | remove | list.');
    }
  } catch (error) {
    return err(error instanceof Error ? error.message : 'mcp_manage failed', 'mcp_manage_failed');
  }
}

export const mcpManageSpec = defineTool({
  def: {
    wireName: 'agent__mcp_manage',
    description:
      'Manage Moriko MCP servers directly (add | update | toggle | test | remove | list) without reading or writing ~/.moriko-studio/mcp.json yourself. Mutations (add/update/toggle/remove) pause for USER APPROVAL and reconnect the server immediately. "list" is redacted: name, transport, enabled only — no env, headers or URLs. "test" returns ok, toolCount and tool names only. Never try to read mcp.json with file tools (it is blocked).',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['add', 'update', 'toggle', 'test', 'remove', 'list'], description: 'Operation.' },
        name: { type: 'string', description: 'Server name (required for update/toggle/test/remove; add uses it as the new name).' },
        transport: { type: 'string', enum: ['stdio', 'http'], description: 'add/update: transport.' },
        command: { type: 'string', description: 'stdio: executable (e.g. "node").' },
        args: { type: 'array', items: { type: 'string' }, description: 'stdio: command arguments.' },
        url: { type: 'string', description: 'http: server URL (http:// or https://).' },
        env: { type: 'object', additionalProperties: { type: 'string' }, description: 'stdio: environment variables (secrets stay in mcp.json).' },
        headers: { type: 'object', additionalProperties: { type: 'string' }, description: 'http: request headers.' },
        enabled: { type: 'boolean', description: 'add: default true. toggle: force a value instead of flipping.' },
      },
      required: ['action'],
    },
  },
  handler: mcpManageTool,
  category: 'orchestration',
});
