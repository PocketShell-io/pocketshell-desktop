import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';

/**
 * The two definition-of-done greps from , executed rather
 * than remembered.
 *
 * They are the kind of rule that decays the moment it lives only in a doc: the
 * emoji this app spent a pass removing were added one at a time, each of them
 * locally reasonable. Here they fail a test run instead.
 */

const RENDERER = resolve(__dirname, '..', '..', 'src', 'renderer');
// The shared UI source lives in the @pocketshell/core sibling since the
// interface moved into core; labels below still read `packages/ui/src/…`
// because they are relative to this root.
const UI_SOURCE = resolve(__dirname, '..', '..', '..', 'pocketshell-core', 'packages', 'ui', 'src');

function files(dir: string, ext: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...files(full, ext));
    else if (name.endsWith(ext)) out.push(full);
  }
  return out.sort();
}

function vueFiles(dir: string): string[] {
  return files(dir, '.vue');
}

/** Repo-relative, forward-slashed, so assertion output is readable anywhere. */
function rel(file: string): string {
  const fromRenderer = relative(RENDERER, file);
  if (!fromRenderer.startsWith('..')) return fromRenderer.split(sep).join('/');
  return `packages/ui/src/${relative(UI_SOURCE, file).split(sep).join('/')}`;
}

function vueSourceFiles(): string[] {
  return [...vueFiles(RENDERER), ...vueFiles(UI_SOURCE)];
}

function tsSourceFiles(): string[] {
  return [...files(RENDERER, '.ts'), ...files(UI_SOURCE, '.ts')];
}

/**
 * Lines of `file` with every comment body blanked out: line comments,
 * block comments, and HTML comments alike. Newlines are preserved so
 * reported line numbers still point at the real line. Both gates exempt
 * comments: a comment explaining which glyph was removed must not itself
 * trip the rule.
 */
function codeLines(source: string): { line: number; text: string }[] {
  const blank = (m: string): string => m.replace(/[^\n]/g, ' ');
  const stripped = source
    .replace(/<!--[\s\S]*?-->/g, blank)
    .replace(/\/\*[\s\S]*?\*\//g, blank)
    .replace(/(^|[^:])\/\/[^\n]*/g, (m, lead: string) => lead + ' '.repeat(m.length - lead.length));
  return stripped.split('\n').map((text, i) => ({ line: i + 1, text }));
}

describe('design gates', () => {
  /**
   * Gate 1 — colour tokens. Raw six-digit hex belongs to the token block in
   * App.vue and to TerminalView's Campbell theme, which is a terminal palette
   * rather than a UI colour. Everywhere else uses `var(--…)`.
   */
  it('has no raw hex colours outside App.vue and TerminalView.vue', () => {
    const allowed = new Set(['components/TerminalView.vue']);
    // CSS `var(--token, #hex)` fallbacks still read the token; only standalone
    // raw hex literals are violations.
    const stripVarFallback = (src: string): string =>
      src.replace(/var\(--[a-zA-Z0-9-]+\s*,\s*#[0-9a-fA-F]{6}\)/g, 'var(--token)');
    const offenders = vueSourceFiles()
      .filter((f) => !allowed.has(rel(f)))
      .filter((f) => /#[0-9a-fA-F]{6}/.test(stripVarFallback(readFileSync(f, 'utf8'))))
      .map(rel);
    expect(offenders).toEqual([]);
  });

  /**
   * Gate 1b — the same rule for renderer .ts modules, added when themes became
   * data. `themes.ts` is the DESIGNATED second home for colour literals — a
   * theme record is a palette, which is the one kind of code whose entire job
   * is colour values, and tests/unit/themes.test.ts holds every record to the
   * parity and contrast gates. Everything else in .ts (stores, composables,
   * the CodeMirror theme) reads tokens, exactly as components do; a hex
   * appearing there is a palette escaping its registry.
   */
  it('has no raw hex colours in renderer .ts outside themes.ts', () => {
    const allowed = new Set([
      'packages/ui/src/themes.ts',
      // Terminal link hover falls back to `#ffffff` only when xterm's own
      // theme object has no foreground colour — same terminal-palette boundary
      // as TerminalView.vue.
      'packages/ui/src/app/terminalLinkHover.ts',
    ]);
    const offenders = tsSourceFiles()
      .filter((f) => !allowed.has(rel(f)))
      .filter((f) => /#[0-9a-fA-F]{6}/.test(readFileSync(f, 'utf8')))
      .map(rel);
    expect(offenders).toEqual([]);
  });

  /**
   * Gate 2 — no character-as-icon. Every glyph doing an icon's job is a real
   * inline SVG via AppIcon, inheriting currentColor.
   *
   * Exempt, deliberately:
   *   - code comments, which is why comment bodies are blanked first;
   *   - `TerminalView.vue`, whose glyphs come from the remote program;
   *   - `↑` / `↓` inside the composer's keyboard-shortcut tooltip copy, the
   *     one arrow that survives as text because it IS text.
   * The `·` `…` `—` `–` `~` `/` family is not in the set at all: that is
   * punctuation and displayed path text, not iconography.
   */
  it('has no character-as-icon glyphs in renderer templates', () => {
    const BANNED = /[▸▾▼▶◀◁▷△▽←→↑↓☰⟳✕✖✗✓⌘●📁📄↪🔧📎]/u;
    const EXEMPT_FILES = new Set(['components/TerminalView.vue']);
    /** `↑`/`↓` as shortcut copy inside a title attribute — genuine text. */
    const SHORTCUT_COPY = /Ctrl\+Shift\+[↑↓]/u;

    const offenders: string[] = [];
    for (const file of vueSourceFiles()) {
      if (EXEMPT_FILES.has(rel(file))) continue;
      for (const { line, text } of codeLines(readFileSync(file, 'utf8'))) {
        if (!BANNED.test(text)) continue;
        if (SHORTCUT_COPY.test(text) && !BANNED.test(text.replace(/Ctrl\+Shift\+[↑↓]/gu, ''))) {
          continue;
        }
        offenders.push(`${rel(file)}:${line}: ${text.trim()}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  /**
   * Gate 3 — component size: a component over ~1000
   * lines is flagged for extraction with the specific sections named. The
   * flag is this gate; an over-limit file must be listed in EXEMPT with the
   * extraction queue that will bring it under, and a NEW file over the line
   * fails here rather than quietly joining the list.
   *
   * The eight exemptions are the recorded queue, not a licence: TerminalView
   * (was 1846) and the stores' logic already left through this door, and the
   * remaining files shrink the same way — logic first, then template splits.
   */
  it('has no .vue file over 1000 lines without a recorded exemption', () => {
    const MAX_LINES = 1000;
    /** Over-limit files, each with the extraction queue that retires it. */
    const EXEMPT: Record<string, string> = {
      // FileTree crossed the cap when the browsing trail's Back/Forward took
      // their place at the head of the strip's controls. The queue that brings
      // it back under: the row context menu (open/copy/save) and the create
      // flow's naming row each leave for their own component, the way the
      // stores' logic left through this door before.
      'packages/ui/src/app/components/FileTree.vue':
        'extract the row context menu, then the create-flow naming row, into their own components',
      // SessionTreeRowsView crossed the cap when the root headers took the
      // reorder drag and its indicator states beside the folder rows'. The
      // queue that brings it back under, same order FileTree's follows:
      // self-contained pieces leave for their own components.
      'packages/ui/src/app/components/SessionTreeRowsView.vue':
        'extract the agent badge run, then the narrow layout’s session leaves, into their own components',
      'packages/ui/src/app/components/NewSessionDialog.vue':
        'extract the folder browser and agent-launch picker into their own components',
      'packages/ui/src/app/components/PromptComposer.vue':
        'extract the attachment strip and history popover into their own components',
      'packages/ui/src/app/components/SessionTree.vue':
        'extract the header actions and context menus into their own components',
      'packages/ui/src/app/components/TerminalView.vue':
        'extract the link-hover overlay and capture/context menu wiring into their own modules',
      'packages/ui/src/app/views/FilesView.vue':
        'extract the editor toolbar and conflict/save banners into their own components',
      'packages/ui/src/app/views/FolderWorkspaceView.vue':
        'extract the workspace header strip and tab-bar controls into their own components',
      'packages/ui/src/app/views/HostPickerView.vue':
        'extract the gateway-device pairing drawer and host-row actions into their own components',
      'packages/ui/src/app/views/PortPanelView.vue':
        'extract the auto-forward status header and discovered-port table into their own components',
    };
    const offenders = vueSourceFiles()
      .map((f) => ({ file: rel(f), lines: readFileSync(f, 'utf8').split('\n').length }))
      .filter(({ file, lines }) => lines > MAX_LINES && !(file in EXEMPT))
      .map(({ file, lines }) => `${file} (${lines} lines)`);
    expect(offenders).toEqual([]);
  });
});
