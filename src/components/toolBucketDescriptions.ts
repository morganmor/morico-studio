/**
 * Tools Bucket · short panel descriptions (FILE 1 of 2 panel-specific artifacts).
 *
 * Kept deliberately separate from the server's long tool descriptions: the
 * bucket panel shows a single short line per tool card. Keys are wire names;
 * anything unmapped falls back to the first sentence of the server description.
 */
export const TOOL_BUCKET_DESCRIPTIONS: Record<string, string> = {
  // files & search
  'agent__list': 'List workspace files',
  'agent__glob': 'Find files by pattern',
  'agent__grep': 'Regex search in files',
  'agent__search': 'Lexical semantic search',
  'agent__read_file': 'Read file line-by-line',
  'agent__read_all': 'Read folded structure',
  'agent__read_full': 'Read a whole file, uncapped',
  'agent__read_symbol': 'Read one symbol',
  'agent__batch_read': 'Read many files at once',
  // edits
  'agent__edit_file': 'Edit file text region',
  'agent__write': 'Create a new file',
  'agent__overwrite': 'Replace full file content',
  'agent__multi_edit': 'Batch edits in one file',
  'agent__edit_lines': 'Replace a line range',
  'agent__edit_between': 'Edit between anchors',
  'agent__insert_at_line': 'Insert text at a line',
  'agent__apply_patch': 'Apply multi-file patch',
  'agent__rename': 'Rename a file or folder',
  'agent__move': 'Move a file or folder',
  'agent__copy': 'Copy a file or folder',
  'agent__delete': 'Delete a file or folder',
  // shell (the only two command tools + observer)
  'agent__shell_run': 'Run blocking shell command',
  'agent__shell_background': 'Start background shell',
  'agent__shell_wait': 'Wait on a background shell',
  'agent__exec': 'Run sandboxed JS program',
  // todos & goals
  'agent__todo_create': 'Create a standalone todo',
  'agent__todo_update': 'Update todo state',
  'agent__todo_scope_add': 'Request todo scope files',
  'agent__todo_delivery': 'Deliver files to todo (1–50)',
  'agent__todo_list': 'List standalone todos',
  'agent__goal_create': 'Create a goal',
  'agent__goal_update': 'Update a goal',
  'agent__goal_list': 'List goals',
  // planning
  'agent__enter_plan_mode': 'Enter planning mode',
  'agent__exit_plan_mode': 'Exit planning mode',
  'agent__plan_status': 'Check plan-mode locks',
  // network & content
  'agent__fetch': 'Fetch a public URL',
  'agent__download': 'Download a URL to workspace',
  // vault & checkpoints
  'agent__vault_list': 'List vault snapshots',
  'agent__vault_diff': 'Diff a vault snapshot',
  'agent__vault_restore': 'Restore a vault snapshot',
  'agent__checkpoint': 'Snapshot session edits',
  'agent__checkpoint_list': 'List checkpoints',
  'agent__undo': 'Restore last checkpoint',
  // media & visuals
  'agent__image': 'Generate or edit images',
  'agent__image_models': 'List image models',
  'agent__screenshot': 'Screenshot any URL',
  'agent__render_visual': 'Render live HTML visual',
  'agent__vision': 'Ask a vision model',
  'agent__vision_status': 'Vision configuration',
  // UI analysis
  'agent__spatial': 'Analyze UI geometry',
  // reviews & quality
  'agent__review_user': 'Request user review',
  'agent__review_diff': 'Review session changes',
  'agent__verify': 'Verify touched files',
  // coordination
  'agent__ask_user': 'Ask the user questions',
  'agent__harness_choice': 'Resolve frozen output (apologize/continue)',
  'agent__skills': 'Load agent skills',
  'agent__mcp_manage': 'Manage MCP servers',
  'agent__moriko_customize': 'Custom addons & tools',
  'agent__tree_outline': 'Project structure outline',
  'agent__tree_refresh': 'Rebuild structure index',
  // browser family (short verbs; the rest falls back)
  'agent__browser_open': 'Open a browser tab',
  'agent__browser_read': 'Read page text',
  'agent__browser_click': 'Click a page element',
  'agent__browser_type': 'Type into a field',
  'agent__browser_scroll': 'Scroll the page',
  'agent__browser_snapshot': 'Observe page + screenshot',
  'agent__browser_screenshot': 'Capture page PNG',
  'agent__browser_wait': 'Wait for page state',
  'agent__browser_eval': 'Evaluate JS in page',
  'agent__browser_tabs': 'Manage browser tabs',
  'agent__browser_download': 'Capture a file download',
  'agent__browser_pdf': 'Print page to PDF',
  'agent__browser_table': 'Extract a table',
  'agent__browser_inspect': 'Inspect DOM + CSS',
};

/** Short line for a bucket card: curated map first, then a trimmed server description. */
export function toolBucketDescription(entry: { wireName: string; description: string }): string {
  const curated = TOOL_BUCKET_DESCRIPTIONS[entry.wireName];
  if (curated) return curated;
  const firstSentence = entry.description.split(/(?<=[.!?])\s/)[0] ?? entry.description;
  const flat = firstSentence.replace(/\s+/g, ' ').trim();
  return flat.length > 64 ? `${flat.slice(0, 63)}…` : flat || 'Agent tool';
}
