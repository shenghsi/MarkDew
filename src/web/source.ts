import { EditorState, StateEffect, StateField, Text } from '@codemirror/state';
import { invertedEffects, isolateHistory } from '@codemirror/commands';

// `doc` is the live editor text. `raw` is filled for the original bytes and for
// any file that contains a carriage return, where view offsets are not raw offsets.
export interface SourceRecord {
  readonly raw: string; readonly bom: boolean; readonly hasCR: boolean; readonly doc?: Text;
  readonly baseRaw?: string; readonly edited?: { from: number; to: number };
}
export const normalize = (text: string) => text.replace(/\r\n|\r/g, '\n');
export function fromSource(source: string): SourceRecord {
  const bom = source.startsWith('\uFEFF'), raw = bom ? source.slice(1) : source;
  return { bom, raw, hasCR: raw.includes('\r') };
}
export const sourceText = (record: SourceRecord) => record.doc ? record.doc.toString() : record.raw;
function savedFromEdit(base: string, doc: Text, from: number, to: number): string {
  const oldEnd = to + base.length - doc.length;
  if (from < 0 || to < from || to > doc.length || oldEnd < from || oldEnd > base.length) return doc.toString();
  return base.slice(0, from) + doc.sliceString(from, to) + base.slice(oldEnd);
}
export const savedSource = (record: SourceRecord) => (record.bom ? '\uFEFF' : '')
  + (record.doc && record.baseRaw && record.edited && !record.hasCR
    ? savedFromEdit(record.baseRaw, record.doc, record.edited.from, record.edited.to)
    : sourceText(record));

function crlfPositions(raw: string): number[] {
  const positions: number[] = [];
  if (!raw.includes('\n')) return positions;
  for (let offset = raw.indexOf('\r\n'); offset >= 0; offset = raw.indexOf('\r\n', offset + 2))
    positions.push(offset - positions.length);
  return positions;
}
const offsetIndexes = new WeakMap<SourceRecord, number[]>();
function indexedOffset(rawLength: number, positions: number[], position: number): number {
  // Match the original UTF-16 walk, including fractional and invalid inputs.
  if (!(position > 0)) return 0;
  position = Math.ceil(position);
  if (position >= rawLength - positions.length) return rawLength;
  let low = 0, high = positions.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (positions[middle] < position) low = middle + 1; else high = middle;
  }
  return position + low;
}
export const rawOffset = (raw: string, position: number): number => indexedOffset(raw.length, crlfPositions(raw), position);
export function sourceOffset(record: SourceRecord, position: number): number {
  if (!record.hasCR) {
    const length = record.doc ? record.doc.length : record.raw.length;
    if (!(position > 0)) return 0;
    position = Math.ceil(position);
    return position >= length ? length : position;
  }
  let positions = offsetIndexes.get(record);
  if (!positions) { positions = crlfPositions(record.raw); offsetIndexes.set(record, positions); }
  return indexedOffset(record.raw.length, positions, position);
}
export const viewOffset = (raw: string, position: number) => normalize(raw.slice(0, position)).length;
export const lineEnding = (raw: string) => /\r\n|\r|\n/.exec(raw)?.[0] || '\n';

export const restoreSource = StateEffect.define<SourceRecord>();
export const sourceField = StateField.define<SourceRecord>({
  create: state => ({ raw: state.doc.toString(), bom: false, hasCR: false }),
  update(record, transaction) {
    const restores = transaction.effects.filter(effect => effect.is(restoreSource));
    if (restores.length) {
      const value = restores[restores.length - 1].value;
      // A restore that supplies its own raw string wins over a live document
      // copied onto the same object by object spread.
      if (value.raw && value.doc) return { bom: value.bom, raw: value.raw, hasCR: value.raw.includes('\r') };
      return value.hasCR === undefined ? { ...value, hasCR: value.raw.includes('\r') } : value;
    }
    if (!transaction.docChanged) return record;
    // No carriage return means editor offsets are file offsets. Keep the text
    // tree instead of copying the whole file on every keystroke.
    if (!record.hasCR) {
      let insertedCR = false, changes = 0, from = 0, to = 0;
      transaction.changes.iterChanges((start, _end, _a, _b, inserted) => {
        const text = inserted.toString();
        if (text.includes('\r')) insertedCR = true;
        changes++; from = start; to = start + text.length;
      });
      if (!insertedCR) return {
        bom: record.bom, hasCR: false, raw: '', doc: transaction.newDoc,
        // The original file string is a valid splice base only for the first edit.
        baseRaw: record.doc ? undefined : record.raw,
        edited: changes === 1 ? { from, to } : undefined,
      };
    }
    const base = sourceText(record), ending = lineEnding(base);
    const edits: { from: number; to: number; text: string }[] = [];
    transaction.changes.iterChanges((from, to, _a, _b, inserted) => {
      edits.push({ from: sourceOffset(record, from), to: sourceOffset(record, to),
        text: inserted.toString().replace(/\n/g, ending) });
    });
    let raw = base;
    for (const edit of edits.reverse()) raw = raw.slice(0, edit.from) + edit.text + raw.slice(edit.to);
    return { bom: record.bom, raw, hasCR: raw.includes('\r') };
  },
});

export function sourceExtensions(record: SourceRecord) {
  return [sourceField.init(() => record), EditorState.lineSeparator.of('\n'),
    invertedEffects.of(transaction => transaction.docChanged || transaction.effects.some(effect => effect.is(restoreSource))
      ? [restoreSource.of(transaction.startState.field(sourceField))] : []),
    EditorState.transactionExtender.of(transaction => transaction.docChanged || transaction.effects.some(effect => effect.is(restoreSource))
      ? { annotations: isolateHistory.of('full') } : null)];
}
