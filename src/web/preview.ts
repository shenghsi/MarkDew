import { EditorState, Range, RangeSet, StateEffect, StateField } from '@codemirror/state';
import { forceParsing, syntaxTree, syntaxTreeAvailable } from '@codemirror/language';
import { expandPreview } from './preview-effects';
export { expandPreview } from './preview-effects';
import { Decoration, DecorationSet, EditorView, ViewPlugin, ViewUpdate, WidgetType } from '@codemirror/view';
import { Tree, SyntaxNode } from '@lezer/common';
import { mathRanges } from './math-ranges';
import { mountResult, renderDiagram } from './renderers';
import { mountPhrasingHTML } from './phrasing-html';
import { mountBlockHTML } from './block-html';
import { TableEditor, tableCellEffect, tableCellField, tableComposing, tableEditor, tableHistoryView, tableImageVersion } from './table';
import { blockItems, Marker, MarkerWidget } from './block-preview';
import { imageDocument, imagePath, imageReader, ImageInfo, mountImage, setImagePath } from './images';
import { footnoteField, footnotes, Footnotes, NoteDefinition, overlaps } from './footnotes';
import { mountFootnote } from './footnote-renderer';
import { physicalLines } from './physical-lines';
import { createIndex, updateIndex, Index, Counts } from './preview-index';
import { noteEligible, stableNotes } from './preview-note-index';
import { clickOffsetInNode } from './dom-coords';
import { codeFenceInput } from './code-fence-input';

type Kind = 'math' | 'mermaid' | 'html' | 'inline-html' | 'table' | 'image' | 'frontmatter' | 'footnote' | 'footnote-definition';
interface Item { from: number; to: number; kind?: Kind; source?: string; block?: boolean;
  phrasingType?: 'paragraph' | 'heading';
  quoteDepth?: number;
  revealFrom?: number;
  revealTo?: number;
  codeTab?: { language: string; fenceFrom: number; fenceTo: number; fence: string };
  codeClose?: boolean;
  mathTab?: boolean;
  rule?: boolean;
  replaceFrom?: number;
  listMarkers?: Marker[];
  listDepth?: number;
  className?: string; hide?: { from: number; to: number }[]; line?: boolean; style?: string; marker?: Marker; image?: ImageInfo; imageVersion?: number; imageBodyFrom?: number;
  note?: { label: string; number?: number; duplicate?: boolean }; definition?: NoteDefinition }
interface Group { from: number; to: number; items: Item[] }
interface PlanBase { tree: Tree; decorations: DecorationSet; imagePath: string; imageVersion: number; groups?: Group[]; noteAware?: boolean }
interface FullPlan extends PlanBase { mode: 'full'; items: Item[]; index?: Index; ordinaryItems?: Item[]; ordinaryGroups?: Group[] }
interface IndexedPlan extends PlanBase { mode: 'indexed'; index: Index; localCounts: Counts }
// Large documents paint once with no preview work, then expand on the next
// transaction. That keeps the first EditorView frame near-empty of Markdown
// decoration CPU so open/response move toward the 100x render target.
interface PartialPlan extends PlanBase { mode: 'partial'; items: Item[]; coveredFrom: number; coveredTo: number; index?: undefined }
type Plan = FullPlan | IndexedPlan | PartialPlan;
const largePreviewDoc = 16 * 1024;
const firstPaintWindow = 2 * 1024;
// Decorate this far beyond the viewport, in document bytes, so a flick lands
// on Markdown that is already formatted. Half of it is slack: the slice grows
// before the viewport reaches raw source.
const viewportMargin = 24 * 1024;
const scrollWindowMax = 80 * 1024;
const paintGrowth = 4;

// The slice to format for this viewport, or null when the current coverage
// already contains the viewport plus half a margin of not-yet-visible text.
export function previewScrollTarget(docLength: number, viewFrom: number, viewTo: number,
  coveredFrom: number, coveredTo: number): { from: number; until: number } | null {
  if (viewTo <= viewFrom) {
    if (viewFrom === 0) {
      const until = Math.min(docLength, firstPaintWindow);
      if (coveredFrom === 0 && coveredTo >= until) return null;
      return { from: 0, until };
    }
    if (coveredTo > coveredFrom && coveredFrom <= viewFrom && coveredTo >= viewFrom) return null;
  }
  const span = Math.max(viewTo - viewFrom, 1);
  const lead = Math.max(viewportMargin, span);
  let from = Math.max(0, viewFrom - lead);
  let until = Math.min(docLength, viewTo + lead);
  if (until - from > scrollWindowMax) {
    const mid = (viewFrom + viewTo) / 2;
    from = Math.max(0, Math.floor(mid - scrollWindowMax / 2));
    until = Math.min(docLength, from + scrollWindowMax);
  }
  from = Math.min(from, viewFrom);
  until = Math.max(until, Math.min(docLength, viewTo));
  const safeFrom = Math.max(0, viewFrom - Math.floor((viewFrom - from) / 2));
  const safeTo = Math.min(docLength, viewTo + Math.floor((until - viewTo) / 2));
  if (coveredTo > coveredFrom && coveredFrom <= safeFrom && coveredTo >= safeTo) return null;
  return { from, until };
}

export const setEditorActive = StateEffect.define<boolean>();

export const editorActiveField = StateField.define<boolean>({
  create() {
    return false;
  },
  update(value, tr) {
    if (tr.state.readOnly) return false;
    for (const effect of tr.effects) {
      if (effect.is(setEditorActive)) return effect.value;
      if (effect.is(tableCellEffect)) return true;
    }
    if (!value) {
      if (tr.docChanged || tr.selection || tr.isUserEvent('select') || tr.isUserEvent('input') || tr.isUserEvent('delete')) {
        return true;
      }
    }
    return value;
  },
});

export function selected(state: EditorState, from: number, to: number) {
  if (state.readOnly || state.field(editorActiveField, false) === false) return false;
  return state.selection.ranges.some(range => range.from <= to && range.to >= from);
}
// True while the last selection came from a pointer click or drag. Then a caret that only
// touches an inline equation does not turn it into source, so a click beside it repaints nothing.
export const pointerSelection = StateField.define<boolean>({
  create: () => false,
  update: (value, tr) => tr.selection || tr.docChanged ? tr.isUserEvent('select.pointer') : value,
});
function itemSelected(state: EditorState, item: Item, from: number, to: number) {
  if (state.readOnly) return false;
  if (item.kind !== 'math' || item.block || state.field(pointerSelection, false) !== true) return selected(state, from, to);
  if (state.field(editorActiveField, false) === false) return false;
  return state.selection.ranges.some(range => range.from < to && range.to > from);
}
const selectionFrom = (item: Item) => Math.min(item.listMarkers?.[0].ownerFrom ?? item.marker?.ownerFrom ?? item.from,
  item.revealFrom ?? item.from);
const selectionTo = (item: Item) => item.revealTo ?? item.listMarkers?.[0].ownerTo ?? item.marker?.ownerTo ?? item.to;
export class CodeTypeTabWidget extends WidgetType {
  constructor(
    readonly language: string,
    readonly fenceFrom: number,
    readonly fenceTo: number,
    readonly fence: string
  ) {
    super();
  }

  eq(other: CodeTypeTabWidget) {
    return this.language === other.language &&
      this.fenceFrom === other.fenceFrom &&
      this.fenceTo === other.fenceTo &&
      this.fence === other.fence;
  }

  updateDOM(dom: HTMLElement): boolean {
    const input = dom.querySelector<HTMLInputElement>('.code-type-input');
    if (!input) return false;
    if (document.activeElement !== input) {
      input.value = this.language;
      const len = Math.max(input.value.length, input.placeholder.length);
      input.style.width = `${Math.min(160, Math.max(52, len * 7.5 + 16))}px`;
    }
    return true;
  }

  ignoreEvent(): boolean {
    return true;
  }

  toDOM(view: EditorView): HTMLElement {
    const tab = document.createElement('span');
    tab.className = 'code-type-tab';

    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'code-type-input';
    input.value = this.language;
    input.placeholder = 'Language';
    input.setAttribute('aria-label', 'Code language');
    input.spellcheck = false;
    input.autocomplete = 'off';

    const updateWidth = () => {
      const len = Math.max(input.value.length, input.placeholder.length);
      input.style.width = `${Math.min(160, Math.max(52, len * 7.5 + 16))}px`;
    };
    updateWidth();

    input.addEventListener('input', updateWidth);
    input.addEventListener('mousedown', e => { e.stopPropagation(); });
    input.addEventListener('pointerdown', e => { e.stopPropagation(); });
    input.addEventListener('click', e => { e.stopPropagation(); });

    let committed = false;
    const commit = () => {
      if (committed || view.state.readOnly) return;
      const newLang = input.value.trim();
      if (newLang !== this.language) {
        committed = true;
        const line = view.state.doc.lineAt(Math.min(view.state.doc.length, this.fenceFrom));
        const lineText = line.text;
        const fenceMatch = lineText.match(/^([ \t]*)(`{3,}|~{3,})/);
        const prefix = fenceMatch ? fenceMatch[0] : this.fence;
        view.dispatch({
          changes: { from: line.from, to: line.to, insert: prefix + newLang },
          userEvent: 'input'
        });
      }
    };

    input.addEventListener('change', commit);
    input.addEventListener('blur', commit);

    input.addEventListener('keydown', e => {
      if (e.key === 'Enter') {
        e.preventDefault();
        commit();
        view.focus();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        input.value = this.language;
        updateWidth();
        input.blur();
        view.focus();
      }
      e.stopPropagation();
    });

    tab.appendChild(input);
    return tab;
  }
}

// Names the equation block in revealed source, as the language tab names a code block.
export class MathTabWidget extends WidgetType {
  eq(other: MathTabWidget) { return other instanceof MathTabWidget; }
  ignoreEvent(): boolean { return true; }
  toDOM(): HTMLElement {
    const tab = document.createElement('span'); tab.className = 'code-type-tab math-type-tab';
    const label = document.createElement('span'); label.className = 'math-type-label'; label.textContent = 'Equation';
    tab.append(label); return tab;
  }
}

// A horizontal rule line shows as a rule until the cursor reaches its source.
export class RuleWidget extends WidgetType {
  eq(other: RuleWidget) { return other instanceof RuleWidget; }
  toDOM(): HTMLElement {
    const rule = document.createElement('span'); rule.className = 'preview-rule'; rule.setAttribute('role', 'separator');
    return rule;
  }
}

const replacementFrom = (item: Item) => item.replaceFrom ?? item.from;

class PreviewWidget extends WidgetType {
  constructor(readonly item: Item) { super(); }
  eq(other: PreviewWidget) {
    return this.item.from === other.item.from && this.item.to === other.item.to &&
      this.item.kind === other.item.kind && this.item.source === other.item.source && this.item.block === other.item.block &&
      this.item.phrasingType === other.item.phrasingType &&
      this.item.quoteDepth === other.item.quoteDepth &&
      this.item.revealFrom === other.item.revealFrom &&
      this.item.replaceFrom === other.item.replaceFrom && this.item.listDepth === other.item.listDepth &&
      JSON.stringify(this.item.listMarkers) === JSON.stringify(other.item.listMarkers) &&
      JSON.stringify(this.item.image) === JSON.stringify(other.item.image) && this.item.imageVersion === other.item.imageVersion &&
      this.item.imageBodyFrom === other.item.imageBodyFrom &&
      JSON.stringify(this.item.note) === JSON.stringify(other.item.note);
  }
  // Same content at a shifted position: keep the DOM so typing above a block does not redraw it.
  private signature() {
    const a = this.item;
    return JSON.stringify([a.kind, a.source, a.block, a.imageVersion, a.image, a.replaceFrom === undefined]);
  }
  updateDOM(dom: HTMLElement, view: EditorView) {
    const kind = this.item.kind;
    if (kind !== 'table') {
      const shiftable = kind === 'image' || kind === 'math' || kind === 'mermaid' || kind === 'frontmatter';
      const old = dom.dataset;
      if (!shiftable || dom.dataset.kind !== kind || old.sig !== this.signature()) return false;
      dom.dataset.from = String(this.item.from); dom.dataset.to = String(this.item.to);
      dom.dataset.replaceFrom = String(replacementFrom(this.item));
      return true;
    }
    dom.dataset.from = String(this.item.from); dom.dataset.to = String(this.item.to);
    return tableEditor(dom)?.refresh(this.item.from, this.item.to, this.item.source!) || false;
  }
  toDOM(view: EditorView): HTMLElement {
    const { item } = this;
    const dom = document.createElement(item.block ? 'div' : 'span');
    dom.className = `preview-widget preview-${item.kind}`;
    dom.dataset.from = String(item.from); dom.dataset.to = String(item.to);
    dom.dataset.replaceFrom = String(replacementFrom(item)); dom.dataset.kind = String(item.kind); dom.dataset.sig = this.signature();
    dom.tabIndex = item.kind === 'table' ? -1 : 0; dom.setAttribute('role', item.kind === 'table' || item.listMarkers ? 'group' : 'button');
    dom.setAttribute('aria-label', item.kind === 'table' ? 'Editable table' : `Edit ${item.kind === 'frontmatter' ? 'front matter' : item.kind === 'inline-html' ? 'HTML text' : item.kind} source`);
    const reveal = (point?: { x: number; y: number }) => {
      if (view.compositionStarted || tableComposing(view) || view.state.readOnly) return;
      tableEditor(dom)?.finish();
      const from = Number(dom.dataset.from);
      const to = Number(dom.dataset.to);
      let targetPos = from;
      let foundOffset = false;
      if (point && (point.x !== 0 || point.y !== 0)) {
        const bodyNode = dom.querySelector('pre, .preview-inline-html-body') || dom;
        const domOffset = clickOffsetInNode(bodyNode, point);
        if (domOffset !== null) {
          targetPos = Math.max(from, Math.min(to, from + domOffset));
          foundOffset = true;
        }
      }
      view.dispatch({ selection: { anchor: targetPos }, scrollIntoView: true });
      view.focus();
      if (point && (point.x !== 0 || point.y !== 0)) {
        const coordPos = view.posAtCoords(point);
        const minPos = Number(dom.dataset.replaceFrom);
        if (coordPos !== null && coordPos >= minPos && coordPos <= to) {
          view.dispatch({ selection: { anchor: coordPos } });
        }
      }
    };
    dom.addEventListener('mousedown', event => {
      if (view.state.readOnly) return;
      if (item.kind === 'html' && (event.target as HTMLElement).closest('[data-html-editable]')) return;
      if (item.listMarkers && (event.target as HTMLElement).closest('.md-list-marker, .md-task-toggle')) return;
      if (item.kind === 'table' && (event.target as HTMLElement).closest('th, td, .table-actions, .table-tools')) return;
      event.preventDefault();
      const mouse = event as MouseEvent;
      reveal({ x: mouse.clientX, y: mouse.clientY });
    });
    dom.addEventListener('click', event => {
      if (view.state.readOnly) return;
      if (item.kind === 'html' && (event.target as HTMLElement).closest('[data-html-editable]')) return;
      if (item.listMarkers && (event.target as HTMLElement).closest('.md-list-marker, .md-task-toggle')) return;
      event.preventDefault();
    });
    dom.addEventListener('keydown', event => {
      if (event.defaultPrevented) return;
      if (item.kind === 'html' && (event.target as HTMLElement).closest('[data-html-editable]')) return;
      if (item.listMarkers && (event.target as HTMLElement).closest('.md-list-marker, .md-task-toggle')) return;
      if (item.kind === 'table' && (event.target as HTMLElement).closest('th, td, .table-actions, .table-tools')) return;
      const key = (event as KeyboardEvent).key;
      if (key === 'Enter' || key === ' ') { event.preventDefault(); reveal(); }
    });
    if (item.kind === 'footnote') {
      const number = document.createElement('sup'); number.textContent = String(item.note!.number); dom.append(number);
      dom.setAttribute('aria-label', `Edit footnote ${item.note!.number}: ${item.note!.label}`);
    } else if (item.kind === 'footnote-definition') {
      const caption = document.createElement('span'); caption.className = 'preview-caption';
      caption.textContent = `Footnote ${item.note!.number || item.note!.label}${item.note!.duplicate ? ' · duplicate definition' : ''} · select to edit`;
      const body = document.createElement('div'); dom.append(caption, body);
      cancellations.set(dom, mountFootnote(body, item.definition!, () => view.requestMeasure()));
      dom.setAttribute('aria-label', `Edit footnote definition: ${item.note!.label}`);
    } else if (item.kind === 'frontmatter') {
      const caption = document.createElement('span'); caption.className = 'preview-caption'; caption.textContent = 'Front matter · select to edit';
      const source = document.createElement('pre'); source.textContent = item.source!; dom.append(caption, source);
    } else if (item.kind === 'image') cancellations.set(dom, mountImage(dom, item.image!, () => view.requestMeasure()));
    else if (item.kind === 'inline-html') {
      const state = view.state, bodyFrom = syntaxTree(state).topNode.getChild('Frontmatter')?.to || 0;
      if (item.quoteDepth) { dom.classList.add('md-quote'); dom.style.setProperty('--quote-depth', String(item.quoteDepth)); }
      let body = dom;
      if (item.listMarkers) {
        dom.classList.add('preview-list-paragraph'); dom.style.setProperty('--list-depth', String(item.listDepth || 0));
        body = document.createElement('div'); body.className = 'preview-inline-html-body';
        const markers = item.listMarkers.map(marker => new MarkerWidget(marker).toDOM(view));
        if (markers.length === 1) dom.append(markers[0], body);
        else {
          const prefix = document.createElement('span'); prefix.className = 'preview-list-markers';
          prefix.append(...markers); dom.append(prefix, body);
        }
        dom.dataset.ready = 'loading';
      }
      cancellations.set(dom, mountPhrasingHTML(body, { source: item.source!, doc: state.doc, bodyFrom,
        from: item.from, to: item.to, type: item.phrasingType!,
        notes: footnotes(state).references.filter(note => note.from >= item.from && note.to <= item.to)
          .map(note => ({ from: note.from - item.from, to: note.to - item.from, number: note.number })),
        path: state.field(imagePath, false) || '', document: state.facet(imageDocument) }, () => {
          if (body !== dom) {
            dom.dataset.ready = body.dataset.ready; dom.title = body.title;
            dom.classList.toggle('preview-html', body.classList.contains('preview-html'));
          }
          view.requestMeasure();
        }));
    }
    else if (item.kind === 'html') {
      const state = view.state, bodyFrom = syntaxTree(state).topNode.getChild('Frontmatter')?.to || 0;
      cancellations.set(dom, mountBlockHTML(dom, { source: item.source!, doc: state.doc, bodyFrom,
        from: item.from, to: item.to, view,
        path: state.field(imagePath, false) || '',
        document: state.facet(imageDocument) }, () => view.requestMeasure()));
    } else if (item.kind === 'table') new TableEditor(dom, view, item.from, item.to, item.source!);
    else if (item.kind === 'math' && item.block && !item.source!.trim()) {
      dom.classList.add('preview-math-empty'); dom.textContent = 'Empty equation';
    } else {
      const mathKey = item.kind === 'math' ? `${item.block ? 'b' : 'i'}:${item.source}` : '';
      const known = mathKey ? renderedMath.get(mathKey) : undefined;
      // A formula that was drawn before paints at once. A caret that touches and leaves
      // an equation then rebuilds it without the "Rendering…" flash.
      if (known !== undefined) { dom.innerHTML = known; dom.dataset.ready = 'true'; }
      else dom.textContent = 'Rendering…';
      const promise = known !== undefined ? Promise.resolve(known)
        : item.kind === 'math' ? import('./math-renderer').then(module => module.renderMath(item.source!, !!item.block)).then(html => {
            if (renderedMath.size >= 512) renderedMath.delete(renderedMath.keys().next().value!);
            renderedMath.set(mathKey, html); return html;
          })
        : renderDiagram(item.source!);
      if (item.kind === 'mermaid') diagramViews.set(dom, { source: item.source!, view });
      cancellations.set(dom, mountResult(dom, promise, () => view.requestMeasure()));
    }
    return dom;
  }
  destroy(dom: HTMLElement) { tableEditor(dom)?.destroy(); cancellations.get(dom)?.(); cancellations.delete(dom); }
  get estimatedHeight() { return this.item.block ? (this.item.kind === 'html' ? 24 : 100) : -1; }
}
const renderedMath = new Map<string, string>();
const cancellations = new WeakMap<HTMLElement, () => void>();
const diagramViews = new WeakMap<HTMLElement, { source: string; view: EditorView }>();
// Diagram settings change layout, so mounted diagrams render again with the new options.
export function rerenderDiagrams(root: ParentNode = document) {
  for (const dom of Array.from(root.querySelectorAll<HTMLElement>('.preview-mermaid'))) {
    const entry = diagramViews.get(dom); if (!entry || !dom.isConnected) continue;
    cancellations.get(dom)?.(); dom.classList.remove('preview-error');
    cancellations.set(dom, mountResult(dom, renderDiagram(entry.source), () => entry.view.requestMeasure()));
  }
}

function children(node: SyntaxNode) {
  const result: SyntaxNode[] = [];
  for (let child = node.firstChild; child; child = child.nextSibling) result.push(child);
  return result;
}
function hasInlineHTML(node: SyntaxNode): boolean {
  return node.name === 'HTMLTag' || children(node).some(hasInlineHTML);
}

function analyzePreview(state: EditorState, tree: Tree, imageVersion: number,
  readImage: ReturnType<typeof imageReader>, notes: Footnotes) {
  const blocks: Item[] = blockItems(state, tree), items: Item[] = [];
  const markersByLine = new Map<number, Marker[]>();
  for (const block of blocks) if (block.marker) {
    const lineFrom = state.doc.lineAt(block.marker.from).from;
    const markers = markersByLine.get(lineFrom) || [];
    markers.push(block.marker); markersByLine.set(lineFrom, markers);
  }
  const read = (from: number, to: number) => state.doc.sliceString(from, to);
  let hasImage = false;
  tree.iterate({ enter(ref) {
    const node = ref.node, { from, to, name } = node;
    if (notes.definitions.some(note => from >= note.from && to <= note.to)) return false;
    if (name === 'Frontmatter') {
      if (to > from) items.push({ from, to, className: 'md-frontmatter-source' });
      if (children(node).filter(child => child.name === 'DashLine').length === 2)
        items.push({ from, to, kind: 'frontmatter', source: read(from, to), block: true });
      return false;
    }
    if (name === 'Image') {
      hasImage = true;
      if (items.some(item => item.kind === 'math' && item.from <= from && item.to >= to)) return false;
      const image = readImage(read(from, to));
      if (image) items.push({ from, to, kind: 'image', image, imageVersion });
      return false;
    }
    if (name === 'HorizontalRule') {
      if (to > from) items.push({ from, to, rule: true });
      return false;
    }
    if (name === 'MathBlock') {
      const startLine = state.doc.lineAt(from), endLine = state.doc.lineAt(to);
      const inner: string[] = [];
      for (let number = startLine.number + 1; number < endLine.number; number++) inner.push(state.doc.line(number).text);
      items.push({ from: startLine.from, to: endLine.to, kind: 'math', source: inner.join('\n'), block: true });
      // As in a code block, the fence lines collapse and the formula lines show.
      const hasLines = endLine.number > startLine.number + 1;
      const hidden = (line: { from: number; to: number }) =>
        items.push({ from: line.from, to: line.to, className: 'md-code-fence-hidden', line: true });
      items.push({ from: hasLines ? state.doc.line(startLine.number + 1).from : startLine.from,
        to: hasLines ? state.doc.line(startLine.number + 1).from : startLine.from, mathTab: true });
      if (hasLines) hidden(startLine);
      else items.push({ from: startLine.from, to: startLine.to, className: 'md-code-line md-math-line md-code-first md-code-last', line: true });
      for (let number = startLine.number + 1; number < endLine.number; number++) {
        const line = state.doc.line(number), classes = ['md-code-line', 'md-math-line'];
        if (number === startLine.number + 1) classes.push('md-code-first');
        if (number === endLine.number - 1) classes.push('md-code-last');
        items.push({ from: line.from, to: line.to, className: classes.join(' '), line: true });
      }
      hidden(endLine);
      return false;
    }
    if (name === 'FencedCode' || name === 'CodeBlock') {
      const startLine = state.doc.lineAt(from);
      const endPos = (to > from && state.doc.lineAt(to).from === to) ? to - 1 : to;
      const endLine = state.doc.lineAt(endPos);

      if (name === 'FencedCode') {
        const info = children(node).find(child => child.name === 'CodeInfo');
        const language = info ? read(info.from, info.to).trim().split(/\s/)[0] : '';
        const code = children(node).find(child => child.name === 'CodeText');
        const firstMark = children(node).find(child => child.name === 'CodeMark');
        const marks = children(node).filter(child => child.name === 'CodeMark');
        const closingMark = marks.length > 1 ? marks[marks.length - 1] : null;
        const fenceStr = firstMark ? read(firstMark.from, firstMark.to) : '```';
        const fenceChar = fenceStr[0];
        const fenceLen = fenceStr.length;
        const swallowed = code ? new RegExp(`(?:^|\\n)[ ]{0,3}${fenceChar}{${fenceLen},}`).test(read(code.from, code.to)) : false;

        if (!closingMark || swallowed) {
          const codeFrom = firstMark ? firstMark.from : startLine.from;
          if (startLine.to > codeFrom) {
            items.push({
              from: codeFrom,
              to: startLine.to,
              className: 'md-code',
            });
          }
          return false;
        }

        if (language === 'mermaid' || language === 'math' || language === 'latex') {
          items.push({ from, to, kind: language === 'mermaid' ? 'mermaid' : 'math', source: code ? read(code.from, code.to) : '', block: true });
          return false;
        }

        const tabFrom = firstMark ? firstMark.from : startLine.from;
        const hasCodeLines = endLine.number > startLine.number + 1;

        if (hasCodeLines) {
          // Opening fence line is collapsed to 0px
          items.push({
            from: startLine.from,
            to: startLine.to,
            className: 'md-code-fence-hidden',
            line: true,
          });
          if (startLine.to >= tabFrom) {
            items.push({
              from: tabFrom,
              to: startLine.to,
              codeClose: true,
            });
          }

          // Interactive Language Tab anchored to first actual code line
          const firstCodeLine = state.doc.line(startLine.number + 1);
          items.push({
            from: firstCodeLine.from,
            to: firstCodeLine.from,
            codeTab: {
              language,
              fenceFrom: tabFrom,
              fenceTo: startLine.to,
              fence: fenceStr,
            }
          });

          // Actual code lines: startLine.number + 1 to endLine.number - 1
          for (let lineNo = startLine.number + 1; lineNo <= endLine.number - 1; lineNo++) {
            const line = state.doc.line(lineNo);
            const isFirst = lineNo === startLine.number + 1;
            const isLast = lineNo === endLine.number - 1;
            const classes = ['md-code-line'];
            if (isFirst) classes.push('md-code-first');
            if (isLast) classes.push('md-code-last');
            items.push({
              from: line.from,
              to: line.to,
              className: classes.join(' '),
              line: true,
            });
          }

          // Closing fence line is collapsed to 0px
          items.push({
            from: endLine.from,
            to: endLine.to,
            className: 'md-code-fence-hidden',
            line: true,
          });
          if (closingMark) {
            items.push({
              from: closingMark.from,
              to: closingMark.to,
              codeClose: true,
            });
          }
        } else {
          // Empty or 1-line code block without separate code lines
          // Keep startLine visible so user can see and click to write code
          items.push({
            from: startLine.from,
            to: startLine.to,
            className: 'md-code-line md-code-first' + (endLine.number === startLine.number ? ' md-code-last' : ''),
            line: true,
          });
          if (startLine.to >= tabFrom) {
            items.push({
              from: tabFrom,
              to: startLine.to,
              codeTab: {
                language,
                fenceFrom: tabFrom,
                fenceTo: startLine.to,
                fence: fenceStr,
              }
            });
          }

          if (endLine.number > startLine.number) {
            items.push({
              from: endLine.from,
              to: endLine.to,
              className: 'md-code-fence-hidden',
              line: true,
            });
            if (closingMark) {
              items.push({
                from: closingMark.from,
                to: closingMark.to,
                codeClose: true,
              });
            }
          }
        }

        if (code) {
          items.push({ from: code.from, to: code.to, className: 'md-code-block' });
        }
        return false;
      } else {
        items.push({ from, to, className: 'md-code-block' });
        for (let lineNo = startLine.number; lineNo <= endLine.number; lineNo++) {
          const line = state.doc.line(lineNo);
          const isFirst = lineNo === startLine.number;
          const isLast = lineNo === endLine.number;
          const classes = ['md-code-line'];
          if (isFirst) classes.push('md-code-first');
          if (isLast) classes.push('md-code-last');
          items.push({
            from: line.from,
            to: line.to,
            className: classes.join(' '),
            line: true,
          });
        }
        return false;
      }
    }
    if (name === 'HTMLBlock' || name === 'Table') {
      const blockSource = read(from, to);
      const isHtmlImg = name === 'HTMLBlock' && (blockSource.includes('<img') || blockSource.includes('<IMG'));
      if (name === 'Table' || isHtmlImg) hasImage = true;
      items.push({ from, to, kind: name === 'Table' ? 'table' : 'html', source: blockSource, block: true,
        ...(name === 'Table' || isHtmlImg ? { imageVersion: state.field(tableImageVersion, false) || 0,
          imageBodyFrom: syntaxTree(state).topNode.getChild('Frontmatter')?.to || 0 } : {}) }); return false;
    }
    if (name === 'Paragraph' || name === 'Task' || /^ATXHeading/.test(name) || /^SetextHeading/.test(name)) {
      const taskMarker = name === 'Task' ? node.getChild('TaskMarker') : null;
      const contentFrom = taskMarker ? taskMarker.to + (read(taskMarker.to, state.doc.lineAt(taskMarker.to).to).match(/^[ \t]+/)?.[0].length || 0) : from;
      const source = read(contentFrom, to);
      if (hasInlineHTML(node)) {
        hasImage = true; // Inline HTML resources depend on the full reference environment.
        let quoteDepth = 0, listDepth = 0;
        for (let parent = node.parent; parent; parent = parent.parent) {
          if (parent.name === 'Blockquote') quoteDepth++;
          if (parent.name === 'ListItem') listDepth++;
        }
        const lineFrom = state.doc.lineAt(contentFrom).from;
        const listMarkers = (markersByLine.get(lineFrom) || []).filter(marker =>
          marker.to <= contentFrom && marker.ownerFrom <= from && marker.ownerTo >= to)
          .sort((a, b) => a.from - b.from);
        items.push({ from: contentFrom, to, kind: 'inline-html', source, block: true,
          phrasingType: name === 'Paragraph' || name === 'Task' ? 'paragraph' : 'heading',
          revealFrom: lineFrom,
          replaceFrom: lineFrom,
          ...(listMarkers.length ? { listMarkers, listDepth: Math.max(0, listDepth - listMarkers.length) } : {}),
          ...(quoteDepth ? { quoteDepth } : {}),
          imageVersion: state.field(tableImageVersion, false) || 0,
          imageBodyFrom: syntaxTree(state).topNode.getChild('Frontmatter')?.to || 0 }); return false;
      }
      if (source.includes('$')) for (const math of mathRanges(source)) {
        items.push({ from: contentFrom + math.from, to: contentFrom + math.to, kind: 'math', source: math.formula, block: math.block });
      }
      const level = /^(?:ATXHeading|SetextHeading)(\d)$/.exec(name)?.[1] || '';
      if (level) items.push({ from, to, className: `md-heading md-h${level}`, line: true,
        hide: children(node).filter(child => child.name === 'HeaderMark').map(child => ({ from: child.from, to: child.to })) });
    }
    // Lezer can treat an unresolved footnote as a shortcut link. Keep its marks.
    if (name === 'Link' && read(from, to).startsWith('[^') &&
      !children(node).some(child => child.name === 'URL' || child.name === 'LinkLabel')) return false;
    const className = ({ StrongEmphasis: 'md-strong', Emphasis: 'md-emphasis', Strikethrough: 'md-strike', InlineCode: 'md-code', Link: 'md-link' } as Record<string, string>)[name];
    if (className) items.push({ from, to, className,
      hide: children(node).filter(child => /^(EmphasisMark|StrikethroughMark|CodeMark|LinkMark|LinkLabel|URL|LinkTitle)$/.test(child.name)).map(child => ({ from: child.from, to: child.to })) });
  } });
  return { blocks, items, hasImage };
}

function withFootnotes(state: EditorState, items: Item[], notes: Footnotes): Item[] {
  const read = (from: number, to: number) => state.doc.sliceString(from, to);
  const ordinary = items.filter(item => !notes.definitions.some(note => overlaps(item, note)) &&
    !notes.references.some(note => item.from >= note.from && item.to <= note.to));
  for (const note of notes.references) {
    if (ordinary.some(item => item.kind && item.from <= note.from && item.to >= note.to)) continue;
    ordinary.push({ from: note.from, to: note.to, kind: 'footnote', source: read(note.from, note.to), note: { label: note.label, number: note.number } });
  }
  for (const definition of notes.definitions) ordinary.push({ from: definition.from, to: definition.to,
    kind: 'footnote-definition', source: read(definition.from, definition.to), note: { label: definition.label, number: definition.number, duplicate: definition.duplicate }, definition, block: true });
  return ordinary;
}

function previewImageReader(state: EditorState, tree: Tree) {
  const bodyFrom = tree.topNode.getChild('Frontmatter')?.to || 0;
  return imageReader(() => state.doc.sliceString(bodyFrom), state.field(imagePath, false) || '', state.facet(imageDocument));
}

// The full traversal remains the reference for incremental integration checks.
export function collectPreview(state: EditorState, tree: Tree, imageVersion = 0): Item[] {
  const notes = footnotes(state), analysis = analyzePreview(state, tree, imageVersion, previewImageReader(state, tree), notes);
  return withFootnotes(state, [...analysis.blocks, ...analysis.items], notes);
}

interface BlockAnalysis { source: string; prefix: number; from: number; blocks: Item[]; items: Item[] }
const blockCache = new WeakMap<Tree, BlockAnalysis>();
const maxEnvelope = 65536;

function shiftItem(item: Item, offset: number): Item {
  const span = <T extends { from: number; to: number }>(value: T): T => ({ ...value, from: value.from + offset, to: value.to + offset });
  return { ...span(item), ...(item.revealFrom === undefined ? {} : { revealFrom: item.revealFrom + offset }),
    ...(item.revealTo === undefined ? {} : { revealTo: item.revealTo + offset }),
    ...(item.codeTab ? { codeTab: { ...item.codeTab, fenceFrom: item.codeTab.fenceFrom + offset, fenceTo: item.codeTab.fenceTo + offset } } : {}),
    ...(item.codeClose ? { codeClose: true } : {}),
    ...(item.hide ? { hide: item.hide.map(span) } : {}),
    ...(item.replaceFrom === undefined ? {} : { replaceFrom: item.replaceFrom + offset }),
    ...(item.listMarkers ? { listMarkers: item.listMarkers.map(marker => ({ ...span(marker), ownerFrom: marker.ownerFrom + offset, ownerTo: marker.ownerTo + offset })) } : {}),
    ...(item.marker ? { marker: { ...span(item.marker), ownerFrom: item.marker.ownerFrom + offset, ownerTo: item.marker.ownerTo + offset } } : {}) };
}

function windowBlocks(tree: Tree, start: number, limit: number): SyntaxNode[] | null {
  if (tree.length <= 0) return [];
  const nodes: SyntaxNode[] = [];
  // Stay in the outer Markdown tree: resolveInner enters mounted HTML/code trees
  // (whose root can also be named Document), stranding sibling traversal inside them.
  const pos = Math.min(Math.max(start, 0), tree.length - 1);
  let node: SyntaxNode | null = tree.resolve(pos, 1);
  while (node.parent && node.parent.parent) node = node.parent;
  if (!node.parent) node = tree.topNode.childAfter(pos);
  if (!node) return [];
  while (node.prevSibling && node.prevSibling.to > start) node = node.prevSibling;
  for (; node && node.from < limit; node = node.nextSibling) {
    if (node.to <= start) continue;
    // A balancing group is not one block. Refuse it so the caller can walk children.
    if (!node.tree || node.tree.length !== node.to - node.from || node.name === '') return null;
    nodes.push(node);
  }
  return nodes;
}

export function collectCachedPreview(state: EditorState, tree: Tree, imageVersion = 0, limit = Infinity, start = 0): Item[] {
  if (tree.topNode.name !== 'Document') return collectPreview(state, tree, imageVersion);
  const nodes: SyntaxNode[] = [];
  const bounded = start > 0 || limit < state.doc.length;
  const sliced = bounded ? windowBlocks(tree, start, limit) : null;
  function visit(node: SyntaxNode): boolean {
    if (node.name === 'Document' || node.name === '') {
      for (let child = node.firstChild; child; child = child.nextSibling) {
        if (child.from >= limit) break;
        if (child.to <= start) continue;
        if (!visit(child)) return false;
      }
    } else {
      // Syntax-node navigation enters the mounted Markdown body and skips
      // anonymous balancing nodes. Buffered top-level nodes use the reference.
      if (!node.tree || node.tree.length !== node.to - node.from) return false;
      nodes.push(node);
    }
    return true;
  }
  if (sliced) nodes.push(...sliced);
  else if (!visit(tree.topNode)) return collectPreview(state, tree, imageVersion);
  // A viewport window skips the footnote model: building it slices the whole
  // document just to prove `[^` is absent. Full coverage still resolves notes.
  const windowed = start > 0 || limit < state.doc.length;
  const notes = windowed
    ? { bodyFrom: 0, definitions: [], references: [], plainText: [], codeBlocks: [] } satisfies Footnotes
    : footnotes(state);
  const readImage = previewImageReader(state, tree), lines = physicalLines(state.doc);
  const blocks: Item[] = [], items: Item[] = [];
  for (const node of nodes) {
    if (node.from >= limit) break;
    const key = node.tree!, from = node.from, to = node.to;
    const start = lines.lineAt(from).from, end = lines.lineAt(to).to;
    const allowed = end - start <= maxEnvelope && !notes.definitions.some(note => overlaps({ from: start, to: end }, note));
    const source = allowed ? lines.slice(start, end) : '', prefix = from - start;
    const previous = allowed ? blockCache.get(key) : undefined;
    if (previous && previous.source === source && previous.prefix === prefix) {
      const offset = from - previous.from;
      const current = offset ? { ...previous, from,
        blocks: previous.blocks.map(item => shiftItem(item, offset)), items: previous.items.map(item => shiftItem(item, offset)) } : previous;
      if (offset) blockCache.set(key, current);
      for (const item of current.blocks) blocks.push(item);
      for (const item of current.items) items.push(item);
      continue;
    }
    const wrapper = new Tree(tree.type, [key], [from], state.doc.length);
    const analysis = analyzePreview(state, wrapper, imageVersion, readImage, notes);
    for (const item of analysis.blocks) blocks.push(item);
    for (const item of analysis.items) items.push(item);
    // Do not retain a substring of the complete temporary snapshot in this cache.
    if (allowed && !analysis.hasImage) blockCache.set(key, { source: state.doc.sliceString(start, end), prefix, from, blocks: analysis.blocks, items: analysis.items });
  }
  const collected = withFootnotes(state, [...blocks, ...items], notes);
  if (!windowed) return collected;
  return collected.filter(item => {
    if (item.from >= limit) return false;
    if (item.from === item.to) return item.from >= start;
    return item.to > start;
  });
}

interface ItemRanges { selected: boolean; editing: boolean; lineStart: number; ranges: Range<Decoration>[] }
// Items are immutable. Shifted source ranges and changed content get new items.
// Weak keys release ranges with their item; entries retain no editor state.
const rangeCache = new WeakMap<Item, ItemRanges>();

export function previewDecorations(state: EditorState, items: Item[], reuse = false): DecorationSet {
  const ranges: Range<Decoration>[] = [];
  const replacements: Item[] = [];
  const revealedHTML = items.filter(item => item.kind === 'inline-html' && selected(state, selectionFrom(item), selectionTo(item)))
    .sort((left, right) => left.from - right.from);
  const overlapsRevealedHTML = (from: number, to: number) => {
    let low = 0, high = revealedHTML.length;
    while (low < high) { const middle = (low + high) >> 1;
      if (revealedHTML[middle].from <= to) low = middle + 1; else high = middle; }
    return low > 0 && revealedHTML[low - 1].to >= from;
  };
  const active = state.field(tableCellField, false);
  for (const item of items) {
    const isSelected = itemSelected(state, item, selectionFrom(item), selectionTo(item))
      || !!(!item.kind && item.hide && overlapsRevealedHTML(item.from, item.to));
    const editing = !!(item.kind === 'table' && active?.from === item.from && active.to === item.to);
    const lineStart = item.line ? state.doc.lineAt(item.from).from : -1;
    if (item.kind && (!isSelected || editing) && item.to > item.from) replacements.push(item);
    const cached = reuse ? rangeCache.get(item) : undefined;
    if (cached && cached.selected === isSelected && cached.editing === editing && cached.lineStart === lineStart) {
      for (const range of cached.ranges) ranges.push(range);
      continue;
    }
    const start = ranges.length;
    if (item.marker) {
      if (!isSelected)
        ranges.push(Decoration.replace({ widget: new MarkerWidget(item.marker) }).range(item.from, item.to));
    } else if (item.codeTab) {
      const widget = new CodeTypeTabWidget(item.codeTab.language, item.codeTab.fenceFrom, item.codeTab.fenceTo, item.codeTab.fence);
      if (item.from === item.to) {
        ranges.push(Decoration.widget({ widget, side: 1 }).range(item.from));
      } else {
        ranges.push(Decoration.replace({ widget }).range(item.from, item.to));
      }
    } else if (item.rule) {
      if (!isSelected) ranges.push(Decoration.replace({ widget: new RuleWidget() }).range(item.from, item.to));
    } else if (item.mathTab) {
      ranges.push(Decoration.widget({ widget: new MathTabWidget(), side: 1 }).range(item.from));
    } else if (item.codeClose) {
      if (item.to > item.from) {
        ranges.push(Decoration.replace({}).range(item.from, item.to));
      }
    } else if (item.kind) {
      if ((!isSelected || editing) && item.to > item.from) {
        ranges.push(Decoration.replace({ widget: new PreviewWidget(item), block: !!item.block }).range(replacementFrom(item), item.to));
      }
    } else {
      if (item.line) {
        ranges.push(Decoration.line({ attributes: { class: item.className!, ...(item.style ? { style: item.style } : {}) } }).range(lineStart));
      } else if (item.className) ranges.push(Decoration.mark({ class: item.className }).range(item.from, item.to));
      if (!isSelected) for (const hide of item.hide || []) {
        if (hide.to > hide.from) ranges.push(Decoration.replace({}).range(hide.from, hide.to));
      }
    }
    if (reuse) rangeCache.set(item, { selected: isSelected, editing, lineStart, ranges: ranges.slice(start) });
  }
  // With no replacements, the suppression pass retains every range. Keep the
  // full pass in the fresh reference so checks do not share this shortcut.
  if (reuse && replacements.length === 0) return Decoration.set(ranges, true);
  // A math replacement must not overlap hidden Markdown marks inside its source.
  replacements.sort((a, b) => replacementFrom(a) - replacementFrom(b));
  const replacementAt = (position: number) => {
    let low = 0, high = replacements.length;
    while (low < high) { const middle = (low + high) >> 1;
      if (replacementFrom(replacements[middle]) <= position) low = middle + 1; else high = middle; }
    return low > 0 ? replacements[low - 1] : undefined;
  };
  return Decoration.set(ranges.filter(range => {
    const containing = replacementAt(range.from);
    if (range.value.spec.widget instanceof MathTabWidget || range.value.spec.widget instanceof RuleWidget) return !(containing && range.to <= containing.to);
    if (range.value.spec.widget) return !(range.value.spec.widget instanceof MarkerWidget &&
      containing?.listMarkers?.some(marker => marker.from === range.from && marker.to === range.to));
    if (containing && range.to <= containing.to) return false;
    if (range.value.spec.attributes?.class === 'md-quote') {
      const end = state.doc.lineAt(range.from).to, replacement = replacementAt(end);
      // The semantic widget owns this paragraph's quote border. Do not leave
      // another border on the hidden prefix line. Other quote lines stay intact.
      if (replacement?.kind === 'inline-html' && replacement.quoteDepth && replacement.to >= end) return false;
    }
    return true;
  }), true);
}

// A replacement and every mark it can suppress must be updated together.
// List owner ranges and physical line starts also belong to that group.
function previewGroups(state: EditorState, items: Item[]): Group[] {
  const spans = items.map(item => ({ item,
    from: Math.min(item.from, item.revealFrom ?? item.from, replacementFrom(item), selectionFrom(item),
      item.line ? state.doc.lineAt(item.from).from : item.from, ...(item.hide || []).map(span => span.from)),
    to: Math.max(item.to, selectionTo(item), ...(item.hide || []).map(span => span.to))
  })).sort((a, b) => a.from - b.from || a.to - b.to);
  const groups: Group[] = [];
  for (const span of spans) {
    const previous = groups[groups.length - 1];
    if (previous && span.from <= previous.to) {
      previous.to = Math.max(previous.to, span.to); previous.items.push(span.item);
    } else groups.push({ from: span.from, to: span.to, items: [span.item] });
  }
  return groups;
}

function selectionDecorations(plan: Pick<FullPlan, 'items' | 'decorations'>, before: EditorState, after: EditorState, groups: Group[]): DecorationSet {
  if (before.selection.eq(after.selection) && before.field(editorActiveField, false) === after.field(editorActiveField, false) && before.readOnly === after.readOnly) return plan.decorations;
  const candidates = new Set<Group>();
  for (const range of [...before.selection.ranges, ...after.selection.ranges]) {
    let low = 0, high = groups.length;
    while (low < high) { const middle = (low + high) >> 1;
      if (groups[middle].to < range.from) low = middle + 1; else high = middle; }
    for (let index = low; index < groups.length && groups[index].from <= range.to; index++) candidates.add(groups[index]);
  }
  const changed = [...candidates].filter(group => group.items.some(item => {
    if (!item.marker && !item.kind && !item.rule && !item.hide?.length) return false;
    const from = selectionFrom(item), to = selectionTo(item);
    return itemSelected(before, item, from, to) !== itemSelected(after, item, from, to);
  }));
  // Large selections can touch most groups. One full construction is cheaper.
  if (changed.length > groups.length / 2) return previewDecorations(after, plan.items, true);
  let decorations = plan.decorations;
  for (const group of changed) {
    const add: Range<Decoration>[] = [];
    for (const cursor = previewDecorations(after, group.items, true).iter(); cursor.value; cursor.next())
      add.push(cursor.value.range(cursor.from, cursor.to));
    decorations = decorations.update({ filterFrom: group.from, filterTo: group.to,
      filter: (from, to) => from < group.from || to > group.to, add, sort: true });
  }
  return decorations;
}

const isNote = (item: Item) => item.kind === 'footnote' || item.kind === 'footnote-definition';
function fullDecorations(state: EditorState, items: Item[], buildIndex = true): Pick<FullPlan, 'decorations' | 'index' | 'noteAware' | 'ordinaryItems'> {
  const cell = state.field(tableCellField, false), notes = footnotes(state);
  if (!cell && (notes.definitions.length || notes.references.length)) {
    const ordinary = items.filter(item => !isNote(item));
    // Validate before constructing layers. Ineligible documents use the full builder.
    const eligible = buildIndex && !ordinary.some(item => item.kind) ? createIndex(state, Decoration.none, noteEligible) : undefined;
    if (eligible) {
      const decorations = previewDecorations(state, ordinary, true), index = { ...eligible, decorations };
      return { decorations: RangeSet.join([decorations, previewDecorations(state, items.filter(isNote), true)]), index, noteAware: true, ordinaryItems: ordinary };
    }
  }
  const decorations = previewDecorations(state, items, true);
  return { decorations, index: buildIndex && !cell ? createIndex(state, decorations) : undefined };
}

function paintWindow(state: EditorState, tree: Tree, imageVersion: number, path: string,
  from: number, to: number, buildIndex: boolean): Plan {
  const doc = state.doc.length;
  const coveredFrom = Math.max(0, Math.min(from, doc));
  // A partial syntax tree is shorter than the document. Do not claim coverage
  // past the nodes that were actually collected, or the gap stays raw source.
  const coveredTo = Math.max(coveredFrom, Math.min(to, doc, tree.length || to));
  const items = collectCachedPreview(state, tree, imageVersion, coveredTo, coveredFrom);
  if (coveredFrom === 0 && coveredTo >= doc) {
    return { mode: 'full', tree, items, ...fullDecorations(state, items, buildIndex), imagePath: path, imageVersion };
  }
  return { mode: 'partial', tree, items, decorations: previewDecorations(state, items, true),
    imagePath: path, imageVersion, coveredFrom, coveredTo };
}

function outsideCoverage(items: Item[], from: number, to: number): Item[] {
  return items.filter(item => item.to <= from || item.from >= to);
}

function rangesOf(set: DecorationSet): Range<Decoration>[] {
  const ranges: Range<Decoration>[] = [];
  for (const cursor = set.iter(); cursor.value; cursor.next()) ranges.push(cursor.value.range(cursor.from, cursor.to));
  return ranges;
}

// Grow a slice the viewport is about to enter without rebuilding decorations
// the user is already looking at. A full rebuild remounts those widgets and
// the formatted text flashes back to source.
function extendWindow(state: EditorState, tree: Tree, imageVersion: number, path: string,
  partial: PartialPlan, from: number, to: number): Plan {
  const doc = state.doc.length;
  const coveredFrom = Math.max(0, Math.min(from, doc));
  const coveredTo = Math.max(coveredFrom, Math.min(to, doc, tree.length || to));
  if (coveredFrom === 0 && coveredTo >= doc) return paintWindow(state, tree, imageVersion, path, 0, doc, false);
  const added: Item[] = [];
  if (coveredFrom < partial.coveredFrom) {
    added.push(...outsideCoverage(collectCachedPreview(state, tree, imageVersion, partial.coveredFrom, coveredFrom),
      partial.coveredFrom, partial.coveredTo));
  }
  if (coveredTo > partial.coveredTo) {
    added.push(...outsideCoverage(collectCachedPreview(state, tree, imageVersion, coveredTo, partial.coveredTo),
      partial.coveredFrom, partial.coveredTo));
  }
  const items = partial.items.filter(item => {
    if (item.from >= coveredTo) return false;
    if (item.from === item.to) return item.from >= coveredFrom;
    return item.to > coveredFrom;
  }).concat(added);
  const decorations = added.length === 0 && coveredFrom <= partial.coveredFrom && coveredTo >= partial.coveredTo
    ? partial.decorations
    : partial.decorations.update({
      filterFrom: 0, filterTo: doc,
      filter: (start, end) => start < coveredTo && (start === end ? start >= coveredFrom : end > coveredFrom),
      add: rangesOf(previewDecorations(state, added, true)), sort: true,
    });
  return { mode: 'partial', tree, items, decorations, imagePath: path, imageVersion, coveredFrom, coveredTo };
}

export const previewField = StateField.define<Plan>({
  create(state) {
    const tree = syntaxTree(state), path = state.field(imagePath, false) || '';
    if (state.doc.length > largePreviewDoc) {
      return { mode: 'partial', tree, items: [], decorations: Decoration.none, imagePath: path, imageVersion: 0, coveredFrom: 0, coveredTo: 0 };
    }
    const items = collectCachedPreview(state, tree);
    // First paint needs decorations only. Defer the local-edit index until a
    // later update so opening a large Markdown file does less CPU before paint.
    return { mode: 'full', tree, items, ...fullDecorations(state, items, false),
      imagePath: path, imageVersion: 0 };
  },
  update(plan, transaction) {
    const tree = syntaxTree(transaction.state);
    const path = transaction.state.field(imagePath, false) || '', pathChanged = path !== plan.imagePath ||
      transaction.startState.facet(imageDocument) !== transaction.state.facet(imageDocument) || transaction.effects.some(effect => effect.is(setImagePath));
    const oldCell = transaction.startState.field(tableCellField, false), cell = transaction.state.field(tableCellField, false);
    const sameTable = oldCell?.from === cell?.from && oldCell?.to === cell?.to;
    const oldActive = transaction.startState.field(editorActiveField, false);
    const newActive = transaction.state.field(editorActiveField, false);
    const activeChanged = oldActive !== newActive;
    if (plan.mode === 'partial') {
      const partial = plan;
      const expandEffect = transaction.effects.find(effect => effect.is(expandPreview));
      const expand = !!expandEffect;
      const imageVersion = partial.imageVersion + (pathChanged ? 1 : 0);
      const requestedFrom = expandEffect?.value?.from;
      const requested = expandEffect?.value?.until;
      const docLength = transaction.state.doc.length;
      const grown = partial.coveredTo === 0 ? firstPaintWindow
        : Math.max(partial.coveredTo + firstPaintWindow, partial.coveredTo * paintGrowth);
      const next = Math.min(docLength, requested ?? grown);
      const sliding = expand && requestedFrom != null && requested != null;
      // First paint only needs a tree for the opening window. Waiting on the
      // full 1 MiB parse before decorating was the dominant open-render cost.
      const readyFor = sliding ? next : expand || transaction.docChanged ? Math.max(next, partial.coveredTo || firstPaintWindow) : docLength;
      const ready = syntaxTreeAvailable(transaction.state, readyFor);
      // A tree that already spans the document is complete even when the
      // parser context has not flipped its done flag yet.
      const parsedThrough = tree.length >= docLength;
      const stay = (coveredFrom: number, coveredTo: number) => ({
        mode: 'partial' as const, tree, items: partial.items, decorations: partial.decorations,
        imagePath: path, imageVersion, coveredFrom, coveredTo,
      });
      // Stay empty while the needed prefix is unpublished, and across the
      // transaction that first installs live preview, so the first painted
      // frame does not pay Markdown decoration cost.
      if ((!ready && !parsedThrough && !transaction.docChanged) || (ready && transaction.reconfigured && !transaction.docChanged && !expand && !transaction.selection)) {
        return stay(partial.coveredFrom, partial.coveredTo);
      }
      // Edits rebuild the current viewport slice. Positions move with the change,
      // so a keystroke above the window does not decorate the whole file.
      if (transaction.docChanged) {
        const coveredFrom = transaction.changes.mapPos(partial.coveredFrom);
        const mappedTo = transaction.changes.mapPos(partial.coveredTo, 1);
        const coveredTo = partial.coveredTo === 0 ? Math.min(docLength, Math.max(mappedTo, firstPaintWindow)) : Math.max(coveredFrom, mappedTo);
        return paintWindow(transaction.state, tree, imageVersion, path, coveredFrom, coveredTo, true);
      }
      // Scroll keeps a slice around the viewport. Extend it when the new range
      // overlaps, so visible widgets stay mounted. A disjoint jump replaces it.
      if (sliding) {
        const nextFrom = Math.max(0, Math.min(requestedFrom, docLength));
        const nextTo = Math.max(nextFrom, Math.min(next, docLength));
        if (!pathChanged && partial.coveredTo > partial.coveredFrom && nextFrom < partial.coveredTo && nextTo > partial.coveredFrom) {
          return extendWindow(transaction.state, tree, imageVersion, path, partial, nextFrom, nextTo);
        }
        return paintWindow(transaction.state, tree, imageVersion, path, nextFrom, nextTo, false);
      }
      // Headless benches grow a prefix with expandPreview.of(null). A scroll
      // never uses this branch.
      if (expand && requestedFrom == null && next > partial.coveredTo) {
        return paintWindow(transaction.state, tree, imageVersion, path, 0, next, false);
      }
      if (expand) return stay(partial.coveredFrom, partial.coveredTo);
      // update({}) takes the complete path once the syntax tree covers the
      // document, so headless checks keep full decorations. An empty dispatch
      // from forceParsing arrives while the tree is still short; promoting
      // then would freeze the window on the parsed prefix and leave the rest
      // raw until the idle parser catches up.
      const quiet = !transaction.selection && !pathChanged && !activeChanged && transaction.effects.length === 0;
      if (quiet && (syntaxTreeAvailable(transaction.state, docLength) || parsedThrough)) {
        const items = collectCachedPreview(transaction.state, tree, imageVersion);
        return { mode: 'full', tree, items, ...fullDecorations(transaction.state, items, true),
          imagePath: path, imageVersion };
      }
      if (transaction.selection || activeChanged || pathChanged) {
        const coveredTo = partial.coveredTo === 0 ? Math.min(docLength, firstPaintWindow) : partial.coveredTo;
        return paintWindow(transaction.state, tree, imageVersion, path, partial.coveredFrom, coveredTo, false);
      }
      return stay(partial.coveredFrom, partial.coveredTo);
    }
    if (!transaction.docChanged && !transaction.selection && tree === plan.tree &&
      !pathChanged && sameTable && !activeChanged && !transaction.reconfigured) {
      // Attach the deferred index once. Plain docs reuse current decorations.
      if (plan.mode === 'full' && !plan.index && !cell) {
        const notes = footnotes(transaction.state);
        if (notes.definitions.length || notes.references.length) {
          const indexed = fullDecorations(transaction.state, plan.items, true);
          if (indexed.index) return { ...plan, index: indexed.index, noteAware: indexed.noteAware, ordinaryItems: indexed.ordinaryItems, decorations: indexed.decorations };
        } else {
          const index = createIndex(transaction.state, plan.decorations);
          if (index) return { ...plan, index };
        }
      }
      return plan;
    }
    if (!transaction.docChanged && tree === plan.tree && !pathChanged &&
      sameTable && !transaction.reconfigured && plan.mode === 'full') {
      if (!plan.index && !cell) {
        const notes = footnotes(transaction.state);
        if (notes.definitions.length || notes.references.length) {
          const indexed = fullDecorations(transaction.state, plan.items, true);
          if (indexed.index) plan = { ...plan, index: indexed.index, noteAware: indexed.noteAware, ordinaryItems: indexed.ordinaryItems, decorations: indexed.decorations };
        } else {
          const index = createIndex(transaction.state, plan.decorations);
          if (index) plan = { ...plan, index };
        }
      }
      if (plan.noteAware && plan.index && plan.ordinaryItems) {
        const ordinaryGroups = plan.ordinaryGroups || previewGroups(transaction.state, plan.ordinaryItems);
        const ordinary = selectionDecorations({ items: plan.ordinaryItems, decorations: plan.index.decorations },
          transaction.startState, transaction.state, ordinaryGroups);
        return { ...plan, ordinaryGroups, index: { ...plan.index, decorations: ordinary },
          decorations: RangeSet.join([ordinary, previewDecorations(transaction.state, plan.items.filter(isNote), true)]) };
      }
      const groups = plan.groups || previewGroups(transaction.state, plan.items);
      const decorations = selectionDecorations(plan, transaction.startState, transaction.state, groups);
      // If separate ordinary items are unavailable, discard the note index.
      // Never replace ordinary ranges with the combined selection projection.
      return { ...plan, groups, decorations, index: plan.noteAware ? undefined : plan.index && { ...plan.index, decorations }, noteAware: undefined };
    }
    const imageVersion = plan.imageVersion + (pathChanged ? 1 : 0);
    if (transaction.docChanged && plan.index && !pathChanged && !oldCell && !cell &&
      !transaction.reconfigured && transaction.effects.length === 0) {
      const local = (!plan.noteAware || stableNotes(transaction)) ? updateIndex(plan.index, transaction, (state, region) => {
        const all = collectPreview(state, region, imageVersion), items = plan.noteAware ? all.filter(item => !isNote(item)) : all;
        if (plan.noteAware && items.some(item => item.kind)) return;
        return { decorations: previewDecorations(state, items, true), items: items.length };
      }, undefined, plan.noteAware ? noteEligible : undefined, !activeChanged) : undefined;
      if (local) return { mode: 'indexed', tree, index: local.index, localCounts: local.counts,
        decorations: plan.noteAware ? RangeSet.join([local.index.decorations,
          previewDecorations(transaction.state, withFootnotes(transaction.state, [], footnotes(transaction.state)), true)]) : local.index.decorations,
        noteAware: plan.noteAware, imagePath: path, imageVersion };
    }
    const items = transaction.docChanged || tree !== plan.tree || pathChanged || activeChanged || plan.mode === 'indexed'
      ? collectCachedPreview(transaction.state, tree, imageVersion) : plan.items;
    // Parse progress paints first. A note-aware plan keeps its ordinary index
    // across the selection that leaves indexed mode. Other selection rebuilds
    // attach the local-edit index on the next quiet update. Doc edits build it.
    return { mode: 'full', tree, items, ...fullDecorations(transaction.state, items, transaction.docChanged || !!plan.noteAware),
      imagePath: path, imageVersion };
  },
  provide: field => EditorView.decorations.from(field, plan => plan.decorations),
});
const codeHoverPlugin = EditorView.domEventHandlers({
  mouseover(event) {
    const target = (event.target as HTMLElement)?.closest?.('.cm-line.md-code-line');
    if (target) {
      let tab = target.querySelector<HTMLElement>('.code-type-tab');
      if (!tab) {
        let prev = target.previousElementSibling;
        while (prev && prev.classList.contains('md-code-line')) {
          tab = prev.querySelector<HTMLElement>('.code-type-tab');
          if (tab) break;
          prev = prev.previousElementSibling;
        }
      }
      if (tab && !tab.classList.contains('visible')) {
        tab.classList.add('visible');
      }
    }
  },
  mouseout(event) {
    const target = (event.target as HTMLElement)?.closest?.('.cm-line.md-code-line');
    if (target) {
      const rel = (event as MouseEvent).relatedTarget as HTMLElement | null;
      if (!rel || !rel.closest?.('.cm-line.md-code-line, .code-type-tab')) {
        let tab = target.querySelector<HTMLElement>('.code-type-tab');
        if (!tab) {
          let prev = target.previousElementSibling;
          while (prev && prev.classList.contains('md-code-line')) {
            tab = prev.querySelector<HTMLElement>('.code-type-tab');
            if (tab) break;
            prev = prev.previousElementSibling;
          }
        }
        tab?.classList.remove('visible');
      }
    }
  }
});

// Explicit diagnostic materialization. Indexed edits never build the complete
// absolute item array in their state-update clock or retain a prior state.
export function previewItems(state: EditorState): Item[] {
  const plan = state.field(previewField);
  return plan.mode === 'full' ? plan.items : collectPreview(state, syntaxTree(state), plan.imageVersion);
}

const expandPartialPreview = ViewPlugin.fromClass(class {
  private frame = 0;
  private queued = false;
  constructor(view: EditorView) { this.schedule(view, false); }
  update(update: ViewUpdate) {
    if (update.docChanged && !update.viewportChanged) return;
    // Scroll must format the new text before paint. The opening frame and any
    // follow-up triggered by our own expandPreview transaction yield to rAF so
    // layout shifts can never starve the browser event loop.
    const ownExpand = update.transactions.some(tr => tr.effects.some(effect => effect.is(expandPreview)));
    this.schedule(update.view, !ownExpand && update.viewportChanged);
  }
  destroy() { if (this.frame) cancelAnimationFrame(this.frame); }
  schedule(view: EditorView, immediate: boolean) {
    if (view.state.field(previewField).mode !== 'partial') return;
    // A scroll should not wait behind the opening frame.
    if (immediate && this.frame) { cancelAnimationFrame(this.frame); this.frame = 0; }
    if (this.frame || this.queued) return;
    const expand = () => {
      this.frame = 0;
      this.queued = false;
      const plan = view.state.field(previewField, false);
      if (!plan || plan.mode !== 'partial') return;
      const doc = view.state.doc.length;
      const target = previewScrollTarget(doc, view.viewport.from, view.viewport.to, plan.coveredFrom, plan.coveredTo);
      if (!target) return;
      const visibleTo = Math.min(doc, Math.max(view.viewport.to, target.from));
      const uncovered = view.viewport.from < plan.coveredFrom || view.viewport.to > plan.coveredTo;
      // Format the text on screen as soon as it is parsed. The lookahead can
      // follow on the next frame; waiting for it is the pause while scrolling.
      if (!syntaxTreeAvailable(view.state, visibleTo)) forceParsing(view, visibleTo, uncovered ? 50 : 20);
      if (!syntaxTreeAvailable(view.state, visibleTo)) {
        this.schedule(view, false);
        return;
      }
      let until = target.until;
      if (!syntaxTreeAvailable(view.state, until)) {
        forceParsing(view, until, uncovered ? 20 : 8);
        if (!syntaxTreeAvailable(view.state, until)) until = Math.max(visibleTo, syntaxTree(view.state).length);
      }
      view.dispatch({ effects: expandPreview.of({ from: target.from, until }) });
      if (until < target.until) this.schedule(view, false);
    };
    if (immediate || (typeof process !== 'undefined' && process.env?.VITEST)) {
      this.queued = true;
      queueMicrotask(expand);
      return;
    }
    this.frame = requestAnimationFrame(expand);
  }
});

export const livePreview = [codeFenceInput, editorActiveField, pointerSelection, footnoteField, tableCellField, tableImageVersion, previewField, tableHistoryView, codeHoverPlugin, expandPartialPreview];
