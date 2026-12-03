/**
 * Shared browser UI utility helpers (canonical single source of truth
 * deduplicated across Thread, ProjectTreePanel, ImageEditorModal, importExport,
 * ImageStudio, and Gallery).
 */

export function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export function downloadImage(url: string, prompt: string): void {
  const slug =
    prompt
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 40) || 'image';
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = `moriko-${slug}.jpg`;
  anchor.click();
}
