// @vitest-environment jsdom
import { expect, it } from 'vitest';
import { EditorState } from '@codemirror/state';
import { ensureSyntaxTree, syntaxTree } from '@codemirror/language';
import { Tree } from '@lezer/common';
import { documentLanguageFor } from '../../src/web/document-language';
import { plainEditsReused, plainLetterSkips } from '../../src/web/plain-edit-parse';

function shape(tree: Tree, from = 0, to = tree.length): string[] {
  const nodes: string[] = [];
  tree.iterate({ from, to, enter(node) { nodes.push(`${node.name}@${node.from}:${node.to}`); } });
  return nodes;
}

function opened(source: string) {
  const state = EditorState.create({ doc: source, extensions: documentLanguageFor(source) });
  expect(ensureSyntaxTree(state, state.doc.length, 20000)).not.toBeNull();
  return state;
}

function edited(source: string, from: number, to: number, insert: string) {
  const next = source.slice(0, from) + insert + source.slice(to);
  const before = plainEditsReused();
  const state = opened(source).update({ changes: { from, to, insert } }).state;
  expect(ensureSyntaxTree(state, state.doc.length, 20000)).not.toBeNull();
  return { state, next, reused: plainEditsReused() > before };
}

function expectSameTree(source: string, from: number, to: number, insert: string, reuse: boolean) {
  const { state, next, reused } = edited(source, from, to, insert);
  const fresh = opened(next);
  expect(reused, JSON.stringify({ insert, from, to })).toBe(reuse);
  expect(syntaxTree(state).length).toBe(next.length);
  expect(shape(syntaxTree(state))).toEqual(shape(syntaxTree(fresh)));
}

const block = '# Heading\n\nParagraph with **strong text**, `code`, and words.\n\n';

it('splices a word edit into a large Markdown tree', () => {
  const source = block.repeat(40);
  const at = source.indexOf('words', Math.floor(source.length / 2)) + 1;
  const skips = plainLetterSkips();
  expectSameTree(source, at, at + 1, 'Q', true);
  expect(plainLetterSkips()).toBe(skips + 1);
  expectSameTree(source, at, at, 'Q', true);
  expectSameTree(source, at, at + 1, '', true);
  expectSameTree(source, at, at, '*', true);
  expectSameTree(source, at, at, '\n\n', true);
});

it('reparses the whole buffer when the edit can change block structure outside the slice', () => {
  const source = block.repeat(8);
  const line = source.indexOf('Paragraph with');
  expectSameTree(source, line, line, '- ', false);
});

it('splices edits at both ends of a large document', () => {
  const source = block.repeat(30);
  const first = source.indexOf('words') + 2;
  const last = source.lastIndexOf('words') + 2;
  expectSameTree(source, first, first + 1, 'Z', true);
  expectSameTree(source, last, last + 1, 'Z', true);
});
