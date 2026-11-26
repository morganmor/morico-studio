import { defineTool } from './registry.js';
import type { AgentToolContext, HarnessToolResult } from './shared.js';
import { str } from './shared.js';
import { hasActiveMcpServers, listServerResources, readServerResource } from '../../mcp/manager.js';


export const MCP_RESOURCE_WIRE_TOOLS: ReadonlySet<string> = new Set([
  'agent__mcp_list_resources',
  'agent__mcp_read_resource',
]);

const MCP_OFF =
  'No MCP server is connected for this conversation. The user must enable MCP (composer toggle) and register a server under Settings → MCP.';

async function mcpListResourcesTool(
  args: Record<string, unknown>,
  _ctx: AgentToolContext,
): Promise<HarnessToolResult> {
  if (!(await hasActiveMcpServers())) {
    return { ok: false, isError: true, errorCode: 'mcp_unavailable', text: MCP_OFF };
  }
  const listing = await listServerResources(str(args, 'server'));
  return { ok: listing.ok, isError: listing.isError, text: listing.text };
}

async function mcpReadResourceTool(
  args: Record<string, unknown>,
  _ctx: AgentToolContext,
): Promise<HarnessToolResult> {
  const uri = str(args, 'uri').trim();
  if (!uri) {
    return {
      ok: false,
      isError: true,
      errorCode: 'schema_error',
      text: 'mcp_read_resource needs a "uri" (e.g. openmotion://workflow/director/start). Use mcp_list_resources to discover URIs.',
    };
  }
  if (!(await hasActiveMcpServers())) {
    return { ok: false, isError: true, errorCode: 'mcp_unavailable', text: MCP_OFF };
  }
  const result = await readServerResource(str(args, 'server'), uri);
  return { ok: result.ok, isError: result.isError, text: result.text };
}

export const mcpListResourcesSpec = defineTool({
  def: {
    wireName: 'agent__mcp_list_resources',
    description:
      'List the MCP resources and resource templates exposed by the connected MCP servers (resources/list + resources/templates/list). Omit "server" to query every enabled server. Use this before reading a URI a skill or server instruction references.',
    inputSchema: {
      type: 'object',
      properties: {
        server: { type: 'string', description: 'MCP server name or id (optional — all enabled servers when omitted).' },
      },
    },
  },
  handler: mcpListResourcesTool,
  readOnly: true,
  category: 'orchestration',
});

export const mcpReadResourceSpec = defineTool({
  def: {
    wireName: 'agent__mcp_read_resource',
    description:
      'Read one MCP resource by URI (resources/read). Text contents come back inline (bounded); base64 blobs are decoded only for textual MIME types and otherwise reported as binary. Omit "server" to try every enabled server.',
    inputSchema: {
      type: 'object',
      properties: {
        uri: { type: 'string', description: 'Resource URI, e.g. openmotion://workflow/director/start.' },
        server: { type: 'string', description: 'MCP server name or id (optional).' },
      },
      required: ['uri'],
    },
  },
  handler: mcpReadResourceTool,
  readOnly: true,
  category: 'orchestration',
});
