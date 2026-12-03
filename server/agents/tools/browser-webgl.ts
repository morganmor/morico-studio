import type { Page } from 'playwright-core';
import type { AgentToolContext, HarnessToolResult } from './shared.js';
import { bool, num, str, truncateOutput } from './shared.js';
import { browserManager } from '../browser/manager.js';
import { resolveBrowserTabPage } from './browser-cdp.js';

const hookedPages = new WeakSet<Page>();

/**
 * Page-scoped WebGL/WebGL2 inspector.
 *
 * The interceptor wraps the live prototypes, so a context that was created
 * before this tool ran is still discovered: rAF draw calls keep hitting
 * `WebGLRenderingContext.prototype` / `WebGL2RenderingContext.prototype`, and
 * `HTMLCanvasElement.prototype.getContext` returns the existing context for an
 * already-initialised canvas. No reload is required for a live scene.
 *
 * Shader source, uniforms, attributes and program state are read back from the
 * GPU driver with `getAttachedShaders` / `getShaderSource` / `getUniform`, so
 * even shaders compiled before injection are recoverable.
 */
export const WEBGL_CAPTURE_INIT_SCRIPT = `(() => {
  if (window.__MORIKO_WEBGL_HOOKED__) {
    try { if (window.__MORIKO_WEBGL_SCAN__) window.__MORIKO_WEBGL_SCAN__(); } catch (e) {}
    return;
  }
  window.__MORIKO_WEBGL_HOOKED__ = true;

  const getLim = (key, fallback) => {
    const cfg = window.__MORIKO_WEBGL_LIMITS__;
    if (cfg && typeof cfg[key] === 'number') return cfg[key] <= 0 ? Number.POSITIVE_INFINITY : cfg[key];
    return fallback;
  };
  const MAX_CONTEXTS = Number.POSITIVE_INFINITY;
  const MAX_SHADERS = Number.POSITIVE_INFINITY;
  const MAX_PROGRAMS = Number.POSITIVE_INFINITY;
  const MAX_BUFFERS = Number.POSITIVE_INFINITY;
  const MAX_SHADER_CHARS = Number.POSITIVE_INFINITY;
  const MAX_UNIFORM_ITEMS = 256;
  const MAX_SAMPLE_FLOATS = 256;

  const store = {
    contexts: [],
    shaders: [],
    programs: [],
    uniforms: [],
    buffers: [],
    drawStats: {
      drawArrays: 0,
      drawElements: 0,
      drawRangeElements: 0,
      drawArraysInstanced: 0,
      drawElementsInstanced: 0,
      maxCount: 0,
      maxInstances: 0,
    },
    frames: 0,
    drawCalls: 0,
    rafFrames: 0,
    lastDrawAt: 0,
    scannedAt: 0,
    capturedAt: 0,
  };
  window.__MORIKO_WEBGL__ = store;

  const ctxMeta = new WeakMap();
  const ctxById = new Map();
  const shaderMeta = new WeakMap();
  const programMeta = new WeakMap();
  const programById = new Map();
  const bufferMeta = new WeakMap();
  const shaderByKey = new Map();
  let nextCtxId = 1;
  let nextShaderId = 1;
  let nextProgramId = 1;
  let nextBufferId = 1;

  const round = (n) => Math.round(n * 10000) / 10000;

  const GL_TYPE_NAMES = [
    'FLOAT', 'FLOAT_VEC2', 'FLOAT_VEC3', 'FLOAT_VEC4',
    'INT', 'INT_VEC2', 'INT_VEC3', 'INT_VEC4',
    'BOOL', 'BOOL_VEC2', 'BOOL_VEC3', 'BOOL_VEC4',
    'FLOAT_MAT2', 'FLOAT_MAT3', 'FLOAT_MAT4',
    'SAMPLER_2D', 'SAMPLER_CUBE', 'SAMPLER_3D',
    'SAMPLER_2D_SHADOW', 'SAMPLER_2D_ARRAY', 'SAMPLER_2D_ARRAY_SHADOW',
    'SAMPLER_CUBE_SHADOW', 'INT_SAMPLER_2D', 'INT_SAMPLER_3D',
    'INT_SAMPLER_CUBE', 'INT_SAMPLER_2D_ARRAY', 'UNSIGNED_INT_SAMPLER_2D',
    'UNSIGNED_INT_SAMPLER_3D', 'UNSIGNED_INT_SAMPLER_CUBE',
    'UNSIGNED_INT_SAMPLER_2D_ARRAY', 'UNSIGNED_INT',
  ];

  const typeName = (gl, type) => {
    for (let i = 0; i < GL_TYPE_NAMES.length; i += 1) {
      const name = GL_TYPE_NAMES[i];
      if (gl[name] === type) return name;
    }
    return String(type);
  };

  const serializeValue = (value) => {
    if (value === null || value === undefined) return value;
    if (typeof value === 'number') return round(value);
    if (typeof value === 'boolean' || typeof value === 'string') return value;
    if (ArrayBuffer.isView(value) || Array.isArray(value)) {
      const out = [];
      const len = Math.min(value.length, getLim('maxUniformItems', MAX_UNIFORM_ITEMS));
      for (let i = 0; i < len; i += 1) {
        const n = value[i];
        out.push(typeof n === 'number' ? round(n) : n);
      }
      return out;
    }
    return String(value);
  };

  const registerContext = (gl, kindHint) => {
    if (!gl) return null;
    const known = ctxMeta.get(gl);
    if (known) return known;
    if (store.contexts.length >= MAX_CONTEXTS) return null;
    let isWebgl2 = kindHint === 'webgl2';
    try {
      if (!isWebgl2 && typeof WebGL2RenderingContext !== 'undefined' && gl instanceof WebGL2RenderingContext) isWebgl2 = true;
    } catch (e) {}
    const canvas = gl.canvas || null;
    let attrs = null;
    try { attrs = gl.getContextAttributes ? gl.getContextAttributes() : null; } catch (e) {}
    let vendor = '';
    let renderer = '';
    try {
      const ext = gl.getExtension('WEBGL_debug_renderer_info');
      if (ext) {
        vendor = String(gl.getParameter(ext.UNMASKED_VENDOR_WEBGL) || '');
        renderer = String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) || '');
      }
    } catch (e) {}
    const rec = {
      id: nextCtxId++,
      kind: isWebgl2 ? 'webgl2' : 'webgl',
      width: canvas ? canvas.width || 0 : 0,
      height: canvas ? canvas.height || 0 : 0,
      canvasClientWidth: canvas ? canvas.clientWidth || 0 : 0,
      canvasClientHeight: canvas ? canvas.clientHeight || 0 : 0,
      canvasId: canvas && canvas.id ? canvas.id : '',
      canvasClass: canvas && typeof canvas.className === 'string' ? canvas.className.slice(0, 120) : '',
      contextAttributes: attrs,
      vendor,
      renderer,
      version: (() => { try { return String(gl.getParameter(gl.VERSION) || ''); } catch (e) { return ''; } })(),
    };
    ctxMeta.set(gl, rec);
    ctxById.set(rec.id, { gl, rec });
    store.contexts.push(rec);
    return rec;
  };

  const registerProgram = (gl, program) => {
    if (!program) return null;
    const known = programMeta.get(program);
    if (known) {
      known.lastSeen = Date.now();
      return known;
    }
    const ctx = registerContext(gl);
    if (!ctx) return null;
    if (programById.size >= MAX_PROGRAMS) return null;
    const meta = { id: nextProgramId++, contextId: ctx.id, gl, program, lastSeen: Date.now() };
    programMeta.set(program, meta);
    programById.set(meta.id, meta);
    return meta;
  };

  const registerBuffer = (gl, buffer, target) => {
    if (!buffer) return null;
    const known = bufferMeta.get(buffer);
    if (known) return known;
    const ctx = registerContext(gl);
    if (!ctx) return null;
    if (store.buffers.length >= MAX_BUFFERS) return null;
    const meta = {
      id: nextBufferId++,
      contextId: ctx.id,
      target: target === gl.ELEMENT_ARRAY_BUFFER ? 'ELEMENT_ARRAY_BUFFER' : 'ARRAY_BUFFER',
      byteLength: 0,
      usage: 'UNKNOWN',
    };
    bufferMeta.set(buffer, meta);
    store.buffers.push(meta);
    return meta;
  };

  const readUniforms = (gl, program) => {
    const out = [];
    let count = 0;
    try { count = gl.getProgramParameter(program, gl.ACTIVE_UNIFORMS) || 0; } catch (e) { return out; }
    const limit = Math.min(count, getLim('maxUniforms', Number.POSITIVE_INFINITY));
    for (let i = 0; i < limit; i += 1) {
      try {
        const info = gl.getActiveUniform(program, i);
        if (!info) continue;
        let value = null;
        try {
          const loc = gl.getUniformLocation(program, info.name);
          if (loc !== null) value = serializeValue(gl.getUniform(program, loc));
        } catch (e) {}
        out.push({ name: info.name, type: typeName(gl, info.type), size: info.size, value });
      } catch (e) {}
    }
    return out;
  };

  const readAttributes = (gl, program) => {
    const out = [];
    let count = 0;
    try { count = gl.getProgramParameter(program, gl.ACTIVE_ATTRIBUTES) || 0; } catch (e) { return out; }
    const limit = Math.min(count, getLim('maxAttributes', Number.POSITIVE_INFINITY));
    for (let i = 0; i < limit; i += 1) {
      try {
        const info = gl.getActiveAttrib(program, i);
        if (!info) continue;
        let location = -1;
        try { location = gl.getAttribLocation(program, info.name); } catch (e) {}
        out.push({ name: info.name, type: typeName(gl, info.type), size: info.size, location });
      } catch (e) {}
    }
    return out;
  };

  const readProgram = (meta) => {
    const gl = meta.gl;
    const program = meta.program;
    let vertexShaderId = null;
    let fragmentShaderId = null;
    try {
      const attached = gl.getAttachedShaders(program) || [];
      for (let i = 0; i < attached.length; i += 1) {
        const shader = attached[i];
        let source = '';
        try {
          const rawSrc = String(gl.getShaderSource(shader) || '');
          const cap = getLim('maxShaderChars', MAX_SHADER_CHARS);
          source = Number.isFinite(cap) ? rawSrc.slice(0, cap) : rawSrc;
        } catch (e) {}
        let type = 'UNKNOWN';
        try {
          const t = gl.getShaderParameter(shader, gl.SHADER_TYPE);
          type = t === gl.VERTEX_SHADER ? 'VERTEX_SHADER' : t === gl.FRAGMENT_SHADER ? 'FRAGMENT_SHADER' : String(t);
        } catch (e) {}
        const key = type + ':' + source;
        let canonical = shaderByKey.get(key);
        if (!canonical && store.shaders.length < MAX_SHADERS) {
          const shaderMetaEntry = shaderMeta.get(shader);
          canonical = {
            id: shaderMetaEntry ? shaderMetaEntry.id : nextShaderId++,
            contextId: meta.contextId,
            type,
            source,
            chars: source.length,
          };
          shaderByKey.set(key, canonical);
          store.shaders.push(canonical);
        }
        const sid = canonical ? canonical.id : 0;
        if (type === 'VERTEX_SHADER') vertexShaderId = sid;
        else if (type === 'FRAGMENT_SHADER') fragmentShaderId = sid;
      }
    } catch (e) {}
    let linked = null;
    try { linked = Boolean(gl.getProgramParameter(program, gl.LINK_STATUS)); } catch (e) {}
    return {
      id: meta.id,
      contextId: meta.contextId,
      linked,
      vertexShaderId,
      fragmentShaderId,
      uniforms: readUniforms(gl, program),
      attributes: readAttributes(gl, program),
    };
  };

  const refreshContext = (entry) => {
    const gl = entry.gl;
    const rec = entry.rec;
    const canvas = gl.canvas || null;
    if (canvas) {
      rec.width = canvas.width || 0;
      rec.height = canvas.height || 0;
      rec.canvasClientWidth = canvas.clientWidth || 0;
      rec.canvasClientHeight = canvas.clientHeight || 0;
    }
  };

  const scanExisting = () => {
    let canvases = [];
    try { canvases = Array.prototype.slice.call(document.querySelectorAll('canvas')); } catch (e) {}
    for (let i = 0; i < canvases.length; i += 1) {
      const canvas = canvases[i];
      const types = ['webgl2', 'webgl', 'experimental-webgl'];
      for (let k = 0; k < types.length; k += 1) {
        let gl = null;
        try { gl = canvas.getContext(types[k]); } catch (e) {}
        if (gl) {
          registerContext(gl, types[k] === 'webgl2' ? 'webgl2' : 'webgl');
          break;
        }
      }
    }
    Array.from(ctxById.values()).forEach((entry) => {
      try {
        const current = entry.gl.getParameter(entry.gl.CURRENT_PROGRAM);
        if (current) registerProgram(entry.gl, current);
      } catch (e) {}
    });
    store.scannedAt = Date.now();
  };

  const introspectAll = () => {
    scanExisting();
    Array.from(ctxById.values()).forEach(refreshContext);
    const programs = [];
    Array.from(programById.values()).forEach((meta) => {
      try { programs.push(readProgram(meta)); } catch (e) {}
    });
    store.programs = programs;
    const uniforms = [];
    for (let i = 0; i < programs.length; i += 1) {
      const program = programs[i];
      for (let k = 0; k < program.uniforms.length; k += 1) {
        const uniform = program.uniforms[k];
        uniforms.push({ programId: program.id, name: uniform.name, type: uniform.type, size: uniform.size, value: uniform.value });
      }
    }
    store.uniforms = uniforms;
    store.capturedAt = Date.now();
    return store;
  };

  window.__MORIKO_WEBGL_SCAN__ = scanExisting;
  window.__MORIKO_WEBGL_SNAPSHOT__ = introspectAll;

  const wrapCapture = (proto, name) => {
    const orig = proto[name];
    if (!orig) return;
    proto[name] = function() {
      try { registerContext(this); } catch (e) {}
      return orig.apply(this, arguments);
    };
  };

  const wrapDraw = (proto, name, countIdx, instIdx) => {
    const orig = proto[name];
    if (!orig) return;
    proto[name] = function() {
      try {
        registerContext(this);
        store.drawStats[name] = (store.drawStats[name] || 0) + 1;
        const count = Number(arguments[countIdx] || 0);
        if (count > store.drawStats.maxCount) store.drawStats.maxCount = count;
        if (instIdx >= 0) {
          const instances = Number(arguments[instIdx] || 0);
          if (instances > store.drawStats.maxInstances) store.drawStats.maxInstances = instances;
        }
        store.drawCalls += 1;
        store.frames += 1;
        store.lastDrawAt = Date.now();
        const current = this.getParameter(this.CURRENT_PROGRAM);
        if (current) registerProgram(this, current);
      } catch (e) {}
      return orig.apply(this, arguments);
    };
  };

  const patchProto = (proto) => {
    if (!proto || proto.__morikoPatched) return;
    proto.__morikoPatched = true;

    const origUseProgram = proto.useProgram;
    if (origUseProgram) {
      proto.useProgram = function(program) {
        try {
          registerContext(this);
          if (program) registerProgram(this, program);
        } catch (e) {}
        return origUseProgram.apply(this, arguments);
      };
    }

    const origShaderSource = proto.shaderSource;
    if (origShaderSource) {
      proto.shaderSource = function(shader, source) {
        try {
          const ctx = registerContext(this);
          if (ctx && shader) {
            const raw = String(source || '');
            let type = 'UNKNOWN';
            try {
              const t = this.getShaderParameter(shader, this.SHADER_TYPE);
              type = t === this.VERTEX_SHADER ? 'VERTEX_SHADER' : t === this.FRAGMENT_SHADER ? 'FRAGMENT_SHADER' : String(t);
            } catch (e) {}
            const key = type + ':' + raw;
            let canonical = shaderByKey.get(key);
            if (!canonical && store.shaders.length < MAX_SHADERS) {
              canonical = { id: nextShaderId++, contextId: ctx.id, type, source: raw.slice(0, MAX_SHADER_CHARS), chars: raw.length, ...(raw.length > MAX_SHADER_CHARS ? { truncated: true } : {}) };
              shaderByKey.set(key, canonical);
              store.shaders.push(canonical);
            }
            if (canonical) shaderMeta.set(shader, canonical);
          }
        } catch (e) {}
        return origShaderSource.apply(this, arguments);
      };
    }

    wrapCapture(proto, 'compileShader');

    const origAttachShader = proto.attachShader;
    if (origAttachShader) {
      proto.attachShader = function(program, shader) {
        try {
          registerContext(this);
          if (program) registerProgram(this, program);
        } catch (e) {}
        return origAttachShader.apply(this, arguments);
      };
    }

    const origLinkProgram = proto.linkProgram;
    if (origLinkProgram) {
      proto.linkProgram = function(program) {
        const res = origLinkProgram.apply(this, arguments);
        try {
          registerContext(this);
          if (program) registerProgram(this, program);
        } catch (e) {}
        return res;
      };
    }
    wrapCapture(proto, 'uniform1f');
    wrapCapture(proto, 'uniform2f');
    wrapCapture(proto, 'uniform3f');
    wrapCapture(proto, 'uniform4f');
    wrapCapture(proto, 'uniform1i');
    wrapCapture(proto, 'uniform2i');
    wrapCapture(proto, 'uniform3i');
    wrapCapture(proto, 'uniform4i');
    wrapCapture(proto, 'uniform1fv');
    wrapCapture(proto, 'uniform2fv');
    wrapCapture(proto, 'uniform3fv');
    wrapCapture(proto, 'uniform4fv');
    wrapCapture(proto, 'uniformMatrix2fv');
    wrapCapture(proto, 'uniformMatrix3fv');
    wrapCapture(proto, 'uniformMatrix4fv');

    const origBindBuffer = proto.bindBuffer;
    if (origBindBuffer) {
      proto.bindBuffer = function(target, buffer) {
        try {
          registerContext(this);
          if (buffer) {
            const meta = registerBuffer(this, buffer, target);
            if (meta) {
              try {
                const size = this.getBufferParameter(target, this.BUFFER_SIZE);
                if (typeof size === 'number' && size > 0) meta.byteLength = size;
              } catch (e) {}
            }
          }
        } catch (e) {}
        return origBindBuffer.apply(this, arguments);
      };
    }

    const origBufferData = proto.bufferData;
    if (origBufferData) {
      proto.bufferData = function(target, srcData, usage) {
        try {
          registerContext(this);
          const bound = target === this.ELEMENT_ARRAY_BUFFER
            ? this.getParameter(this.ELEMENT_ARRAY_BUFFER_BINDING)
            : this.getParameter(this.ARRAY_BUFFER_BINDING);
          const meta = bound ? registerBuffer(this, bound, target) : null;
          if (meta) {
            if (typeof srcData === 'number') meta.byteLength = srcData;
            else if (srcData && typeof srcData.byteLength === 'number') meta.byteLength = srcData.byteLength;
            meta.usage = usage === this.STATIC_DRAW ? 'STATIC_DRAW' : usage === this.DYNAMIC_DRAW ? 'DYNAMIC_DRAW' : String(usage);
            if (!meta.sampleFloats && srcData instanceof Float32Array && srcData.length > 0) {
              const n = Math.min(srcData.length, getLim('maxSampleFloats', MAX_SAMPLE_FLOATS));
              const sample = [];
              for (let i = 0; i < n; i += 1) sample.push(round(srcData[i]));
              meta.sampleFloats = sample;
            }
          }
        } catch (e) {}
        return origBufferData.apply(this, arguments);
      };
    }

    wrapDraw(proto, 'drawArrays', 2, -1);
    wrapDraw(proto, 'drawElements', 1, -1);
    wrapDraw(proto, 'drawRangeElements', 3, -1);
    wrapDraw(proto, 'drawArraysInstanced', 2, 3);
    wrapDraw(proto, 'drawElementsInstanced', 1, 4);
  };

  const wrapGetContext = (proto) => {
    if (!proto || proto.__morikoGetContextPatched) return;
    proto.__morikoGetContextPatched = true;
    const orig = proto.getContext;
    if (!orig) return;
    proto.getContext = function(type) {
      const ctx = orig.apply(this, arguments);
      try {
        if (ctx && (type === 'webgl2' || type === 'webgl' || type === 'experimental-webgl')) {
          registerContext(ctx, type === 'webgl2' ? 'webgl2' : 'webgl');
        }
      } catch (e) {}
      return ctx;
    };
  };

  if (typeof WebGLRenderingContext !== 'undefined') patchProto(WebGLRenderingContext.prototype);
  if (typeof WebGL2RenderingContext !== 'undefined') patchProto(WebGL2RenderingContext.prototype);
  if (typeof HTMLCanvasElement !== 'undefined') wrapGetContext(HTMLCanvasElement.prototype);
  if (typeof OffscreenCanvas !== 'undefined') wrapGetContext(OffscreenCanvas.prototype);

  scanExisting();
})();`;

export async function enableWebglCaptureOnPage(page: Page): Promise<void> {
  if (!hookedPages.has(page)) {
    await page.addInitScript(WEBGL_CAPTURE_INIT_SCRIPT);
    hookedPages.add(page);
  }
  // Install immediately in the live document as well: addInitScript only fires
  // on the next navigation. This is what makes an already-running scene
  // inspectable without a reload.
  await page.evaluate(WEBGL_CAPTURE_INIT_SCRIPT).catch(() => undefined);
}

interface WebglSnapshot {
  contexts: Array<{
    id: number;
    kind: string;
    width: number;
    height: number;
    canvasId: string;
    canvasClass: string;
    canvasClientWidth: number;
    canvasClientHeight: number;
    contextAttributes: Record<string, unknown> | null;
    vendor: string;
    renderer: string;
    version: string;
  }>;
  shaders: Array<{ id: number; contextId: number; type: string; source: string; chars: number; truncated?: boolean }>;
  programs: Array<{
    id: number;
    contextId: number;
    linked: boolean | null;
    vertexShaderId: number | null;
    fragmentShaderId: number | null;
    uniforms: Array<{ name: string; type: string; size: number; value: unknown }>;
    attributes: Array<{ name: string; type: string; size: number; location: number }>;
  }>;
  uniforms: Array<{ programId: number; name: string; type: string; size: number; value: unknown }>;
  buffers: Array<{ id: number; contextId: number; target: string; byteLength: number; usage: string; sampleFloats?: number[] }>;
  drawStats: Record<string, number>;
  frames: number;
  drawCalls?: number;
  lastDrawAt: number;
  capturedAt: number;
}

function drawTotal(snapshot: WebglSnapshot | null): number {
  if (!snapshot) return 0;
  return ['drawArrays', 'drawElements', 'drawRangeElements', 'drawArraysInstanced', 'drawElementsInstanced']
    .reduce((sum, key) => sum + (Number(snapshot.drawStats?.[key]) || 0), 0);
}

async function readSnapshot(page: Page): Promise<WebglSnapshot | null> {
  return (await page.evaluate(
    'window.__MORIKO_WEBGL_SNAPSHOT__ ? window.__MORIKO_WEBGL_SNAPSHOT__() : null',
  )) as WebglSnapshot | null;
}

export async function browserInspectWebglTool(
  args: Record<string, unknown>,
  ctx: AgentToolContext,
): Promise<HarnessToolResult> {
  const sid = ctx.sessionId;
  try {
    const page = await resolveBrowserTabPage(args, sid);
    const includeShaderSource = args.includeShaderSource !== false;
    const includeBuffers = args.includeBuffers !== false;
    const shaderFilter = str(args, 'shaderFilter').trim().toLowerCase();
    const settleMs = Math.max(0, Math.round(num(args, 'settleMs') ?? 1500));
    const explicitReload = args.reload !== undefined ? bool(args, 'reload') : undefined;
    const webglLimits = {
      ...(num(args, 'maxShaders') !== undefined ? { maxShaders: Math.round(num(args, 'maxShaders')!) } : {}),
      ...(num(args, 'maxPrograms') !== undefined ? { maxPrograms: Math.round(num(args, 'maxPrograms')!) } : {}),
      ...(num(args, 'maxBuffers') !== undefined ? { maxBuffers: Math.round(num(args, 'maxBuffers')!) } : {}),
      ...(num(args, 'maxShaderChars') !== undefined ? { maxShaderChars: Math.round(num(args, 'maxShaderChars')!) } : {}),
      ...(num(args, 'maxUniformItems') !== undefined ? { maxUniformItems: Math.round(num(args, 'maxUniformItems')!) } : {}),
      ...(num(args, 'maxSampleFloats') !== undefined ? { maxSampleFloats: Math.round(num(args, 'maxSampleFloats')!) } : {}),
    };
    if (Object.keys(webglLimits).length > 0) {
      await page.evaluate(`window.__MORIKO_WEBGL_LIMITS__ = Object.assign(window.__MORIKO_WEBGL_LIMITS__ || {}, ${JSON.stringify(webglLimits)});`).catch(() => undefined);
    }

    // Live install first: no navigation, no reload.
    await enableWebglCaptureOnPage(page);

    const hasCanvas = Boolean(await page.evaluate('Boolean(document.querySelector("canvas"))').catch(() => false));
    let reloaded = false;

    // Reload only when the user explicitly asks, or when the document has no
    // canvas at all (nothing live to inspect). A canvas that is already
    // rendering is never disturbed.
    if (explicitReload === true || (!hasCanvas && explicitReload !== false)) {
      await page.reload({ waitUntil: 'domcontentloaded', timeout: 30_000 });
      reloaded = true;
    }

    let snapshot = await readSnapshot(page);
    const deadline = Date.now() + Math.max(settleMs, 600);
    while (Date.now() <= deadline) {
      snapshot = await readSnapshot(page);
      if (snapshot && snapshot.contexts.length > 0 && drawTotal(snapshot) > 0) break;
      await page.waitForTimeout(100);
    }

    if (!snapshot) {
      return {
        ok: true,
        isError: false,
        text: 'WebGL interceptor installed on this tab, but the page exposed no WebGL state yet. Navigate to a page with a live <canvas> or pass browser_inspect_webgl({ reload: true }).',
      };
    }

    const maxShadersArg = num(args, 'maxShaders');
    const maxProgramsArg = num(args, 'maxPrograms');
    const maxBuffersArg = num(args, 'maxBuffers');
    const maxShaderCharsArg = num(args, 'maxShaderChars');
    let filteredShaders = snapshot.shaders
      .filter((sh) => !shaderFilter || sh.source.toLowerCase().includes(shaderFilter))
      .map((sh) => {
        if (!includeShaderSource) return { id: sh.id, contextId: sh.contextId, type: sh.type, chars: sh.chars };
        if (maxShaderCharsArg !== undefined && maxShaderCharsArg > 0 && sh.source.length > maxShaderCharsArg) {
          return { ...sh, source: sh.source.slice(0, Math.round(maxShaderCharsArg)), truncated: true };
        }
        return sh;
      });
    if (maxShadersArg !== undefined && maxShadersArg > 0) filteredShaders = filteredShaders.slice(0, Math.round(maxShadersArg));
    const programsOut = maxProgramsArg !== undefined && maxProgramsArg > 0 ? snapshot.programs.slice(0, Math.round(maxProgramsArg)) : snapshot.programs;
    const buffersOut = maxBuffersArg !== undefined && maxBuffersArg > 0 ? snapshot.buffers.slice(0, Math.round(maxBuffersArg)) : snapshot.buffers;

    const payload = {
      url: page.url(),
      reloaded,
      contexts: snapshot.contexts,
      drawStats: snapshot.drawStats,
      frames: snapshot.frames,
      drawCalls: snapshot.drawCalls ?? snapshot.frames,
      lastDrawAt: snapshot.lastDrawAt,
      programs: programsOut,
      uniforms: snapshot.uniforms,
      shaders: filteredShaders,
      ...(includeBuffers ? { buffers: buffersOut } : { bufferCount: snapshot.buffers.length }),
    };

    browserManager.logAction(
      'inspect_webgl',
      `${snapshot.contexts.length} ctx, ${snapshot.programs.length} programs, ${snapshot.shaders.length} shaders, ${snapshot.uniforms.length} uniforms${reloaded ? ' (reloaded)' : ''}`,
      sid,
    );
    return {
      ok: true,
      isError: false,
      text: truncateOutput(JSON.stringify(payload, null, 2)),
    };
  } catch (error) {
    return {
      ok: false,
      isError: true,
      text: `browser_inspect_webgl failed: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

export interface DiscoveredMediaAsset {
  src: string;
  source: 'img' | 'noscript' | 'picture' | 'video-poster' | 'css-bg';
  naturalWidth: number;
  layoutWidth: number;
}

export async function discoverPageMediaAssets(
  page: Page,
  limit: number,
  includeHidden = true,
): Promise<{ pageUrl: string; assets: DiscoveredMediaAsset[] }> {
  return (await page.evaluate(
    `((maxItems, includeHidden) => {
      const seen = new Set();
      const out = [];
      const add = (rawSrc, source, naturalWidth, layoutWidth) => {
        if (!rawSrc || (maxItems > 0 && out.length >= maxItems)) return;
        const src = String(rawSrc).trim().slice(0, 2000);
        if (!src || seen.has(src)) return;
        seen.add(src);
        out.push({ src, source, naturalWidth, layoutWidth });
      };
      const firstFromSrcset = (srcset) => {
        if (!srcset) return '';
        const entries = String(srcset).split(',').map((s) => s.trim()).filter(Boolean);
        if (!entries.length) return '';
        return entries[entries.length - 1].split(/\\s+/)[0] || '';
      };

      for (const img of document.querySelectorAll('img')) {
        const src = img.currentSrc || img.src || firstFromSrcset(img.srcset);
        add(src, 'img', img.naturalWidth || 0, Math.round(img.getBoundingClientRect().width));
      }

      if (includeHidden) {
        for (const ns of document.querySelectorAll('noscript')) {
          try {
            const doc = new DOMParser().parseFromString(ns.textContent || ns.innerHTML || '', 'text/html');
            for (const img of doc.querySelectorAll('img')) {
              add(img.getAttribute('src') || firstFromSrcset(img.getAttribute('srcset')), 'noscript', 0, 0);
            }
            for (const srcEl of doc.querySelectorAll('source')) {
              add(firstFromSrcset(srcEl.getAttribute('srcset')) || srcEl.getAttribute('src'), 'noscript', 0, 0);
            }
          } catch {}
        }
        for (const srcEl of document.querySelectorAll('picture source')) {
          add(firstFromSrcset(srcEl.getAttribute('srcset')) || srcEl.getAttribute('src'), 'picture', 0, 0);
        }
        for (const vid of document.querySelectorAll('video[poster]')) {
          add(vid.getAttribute('poster'), 'video-poster', 0, Math.round(vid.getBoundingClientRect().width));
        }
        const bgNodes = document.querySelectorAll('div,section,header,figure,article,main,span,a');
        for (const el of bgNodes) {
          if (maxItems > 0 && out.length >= maxItems) break;
          const bg = getComputedStyle(el).backgroundImage;
          if (!bg || bg === 'none' || !bg.includes('url(')) continue;
          const m = /url\\(["']?([^"')]+)["']?\\)/.exec(bg);
          if (m && m[1]) add(m[1], 'css-bg', 0, Math.round(el.getBoundingClientRect().width));
        }
      }
      return { pageUrl: location.href, assets: out };
    })(${limit > 0 ? Math.round(limit) : 0}, ${JSON.stringify(includeHidden)})`,
  )) as { pageUrl: string; assets: DiscoveredMediaAsset[] };
}

export interface PointCloudSample {
  width: number;
  height: number;
  totalBrightPixels: number;
  count: number;
  /** Each tuple is [nx (-0.5..0.5), ny (-0.5..0.5), lum (0..1), r, g, b]. */
  points: Array<[number, number, number, number, number, number]>;
}

export async function sampleLuminancePointCloud(
  page: Page,
  options: { imageDataUrl?: string; canvasSelector?: string; samplePoints: number; minLuminance: number; maxWidth?: number },
): Promise<PointCloudSample> {
  const maxPts = Math.max(1, Math.round(options.samplePoints));
  const minLum = Math.max(1, Math.min(254, Math.round(options.minLuminance)));
  const maxWidth = options.maxWidth === 0 ? 0 : (options.maxWidth && options.maxWidth > 0 ? Math.round(options.maxWidth) : 512);

  const runSample = async (imageDataUrl: string | null, canvasSelector: string | null): Promise<PointCloudSample> =>
    (await page.evaluate(
      `(async (cfg) => {
      const nextFrame = (fallbackMs = 80) => new Promise((resolve) => {
        let done = false;
        const finish = () => { if (!done) { done = true; resolve(); } };
        const timer = setTimeout(finish, fallbackMs);
        requestAnimationFrame(() => { clearTimeout(timer); finish(); });
      });
      let srcEl = null;
      let srcW = 0, srcH = 0;
      if (cfg.imageDataUrl) {
        srcEl = await new Promise((res, rej) => {
          const img = new Image();
          img.onload = () => res(img);
          img.onerror = () => rej(new Error('point-cloud image decode failed'));
          img.src = cfg.imageDataUrl;
        });
        srcW = srcEl.naturalWidth || srcEl.width || 0;
        srcH = srcEl.naturalHeight || srcEl.height || 0;
      } else {
        srcEl = document.querySelector(cfg.canvasSelector || 'canvas');
        if (!srcEl) throw new Error('No <canvas> element found for point-cloud sampling.');
        srcW = srcEl.width || 0;
        srcH = srcEl.height || 0;
      }
      if (!srcW || !srcH) throw new Error('Target image/canvas has zero dimensions.');

      const scale = cfg.maxWidth && srcW > cfg.maxWidth ? cfg.maxWidth / srcW : 1;
      const w = Math.max(1, Math.round(srcW * scale));
      const h = Math.max(1, Math.round(srcH * scale));
      const c = document.createElement('canvas');
      c.width = w; c.height = h;
      const g = c.getContext('2d');
      let data = null;
      const attempts = cfg.imageDataUrl ? 1 : 6;
      for (let attempt = 0; attempt < attempts; attempt += 1) {
        if (!cfg.imageDataUrl && attempt > 0) await nextFrame();
        g.clearRect(0, 0, w, h);
        g.drawImage(srcEl, 0, 0, w, h);
        const imgData = g.getImageData(0, 0, w, h).data;
        let nonZero = 0;
        for (let idx = 0; idx < imgData.length; idx += 16) {
          if (imgData[idx] > 0 || imgData[idx + 1] > 0 || imgData[idx + 2] > 0) {
            nonZero += 1;
            if (nonZero >= 4) break;
          }
        }
        data = imgData;
        if (nonZero >= 4) break;
      }

      const candidates = [];
      for (let y = 0; y < h; y += 1) {
        for (let x = 0; x < w; x += 1) {
          const i = (y * w + x) * 4;
          const a = data[i + 3];
          if (a < 20) continue;
          const r = data[i], gr = data[i + 1], b = data[i + 2];
          const lum = (0.299 * r + 0.587 * gr + 0.114 * b) * (a / 255);
          if (lum >= cfg.minLum) {
            candidates.push([x, y, lum, r, gr, b]);
          }
        }
      }
      const totalBrightPixels = candidates.length;
      if (totalBrightPixels === 0) {
        return { width: w, height: h, totalBrightPixels: 0, count: 0, points: [] };
      }

      let seed = 20261201;
      const rand = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
      const chosen = [];
      if (candidates.length <= cfg.maxPts) {
        for (const p of candidates) chosen.push(p);
      } else {
        const prefix = new Float64Array(candidates.length);
        let totalW = 0;
        for (let k = 0; k < candidates.length; k += 1) {
          totalW += candidates[k][2];
          prefix[k] = totalW;
        }
        for (let k = 0; k < cfg.maxPts; k += 1) {
          const target = rand() * totalW;
          let lo = 0, hi = candidates.length - 1;
          while (lo < hi) {
            const mid = (lo + hi) >>> 1;
            if (prefix[mid] < target) lo = mid + 1;
            else hi = mid;
          }
          chosen.push(candidates[lo]);
        }
      }
      const round4 = (n) => Math.round(n * 10000) / 10000;
      const points = chosen.map(([x, y, lum, r, gr, b]) => [
        round4(x / w - 0.5),
        round4(y / h - 0.5),
        round4(lum / 255),
        r, gr, b,
      ]);
      return { width: w, height: h, totalBrightPixels, count: points.length, points };
    })(${JSON.stringify({ imageDataUrl, canvasSelector, maxPts, minLum, maxWidth })})`,
    )) as PointCloudSample;

  const first = await runSample(options.imageDataUrl ?? null, options.canvasSelector ?? null);
  if (first.totalBrightPixels > 0 || options.imageDataUrl) {
    return first;
  }
  // Compositor fallback: WebGL canvases with preserveDrawingBuffer:false that are idle
  // have cleared drawing buffers for drawImage(), but element screenshots read the GPU compositor.
  const sel = options.canvasSelector || 'canvas';
  try {
    const shotPromise = page.locator(sel).first().screenshot({ type: 'png', timeout: 8_000 });
    const png = await Promise.race([
      shotPromise,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('canvas screenshot fallback timed out')), 8_500)),
    ]);
    return await runSample(`data:image/png;base64,${png.toString('base64')}`, null);
  } catch {
    return first;
  }
}
