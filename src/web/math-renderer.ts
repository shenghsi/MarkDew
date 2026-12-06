import katex from 'katex';
import 'katex/dist/katex.min.css';

// KaTeX replaces MathJax here to cut ~2.7 MiB from the shipped desktop assets.
export function renderMath(formula: string, display: boolean): string {
  return katex.renderToString(formula, {
    displayMode: display,
    throwOnError: true,
    output: 'html',
    strict: 'ignore',
  });
}
