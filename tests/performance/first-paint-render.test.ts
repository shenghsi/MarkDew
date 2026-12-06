// @vitest-environment jsdom
import { expect, it } from 'vitest';
import { EditorState, Extension } from '@codemirror/state';
import { history } from '@codemirror/commands';
import { ensureSyntaxTree, syntaxTree } from '@codemirror/language';
import { documentLanguageFor } from '../../src/web/document-language';
import { footnoteField } from '../../src/web/footnotes';
import { collectCachedPreview, expandPreview, livePreview, previewDecorations, previewField } from '../../src/web/preview';
import { fromSource, sourceExtensions } from '../../src/web/source';

function fixture(size: number) {
  const block = '# Heading\n\nParagraph with **strong text**, `code`, and words.\n\n';
  return block.repeat(Math.ceil(size / block.length)).slice(0, size);
}
function stats(values: number[]) {
  values.sort((a, b) => a - b);
  return { median: +values[Math.floor(values.length / 2)].toFixed(3),
    p95: +values[Math.min(values.length - 1, Math.floor(values.length * 0.95))].toFixed(3) };
}

it.skipIf(process.env.MARKDEW_RENDER_BENCH !== '1')('measures first-paint window vs full Markdown render', async () => {
  const bytes = 1024 * 1024, window = 2048, samples = 7;
  const source = fixture(bytes);
  const extensions: Extension[] = [sourceExtensions(fromSource(source)), history(), documentLanguageFor(source), footnoteField, livePreview];
  const created = performance.now();
  let state = EditorState.create({ doc: source, extensions });
  expect(ensureSyntaxTree(state, state.doc.length, 20000)).not.toBeNull();
  const createMs = performance.now() - created;
  {
    const createdPlan = state.field(previewField);
    expect(createdPlan.mode).toBe('partial');
    if (createdPlan.mode === 'partial') expect(createdPlan.coveredTo).toBe(0);
  }

  const winTotal: number[] = [], fullTotal: number[] = [];
  for (let sample = 0; sample < samples; sample++) {
    // Fresh tree identity per sample so WeakMap block caches do not hide work.
    state = EditorState.create({ doc: source, extensions });
    expect(ensureSyntaxTree(state, state.doc.length, 20000)).not.toBeNull();
    const tree = syntaxTree(state);
    let start = performance.now();
    const items = collectCachedPreview(state, tree, 0, window);
    previewDecorations(state, items, true);
    winTotal.push(performance.now() - start);
    start = performance.now();
    const all = collectCachedPreview(state, tree, 0);
    previewDecorations(state, all, true);
    fullTotal.push(performance.now() - start);
    await new Promise(resolve => setTimeout(resolve, 0));
  }

  const covers: { mode: string; coveredTo: number; step_ms: number; cumulative_ms: number }[] = [];
  // Cold first expand transaction (no prior collect on this tree).
  state = EditorState.create({ doc: source, extensions });
  expect(ensureSyntaxTree(state, state.doc.length, 20000)).not.toBeNull();
  let plan = state.field(previewField);
  expect(plan.mode).toBe('partial');
  let start = performance.now();
  state = state.update({ effects: expandPreview.of(null) }).state;
  const coldExpandMs = performance.now() - start;
  plan = state.field(previewField);
  covers.push({
    mode: plan.mode,
    coveredTo: 'coveredTo' in plan ? plan.coveredTo : state.doc.length,
    step_ms: +coldExpandMs.toFixed(3),
    cumulative_ms: +coldExpandMs.toFixed(3),
  });
  const expandStarted = performance.now();
  while (plan.mode === 'partial') {
    const stepStarted = performance.now();
    state = state.update({ effects: expandPreview.of(null) }).state;
    plan = state.field(previewField);
    covers.push({
      mode: plan.mode,
      coveredTo: 'coveredTo' in plan ? plan.coveredTo : state.doc.length,
      step_ms: +(performance.now() - stepStarted).toFixed(3),
      cumulative_ms: +(coldExpandMs + (performance.now() - expandStarted)).toFixed(3),
    });
  }

  // Parts on a fresh tree, outside any StateField transaction.
  const probe = EditorState.create({ doc: source, extensions });
  expect(ensureSyntaxTree(probe, probe.doc.length, 20000)).not.toBeNull();
  const probeTree = syntaxTree(probe);
  start = performance.now();
  const firstItems = collectCachedPreview(probe, probeTree, 0, window);
  const collectMs = performance.now() - start;
  start = performance.now();
  previewDecorations(probe, firstItems, true);
  const decorMs = performance.now() - start;
  console.log(JSON.stringify({ firstExpandParts: {
    cold_expand_txn_ms: +coldExpandMs.toFixed(3), collect_ms: +collectMs.toFixed(3), decor_ms: +decorMs.toFixed(3),
  }}));

  const first = stats(winTotal), full = stats(fullTotal);
  console.log(JSON.stringify({
    benchmark: 'markdown-first-paint-render', bytes, createMs: +createMs.toFixed(3),
    firstPaint_window_ms: first, full_document_ms: full,
    first_vs_baseline_90ms_ratio: +(90.409 / Math.max(first.median, 0.001)).toFixed(2),
    full_vs_baseline_90ms_ratio: +(90.409 / Math.max(full.median, 0.001)).toFixed(2),
    expandSteps: covers,
    target_100x_ms: 0.904,
  }));
  expect(covers[0]?.coveredTo).toBe(window);
  expect(covers[0]!.step_ms).toBeLessThan(full.median * 50);
}, 180000);
