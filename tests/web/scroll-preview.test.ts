// @vitest-environment jsdom
import { expect, it } from 'vitest';
import { EditorState } from '@codemirror/state';
import { ensureSyntaxTree, syntaxTree } from '@codemirror/language';
import { documentLanguageFor } from '../../src/web/document-language';
import { livePreview, previewField, previewScrollTarget } from '../../src/web/preview';
import { expandPreview } from '../../src/web/preview-effects';

function ranges(state: EditorState) {
  let count = 0;
  for (const cursor = state.field(previewField).decorations.iter(); cursor.value; cursor.next()) count++;
  return count;
}

it('keeps a late scroll on a small slice of a large document', () => {
  const block = '# Heading\n\nParagraph with **strong text**, `code`, and words.\n\n';
  const source = block.repeat(Math.ceil((1024 * 1024) / block.length)).slice(0, 1024 * 1024);
  let state = EditorState.create({ doc: source, extensions: [documentLanguageFor(source), livePreview] });
  expect(ensureSyntaxTree(state, state.doc.length, 20000)).not.toBeNull();
  expect(state.field(previewField).mode).toBe('partial');

  const opened = performance.now();
  state = state.update({ effects: expandPreview.of({ from: 0, until: 8192 }) }).state;
  const openMs = performance.now() - opened;
  const openPlan = state.field(previewField);
  expect(openPlan.mode).toBe('partial');
  if (openPlan.mode === 'partial') {
    expect(openPlan.coveredFrom).toBe(0);
    expect(openPlan.coveredTo).toBe(8192);
  }

  const started = performance.now();
  state = state.update({ effects: expandPreview.of({ from: 900_000, until: 908_192 }) }).state;
  const lateMs = performance.now() - started;
  const plan = state.field(previewField);
  expect(plan.mode).toBe('partial');
  if (plan.mode === 'partial') {
    expect(plan.coveredFrom).toBe(900_000);
    expect(plan.coveredTo).toBe(908_192);
  }
  const count = ranges(state);
  expect(count).toBeGreaterThan(0);
  expect(count).toBeLessThan(8000);
  expect(lateMs).toBeLessThan(openMs * 4 + 20);

  const selected = state.update({ selection: { anchor: 900_100 } }).state;
  expect(selected.field(previewField).mode).toBe('partial');
  expect(ranges(selected)).toBeLessThan(8000);
});

it('formats the next screen before the viewport reaches it and keeps mounted marks', () => {
  const doc = 400_000;
  const first = previewScrollTarget(doc, 0, 2_000, 0, 0);
  expect(first).not.toBeNull();
  expect(first!.until).toBeGreaterThanOrEqual(2_000 + 12_000);
  expect(previewScrollTarget(doc, 12_000, 14_000, first!.from, first!.until)).toBeNull();
  const later = previewScrollTarget(doc, 40_000, 42_000, first!.from, first!.until);
  expect(later).not.toBeNull();
  expect(later!.from).toBeLessThanOrEqual(40_000);
  expect(later!.until).toBeGreaterThanOrEqual(42_000);

  const block = '# Heading\n\nParagraph with **strong text**, `code`, and words.\n\n';
  const source = block.repeat(Math.ceil(200_000 / block.length)).slice(0, 200_000);
  let state = EditorState.create({ doc: source, extensions: [documentLanguageFor(source), livePreview] });
  expect(ensureSyntaxTree(state, state.doc.length, 20000)).not.toBeNull();
  state = state.update({ effects: expandPreview.of({ from: 0, until: 8192 }) }).state;
  const cursor = state.field(previewField).decorations.iter();
  expect(cursor.value).toBeTruthy();
  const kept = cursor.value;
  const keptFrom = cursor.from;
  const next = previewScrollTarget(source.length, 6000, 7800, 0, 8192);
  expect(next).not.toBeNull();
  state = state.update({ effects: expandPreview.of(next!) }).state;
  const plan = state.field(previewField);
  expect(plan.mode).toBe('partial');
  let same = false;
  let past = false;
  for (const again = plan.decorations.iter(); again.value; again.next()) {
    if (again.from === keptFrom && again.value === kept) same = true;
    if (again.from >= 8192) past = true;
  }
  expect(same).toBe(true);
  expect(past).toBe(true);
});

it('does not treat a short syntax tree as fully formatted', () => {
  const block = '# Heading\n\nParagraph with **strong text**, `code`, and words.\n\n';
  const source = block.repeat(Math.ceil((256 * 1024) / block.length));
  let state = EditorState.create({ doc: source, extensions: [documentLanguageFor(source), livePreview] });
  expect(syntaxTree(state).length).toBeLessThan(source.length);
  state = state.update({}).state;
  const plan = state.field(previewField);
  expect(plan.mode).toBe('partial');
  if (plan.mode === 'partial') expect(plan.coveredTo).toBeLessThanOrEqual(syntaxTree(state).length);
});
