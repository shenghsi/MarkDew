import { Text } from '@codemirror/state';

// Line queries go through CodeMirror's Text index. Do not materialize the
// whole document as one string — that copied every 1 MiB preview rebuild and
// dominated first-paint / edit CPU and memory.
export function physicalLines(doc: Text) {
  return {
    lineAt(position: number): { readonly from: number; readonly to: number } {
      const { from, to } = doc.lineAt(position);
      return { from, to };
    },
    slice: (from: number, to: number): string => doc.sliceString(from, to),
  };
}
