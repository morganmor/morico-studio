import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ImagePlus,
  Loader2,
  Pipette,
  SlidersHorizontal,
  X,
} from './icons';
import {
  clampByte,
  computeAccentInk,
  extractWallpaperPalette,
  hexToRgb,
  hsvToRgb,
  imageCoordToCoverCoord,
  loadWallpaperCanvasSample,
  rgbToHex,
  rgbToHsv,
  sampleWallpaperColorAt,
  type ExtractedWallpaperSwatch,
  type HsvColor,
  type RgbColor,
  type WallpaperCanvasSample,
} from '../lib/accentColor';
import { useStore } from '../store/useStore';
import type { PresetAccent } from '../types';
import { Tip } from './ui';

const PRESET_ACCENT_OPTIONS: ReadonlyArray<{ value: PresetAccent; label: string }> = [
  { value: 'ember', label: 'Ember' },
  { value: 'sakura', label: 'Sakura' },
  { value: 'matcha', label: 'Matcha' },
  { value: 'ocean', label: 'Ocean' },
  { value: 'violet', label: 'Violet' },
  { value: 'amber', label: 'Amber' },
  { value: 'crimson', label: 'Crimson' },
];

type PickerPanelMode = null | 'rgb' | 'wallpaper';

interface EyeDropperResult {
  sRGBHex: string;
}

interface EyeDropperCtor {
  new (): { open: () => Promise<EyeDropperResult> };
}

function getEyeDropperCtor(): EyeDropperCtor | null {
  if (typeof window === 'undefined') return null;
  const ctor = (window as unknown as { EyeDropper?: EyeDropperCtor }).EyeDropper;
  return typeof ctor === 'function' ? ctor : null;
}

export function AccentAppearanceSection() {
  const accent = useStore((state) => state.accent);
  const customAccent = useStore((state) => state.customAccent);
  const setAccent = useStore((state) => state.setAccent);
  const setCustomAccent = useStore((state) => state.setCustomAccent);
  const wallpaper = useStore((state) => state.wallpaper);
  const wallpaperAsset = useStore((state) => state.wallpaperAsset);
  const wallpaperLoaded = useStore((state) => state.wallpaperLoaded);
  const loadWallpaperAsset = useStore((state) => state.loadWallpaperAsset);

  const [panelMode, setPanelMode] = useState<PickerPanelMode>(() =>
    accent === 'custom' ? (customAccent.source === 'wallpaper' ? 'wallpaper' : 'rgb') : null,
  );
  const [hsv, setHsv] = useState<HsvColor>(() =>
    rgbToHsv(customAccent.r, customAccent.g, customAccent.b),
  );
  const [hexDraft, setHexDraft] = useState<string>(() =>
    rgbToHex(customAccent.r, customAccent.g, customAccent.b),
  );

  // Wallpaper pixel-sampling state
  const [wpSample, setWpSample] = useState<WallpaperCanvasSample | null>(null);
  const [wpPalette, setWpPalette] = useState<ExtractedWallpaperSwatch[]>([]);
  const [wpLoading, setWpLoading] = useState(false);
  const [wpError, setWpError] = useState<string | null>(null);
  const [pickedPoint, setPickedPoint] = useState<{ x: number; y: number } | null>(null);
  const [hoverProbe, setHoverProbe] = useState<{
    x: number;
    y: number;
    color: RgbColor;
  } | null>(null);

  const svRef = useRef<HTMLDivElement>(null);
  const hueRef = useRef<HTMLDivElement>(null);
  const wpStageRef = useRef<HTMLDivElement>(null);
  const rafRef = useRef<number | null>(null);
  const pendingColorRef = useRef<{ color: RgbColor; source: 'rgb' | 'wallpaper' } | null>(null);

  const customHex = rgbToHex(customAccent.r, customAccent.g, customAccent.b);
  const customInk = computeAccentInk(customAccent.r, customAccent.g, customAccent.b);
  const sampleUrl = wallpaperAsset?.variants?.['preview-sharp']?.url ?? wallpaperAsset?.url ?? null;

  useEffect(() => {
    if (!wallpaperLoaded) {
      void loadWallpaperAsset();
    }
  }, [wallpaperLoaded, loadWallpaperAsset]);

  // Keep hex input and HSV synced when customAccent changes externally (e.g. palette swatch or wallpaper click)
  useEffect(() => {
    setHexDraft(rgbToHex(customAccent.r, customAccent.g, customAccent.b));
    setHsv((prev) => {
      const next = rgbToHsv(customAccent.r, customAccent.g, customAccent.b);
      // Preserve hue when color becomes neutral gray/white/black so the Hue bar never jumps to red
      if (next.s === 0 || next.v === 0) {
        return { h: prev.h, s: next.s, v: next.v };
      }
      return next;
    });
  }, [customAccent.r, customAccent.g, customAccent.b]);

  useEffect(() => {
    return () => {
      if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
    };
  }, []);

  const commitColorImmediate = useCallback(
    (color: RgbColor, source: 'rgb' | 'wallpaper') => {
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
      pendingColorRef.current = null;
      setCustomAccent({
        r: clampByte(color.r),
        g: clampByte(color.g),
        b: clampByte(color.b),
        source,
      });
    },
    [setCustomAccent],
  );

  const scheduleColorCommit = useCallback(
    (color: RgbColor, source: 'rgb' | 'wallpaper') => {
      pendingColorRef.current = { color, source };
      if (rafRef.current !== null) return;
      rafRef.current = requestAnimationFrame(() => {
        rafRef.current = null;
        const pending = pendingColorRef.current;
        if (!pending) return;
        pendingColorRef.current = null;
        setCustomAccent({
          r: clampByte(pending.color.r),
          g: clampByte(pending.color.g),
          b: clampByte(pending.color.b),
          source: pending.source,
        });
      });
    },
    [setCustomAccent],
  );

  // Decode wallpaper into an offscreen pixel buffer whenever the wallpaper tab opens or wallpaper changes
  useEffect(() => {
    if (panelMode !== 'wallpaper') return;
    if (!sampleUrl) {
      setWpSample(null);
      setWpPalette([]);
      setWpError(null);
      setWpLoading(false);
      setPickedPoint(null);
      return;
    }
    let cancelled = false;
    setWpLoading(true);
    setWpError(null);
    void loadWallpaperCanvasSample(sampleUrl, 360)
      .then((sample) => {
        if (cancelled) return;
        setWpSample(sample);
        setWpPalette(extractWallpaperPalette(sample, 8));
        setWpLoading(false);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setWpSample(null);
        setWpPalette([]);
        setWpError(err instanceof Error ? err.message : 'Could not sample background image.');
        setWpLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [panelMode, sampleUrl]);

  const applyHsvDrag = useCallback(
    (nextHsv: HsvColor, immediate = false) => {
      setHsv(nextHsv);
      const rgb = hsvToRgb(nextHsv.h, nextHsv.s, nextHsv.v);
      setHexDraft(rgbToHex(rgb.r, rgb.g, rgb.b));
      if (immediate) commitColorImmediate(rgb, 'rgb');
      else scheduleColorCommit(rgb, 'rgb');
    },
    [commitColorImmediate, scheduleColorCommit],
  );

  const updateSvFromPointer = useCallback(
    (clientX: number, clientY: number, immediate = false) => {
      const box = svRef.current?.getBoundingClientRect();
      if (!box || box.width <= 0 || box.height <= 0) return;
      const s = Math.max(0, Math.min(1, (clientX - box.left) / box.width));
      const v = Math.max(0, Math.min(1, 1 - (clientY - box.top) / box.height));
      applyHsvDrag({ h: hsv.h, s, v }, immediate);
    },
    [hsv.h, applyHsvDrag],
  );

  const updateHueFromPointer = useCallback(
    (clientX: number, immediate = false) => {
      const bar = hueRef.current?.getBoundingClientRect();
      if (!bar || bar.width <= 0) return;
      const ratio = Math.max(0, Math.min(1, (clientX - bar.left) / bar.width));
      applyHsvDrag({ h: ratio * 360, s: hsv.s, v: hsv.v }, immediate);
    },
    [hsv.s, hsv.v, applyHsvDrag],
  );

  const updateChannel = (channel: 'r' | 'g' | 'b', rawVal: number) => {
    const next: RgbColor = {
      r: channel === 'r' ? clampByte(rawVal) : customAccent.r,
      g: channel === 'g' ? clampByte(rawVal) : customAccent.g,
      b: channel === 'b' ? clampByte(rawVal) : customAccent.b,
    };
    commitColorImmediate(next, 'rgb');
  };

  const sampleAtStagePointer = useCallback(
    (clientX: number, clientY: number): { x: number; y: number; color: RgbColor } | null => {
      if (!wpSample) return null;
      const rect = wpStageRef.current?.getBoundingClientRect();
      if (!rect || rect.width <= 0 || rect.height <= 0) return null;
      const nx = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
      const ny = Math.max(0, Math.min(1, (clientY - rect.top) / rect.height));
      const color = sampleWallpaperColorAt(
        wpSample,
        nx,
        ny,
        rect.width / rect.height,
        wallpaper.focalX,
        wallpaper.focalY,
      );
      return { x: nx, y: ny, color };
    },
    [wpSample, wallpaper.focalX, wallpaper.focalY],
  );

  const handleToggleMode = (mode: 'rgb' | 'wallpaper') => {
    if (panelMode === mode) {
      setPanelMode(null);
      return;
    }
    setPanelMode(mode);
    if (mode === 'rgb' && accent !== 'custom') {
      setAccent('custom');
    }
  };

  const handleEyeDropper = async () => {
    const Ctor = getEyeDropperCtor();
    if (!Ctor) return;
    try {
      const result = await new Ctor().open();
      const parsed = hexToRgb(result.sRGBHex);
      if (parsed) commitColorImmediate(parsed, 'rgb');
    } catch {
      // User cancelled native eyedropper
    }
  };

  const hasNativeEyeDropper = Boolean(getEyeDropperCtor());

  return (
    <div className="set-sec">
      <div className="acc-head-row">
        <div className="lab" style={{ margin: 0 }}>Accent</div>
        {accent === 'custom' ? (
          <span className="acc-live-badge">
            <i
              aria-hidden="true"
              style={{ background: `rgb(${customAccent.r} ${customAccent.g} ${customAccent.b})` }}
            />
            <code>{customHex}</code>
            <span>{customAccent.source === 'wallpaper' ? 'Background' : 'RGB'}</span>
          </span>
        ) : null}
      </div>

      <div className="acc-swatch-bar">
        <div className="swatches" role="radiogroup" aria-label="Accent">
          {PRESET_ACCENT_OPTIONS.map((option) => (
            <Tip key={option.value} label={option.label}>
              <button
                type="button"
                role="radio"
                aria-checked={accent === option.value}
                aria-label={option.label}
                data-accent={option.value}
                onClick={() => {
                  setAccent(option.value);
                  setPanelMode(null);
                }}
                className="swt"
              />
            </Tip>
          ))}

          <span className="swt-sep" aria-hidden="true" />

          <Tip label={accent === 'custom' ? `Custom (${customHex})` : 'Custom RGB color'}>
            <button
              type="button"
              role="radio"
              aria-checked={accent === 'custom'}
              aria-label="Custom accent color"
              className={`swt swt-custom${accent === 'custom' ? ' is-active' : ''}`}
              style={
                accent === 'custom'
                  ? ({
                      background: `rgb(${customAccent.r} ${customAccent.g} ${customAccent.b})`,
                      color: `rgb(${customInk})`,
                      '--c-accent': `${customAccent.r} ${customAccent.g} ${customAccent.b}`,
                    } as React.CSSProperties)
                  : undefined
              }
              onClick={() => {
                if (accent !== 'custom') setAccent('custom');
                setPanelMode((prev) =>
                  prev === null ? (customAccent.source === 'wallpaper' ? 'wallpaper' : 'rgb') : null,
                );
              }}
            >
              {accent === 'custom' ? (
                customAccent.source === 'wallpaper' ? (
                  <Pipette className="ic" aria-hidden="true" />
                ) : (
                  <SlidersHorizontal className="ic" aria-hidden="true" />
                )
              ) : null}
            </button>
          </Tip>
        </div>

        <div className="acc-mode-acts">
          <button
            type="button"
            className={`acc-mode-btn${panelMode === 'rgb' ? ' on' : ''}`}
            aria-expanded={panelMode === 'rgb'}
            onClick={() => handleToggleMode('rgb')}
          >
            <SlidersHorizontal className="ic" aria-hidden="true" />
            Custom RGB
          </button>
          <button
            type="button"
            className={`acc-mode-btn${panelMode === 'wallpaper' ? ' on' : ''}`}
            aria-expanded={panelMode === 'wallpaper'}
            onClick={() => handleToggleMode('wallpaper')}
          >
            <Pipette className="ic" aria-hidden="true" />
            From background
          </button>
        </div>
      </div>

      {panelMode === 'rgb' ? (
        <div className="acc-studio">
          <div className="acc-studio-head">
            <span className="acc-studio-title">Custom RGB accent</span>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              {hasNativeEyeDropper ? (
                <Tip label="Pick color from screen">
                  <button
                    type="button"
                    className="btn ghost xs"
                    onClick={() => void handleEyeDropper()}
                    style={{ gap: 4 }}
                  >
                    <Pipette className="ic" style={{ width: 12, height: 12 }} aria-hidden="true" />
                    Eyedropper
                  </button>
                </Tip>
              ) : null}
              <button
                type="button"
                className="ib xs"
                aria-label="Close custom color picker"
                onClick={() => setPanelMode(null)}
              >
                <X className="ic" aria-hidden="true" />
              </button>
            </div>
          </div>

          <div className="acc-rgb-grid">
            <div className="acc-spectrum-col">
              <div
                ref={svRef}
                className="acc-sv-box"
                style={{ backgroundColor: `hsl(${Math.round(hsv.h)} 100% 50%)` }}
                role="slider"
                tabIndex={0}
                aria-label="Color saturation and brightness"
                aria-valuetext={`${customHex} (R ${customAccent.r}, G ${customAccent.g}, B ${customAccent.b})`}
                onPointerDown={(event) => {
                  if (event.button !== 0) return;
                  event.currentTarget.setPointerCapture(event.pointerId);
                  updateSvFromPointer(event.clientX, event.clientY, true);
                }}
                onPointerMove={(event) => {
                  if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
                  updateSvFromPointer(event.clientX, event.clientY, false);
                }}
                onPointerUp={(event) => {
                  if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
                  event.currentTarget.releasePointerCapture(event.pointerId);
                  updateSvFromPointer(event.clientX, event.clientY, true);
                }}
                onKeyDown={(event) => {
                  const step = event.shiftKey ? 0.08 : 0.025;
                  if (event.key === 'ArrowRight') {
                    event.preventDefault();
                    applyHsvDrag({ ...hsv, s: Math.min(1, hsv.s + step) }, true);
                  } else if (event.key === 'ArrowLeft') {
                    event.preventDefault();
                    applyHsvDrag({ ...hsv, s: Math.max(0, hsv.s - step) }, true);
                  } else if (event.key === 'ArrowUp') {
                    event.preventDefault();
                    applyHsvDrag({ ...hsv, v: Math.min(1, hsv.v + step) }, true);
                  } else if (event.key === 'ArrowDown') {
                    event.preventDefault();
                    applyHsvDrag({ ...hsv, v: Math.max(0, hsv.v - step) }, true);
                  }
                }}
              >
                <span
                  className="acc-sv-thumb"
                  style={{
                    left: `${hsv.s * 100}%`,
                    top: `${(1 - hsv.v) * 100}%`,
                    background: `rgb(${customAccent.r} ${customAccent.g} ${customAccent.b})`,
                  }}
                />
              </div>

              <div
                ref={hueRef}
                className="acc-hue-bar"
                role="slider"
                tabIndex={0}
                aria-label="Hue"
                aria-valuemin={0}
                aria-valuemax={360}
                aria-valuenow={Math.round(hsv.h)}
                onPointerDown={(event) => {
                  if (event.button !== 0) return;
                  event.currentTarget.setPointerCapture(event.pointerId);
                  updateHueFromPointer(event.clientX, true);
                }}
                onPointerMove={(event) => {
                  if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
                  updateHueFromPointer(event.clientX, false);
                }}
                onPointerUp={(event) => {
                  if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
                  event.currentTarget.releasePointerCapture(event.pointerId);
                  updateHueFromPointer(event.clientX, true);
                }}
                onKeyDown={(event) => {
                  const step = event.shiftKey ? 15 : 5;
                  if (event.key === 'ArrowRight' || event.key === 'ArrowUp') {
                    event.preventDefault();
                    applyHsvDrag({ ...hsv, h: (hsv.h + step) % 360 }, true);
                  } else if (event.key === 'ArrowLeft' || event.key === 'ArrowDown') {
                    event.preventDefault();
                    applyHsvDrag({ ...hsv, h: (hsv.h - step + 360) % 360 }, true);
                  }
                }}
              >
                <span
                  className="acc-hue-thumb"
                  style={{
                    left: `${(hsv.h / 360) * 100}%`,
                    background: `hsl(${Math.round(hsv.h)} 100% 50%)`,
                  }}
                />
              </div>
            </div>

            <div className="acc-channels-col">
              <div className="acc-hex-row">
                <span
                  className="acc-preview-chip"
                  style={{
                    background: `rgb(${customAccent.r} ${customAccent.g} ${customAccent.b})`,
                    color: `rgb(${customInk})`,
                  }}
                  title={`rgb(${customAccent.r}, ${customAccent.g}, ${customAccent.b})`}
                >
                  Aa
                </span>
                <div className="acc-hex-wrap">
                  <label htmlFor="accent-hex-input" className="acc-mini-lab">HEX</label>
                  <input
                    id="accent-hex-input"
                    type="text"
                    className="acc-hex-input"
                    value={hexDraft}
                    maxLength={7}
                    spellCheck={false}
                    autoComplete="off"
                    onChange={(event) => {
                      const raw = event.target.value.toUpperCase();
                      setHexDraft(raw);
                      const cleaned = raw.trim().replace(/^#/, '');
                      if (cleaned.length === 6) {
                        const parsed = hexToRgb(cleaned);
                        if (parsed) commitColorImmediate(parsed, 'rgb');
                      }
                    }}
                    onBlur={() => {
                      const parsed = hexToRgb(hexDraft);
                      if (parsed) {
                        commitColorImmediate(parsed, 'rgb');
                        setHexDraft(rgbToHex(parsed.r, parsed.g, parsed.b));
                      } else {
                        setHexDraft(customHex);
                      }
                    }}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter') {
                        const parsed = hexToRgb(hexDraft);
                        if (parsed) {
                          commitColorImmediate(parsed, 'rgb');
                          setHexDraft(rgbToHex(parsed.r, parsed.g, parsed.b));
                        } else {
                          setHexDraft(customHex);
                        }
                      }
                    }}
                  />
                </div>
                <label className="acc-native-picker" title="Open system color picker">
                  <input
                    type="color"
                    value={customHex}
                    aria-label="System color picker"
                    onChange={(event) => {
                      const parsed = hexToRgb(event.target.value);
                      if (parsed) commitColorImmediate(parsed, 'rgb');
                    }}
                  />
                  <span>Picker</span>
                </label>
              </div>

              {(
                [
                  {
                    key: 'r' as const,
                    label: 'R',
                    value: customAccent.r,
                    grad: `linear-gradient(90deg, rgb(0 ${customAccent.g} ${customAccent.b}), rgb(255 ${customAccent.g} ${customAccent.b}))`,
                  },
                  {
                    key: 'g' as const,
                    label: 'G',
                    value: customAccent.g,
                    grad: `linear-gradient(90deg, rgb(${customAccent.r} 0 ${customAccent.b}), rgb(${customAccent.r} 255 ${customAccent.b}))`,
                  },
                  {
                    key: 'b' as const,
                    label: 'B',
                    value: customAccent.b,
                    grad: `linear-gradient(90deg, rgb(${customAccent.r} ${customAccent.g} 0), rgb(${customAccent.r} ${customAccent.g} 255))`,
                  },
                ]
              ).map((ch) => (
                <div key={ch.key} className="acc-chan-row">
                  <span className={`acc-chan-tag ch-${ch.key}`}>{ch.label}</span>
                  <input
                    type="range"
                    min={0}
                    max={255}
                    step={1}
                    value={ch.value}
                    aria-label={`${ch.label} channel`}
                    className="acc-chan-slider"
                    style={{ ['--chan-grad' as string]: ch.grad }}
                    onChange={(event) => updateChannel(ch.key, Number(event.target.value))}
                  />
                  <input
                    type="number"
                    min={0}
                    max={255}
                    value={ch.value}
                    aria-label={`${ch.label} numeric value`}
                    className="acc-chan-num"
                    onChange={(event) => {
                      const n = Number(event.target.value);
                      if (Number.isFinite(n)) updateChannel(ch.key, n);
                    }}
                  />
                </div>
              ))}
            </div>
          </div>
        </div>
      ) : null}

      {panelMode === 'wallpaper' ? (
        <div className="acc-studio">
          <div className="acc-studio-head">
            <span className="acc-studio-title">Pick color from background image</span>
            <button
              type="button"
              className="ib xs"
              aria-label="Close background color picker"
              onClick={() => setPanelMode(null)}
            >
              <X className="ic" aria-hidden="true" />
            </button>
          </div>

          {!wallpaperAsset || !sampleUrl ? (
            <div className="acc-wp-empty">
              <ImagePlus className="ic" aria-hidden="true" />
              <div>
                <b>No background image loaded</b>
                <p>
                  Choose a background image in the section below, then extract its palette or sample any pixel directly.
                </p>
              </div>
            </div>
          ) : (
            <div className="acc-wp-body">
              <div className="acc-wp-palette-block">
                <div className="acc-wp-subhead">
                  <span>Extracted palette</span>
                  <span className="acc-wp-fname" title={wallpaperAsset.originalName}>
                    {wallpaperAsset.originalName}
                  </span>
                </div>
                {wpLoading ? (
                  <div className="acc-wp-status">
                    <Loader2 className="ic spin" aria-hidden="true" />
                    <span>Analyzing background colors…</span>
                  </div>
                ) : wpError ? (
                  <p className="acc-wp-err">{wpError}</p>
                ) : wpPalette.length > 0 ? (
                  <div className="acc-wp-swatches" role="radiogroup" aria-label="Colors from background image">
                    {wpPalette.map((sw, idx) => {
                      const active =
                        accent === 'custom' &&
                        customAccent.r === sw.r &&
                        customAccent.g === sw.g &&
                        customAccent.b === sw.b;
                      return (
                        <Tip key={`${sw.hex}-${idx}`} label={`${sw.hex} · rgb(${sw.r}, ${sw.g}, ${sw.b})`}>
                          <button
                            type="button"
                            role="radio"
                            aria-checked={active}
                            aria-label={`Background color ${sw.hex}`}
                            className="acc-wp-sw"
                            style={{
                              background: `rgb(${sw.r} ${sw.g} ${sw.b})`,
                              ['--sw-c' as string]: `${sw.r} ${sw.g} ${sw.b}`,
                            }}
                            onClick={() => {
                              commitColorImmediate(sw, 'wallpaper');
                              const rect = wpStageRef.current?.getBoundingClientRect();
                              if (wpSample && rect && rect.width > 0 && rect.height > 0) {
                                setPickedPoint(
                                  imageCoordToCoverCoord(
                                    wpSample,
                                    sw.x,
                                    sw.y,
                                    rect.width / rect.height,
                                    wallpaper.focalX,
                                    wallpaper.focalY,
                                  ),
                                );
                              } else {
                                setPickedPoint(null);
                              }
                            }}
                          />
                        </Tip>
                      );
                    })}
                  </div>
                ) : null}
              </div>

              <div className="acc-wp-eyedrop-block">
                <div className="acc-wp-subhead">
                  <span>Direct color picker</span>
                  <span>Click or drag anywhere on the image</span>
                </div>
                <div
                  ref={wpStageRef}
                  className={`acc-wp-stage${wpSample ? ' ready' : ''}`}
                  onPointerDown={(event) => {
                    if (event.button !== 0 || !wpSample) return;
                    event.currentTarget.setPointerCapture(event.pointerId);
                    const hit = sampleAtStagePointer(event.clientX, event.clientY);
                    if (hit) {
                      setPickedPoint({ x: hit.x, y: hit.y });
                      setHoverProbe(hit);
                      commitColorImmediate(hit.color, 'wallpaper');
                    }
                  }}
                  onPointerMove={(event) => {
                    if (!wpSample) return;
                    const hit = sampleAtStagePointer(event.clientX, event.clientY);
                    if (!hit) return;
                    setHoverProbe(hit);
                    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
                      setPickedPoint({ x: hit.x, y: hit.y });
                      scheduleColorCommit(hit.color, 'wallpaper');
                    }
                  }}
                  onPointerUp={(event) => {
                    if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
                    event.currentTarget.releasePointerCapture(event.pointerId);
                    const hit = sampleAtStagePointer(event.clientX, event.clientY);
                    if (hit) {
                      setPickedPoint({ x: hit.x, y: hit.y });
                      commitColorImmediate(hit.color, 'wallpaper');
                    }
                  }}
                  onPointerLeave={() => {
                    setHoverProbe(null);
                  }}
                >
                  <img
                    src={sampleUrl}
                    alt="Sample accent color from background"
                    className="acc-wp-img"
                    style={{
                      objectPosition: `${wallpaper.focalX}% ${wallpaper.focalY}%`,
                    }}
                    draggable={false}
                  />
                  {pickedPoint ? (
                    <span
                      className="acc-wp-pin"
                      aria-hidden="true"
                      style={{
                        left: `${pickedPoint.x * 100}%`,
                        top: `${pickedPoint.y * 100}%`,
                        background: `rgb(${customAccent.r} ${customAccent.g} ${customAccent.b})`,
                      }}
                    />
                  ) : null}
                  {hoverProbe ? (
                    <div
                      className="acc-wp-loupe"
                      aria-hidden="true"
                      style={{
                        left: `${Math.max(16, Math.min(84, hoverProbe.x * 100))}%`,
                        top: hoverProbe.y < 0.28 ? `${hoverProbe.y * 100 + 10}%` : `${hoverProbe.y * 100 - 10}%`,
                        transform: hoverProbe.y < 0.28 ? 'translate(-50%, 6px)' : 'translate(-50%, -100%)',
                      }}
                    >
                      <i
                        style={{
                          background: `rgb(${hoverProbe.color.r} ${hoverProbe.color.g} ${hoverProbe.color.b})`,
                        }}
                      />
                      <span>{rgbToHex(hoverProbe.color.r, hoverProbe.color.g, hoverProbe.color.b)}</span>
                    </div>
                  ) : null}
                </div>
              </div>

              <div className="acc-wp-foot">
                <div className="acc-wp-current">
                  <span
                    className="acc-wp-current-dot"
                    style={{
                      background: `rgb(${customAccent.r} ${customAccent.g} ${customAccent.b})`,
                    }}
                  />
                  <code>{customHex}</code>
                  <span>rgb({customAccent.r}, {customAccent.g}, {customAccent.b})</span>
                </div>
                <button
                  type="button"
                  className="btn ghost xs"
                  onClick={() => setPanelMode('rgb')}
                  style={{ gap: 4 }}
                >
                  <SlidersHorizontal className="ic" style={{ width: 12, height: 12 }} aria-hidden="true" />
                  Fine-tune RGB
                </button>
              </div>
            </div>
          )}
        </div>
      ) : null}
    </div>
  );
}
