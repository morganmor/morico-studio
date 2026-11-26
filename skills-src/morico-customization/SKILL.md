---
name: morico-customization
displayName: Morico Customization
description: >-
  Add or change MCP servers and build Moriko addons / custom tools safely.
  Use agent__mcp_manage for MCP configuration (never read mcp.json) and
  agent__moriko_customize for Addon API v2 tools that hot-reload after approval.
---

# Morico Customization

Use this skill when the user asks to connect an MCP server, add a custom tool,
or extend Moriko with an addon. Two official tools cover both jobs; every
mutation waits for the user's approval.

## 1. MCP servers — `agent__mcp_manage`

Never open, read or grep `~/.moriko-studio/mcp.json`: the file is protected and
the tool is the only supported path. Secrets stay in the config; tool output is
redacted.

Actions:

| action | purpose |
| --- | --- |
| `add` | create a server (`name`, `transport`, `command`/`args`/`env` or `url`/`headers`, `enabled`) |
| `update` | change specific fields of an existing server by `name` (no need to read the old config) |
| `toggle` | enable/disable by `name` (`enabled: true/false`, omitted = flip) |
| `test` | connect and report `ok`, `toolCount` and tool names only |
| `remove` | delete the server by `name` |
| `list` | `name (transport, enabled)` only — no env, headers or URLs |

Local stdio server example (OpenMotion-style Node server):

```json
{
  "action": "add",
  "name": "openmotion",
  "transport": "stdio",
  "command": "node",
  "args": ["--experimental-strip-types", "C:/tools/openmotion/mcp.ts"],
  "env": { "MOTION_DATA_DIR": "C:/tools/openmotion-data" },
  "enabled": true
}
```

Remote HTTP server example:

```json
{
  "action": "add",
  "name": "docs",
  "transport": "http",
  "url": "https://mcp.example.com/mcp",
  "headers": { "Authorization": "Bearer <token>" }
}
```

Rules:

- `name` is 1–64 characters: letters, digits, space, `.` `_` `-`. `add` refuses duplicates — use `update`.
- `transport: "stdio"` requires `command`; `transport: "http"` requires an `http(s)` URL.
- After a successful mutation the connection is dropped and the server reconnects on the next call — no Moriko restart.
- `test` before telling the user a server works; report `toolCount` and the tool names you saw.
- Use `agent__mcp_list_resources` / `agent__mcp_read_resource` for `resources/list` and `resources/read` once a server is connected.

## 2. Custom tools and addons — `agent__moriko_customize`

Addon API v2 layout, written under `~/.moriko-studio/addons/<id>/`:

```
addon.json     manifest (apiVersion "2")
main.ts        entry module — export function activate({ api })
client/        optional React widget(s) referenced by api.ui.draw
```

Minimal `addon.json`:

```json
{
  "apiVersion": "2",
  "id": "my-tools",
  "name": "My Tools",
  "version": "0.1.0",
  "description": "Custom tools for this workspace.",
  "author": "agent",
  "enabled": true,
  "main": "main.ts",
  "permissions": ["tools.register"],
  "contributes": { "tools": [{ "name": "ping", "readOnly": true }] }
}
```

`main.ts` contract:

```ts
export function activate({ api }: { api: any }): void {
  api.tool.register({
    name: 'ping',
    description: 'Return a fixed reply.',
    readOnly: true,
    inputSchema: { type: 'object', properties: {} },
    async execute(args) {
      return { ok: true, isError: false, text: 'pong' };
    },
  });
}

export async function deactivate(): Promise<void> {}
```

The registered tool appears to the agent as `agent__<addonId>_<toolName>`
(for `my-tools` + `ping` → `agent__my-tools_ping`). The host disposes every
registration on reload.

Other `api` surfaces (all real in `server/addons/types.ts`):

- `api.tool.register(def)` / `api.tool.call(wireName, args)`
- `api.command.register({ name, description, argumentHint?, run })` — slash commands
- `api.ui.draw(site, { type: 'widget', component: './client/index.tsx' })` with sites `thread-sidebar`, `composer-band`, `right-dock`, `floating`
- `api.prompt.fragment({ id, order?, budgetChars?, when?, build })` — session-scoped prompt lines
- `api.store`, `api.storage.global/workspace`, `api.settings`, `api.status.set`, `api.notify` via `api.ui.notify`
- `api.workspace` (jailed active workspace), `api.bus.publish/subscribe`, `api.rpc.handle`, `api.clock`

Permissions: normal ones (`tools.register`, `commands`, `ui.view`, `store`) activate
immediately. Sensitive ones (`net.fetch`, `process.spawn`, `prompt.inject`, …)
leave the addon in `needs-consent` until the user grants them in the Addon Hub.

Tool usage:

```json
{
  "action": "create",
  "id": "my-tools",
  "name": "My Tools",
  "description": "Custom tools for this workspace.",
  "tools": [
    {
      "name": "ping",
      "description": "Return a fixed reply.",
      "readOnly": true,
      "inputSchema": { "type": "object", "properties": {} },
      "execute": "return { ok: true, isError: false, text: 'pong' };"
    }
  ]
}
```

- `execute` is the JavaScript body of `async execute(args)`; it must return `{ ok, isError, text }`.
- `update` changes fields of an existing addon and rewrites `main.ts` when `tools`/`commands`/`code` are passed.
- `reload` re-activates the addon after manual edits; `read` returns one file inside the addon folder.
- `list` shows installed addons with version, api version and load errors.
- `remove` is user-only: ask the user to delete it in the Addon Hub.
- The tool refuses any addon id or path outside `~/.moriko-studio/addons/`.

## 3. Security rules

1. Never mutate MCP or addon state without asking the user first: both tools raise a permission gate — let it wait, and treat a denial as final.
2. Never read or write `~/.moriko-studio/mcp.json`, API keys, provider config or permission files directly; the sandbox blocks it and the official tools exist for exactly this reason.
3. Report only redacted summaries (name, transport, enabled, tool count, tool names, wire names) — never echo env values, headers, tokens or URLs with credentials.
4. Keep addon code inside its own folder and prefix any custom CSS/selectors with the addon id.
5. After a change, verify with `test` (MCP) or by listing the new wire name (addon) before claiming the tool is live.
