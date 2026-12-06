// @vitest-environment jsdom
import { expect, it } from 'vitest';
import { EditorState, Extension } from '@codemirror/state';
import { history } from '@codemirror/commands';
import { ensureSyntaxTree, syntaxTreeAvailable } from '@codemirror/language';
import { documentLanguageFor } from '../../src/web/document-language';
import { footnoteField } from '../../src/web/footnotes';
import { expandPreview, livePreview, previewField } from '../../src/web/preview';
import { fromSource, sourceExtensions } from '../../src/web/source';

it.skipIf(process.env.MARKDEW_RENDER_BENCH !== '1')('times first-window expand variants', () => {
  const block = '# Heading\n\nParagraph with **strong text**, `code`, and words.\n\n';
  const source = block.repeat(Math.ceil(1048576 / block.length)).slice(0, 1048576);
  function measure(extensions: Extension[], samples = 9) {
    const times: number[] = [];
    for (let i = 0; i < samples; i++) {
      let state = EditorState.create({ doc: source, extensions });
      ensureSyntaxTree(state, 2048, 5000);
      state = state.update({}).state;
      expect(state.field(previewField).mode).toBe('partial');
      expect(syntaxTreeAvailable(state, 2048)).toBe(true);
      const t = performance.now();
      state = state.update({ effects: expandPreview.of(null) }).state;
      times.push(performance.now() - t);
      const plan = state.field(previewField);
      expect(plan.mode).toBe('partial');
      if (plan.mode === 'partial') expect(plan.coveredTo).toBe(2048);
    }
    times.sort((a, b) => a - b);
    return { median: +times[4].toFixed(3), min: +times[0].toFixed(3), max: +times[8].toFixed(3) };
  }
  const base = [sourceExtensions(fromSource(source)), history(), documentLanguageFor(source), livePreview];
  const withNotes = measure([...base, footnoteField]);
  const noNotes = measure(base);
  console.log(JSON.stringify({
    benchmark: 'markdown-first-window-expand', withNotes, noNotes,
    best_ratio_vs_baseline_90: +(90.409 / Math.min(withNotes.median, noNotes.median)).toFixed(2),
    with_notes_ratio_vs_baseline_90: +(90.409 / withNotes.median).toFixed(2),
    target_100x_ms: 0.904,
  }));
  expect(withNotes.median).toBeLessThan(2);
}, 60000);
