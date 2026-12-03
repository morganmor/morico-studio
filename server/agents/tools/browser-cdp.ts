import type { Page } from 'playwright-core';
import type { AgentToolContext, HarnessToolResult } from './shared.js';
import { bool, num, str, truncateOutput } from './shared.js';
import { browserManager } from '../browser/manager.js';

const KEY_COMPUTED_PROPS = new Set([
  'display', 'position', 'top', 'right', 'bottom', 'left', 'z-index',
  'width', 'height', 'min-width', 'max-width', 'min-height', 'max-height',
  'padding', 'padding-top', 'padding-right', 'padding-bottom', 'padding-left',
  'margin', 'margin-top', 'margin-right', 'margin-bottom', 'margin-left',
  'gap', 'row-gap', 'column-gap', 'grid-template-columns', 'grid-template-rows',
  'flex-direction', 'flex-wrap', 'align-items', 'justify-content',
  'font-family', 'font-size', 'font-weight', 'line-height', 'letter-spacing', 'text-align',
  'color', 'background-color', 'background-image', 'border', 'border-radius',
  'box-shadow', 'opacity', 'transform', 'transform-origin', 'filter', 'backdrop-filter',
  'mix-blend-mode', 'clip-path', 'mask-image', 'transition', 'animation',
  'overflow', 'overflow-x', 'overflow-y', 'pointer-events', 'visibility',
]);

export async function resolveBrowserTab(
  args: Record<string, unknown>,
  sid: string | undefined,
): Promise<{ page: Page; tabId: string | undefined }> {
  const requested = str(args, 'tabId').trim();
  const activeBefore = browserManager.getActiveTabId(sid);
  const page = requested ? await browserManager.getTabPage(requested, sid) : await browserManager.getActivePage(sid);
  const tabId = requested || browserManager.getTabIdForPage(page, sid) || activeBefore;
  if ((requested && requested !== activeBefore) || (tabId && activeBefore && tabId !== activeBefore)) {
    await page.bringToFront?.().catch(() => undefined);
  }
  return { page, tabId };
}

export async function resolveBrowserTabPage(args: Record<string, unknown>, sid: string | undefined): Promise<Page> {
  const { page } = await resolveBrowserTab(args, sid);
  return page;
}

function formatMinifiedSnippet(raw: string): string {
  const lines = raw.split(/\r?\n/);
  const longest = lines.reduce((max, line) => Math.max(max, line.length), 0);
  if (longest <= 240) return raw;
  return raw
    .replace(/;(?=[A-Za-z_$}"])/g, ';\n')
    .replace(/\{(?=[A-Za-z_$}"])/g, '{\n  ')
    .replace(/\}(?=[A-Za-z_$}"])/g, '\n}\n');
}

function extractContextWindows(
  source: string,
  lineNumber: number,
  query: string,
  isRegex: boolean,
  caseSensitive: boolean,
  contextChars: number,
  remainingBudget: number,
  contextLines = 6,
): Array<{ col?: number; snippet: string }> {
  const lines = source.split(/\r?\n/);
  const targetLine = lines[Math.max(0, Math.min(lines.length - 1, lineNumber))] ?? '';
  if (targetLine.length > 300) {
    const out: Array<{ col?: number; snippet: string }> = [];
    try {
      const flags = caseSensitive ? 'g' : 'gi';
      const re = isRegex
        ? new RegExp(query, flags)
        : new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), flags);
      let lastMatchEnd = -1;
      let match: RegExpExecArray | null;
      while ((match = re.exec(targetLine)) !== null) {
        const col = match.index;
        const matchLen = Math.max(1, match[0].length);
        if (match[0].length === 0) re.lastIndex += 1;
        if (col < lastMatchEnd) continue;
        const start = Math.max(0, col - contextChars);
        const end = Math.min(targetLine.length, col + matchLen + contextChars);
        lastMatchEnd = col + matchLen;
        out.push({
          col: col + 1,
          snippet: `${start > 0 ? '…' : ''}${targetLine.slice(start, end)}${end < targetLine.length ? '…' : ''}`,
        });
        if (out.length >= remainingBudget) break;
      }
    } catch {
      // fallback below
    }
    if (out.length > 0) return out;
    const end = Math.min(targetLine.length, contextChars * 2);
    return [{ col: 1, snippet: `${targetLine.slice(0, end)}${end < targetLine.length ? '…' : ''}` }];
  }
  const from = Math.max(0, lineNumber - contextLines);
  const to = Math.min(lines.length, lineNumber + contextLines + 3);
  return [{
    snippet: lines
      .slice(from, to)
      .map((line, idx) => `${from + idx + 1}: ${line}`)
      .join('\n'),
  }];
}

export async function browserNetworkLogTool(
  args: Record<string, unknown>,
  ctx: AgentToolContext,
): Promise<HarnessToolResult> {
  const sid = ctx.sessionId;
  try {
    const typeArg = str(args, 'type');
    const types = typeArg
      ? typeArg.split(',').map((entry) => entry.trim()).filter(Boolean)
      : undefined;
    const query = str(args, 'query') || undefined;
    const tabId = str(args, 'tabId') || undefined;
    const limit = num(args, 'limit');
    const clear = bool(args, 'clear');
    const { totalCaptured, entries } = browserManager.getNetworkLog(
      { tabId, types, query, limit, clear },
      sid,
    );
    if (entries.length === 0) {
      return {
        ok: true,
        isError: false,
        text: `No matching network resources (${totalCaptured} total captured in session buffer). Navigate or reload the page to capture network responses.`,
      };
    }
    const lines = entries.map((entry, idx) => {
      const sizeStr = entry.bytes >= 1024 ? `${(entry.bytes / 1024).toFixed(1)}KB` : entry.bytes > 0 ? `${entry.bytes}B` : '-';
      return `${idx + 1}. [${entry.tabId}] ${entry.status} ${entry.resourceType.padEnd(10)} ${sizeStr.padStart(8)} ${entry.mimeType || '-'} ${entry.url}`;
    });
    const header = `Network log: showing ${entries.length} of ${totalCaptured} captured resource(s)${types ? ` [type=${types.join(',')}]` : ''}${query ? ` [query=${query}]` : ''}${clear ? ' (buffer cleared)' : ''}:`;
    return {
      ok: true,
      isError: false,
      text: truncateOutput(`${header}\n${lines.join('\n')}`),
    };
  } catch (error) {
    return {
      ok: false,
      isError: true,
      text: `browser_network_log failed: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

export async function browserSearchScriptsTool(
  args: Record<string, unknown>,
  ctx: AgentToolContext,
): Promise<HarnessToolResult> {
  const sid = ctx.sessionId;
  try {
    const query = str(args, 'query').trim();
    if (!query) {
      return {
        ok: false,
        isError: true,
        errorCode: 'schema_error',
        text: 'browser_search_scripts needs a non-empty "query" string or regex to search across loaded JS bundles.',
      };
    }
    const isRegex = bool(args, 'isRegex');
    const caseSensitive = bool(args, 'caseSensitive');
    const urlFilter = str(args, 'urlFilter').trim().toLowerCase();
    const contextChars = Math.max(1, Math.round(num(args, 'contextChars') ?? 420));
    const maxMatches = Math.max(1, Math.round(num(args, 'maxMatches') ?? 12));
    const contextLines = Math.max(0, Math.round(num(args, 'contextLines') ?? 6));
    const pretty = args.pretty !== false;
    const page = await resolveBrowserTabPage(args, sid);

    const result = await browserManager.withPageCdp(page, async (cdp) => {
      const scripts = new Map<string, { scriptId: string; url: string; length: number }>();
      cdp.on('Debugger.scriptParsed', (raw) => {
        const ev = raw as { scriptId?: string; url?: string; length?: number };
        if (!ev?.scriptId) return;
        const url = ev.url ?? '';
        if (url.startsWith('chrome-extension://') || url.startsWith('devtools://')) return;
        scripts.set(ev.scriptId, { scriptId: ev.scriptId, url: url || '(inline)', length: ev.length ?? 0 });
      });
      await cdp.send('Debugger.enable');
      await new Promise((resolve) => setTimeout(resolve, 80));

      const candidates = [...scripts.values()].filter((script) => {
        if (!urlFilter) return true;
        return script.url.toLowerCase().includes(urlFilter);
      });

      const matches: Array<{ url: string; line: number; col?: number; snippet: string }> = [];
      let searchedCount = 0;
      for (const script of candidates) {
        if (matches.length >= maxMatches) break;
        searchedCount += 1;
        const searchRes = (await cdp
          .send('Debugger.searchInContent', {
            scriptId: script.scriptId,
            query,
            caseSensitive,
            isRegex,
          })
          .catch(() => null)) as { result?: Array<{ lineNumber: number; lineContent: string }> } | null;
        const hits = searchRes?.result ?? [];
        if (hits.length === 0) continue;
        const srcRes = (await cdp
          .send('Debugger.getScriptSource', { scriptId: script.scriptId })
          .catch(() => null)) as { scriptSource?: string } | null;
        const source = srcRes?.scriptSource ?? '';
        for (const hit of hits) {
          if (matches.length >= maxMatches) break;
          const remaining = Math.max(1, maxMatches - matches.length);
          const windows = source
            ? extractContextWindows(source, hit.lineNumber, query, isRegex, caseSensitive, contextChars, remaining, contextLines)
            : [{ snippet: hit.lineContent.slice(0, contextChars * 2) }];
          for (const win of windows) {
            if (matches.length >= maxMatches) break;
            matches.push({
              url: script.url,
              line: hit.lineNumber + 1,
              ...(win.col !== undefined ? { col: win.col } : {}),
              snippet: pretty ? formatMinifiedSnippet(win.snippet) : win.snippet,
            });
          }
        }
      }
      await cdp.send('Debugger.disable').catch(() => undefined);
      return { totalScripts: scripts.size, searchedCount, matches };
    }, sid);

    browserManager.logAction('search_scripts', `"${query.slice(0, 50)}" -> ${result.matches.length} hit(s)`, sid);
    if (result.matches.length === 0) {
      return {
        ok: true,
        isError: false,
        text: `No matches for "${query}" across ${result.searchedCount} searched script(s) (${result.totalScripts} parsed in page).${urlFilter ? ` urlFilter="${urlFilter}".` : ''}`,
      };
    }
    const blocks = result.matches.map(
      (hit, i) => `### [${i + 1}] ${hit.url} (line ${hit.line}${hit.col !== undefined ? `:${hit.col}` : ''})\n\`\`\`js\n${hit.snippet}\n\`\`\``,
    );
    return {
      ok: true,
      isError: false,
      text: truncateOutput(
        `Found ${result.matches.length} match(es) for "${query}" across ${result.searchedCount}/${result.totalScripts} script(s):\n\n${blocks.join('\n\n')}`,
      ),
    };
  } catch (error) {
    return {
      ok: false,
      isError: true,
      text: `browser_search_scripts failed: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

export interface CdpInspectStylesPayload {
  inlineStyles: Record<string, string>;
  matchedRules: Array<{ selector: string; origin: string; stylesheet?: string; properties: Record<string, string> }>;
  customProperties: Record<string, string>;
  computed: Record<string, string>;
  keyframes: Array<{ name: string; stops: Array<{ offset: string; properties: Record<string, string> }> }>;
  animations: Array<{ name: string; playState: string; currentTime: number | null; duration: unknown; easing: unknown }>;
}

export async function inspectElementStylesCdp(
  page: Page,
  target: { selector?: string; x?: number; y?: number },
  sid: string | undefined,
  includeAnimations = true,
  limits?: { maxRules?: number; maxKeyframes?: number; maxAnimations?: number; animationSubtree?: boolean },
): Promise<CdpInspectStylesPayload> {
  const cdpData = await browserManager.withPageCdp(page, async (cdp) => {
    const sheetUrls = new Map<string, string>();
    cdp.on('CSS.styleSheetAdded', (raw) => {
      const ev = raw as { header?: { styleSheetId?: string; sourceURL?: string } };
      if (ev?.header?.styleSheetId && ev.header.sourceURL) {
        sheetUrls.set(ev.header.styleSheetId, ev.header.sourceURL);
      }
    });
    await cdp.send('DOM.enable');
    await cdp.send('CSS.enable');

    let nodeId = 0;
    if (target.selector) {
      const doc = (await cdp.send('DOM.getDocument', { depth: 0 })) as { root?: { nodeId?: number } };
      if (doc?.root?.nodeId) {
        const q = (await cdp.send('DOM.querySelector', {
          nodeId: doc.root.nodeId,
          selector: target.selector,
        })) as { nodeId?: number };
        nodeId = q?.nodeId ?? 0;
      }
    } else if (target.x !== undefined && target.y !== undefined) {
      const loc = (await cdp
        .send('DOM.getNodeForLocation', {
          x: Math.round(target.x),
          y: Math.round(target.y),
          includeUserAgentShadowDOM: false,
          ignorePointerEventsNone: false,
        })
        .catch(() => null)) as { nodeId?: number; backendNodeId?: number } | null;
      if (loc?.nodeId) {
        nodeId = loc.nodeId;
      } else if (loc?.backendNodeId) {
        await cdp.send('DOM.getDocument', { depth: 0 });
        const pushed = (await cdp
          .send('DOM.pushNodesByBackendIdsToFrontend', { backendNodeIds: [loc.backendNodeId] })
          .catch(() => null)) as { nodeIds?: number[] } | null;
        nodeId = pushed?.nodeIds?.[0] ?? 0;
      }
    }

    if (!nodeId) {
      await cdp.send('CSS.disable').catch(() => undefined);
      await cdp.send('DOM.disable').catch(() => undefined);
      return { inlineStyles: {}, matchedRules: [], customProperties: {}, computed: {}, keyframes: [] };
    }

    type CdpProp = { name: string; value: string; disabled?: boolean; implicit?: boolean };
    type CdpRuleMatch = {
      rule: {
        styleSheetId?: string;
        origin?: string;
        selectorList?: { text?: string };
        style?: { cssProperties?: CdpProp[] };
      };
    };
    type CdpKeyframeRule = {
      animationName?: { text?: string };
      keyframes?: Array<{ keyText?: { text?: string }; style?: { cssProperties?: CdpProp[] } }>;
    };

    const matched = (await cdp.send('CSS.getMatchedStylesForNode', { nodeId })) as {
      inlineStyle?: { cssProperties?: CdpProp[] };
      matchedCSSRules?: CdpRuleMatch[];
      inherited?: Array<{ matchedCSSRules?: CdpRuleMatch[] }>;
      cssKeyframesRules?: CdpKeyframeRule[];
    };
    const computedRes = (await cdp.send('CSS.getComputedStyleForNode', { nodeId })) as {
      computedStyle?: Array<{ name: string; value: string }>;
    };

    const collectProps = (list: CdpProp[] | undefined, onlyCustom = false): Record<string, string> => {
      const out: Record<string, string> = {};
      for (const prop of list ?? []) {
        if (prop.disabled || prop.implicit || !prop.name || !prop.value) continue;
        if (onlyCustom && !prop.name.startsWith('--')) continue;
        out[prop.name] = prop.value.trim();
      }
      return out;
    };

    const inlineStyles = collectProps(matched.inlineStyle?.cssProperties);
    const customProperties: Record<string, string> = {};
    const matchedRules: CdpInspectStylesPayload['matchedRules'] = [];

    for (const entry of matched.matchedCSSRules ?? []) {
      const origin = entry.rule?.origin ?? 'regular';
      if (origin === 'user-agent') continue;
      const props = collectProps(entry.rule?.style?.cssProperties);
      if (Object.keys(props).length === 0) continue;
      for (const [k, v] of Object.entries(props)) {
        if (k.startsWith('--')) customProperties[k] = v;
      }
      const sheet = entry.rule?.styleSheetId ? sheetUrls.get(entry.rule.styleSheetId) : undefined;
      matchedRules.push({
        selector: entry.rule?.selectorList?.text ?? '(unknown)',
        origin,
        ...(sheet ? { stylesheet: sheet } : {}),
        properties: props,
      });
    }

    for (const anc of matched.inherited ?? []) {
      for (const entry of anc.matchedCSSRules ?? []) {
        if (entry.rule?.origin === 'user-agent') continue;
        const vars = collectProps(entry.rule?.style?.cssProperties, true);
        for (const [k, v] of Object.entries(vars)) {
          if (!(k in customProperties)) customProperties[k] = v;
        }
      }
    }

    const computed: Record<string, string> = {};
    for (const pair of computedRes.computedStyle ?? []) {
      if (!pair.name || !pair.value) continue;
      const trimmed = pair.value.trim();
      if (pair.name.startsWith('--')) {
        customProperties[pair.name] = trimmed;
        continue;
      }
      if (KEY_COMPUTED_PROPS.has(pair.name)) {
        computed[pair.name] = trimmed;
      }
    }

    const rawKeyframes = matched.cssKeyframesRules ?? [];
    const limitedKeyframes = limits?.maxKeyframes && limits.maxKeyframes > 0
      ? rawKeyframes.slice(0, Math.round(limits.maxKeyframes))
      : rawKeyframes;
    const keyframes: CdpInspectStylesPayload['keyframes'] = limitedKeyframes.map((kf) => ({
      name: kf.animationName?.text ?? '(unnamed)',
      stops: (kf.keyframes ?? []).map((stop) => ({
        offset: stop.keyText?.text ?? '',
        properties: collectProps(stop.style?.cssProperties),
      })),
    }));
    const finalRules = limits?.maxRules && limits.maxRules > 0
      ? matchedRules.slice(0, Math.round(limits.maxRules))
      : matchedRules;

    await cdp.send('CSS.disable').catch(() => undefined);
    await cdp.send('DOM.disable').catch(() => undefined);
    return {
      inlineStyles,
      matchedRules: finalRules,
      customProperties,
      computed,
      keyframes,
    };
  }, sid);

  let animations: CdpInspectStylesPayload['animations'] = [];
  if (includeAnimations) {
    animations = (await page
      .evaluate(
        `((sel, x, y, maxAnims, subtree) => {
          const el = sel ? document.querySelector(sel) : (x !== null && y !== null ? document.elementFromPoint(x, y) : null);
          if (!el || typeof el.getAnimations !== 'function') return [];
          const list = el.getAnimations({ subtree: Boolean(subtree) });
          const sliced = maxAnims && maxAnims > 0 ? list.slice(0, maxAnims) : list;
          return sliced.map((a) => {
            const timing = a.effect && typeof a.effect.getTiming === 'function' ? a.effect.getTiming() : {};
            return {
              name: a.animationName || a.id || '(waapi)',
              playState: a.playState,
              currentTime: typeof a.currentTime === 'number' ? Math.round(a.currentTime) : null,
              duration: timing.duration ?? null,
              easing: timing.easing ?? null,
            };
          });
        })(${JSON.stringify(target.selector ?? null)}, ${target.x !== undefined ? Number(target.x) : 'null'}, ${target.y !== undefined ? Number(target.y) : 'null'}, ${limits?.maxAnimations && limits.maxAnimations > 0 ? Math.round(limits.maxAnimations) : 'null'}, ${JSON.stringify(Boolean(limits?.animationSubtree))})`,
      )
      .catch(() => [])) as CdpInspectStylesPayload['animations'];
  }

  return { ...cdpData, animations };
}
