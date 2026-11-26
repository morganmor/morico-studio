import type { McpServerConfig } from './config.js';
import { getServer, listServers } from './config.js';
import {
  McpHttpClient,
  McpStdioClient,
  type McpClient,
  type McpResourceContent,
  type McpResourceDef,
  type McpResourceTemplateDef,
  type McpToolDef,
  type McpToolResult,
} from './client.js';
import { figmaAuthorizationHeader } from './figmaAuth.js';

export { listServersMasked } from './config.js';



export type McpStatus = 'off' | 'connected' | 'error';

interface McpConnection {
  client: McpClient;
  tools: McpToolDef[];
  status: McpStatus;
  error?: string;
  toolCount: number;
}

const connections = new Map<string, McpConnection>();
const CALL_TIMEOUT_MS = 90_000;

function sanitizeName(name: string): string {
  return name.replace(/[^a-zA-Z0-9_-]+/g, '_').replace(/^_+|_+$/g, '') || 'server';
}

function createClient(config: McpServerConfig): McpClient {
  if (config.transport === 'http') {
    if (!config.url) throw new Error('Remote MCP server has no URL.');
    if (config.auth === 'figma') {
      return new McpHttpClient(config.url, figmaAuthorizationHeader, config.name);
    }
    return new McpHttpClient(config.url, config.headers ?? {}, config.name);
  }
  if (!config.command) throw new Error('Local MCP server has no command.');
  return new McpStdioClient(config.command, config.args ?? [], config.env, config.name);
}


export async function ensureConnection(config: McpServerConfig): Promise<McpConnection> {
  const existing = connections.get(config.id);
  if (existing && existing.status === 'connected') return existing;

  const previous = connections.get(config.id);
  if (previous?.client) await previous.client.close().catch(() => undefined);
  connections.delete(config.id);

  if (!config.enabled) {
    const off: McpConnection = { client: null as unknown as McpClient, tools: [], status: 'off', toolCount: 0 };
    connections.set(config.id, off);
    return off;
  }

  try {
    const client = createClient(config);
    const tools = await client.connect();
    const connection: McpConnection = { client, tools, status: 'connected', toolCount: tools.length };
    connections.set(config.id, connection);
    return connection;
  } catch (error) {
    const connection: McpConnection = {
      client: null as unknown as McpClient,
      tools: [],
      status: 'error',
      error: error instanceof Error ? error.message : 'connection failed',
      toolCount: 0,
    };
    connections.set(config.id, connection);
    throw error;
  }
}


export async function testServer(id: string): Promise<{ ok: boolean; toolCount: number; error?: string }> {
  const config = getServer(id);
  if (!config) return { ok: false, toolCount: 0, error: 'Unknown MCP server.' };
  try {
    const connection = await ensureConnection(config);
    return { ok: connection.status === 'connected', toolCount: connection.toolCount };
  } catch (error) {
    return {
      ok: false,
      toolCount: 0,
      error: error instanceof Error ? error.message : 'connection failed',
    };
  }
}

export interface McpWireTool {
  wireName: string;
  serverId: string;
  serverName: string;
  toolName: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
}


function isToolDisabled(config: McpServerConfig, toolName: string): boolean {
  return Array.isArray(config.disabledTools) && config.disabledTools.includes(toolName);
}


export async function hasActiveMcpServers(): Promise<boolean> {
  const { statuses } = await listWireTools();
  return Object.values(statuses).some((entry) => entry.status === 'connected');
}


export async function listWireTools(): Promise<{ tools: McpWireTool[]; statuses: Record<string, { status: McpStatus; error?: string; toolCount: number }> }> {
  const tools: McpWireTool[] = [];
  const statuses: Record<string, { status: McpStatus; error?: string; toolCount: number }> = {};

  for (const config of listServers()) {
    if (!config.enabled) {
      statuses[config.id] = { status: 'off', toolCount: 0 };
      continue;
    }
    try {
      const connection = await ensureConnection(config);
      const activeTools = connection.tools.filter((tool) => !isToolDisabled(config, tool.name));
      for (const tool of activeTools) {
        tools.push({
          wireName: `mcp__${sanitizeName(config.name)}__${tool.name}`,
          serverId: config.id,
          serverName: config.name,
          toolName: tool.name,
          description: tool.description,
          inputSchema: tool.inputSchema,
        });
      }
      statuses[config.id] = { status: connection.status, toolCount: activeTools.length };
    } catch (error) {
      statuses[config.id] = {
        status: 'error',
        error: error instanceof Error ? error.message : 'connection failed',
        toolCount: 0,
      };
    }
  }
  return { tools, statuses };
}


export async function callWireTool(wireName: string, args: Record<string, unknown>): Promise<McpToolResult & { serverName: string; toolName: string }> {
  const { tools } = await listWireTools();
  const tool = tools.find((entry) => entry.wireName === wireName);
  if (!tool) {
    return { ok: false, text: `Unknown tool "${wireName}" — the MCP server may have disconnected.`, isError: true, serverName: '?', toolName: wireName };
  }
  const config = getServer(tool.serverId);
  if (!config) {
    return { ok: false, text: `MCP server for "${wireName}" was removed.`, isError: true, serverName: '?', toolName: tool.toolName };
  }

  try {
    const connection = await ensureConnection(config);
    const result = await Promise.race([
      connection.client.callTool(tool.toolName, args),
      new Promise<McpToolResult>((_, reject) =>
        setTimeout(() => reject(new Error(`Tool "${tool.toolName}" timed out after 90s`)), CALL_TIMEOUT_MS),
      ),
    ]);
    return { ...result, serverName: config.name, toolName: tool.toolName };
  } catch (error) {
    return {
      ok: false,
      text: error instanceof Error ? error.message : 'tool call failed',
      isError: true,
      serverName: config.name,
      toolName: tool.toolName,
    };
  }
}


function findServerConfig(nameOrId: string): McpServerConfig | undefined {
  const trimmed = nameOrId.trim();
  if (!trimmed) return undefined;
  const wanted = trimmed.toLowerCase();
  return (
    listServers().find((server) => server.id === trimmed) ??
    listServers().find((server) => server.name.toLowerCase() === wanted)
  );
}


function resourceServers(nameOrId: string): McpServerConfig[] {
  const trimmed = nameOrId.trim();
  if (trimmed) {
    const found = findServerConfig(trimmed);
    return found?.enabled ? [found] : [];
  }
  return listServers().filter((server) => server.enabled);
}

export interface McpResourceListing {
  ok: boolean;
  isError: boolean;
  text: string;
  serverName: string;
  resources: McpResourceDef[];
  templates: McpResourceTemplateDef[];
}

export interface McpResourceRead {
  ok: boolean;
  isError: boolean;
  text: string;
  serverName: string;
  contents: McpResourceContent[];
}

function renderResourceListing(
  serverName: string,
  listing: { resources: McpResourceDef[]; templates: McpResourceTemplateDef[]; truncated: boolean },
): string {
  const lines: string[] = [`### Server: ${serverName}`];
  if (listing.resources.length === 0 && listing.templates.length === 0) {
    lines.push('(no resources advertised)');
    return lines.join('\n');
  }
  for (const resource of listing.resources) {
    const meta = [
      resource.name,
      resource.mimeType,
      resource.size !== undefined ? `${resource.size} B` : undefined,
    ]
      .filter(Boolean)
      .join(', ');
    const desc = resource.description ? ` — ${resource.description}` : '';
    lines.push(`- ${resource.uri}${meta ? ` (${meta})` : ''}${desc}`);
  }
  if (listing.templates.length > 0) {
    lines.push('Templates (substitute {placeholders} to obtain a concrete URI):');
    for (const template of listing.templates) {
      const meta = [template.name, template.mimeType].filter(Boolean).join(', ');
      const desc = template.description ? ` — ${template.description}` : '';
      lines.push(`- ${template.uriTemplate}${meta ? ` (${meta})` : ''}${desc}`);
    }
  }
  if (listing.truncated) lines.push('…(list truncated)');
  return lines.join('\n');
}


export async function listServerResources(serverName: string): Promise<McpResourceListing> {
  const label = serverName.trim();
  const configs = resourceServers(label);
  if (configs.length === 0) {
    return {
      ok: false,
      isError: true,
      serverName: label,
      resources: [],
      templates: [],
      text: label
        ? `No enabled MCP server named "${label}". Check the MCP settings pane.`
        : 'No MCP server is enabled — add one under Settings → MCP.',
    };
  }

  const resources: McpResourceDef[] = [];
  const templates: McpResourceTemplateDef[] = [];
  const sections: string[] = [];
  let connected = 0;

  for (const config of configs) {
    try {
      const connection = await ensureConnection(config);
      if (connection.status !== 'connected') {
        throw new Error(connection.error ?? 'connection failed');
      }
      const listing = await connection.client.listResources();
      resources.push(...listing.resources);
      templates.push(...listing.templates);
      sections.push(renderResourceListing(config.name, listing));
      connected += 1;
    } catch (error) {
      sections.push(
        `### Server: ${config.name}\n(error) ${error instanceof Error ? error.message : 'could not list resources'}`,
      );
    }
  }

  return {
    ok: connected > 0,
    isError: connected === 0,
    serverName: label || configs.map((config) => config.name).join(', '),
    resources,
    templates,
    text: sections.join('\n\n'),
  };
}


export async function readServerResource(serverName: string, uri: string): Promise<McpResourceRead> {
  const target = uri.trim();
  const label = serverName.trim();
  if (!target) {
    return {
      ok: false,
      isError: true,
      serverName: label,
      contents: [],
      text: 'A resource URI is required (for example openmotion://workflow/director/start).',
    };
  }
  const configs = resourceServers(label);
  if (configs.length === 0) {
    return {
      ok: false,
      isError: true,
      serverName: label,
      contents: [],
      text: label
        ? `No enabled MCP server named "${label}".`
        : 'No MCP server is enabled — add one under Settings → MCP.',
    };
  }

  let lastError = 'no server answered';
  for (const config of configs) {
    try {
      const connection = await ensureConnection(config);
      if (connection.status !== 'connected') {
        throw new Error(connection.error ?? 'connection failed');
      }
      const result = await connection.client.readResource(target);
      if (result.isError) throw new Error(result.text || 'resource read failed');
      return {
        ok: true,
        isError: false,
        serverName: config.name,
        contents: result.contents,
        text: `# Resource ${target} (server: ${config.name})\n\n${result.text}`,
      };
    } catch (error) {
      lastError = error instanceof Error ? error.message : 'resource read failed';
    }
  }

  return {
    ok: false,
    isError: true,
    serverName: label,
    contents: [],
    text: `Could not read resource "${target}": ${lastError}. Use mcp_list_resources to see what this server exposes.`,
  };
}


async function closeEntry(id: string): Promise<void> {
  const connection = connections.get(id);
  if (connection?.client) await connection.client.close().catch(() => undefined);
  connections.delete(id);
}

export async function dropConnection(id: string): Promise<void> {
  await closeEntry(id);
}


export async function shutdownAll(): Promise<void> {
  for (const id of connections.keys()) {
    await closeEntry(id);
  }
  connections.clear();
}
