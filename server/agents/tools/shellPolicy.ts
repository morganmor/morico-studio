import type { ShellKind } from '../../../shared/shellConfig.js';
import {
  evaluateShellListCommand,
  type SessionShellListConfig,
  type ShellListEvaluation,
} from '../../../shared/shellList.js';
import { getSessionShellList } from '../harness-state.js';
import {
  detectDangerousCommand,
  type DangerousCommandMatch,
} from './dangerousCommands.js';

export type SessionShellPolicyResult =
  | {
      allowed: false;
      hardBlocked: true;
      errorCode: 'shell_list_blocked';
      refusalText: string;
      listEval: ShellListEvaluation;
      dangerMatch: null;
      config: SessionShellListConfig;
    }
  | {
      allowed: true;
      hardBlocked: false;
      listEval: ShellListEvaluation;
      dangerMatch: DangerousCommandMatch | null;
      config: SessionShellListConfig;
    };

/**
 * Annotates each Shell List entry with any matching `dangerousCommands.ts` rule
 * so the UI can warn the user that the command will still require explicit approval.
 */
export function annotateShellListDanger(config: SessionShellListConfig): SessionShellListConfig {
  return {
    enabled: config.enabled === true,
    entries: config.entries.map((entry) => {
      const match = detectDangerousCommand(entry.command);
      return {
        id: entry.id,
        command: entry.command,
        enabled: entry.enabled === true,
        createdAt: entry.createdAt,
        ...(match
          ? {
              danger: {
                id: match.id,
                category: match.category,
                description: match.description,
              },
            }
          : {}),
      };
    }),
  };
}

export function formatShellListRefusal(
  commandLine: string,
  evaluation: ShellListEvaluation,
  config: SessionShellListConfig,
): string {
  const preview = commandLine.replace(/\s+/g, ' ').trim().slice(0, 180);
  const activeCommands = config.entries.filter((entry) => entry.enabled).map((entry) => entry.command);

  const lines: string[] = [
    `SHELL LIST BLOCKED — Command rejected by this session's Shell List policy: "${preview}".`,
  ];

  if (evaluation.detail) {
    lines.push(`Reason: ${evaluation.detail}`);
  }

  if (activeCommands.length === 0) {
    lines.push(
      'Allowed commands in this session: (none — Shell List is ON with 0 active commands, so all shell execution is blocked).',
    );
  } else {
    const listed = activeCommands.slice(0, 25).map((cmd) => `\`${cmd}\``).join(', ');
    const more = activeCommands.length > 25 ? `, +${activeCommands.length - 25} more` : '';
    lines.push(`Allowed command prefixes in this session: ${listed}${more}.`);
  }

  lines.push(
    'Nothing was executed. Send a single allowed command without chaining (`&&`, `||`, `;`, `|`, `&`), redirects (`>`, `<`), or subshells (`$(...)`, `` ` ``). Use dedicated file tools (`agent__read_file`, `agent__grep`, `agent__edit_file`, etc.) instead of shell workarounds, or ask the user to update Shell Config for this session.',
  );
  return lines.join('\n');
}

/**
 * Unified Shell List + `dangerousCommands.ts` evaluation for a session.
 * 1. When Shell List is enabled for this session, strictly enforces single-command
 *    syntax + allowlist prefix matching (hard reject on violation).
 * 2. Always runs `detectDangerousCommand` afterwards so destructive/escape patterns
 *    remain guarded even for allowlisted command prefixes.
 */
export function evaluateSessionShellPolicy(params: {
  sessionId?: string;
  commandLine: string;
  workspaceRoot?: string;
  cwdAbsolute?: string;
  shellKind?: ShellKind;
}): SessionShellPolicyResult {
  const config = getSessionShellList(params.sessionId);
  const listEval = evaluateShellListCommand(params.commandLine, config, {
    shellKind: params.shellKind,
  });

  if (!listEval.allowed) {
    return {
      allowed: false,
      hardBlocked: true,
      errorCode: 'shell_list_blocked',
      refusalText: formatShellListRefusal(params.commandLine, listEval, config),
      listEval,
      dangerMatch: null,
      config,
    };
  }

  let dangerMatch = detectDangerousCommand(
    params.commandLine,
    params.workspaceRoot,
    params.cwdAbsolute,
  );
  if (!dangerMatch && listEval.tokens && listEval.tokens.length > 0) {
    const normalizedArgv = listEval.tokens.join(' ');
    if (normalizedArgv !== params.commandLine) {
      dangerMatch = detectDangerousCommand(
        normalizedArgv,
        params.workspaceRoot,
        params.cwdAbsolute,
      );
    }
  }
  return {
    allowed: true,
    hardBlocked: false,
    listEval,
    dangerMatch,
    config,
  };
}
