import { Prec, StateField } from '@codemirror/state';
import { Input, PartialParse, Tree, TreeFragment } from '@lezer/common';
import type { MarkdownParser } from '@lezer/markdown';

// Paragraphs and ATX headings can be reparsed from the surrounding blocks alone.
// Lists, fences, math, and HTML depend on lines outside that window, so they
// stay on the normal incremental parser.
const isolatedBlock = /^(?:Paragraph|ATXHeading[1-6])$/;
// CodeMirror drops fragments within 128 characters of an edit. The hole is the
// edit plus that margin, not the whole document.
const maxHole = 8192;

let reused = 0;
let letterSkips = 0;
export function plainEditsReused(): number {
  return reused;
}
export function plainLetterSkips(): number {
  return letterSkips;
}

// A same-length letter swap does not move any syntax node. Record it before
// the language field parses so that edit can keep the existing tree.
const letter = /^[\p{L}\p{N}\p{M}]$/u;
let sameLengthLetter: { from: number; to: number; length: number } | null = null;
export const trivialEditField = Prec.highest(StateField.define<null>({
  create: () => null,
  update(_value, transaction) {
    sameLengthLetter = null;
    if (!transaction.docChanged) return null;
    let seen = 0;
    let from = 0;
    let to = 0;
    let insert = '';
    transaction.changes.iterChanges((start, end, _fromB, _toB, inserted) => {
      seen++;
      from = start;
      to = end;
      insert = inserted.toString();
    });
    if (seen !== 1 || insert.length !== to - from || !letter.test(insert)) return null;
    const removed = transaction.startState.sliceDoc(from, to);
    const left = from > 0 ? transaction.startState.sliceDoc(from - 1, from) : '';
    const right = to < transaction.startState.doc.length ? transaction.startState.sliceDoc(to, to + 1) : '';
    if (!letter.test(removed) || !letter.test(left) || !letter.test(right)) return null;
    sameLengthLetter = { from, to, length: transaction.startState.doc.length };
    return null;
  },
}));

// A finished 1 MiB Markdown tree makes CodeMirror reparse the whole buffer on
// every keystroke (~8–13 ms). Word edits only change a few blocks. Splice
// those blocks back into the previous tree and leave the other ~30k nodes put.
export function reusePlainBlocks(
  sliceParser: () => MarkdownParser,
  inner: PartialParse,
  input: Input,
  fragments: readonly TreeFragment[],
  ranges: readonly { from: number; to: number }[],
): PartialParse {
  const built = ranges.length === 1 && ranges[0].from === 0 && ranges[0].to === input.length
    ? splicePlainEdit(sliceParser, input, fragments) : null;
  let stopped: number | null = null;
  let useInner = false;
  let finished = false;
  return {
    advance() {
      if (useInner) return inner.advance();
      if (!built || (stopped != null && stopped < input.length)) {
        useInner = true;
        if (stopped != null) inner.stopAt(stopped);
        return inner.advance();
      }
      finished = true;
      reused++;
      return built;
    },
    get parsedPos() { return useInner ? inner.parsedPos : finished ? input.length : 0; },
    stopAt(pos: number) {
      stopped = pos;
      if (useInner) inner.stopAt(pos);
    },
    get stoppedAt() { return useInner ? inner.stoppedAt : stopped; },
  };
}

function splicePlainEdit(sliceParser: () => MarkdownParser, input: Input, fragments: readonly TreeFragment[]): Tree | null {
  const letterEdit = sameLengthLetter;
  sameLengthLetter = null;
  if (!fragments.length || fragments.length > 4) return null;
  const tree = fragments[0].tree;
  if (tree.type.name !== 'Document' || fragments.some(fragment => fragment.tree !== tree)) return null;
  const sorted = fragments.length === 1 ? fragments : [...fragments].sort((left, right) => left.from - right.from);
  let cursor = 0;
  let holeFrom = -1;
  let holeTo = -1;
  let previous: TreeFragment | null = null;
  for (const fragment of sorted) {
    if (fragment.from < cursor) return null;
    if (fragment.from > cursor) {
      if (holeFrom >= 0) return null;
      holeFrom = cursor;
      holeTo = fragment.from;
    } else if (previous && fragment.from + fragment.offset !== previous.to + previous.offset) {
      // A pure deletion leaves no uncovered text. The offset jump is the
      // removed range in the old tree.
      if (holeFrom >= 0) return null;
      holeFrom = holeTo = cursor;
    }
    previous = fragment;
    cursor = fragment.to;
  }
  if (cursor < input.length) {
    if (holeFrom >= 0) return null;
    holeFrom = cursor;
    holeTo = input.length;
  } else if (holeFrom < 0 && previous && previous.to + previous.offset < tree.length && previous.to === input.length) {
    holeFrom = holeTo = input.length;
  }
  if (holeFrom < 0 || holeTo - holeFrom > maxHole) return null;
  const left = sorted.filter(fragment => fragment.to <= holeFrom).at(-1);
  const right = sorted.find(fragment => fragment.from >= holeTo);
  const oldFrom = left ? left.to + left.offset : 0;
  const oldTo = right ? right.from + right.offset : tree.length;
  if (oldFrom < 0 || oldTo < oldFrom || oldTo > tree.length) return null;
  const delta = (holeTo - holeFrom) - (oldTo - oldFrom);
  if (tree.length + delta !== input.length) return null;
  // Positions did not move, and both the old and new character are letters
  // inside a word, so the previous tree is still the right one.
  if (letterEdit && letterEdit.length === input.length && delta === 0 && letterEdit.from >= holeFrom && letterEdit.to <= holeTo) {
    letterSkips++;
    return tree;
  }
  const found = locate(tree, 0, oldFrom, Math.max(oldTo, oldFrom + 1));
  if (!found || holeFrom !== oldFrom) return null;
  const { parent, base: parentBase, cutFrom, cutTo } = found;
  // Cover the fragment hole and the whole blocks it touches. Leading or
  // trailing gaps belong in the slice so a change on a blank line is parsed
  // with the neighboring paragraphs, not left outside them.
  const sliceFrom = Math.min(cutFrom, holeFrom);
  const sliceTo = Math.max(cutTo + delta, holeTo);
  if (sliceFrom < parentBase || sliceTo > input.length) return null;
  const parsed = sliceParser().parse(input.read(sliceFrom, sliceTo));
  if (parsed.type.name !== 'Document' || parsed.length !== sliceTo - sliceFrom) return null;
  if (!leavesAreIsolated(parsed)) return null;
  const replaced = replaceChildren(parent, parentBase, sliceFrom, cutFrom, cutTo, delta, parsed);
  if (!replaced) return null;
  return parent === tree ? replaced : rewrite(tree, 0, parent, parentBase, cutTo, delta, replaced);
}

// Balanced trees store blocks under empty-named groups. Edits that stay inside
// one group rebuild that group. Edits that cross a group boundary use the
// normal parser.
function locate(node: Tree, base: number, oldFrom: number, oldTo: number): { parent: Tree; base: number; cutFrom: number; cutTo: number } | null {
  let low = 0;
  let high = node.children.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (base + node.positions[mid] + node.children[mid].length <= oldFrom) low = mid + 1;
    else high = mid;
  }
  const overlapping: { child: Tree; pos: number }[] = [];
  for (let index = low; index < node.children.length; index++) {
    const child = node.children[index];
    const pos = base + node.positions[index];
    if (pos >= oldTo) break;
    if (!(child instanceof Tree)) return null;
    overlapping.push({ child, pos });
  }
  if (!overlapping.length) return null;
  if (overlapping.length === 1 && !overlapping[0].child.type.name) return locate(overlapping[0].child, overlapping[0].pos, oldFrom, oldTo);
  if (overlapping.some(item => !isolatedBlock.test(item.child.type.name))) return null;
  const last = overlapping[overlapping.length - 1];
  return { parent: node, base, cutFrom: overlapping[0].pos, cutTo: last.pos + last.child.length };
}

function leavesAreIsolated(node: Tree): boolean {
  for (const child of node.children) {
    if (!(child instanceof Tree)) return false;
    if (!child.type.name) {
      if (!leavesAreIsolated(child)) return false;
    } else if (!isolatedBlock.test(child.type.name)) return false;
  }
  return node.children.length > 0;
}

function replaceChildren(node: Tree, base: number, sliceFrom: number, cutFrom: number, cutTo: number, delta: number, parsed: Tree): Tree | null {
  const children: Tree[] = [];
  const positions: number[] = [];
  let placed = false;
  const place = () => {
    for (let index = 0; index < parsed.children.length; index++) {
      const block = parsed.children[index];
      if (!(block instanceof Tree)) return false;
      children.push(block);
      positions.push(parsed.positions[index] + sliceFrom - base);
    }
    return true;
  };
  for (let index = 0; index < node.children.length; index++) {
    const child = node.children[index];
    if (!(child instanceof Tree)) return null;
    const abs = base + node.positions[index];
    const end = abs + child.length;
    if (end <= cutFrom) {
      children.push(child);
      positions.push(node.positions[index]);
    } else if (abs >= cutTo) {
      if (!placed && !place()) return null;
      placed = true;
      children.push(child);
      positions.push(node.positions[index] + delta);
    } else if (!placed) {
      if (!place()) return null;
      placed = true;
    }
  }
  if (!placed && !place()) return null;
  return new Tree(node.type, children, positions, node.length + delta, node.propValues);
}

function rewrite(node: Tree, base: number, parent: Tree, parentBase: number, cutTo: number, delta: number, replaced: Tree): Tree | null {
  const children: Tree[] = [];
  const positions: number[] = [];
  for (let index = 0; index < node.children.length; index++) {
    const child = node.children[index];
    if (!(child instanceof Tree)) return null;
    const pos = node.positions[index];
    const abs = base + pos;
    const end = abs + child.length;
    if (abs <= parentBase && end > parentBase) {
      const next = child === parent ? replaced : rewrite(child, abs, parent, parentBase, cutTo, delta, replaced);
      if (!next) return null;
      children.push(next);
      positions.push(pos);
    } else if (abs >= cutTo) {
      children.push(child);
      positions.push(pos + delta);
    } else {
      children.push(child);
      positions.push(pos);
    }
  }
  return new Tree(node.type, children, positions, node.length + delta, node.propValues);
}
