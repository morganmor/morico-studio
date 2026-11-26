import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { ADDONS_ROOT, reloadAddon } from '../../addons/loader.js';
import { validateManifest } from '../../addons/manifest.js';
import { getAddon, listAddons } from '../../addons/registry.js';
import { requestApproval } from '../permissions.js';
import { defineTool } from './registry.js';
import type { AgentToolContext, HarnessToolResult } from './shared.js';
import { bool, str } from './shared.js';


const ADDON_ID_RE = /^[a-z][a-z0-9-]{1,31}$/;
const TOOL_NAME_RE = /^[a-z][a-z0-9_]{0,63}$/;

const ok = (text: string): HarnessToolResult => ({ ok: true, isError: false, text });
const err = (text: string, errorCode = 'schema_error'): HarnessToolResult => ({
  ok: false,
  isError: true,
  errorCode,
  text,
});

interface CustomToolSpec {
  name: string;
  description: string;
  inputSchema?: Record<string, unknown>;
  readOnly?: boolean;
  execute?: string;
}

interface CustomCommandSpec {
  name: string;
  description: string;
  argumentHint?: string;
}


function addonRoot(): string {
  return path.resolve(ADDONS_ROOT());
}

function safeAddonDir(id: string): { dir: string } | { error: string } {
  if (!ADDON_ID_RE.test(id)) {
    return { error: `"${id}" is not a valid addon id — use lowercase letters, digits and hyphens (^[a-z][a-z0-9-]{1,31}$).` };
  }
  const root = addonRoot();
  const dir = path.resolve(root, id);
  if (path.dirname(dir) !== root || !dir.startsWith(root + path.sep)) {
    return { error: 'Refusing a path outside the addon root.' };
  }
  return { dir };
}

function isInside(root: string, abs: string): boolean {
  const rel = path.relative(path.resolve(root), path.resolve(abs));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function parseTools(value: unknown): { ok: true; tools: CustomToolSpec[] } | { ok: false; error: string } {
  if (value === undefined) return { ok: true, tools: [] };
  if (!Array.isArray(value)) return { ok: false, error: 'tools must be an array.' };
  const tools: CustomToolSpec[] = [];
  for (const raw of value) {
    if (!raw || typeof raw !== 'object') return { ok: false, error: 'tools[] entries must be objects.' };
    const entry = raw as Record<string, unknown>;
    const name = typeof entry.name === 'string' ? entry.name.trim() : '';
    if (!TOOL_NAME_RE.test(name)) {
      return { ok: false, error: `tools[].name "${name}" is invalid — use lowercase letters, digits and underscores.` };
    }
    if (tools.some((tool) => tool.name === name)) {
      return { ok: false, error: `Duplicate tool name "${name}".` };
    }
    const description = typeof entry.description === 'string' ? entry.description.trim() : '';
    if (!description) return { ok: false, error: `tools[${name}].description is required.` };
    const inputSchema = entry.inputSchema && typeof entry.inputSchema === 'object' && !Array.isArray(entry.inputSchema)
      ? (entry.inputSchema as Record<string, unknown>)
      : { type: 'object', properties: {} };
    tools.push({
      name,
      description,
      inputSchema,
      readOnly: entry.readOnly === true,
      ...(typeof entry.execute === 'string' ? { execute: entry.execute } : {}),
    });
  }
  return { ok: true, tools };
}

function parseCommands(value: unknown): { ok: true; commands: CustomCommandSpec[] } | { ok: false; error: string } {
  if (value === undefined) return { ok: true, commands: [] };
  if (!Array.isArray(value)) return { ok: false, error: 'commands must be an array.' };
  const commands: CustomCommandSpec[] = [];
  for (const raw of value) {
    if (!raw || typeof raw !== 'object') return { ok: false, error: 'commands[] entries must be objects.' };
    const entry = raw as Record<string, unknown>;
    const name = typeof entry.name === 'string' ? entry.name.trim() : '';
    if (!TOOL_NAME_RE.test(name)) return { ok: false, error: `commands[].name "${name}" is invalid.` };
    commands.push({
      name,
      description: typeof entry.description === 'string' ? entry.description : '',
      ...(typeof entry.argumentHint === 'string' ? { argumentHint: entry.argumentHint } : {}),
    });
  }
  return { ok: true, commands };
}


function renderMainModule(id: string, tools: CustomToolSpec[], commands: CustomCommandSpec[]): string {
  const toolBlocks = tools
    .map((tool) => {
      const body = (tool.execute ?? "return { ok: true, isError: false, text: 'ok' };")
        .split('\n')
        .map((line) => `      ${line}`)
        .join('\n');
      return [
        '  api.tool.register({',
        `    name: ${JSON.stringify(tool.name)},`,
        `    description: ${JSON.stringify(tool.description)},`,
        `    readOnly: ${tool.readOnly ? 'true' : 'false'},`,
        `    inputSchema: ${JSON.stringify(tool.inputSchema, null, 2).split('\n').join('\n    ')},`,
        '    async execute(args) {',
        body,
        '    },',
        '  });',
      ].join('\n');
    })
    .join('\n\n');

  const commandBlocks = commands
    .map((command) =>
      [
        '  api.command.register({',
        `    name: ${JSON.stringify(command.name)},`,
        `    description: ${JSON.stringify(command.description)},`,
        ...(command.argumentHint ? [`    argumentHint: ${JSON.stringify(command.argumentHint)},`] : []),
        '    run: async (args) => ({ text: `/${' + command.name + '} — ${args}` }),',
        '  });',
      ].join('\n'),
    )
    .join('\n\n');

  return [
    `// ${id} — generated by agent__moriko_customize (Addon API v2).`,
    '// The host calls activate() once with the addon API; registrations are disposed on reload.',
    'export function activate({ api }: { api: any }): void {',
    toolBlocks || '',
    commandBlocks || '',
    '}',
    '',
  ]
    .filter((line) => line !== '')
    .join('\n');
}

function manifestFor(
  id: string,
  base: Record<string, unknown>,
  tools: CustomToolSpec[],
  commands: CustomCommandSpec[],
): Record<string, unknown> | null {
  const manifest: Record<string, unknown> = {
    apiVersion: '2',
    id,
    name: base.name,
    version: base.version,
    description: base.description,
    author: base.author,
    enabled: base.enabled,
    main: 'main.ts',
    permissions: ['tools.register'],
    contributes: {
      ...(tools.length
        ? { tools: tools.map((tool) => ({ name: tool.name, readOnly: tool.readOnly === true })) }
        : {}),
      ...(commands.length
        ? {
            commands: commands.map((command) => ({
              name: command.name,
              description: command.description,
              ...(command.argumentHint ? { argumentHint: command.argumentHint } : {}),
            })),
          }
        : {}),
    },
  };
  const validation = validateManifest(manifest);
  if (!validation.ok) return null;
  return manifest;
}

function readManifest(dir: string): Record<string, unknown> | null {
  try {
    return JSON.parse(readFileSync(path.join(dir, 'addon.json'), 'utf8')) as Record<string, unknown>;
  } catch {
    return null;
  }
}


async function gate(
  ctx: AgentToolContext,
  action: string,
  target: string,
): Promise<{ granted: boolean; reason?: string }> {
  return requestApproval(
    {
      tool: 'moriko_customize',
      paths: [target],
      root: addonRoot(),
      intent: 'write',
      command: `moriko_customize ${action} — ${path.basename(target)}`,
    },
    ctx,
  );
}

function wireNames(id: string, tools: CustomToolSpec[]): string[] {
  return tools.map((tool) => `agent__${id}_${tool.name}`);
}


export async function morikoCustomizeTool(
  args: Record<string, unknown>,
  ctx: AgentToolContext = {},
): Promise<HarnessToolResult> {
  const action = str(args, 'action').trim().toLowerCase();
  const id = str(args, 'id').trim();

  try {
    switch (action) {
      case 'list': {
        const addons = listAddons();
        if (addons.length === 0) return ok('No addons installed.');
        return ok(
          addons
            .map(
              (addon) =>
                `- ${addon.manifest.id} v${addon.manifest.version} (api v${addon.apiVersion ?? '1'}, ${addon.enabled ? 'enabled' : 'disabled'}) — ${addon.manifest.name}` +
                (addon.loadError ? ` [load error: ${addon.loadError}]` : ''),
            )
            .join('\n'),
        );
      }

      case 'read': {
        const resolved = safeAddonDir(id);
        if ('error' in resolved) return err(resolved.error);
        const rel = str(args, 'file').trim() || 'addon.json';
        const full = path.resolve(resolved.dir, rel);
        if (!isInside(resolved.dir, full)) return err('"file" escapes the addon folder.');
        if (!existsSync(full) || !statSync(full).isFile()) return err(`No file "${rel}" in addon "${id}".`, 'not_found');
        return ok(readFileSync(full, 'utf8'));
      }

      case 'create': {
        const resolved = safeAddonDir(id);
        if ('error' in resolved) return err(resolved.error);
        const name = str(args, 'name').trim();
        const description = str(args, 'description').trim();
        const version = str(args, 'version').trim() || '0.1.0';
        if (!name) return err('"name" is required for create.');
        if (!description) return err('"description" is required for create.');
        if (existsSync(path.join(resolved.dir, 'addon.json'))) {
          return err(`Addon "${id}" already exists — use action "update".`, 'conflict');
        }
        const parsedTools = parseTools(args.tools);
        if (!parsedTools.ok) return err(parsedTools.error);
        const parsedCommands = parseCommands(args.commands);
        if (!parsedCommands.ok) return err(parsedCommands.error);

        const manifest = manifestFor(
          id,
          { name, description, version, author: 'agent', enabled: args.enabled === undefined ? true : bool(args, 'enabled') },
          parsedTools.tools,
          parsedCommands.commands,
        );
        if (!manifest) return err('The generated addon.json did not pass manifest validation.');

        const decision = await gate(ctx, 'create', resolved.dir);
        if (!decision.granted) {
          return err(
            `The user did not approve creating addon "${id}".` +
              (decision.reason ? ` Reason: "${decision.reason}".` : ''),
            'permission_denied',
          );
        }

        const mainCode = str(args, 'code').trim();
        mkdirSync(resolved.dir, { recursive: true });
        writeFileSync(path.join(resolved.dir, 'addon.json'), JSON.stringify(manifest, null, 2), 'utf8');
        writeFileSync(
          path.join(resolved.dir, 'main.ts'),
          mainCode ? `${mainCode}\n` : renderMainModule(id, parsedTools.tools, parsedCommands.commands),
          'utf8',
        );

        const reloaded = await reloadAddon(id);
        const loaded = getAddon(id);
        const wires = wireNames(id, parsedTools.tools);
        return ok(
          [
            `Created addon "${id}" (${resolved.dir}) and reloaded: ${reloaded ? 'ok' : 'failed'}.`,
            wires.length ? `Registered tools: ${wires.join(', ')}.` : '',
            loaded?.loadError ? `LOAD ERROR: ${loaded.loadError}` : '',
          ]
            .filter(Boolean)
            .join('\n'),
        );
      }

      case 'update': {
        const resolved = safeAddonDir(id);
        if ('error' in resolved) return err(resolved.error);
        const existing = readManifest(resolved.dir);
        if (!existing) return err(`Addon "${id}" not found — use action "create".`, 'not_found');

        const parsedTools = args.tools === undefined ? { ok: true as const, tools: [] } : parseTools(args.tools);
        if (!parsedTools.ok) return err(parsedTools.error);
        const parsedCommands = args.commands === undefined ? { ok: true as const, commands: [] } : parseCommands(args.commands);
        if (!parsedCommands.ok) return err(parsedCommands.error);

        const contributed = (existing.contributes ?? {}) as { tools?: Array<{ name: string; readOnly?: boolean }>; commands?: Array<Record<string, unknown>> };
        const previousTools: CustomToolSpec[] = Array.isArray(contributed.tools)
          ? contributed.tools.map((tool) => ({ name: tool.name, description: '', readOnly: tool.readOnly === true }))
          : [];
        const nextTools = args.tools === undefined ? previousTools : parsedTools.tools;
        const nextCommands = args.commands === undefined ? [] : parsedCommands.commands;

        const nextBase = {
          name: str(args, 'name').trim() || String(existing.name ?? id),
          description: str(args, 'description').trim() || String(existing.description ?? ''),
          version: str(args, 'version').trim() || String(existing.version ?? '0.1.0'),
          author: String(existing.author ?? 'agent'),
          enabled: args.enabled === undefined ? existing.enabled !== false : bool(args, 'enabled'),
        };
        const manifest = manifestFor(id, nextBase, nextTools, nextCommands);
        if (!manifest) return err('The updated addon.json did not pass manifest validation.');

        const decision = await gate(ctx, 'update', resolved.dir);
        if (!decision.granted) {
          return err(
            `The user did not approve updating addon "${id}".` +
              (decision.reason ? ` Reason: "${decision.reason}".` : ''),
            'permission_denied',
          );
        }

        writeFileSync(path.join(resolved.dir, 'addon.json'), JSON.stringify(manifest, null, 2), 'utf8');
        const mainCode = str(args, 'code').trim();
        if (mainCode || args.tools !== undefined || args.commands !== undefined) {
          writeFileSync(
            path.join(resolved.dir, 'main.ts'),
            mainCode ? `${mainCode}\n` : renderMainModule(id, nextTools, nextCommands),
            'utf8',
          );
        }

        const reloaded = await reloadAddon(id);
        const loaded = getAddon(id);
        return ok(
          `Updated addon "${id}" and reloaded: ${reloaded ? 'ok' : 'failed'}.` +
            (loaded?.loadError ? `\nLOAD ERROR: ${loaded.loadError}` : ''),
        );
      }

      case 'reload': {
        const resolved = safeAddonDir(id);
        if ('error' in resolved) return err(resolved.error);
        if (!existsSync(path.join(resolved.dir, 'addon.json'))) return err(`Addon "${id}" not found.`, 'not_found');
        const decision = await gate(ctx, 'reload', resolved.dir);
        if (!decision.granted) {
          return err(
            `The user did not approve reloading addon "${id}".` +
              (decision.reason ? ` Reason: "${decision.reason}".` : ''),
            'permission_denied',
          );
        }
        const reloaded = await reloadAddon(id);
        const loaded = getAddon(id);
        return ok(
          `Reloaded addon "${id}": ${reloaded ? 'ok' : 'failed'}.` +
            (loaded?.loadError ? `\nLOAD ERROR: ${loaded.loadError}` : ''),
        );
      }

      case 'remove':
        return err(
          'Removing addons is user-only — the agent cannot delete addons. ' +
            'Ask the user to remove it from the Addon Hub.',
          'user_only',
        );

      default:
        return err('Unknown action. Use create | update | reload | list | read | remove.');
    }
  } catch (error) {
    return err(error instanceof Error ? error.message : 'moriko_customize failed', 'customize_failed');
  }
}

export const morikoCustomizeSpec = defineTool({
  def: {
    wireName: 'agent__moriko_customize',
    description:
      'Create or update a Moriko addon / custom tool through Addon API v2 (addon.json + main.ts exporting activate({ api })). Writes ONLY inside ~/.moriko-studio/addons/<id> (id ^[a-z][a-z0-9-]{1,31}$; traversal refused), validates the manifest, and reloads the addon so new tools (agent__<id>_<tool>) are live immediately. create/update/reload pause for USER APPROVAL. remove is user-only. Provide tools[] with { name, description, inputSchema, readOnly?, execute? } where execute is the JS body of async execute(args).',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['create', 'update', 'reload', 'list', 'read', 'remove'], description: 'Operation.' },
        id: { type: 'string', description: 'Addon id (lowercase, digits, hyphens).' },
        name: { type: 'string', description: 'Display name (create/update).' },
        description: { type: 'string', description: 'Addon description (create/update).' },
        version: { type: 'string', description: 'Semver (default 0.1.0).' },
        enabled: { type: 'boolean', description: 'Manifest enabled flag.' },
        tools: {
          type: 'array',
          description: 'Custom tools to register via api.tool.register().',
          items: {
            type: 'object',
            properties: {
              name: { type: 'string' },
              description: { type: 'string' },
              inputSchema: { type: 'object' },
              readOnly: { type: 'boolean' },
              execute: { type: 'string', description: 'JS body of async execute(args) — must return { ok, isError, text }.' },
            },
            required: ['name', 'description'],
          },
        },
        commands: {
          type: 'array',
          description: 'Slash commands to register via api.command.register().',
          items: {
            type: 'object',
            properties: {
              name: { type: 'string' },
              description: { type: 'string' },
              argumentHint: { type: 'string' },
            },
            required: ['name'],
          },
        },
        code: { type: 'string', description: 'Full main.ts source override (advanced).' },
        file: { type: 'string', description: 'read: file inside the addon folder (default addon.json).' },
      },
      required: ['action'],
    },
  },
  handler: morikoCustomizeTool,
  category: 'orchestration',
});
