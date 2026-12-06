import { StateEffect } from '@codemirror/state';

// Shared so footnote / other fields can ignore preview-expand transactions
// without importing the preview state machine (and its parse cost).
// `from`/`until` is the slice to decorate. A viewport scroll replaces that slice.
// Omit both for the headless prefix-growth benches.
export const expandPreview = StateEffect.define<{ from?: number; until?: number } | null>();