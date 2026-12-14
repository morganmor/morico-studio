export type ShellKind = 'bash' | 'powershell';

export const SHELL_KINDS: readonly ShellKind[] = ['bash', 'powershell'] as const;

export const SHELL_LABELS: Readonly<Record<ShellKind, string>> = {
  bash: 'Bash',
  powershell: 'PowerShell',
};

export const SHELL_TOOL_WIRE_NAMES: readonly string[] = [
  'agent__shell_run',
  'agent__shell_background',
  'agent__shell_wait',
] as const;

export function isShellKind(raw: unknown): raw is ShellKind {
  return raw === 'bash' || raw === 'powershell';
}

export function defaultShellKindForPlatform(platform: string): ShellKind {
  return platform === 'win32' ? 'powershell' : 'bash';
}

export function normalizeShellKind(raw: unknown, fallback: ShellKind = 'powershell'): ShellKind {
  if (raw === 'bash' || raw === 'powershell') return raw;
  return fallback;
}

export interface ShellOptionStatus {
  kind: ShellKind;
  label: string;
  available: boolean;
  executable: string | null;
  variant: string | null;
}

export interface ShellConfigView {
  shell: ShellKind;
  defaultShell: ShellKind;
  platform: string;
  active: ShellOptionStatus;
  options: ShellOptionStatus[];
}
