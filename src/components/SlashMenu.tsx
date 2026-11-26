import { useEffect, useRef, useState } from 'react';




export interface SlashCommand {
  
  c: string;
  
  h: string;
  
  builtin: boolean;
  
  argumentHint?: string;
  
  skill?: boolean;
  
  display?: string;
  
  scope?: 'global' | 'workspace' | 'compat';
  
  search?: string;
  
  fill?: string;
}

export interface SlashMenuHandle {
  
  list: SlashCommand[] | null;
  
  sel: number;
  
  key: (event: React.KeyboardEvent<HTMLTextAreaElement>) => boolean;
  
  tabComplete: () => void;
  
  pick: () => void;
  
  runText: (text: string) => boolean;
  
  click: (index: number) => void;
  
  hover: (index: number) => void;
}

interface SlashState {
  list: SlashCommand[] | null;
  sel: number;
}

interface SkillListing {
  name: string;
  displayName?: string;
  description: string;
  scope: 'global' | 'workspace' | 'compat';
}

const clamp = (value: number, min: number, max: number): number => Math.max(min, Math.min(max, value));


export function useSlashMenu(
  draft: string,
  onDraftChange: (value: string) => void,
  onRun: (command: SlashCommand, args: string) => void,
  builtin: SlashCommand[],
): SlashMenuHandle {
  const [state, setState] = useState<SlashState>({ list: null, sel: 0 });
  const addonCommands = useRef<SlashCommand[]>([]);
  const skillCommands = useRef<SlashCommand[]>([]);
  const suppressedDraft = useRef<string | null>(null);
  const skillRows = useRef<SlashCommand[]>([]);
  const [addonTick, setAddonTick] = useState(0);
  const [skillTick, setSkillTick] = useState(0);

  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      try {
        const resp = await fetch('/api/addons/commands');
        if (!resp.ok) return;
        const payload = (await resp.json()) as {
          commands: Array<{ name: string; description: string; argumentHint?: string }>;
        };
        if (cancelled) return;
        addonCommands.current = payload.commands.map((cmd) => ({
          c: `/${cmd.name}`,
          h: cmd.description,
          builtin: false,
          argumentHint: cmd.argumentHint,
        }));
        setAddonTick((tick) => tick + 1);
      } catch {
      }
    };
    void load();
    const onReload = () => void load();
    window.addEventListener('moriko:addons-reloaded', onReload);
    return () => {
      cancelled = true;
      window.removeEventListener('moriko:addons-reloaded', onReload);
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      try {
        const resp = await fetch('/api/skills');
        if (!resp.ok) return;
        const payload = (await resp.json()) as { skills: SkillListing[] };
        if (cancelled) return;
        const rows: SlashCommand[] = payload.skills.map((skill) => {
          const display = skill.displayName?.trim() || skill.name;
          return {
            c: '/skills',
            h: skill.description.replace(/\s+/g, ' ').trim(),
            builtin: false,
            skill: true,
            display,
            scope: skill.scope,
            argumentHint: skill.name,
            search: `${skill.name} ${display} ${skill.description}`.toLowerCase(),
            fill: `/skills ${skill.name} `,
          };
        });
        skillRows.current = rows;
        skillCommands.current = [
          {
            c: '/skills',
            h: payload.skills.length
              ? `${payload.skills.length} skill(s) installed — type to filter`
              : 'No skills installed (~/.moriko-studio/skills or .moriko/skills)',
            builtin: false,
            skill: true,
            argumentHint: '[skill] [args]',
          },
        ];
        setSkillTick((tick) => tick + 1);
      } catch {
      }
    };
    void load();
    const interval = window.setInterval(load, 30_000);
    return () => {
      cancelled = true;
      window.clearInterval(interval);
    };
  }, []);

  const all = useRef<SlashCommand[]>([]);
  all.current = [...builtin, ...addonCommands.current, ...skillCommands.current];
  void skillTick;

  useEffect(() => {
    if (suppressedDraft.current !== null && suppressedDraft.current === draft) {
      if (state.list) setState({ list: null, sel: 0 });
      return;
    }
    suppressedDraft.current = null;

    const skillMatch = /^\/skills(?:\s+([\s\S]*))?$/.exec(draft);
    if (skillMatch) {
      const query = (skillMatch[1] ?? '').trim().toLowerCase();
      const rows = query
        ? skillRows.current.filter((row) => (row.search ?? row.c.toLowerCase()).includes(query))
        : skillRows.current;
      if (rows.length === 0) {
        if (state.list) setState({ list: null, sel: 0 });
        return;
      }
      setState((prev) => ({ list: rows, sel: clamp(prev.sel, 0, rows.length - 1) }));
      return;
    }

    const match = /^\/(\w*)$/.exec(draft);
    if (!match) {
      if (state.list) setState({ list: null, sel: 0 });
      return;
    }
    const prefix = match[1].toLowerCase();
    const filtered = all.current.filter((s) => s.c.slice(1).startsWith(prefix));
    if (filtered.length === 0) {
      if (state.list) setState({ list: null, sel: 0 });
      return;
    }
    setState((prev) => ({ list: filtered, sel: clamp(prev.sel, 0, filtered.length - 1) }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draft, addonTick, skillTick]);

  const close = () => setState({ list: null, sel: 0 });

  const pickIndex = (index: number) => {
    const s = state.list?.[index];
    if (!s) return;
    if (s.fill) {
      suppressedDraft.current = s.fill;
      onDraftChange(s.fill);
      close();
      return;
    }
    onDraftChange('');
    close();
    onRun(s, '');
  };

  const fillFor = (command: SlashCommand): string => command.fill ?? `${command.c} `;

  const runText = (text: string): boolean => {
    const match = /^(\S+)\s*([\s\S]*)$/.exec(text.trim());
    if (!match || !match[1].startsWith('/')) return false;
    const name = match[1].toLowerCase();
    const s = all.current.find((x) => x.c === name);
    if (!s) return false;
    onDraftChange('');
    close();
    onRun(s, match[2].trim());
    return true;
  };

  const handle: SlashMenuHandle = {
    list: state.list,
    sel: state.sel,
    key: (event) => {
      if (!state.list || state.list.length === 0) return false;
      const list = state.list;
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        const sel = (state.sel + (event.key === 'ArrowDown' ? 1 : -1) + list.length) % list.length;
        setState({ list, sel });
        return true;
      }
      if (event.key === 'Tab') {
        event.preventDefault();
        const filled = fillFor(list[state.sel]);
        if (list[state.sel].fill) suppressedDraft.current = filled;
        onDraftChange(filled);
        return true;
      }
      if (event.key === 'Enter') {
        event.preventDefault();
        pickIndex(state.sel);
        return true;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        close();
        return true;
      }
      return false;
    },
    tabComplete: () => {
      if (!state.list) return;
      const filled = fillFor(state.list[state.sel]);
      if (state.list[state.sel].fill) suppressedDraft.current = filled;
      onDraftChange(filled);
    },
    pick: () => pickIndex(state.sel),
    runText,
    click: (index) => pickIndex(index),
    hover: (index) => {
      if (!state.list) return;
      const sel = clamp(index, 0, state.list.length - 1);
      if (sel !== state.sel) setState({ list: state.list, sel });
    },
  };

  return handle;
}


export function SlashMenu({
  list,
  sel,
  onPick,
  onHover,
}: {
  list: SlashCommand[];
  sel: number;
  onPick: (index: number) => void;
  onHover: (index: number) => void;
}) {
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const el = ref.current?.querySelector(`[data-si="${sel}"]`);
    el?.scrollIntoView({ block: 'nearest' });
  }, [sel, list]);

  if (list.length === 0) return null;
  return (
    <div className="slash" ref={ref} role="listbox" aria-label="Commands">
      {list.map((s, i) => (
        <button
          key={s.fill ?? s.c}
          type="button"
          className={s.builtin ? 'si builtin' : 'si'}
          role="option"
          aria-selected={i === sel}
          data-si={i}
          onPointerDown={(event) => event.preventDefault()}
          onClick={() => onPick(i)}
          onMouseEnter={() => onHover(i)}
        >
          <span className="sic" aria-hidden="true">/</span>
          <span className="si-body" style={{ minWidth: 0 }}>
            <b>
              {s.display ?? s.c}
              {s.argumentHint ? <small className="si-arg"> {s.argumentHint}</small> : null}
            </b>
            <small className="si-desc">{s.h}</small>
          </span>
          {s.scope ? <span className="si-scope">{s.scope}</span> : null}
        </button>
      ))}
    </div>
  );
}
