import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import {
  Download,
  Filter,
  HardDrive,
  ImagePlus,
  Loader2,
  Minus,
  Palette,
  Plug,
  Plus,
  RefreshCw,
  RotateCcw,
  Settings,
  SquareTerminal,
  Trash2,
  Upload,
} from './icons';

import {
  fetchHarnessAutoContinueConfigApi,
  fetchHarnessShellConfigApi,
  fetchStorageLocation,
  reloadHarness,
  saveStorageLocation,
  setHarnessAutoContinueConfigApi,
  setHarnessShellConfigApi,
  type StorageLocationView,
} from '../lib/api';
import { exportAll, importBundle } from '../lib/exportImport';
import { isMotionReduced } from '../lib/appearance';
import {
  AUTO_CONTINUE_MAX_DELAY_SECONDS,
  AUTO_CONTINUE_MAX_MAX_RETRIES,
  AUTO_CONTINUE_MIN_DELAY_SECONDS,
  AUTO_CONTINUE_MIN_MAX_RETRIES,
  defaultAutoContinueConfig,
  normalizeAutoContinueConfig,
} from '../../shared/autoContinueConfig';
import { SHELL_LABELS, SHELL_TOOL_WIRE_NAMES } from '../../shared/shellConfig';
import { AutoDecisionBucketCard } from './AutoDecisionBucketCard';
import { AccentAppearanceSection } from './AccentAppearanceSection';
import { Classifier } from './Classifier';
import { McpServersCard } from './McpServersCard';
import { McpBridgeCard } from './McpBridgeCard';
import { isPhantomConversation, useStore } from '../store/useStore';
import type {
  AutoContinueConfig,
  Density,
  FontFamily,
  ShellConfigView,
  ShellKind,
  ThemeMode,
} from '../types';
import { Tip, Modal, Toggle } from './ui';


const THEME_OPTIONS: Array<{ value: ThemeMode; label: string; preview: ReactNode }> = [
  {
    value: 'light',
    label: 'Light',
    preview: (
      <span className="thp scope-light">
        <i />
        <b />
        <em />
      </span>
    ),
  },
  {
    value: 'dark',
    label: 'Dark',
    preview: (
      <span className="thp scope-dark">
        <i />
        <b />
        <em />
      </span>
    ),
  },
  {
    value: 'mocha',
    label: 'Mocha',
    preview: (
      <span className="thp scope-dark scope-mocha">
        <i />
        <b />
        <em />
      </span>
    ),
  },
  {
    value: 'system',
    label: 'System',
    preview: (
      <span className="thp split">
        <span className="scope-light">
          <i />
          <b />
        </span>
        <span className="scope-dark">
          <i />
          <b />
        </span>
      </span>
    ),
  },
];


const FONT_SEG: Array<{ value: FontFamily; label: string }> = [
  { value: 'inter', label: 'Inter' },
  { value: 'system', label: 'System' },
  { value: 'mono', label: 'Mono' },
];

const DENSITY_SEG: Array<{ value: Density; label: string }> = [
  { value: 'comfy', label: 'Comfy' },
  { value: 'compact', label: 'Compact' },
];

const SHELL_KIND_SEG: Array<{ value: ShellKind; label: string }> = [
  { value: 'bash', label: SHELL_LABELS.bash },
  { value: 'powershell', label: SHELL_LABELS.powershell },
];

const WALLPAPER_ACCEPT = 'image/png,image/jpeg,image/webp,image/gif,image/avif,image/bmp,.png,.jpg,.jpeg,.webp,.gif,.avif,.bmp';

const WALLPAPER_ANCHORS: ReadonlyArray<{ x: number; y: number; label: string }> = [
  { x: 0, y: 0, label: 'Top left' },
  { x: 50, y: 0, label: 'Top center' },
  { x: 100, y: 0, label: 'Top right' },
  { x: 0, y: 50, label: 'Middle left' },
  { x: 50, y: 50, label: 'Center' },
  { x: 100, y: 50, label: 'Middle right' },
  { x: 0, y: 100, label: 'Bottom left' },
  { x: 50, y: 100, label: 'Bottom center' },
  { x: 100, y: 100, label: 'Bottom right' },
];

function formatWallpaperBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function WallpaperAppearanceSection() {
  const wallpaper = useStore((state) => state.wallpaper);
  const wallpaperAsset = useStore((state) => state.wallpaperAsset);
  const wallpaperLoaded = useStore((state) => state.wallpaperLoaded);
  const wallpaperUploading = useStore((state) => state.wallpaperUploading);
  const wallpaperOptimizing = useStore((state) => state.wallpaperOptimizing);
  const loadWallpaperAsset = useStore((state) => state.loadWallpaperAsset);
  const uploadWallpaper = useStore((state) => state.uploadWallpaper);
  const removeWallpaper = useStore((state) => state.removeWallpaper);
  const updateWallpaper = useStore((state) => state.updateWallpaper);
  const resetWallpaperAppearance = useStore((state) => state.resetWallpaperAppearance);

  const inputRef = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  const [previewFocused, setPreviewFocused] = useState(false);

  useEffect(() => {
    if (!wallpaperLoaded) {
      void loadWallpaperAsset();
    }
  }, [wallpaperLoaded, loadWallpaperAsset]);

  const handleFile = (file: File | undefined | null) => {
    if (!file || wallpaperUploading) return;
    void uploadWallpaper(file);
  };

  const onDragOver = (event: React.DragEvent) => {
    event.preventDefault();
    if (!dragging) setDragging(true);
  };

  const onDragLeave = (event: React.DragEvent) => {
    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
      setDragging(false);
    }
  };

  const onDrop = (event: React.DragEvent) => {
    event.preventDefault();
    setDragging(false);
    const file = event.dataTransfer.files?.[0];
    handleFile(file);
  };

  const previewStyle: React.CSSProperties = {
    '--wp-pos-x': `${wallpaper.focalX}%`,
    '--wp-pos-y': `${wallpaper.focalY}%`,
    '--wp-focus-dim': String(wallpaper.focusDim),
    '--wp-idle-dim': String(wallpaper.idleDim),
    '--wp-ui-focus-alpha': String(wallpaper.surfaceContrast),
  } as React.CSSProperties;

  const previewSharpUrl = wallpaperAsset?.variants?.['preview-sharp']?.url ?? null;
  const previewBlurUrl = wallpaperAsset?.variants?.['preview-blur']?.url ?? null;

  const metaParts: string[] = [];
  if (wallpaperAsset?.width && wallpaperAsset?.height) {
    metaParts.push(`${wallpaperAsset.width} × ${wallpaperAsset.height}`);
  }
  if (wallpaperAsset?.byteSize) {
    metaParts.push(formatWallpaperBytes(wallpaperAsset.byteSize));
  }
  metaParts.push('Stored copy in harness');

  return (
    <div className="set-sec">
      <div className="lab">Background image</div>
      <input
        ref={inputRef}
        type="file"
        accept={WALLPAPER_ACCEPT}
        hidden
        onChange={(event) => {
          const file = event.target.files?.[0];
          event.target.value = '';
          handleFile(file);
        }}
      />

      {!wallpaperAsset ? (
        <div
          className={`wp-drop${dragging ? ' drag' : ''}`}
          onDragOver={onDragOver}
          onDragLeave={onDragLeave}
          onDrop={onDrop}
        >
          <span className="wp-drop-ico" aria-hidden="true">
            {wallpaperUploading ? (
              <Loader2 className="ic spin" />
            ) : (
              <ImagePlus className="ic" />
            )}
          </span>
          <p className="wp-drop-title">
            {wallpaperUploading ? 'Saving copy to harness storage…' : 'Choose a local background image'}
          </p>
          <p className="wp-drop-sub">
            Drop an image here or browse your computer (PNG, JPG, WebP, GIF, AVIF, BMP up to 25 MB).
            Moriko saves its own copy in harness storage and auto-fits without stretching.
          </p>
          <button
            type="button"
            className="btn sm"
            disabled={wallpaperUploading}
            onClick={() => inputRef.current?.click()}
            style={{ marginTop: 4 }}
          >
            <Upload className="ic" aria-hidden="true" />
            Choose image
          </button>
        </div>
      ) : (
        <div
          className={`wp-card${dragging ? ' drag' : ''}`}
          onDragOver={onDragOver}
          onDragLeave={onDragLeave}
          onDrop={onDrop}
        >
          <div
            className={`wp-preview${wallpaper.dynamicBlur ? ' wp-dynamic' : ''}${wallpaper.dynamicBlur && previewFocused ? ' wp-focus-active' : ''}${!wallpaper.enabled ? ' is-off' : ''}`}
            style={previewStyle}
            onPointerDown={(event) => {
              if (!wallpaper.enabled || !wallpaper.dynamicBlur || event.button !== 0) return;
              const targetEl = event.target instanceof Element ? event.target : null;
              setPreviewFocused(Boolean(targetEl?.closest('.wp-preview-chat')));
            }}
          >
            {previewSharpUrl ? (
              <>
                <img
                  className="wp-preview-img wp-preview-img-sharp"
                  src={previewSharpUrl}
                  alt="Workspace background preview"
                  decoding="async"
                  draggable={false}
                />
                {previewBlurUrl ? (
                  <img
                    className="wp-preview-img wp-preview-img-blur"
                    src={previewBlurUrl}
                    alt=""
                    aria-hidden="true"
                    decoding="async"
                    draggable={false}
                  />
                ) : null}
              </>
            ) : (
              <div className="wp-preview-loading" aria-live="polite">
                <Loader2 className="ic spin" aria-hidden="true" />
                <span>Optimizing preview…</span>
              </div>
            )}
            <div className="wp-preview-scrim" aria-hidden="true" />
            <div className="wp-preview-topbar" aria-hidden="true">
              <span className="wp-preview-bar-pill" style={{ width: 64 }} />
              <span style={{ display: 'flex', gap: 4 }}>
                <span className="wp-preview-bar-pill" style={{ width: 14 }} />
                <span className="wp-preview-bar-pill" style={{ width: 14 }} />
              </span>
            </div>
            <div className="wp-preview-stage">
              <div className="wp-preview-chat" title="Click here to blur; click outside on the wallpaper to clear">
                <div className="wp-preview-cards">
                  <span className="wp-preview-pill user" />
                  <span className="wp-preview-pill" style={{ width: '82%' }} />
                  <span className="wp-preview-pill" style={{ width: '68%' }} />
                </div>
                <div className="wp-preview-composer">
                  <span className="wp-preview-bar-pill" style={{ width: 54, opacity: 0.55 }} />
                  <span className="wp-preview-send" />
                </div>
              </div>
            </div>
            <span className="wp-preview-hint">
              {wallpaperOptimizing && !previewSharpUrl
                ? 'Optimizing variants…'
                : !wallpaper.enabled
                  ? 'Background hidden'
                  : wallpaper.dynamicBlur
                    ? previewFocused
                      ? 'Blurred · click wallpaper to clear'
                      : 'Clear · click chat to blur'
                    : 'Auto-fit cover'}
            </span>
          </div>

          <div className="wp-meta-row">
            <div className="wp-meta-info">
              <span className="wp-meta-name" title={wallpaperAsset.originalName}>
                {wallpaperAsset.originalName}
              </span>
              <span className="wp-meta-sub">{metaParts.join(' · ')}</span>
            </div>
            <div className="wp-meta-acts">
              <button
                type="button"
                className="btn ghost xs"
                disabled={wallpaperUploading}
                onClick={() => inputRef.current?.click()}
              >
                {wallpaperUploading ? (
                  <Loader2 className="ic spin" aria-hidden="true" />
                ) : (
                  <Upload className="ic" aria-hidden="true" />
                )}
                Replace
              </button>
              <button
                type="button"
                className="btn danger xs"
                disabled={wallpaperUploading}
                onClick={() => void removeWallpaper()}
              >
                <Trash2 className="ic" aria-hidden="true" />
                Remove
              </button>
            </div>
          </div>

          <div style={{ display: 'flex', flexDirection: 'column' }}>
            <div className="set-row">
              <div className="min0">
                <b>Show background</b>
                <span>Keep the stored copy in harness storage while toggling visibility.</span>
              </div>
              <Toggle
                hideLabel
                label="Show background"
                checked={wallpaper.enabled}
                onChange={(enabled) => updateWallpaper({ enabled })}
              />
            </div>

            <div className="set-row">
              <div className="min0">
                <b>Click-to-focus blur</b>
                <span>Click inside the conversation to blur the background; click outside on the wallpaper to clear it.</span>
              </div>
              <Toggle
                hideLabel
                label="Click-to-focus blur"
                checked={wallpaper.dynamicBlur}
                onChange={(dynamicBlur) => updateWallpaper({ dynamicBlur })}
              />
            </div>

            <div className="set-row">
              <div className="min0">
                <b>Auto-fit focal anchor</b>
                <span>Always keeps original aspect ratio without stretching or warping.</span>
              </div>
              <div className="wp-anchor-grid" role="radiogroup" aria-label="Background focal point">
                {WALLPAPER_ANCHORS.map((anchor) => {
                  const active = wallpaper.focalX === anchor.x && wallpaper.focalY === anchor.y;
                  return (
                    <button
                      key={`${anchor.x}-${anchor.y}`}
                      type="button"
                      role="radio"
                      aria-checked={active}
                      aria-label={anchor.label}
                      title={anchor.label}
                      className="wp-anchor-dot"
                      onClick={() => updateWallpaper({ focalX: anchor.x, focalY: anchor.y })}
                    />
                  );
                })}
              </div>
            </div>
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: 12, paddingTop: 4 }}>
            {wallpaper.dynamicBlur ? (
              <>
                <SliderRow
                  label="Focus blur"
                  value={wallpaper.focusBlur}
                  min={8}
                  max={40}
                  step={1}
                  format={(value) => `${value}px`}
                  hint="Blur intensity after clicking inside the conversation area."
                  onChange={(focusBlur) => updateWallpaper({ focusBlur })}
                />
                <SliderRow
                  label="Focus dim"
                  value={wallpaper.focusDim}
                  min={0}
                  max={0.8}
                  step={0.02}
                  format={(value) => `${Math.round(value * 100)}%`}
                  hint="Background contrast dim while focused on the conversation."
                  onChange={(focusDim) => updateWallpaper({ focusDim })}
                />
              </>
            ) : null}
            <SliderRow
              label={wallpaper.dynamicBlur ? 'Clear dim' : 'Background dim'}
              value={wallpaper.idleDim}
              min={0}
              max={0.6}
              step={0.02}
              format={(value) => `${Math.round(value * 100)}%`}
              hint={
                wallpaper.dynamicBlur
                  ? 'Subtle veil after clicking outside on the open wallpaper.'
                  : 'Steady contrast veil over the background image.'
              }
              onChange={(idleDim) => updateWallpaper({ idleDim })}
            />
            <SliderRow
              label="Card surface opacity"
              value={wallpaper.surfaceContrast}
              min={0.4}
              max={1}
              step={0.02}
              format={(value) => `${Math.round(value * 100)}%`}
              hint="Opacity of individual floating cards and composer over the open background."
              onChange={(surfaceContrast) => updateWallpaper({ surfaceContrast })}
            />
          </div>

          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, paddingTop: 2 }}>
            <p style={{ margin: 0, flex: 1, minWidth: 0, fontSize: 11, lineHeight: 1.45, color: 'var(--faint)' }}>
              Top bar keeps a fixed light frosted blur for consistent contrast and cannot be changed.
            </p>
            <button
              type="button"
              onClick={resetWallpaperAppearance}
              className="btn ghost xs"
              style={{ flexShrink: 0, width: 'auto', fontSize: 11, gap: 4 }}
            >
              <RotateCcw className="ic" style={{ width: 12, height: 12 }} aria-hidden="true" />
              Reset
            </button>
          </div>
        </div>
      )}
    </div>
  );
}


function SliderRow({
  label,
  value,
  min,
  max,
  step,
  format,
  hint,
  onChange,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  step: number;
  format?: (value: number) => string;
  hint?: string;
  onChange: (value: number) => void;
}) {
  return (
    <div>
      <div style={{ marginBottom: 4, display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
        <span style={{ fontSize: 12, fontWeight: 500, color: 'var(--muted)' }}>{label}</span>
        <span style={{ borderRadius: 4, background: 'rgb(var(--c-elev))', padding: '2px 6px', fontFamily: 'var(--f-mono)', fontSize: 11, fontVariantNumeric: 'tabular-nums', color: 'rgb(var(--c-ink))' }}>
          {format ? format(value) : value}
        </span>
      </div>
      <input
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        onChange={(event) => onChange(Number(event.target.value))}
        aria-label={label}
        style={{ ['--fill' as string]: `${((value - min) / (max - min)) * 100}%` }}
      />
      {hint ? <p style={{ margin: '4px 0 0', fontSize: 11, color: 'var(--faint)' }}>{hint}</p> : null}
    </div>
  );
}


function SegControl<T extends string>({
  value,
  options,
  onChange,
  label,
  style,
}: {
  value: T;
  options: ReadonlyArray<{ value: T; label: string }>;
  onChange: (value: T) => void;
  label: string;
  style?: React.CSSProperties;
}) {
  const rootRef = useRef<HTMLDivElement>(null);
  const indRef = useRef<HTMLSpanElement>(null);

  const layout = useCallback(() => {
    const root = rootRef.current;
    const indicator = indRef.current;
    if (!root || !indicator) return;
    const active = root.querySelector<HTMLElement>('[aria-checked="true"]');
    if (!active || !active.offsetWidth) return;
    indicator.style.setProperty('--x', `${active.offsetLeft}px`);
    indicator.style.setProperty('--w', `${active.offsetWidth}px`);
  }, []);

  useLayoutEffect(layout, [value, layout]);
  useEffect(() => {
    const root = rootRef.current;
    if (!root || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(layout);
    observer.observe(root);
    return () => observer.disconnect();
  }, [layout]);

  return (
    <div ref={rootRef} className="seg sm" role="radiogroup" aria-label={label} style={style}>
      <span ref={indRef} className="ind" aria-hidden="true" />
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          role="radio"
          aria-checked={value === option.value}
          tabIndex={value === option.value ? 0 : -1}
          onClick={() => onChange(option.value)}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}


function StorageLocationSection() {
  const showNotice = useStore((state) => state.showNotice);
  const [view, setView] = useState<StorageLocationView | null>(null);
  const [draft, setDraft] = useState('');
  const [saving, setSaving] = useState(false);
  const [reloading, setReloading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const reload = () => {
    if (reloading) return;
    setReloading(true);
    setError(null);
    reloadHarness().catch((err: unknown) => {
      setReloading(false);
      setError(err instanceof Error ? err.message : String(err));
    });
  };

  useEffect(() => {
    let cancelled = false;
    void fetchStorageLocation()
      .then((data) => {
        if (cancelled) return;
        setView(data);
        setDraft(data.pending ?? data.current);
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const commit = async (action: () => Promise<StorageLocationView>) => {
    setSaving(true);
    setError(null);
    try {
      const next = await action();
      setView(next);
      setDraft(next.pending ?? next.current);
      showNotice('storage.saved');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const dirty = view !== null && draft.trim() !== (view.pending ?? view.current);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
      <div style={{ borderRadius: 'var(--r-md)', border: '1px solid var(--line)', background: 'rgb(var(--c-elev) / 0.4)', padding: '10px 12px' }}>
        <p style={{ margin: 0, fontSize: 11, fontWeight: 500, textTransform: 'uppercase', letterSpacing: '.05em', color: 'var(--faint)' }}>Current data folder</p>
        <p style={{ margin: '2px 0 0', overflowWrap: 'break-word', fontFamily: 'var(--f-mono)', fontSize: 12, color: 'rgb(var(--c-ink))' }}>
          {view?.current ?? '…'}
        </p>
        {view?.pending && view.pending !== view.current ? (
          <p style={{ margin: '4px 0 0', fontSize: 11, color: 'rgb(var(--c-accent))' }}>
            Saved: {view.pending} — press Reload harness to apply.
          </p>
        ) : null}
      </div>

      <div>
        <label htmlFor="storage-location-input" className="field-label">
          Custom location
        </label>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <input
            id="storage-location-input"
            type="text"
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            placeholder={view?.default ?? '~/.moriko-studio'}
            spellCheck={false}
            autoComplete="off"
            className="field"
            style={{ minWidth: 0, flex: 1, fontSize: 12 }}
          />
        </div>
        <p style={{ margin: '4px 0 0', fontSize: 11, color: 'var(--faint)' }}>
          The new folder starts empty — data in the previous location is left untouched. Applies after Reload harness.
        </p>
        {error ? <p style={{ margin: '4px 0 0', fontSize: 11, color: 'rgb(var(--c-danger))' }}>{error}</p> : null}
      </div>

      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: 8 }}>
        <button
          type="button"
          className="btn sm"
          style={{ borderColor: 'rgb(var(--c-accent) / 0.6)', background: 'var(--c-accent-soft)', color: 'rgb(var(--c-ink))' }}
          disabled={saving || !dirty || draft.trim() === ''}
          onClick={() => void commit(() => saveStorageLocation(draft))}
        >
          {saving ? <Loader2 className="ic spin" aria-hidden="true" /> : null}
          Save
        </button>
        <span style={{ width: 1, height: 20, margin: '0 4px', background: 'var(--line)' }} aria-hidden="true" />
        <Tip label="Restart the local server — applies the new data folder">
        <button
          type="button"
          className="btn sm"
          onClick={reload}
          disabled={reloading}
          aria-label="Reload harness"
        >
          {reloading ? (
            <Loader2 className="ic spin" aria-hidden="true" />
          ) : (
            <RotateCcw className="ic" aria-hidden="true" />
          )}
          {reloading ? 'Reloading…' : 'Reload harness'}
        </button>
        </Tip>
      </div>
    </div>
  );
}

const AUTO_CONTINUE_SCOPES: readonly string[] = [
  'Provider Rate Limit',
  'Provider Concurrency Limit',
  'Harness Intercept',
  'External Errors',
] as const;

function NumericStepper({
  id,
  ariaLabel,
  value,
  min,
  max,
  step = 1,
  allowDecimal = false,
  unit,
  onChange,
  onEnter,
}: {
  id: string;
  ariaLabel: string;
  value: string;
  min: number;
  max: number;
  step?: number;
  allowDecimal?: boolean;
  unit: string;
  onChange: (next: string) => void;
  onEnter: () => void;
}) {
  const parsed = value.trim() === '' ? NaN : Number(value);
  const current = Number.isFinite(parsed) ? parsed : min;
  const canDec = current > min;
  const canInc = current < max;

  const nudge = (delta: number) => {
    const base = Number.isFinite(parsed) ? parsed : min;
    const rawNext = base + delta;
    const clamped = Math.max(min, Math.min(max, rawNext));
    const formatted = allowDecimal ? Math.round(clamped * 100) / 100 : Math.trunc(clamped);
    onChange(String(formatted));
  };

  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
      <div className="num-stepper">
        <button
          type="button"
          className="num-stepper-btn"
          aria-label={`Decrease ${ariaLabel}`}
          disabled={!canDec}
          onClick={() => nudge(-step)}
        >
          <Minus className="ic" aria-hidden="true" />
        </button>
        <input
          id={id}
          aria-label={ariaLabel}
          type="text"
          inputMode={allowDecimal ? 'decimal' : 'numeric'}
          autoComplete="off"
          spellCheck={false}
          value={value}
          onChange={(event) => {
            const raw = event.target.value;
            const pattern = allowDecimal ? /^\d*\.?\d*$/ : /^\d*$/;
            if (pattern.test(raw)) onChange(raw);
          }}
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              event.preventDefault();
              onEnter();
            } else if (event.key === 'ArrowUp') {
              event.preventDefault();
              nudge(step);
            } else if (event.key === 'ArrowDown') {
              event.preventDefault();
              nudge(-step);
            }
          }}
          className="num-stepper-input"
        />
        <button
          type="button"
          className="num-stepper-btn"
          aria-label={`Increase ${ariaLabel}`}
          disabled={!canInc}
          onClick={() => nudge(step)}
        >
          <Plus className="ic" aria-hidden="true" />
        </button>
      </div>
      <span className="num-stepper-unit">{unit}</span>
    </div>
  );
}

function HarnessSettingsSection() {
  const shellKind = useStore((state) => state.shellKind);
  const setShellKind = useStore((state) => state.setShellKind);
  const autoContinueConfig = useStore((state) => state.autoContinueConfig);
  const setAutoContinueConfig = useStore((state) => state.setAutoContinueConfig);
  const showNotice = useStore((state) => state.showNotice);
  const [shellBusy, setShellBusy] = useState(false);
  const [shellLoading, setShellLoading] = useState(true);
  const [shellView, setShellView] = useState<ShellConfigView | null>(null);
  const [autoContinueLoading, setAutoContinueLoading] = useState(true);
  const [autoContinueBusy, setAutoContinueBusy] = useState(false);
  const [delayDraft, setDelayDraft] = useState(() => String(autoContinueConfig.delaySeconds));
  const [maxRetriesDraft, setMaxRetriesDraft] = useState(() => String(autoContinueConfig.maxRetries));
  const [autoContinueError, setAutoContinueError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void fetchHarnessShellConfigApi()
      .then((serverShell) => {
        if (cancelled) return;
        setShellView(serverShell);
        setShellKind(serverShell.shell);
      })
      .catch(() => undefined)
      .finally(() => {
        if (!cancelled) setShellLoading(false);
      });
    void fetchHarnessAutoContinueConfigApi()
      .then((serverAutoContinue) => {
        if (cancelled) return;
        const normalized = normalizeAutoContinueConfig(serverAutoContinue);
        setAutoContinueConfig(normalized);
        setDelayDraft(String(normalized.delaySeconds));
        setMaxRetriesDraft(String(normalized.maxRetries));
      })
      .catch(() => undefined)
      .finally(() => {
        if (!cancelled) setAutoContinueLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [setShellKind, setAutoContinueConfig]);

  const commitAutoContinue = useCallback(
    async (
      patch: Partial<AutoContinueConfig>,
      opts?: { announce?: boolean; syncDrafts?: boolean },
    ) => {
      if (autoContinueBusy) return;
      const announce = opts?.announce === true;
      const syncDrafts = opts?.syncDrafts !== false;
      const prev = autoContinueConfig;
      const optimistic = normalizeAutoContinueConfig({ ...prev, ...patch }, prev);
      setAutoContinueError(null);
      setAutoContinueConfig(optimistic);
      setAutoContinueBusy(true);
      try {
        const res = await setHarnessAutoContinueConfigApi(patch);
        const saved = normalizeAutoContinueConfig(res.config, optimistic);
        setAutoContinueConfig(saved);
        if (syncDrafts) {
          setDelayDraft(String(saved.delaySeconds));
          setMaxRetriesDraft(String(saved.maxRetries));
        }
        if (announce) showNotice('settings.autoContinueSaved');
      } catch (error: unknown) {
        setAutoContinueConfig(prev);
        const detail = error instanceof Error ? error.message : String(error);
        setAutoContinueError(detail);
        showNotice('settings.autoContinueSaveFailed', undefined, { detail });
      } finally {
        setAutoContinueBusy(false);
      }
    },
    [autoContinueBusy, autoContinueConfig, setAutoContinueConfig, showNotice],
  );

  const parseAutoContinueDrafts = (): { delaySeconds: number; maxRetries: number } | null => {
    const delayTrim = delayDraft.trim();
    const retriesTrim = maxRetriesDraft.trim();
    const parsedDelay = delayTrim === '' ? NaN : Number(delayTrim);
    const parsedRetries = retriesTrim === '' ? NaN : Number(retriesTrim);
    if (
      !Number.isFinite(parsedDelay) ||
      parsedDelay < AUTO_CONTINUE_MIN_DELAY_SECONDS ||
      parsedDelay > AUTO_CONTINUE_MAX_DELAY_SECONDS
    ) {
      setAutoContinueError(
        `Delay must be a number between ${AUTO_CONTINUE_MIN_DELAY_SECONDS} and ${AUTO_CONTINUE_MAX_DELAY_SECONDS} seconds.`,
      );
      return null;
    }
    if (
      !Number.isFinite(parsedRetries) ||
      !Number.isInteger(parsedRetries) ||
      parsedRetries < AUTO_CONTINUE_MIN_MAX_RETRIES ||
      parsedRetries > AUTO_CONTINUE_MAX_MAX_RETRIES
    ) {
      setAutoContinueError(
        `Maximum retries must be a whole number between ${AUTO_CONTINUE_MIN_MAX_RETRIES} and ${AUTO_CONTINUE_MAX_MAX_RETRIES}.`,
      );
      return null;
    }
    const normalizedDelay = Math.round(parsedDelay * 100) / 100;
    return { delaySeconds: normalizedDelay, maxRetries: parsedRetries };
  };

  const autoContinueDirty =
    delayDraft.trim() !== String(autoContinueConfig.delaySeconds) ||
    maxRetriesDraft.trim() !== String(autoContinueConfig.maxRetries);

  const handleSaveAutoContinueNumbers = () => {
    const parsed = parseAutoContinueDrafts();
    if (!parsed) return;
    if (
      parsed.delaySeconds === autoContinueConfig.delaySeconds &&
      parsed.maxRetries === autoContinueConfig.maxRetries
    ) {
      setAutoContinueError(null);
      setDelayDraft(String(parsed.delaySeconds));
      setMaxRetriesDraft(String(parsed.maxRetries));
      return;
    }
    void commitAutoContinue(parsed, { announce: true, syncDrafts: true });
  };

  const handleResetAutoContinue = () => {
    const defaults = defaultAutoContinueConfig();
    void commitAutoContinue(defaults, { announce: true, syncDrafts: true });
  };

  const handleShellChange = (next: ShellKind) => {
    if (shellBusy || next === shellKind) return;
    const prev = shellKind;
    setShellKind(next);
    setShellBusy(true);
    void setHarnessShellConfigApi(next)
      .then((updated) => {
        setShellView(updated);
        setShellKind(updated.shell);
        showNotice('settings.shellSaved', { label: SHELL_LABELS[updated.shell] });
      })
      .catch((error: unknown) => {
        setShellKind(prev);
        showNotice('settings.shellSaveFailed', undefined, {
          detail: error instanceof Error ? error.message : String(error),
        });
      })
      .finally(() => {
        setShellBusy(false);
      });
  };

  const selectedOption =
    shellView?.options.find((option) => option.kind === shellKind) ??
    (shellView?.shell === shellKind ? shellView.active : null);

  return (
    <div className="set-panel">
      <div className="set-head">
        <h3>Settings</h3>
        <p>Shell runtime, auto-continue recovery, and harness automation rules for operator gates.</p>
      </div>

      <div className="set-sec">
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <div className="lab" style={{ margin: 0 }}>Shell execution</div>
          {shellLoading ? <Loader2 className="ic spin" style={{ width: 12, height: 12, color: 'var(--faint)' }} aria-hidden="true" /> : null}
        </div>
        <div className="set-row">
          <div className="min0">
            <b>Default shell</b>
            <span>Choose which shell executes agent terminal commands (Bash or PowerShell).</span>
          </div>
          <SegControl
            label="Default shell"
            value={shellKind}
            options={SHELL_KIND_SEG}
            onChange={handleShellChange}
            style={{ width: 220, flexShrink: 0, opacity: shellBusy ? 0.6 : 1, pointerEvents: shellBusy ? 'none' : undefined }}
          />
        </div>
        <div
          style={{
            display: 'flex',
            flexDirection: 'column',
            gap: 8,
            borderRadius: 'var(--r-md)',
            border: `1px solid ${selectedOption && !selectedOption.available ? 'rgb(var(--c-warn) / 0.45)' : 'var(--line)'}`,
            background: selectedOption && !selectedOption.available ? 'rgb(var(--c-warn) / 0.06)' : 'rgb(var(--c-elev) / 0.4)',
            padding: '10px 12px',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
              <SquareTerminal className="ic" style={{ width: 14, height: 14, flexShrink: 0, color: 'var(--muted)' }} aria-hidden="true" />
              <span style={{ fontSize: 12, fontWeight: 600, color: 'rgb(var(--c-ink))' }}>
                {selectedOption?.variant ?? SHELL_LABELS[shellKind]}
              </span>
            </div>
            {selectedOption ? (
              <span
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 5,
                  fontSize: 10.5,
                  fontWeight: 600,
                  padding: '1px 7px',
                  borderRadius: 999,
                  border: `1px solid ${selectedOption.available ? 'rgb(var(--c-ok) / 0.36)' : 'rgb(var(--c-warn) / 0.45)'}`,
                  background: selectedOption.available ? 'rgb(var(--c-ok) / 0.1)' : 'rgb(var(--c-warn) / 0.12)',
                  color: selectedOption.available ? 'rgb(var(--c-ok))' : 'rgb(var(--c-warn))',
                }}
              >
                <span
                  aria-hidden="true"
                  style={{
                    width: 6,
                    height: 6,
                    borderRadius: '50%',
                    background: selectedOption.available ? 'rgb(var(--c-ok))' : 'rgb(var(--c-warn))',
                  }}
                />
                {selectedOption.available ? 'Detected' : 'Not found'}
              </span>
            ) : null}
          </div>
          {selectedOption ? (
            selectedOption.available && selectedOption.executable ? (
              <p
                style={{
                  margin: 0,
                  fontFamily: 'var(--f-mono)',
                  fontSize: 11,
                  overflowWrap: 'anywhere',
                  color: 'var(--muted)',
                }}
              >
                {selectedOption.executable}
              </p>
            ) : (
              <p style={{ margin: 0, fontSize: 11.5, lineHeight: 1.45, color: 'rgb(var(--c-warn))' }}>
                {shellKind === 'bash'
                  ? 'Bash executable was not detected on this machine. Install Git Bash (Windows) or bash, or switch to PowerShell.'
                  : 'PowerShell executable was not detected on this machine. Install PowerShell (pwsh), or switch to Bash.'}
              </p>
            )
          ) : null}
          <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 4 }}>
            <span style={{ fontSize: 11, color: 'var(--faint)', marginRight: 2 }}>Applies to:</span>
            {SHELL_TOOL_WIRE_NAMES.map((tool) => (
              <code
                key={tool}
                style={{
                  fontFamily: 'var(--f-mono)',
                  fontSize: 10.5,
                  padding: '1px 5px',
                  borderRadius: 4,
                  background: 'rgb(var(--c-canvas) / 0.8)',
                  border: '1px solid rgb(var(--c-line) / 0.7)',
                  color: 'var(--muted)',
                }}
              >
                {tool}
              </code>
            ))}
          </div>
        </div>
      </div>

      <div className="set-sec">
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 8,
            minHeight: 26,
            flexWrap: 'wrap',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <div className="lab" style={{ margin: 0 }}>Auto continue</div>
            {autoContinueLoading ? (
              <Loader2 className="ic spin" style={{ width: 12, height: 12, color: 'var(--faint)' }} aria-hidden="true" />
            ) : null}
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <button
              type="button"
              className={autoContinueDirty ? 'btn xs' : 'btn ghost xs'}
              style={
                autoContinueDirty
                  ? {
                      borderColor: 'rgb(var(--c-accent) / 0.6)',
                      background: 'var(--c-accent-soft)',
                      color: 'rgb(var(--c-ink))',
                    }
                  : undefined
              }
              disabled={!autoContinueDirty || autoContinueBusy}
              onClick={handleSaveAutoContinueNumbers}
            >
              {autoContinueBusy ? <Loader2 className="ic spin" aria-hidden="true" /> : null}
              Save
            </button>
            <button
              type="button"
              className="btn ghost xs"
              disabled={autoContinueBusy}
              onClick={handleResetAutoContinue}
              style={{ gap: 4 }}
            >
              <RotateCcw className="ic" style={{ width: 12, height: 12 }} aria-hidden="true" />
              Defaults
            </button>
          </div>
        </div>

        <div className="set-row">
          <div className="min0">
            <b>Enable Auto Continue</b>
            <span>
              Automatically continue generation after external errors or Harness Intercepts. Never fires on manual user stops.
            </span>
          </div>
          <Toggle
            hideLabel
            label="Enable Auto Continue"
            checked={autoContinueConfig.enabled}
            onChange={(checked) => void commitAutoContinue({ enabled: checked }, { announce: false, syncDrafts: false })}
          />
        </div>

        <div
          className="set-row"
          style={{ opacity: autoContinueConfig.enabled ? 1 : 0.55 }}
        >
          <div className="min0">
            <b>Retry interval (seconds)</b>
            <span>Delay before each automatic continue retry. Enter any number of seconds.</span>
          </div>
          <NumericStepper
            id="auto-continue-delay-input"
            ariaLabel="Auto continue retry interval in seconds"
            value={delayDraft}
            min={AUTO_CONTINUE_MIN_DELAY_SECONDS}
            max={AUTO_CONTINUE_MAX_DELAY_SECONDS}
            step={1}
            allowDecimal
            unit="sec"
            onChange={(next) => {
              setDelayDraft(next);
              if (autoContinueError) setAutoContinueError(null);
            }}
            onEnter={handleSaveAutoContinueNumbers}
          />
        </div>

        <div
          className="set-row"
          style={{ opacity: autoContinueConfig.enabled ? 1 : 0.55 }}
        >
          <div className="min0">
            <b>Maximum retries</b>
            <span>Maximum consecutive auto-continue attempts before stopping (0 disables retries).</span>
          </div>
          <NumericStepper
            id="auto-continue-max-retries-input"
            ariaLabel="Auto continue maximum retries"
            value={maxRetriesDraft}
            min={AUTO_CONTINUE_MIN_MAX_RETRIES}
            max={AUTO_CONTINUE_MAX_MAX_RETRIES}
            step={1}
            unit="max"
            onChange={(next) => {
              setMaxRetriesDraft(next);
              if (autoContinueError) setAutoContinueError(null);
            }}
            onEnter={handleSaveAutoContinueNumbers}
          />
        </div>

        {autoContinueError ? (
          <p style={{ margin: '4px 0 0', fontSize: 11.5, color: 'rgb(var(--c-danger))' }}>
            {autoContinueError}
          </p>
        ) : null}

        <div
          style={{
            display: 'flex',
            flexDirection: 'column',
            gap: 8,
            borderRadius: 'var(--r-md)',
            border: '1px solid var(--line)',
            background: 'rgb(var(--c-elev) / 0.4)',
            padding: '10px 12px',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <RefreshCw className="ic" style={{ width: 13, height: 13, color: 'var(--muted)' }} aria-hidden="true" />
              <span style={{ fontSize: 12, fontWeight: 600, color: 'rgb(var(--c-ink))' }}>
                Covered triggers
              </span>
            </div>
            <span
              style={{
                fontSize: 10.5,
                fontWeight: 600,
                padding: '1px 7px',
                borderRadius: 999,
                border: `1px solid ${autoContinueConfig.enabled && autoContinueConfig.maxRetries > 0 ? 'rgb(var(--c-ok) / 0.36)' : 'rgb(var(--c-line))'}`,
                background: autoContinueConfig.enabled && autoContinueConfig.maxRetries > 0 ? 'rgb(var(--c-ok) / 0.1)' : 'rgb(var(--c-elev) / 0.6)',
                color: autoContinueConfig.enabled && autoContinueConfig.maxRetries > 0 ? 'rgb(var(--c-ok))' : 'var(--muted)',
                fontVariantNumeric: 'tabular-nums',
              }}
            >
              {autoContinueConfig.enabled && autoContinueConfig.maxRetries > 0
                ? `${autoContinueConfig.delaySeconds}s · up to ${autoContinueConfig.maxRetries}×`
                : 'Paused'}
            </span>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 4 }}>
            {AUTO_CONTINUE_SCOPES.map((scope) => (
              <code
                key={scope}
                style={{
                  fontFamily: 'var(--f-mono)',
                  fontSize: 10.5,
                  padding: '1px 6px',
                  borderRadius: 4,
                  background: 'rgb(var(--c-canvas) / 0.8)',
                  border: '1px solid rgb(var(--c-line) / 0.7)',
                  color: 'var(--muted)',
                }}
              >
                {scope}
              </code>
            ))}
          </div>
          <p style={{ margin: 0, fontSize: 11, lineHeight: 1.45, color: 'var(--faint)' }}>
            Excludes direct user interventions (Stop, Cancel, manual edits) and non-retryable auth, billing, invalid request, or context-limit errors.
          </p>
        </div>
      </div>

      <AutoDecisionBucketCard />
    </div>
  );
}

type SettingsTab = 'appearance' | 'classifier' | 'mcp' | 'storage' | 'settings';

const NAV_ITEMS: Array<{ id: SettingsTab; label: string; icon: ReactNode }> = [
  { id: 'appearance', label: 'Appearance', icon: <Palette className="ic" aria-hidden="true" /> },
  { id: 'classifier', label: 'Classifier', icon: <Filter className="ic" aria-hidden="true" /> },
  { id: 'mcp', label: 'MCP servers', icon: <Plug className="ic" aria-hidden="true" /> },
  { id: 'storage', label: 'Storage', icon: <HardDrive className="ic" aria-hidden="true" /> },
  { id: 'settings', label: 'Settings', icon: <Settings className="ic" aria-hidden="true" /> },
];

interface SettingsDialogProps {
  open: boolean;
  onClose: () => void;
}


export function SettingsDialog({ open, onClose }: SettingsDialogProps) {
  const [tab, setTab] = useState<SettingsTab>('appearance');
  const theme = useStore((state) => state.theme);
  const setTheme = useStore((state) => state.setTheme);
  const density = useStore((state) => state.density);
  const setDensity = useStore((state) => state.setDensity);
  const ambient = useStore((state) => state.ambient);
  const setAmbient = useStore((state) => state.setAmbient);
  const reduceMotion = useStore((state) => state.reduceMotion);
  const setReduceMotion = useStore((state) => state.setReduceMotion);
  const confirmDel = useStore((state) => state.confirmDel);
  const setConfirmDel = useStore((state) => state.setConfirmDel);
  const contextScale = useStore((state) => state.contextScale);
  const setContextScale = useStore((state) => state.setContextScale);
  const contextWidth = useStore((state) => state.contextWidth);
  const setContextWidth = useStore((state) => state.setContextWidth);
  const fontFamily = useStore((state) => state.fontFamily);
  const setFontFamily = useStore((state) => state.setFontFamily);
  const conversationCount = useStore(
    (state) => state.conversations.filter((entry) => !isPhantomConversation(entry)).length,
  );
  const clearAllConversations = useStore((state) => state.clearAllConversations);
  const showNotice = useStore((state) => state.showNotice);

  const fileRef = useRef<HTMLInputElement>(null);
  const [confirmClear, setConfirmClear] = useState(false);

  const handleClear = () => {
    if (!confirmClear) {
      setConfirmClear(true);
      window.setTimeout(() => setConfirmClear(false), 4000);
      return;
    }
    clearAllConversations();
    setConfirmClear(false);
    showNotice('conversations.cleared');
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="Settings"
      description="Customize the workspace and manage your data."
      size="wide"
    >
      <div className="set-body">
        <nav className="set-nav" role="tablist" aria-label="Settings sections">
          {NAV_ITEMS.map((item) => (
            <button
              key={item.id}
              role="tab"
              aria-selected={tab === item.id}
              onClick={() => setTab(item.id)}
            >
              {item.icon}
              {item.label}
            </button>
          ))}
        </nav>

        <div className="set-content">
          {tab === 'appearance' && (
            <div className="set-panel">
              <div className="set-head">
                <h3>Appearance</h3>
                <p>Theme, accent, and the workspace feel.</p>
              </div>
              <div className="set-sec">
                <div className="lab">Theme</div>
                <div className="themes" role="radiogroup" aria-label="Theme">
                  {THEME_OPTIONS.map((option) => (
                    <button
                      key={option.value}
                      type="button"
                      role="radio"
                      aria-checked={theme === option.value}
                      onClick={(event) => setTheme(option.value, event)}
                      className="thc"
                    >
                      {option.preview}
                      <span>{option.label}</span>
                    </button>
                  ))}
                </div>
              </div>
              <AccentAppearanceSection />
              <WallpaperAppearanceSection />
              <div className="set-sec">
                <div className="lab">Interface</div>
                <div className="set-row">
                  <div className="min0">
                    <b>Font</b>
                    <span>Inter, System UI, or JetBrains Mono.</span>
                  </div>
                  <SegControl label="Font" value={fontFamily} options={FONT_SEG} onChange={setFontFamily} />
                </div>
                <div className="set-row">
                  <div className="min0">
                    <b>Density</b>
                    <span>Row height and spacing.</span>
                  </div>
                  <SegControl label="Density" value={density} options={DENSITY_SEG} onChange={setDensity} />
                </div>
                <div className="set-row">
                  <div className="min0">
                    <b>Reduce motion</b>
                    <span>Follows your OS until changed.</span>
                  </div>
                  <Toggle
                    hideLabel
                    label="Reduce motion"
                    checked={isMotionReduced(reduceMotion)}
                    onChange={setReduceMotion}
                  />
                </div>
                <div className="set-row">
                  <div className="min0">
                    <b>Ambient glow</b>
                    <span>Soft drifting light behind the app.</span>
                  </div>
                  <Toggle hideLabel label="Ambient glow" checked={ambient} onChange={setAmbient} />
                </div>
                <div className="set-row">
                  <div className="min0">
                    <b>Confirm before delete</b>
                    <span>Otherwise delete instantly.</span>
                  </div>
                  <Toggle hideLabel label="Confirm before delete" checked={confirmDel} onChange={setConfirmDel} />
                </div>
              </div>
              <div className="set-sec">
                <div className="lab">Scale</div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                  <SliderRow
                    label="Font size context"
                    value={contextScale}
                    min={0.8}
                    max={1.4}
                    step={0.01}
                    format={(value) => `${Math.round(value * 100)}%`}
                    onChange={setContextScale}
                  />
                  <SliderRow
                    label="Context width"
                    value={contextWidth}
                    min={680}
                    max={1400}
                    step={20}
                    format={(value) => `${value}px`}
                    onChange={setContextWidth}
                  />
                </div>
                <div style={{ marginTop: 8, display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 16 }}>
                  <p style={{ margin: 0, flex: 1, minWidth: 0, fontSize: 11.5, lineHeight: 1.45, color: 'var(--faint)' }}>
                    Font size scales conversation and composer; context width adjusts the conversation area only.
                  </p>
                  <button
                    type="button"
                    onClick={() => {
                      setContextScale(1);
                      setContextWidth(900);
                    }}
                    className="btn ghost xs"
                    style={{ flexShrink: 0, width: 'auto', fontSize: 11, gap: 4 }}
                  >
                    <RotateCcw className="ic" style={{ width: 12, height: 12 }} aria-hidden="true" />
                    Reset
                  </button>
                </div>
              </div>
            </div>
          )}

          {tab === 'settings' && <HarnessSettingsSection />}

          {tab === 'classifier' && <Classifier />}

          {tab === 'mcp' && (
            <div className="set-panel">
              <div className="set-head">
                <h3>MCP servers</h3>
                <p>Register tool servers (local command or remote URL) the model may call when Use MCP is on. Enable the toggle in Configuration → Tools.</p>
              </div>
              <McpBridgeCard />
              <McpServersCard />
            </div>
          )}

          {tab === 'storage' && (
            <div className="set-panel">
              <div className="set-head">
                <h3>Storage &amp; Conversations</h3>
                <p>Everything lives in one folder on this machine — manage your data location, exports, and saved chats.</p>
              </div>
              <div className="set-sec">
                <div className="lab">Data folder</div>
                <StorageLocationSection />
              </div>
              <div className="set-sec">
                <div className="lab">Conversations</div>
                <div className="set-row">
                  <div className="min0">
                    <b>Export conversations</b>
                    <span>Download all {conversationCount} conversation(s) as a JSON bundle.</span>
                  </div>
                  <button
                    type="button"
                    className="btn ghost sm"
                    style={{ flexShrink: 0 }}
                    onClick={() => void exportAll()}
                  >
                    <Download className="ic" aria-hidden="true" />
                    Export
                  </button>
                </div>
                <div className="set-row">
                  <div className="min0">
                    <b>Import conversations</b>
                    <span>Restore from a Moriko export bundle (.json). Replaces current chats.</span>
                  </div>
                  <button
                    type="button"
                    className="btn ghost sm"
                    style={{ flexShrink: 0 }}
                    onClick={() => fileRef.current?.click()}
                  >
                    <Upload className="ic" aria-hidden="true" />
                    Import
                  </button>
                  <input
                    ref={fileRef}
                    type="file"
                    accept="application/json,.json"
                    hidden
                    onChange={(event) => {
                      const file = event.target.files?.[0];
                      event.target.value = '';
                      if (file) void importBundle(file, async () => {});
                    }}
                  />
                </div>
              </div>
              <div className="set-sec">
                <div className="lab" style={{ color: 'rgb(var(--c-danger))' }}>Danger zone</div>
                <div style={{ border: '1px solid rgb(var(--c-danger) / 0.4)', borderRadius: 'var(--r-lg)', padding: '12px 16px' }}>
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 16 }}>
                    <div>
                      <p style={{ margin: 0, fontSize: 13, fontWeight: 500, color: 'rgb(var(--c-ink))' }}>Clear all conversations</p>
                      <p style={{ margin: '2px 0 0', fontSize: 11.5, color: 'var(--muted)' }}>
                        Permanently removes every chat from this device.
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={handleClear}
                      className="btn danger sm"
                      style={{
                        flexShrink: 0,
                        background: confirmClear ? 'rgb(var(--c-danger) / 0.1)' : 'transparent',
                        borderColor: confirmClear ? 'rgb(var(--c-danger))' : 'rgb(var(--c-danger) / 0.4)',
                      }}
                    >
                      {confirmClear ? 'Click again to confirm' : 'Clear'}
                    </button>
                  </div>
                </div>
              </div>
            </div>
          )}
        </div>
      </div>
    </Modal>
  );
}
