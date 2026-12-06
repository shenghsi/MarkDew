import { compareDiff } from './compare-diff';
import { mergeFileChange } from './file-merge';
import { ChangeSet, Compartment, EditorState, type Text } from '@codemirror/state';
import { EditorView, keymap, lineNumbers, highlightActiveLine } from '@codemirror/view';
import { defaultKeymap, history, historyKeymap, undo, redo } from '@codemirror/commands';
import { markdownKeymap } from '@codemirror/lang-markdown';
import { documentLanguageFor } from './document-language';
import { ensureSyntaxTree, syntaxHighlighting } from '@codemirror/language';
import { classHighlighter } from '@lezer/highlight';
import { invoke, isTauri } from '@tauri-apps/api/core';
import { open, save, ask } from '@tauri-apps/plugin-dialog';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { fromSource, normalize, savedSource, sourceExtensions, sourceField, restoreSource } from './source';
import { markdownReturn, markdownBackspace, exitBlockDown } from './commands';
import { canUseFiles } from './file-guard';
import { livePreview, setEditorActive, editorActiveField, rerenderDiagrams } from './preview';
import { endTableEdit, tableComposing, tableSaveCommand, tableFindCommand, tableHistoryCommand, tableInputView } from './table';
import { find, guardedSearchKeymap, outline, refreshOutline, searchSupport } from './navigation';
import { format, Format } from './formatting';
import { insertTable } from './table-insert';
import { codeBlock } from './code-block-command';
import { editorMenu } from './editor-menu';
import type { CompareHandle } from './diff-view';
import { changeIndicators, setChangeBaseline } from './change-indicators';
import type { DiskSnapshot } from './conflict-view';
import { listTab } from './list-indent';
import { EDITOR_PREFS, EDITOR_PREFS_EVENT, readEditorPref } from './editor-settings';
import { collapseDataUris } from './data-uri-collapse';
import { quickFiles, quickOpen } from './quick-open';
import { linkControls } from './link-controls';
import { linkVersion } from './links';
import { followTarget, headingTarget, linkNavigation, type LinkOpenMode, type LinkTarget } from './link-navigation';
import { TabHistory, type HistoryPosition, type TabHistoryEntry } from './tab-history';
import { textDirection } from './text-direction';
import { webLinkOpener } from './web-links';
import { themeControls, setTheme, ThemeChoice } from './theme';
import { RecoveryListing, RecoveryQueue, recoveryPanel } from './recovery';
import { FileWatcher, FileStatus, fileWarning } from './file-watch';
import { imageDocument, imageBasePath, imagePath, setImagePath } from './images';
import { footnoteField } from './footnotes';
import { insertFootnote, goToFootnote } from './footnote-commands';
import { fileDrops } from './file-drop';
import { fileShortcuts } from './file-shortcuts';
import { DocumentTab, DocumentTabs, documentTabBar, tabDirty, tabName, tabSource } from './document-tabs';
import type { PrintSnapshot } from './print-view';
import { imagePaste } from './image-paste';
import { imageDrops } from './image-drop';
import { copyImageAsset } from './image-assets';
import { clipboardImageControls, droppedImageControls } from './clipboard-assets';
import { toolsPanel } from './tools-panel';
import { moveReferenceChanges, applyReferenceChanges } from './move-references';
import { fileSidebar, getFileName, getParentDir, getSeparator, isPathInsideFolder, SIDEBAR_ALL_FILES_KEY, sidebarShowsAllFiles } from './file-sidebar';
import { wordCount } from './word-count';
import { nativeMenu } from './native-menu';
import { openRequests, OpenBatch } from './open-requests';
import { layoutPreferences } from './layout-preferences';
import { projectFiles } from './project-files';
import { writingSizeControls } from './writing-size';
import { createScrollStabilizer } from './scroll-stabilizer';
import { writingSizeMeasurement } from './writing-size-measure';
import { sidebarSize } from './sidebar-size';
import { outlineDropdown } from './outline-dropdown';
import { initSettings, showSettingsDialog, showAboutDialog, isModalOpen, bindUpdateButton } from './settings';
import { registerUpdateGuard, checkAppUpdates, type UpdateInfo } from './updater';
import { runAutoUpdateCheck } from './auto-update';
import { installWithSavedDocuments } from './update-safety';
import { t, getCurrentLanguage, subscribeLanguageChange } from './i18n';
import './style.css';

document.querySelector('#app')!.innerHTML = `<header><strong>MarkDew</strong><button id="new">New</button><button id="open">Open</button><button id="save">Save</button><button id="save-as">Save As</button><button id="undo">Undo</button><button id="redo">Redo</button><button id="find">Find</button><button id="outline-toggle" aria-pressed="false">Outline</button><button id="source" aria-pressed="false">Source</button><button id="settings" hidden>Settings</button><button id="about" hidden>About</button><button id="check">Check Save</button><span id="status" role="status"></span></header><div class="workspace"><aside id="outline" aria-label="Outline" hidden></aside><main id="editor"></main></div>`;
const emptyPanel = document.createElement('section'); emptyPanel.id = 'empty-document'; emptyPanel.hidden = true;
emptyPanel.setAttribute('aria-label', 'No file open');
{
  const heading = document.createElement('h2'), hint = document.createElement('p'), actions = document.createElement('div');
  const create = document.createElement('button'), choose = document.createElement('button');
  create.type = choose.type = 'button'; create.id = 'empty-new'; choose.id = 'empty-open'; actions.className = 'empty-document-actions';
  create.addEventListener('click', () => document.querySelector<HTMLButtonElement>('#new')?.click());
  choose.addEventListener('click', () => document.querySelector<HTMLButtonElement>('#open')?.click());
  actions.append(create, choose); emptyPanel.append(heading, hint, actions);
  document.querySelector('.workspace')!.append(emptyPanel);
}
const emptyText = () => {
  emptyPanel.querySelector('h2')!.textContent = t('empty.title'); emptyPanel.querySelector('p')!.textContent = t('empty.hint');
  emptyPanel.querySelector('#empty-new')!.textContent = t('empty.new'); emptyPanel.querySelector('#empty-open')!.textContent = t('empty.open');
};
emptyText();
// With no file open, the last tab is a blank placeholder. The editor hides and the empty state shows.
// A path, an edit, or a second tab ends the state.
const noDocument = () => tabs.all.length === 1 && !!tabs.active.placeholder && !tabs.active.path && !tabDirty(tabs.active);
const emptyControls = ['save', 'save-as', 'undo', 'redo', 'find', 'source', 'check', 'print', 'close-document', 'tools-toggle'];
const app = document.querySelector<HTMLElement>('#app')!;
const documentBar = document.createElement('div'); documentBar.className = 'document-bar';
documentBar.setAttribute('role', 'toolbar'); documentBar.setAttribute('aria-label', 'Document'); documentBar.setAttribute('data-tauri-drag-region', '');
const title = document.createElement('span'); title.id = 'document-title';
const countLabel = document.createElement('span'); countLabel.id = 'word-count';
const documentCount = wordCount(countLabel);
window.addEventListener('pagehide', () => documentCount.destroy(), { once: true });
const toolsButton = document.createElement('button'); toolsButton.id = 'tools-toggle'; toolsButton.textContent = 'Tools'; toolsButton.title = 'Tools';
const tools = document.createElement('section'); tools.id = 'tools-panel'; tools.setAttribute('aria-label', 'Document tools'); tools.hidden = true;
const header = document.querySelector('header')!; header.before(documentBar, tools); tools.append(header);
const paneControls = document.createElement('div'); paneControls.className = 'document-pane-controls';
const navControls = document.createElement('div'); navControls.className = 'document-nav-controls'; navControls.hidden = true;
const backButton = document.createElement('button'); backButton.type = 'button'; backButton.id = 'nav-back'; backButton.disabled = true;
backButton.title = 'Back'; backButton.setAttribute('aria-label', 'Back');
const forwardButton = document.createElement('button'); forwardButton.type = 'button'; forwardButton.id = 'nav-forward'; forwardButton.disabled = true;
forwardButton.title = 'Forward'; forwardButton.setAttribute('aria-label', 'Forward');
navControls.append(backButton, forwardButton);
const viewControls = document.createElement('div'); viewControls.className = 'document-view-controls';
const tabContainer = document.createElement('div'); tabContainer.className = 'document-tabs-host';
// The + button opens a new Untitled.md tab. It follows the last tab.
const newTabButton = document.createElement('button'); newTabButton.type = 'button'; newTabButton.id = 'new-tab';
newTabButton.className = 'document-new-tab'; newTabButton.textContent = '+';
newTabButton.title = 'New Tab'; newTabButton.setAttribute('aria-label', 'New Tab');
newTabButton.addEventListener('click', () => document.querySelector<HTMLButtonElement>('#new')?.click());
const outlineButton = document.querySelector<HTMLButtonElement>('#outline-toggle')!;
outlineButton.title = 'Outline'; outlineButton.setAttribute('aria-label', 'Outline');
const outlineMenuButton = document.createElement('button'); outlineMenuButton.id = 'outline-menu';
outlineMenuButton.title = 'Outline'; outlineMenuButton.setAttribute('aria-label', 'Outline');
const filesButton = document.createElement('button'); filesButton.id = 'files-toggle'; filesButton.textContent = 'Files'; filesButton.title = 'Toggle Sidebar'; filesButton.setAttribute('aria-label', 'Toggle Sidebar'); filesButton.setAttribute('aria-pressed', 'false');
const sourceButton = document.querySelector<HTMLButtonElement>('#source')!;
sourceButton.title = 'Source Code Mode'; sourceButton.setAttribute('aria-label', 'Source Mode');
viewControls.append(countLabel, outlineMenuButton, filesButton, toolsButton);
// The tab bar shows each open document, also when only one is open. The title stays hidden.
title.hidden = true;
documentBar.append(paneControls, navControls, title, tabContainer, viewControls);
if (isTauri()) {
  void Promise.resolve(invoke('update_menu_state', { language: getCurrentLanguage() })).catch(() => {});
  let lastToggle = 0;
  const toggleMaximize = () => {
    const now = Date.now();
    if (now - lastToggle < 300) return;
    lastToggle = now;
    void getCurrentWindow().toggleMaximize().catch(() => invoke('toggle_maximize_window'));
  };
  documentBar.addEventListener('mousedown', event => {
    if (event.button !== 0) return;
    const target = event.target as HTMLElement | null;
    if (!target || target.closest('button, input, select, textarea, a, .outline-dropdown')) return;
    if (event.detail > 1) {
      toggleMaximize();
      return;
    }
    void getCurrentWindow().startDragging();
  });
  documentBar.addEventListener('mouseup', event => {
    if (event.button !== 0 || event.detail !== 2) return;
    const target = event.target as HTMLElement | null;
    if (!target || target.closest('button, input, select, textarea, a, .outline-dropdown')) return;
    toggleMaximize();
  });
  documentBar.addEventListener('dblclick', event => {
    if (event.button !== 0) return;
    const target = event.target as HTMLElement | null;
    if (!target || target.closest('button, input, select, textarea, a, .outline-dropdown')) return;
    toggleMaximize();
  });
}
const statusBar = document.createElement('footer'); statusBar.className = 'document-status'; statusBar.hidden = true;
const readButton = document.createElement('button'); readButton.id = 'read-mode'; readButton.textContent = 'Read'; readButton.title = 'Read Mode'; readButton.setAttribute('aria-label', 'Read Mode'); readButton.setAttribute('aria-pressed', 'false');
statusBar.append(readButton, sourceButton, document.querySelector('#status')!); app.append(statusBar);
const outlinePane = document.querySelector<HTMLElement>('#outline')!;
const sidebarHeader = document.createElement('div'); sidebarHeader.className = 'sidebar-header';
const sidebarTitle = document.createElement('span'); sidebarTitle.className = 'sidebar-title';
sidebarTitle.textContent = 'FILES';

const sidebarTabs = document.createElement('div'); sidebarTabs.className = 'sidebar-tabs';
const sidebarTabOutline = document.createElement('button'); sidebarTabOutline.type = 'button';
sidebarTabOutline.className = 'sidebar-tab-btn sidebar-tab-outline'; sidebarTabOutline.title = 'Outline';
sidebarTabOutline.setAttribute('aria-label', 'Outline');
sidebarTabOutline.addEventListener('click', () => { showSidebarView('outline'); });

const sidebarTabFiles = document.createElement('button'); sidebarTabFiles.type = 'button';
sidebarTabFiles.className = 'sidebar-tab-btn sidebar-tab-files'; sidebarTabFiles.title = 'File Tree';
sidebarTabFiles.setAttribute('aria-label', 'File Tree');
sidebarTabFiles.addEventListener('click', () => { showSidebarView('files'); });

sidebarTabs.append(sidebarTabOutline, sidebarTabFiles);
sidebarHeader.append(sidebarTitle, sidebarTabs);
paneControls.append(sidebarHeader);

const outlineContent = document.createElement('div'); outlineContent.className = 'outline-content';
outlinePane.append(outlineContent);
const filesPane = document.createElement('aside'); filesPane.id = 'files'; filesPane.hidden = true; filesPane.setAttribute('aria-label', 'Files');
outlinePane.before(filesPane);
if (isTauri() && /Macintosh|Mac OS X/.test(navigator.userAgent)) document.documentElement.dataset.platform = 'macos';
const layout = layoutPreferences();
// The project folder of this window: the folder it opened with, or the folder it adopted.
// A sidebar folder kept from an earlier launch is not a project, so it records no open files.
let projectRoot = '';
const rememberedFiles = projectFiles();
let rememberedKey = '';
function rememberProjectFiles() {
  if (!isTauri() || !projectRoot || !tabsReady) return;
  const files = tabs.all.map(tab => tab.path).filter(path => path && isPathInsideFolder(path, projectRoot));
  const current = files.includes(tabs.active.path) ? tabs.active.path : '';
  const next = JSON.stringify([projectRoot, files, current]);
  if (next === rememberedKey) return;
  rememberedKey = next; rememberedFiles.set(projectRoot, files, current);
}
const workspace = document.querySelector<HTMLElement>('.workspace')!;
workspace.style.setProperty('--sidebar-width', `${layout.width}px`);
app.style.setProperty('--sidebar-width', `${layout.width}px`);
filesPane.hidden = layout.sidebar !== 'files'; outlinePane.hidden = layout.sidebar !== 'outline';
let sidebarStatus: 'files' | 'outline' = layout.sidebar === 'outline' ? 'outline' : 'files';
let sidebarSizing: ReturnType<typeof sidebarSize> | undefined;
let tabsReady = false;
function syncMenuChecks() {
  if (!isTauri() || !tabsReady) return;
  void Promise.resolve(invoke('update_menu_state', {
    sourceMode: active()?.sourceMode ?? false,
    readMode,
    outline: !outlinePane.hidden,
    language: getCurrentLanguage(),
  })).catch(() => {});
}
const syncSidebarState = () => {
  const open = !filesPane.hidden || !outlinePane.hidden;
  app.dataset.sidebar = open ? 'open' : 'closed';
  documentBar.dataset.sidebar = open ? 'open' : 'closed';
  filesButton.setAttribute('aria-pressed', String(open));
  outlineButton.setAttribute('aria-pressed', String(!outlinePane.hidden));
  sidebarHeader.hidden = !open;
  if (open) {
    const isOutline = !outlinePane.hidden;
    sidebarTitle.textContent = isOutline ? t('sidebar.title_outline') : t('sidebar.title_files');
    sidebarTabOutline.hidden = isOutline;
    sidebarTabFiles.hidden = !isOutline;
  }
  syncMenuChecks();
};
function showSidebarView(target: 'files' | 'outline') {
  sidebarStatus = target;
  if (target === 'files') {
    filesPane.hidden = false;
    outlinePane.hidden = true;
    layout.sidebarChanged('files');
    sidebar?.show();
  } else {
    outlinePane.hidden = false;
    filesPane.hidden = true;
    layout.sidebarChanged('outline');
  }
  syncSidebarState();
  sidebarSizing?.refresh();
  if (typeof view !== 'undefined') {
    view.dispatch({ effects: refreshOutline.of(null) });
    view.requestMeasure();
  }
}
function hideSidebar() {
  filesPane.hidden = true;
  outlinePane.hidden = true;
  layout.sidebarChanged('hidden');
  syncSidebarState();
  sidebarSizing?.refresh();
  if (typeof view !== 'undefined') {
    view.requestMeasure();
  }
}
syncSidebarState();
themeControls(document.querySelector('header')!);
const disposeWritingSize = writingSizeControls(header, document.querySelector<HTMLElement>('#editor')!, () => {
  if (!pageActive || composing()) {
    if (pageActive) status.textContent = 'Finish text input, then change Writing size.';
    return false;
  }
  sizeMeasurement.prepare();
  return true;
}, () => sizeMeasurement.measure());
window.addEventListener('pagehide', disposeWritingSize, { once: true });
const formatBar = document.createElement('div');
formatBar.className = 'format-bar'; formatBar.setAttribute('role', 'toolbar'); formatBar.setAttribute('aria-label', 'Formatting');
formatBar.innerHTML = `<button data-format="bold">Bold</button><button data-format="italic">Italic</button><button data-format="strike">Strikethrough</button><button data-format="code">Code</button><select id="heading" aria-label="Heading level"><option value="">Heading…</option><option value="paragraph">Paragraph</option>${Array.from({ length: 6 }, (_, index) => `<option value="h${index + 1}">Heading ${index + 1}</option>`).join('')}</select>`;
document.querySelector('header')!.after(formatBar);
const linkButton = document.createElement('button'); linkButton.textContent = 'Link'; linkButton.id = 'link';
formatBar.append(linkButton);
const status = document.querySelector<HTMLElement>('#status')!;
// The status line is hidden from view, so a message the user must see (for example why an image was not
// inserted) also shows as a short notice. Screen readers keep reading the status line.
const toast = document.createElement('div'); toast.className = 'toast-notice'; toast.hidden = true; toast.setAttribute('aria-hidden', 'true'); document.querySelector('#app')!.append(toast);
let toastTimer: ReturnType<typeof setTimeout> | undefined;
function notify(message: string) {
  status.textContent = message; toast.textContent = message; toast.hidden = !message;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => { toast.hidden = true; }, 6000);
}
window.addEventListener('pagehide', () => clearTimeout(toastTimer), { once: true });
export let tabs: DocumentTabs;
let busy = isTauri(), terminating = false, lockActive = false, readMode = false;
let pageActive = true;
window.addEventListener('pagehide', () => { pageActive = false; }, { once: true });
const active = () => tabs.active;
const pastedImages = clipboardImageControls(document.querySelector('header')!, {
  native: isTauri(), available: () => !active().path ? 'Save the document before copying pasted images.' :
    active().uncertain ? 'Check the last Save before copying pasted images.' : null,
});
const droppedImages = droppedImageControls(document.querySelector('header')!, {
  native: isTauri(), available: () => !active().path ? 'Save the document before copying dropped images.' :
    active().uncertain ? 'Check the last Save before copying dropped images.' : null,
});
const formComposition = new Set<EventTarget>();
const compositionStart = (event: CompositionEvent) => { if (event.target) formComposition.add(event.target); };
const compositionEnd = (event: CompositionEvent) => { if (event.target) formComposition.delete(event.target); };
document.addEventListener('compositionstart', compositionStart, true);
document.addEventListener('compositionend', compositionEnd, true);
window.addEventListener('pagehide', () => {
  document.removeEventListener('compositionstart', compositionStart, true);
  document.removeEventListener('compositionend', compositionEnd, true); formComposition.clear();
}, { once: true });
const composing = () => view.compositionStarted || tableComposing(view) || [...formComposition].some(target => target instanceof Node && target.isConnected);
let initialization: Promise<void> = Promise.resolve();
let recoveryError: (reason: unknown) => void = reason => { status.textContent = String(reason); };
let fileVersion = 0, watcher: FileWatcher | undefined, showFileWarning: ((status?: FileStatus) => void) | undefined;
const gitBaselineGenerations = new Map<number, number>();
function syncChangeBaseline(tab: DocumentTab = active()) {
  const fallback = tab.path || !tab.placeholder ? tab.baseline : null;
  if (tab === active()) {
    view.dispatch({ effects: setChangeBaseline.of(fallback) });
  } else {
    tab.state = tab.state.update({ effects: setChangeBaseline.of(fallback) }).state;
  }
  if (!isTauri() || !tab.path) return;
  const path = tab.path;
  const gen = (gitBaselineGenerations.get(tab.id) ?? 0) + 1;
  gitBaselineGenerations.set(tab.id, gen);
  void invoke<string>('git_file_at', { path, rev: 'head' })
    .then(head => {
      if (!pageActive || gitBaselineGenerations.get(tab.id) !== gen || tab.path !== path || !tabs.get(tab.id)) return;
      const baseline = typeof head === 'string' ? head : tab.baseline;
      if (tab === active()) {
        view.dispatch({ effects: setChangeBaseline.of(baseline) });
      } else {
        tab.state = tab.state.update({ effects: setChangeBaseline.of(baseline) }).state;
      }
    })
    .catch(() => {});
}
function fileTransition() { fileVersion++; watcher?.invalidate(); showFileWarning?.(); view.dispatch({ effects: setImagePath.of(active().path) }); syncChangeBaseline(active()); }
function checkpoint(tab: DocumentTab = active()) {
  if (!isTauri()) return;
  if (tab === active()) tab.state = view.state;
  const state = tab.state, baseline = tab.baseline, uncertain = tab.uncertain;
  let body: string | undefined;
  const sourceOf = () => body ??= savedSource(state.field(sourceField));
  tab.recovery?.update({
    get source() { return sourceOf(); },
    get dirty() { return uncertain || sourceOf() !== baseline; },
    label: Array.from(tabName(tab)).slice(0, 256).join(''),
  });
}
async function flushRecovery(tab: DocumentTab = active()) {
  if (!isTauri()) return;
  await initialization;
  if (!tab.recovery) throw new Error('Recovery is unavailable. Keep this window open.');
  await tab.recovery.flush();
}
const inputLock = new Compartment();
const display = new Compartment();
const sourceDisplay = () => readEditorPref(EDITOR_PREFS.LINE_NUMBERS) ? [lineNumbers()] : [];
const text = () => savedSource(view.state.field(sourceField));
// A clean LF document compares the editor tree to the tree captured when it
// last matched the baseline, so a keystroke does not flatten the whole file.
let cleanBaseline = '';
let cleanDoc: Text | undefined;
const dirty = () => {
  const tab = active(), record = view.state.field(sourceField);
  if (record.doc && !record.hasCR && !record.bom) {
    if (cleanDoc && cleanBaseline === tab.baseline) return !record.doc.eq(cleanDoc);
    const same = record.doc.toString() === tab.baseline;
    if (same) { cleanBaseline = tab.baseline; cleanDoc = record.doc; }
    else cleanDoc = undefined;
    return !same;
  }
  return text() !== tab.baseline;
};
let sidebar: ReturnType<typeof fileSidebar> | undefined;
const report = () => { active().state = view.state; status.textContent = `${tabName(active())}${dirty() ? ' • Unsaved' : ''}${active().uncertain ? ' • Check Save' : ''}`;
  documentCount.update(view.state.doc);
  title.textContent = `${tabName(active())}${dirty() ? ' •' : ''}`; title.title = active().path || 'Untitled.md';
  title.classList.toggle('document-title-preview', !!active().preview);
  renderTabs(); sidebar?.select(active().path); syncMenuChecks(); };
// File dialogs start in the folder of the current file, or else in the open project folder.
const startFolder = () => active().path ? getParentDir(active().path) : layout.folder || undefined;
// One file, one tab. The Files list keeps the path it was opened with and tabs keep the host's canonical path,
// so compare canonical spellings (and ignore case where the file system does).
const canonicalCache = new Map<string, string>();
async function canonicalOf(path: string): Promise<string> {
  if (!path || !isTauri()) return path;
  const known = canonicalCache.get(path); if (known) return known;
  const resolved = await invoke<string>('canonical_path', { path }).catch(() => path);
  const value = typeof resolved === 'string' && resolved ? resolved : path;
  if (canonicalCache.size > 256) canonicalCache.clear();
  canonicalCache.set(path, value); return value;
}
const foldCase = typeof navigator !== 'undefined' && /Win|Mac/.test(navigator.platform);
const pathKey = (path: string) => foldCase ? path.toLowerCase() : path;
async function tabFor(path: string): Promise<DocumentTab | undefined> {
  const exact = tabs.all.find(tab => tab.path === path); if (exact) return exact;
  const target = pathKey(await canonicalOf(path));
  for (const tab of tabs.all) if (tab.path && pathKey(await canonicalOf(tab.path)) === target) return tab;
  return undefined;
}
const insideDeleted = (path: string, deleted: string[]) => deleted.some(target => path === target || path.startsWith(target + '/') || path.startsWith(target + '\\'));
// Tabs keep the host's canonical path; the Files list keeps the path it was opened with. Match both spellings.
const deletionPaths = async (path: string) => [path, await invoke<string>('canonical_path', { path }).catch(() => path)];
function applyFormat(kind: Format) { const reason = format(view, kind); if (reason) status.textContent = reason; return true; }
function footnoteCommand(command: typeof insertFootnote) { const reason = command(view); if (reason) status.textContent = reason; return true; }
function blockCommand(command: (view: EditorView) => string | null) { const reason = command(view); if (reason) status.textContent = reason; return true; }
const formattingKeys = [
  { key: 'Mod-t', run: () => blockCommand(insertTable) }, { key: 'Mod-Shift-k', run: () => blockCommand(codeBlock) },
  { key: 'Mod-Shift-m', run: () => blockCommand(target => codeBlock(target, 'math')) },
  { key: 'Mod-b', run: () => applyFormat('bold') }, { key: 'Mod-i', run: () => applyFormat('italic') },
  { key: 'Mod-Shift-c', run: () => applyFormat('code') },
  ...Array.from({ length: 6 }, (_, index) => ({ key: `Mod-Alt-${index + 1}`, run: () => applyFormat(`h${index + 1}` as Format) })),
];
const state = (source: string, tab?: Pick<DocumentTab, 'id' | 'path' | 'sourceMode'> & Partial<Pick<DocumentTab, 'baseline' | 'placeholder'>>): EditorState => EditorState.create({ doc: normalize(fromSource(source).raw), extensions: [
  sourceExtensions(fromSource(source)), changeIndicators(tab ? (tab.path || !tab.placeholder ? (tab.baseline ?? source) : null) : source), history(), textDirection, linkVersion, footnoteField, imageBasePath.of(tab?.path || ''), imageDocument.of(tab?.id ?? 0), imagePath, highlightActiveLine(), inputLock.of(lockActive || readMode ? [EditorState.readOnly.of(true), EditorView.editable.of(false)] : []),
  documentLanguageFor(source), syntaxHighlighting(classHighlighter), EditorView.lineWrapping,
  EditorView.contentAttributes.of({ 'aria-label': 'Markdown document', 'aria-describedby': 'document-title' }),
  EditorView.editorAttributes.of(v => ({ class: v.state.field(editorActiveField, false) ? 'editor-active' : '' })),
  imagePaste(notify, () => busy ? 'Wait for the file command, then paste the image.' : composing() ? 'Finish text input, then paste the image.' : null, pastedImages.capture,
    isTauri() && /Linux/.test(navigator.platform) ? () => invoke<ArrayBuffer>('read_clipboard_image').then(bytes => new Uint8Array(bytes)) : undefined),
  display.of(tab?.sourceMode ? sourceDisplay() : livePreview),
  collapseDataUris,
  tableSaveCommand.of(() => { void operation(saveFile); }),
  tableFindCommand.of(() => { find(view); }), searchSupport(() => view), outline(outlineContent),
  linkNavigation(message => { status.textContent = message; }, () => busy ? 'Wait for the file command, then follow the link.' :
    composing() ? 'Finish text input, then follow the link.' : null,
    url => webLinks.open(url), (destination, fragment, mode) => { void operation(() => openDocumentLink(destination, fragment, mode), true); },
    { isReadMode: () => readMode, onHeading: recordHeadingJump }),
  keymap.of([{ key: 'Mod-/', run: () => { sourceButton.click(); return true; } }, { mac: 'Ctrl-/', run: () => { sourceButton.click(); return true; } }, ...guardedSearchKeymap, ...formattingKeys, { key: 'Mod-k', run: () => openLinkControls() }, { key: 'Mod-Shift-i', run: () => openImageControls() }, { key: 'Enter', run: target => readEditorPref(EDITOR_PREFS.CONTINUE_LISTS) ? markdownReturn(target) : false }, { key: 'Backspace', run: markdownBackspace }, { key: 'Tab', run: target => readEditorPref(EDITOR_PREFS.TAB_INDENT_LISTS) ? listTab(target, 1) : false }, { key: 'Shift-Tab', run: target => readEditorPref(EDITOR_PREFS.TAB_INDENT_LISTS) ? listTab(target, -1) : false }, { key: 'ArrowDown', run: exitBlockDown }, { key: 'Mod-s', run: () => { void operation(saveFile); return true; } }, ...markdownKeymap.filter(binding => binding.key !== 'Enter'), ...defaultKeymap, ...historyKeymap]),
  EditorView.updateListener.of(update => {
    if (update.docChanged || update.startState.field(sourceField) !== update.state.field(sourceField)) { if (active().preview) active().preview = false; report(); checkpoint(); }
    if (update.startState.field(editorActiveField, false) !== update.state.field(editorActiveField, false)) {
      document.querySelector('#editor')?.classList.toggle('editor-active', !!update.state.field(editorActiveField, false));
    }
  }),
] });
export const view: EditorView = new EditorView({
  state: state(''),
  parent: document.querySelector('#editor')!,
  dispatchTransactions: createScrollStabilizer(),
});
if (typeof window !== 'undefined') (window as any).view = view;
document.querySelector('#editor')?.addEventListener('click', event => {
  if (event.defaultPrevented || readMode) return;
  const target = event.target as HTMLElement | null;
  if (target?.closest('.cm-panels, .markdew-search-panel')) return;
  if (!target?.closest('.cm-scroller')) {
    if (!view.hasFocus) view.focus();
    if (!view.state.field(editorActiveField, false)) {
      view.dispatch({ effects: setEditorActive.of(true) });
    }
  }
});
const deactivateEditor = () => {
  if (view.state.field(editorActiveField, false)) {
    view.dispatch({ effects: setEditorActive.of(false) });
  }
  if (view.hasFocus) {
    (view.contentDOM as HTMLElement).blur();
  }
};
const onTitleBarPointer = (event: MouseEvent | PointerEvent) => {
  if (event.button !== 0) return;
  const target = event.target as HTMLElement | null;
  if (!target || target.closest('button, input, select, textarea, a, .outline-dropdown, .document-tabs-host')) return;
  deactivateEditor();
};
documentBar.addEventListener('mousedown', onTitleBarPointer, true);
documentBar.addEventListener('pointerdown', onTitleBarPointer, true);
const onOutsidePointer = (event: Event) => {
  if (event.defaultPrevented) return;
  if ('button' in event && (event as MouseEvent).button !== 0) return;
  const target = event.target as HTMLElement | null;
  if (!target || target.closest('button, input, select, textarea, a, summary, [role="button"], [role="tab"], [role="menuitem"], .files-context-menu, #editor, .format-bar, .link-controls, #tools-panel, #tools-toggle, .document-tabs-host, .markdew-search-panel')) {
    return;
  }
  deactivateEditor();
};
window.addEventListener('pointerdown', onOutsidePointer);
window.addEventListener('mousedown', onOutsidePointer);
window.addEventListener('pagehide', () => {
  documentBar.removeEventListener('mousedown', onTitleBarPointer, true);
  documentBar.removeEventListener('pointerdown', onTitleBarPointer, true);
  window.removeEventListener('pointerdown', onOutsidePointer);
  window.removeEventListener('mousedown', onOutsidePointer);
}, { once: true });
const outlineMenu = outlineDropdown(outlineMenuButton, () => view);
window.addEventListener('pagehide', () => outlineMenu.destroy(), { once: true });
const disposeSettings = initSettings({ onMeasure: () => view.requestMeasure() });
window.addEventListener('markdew:diagram-settings', () => rerenderDiagrams());
window.addEventListener('pagehide', disposeSettings, { once: true });
const sizeMeasurement = writingSizeMeasurement(view, () => tableInputView(view), () => pageActive && !composing());
sidebarSizing = sidebarSize(workspace, [
  { element: filesPane, button: filesButton },
  { element: outlinePane, button: document.querySelector<HTMLElement>('#outline-toggle')! },
], layout, () => pageActive && !busy && !composing() && !document.querySelector('.print-dialog'),
() => sizeMeasurement.prepare(), () => sizeMeasurement.measure());
window.addEventListener('pagehide', () => sidebarSizing.dispose(), { once: true });
const webLinks = webLinkOpener(view, message => { status.textContent = message; }, () => busy ? 'Wait for the file command, then open the web link.' :
  composing() ? 'Finish text input, then open the web link.' : null, undefined, () => status.textContent === 'Opening web link…');
window.addEventListener('pagehide', () => webLinks.dispose(), { once: true });
// Compare tabs share the tab bar with the file tabs. A Compare tab belongs to one file tab and is not saved
// with the session. Its ID is below zero. Showing it makes its file the active document, but the Compare panel
// replaces the editor until the user selects a file tab.
interface CompareTab { id: number; file: DocumentTab; name: string; path: string; handle: CompareHandle; conflict?: boolean }
const compareTabs: CompareTab[] = [];
let compareSeq = 0;
let shownCompare: CompareTab | undefined;
function layoutCompare() {
  for (const entry of compareTabs) entry.handle.element.hidden = entry !== shownCompare;
  workspace.classList.toggle('compare-shown', !!shownCompare);
}
// At app start no file is open: the first tab is a blank placeholder, so the empty state shows.
tabs = new DocumentTabs({ id: 0, state: view.state, path: '', baseline: '', uncertain: false, sourceMode: false, placeholder: true }, inputLock);
tabsReady = true;
syncMenuChecks();
const tabBar = documentTabBar(tabContainer, id => { if (id < 0) showCompare(id); else switchTab(id); },
  id => { if (id < 0) void closeCompare(id); else void operation(() => closeTab(id), true); }, id => {
  const tab = tabs.get(id);
  if (tab && tab.preview) {
    tab.preview = false;
    renderTabs();
    if (tab === active()) report();
  }
});
function renderTabs() {
  // An edit or a path ends the placeholder for good, so Undo back to empty keeps the editor.
  if (tabs.active.placeholder && (tabs.active.path || tabDirty(tabs.active))) {
    tabs.active.placeholder = false;
    syncChangeBaseline(tabs.active);
  }
  tabBar.render(tabs, compareTabs.map(entry => ({
    id: entry.id, label: t(entry.conflict ? 'conflict.title' : 'compare.title', { name: entry.name }), title: entry.path, selected: entry === shownCompare,
  })));
  const empty = noDocument();
  // With no file open, the tab bar shows only the + button: the blank placeholder tab stays hidden.
  tabContainer.classList.toggle('document-tabs-empty', empty);
  if (!newTabButton.isConnected) tabContainer.querySelector('.document-tabs')!.append(newTabButton);
  rememberProjectFiles();
  emptyPanel.hidden = !empty; document.body.classList.toggle('no-document', empty);
  for (const id of emptyControls) { const button = document.getElementById(id) as HTMLButtonElement | null; if (button) button.disabled = empty; }
  if (empty && !tools.hidden) toolsButton.click();
}
const disposeTools = toolsPanel(toolsButton, tools, () => {
  if (!composing()) return true;
  status.textContent = 'Finish text input, then change Tools.'; return false;
}, () => view.requestMeasure());
window.addEventListener('pagehide', disposeTools, { once: true });
const closeDocument = document.createElement('button'); closeDocument.textContent = 'Close document'; closeDocument.id = 'close-document';
closeDocument.addEventListener('click', () => { void operation(() => closeTab(active().id), true); }); header.append(closeDocument);
window.addEventListener('pagehide', () => tabBar.destroy(), { once: true });
// Open Quickly (Ctrl+P) searches the project folder; with no folder it searches the folder of the current file.
let quickRoot = '';
const quick = quickOpen({
  list: async () => {
    const root = quickRoot = layout.folder || (active().path ? getParentDir(active().path) : '');
    if (!root) return t('quick.no_folder');
    if (!isTauri()) return 'Open Quickly needs the desktop app.';
    const found = await invoke<{ paths: string[]; incomplete: boolean }>('list_project_files', { path: root });
    return { files: quickFiles(root, found.paths), incomplete: found.incomplete };
  },
  open: path => {
    void operation(async () => {
      // With no project folder, the folder that was searched becomes it, not the folder of the chosen file.
      if (!layout.folder && quickRoot) { layout.folderChanged(quickRoot); projectRoot ||= quickRoot; initSidebar(quickRoot, false); showSidebarView('files'); }
      await handleOpenFile(path);
    }, true);
  },
  restoreFocus: () => { if (!noDocument()) view.focus(); },
  opened: () => tabs.all.map(tab => tab.path).filter(Boolean),
});
const quickButton = document.createElement('button'); quickButton.id = 'open-quickly'; quickButton.textContent = 'Open Quickly…';
document.querySelector('header')!.append(quickButton);
quickButton.addEventListener('click', () => {
  if (busy || composing()) { status.textContent = 'Finish the file command or text input, then use Open Quickly.'; return; }
  void quick.show().catch(error => notify(`Open Quickly failed. ${String(error)}`));
});
window.addEventListener('pagehide', () => quick.close(), { once: true });
const printButton = document.createElement('button'); printButton.id = 'print'; printButton.textContent = 'Print…';
document.querySelector('header')!.append(printButton);
// Print, Export → PDF and Export → Image open the same print pages. PDF asks for its file first.
function openPrintView(mode: 'print' | 'png' | 'pdf') {
  if (printButton.disabled || document.querySelector('.print-dialog')) return;
  void operation(async () => {
    const tab = active();
    const captured: PrintSnapshot = { state: view.state, id: tab.id, path: tab.path, title: tabName(tab) };
    let writePdf: (() => Promise<void>) | undefined;
    if (mode === 'pdf') {
      const folder = startFolder();
      const name = `${captured.title.replace(/\.(?:md|markdown|txt)$/i, '') || 'Untitled'}.pdf`;
      const path = await save({ defaultPath: folder ? `${folder}${/[\\/]$/.test(folder) ? '' : getSeparator(folder)}${name}` : name, filters: [{ name: 'PDF', extensions: ['pdf'] }] });
      if (!path) return;
      writePdf = () => invoke('export_pdf', { path });
    }
    if (mode === 'print') notify('Preparing to print…'); else status.textContent = 'Loading print tools…';
    let tools: typeof import('./print-view');
    try { tools = await import('./print-view'); }
    catch (reason) { throw new Error(`Cannot load print tools: ${String(reason)}`); }
    if (!pageActive || terminating) return;
    if (composing()) { status.textContent = 'Finish text input, then try again.'; return; }
    report();
    await tools.showPrintView(captured, { mode, writePdf });
  });
}
printButton.addEventListener('click', () => openPrintView('print'));
report();
const openLinkControls = linkControls(view, tools, message => { status.textContent = message; });
const codeBlockButton = document.createElement('button'); codeBlockButton.textContent = 'Code Block'; codeBlockButton.id = 'code-block'; formatBar.append(codeBlockButton);
codeBlockButton.addEventListener('mousedown', event => event.preventDefault());
codeBlockButton.addEventListener('click', () => { const reason = codeBlock(view); if (reason) status.textContent = reason; });
const tableButton = document.createElement('button'); tableButton.textContent = 'Table'; tableButton.id = 'insert-table'; formatBar.append(tableButton);
tableButton.addEventListener('mousedown', event => event.preventDefault());
tableButton.addEventListener('click', () => { const reason = insertTable(view); if (reason) status.textContent = reason; });
const footnoteButton = document.createElement('button'); footnoteButton.id = 'footnote';
footnoteButton.textContent = t('toolbar.footnote'); formatBar.append(footnoteButton);
footnoteButton.addEventListener('mousedown', event => event.preventDefault());
footnoteButton.addEventListener('click', () => footnoteCommand(insertFootnote));

const gotoFootnoteButton = document.createElement('button'); gotoFootnoteButton.id = 'goto-footnote';
gotoFootnoteButton.textContent = t('toolbar.goto_footnote'); formatBar.append(gotoFootnoteButton);
gotoFootnoteButton.addEventListener('mousedown', event => event.preventDefault());
gotoFootnoteButton.addEventListener('click', () => footnoteCommand(goToFootnote));

const imageButton = document.createElement('button'); imageButton.textContent = 'Image'; imageButton.id = 'image'; formatBar.append(imageButton);
const openImageControls = linkControls(view, tools, message => { status.textContent = message; }, 'image', isTauri() ? async () => {
  const selected = await open({ multiple: false, filters: [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg'] }] });
  return typeof selected === 'string' ? selected : null;
} : undefined, isTauri() ? {
  available: () => !!active().path && !active().uncertain,
  copy: (path, current) => copyImageAsset(view, path, current, () => busy || composing()),
} : undefined);
imageButton.addEventListener('mousedown', event => event.preventDefault());
imageButton.addEventListener('click', openImageControls);
const disposeEditorMenu = editorMenu(view, { allowed: () => pageActive && !busy && !composing() && !document.querySelector('.print-dialog'),
  report: message => { status.textContent = message; }, openLink: () => { openLinkControls(); }, openImage: () => { openImageControls(); },
  compare: isTauri() ? () => { void compareActive(); } : undefined,
  isReadMode: () => readMode,
  followLinkTarget: (target: LinkTarget, mode: LinkOpenMode) => {
    followTarget(view, target, message => { status.textContent = message; },
      url => webLinks.open(url),
      (destination, fragment, openMode) => { void operation(() => openDocumentLink(destination, fragment, openMode), true); },
      mode, recordHeadingJump);
  },
  copyText: text => {
    void navigator.clipboard?.writeText(text).then(() => { status.textContent = 'Copied.'; }).catch(() => {});
  } });
window.addEventListener('pagehide', disposeEditorMenu, { once: true });
linkButton.addEventListener('mousedown', event => event.preventDefault());
linkButton.addEventListener('click', openLinkControls);

function updateUILanguage() {
  const currentLang = getCurrentLanguage();
  if (isTauri()) {
    void Promise.resolve(invoke('update_menu_state', { language: currentLang })).catch(() => {});
  }
  const btnNew = document.querySelector<HTMLButtonElement>('#new');
  if (btnNew) btnNew.textContent = t('toolbar.new');
  const btnOpen = document.querySelector<HTMLButtonElement>('#open');
  if (btnOpen) btnOpen.textContent = t('toolbar.open');
  const btnSave = document.querySelector<HTMLButtonElement>('#save');
  if (btnSave) btnSave.textContent = t('toolbar.save');
  const btnSaveAs = document.querySelector<HTMLButtonElement>('#save-as');
  if (btnSaveAs) btnSaveAs.textContent = t('toolbar.save_as');
  const btnUndo = document.querySelector<HTMLButtonElement>('#undo');
  if (btnUndo) btnUndo.textContent = t('toolbar.undo');
  const btnRedo = document.querySelector<HTMLButtonElement>('#redo');
  if (btnRedo) btnRedo.textContent = t('toolbar.redo');
  const btnFind = document.querySelector<HTMLButtonElement>('#find');
  if (btnFind) btnFind.textContent = t('toolbar.find');
  const btnCheck = document.querySelector<HTMLButtonElement>('#check');
  if (btnCheck) btnCheck.textContent = t('toolbar.check_save');

  toolsButton.textContent = t('toolbar.tools');
  toolsButton.title = t('toolbar.tools');
  filesButton.textContent = t('toolbar.files');
  filesButton.title = t('toolbar.toggle_sidebar');
  filesButton.setAttribute('aria-label', t('toolbar.toggle_sidebar'));
  outlineButton.title = t('toolbar.outline');
  outlineButton.setAttribute('aria-label', t('toolbar.outline'));
  outlineMenuButton.title = t('toolbar.outline');
  outlineMenuButton.setAttribute('aria-label', t('toolbar.outline'));
  readButton.title = t('toolbar.read_mode'); readButton.setAttribute('aria-label', t('toolbar.read_mode')); readButton.textContent = t('toolbar.read');
  const isMacNav = /Mac|iPhone|iPad|iPod/.test(navigator.platform);
  backButton.title = `${t('toolbar.nav_back')} (${isMacNav ? '⌘[' : 'Ctrl+['})`;
  backButton.setAttribute('aria-label', t('toolbar.nav_back'));
  forwardButton.title = `${t('toolbar.nav_forward')} (${isMacNav ? '⌘]' : 'Ctrl+]'})`;
  forwardButton.setAttribute('aria-label', t('toolbar.nav_forward'));
  sourceButton.title = t('toolbar.source_mode');
  sourceButton.setAttribute('aria-label', t('toolbar.source_mode'));

  closeDocument.textContent = t('toolbar.close_document');
  printButton.textContent = t('toolbar.print');
  codeBlockButton.textContent = t('toolbar.code_block');
  tableButton.textContent = t('toolbar.table');
  imageButton.textContent = t('toolbar.image');
  footnoteButton.textContent = t('toolbar.footnote');
  gotoFootnoteButton.textContent = t('toolbar.goto_footnote');

  if (!filesPane.hidden || !outlinePane.hidden) {
    const isOutline = !outlinePane.hidden;
    sidebarTitle.textContent = isOutline ? t('sidebar.title_outline') : t('sidebar.title_files');
  }
}

updateUILanguage();
subscribeLanguageChange(() => {
  updateUILanguage(); emptyText();
});
formatBar.querySelectorAll<HTMLButtonElement>('[data-format]').forEach(button => {
  button.addEventListener('mousedown', event => event.preventDefault());
  button.addEventListener('click', () => applyFormat(button.dataset.format as Format));
});
formatBar.querySelector<HTMLSelectElement>('#heading')!.addEventListener('change', event => {
  const select = event.target as HTMLSelectElement;
  if (select.value) applyFormat(select.value as Format); select.value = '';
});
async function operation(action: () => Promise<unknown>, lock = false, focusAfter = false) {
  if (!pageActive) return;
  const inputComposing = composing();
  if (!canUseFiles(busy, inputComposing)) {
    if (inputComposing) status.textContent = 'Finish text input, then repeat the file command.';
    return;
  }
  busy = true;
  lockActive = lock; if (lock) applyLock();
  try { await action(); } catch (error) { if (pageActive) status.textContent = typeof error === 'object' && error && 'message' in error ? String(error.message) : String(error); }
  finally { busy = terminating; if (pageActive && !terminating) {
    const unlock = lockActive; lockActive = false; if (unlock) applyLock();
    if (focusAfter && !composing() && !document.querySelector('.print-dialog')) view.focus();
  } }
}
function applyLock() {
  const locked = lockActive || readMode;
  document.querySelectorAll<HTMLElement>('.conflict-view').forEach(panel => { panel.inert = lockActive; });
  if (view.state.readOnly !== locked) {
    view.dispatch({ effects: inputLock.reconfigure(locked ? [EditorState.readOnly.of(true), EditorView.editable.of(false)] : []) });
  }
  document.querySelectorAll<HTMLElement>('.link-controls').forEach(form => { form.inert = locked; });
}
function refreshEditorPrefs() {
  if (!pageActive) return;
  view.dispatch(active().sourceMode ? { effects: display.reconfigure(sourceDisplay()) } : {});
  active().state = view.state;
}
window.addEventListener(EDITOR_PREFS_EVENT, refreshEditorPrefs);
window.addEventListener('pagehide', () => window.removeEventListener(EDITOR_PREFS_EVENT, refreshEditorPrefs), { once: true });
function switchTab(id: number, internal = false) {
  if (!tabs.activate(view, id, () => (!busy || internal) && !composing(), () => {
    document.querySelectorAll<HTMLFormElement>('.link-controls').forEach(form => form.querySelector<HTMLButtonElement>('[data-cancel]')!.click());
  })) return false;
  if (shownCompare) { shownCompare = undefined; layoutCompare(); renderTabs(); }
  fileTransition();
  document.querySelector('#source')!.setAttribute('aria-pressed', String(active().sourceMode));
  document.querySelector('#editor')!.classList.toggle('source-mode', active().sourceMode);
  document.querySelector('#editor')!.setAttribute('role', 'tabpanel');
  document.querySelector('#editor')!.setAttribute('aria-labelledby', `document-tab-${id}`);
  if (active().sourceMode) view.dispatch({ effects: display.reconfigure(sourceDisplay()) });
  applyLock(); report(); syncNavButtons();
  if (view.state.field(editorActiveField, false)) {
    view.dispatch({ effects: setEditorActive.of(false) });
  }
  if (view.hasFocus) {
    (view.contentDOM as HTMLElement).blur();
    (document.activeElement as HTMLElement)?.blur?.();
  }
  return true;
}
async function discard(tab: DocumentTab = active()) {
  if (tab.uncertain) throw new Error('Check the last save before you close or reload this file.');
  if (tab === active()) tab.state = view.state;
  return !tabDirty(tab) || await ask(`Discard the unsaved changes in ${tabName(tab)}?`, { title: 'MarkDew', kind: 'warning' });
}
registerUpdateGuard(async install => {
  if (!pageActive || busy || composing()) {
    throw new Error('Finish the current command or text input, then repeat the update.');
  }
  let failure: unknown;
  await operation(async () => {
    try {
      if (compareTabs.some(entry => entry.conflict && entry.handle.dirty())) throw new Error(t('conflict.pending'));
      active().state = view.state;
      await installWithSavedDocuments(tabs.all.map(tab => ({
        dirty: tabDirty(tab), uncertain: tab.uncertain,
        checkpoint: () => checkpoint(tab), flush: () => flushRecovery(tab),
      })), install);
      terminating = true;
    } catch (error) { failure = error; }
  }, true);
  if (failure) throw failure;
});
if (isTauri()) {
  const activePrepareTokens = new Set<number>();
  const releaseWaiters = new Map<number, () => void>();
  const releasedTokens = new Set<number>();
  void getCurrentWindow().listen<number>('markdew-update-release', event => {
    const token = event.payload;
    const release = releaseWaiters.get(token);
    if (release) {
      releaseWaiters.delete(token);
      release();
    } else if (activePrepareTokens.has(token)) {
      releasedTokens.add(token);
    }
  });
  void getCurrentWindow().listen<number>('markdew-update-prepare', event => {
    const token = event.payload;
    activePrepareTokens.add(token);
    void (async () => {
      try {
        if (!pageActive || busy || composing()) {
          await invoke('resolve_update_prepare', {
            token,
            ok: false,
            error: 'Finish the current command or text input in the other MarkDew window, then repeat the update.',
          }).catch(() => {});
          return;
        }
        let responded = false;
        await operation(async () => {
          try {
            if (compareTabs.some(entry => entry.conflict && entry.handle.dirty())) {
              throw new Error(t('conflict.pending'));
            }
            active().state = view.state;
            await installWithSavedDocuments(tabs.all.map(tab => ({
              dirty: tabDirty(tab), uncertain: tab.uncertain,
              checkpoint: () => checkpoint(tab), flush: () => flushRecovery(tab),
            })), async () => {
              responded = true;
              await invoke('resolve_update_prepare', { token, ok: true, error: null });
              if (!releasedTokens.delete(token)) {
                await new Promise<void>(resolve => { releaseWaiters.set(token, resolve); });
              }
            });
          } catch (error) {
            responded = true;
            const message = error instanceof Error ? error.message : String(error);
            await invoke('resolve_update_prepare', { token, ok: false, error: message }).catch(() => {});
          }
        }, true);
        if (!responded) {
          await invoke('resolve_update_prepare', {
            token,
            ok: false,
            error: 'Finish the current command or text input in the other MarkDew window, then repeat the update.',
          }).catch(() => {});
        }
      } finally {
        activePrepareTokens.delete(token);
        releasedTokens.delete(token);
        releaseWaiters.delete(token);
      }
    })();
  });
}
async function saveFile(as = false) {
  if (shownCompare?.conflict) throw new Error(t('conflict.pending'));
  const tab = active();
  if (tab.uncertain) throw new Error('Check the last save before you save again.');
  if (!isTauri()) throw new Error('Open the desktop app to use file commands.');
  const destination = !as && tab.path ? tab.path : await save({ defaultPath: tab.path || 'Untitled.md', filters: [{ name: 'Markdown', extensions: ['md', 'markdown'] }] });
  if (!destination) return;
  const captured = text();
  try { await invoke('save_document', { document: tab.id, path: destination, source: captured }); }
  catch (error) {
    if (typeof error === 'object' && error && 'uncertain' in error && error.uncertain) {
      tab.uncertain = true; tab.path = destination; tab.baseline = captured;
      fileTransition(); showFileWarning?.({ kind: 'uncertain', generation: -1 });
      checkpoint();
      throw new Error(`Save completion is uncertain. Use Check Save. ${'message' in error ? error.message : ''}`);
    }
    throw error;
  }
  tab.path = destination; tab.baseline = captured; tab.preview = false; fileTransition(); report(); checkpoint(tab); await flushRecovery(tab);
  if (isTauri()) void invoke('add_recent_file', { path: destination }).catch(() => {});
  sidebar?.refresh();
}
let browserID = 0;
function attachRecovery(tab: DocumentTab, listing: Pick<RecoveryListing, 'session' | 'revision'>) {
  const id = tab.id, session = listing.session; tab.recoverySession = session;
  tab.recovery = new RecoveryQueue(listing.revision,
    capture => invoke('recovery_checkpoint', { document: id, session, ...capture }), recoveryError);
}
async function createTab(source = '', file?: string, preview = false): Promise<DocumentTab> {
  const id = isTauri() ? await invoke<number>('create_document') : ++browserID;
  const tab: DocumentTab = { id, path: '', baseline: '', uncertain: false, sourceMode: false, preview, state: state('', { id, path: '', sourceMode: false }) };
  try {
    if (isTauri()) attachRecovery(tab, await invoke<RecoveryListing>('recovery_document', { document: id }));
    if (file) {
      const loaded = await invoke<{ source: string; path: string }>('open_document', { document: id, path: file });
      source = loaded.source; tab.path = loaded.path; tab.baseline = loaded.source;
    }
    tab.state = state(source, tab);
    if (isTauri()) {
      checkpoint(tab);
      await tab.recovery!.flush();
      if (file) void invoke('add_recent_file', { path: tab.path }).catch(() => {});
    }
    return tab;
  } catch (error) {
    try {
      if (isTauri()) {
        if (!tab.recovery) attachRecovery(tab, await invoke<RecoveryListing>('recovery_document', { document: id }));
        const revision = await tab.recovery!.clear();
        await invoke('retire_document', { document: id, session: tab.recoverySession, revision });
      }
    } catch (cleanup) {
      // A host entry that could not retire must remain reachable for retry.
      tabs.add(tab); renderTabs(); recoveryError(cleanup);
    }
    throw error;
  }
}
async function loadIntoTab(tab: DocumentTab, file: string, preview = true): Promise<DocumentTab> {
  checkpoint(tab); await flushRecovery(tab);
  if (!pageActive) return tab;
  let source = '';
  if (isTauri()) {
    const loaded = await invoke<{ source: string; path: string }>('open_document', { document: tab.id, path: file });
    source = loaded.source; tab.path = loaded.path; tab.baseline = loaded.source;
  } else {
    tab.path = file; tab.baseline = '';
  }
  tab.preview = preview; tab.placeholder = false;
  tab.state = state(source, tab);
  if (tab === active()) {
    view.setState(tab.state);
    if (view.hasFocus) {
      (view.contentDOM as HTMLElement).blur();
      (document.activeElement as HTMLElement)?.blur?.();
    }
    fileTransition();
  }
  if (isTauri()) {
    checkpoint(tab);
    await tab.recovery!.flush();
    void invoke('add_recent_file', { path: tab.path }).catch(() => {});
  }
  report();
  return tab;
}
async function addDocument(source = '', file?: string, preview = false) {
  // The empty state reuses its blank tab, so New and Open never leave a stray Untitled tab behind.
  const blank = noDocument() ? active() : undefined;
  if (blank && !source) {
    blank.placeholder = false;
    if (file) return loadIntoTab(blank, file, preview);
    syncChangeBaseline(blank);
    renderTabs(); view.focus(); return blank;
  }
  checkpoint(); await flushRecovery();
  if (!pageActive) return;
  const tab = await createTab(source, file, preview);
  if (!pageActive) return;
  tabs.add(tab); switchTab(tab.id, true); return tab;
}
async function closeTab(id: number, force = false) {
  const tab = tabs.get(id); if (!tab || !(force || await discard(tab))) return;
  // Its Compare tabs close with it. The user can keep a Compare tab that has edits.
  for (const entry of compareTabs.filter(other => other.file === tab)) {
    await entry.handle.close();
    if (compareTabs.includes(entry)) return;
  }
  checkpoint(tab); await flushRecovery(tab);
  let replacement: DocumentTab | undefined;
  if (tabs.all.length === 1) { replacement = await createTab(); replacement.placeholder = true; tabs.add(replacement); renderTabs(); }
  const previous = active().id;
  // Adopt a valid replacement while the old host document is still live. A
  // rejected activation must not leave an active view for a retired document.
  if (active() === tab && !switchTab((replacement || tabs.all.find(other => other !== tab)!).id, true)) {
    throw new Error('Finish text input, then close this tab again.');
  }
  try {
    if (isTauri()) {
      if (!tab.recovery) throw new Error('Recovery is unavailable. Keep this tab open.');
      const revision = await tab.recovery.clear();
      await invoke('retire_document', { document: tab.id, session: tab.recoverySession, revision });
    }
  } catch (error) {
    checkpoint(tab); await flushRecovery(tab).catch(recoveryError); switchTab(previous, true); throw error;
  }
    tabs.remove(id); report();
    if (tab.path && isTauri()) {
      void invoke('record_closed_file', { path: tab.path }).catch(() => {});
    }
  }
document.querySelector('#new')!.addEventListener('click', () => void operation(() => addDocument(), true));
document.querySelector('#open')!.addEventListener('click', () => void operation(async () => {
  if (!isTauri()) throw new Error('Open the desktop app to use file commands.');
  const selected = await open({ multiple: false, defaultPath: startFolder(), filters: [{ name: 'Markdown', extensions: ['md', 'markdown', 'txt'] }] });
  if (typeof selected !== 'string') return;
  await handleOpenFile(selected);
}, true));
async function handleOpenFile(selected: string) {
  const existing = await tabFor(selected);
  if (existing) {
    existing.preview = false;
    switchTab(existing.id, true);
    sidebar?.select(selected);
    return existing;
  }
  const containingFolder = getParentDir(selected);
  if (layout.folder) {
    if (isPathInsideFolder(selected, layout.folder)) {
      const loaded = await loadFile(selected);
      sidebar?.select(selected);
      return loaded;
    }
    await invoke('open_folder_window', { path: containingFolder, file: selected });
    return undefined;
  }
  if (!layout.folder) {
    layout.folderChanged(containingFolder);
    projectRoot ||= containingFolder;
    initSidebar(containingFolder, false);
    showSidebarView('files');
  }
  const loaded = await loadFile(selected);
  sidebar?.select(selected);
  return loaded;
}
async function loadFile(selected: string) {
  const existing = await tabFor(selected);
  if (existing) {
    existing.preview = false;
    switchTab(existing.id, true);
    return existing;
  }
  return await addDocument('', selected, false);
}
const openNotice = document.createElement('aside');
openNotice.className = 'native-open-notice'; openNotice.hidden = true;
const openNoticeText = document.createElement('span'); openNoticeText.setAttribute('role', 'status');
const dismissOpenNotice = document.createElement('button'); dismissOpenNotice.textContent = 'Dismiss';
dismissOpenNotice.addEventListener('click', () => { openNotice.hidden = true; openNoticeText.textContent = ''; });
openNotice.append(openNoticeText, dismissOpenNotice); app.append(openNotice);
let firstNativeOpen = true;
const nativeOpen = isTauri() ? openRequests(
  callback => getCurrentWindow().listen('markdew-open-request', callback),
  () => (!getCurrentWindow().label || getCurrentWindow().label === 'main') ? invoke<OpenBatch>('take_open_requests') : Promise.resolve({ paths: [], warnings: [] }),
  async paths => {
    if (!pageActive) return;
    if (busy || composing()) { status.textContent = 'Finish the file command or text input, then repeat Open for these files.'; return; }
    await operation(async () => {
      // A persisted sidebar folder is not an open project in a fresh window.
      // Launch files must replace that stale context instead of spawning beside it.
      if (firstNativeOpen) {
        firstNativeOpen = false;
        const curr = active();
        if (tabs.all.length === 1 && !curr.path && !tabDirty(curr) && paths.length) {
          const folder = getParentDir(paths[0]);
          layout.folderChanged(folder);
          projectRoot ||= folder;
          initSidebar(folder, filesPane.hidden);
        }
      }
      if (layout.folder) {
        const outside: string[] = [];
        for (const path of paths) {
          if (!pageActive || composing()) return;
          const existing = await tabFor(path);
          if (existing) {
            if (!switchTab(existing.id, true)) return;
            sidebar?.select(path);
          } else if (isPathInsideFolder(path, layout.folder)) {
            if (!await loadFile(path)) return;
            sidebar?.select(path);
          } else {
            outside.push(path);
          }
        }
        if (outside.length === 0) return;
        const byFolder = new Map<string, string[]>();
        for (const path of outside) {
          const folder = getParentDir(path);
          const group = byFolder.get(folder) || [];
          group.push(path);
          byFolder.set(folder, group);
        }
        for (const [folder, files] of byFolder) {
          await invoke('open_folder_window', { path: folder, file: files[0] });
        }
        return;
      }

      for (const path of paths) {
        if (!pageActive || composing()) return;
        const existing = await tabFor(path);
        if (existing) {
          if (!switchTab(existing.id, true)) return;
        } else if (!await loadFile(path)) return;
        sidebar?.select(path);
      }
    }, true);
  }, message => { status.textContent = message; }, () => busy || composing(),
  message => { openNoticeText.textContent = message; openNotice.hidden = false; }) : undefined;
window.addEventListener('pagehide', () => nativeOpen?.dispose(), { once: true });
function tabHistory(tab: DocumentTab): TabHistory {
  if (!tab.history) tab.history = new TabHistory();
  return tab.history;
}
function syncNavButtons() {
  navControls.hidden = !readMode;
  if (!tabsReady) {
    backButton.disabled = true;
    forwardButton.disabled = true;
    return;
  }
  const history = tabHistory(active());
  backButton.disabled = !history.canBack();
  forwardButton.disabled = !history.canForward();
}
function captureHistoryPosition(): HistoryPosition {
  const scrollTop = view.scrollDOM.scrollTop;
  const anchor = view.state.selection.main.head;
  let snapshot: HistoryPosition['snapshot'];
  try {
    if (view.scrollDOM.clientHeight > 0 && view.contentHeight > 0) {
      snapshot = view.scrollSnapshot();
    }
  } catch {
    // Fallback to raw scrollTop in unmeasured environments.
  }
  return { scrollTop, anchor, snapshot };
}
function restoreHistoryPosition(entry: Pick<TabHistoryEntry, 'anchor' | 'scrollTop' | 'snapshot'>) {
  const capturedTab = active();
  const capturedDoc = view.state.doc;
  // Ensure Markdown syntax and live-preview decorations are ready before scrolling.
  ensureSyntaxTree(view.state, capturedDoc.length, 50);
  const clampedAnchor = Math.max(0, Math.min(capturedDoc.length, entry.anchor));
  if (entry.snapshot && view.scrollDOM.clientHeight > 0) {
    view.dispatch({ selection: { anchor: clampedAnchor }, effects: entry.snapshot });
    // Re-apply once on the next frame if async layout reset scrollTop to 0.
    requestAnimationFrame(() => {
      if (!pageActive || active() !== capturedTab || view.state.doc !== capturedDoc) return;
      if (entry.scrollTop > 0 && view.scrollDOM.scrollTop === 0) {
        view.dispatch({ effects: entry.snapshot! });
      }
    });
    return;
  }
  view.dispatch({ selection: { anchor: clampedAnchor } });
  view.scrollDOM.scrollTop = entry.scrollTop;
  requestAnimationFrame(() => {
    if (!pageActive || active() !== capturedTab || view.state.doc !== capturedDoc) return;
    if (entry.scrollTop > 0 && view.scrollDOM.scrollTop === 0) {
      view.scrollDOM.scrollTop = entry.scrollTop;
    }
  });
}
function recordHeadingJump(position: number, origin: { anchor: number; scrollTop: number; snapshot?: HistoryPosition['snapshot'] }) {
  if (!readMode || !tabsReady) return;
  const tab = active();
  if (!tab.path) return;
  const dest = captureHistoryPosition();
  tabHistory(tab).push(
    { path: tab.path, scrollTop: origin.scrollTop, anchor: origin.anchor, snapshot: origin.snapshot },
    { path: tab.path, ...dest, anchor: position },
  );
  syncNavButtons();
}
async function confirmLeaveUnsaved(tab: DocumentTab = active()): Promise<boolean> {
  if (tab.uncertain) throw new Error('Check the last save before you leave this file.');
  if (tab === active()) tab.state = view.state;
  if (!tabDirty(tab)) return true;
  const choice = await new Promise<'save' | 'discard' | 'cancel'>(resolve => {
    const backdrop = document.createElement('div');
    backdrop.className = 'unsaved-nav-backdrop';
    const dialog = document.createElement('div');
    dialog.className = 'unsaved-nav-dialog';
    dialog.setAttribute('role', 'alertdialog');
    dialog.setAttribute('aria-modal', 'true');
    const message = document.createElement('p');
    message.textContent = `Save changes to ${tabName(tab)} before navigating?`;
    const actions = document.createElement('div');
    actions.className = 'unsaved-nav-actions';
    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button'; cancelBtn.dataset.action = 'cancel'; cancelBtn.textContent = 'Cancel';
    const discardBtn = document.createElement('button');
    discardBtn.type = 'button'; discardBtn.dataset.action = 'discard'; discardBtn.textContent = 'Discard';
    const saveBtn = document.createElement('button');
    saveBtn.type = 'button'; saveBtn.dataset.action = 'save'; saveBtn.textContent = t('toolbar.save');
    actions.append(cancelBtn, discardBtn, saveBtn);
    dialog.append(message, actions);
    backdrop.append(dialog);
    const finish = (result: 'save' | 'discard' | 'cancel') => {
      window.removeEventListener('keydown', onKey, true);
      backdrop.remove();
      resolve(result);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); finish('cancel'); }
    };
    cancelBtn.addEventListener('click', () => finish('cancel'));
    discardBtn.addEventListener('click', () => finish('discard'));
    saveBtn.addEventListener('click', () => finish('save'));
    backdrop.addEventListener('click', event => { if (event.target === backdrop) finish('cancel'); });
    window.addEventListener('keydown', onKey, true);
    document.body.append(backdrop);
    saveBtn.focus();
  });
  if (choice === 'cancel') return false;
  if (choice === 'discard') return true;
  await saveFile();
  return !tabDirty(tab);
}
async function openDocumentLink(destination: string, fragment?: string, mode: LinkOpenMode = 'new-tab') {
  if (!isTauri()) throw new Error('Open file links in the desktop app.');
  const origin = active(), path = origin.path, doc = view.state.doc, record = view.state.field(sourceField), selection = view.state.selection;
  const originPos = captureHistoryPosition();
  const resolved = await invoke<{ path: string; origin: string | null; kind?: 'document' | 'external' }>('resolve_document_link', {
    document: origin.id, documentPath: path, destination,
  });
  if (!pageActive || active() !== origin || origin.path !== path || view.state.doc !== doc ||
    view.state.field(sourceField) !== record || view.state.selection !== selection || composing()) return;
  if (resolved.kind === 'external') {
    const outcome = await invoke<string>('open_with_default_app', { path: resolved.path });
    status.textContent = outcome === 'revealed' ? 'File revealed in file manager.' : 'Opened in default app.';
    return;
  }
  const jumpToFragment = () => {
    if (fragment === undefined) return true;
    const target = headingTarget(view.state, fragment);
    if (typeof target === 'string') { status.textContent = target; return false; }
    view.dispatch({ selection: { anchor: target.position }, effects: EditorView.scrollIntoView(target.position, { y: 'start' }) });
    return true;
  };
  if (mode === 'same-tab') {
    const originPath = resolved.origin || origin.path;
    if (resolved.path === resolved.origin) {
      if (!jumpToFragment()) return;
      tabHistory(origin).push(
        { path: originPath, ...originPos },
        { path: origin.path, fragment, ...captureHistoryPosition() },
      );
      syncNavButtons();
      status.textContent = 'File link opened.';
      return;
    }
    const existing = await tabFor(resolved.path);
    if (existing) {
      if (!switchTab(existing.id, true)) return;
      if (!pageActive || composing()) return;
      if (!jumpToFragment()) return;
      tabHistory(existing).pushCrossTabReturn(
        { path: originPath, ...originPos, returnTabId: origin.id },
        { path: existing.path, fragment, ...captureHistoryPosition() },
      );
      syncNavButtons();
      sidebar?.select(existing.path);
      status.textContent = 'File link opened.';
      return;
    }
    if (!await confirmLeaveUnsaved(origin)) return;
    if (!pageActive || active() !== origin || composing()) return;
    await loadIntoTab(origin, resolved.path, false);
    if (!pageActive || composing()) return;
    if (fragment !== undefined) {
      if (!jumpToFragment()) return;
    } else {
      view.scrollDOM.scrollTop = 0;
    }
    tabHistory(origin).push(
      { path: originPath, ...originPos },
      { path: origin.path, fragment, ...captureHistoryPosition() },
    );
    syncNavButtons();
    sidebar?.select(origin.path);
    status.textContent = 'File link opened.';
    return;
  }
  const existing = resolved.path === resolved.origin ? origin : await tabFor(resolved.path);
  if (existing) { if (!switchTab(existing.id, true)) return; }
  else {
    const loaded = await loadFile(resolved.path);
    if (!loaded || active() !== loaded) return;
  }
  if (!pageActive || composing()) return;
  if (!jumpToFragment()) return;
  syncNavButtons();
  status.textContent = 'File link opened.';
}
async function navigateHistory(direction: 'back' | 'forward') {
  if (!readMode || !pageActive || composing()) return;
  const tab = active();
  const history = tabHistory(tab);
  const fromPos = captureHistoryPosition(), fromPath = tab.path;
  const target = direction === 'back'
    ? history.back(fromPos.scrollTop, fromPos.anchor, fromPos.snapshot)
    : history.forward(fromPos.scrollTop, fromPos.anchor, fromPos.snapshot);
  if (!target) { syncNavButtons(); return; }
  try {
    if (target.returnTabId !== undefined && target.returnTabId !== tab.id) {
      const destTab = tabs.get(target.returnTabId);
      if (destTab) {
        if (!switchTab(destTab.id, true)) { history.rollback(direction); syncNavButtons(); return; }
        if (direction === 'back') {
          tabHistory(destTab).ensureForwardTo(
            { path: destTab.path, ...captureHistoryPosition() },
            { path: fromPath, ...fromPos, returnTabId: tab.id },
          );
        }
        if (destTab.path === target.path) restoreHistoryPosition(target);
        sidebar?.select(destTab.path);
        syncNavButtons();
        return;
      }
    }
    if (target.path === tab.path) {
      restoreHistoryPosition(target);
      syncNavButtons();
      return;
    }
    const existing = await tabFor(target.path);
    if (existing && existing !== tab) {
      if (!switchTab(existing.id, true)) { history.rollback(direction); syncNavButtons(); return; }
      restoreHistoryPosition(target);
      sidebar?.select(existing.path);
      syncNavButtons();
      return;
    }
    if (!await confirmLeaveUnsaved(tab)) { history.rollback(direction); syncNavButtons(); return; }
    if (!pageActive || active() !== tab || composing()) { history.rollback(direction); syncNavButtons(); return; }
    await loadIntoTab(tab, target.path, false);
    if (!pageActive || composing()) return;
    restoreHistoryPosition(target);
    sidebar?.select(tab.path);
    syncNavButtons();
  } catch (error) {
    history.rollback(direction);
    syncNavButtons();
    throw error;
  }
}
// Compare: the active tab against Git history, in its own tab. The newer side is editable and goes back into the editor.
async function compareActive() {
  const tab = active();
  if (!isTauri() || !tab.path) { status.textContent = t('compare.no_git'); return; }
  const known = compareTabs.find(entry => entry.file === tab && !entry.conflict);
  if (known) { showCompare(known.id); return; }
  const path = tab.path;
  const info = await invoke<{ tracked: boolean }>('git_info', { path }).catch(error => { status.textContent = String(error); return undefined; });
  if (!info) return;
  if (!info.tracked) { status.textContent = t('compare.no_git'); return; }
  const lf = (text: string) => text.replace(/\r\n?/g, '\n');
  const entry = { id: --compareSeq, file: tab, name: getFileName(path), path } as CompareTab;
  const { openCompare } = await import('./diff-view');
  entry.handle = openCompare({
    fileName: entry.name,
    // A hidden file tab keeps its text in its saved state, not in the editor.
    current: () => (tab === active() ? view.state : tab.state).doc.toString(),
    history: () => invoke('git_history', { path }),
    read: (rev, name) => invoke<string>('git_file_at', { path, rev, name }).then(lf),
    // The panel only shows while its file is the active document, so the editor view holds the file.
    apply: text => {
      const old = view.state.doc.toString();
      let from = 0; while (from < old.length && from < text.length && old[from] === text[from]) from++;
      let end = 0; while (end < old.length - from && end < text.length - from && old[old.length - 1 - end] === text[text.length - 1 - end]) end++;
      if (from === old.length && from === text.length) return;
      view.dispatch({ changes: { from, to: old.length - end, insert: text.slice(from, text.length - end) } });
      status.textContent = t('compare.applied');
    },
    confirmDiscard: () => ask(t('compare.discard'), { title: 'MarkDew', kind: 'warning' }),
    closed: () => {
      const index = compareTabs.indexOf(entry); if (index >= 0) compareTabs.splice(index, 1);
      const wasShown = shownCompare === entry;
      if (wasShown) shownCompare = undefined;
      layoutCompare(); renderTabs();
      if (wasShown) view.focus();
    },
  }, workspace);
  compareTabs.push(entry);
  showCompare(entry.id);
}
function showCompare(id: number) {
  const entry = compareTabs.find(other => other.id === id); if (!entry) return false;
  if (active() !== entry.file && !switchTab(entry.file.id)) return false;
  shownCompare = entry; layoutCompare(); entry.handle.refresh(); renderTabs();
  return true;
}
async function discardConflictDrafts() {
  for (const entry of compareTabs) {
    if (entry.conflict && entry.handle.dirty() &&
        !await ask(`${entry.name}: ${t('compare.discard')}`, { title: 'MarkDew', kind: 'warning' })) return false;
  }
  return true;
}
async function closeCompare(id: number) { await compareTabs.find(entry => entry.id === id)?.handle.close(); }

function initSidebar(initialRoot: string, deferRead: boolean) {
  sidebar?.dispose();
  filesPane.replaceChildren();
  sidebar = fileSidebar(filesPane, {
    read: path => invoke('list_directory', { path, all: sidebarShowsAllFiles() }),
    allFiles: () => sidebarShowsAllFiles(),
    compare: path => { void operation(async () => {
      const existing = await tabFor(path);
      if (existing) switchTab(existing.id, true); else await addDocument('', path, false);
    }, true).then(() => compareActive()); },
    openExternal: path => {
      void invoke<'opened' | 'revealed'>('open_with_default_app', { path })
        .then(result => {
          status.textContent = t(result === 'revealed' ? 'sidebar.external_revealed' : 'sidebar.external_opened', { name: getFileName(path) });
        })
        .catch(error => { status.textContent = String(error); });
    },
    allowed: () => {
      if (!pageActive || busy) return false;
      if (composing()) { status.textContent = 'Finish text input, then use Files.'; return false; }
      return true;
    },
    choose: async () => {
      let selected: string | null = null;
      await operation(async () => {
        if (!isTauri()) throw new Error('Open the desktop app to choose a folder.');
        const path = await open({ directory: true, multiple: false, defaultPath: startFolder() });
        if (typeof path === 'string') {
          selected = path;
          await invoke('open_folder_window', { path }).catch(() => {});
        }
      }, true);
      return selected;
    },
    open: (path, options) => { void operation(async () => {
      const existing = await tabFor(path);
      if (existing) {
        if (options?.preview === false) { existing.preview = false; renderTabs(); }
        switchTab(existing.id, true);
        return;
      }
      if (options?.newTab) {
        await addDocument('', path, options?.preview ?? false);
        return;
      }
      const curr = active();
      if (!tabDirty(curr) && (curr.preview || !curr.path)) {
        await loadIntoTab(curr, path, true);
        return;
      }
      const uneditedPreviewTab = tabs.all.find(tab => tab.preview && !tabDirty(tab));
      if (uneditedPreviewTab) {
        switchTab(uneditedPreviewTab.id, true);
        await loadIntoTab(uneditedPreviewTab, path, true);
        return;
      }
      await addDocument('', path, true);
    }, true); },
    createFile: async (parent: string, name?: string) => {
      return await invoke<string>('create_file', { parent, name });
    },
    renameFile: async (oldPath: string, newPath: string) => {
      if (!pageActive || busy || composing()) throw new Error('Finish the current action, then move the file or folder.');
      busy = true; lockActive = true; applyLock();
      try {
        tabs.capture(view);
        const oldCanonical = await canonicalOf(oldPath);
        const parentCanonical = await canonicalOf(getParentDir(newPath));
        const newCanonical = parentCanonical + (parentCanonical.endsWith(getSeparator(parentCanonical)) ? '' : getSeparator(parentCanonical)) + getFileName(newPath);
        const sources = await invoke<{ path: string; source: string }[]>('move_reference_sources', { root: sidebar?.root() || layout.folder });
        const updates = sources.map(file => ({ ...file, next: applyReferenceChanges(file.source,
          moveReferenceChanges(file.source, file.path, oldCanonical, newCanonical)) })).filter(file => file.next !== file.source);
        const openFiles: { tab: DocumentTab; path: string; suffix?: string; changes: ReturnType<typeof moveReferenceChanges> }[] = [];
        for (const tab of tabs.all) {
          if (!tab.path) continue;
          const path = await canonicalOf(tab.path);
          const affected = pathKey(path) === pathKey(oldCanonical) || pathKey(path).startsWith(pathKey(oldCanonical) + getSeparator(oldCanonical));
          openFiles.push({ tab, path, suffix: affected ? path.slice(oldCanonical.length) : undefined,
            changes: moveReferenceChanges(tab.state.doc.toString(), path, oldCanonical, newCanonical) });
        }
        const result = await invoke<{ files: { path: string; source: string; uncertain: boolean }[]; warnings: string[] }>('rename_file',
          { oldPath, newPath, root: sidebar?.root() || layout.folder, updates });
        canonicalCache.clear();
        for (const { tab, path, suffix, changes } of openFiles) {
          if (suffix !== undefined) tab.path = newCanonical + suffix;
          const written = result.files.find(file => pathKey(file.path) === pathKey(path));
          if (written) { tab.baseline = written.source; tab.uncertain = written.uncertain; }
          if (changes.length) {
            if (tab === active()) { view.dispatch({ changes }); tabs.capture(view); }
            else tab.state = tab.state.update({ changes }).state;
          }
          if (suffix !== undefined || changes.length || written) checkpoint(tab);
        }
        fileTransition(); report();
        if (result.warnings.length) status.textContent = result.warnings.join('\n');
      } finally { busy = terminating; lockActive = false; if (pageActive && !terminating) applyLock(); }
    },
    // The system dialog asks first. window.confirm cannot be relied on here: the dialog plugin replaces it with an async function.
    confirmDelete: async (name: string, isDirectory: boolean, path?: string) => {
      active().state = view.state;
      const paths = path ? await deletionPaths(path) : [];
      const unsaved = tabs.all.some(tab => tab.path && insideDeleted(tab.path, paths) && tabDirty(tab));
      return ask(t(isDirectory ? 'sidebar.confirm_delete_folder' : 'sidebar.confirm_delete', { name }) + (unsaved ? `\n\n${t('sidebar.confirm_delete_unsaved')}` : ''),
        { title: 'MarkDew', kind: 'warning', okLabel: t('sidebar.delete'), cancelLabel: t('sidebar.cancel') });
    },
    deletePath: async (targetPath: string) => {
      if (composing()) throw new Error('Finish text input, then delete the file.');
      const paths = await deletionPaths(targetPath);
      let failure = '';
      await invoke('delete_path', { path: targetPath });
      canonicalCache.clear();
      active().state = view.state;
      for (const tab of tabs.all.filter(other => other.path && insideDeleted(other.path, paths))) {
        // The file is gone and the user confirmed. Close its tab without the discard question,
        // and never record the file as a closed file.
        tab.path = ''; tab.uncertain = false; tab.preview = false;
        await closeTab(tab.id, true).catch(error => { failure = `The file is deleted, but its tab stays open. ${String(error)}`; });
      }
      fileTransition(); report();
      if (failure) status.textContent = failure;
      for (const tab of tabs.all) checkpoint(tab);
    },
  }, { root: initialRoot, deferRead, rootChanged: root => {
    layout.folderChanged(root);
    if (root) void invoke('add_recent_file', { path: root }).catch(() => {});
  }, showHeading: false });
  sidebar.select(active().path);
}
initSidebar(isTauri() ? layout.folder : '', filesPane.hidden);
// Settings → Files can change which files the sidebar lists, in this window or in another window.
window.addEventListener('markdew:sidebar-files-changed', () => sidebar?.refresh());
window.addEventListener('storage', event => { if (event.key === SIDEBAR_ALL_FILES_KEY) sidebar?.refresh(); });
if (isTauri()) {
  if (layout.folder) {
    void invoke('add_recent_file', { path: layout.folder }).catch(() => {});
  }
  void Promise.all([
    invoke<string | null>('take_initial_folder'),
    invoke<string | null>('take_initial_file'),
  ]).then(async ([folder, file]) => {
    if (folder) {
      layout.folderChanged(folder);
      initSidebar(folder, false);
      showSidebarView('files');
      void invoke('add_recent_file', { path: folder }).catch(() => {});
    }
    if (folder) {
      await initialization;
      await operation(() => restoreProjectFiles(folder), true);
      projectRoot = folder; rememberProjectFiles();
    }
    if (file) {
      await initialization;
      const curr = active();
      if (!tabDirty(curr) && (curr.preview || !curr.path)) {
        await loadIntoTab(curr, file, false);
      } else {
        await loadFile(file);
      }
      sidebar?.select(file);
    }
  }).catch(() => {});
}
// Opening a project folder opens the files that were open the last time this folder was a project.
// Files that no longer open are skipped. The active file of that time becomes active again.
async function restoreProjectFiles(folder: string) {
  const saved = rememberedFiles.get(folder);
  if (!saved) return;
  let activeTab: DocumentTab | undefined;
  for (const path of saved.files) {
    if (!pageActive || composing()) return;
    if (!isPathInsideFolder(path, folder)) continue;
    const tab = await loadFile(path).catch(() => undefined);
    if (tab && path === saved.active) activeTab = tab;
  }
  if (activeTab && tabs.get(activeTab.id)) switchTab(activeTab.id, true);
  sidebar?.select(active().path);
}
const autoRefreshInterval = setInterval(() => {
  if (!pageActive || busy || composing() || filesPane.hidden || document.hidden) return;
  if (filesPane.contains(document.activeElement)) return;
  sidebar?.refresh();
}, 5000);
window.addEventListener('focus', () => {
  if (!pageActive || busy || composing() || filesPane.hidden) return;
  if (filesPane.contains(document.activeElement)) return;
  sidebar?.refresh();
});
window.addEventListener('pagehide', () => { sidebar?.dispose(); clearInterval(autoRefreshInterval); }, { once: true });
filesButton.addEventListener('click', () => {
  if (!pageActive) return;
  if (busy || composing()) { status.textContent = 'Finish the file command or text input, then use Files.'; return; }
  const isSidebarOpen = !filesPane.hidden || !outlinePane.hidden;
  if (isSidebarOpen) {
    hideSidebar();
  } else {
    showSidebarView(sidebarStatus);
  }
});
if (isTauri()) {
  const hint = document.createElement('div'); hint.className = 'file-drop-hint'; hint.hidden = true;
  hint.setAttribute('role', 'status'); hint.textContent = 'Drop to open this Markdown file.';
  document.querySelector('.workspace')!.append(hint);
  const images = imageDrops(view, { scale: () => getCurrentWindow().scaleFactor(),
    policy: droppedImages.capture,
    report: notify,
    blocked: () => busy ? 'Wait for the file command, then drop the image.' : composing() ? 'Finish text input, then drop the image.' : null });
  const dispose = fileDrops(handler => getCurrentWindow().onDragDropEvent(handler),
    selected => { void operation(() => loadFile(selected), true); },
    message => { status.textContent = message; }, (visible, image) => {
      hint.hidden = !visible; hint.textContent = image ? 'Drop this image into document text.' : 'Drop to open this Markdown file.';
    }, (path, position) => { void images.drop(path, position); });
  window.addEventListener('pagehide', () => { dispose(); images.dispose(); }, { once: true });
}
document.querySelector('#save')!.addEventListener('click', () => void operation(saveFile));
document.querySelector('#save-as')!.addEventListener('click', () => void operation(() => saveFile(true)));
if (isTauri()) {
  const dispose = fileShortcuts(document, /Mac|iPhone|iPad|iPod/.test(navigator.platform),
    () => view.compositionStarted || tableComposing(view));
  window.addEventListener('pagehide', dispose, { once: true });
}
document.querySelector('#undo')!.addEventListener('click', () => { tableHistoryCommand(view, undo); });
document.querySelector('#redo')!.addEventListener('click', () => { tableHistoryCommand(view, redo); });
if (isTauri()) {
  let exchangePromise: Promise<ReturnType<typeof import('./pandoc-exchange').pandocExchange>> | undefined;
  const exchange = () => exchangePromise ??= import('./pandoc-exchange').then(({ pandocExchange }) => pandocExchange({
    document: () => ({ id: active().id, path: active().path, name: tabName(active()), markdown: text() }),
    invoke, save, open, notify, openFile: path => handleOpenFile(path), startFolder,
  }));
  const menuDispatch = (command: string): boolean => {
    if (command === 'import') { void operation(async () => (await exchange()).importFile(), true); return true; }
    if (command === 'export-pdf' || command === 'export-png') { openPrintView(command === 'export-pdf' ? 'pdf' : 'png'); return true; }
    if (command === 'export-settings') { showSettingsDialog({ onMeasure: () => view.requestMeasure(), category: 'export' }); return true; }
    if (command === 'export-previous' || command === 'export-overwrite') {
      void operation(async () => (await exchange()).exportPrevious(command === 'export-overwrite'), true); return true;
    }
    if (command.startsWith('export-')) {
      void operation(async () => (await exchange()).exportAs(command.slice('export-'.length)), true); return true;
    }
    if (['bold', 'italic', 'strike', 'code', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'paragraph'].includes(command)) {
      applyFormat(command as Format);
      view.focus();
      return true;
    }
    if (command === 'table') {
      insertTable(view);
      view.focus();
      return true;
    }
    if (command === 'code-block') {
      codeBlock(view);
      view.focus();
      return true;
    }
    if (command === 'quote') {
      applyFormat('paragraph');
      view.focus();
      return true;
    }
    if (command === 'link') {
      document.querySelector<HTMLButtonElement>('#link')?.click();
      return true;
    }
    if (command === 'find') {
      if (isModalOpen()) {
        const settingsSearch = document.querySelector<HTMLInputElement>('.settings-search-input');
        if (settingsSearch && settingsSearch.isConnected && !settingsSearch.disabled) {
          settingsSearch.focus();
          settingsSearch.select();
        }
        return true;
      }
      find(view);
      return true;
    }
    if (command === 'toggle-sidebar') {
      filesButton.click();
      return true;
    }
    if (command === 'toggle-outline') {
      outlineButton.click();
      return true;
    }
    if (command === 'read-mode') {
      readButton.click();
      return true;
    }
    if (command === 'source-mode') {
      sourceButton.click();
      return true;
    }
    if (command === 'open-folder') {
      void operation(async () => {
        if (!isTauri()) throw new Error('Open the desktop app to choose a folder.');
        const path = await open({ directory: true, multiple: false, defaultPath: startFolder() });
        if (typeof path === 'string') {
          await invoke('open_folder_window', { path });
        }
      }, true);
      return true;
    }
    if (command.startsWith('theme-')) {
      const mode = command.replace('theme-', '') as ThemeChoice;
      setTheme(mode);
      const select = document.querySelector<HTMLSelectElement>('#theme, select[aria-label="Theme"], .theme-control select');
      if (select && select.value !== mode) {
        select.value = mode;
        select.dispatchEvent(new Event('change'));
      }
      return true;
    }
    if (command === 'settings') {
      showSettingsDialog({ onMeasure: () => view.requestMeasure() });
      return true;
    }
    if (command === 'about') {
      showAboutDialog();
      return true;
    }
    return false;
  };
  const dispose = nativeMenu(document, callback => getCurrentWindow().listen('markdew-document-command', callback),
    command => pageActive && !busy && !composing() && !document.querySelector('.print-dialog') &&
      (!isModalOpen() || command === 'settings' || command === 'about' || command === 'find') &&
      (!noDocument() || ['new', 'open', 'open-folder', 'toggle-sidebar', 'toggle-outline', 'settings', 'about', 'import', 'export-settings', 'open-quickly'].includes(command) || command.startsWith('theme-')) &&
      (!['undo', 'redo'].includes(command) ||
      !(document.activeElement instanceof HTMLInputElement || document.activeElement instanceof HTMLTextAreaElement)),
    message => { status.textContent = message; }, menuDispatch);
  window.addEventListener('pagehide', dispose, { once: true });
  window.addEventListener('focus', syncMenuChecks);
  window.addEventListener('pagehide', () => window.removeEventListener('focus', syncMenuChecks), { once: true });
}
document.querySelector('#settings')?.addEventListener('click', () => {
  showSettingsDialog({ onMeasure: () => view.requestMeasure() });
});
document.querySelector('#about')?.addEventListener('click', () => {
  showAboutDialog();
});
document.querySelector('#find')!.addEventListener('click', () => {
  if (!find(view)) status.textContent = 'Finish text input, then open Find.';
});
document.querySelector('#outline-toggle')!.addEventListener('click', () => {
  if (!pageActive) return;
  if (busy || composing()) return;
  if (outlinePane.hidden) {
    showSidebarView('outline');
  } else {
    hideSidebar();
  }
});
backButton.addEventListener('click', () => { void operation(() => navigateHistory('back'), true); });
forwardButton.addEventListener('click', () => { void operation(() => navigateHistory('forward'), true); });
const isMacPlatform = /Mac|iPhone|iPad|iPod/.test(navigator.platform);
const editorEl = document.querySelector<HTMLElement>('#editor')!;
const onNavKeyDown = (event: KeyboardEvent) => {
  if (isMacPlatform ? event.key === 'Meta' : event.key === 'Control') {
    editorEl.classList.add('link-mod-active');
  }
  if (!readMode || !pageActive || busy || composing() || isModalOpen() || event.defaultPrevented || event.isComposing) return;
  const modOnly = (isMacPlatform ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey) && !event.altKey && !event.shiftKey;
  const altOnly = event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey;
  const isBack = (modOnly && event.key === '[') || (altOnly && event.key === 'ArrowLeft');
  const isForward = (modOnly && event.key === ']') || (altOnly && event.key === 'ArrowRight');
  if (isBack) { event.preventDefault(); void operation(() => navigateHistory('back'), true); }
  else if (isForward) { event.preventDefault(); void operation(() => navigateHistory('forward'), true); }
};
const onNavKeyUp = (event: KeyboardEvent) => {
  if (isMacPlatform ? event.key === 'Meta' : event.key === 'Control') {
    editorEl.classList.remove('link-mod-active');
  }
};
const onNavBlur = () => { editorEl.classList.remove('link-mod-active'); };
const onNavMouseDown = (event: MouseEvent) => {
  if (readMode && (event.button === 3 || event.button === 4)) event.preventDefault();
};
const onNavMouseUp = (event: MouseEvent) => {
  if (!readMode || !pageActive || busy || composing() || isModalOpen()) return;
  if (event.button === 3) { event.preventDefault(); void operation(() => navigateHistory('back'), true); }
  else if (event.button === 4) { event.preventDefault(); void operation(() => navigateHistory('forward'), true); }
};
window.addEventListener('keydown', onNavKeyDown);
window.addEventListener('keyup', onNavKeyUp);
window.addEventListener('blur', onNavBlur);
window.addEventListener('mousedown', onNavMouseDown);
window.addEventListener('mouseup', onNavMouseUp);
window.addEventListener('pagehide', () => {
  window.removeEventListener('keydown', onNavKeyDown);
  window.removeEventListener('keyup', onNavKeyUp);
  window.removeEventListener('blur', onNavBlur);
  window.removeEventListener('mousedown', onNavMouseDown);
  window.removeEventListener('mouseup', onNavMouseUp);
}, { once: true });
readButton.addEventListener('click', () => {
  if (composing()) { status.textContent = 'Finish text input, then change read mode.'; syncMenuChecks(); return; }
  readMode = !readMode;
  readButton.setAttribute('aria-pressed', String(readMode));
  document.querySelector('#editor')!.classList.toggle('read-mode', readMode);
  applyLock(); syncMenuChecks(); syncNavButtons();
  status.textContent = readMode ? t('toolbar.read_mode_on') : '';
});
document.querySelector('#source')!.addEventListener('click', () => {
  if (composing()) { status.textContent = 'Finish text input, then change the display.'; syncMenuChecks(); return; }
  active().sourceMode = !active().sourceMode;
  document.querySelector('#source')!.setAttribute('aria-pressed', String(active().sourceMode));
  document.querySelector('#editor')!.classList.toggle('source-mode', active().sourceMode);
  view.dispatch({ effects: display.reconfigure(active().sourceMode ? sourceDisplay() : livePreview) }); active().state = view.state; view.focus();
  syncMenuChecks();
});
document.querySelector('#check')!.addEventListener('click', () => void operation(async () => { const tab = active(); await invoke('check_save', { document: tab.id }); tab.uncertain = false; fileTransition(); report(); checkpoint(tab); await flushRecovery(tab); }));
function captureViewAnchor(nextSource: string) {
  const oldDoc = view.state.doc;
  const oldText = oldDoc.toString();
  const nextText = normalize(fromSource(nextSource).raw);
  const changes = ChangeSet.of(
    compareDiff(oldText, nextText).map(c => ({ from: c.fromA, to: c.toA, insert: nextText.slice(c.fromB, c.toB) })),
    oldDoc.length,
  );
  const mapPos = (pos: number, assoc: -1 | 1 = 1) => {
    const clamped = Math.max(0, Math.min(oldDoc.length, pos));
    return changes.mapPos(clamped, assoc);
  };
  const selection = {
    anchor: mapPos(view.state.selection.main.anchor, -1),
    head: mapPos(view.state.selection.main.head, 1),
  };
  const scrollTop = view.scrollDOM.scrollTop;
  const scrollLeft = view.scrollDOM.scrollLeft;
  // Find the top visible line block at the current scroll offset and preserve its offset from the top of the viewport.
  let anchorPos = 0;
  let anchorOffset = scrollTop;
  let hasAnchorBlock = false;
  try {
    if (view.scrollDOM.clientHeight > 0 && view.contentHeight > 0) {
      const topBlock = view.lineBlockAtHeight(scrollTop + 8);
      anchorPos = mapPos(topBlock.from, -1);
      anchorOffset = scrollTop - topBlock.top;
      hasAnchorBlock = true;
    }
  } catch {
    // Fallback when viewportLines is empty in headless/unmeasured environments.
  }
  return {
    selection,
    scrollTop,
    scrollLeft,
    anchorPos,
    anchorOffset,
    hasAnchorBlock,
  };
}
function stabilizeScrollAfterReload(captured: ReturnType<typeof captureViewAnchor>) {
  const applyScroll = () => {
    if (!pageActive) return;
    if (captured.hasAnchorBlock && view.scrollDOM.clientHeight > 0 && view.contentHeight > 0) {
      const pos = Math.min(captured.anchorPos, view.state.doc.length);
      const block = view.lineBlockAt(pos);
      view.scrollDOM.scrollTop = Math.max(0, block.top + captured.anchorOffset);
    } else {
      view.scrollDOM.scrollTop = captured.scrollTop;
    }
    view.scrollDOM.scrollLeft = captured.scrollLeft;
  };
  applyScroll();
  view.requestMeasure({
    read: () => {
      if (!captured.hasAnchorBlock || view.scrollDOM.clientHeight <= 0 || view.contentHeight <= 0) {
        return null;
      }
      const pos = Math.min(captured.anchorPos, view.state.doc.length);
      return view.lineBlockAt(pos).top;
    },
    write: top => {
      if (!pageActive) return;
      if (top !== null) {
        view.scrollDOM.scrollTop = Math.max(0, top + captured.anchorOffset);
      } else {
        view.scrollDOM.scrollTop = captured.scrollTop;
      }
      view.scrollDOM.scrollLeft = captured.scrollLeft;
    },
  });
}
function restoreReloadedState(source: string, tab: DocumentTab) {
  const captured = captureViewAnchor(source);
  const nextLen = normalize(fromSource(source).raw).length;
  const nextState = state(source, tab).update({
    selection: {
      anchor: Math.min(captured.selection.anchor, nextLen),
      head: Math.min(captured.selection.head, nextLen),
    },
  }).state;
  tab.state = nextState;
  view.setState(nextState);
  stabilizeScrollAfterReload(captured);
}
async function reloadFile() {
  const tab = active(); if (!tab.path) return;
  if (!await discard()) return;
  checkpoint(); await flushRecovery();
  const loaded = await invoke<{ source: string; path: string }>('open_document', { document: tab.id, path: tab.path });
  tab.path = loaded.path; tab.baseline = loaded.source; fileTransition(); restoreReloadedState(loaded.source, tab); applyLock();
  report(); checkpoint(); await flushRecovery();
}
function applyExactSource(source: string) {
  if (text() === source) return;
  const captured = captureViewAnchor(source);
  const record = fromSource(source), next = normalize(record.raw);
  const changes = compareDiff(view.state.doc.toString(), next)
    .map(change => ({ from: change.fromA, to: change.toA, insert: next.slice(change.fromB, change.toB) }));
  view.dispatch({
    changes,
    selection: {
      anchor: Math.min(captured.selection.anchor, next.length),
      head: Math.min(captured.selection.head, next.length),
    },
    effects: restoreSource.of(record),
  });
  stabilizeScrollAfterReload(captured);
}
async function conflictSnapshot(tab: DocumentTab, path: string): Promise<DiskSnapshot> {
  if (tab.path !== path || tab.uncertain) throw new Error(t('conflict.unavailable'));
  const result = await invoke<FileStatus>('file_status', { document: tab.id });
  if (tab.path !== path || tab.uncertain) throw new Error(t('conflict.unavailable'));
  if (result.kind === 'changed') return result;
  if (result.kind === 'unchanged') return { source: tab.baseline, generation: result.generation };
  throw new Error(result.kind === 'unavailable' ? result.message : t('conflict.unavailable'));
}
async function acceptConflict(tab: DocumentTab, path: string, source: string, disk: DiskSnapshot, expectedEditor: string) {
  if (tab !== active() || tab.path !== path || text() !== expectedEditor) throw new Error(t('conflict.changed_editor'));
  if (tab.uncertain) throw new Error(t('conflict.unavailable'));
  checkpoint(tab); await flushRecovery(tab);
  await invoke('accept_file_change', { document: tab.id, generation: disk.generation, source: disk.source });
  tab.baseline = disk.source;
  applyExactSource(source);
  fileTransition(); report(); checkpoint(tab); await flushRecovery(tab);
}
async function reviewFileConflict() {
  const tab = active(), path = tab.path;
  const known = compareTabs.find(entry => entry.file === tab && entry.conflict);
  if (known) { showCompare(known.id); return; }
  const disk = await conflictSnapshot(tab, path);
  const entry = { id: --compareSeq, file: tab, name: getFileName(path), path, conflict: true } as CompareTab;
  const { openConflict } = await import('./conflict-view');
  entry.handle = openConflict({
    fileName: entry.name, current: () => tab === active() ? text() : tabSource(tab), disk,
    readDisk: () => conflictSnapshot(tab, path),
    apply: async (source, disk, expectedEditor) => {
      // The panel keeps its draft until this operation succeeds, including recovery.
      if (busy || composing() || tab !== active()) throw new Error(t('conflict.unavailable'));
      let failure: unknown;
      await operation(async () => {
        try { await acceptConflict(tab, path, source, disk, expectedEditor); }
        catch (error) { failure = error; }
      }, true);
      if (failure) throw failure;
    },
    confirmDiscard: () => ask(t('compare.discard'), { title: 'MarkDew', kind: 'warning' }),
    closed: () => {
      const index = compareTabs.indexOf(entry); if (index >= 0) compareTabs.splice(index, 1);
      const wasShown = shownCompare === entry;
      if (wasShown) shownCompare = undefined;
      layoutCompare(); renderTabs();
      if (wasShown) view.focus();
    },
  }, workspace);
  compareTabs.push(entry); showCompare(entry.id);
}
async function useEditorForConflict() {
  const tab = active(), path = tab.path, expectedEditor = text();
  const disk = await conflictSnapshot(tab, path);
  await acceptConflict(tab, path, expectedEditor, disk, expectedEditor);
}
async function loadFileChange(result: FileStatus & { kind: 'changed' }) {
  const tab = active();
  if (tab.uncertain) { showFileWarning?.({ kind: 'uncertain', generation: result.generation }); return; }
  const current = text(), merged = mergeFileChange(tab.baseline, current, result.source);
  if (merged === undefined) { showFileWarning?.(result); return; }
  const clean = !dirty();
  checkpoint(tab); await flushRecovery(tab);
  await invoke('accept_file_change', { document: tab.id, generation: result.generation, source: result.source });
  tab.baseline = result.source;
  if (clean) restoreReloadedState(merged, tab);
  else applyExactSource(merged);
  fileTransition(); applyLock(); report(); checkpoint(tab); await flushRecovery(tab);
}
if (isTauri()) {
  showFileWarning = fileWarning(tools, () => void operation(reloadFile, true),
    () => void operation(() => saveFile(true)), () => void watcher?.check(),
    () => void operation(reviewFileConflict, true), () => void operation(useEditorForConflict, true));
  watcher = new FileWatcher(() => active().path ? { path: active().path, version: fileVersion } : undefined,
    () => !busy && !composing() && !tableInputView(view) &&
      !compareTabs.some(entry => entry.file === active() && entry.conflict) &&
      !document.querySelector('[data-html-editable][contenteditable="true"]'),
    () => invoke<FileStatus>('file_status', { document: active().id }), result => {
      const clean = !dirty() && !active().uncertain;
      if (result.kind === 'changed') void operation(() => loadFileChange(result), true);
      // An editor may replace the file in steps, so it can be missing for a moment. A clean document
      // shows no warning here. The next poll finds the file again and reloads it.
      else if (result.kind === 'unavailable' && clean) showFileWarning!(undefined);
      else showFileWarning!(result);
    });
  const checkFile = document.createElement('button'); checkFile.textContent = 'Check File'; checkFile.id = 'check-file';
  checkFile.addEventListener('click', () => void watcher?.check()); document.querySelector('header')!.append(checkFile);
  const timer = setInterval(() => { if (document.visibilityState === 'visible') void watcher?.check(); }, 2000);
  window.addEventListener('focus', () => { void watcher?.check(); syncChangeBaseline(active()); });
  window.addEventListener('pagehide', () => { clearInterval(timer); watcher?.dispose(); }, { once: true });
}
if (isTauri()) {
  const panel = recoveryPanel(tools,
    async () => { await initialization; return await invoke<RecoveryListing>('recovery_list', { document: active().id }); },
    async id => {
      // operation reports errors to the app and keeps current source on failures.
      await operation(async () => {
        checkpoint(); await flushRecovery();
        const tab = active(); const copy = await invoke<{ source: string; label: string }>('recovery_copy', { document: tab.id, id });
        await addDocument(copy.source);
      }, true);
    }, async () => {
      if (!started) { await startRecovery(); return; }
      for (const tab of tabs.all) {
        if (!tab.recovery) attachRecovery(tab, await invoke<RecoveryListing>('recovery_document', { document: tab.id }));
        checkpoint(tab); await flushRecovery(tab);
      }
    },
    async id => {
      await invoke('recovery_discard', { document: active().id, id });
    },
    async () => {
      await invoke('recovery_discard_all', { document: active().id });
    });
  recoveryError = panel.error;
  const recoveryButton = document.createElement('button'); recoveryButton.textContent = 'Recovery';
  document.querySelector('header')!.append(recoveryButton);
  recoveryButton.addEventListener('click', () => void panel.show());
  type Startup = { documents: { id: number; path: string; baseline: string; uncertain: boolean }[];
    sessions: { document: number; session: string; revision: number }[]; recovery: RecoveryListing };
  let started = false, starting = false;
  function startRecovery(): Promise<void> {
    if (starting) return initialization;
    if (busy && started) return initialization;
    starting = true;
    busy = true; lockActive = true; applyLock();
    const previous = active(); previous.state = view.state;
    initialization = invoke<Startup>('document_start').then(startup => {
      if (!startup.documents.length) throw new Error('No document returned by the host. Retry recovery.');
      const documents = startup.documents.map(info => {
        // Programmatic early edits in a fresh empty document are kept. Native
        // input is locked until startup completes.
        const source = info.id === previous.id && !info.path && !info.baseline ? tabSource(previous) : info.baseline;
        const tab: DocumentTab = { ...info, sourceMode: false, state: state(source, { ...info, sourceMode: false }) };
        // A fresh window keeps its blank start tab as the placeholder of the empty state.
        if (previous.placeholder && startup.documents.length === 1 && !info.path && !source) tab.placeholder = true;
        const token = startup.sessions.find(token => token.document === tab.id);
        if (!token) throw new Error('Recovery session is missing. Retry recovery.');
        attachRecovery(tab, token); return tab;
      });
      tabs = new DocumentTabs(documents[0], inputLock);
      for (const tab of documents.slice(1)) tabs.add(tab);
      view.setState(active().state);
      if (view.hasFocus) {
        (view.contentDOM as HTMLElement).blur();
        (document.activeElement as HTMLElement)?.blur?.();
      }
      busy = false; lockActive = false; applyLock();
      started = true; fileTransition(); report(); checkpoint();
      void nativeOpen?.ready();
      document.querySelector('#editor')!.setAttribute('role', 'tabpanel');
      document.querySelector('#editor')!.setAttribute('aria-labelledby', `document-tab-${active().id}`);
    }).catch(reason => { panel.error(reason); throw reason; }).finally(() => { starting = false; });
    return initialization;
  }
  void startRecovery().then(() => {
    const isMain = !getCurrentWindow().label || getCurrentWindow().label === 'main';
    if (isMain) {
      void panel.show(true);
      if (isTauri()) void runAutoUpdateCheck({
        check: () => checkAppUpdates(''),
        onUpdate: showUpdateNotice,
      });
    }
  }).catch(() => {});
}
function showUpdateNotice(update: UpdateInfo): void {
  const notice = document.createElement('div');
  notice.className = 'update-notice';
  const text = document.createElement('span');
  text.setAttribute('role', 'status');
  text.textContent = t('general.auto_update_notice').replace('{v}', update.version);
  const status = document.createElement('div');
  status.className = 'update-notice-status';
  const action = document.createElement('button');
  action.type = 'button';
  bindUpdateButton(action, update, status);
  const dismiss = document.createElement('button');
  dismiss.type = 'button';
  dismiss.setAttribute('aria-label', 'Close');
  dismiss.innerHTML = '&times;';
  dismiss.addEventListener('click', () => notice.remove());
  notice.append(text, action, dismiss, status);
  document.body.append(notice);
}
if (isTauri()) void getCurrentWindow().onCloseRequested(async event => {
  event.preventDefault(); if (busy) return;
  await operation(async () => {
    if (!await discardConflictDrafts()) return;
    for (const tab of tabs.all) if (!await discard(tab)) return;
    for (const tab of tabs.all) { checkpoint(tab); await flushRecovery(tab); }
    try {
      for (const tab of tabs.all) await tab.recovery!.clear();
      await getCurrentWindow().destroy();
    } catch (error) {
      // Window Close clears are not atomic. Rebuild every retained dirty copy
      // when a later clear or destruction fails; keep the window open.
      for (const tab of tabs.all) checkpoint(tab);
      const results = await Promise.allSettled(tabs.all.map(tab => flushRecovery(tab)));
      for (const result of results) if (result.status === 'rejected') recoveryError(result.reason);
      throw error;
    }
  }, true);
});
if (isTauri()) {
  let activeQuit: number | undefined;
  async function quit(request: number) {
    if (!Number.isSafeInteger(request) || request <= 0 || activeQuit === request) return;
    activeQuit = request;
    let approved = false;
    if (busy || composing()) {
      status.textContent = 'Finish the current command or text input, then repeat Quit.';
    } else await operation(async () => {
      if (!await discardConflictDrafts()) return;
      for (const tab of tabs.all) if (!await discard(tab)) return;
      // Quit keeps the confirmed recovery copy. Close has a separate clear policy.
      for (const tab of tabs.all) { checkpoint(tab); await flushRecovery(tab); }
      await invoke('resolve_quit', { request, allow: true });
      approved = true; terminating = true;
    }, true);
    if (!approved) {
      try { await invoke('resolve_quit', { request, allow: false }); }
      catch (error) { status.textContent = String(error); }
    }
    activeQuit = undefined;
  }
  void (async () => {
    let ready = false, queued: number | undefined;
    await getCurrentWindow().listen<number>('markdew-quit-request', event => {
      if (ready) void quit(event.payload); else queued = event.payload;
    });
    const pending = await invoke<number | null>('quit_ready');
    ready = true;
    if (pending != null) void quit(pending); else if (queued != null) void quit(queued);
  })().catch(error => { status.textContent = `Quit protection is unavailable. Keep this window open. ${String(error)}`; });
}
