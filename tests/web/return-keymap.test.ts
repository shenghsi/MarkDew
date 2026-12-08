// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';
import { fromSource, normalize, restoreSource, savedSource, sourceField } from '../../src/web/source';
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(), isTauri: () => false }));
vi.mock('@tauri-apps/plugin-dialog', () => ({ ask: vi.fn(), open: vi.fn(), save: vi.fn() }));
it('routes actual Enter through the guarded command instead of the package high-priority keymap', async () => {
  document.body.innerHTML = '<div id="app"></div>';
  const { view } = await import('../../src/web/main');
  const original = '\uFEFFhead\r\n- first\rTail\nEnd', record = fromSource(original);
  view.dispatch({ changes: { from: 0, insert: normalize(record.raw) }, selection: { anchor: 'head\n- first'.length }, effects: restoreSource.of(record) });
  view.focus();
  const event = new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true, cancelable: true });
  view.contentDOM.dispatchEvent(event);
  expect(event.defaultPrevented).toBe(true);
  expect(savedSource(view.state.field(sourceField))).toBe('\uFEFFhead\r\n- first\r- \rTail\nEnd');
  const nested = fromSource('> - [X] done');
  view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: nested.raw }, selection: { anchor: nested.raw.length }, effects: restoreSource.of(nested) });
  view.contentDOM.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true, cancelable: true }));
  expect(savedSource(view.state.field(sourceField))).toBe('> - [X] done\n> - [ ] ');
  document.querySelector<HTMLButtonElement>('#undo')!.click(); expect(savedSource(view.state.field(sourceField))).toBe(nested.raw);
  document.querySelector<HTMLButtonElement>('#redo')!.click(); expect(savedSource(view.state.field(sourceField))).toBe('> - [X] done\n> - [ ] ');

  const paragraph = fromSource('\uFEFFFirst paragraph.\r \nSecond paragraph.');
  const blankLineStart = 'First paragraph.\n'.length;
  view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: normalize(paragraph.raw) },
    selection: { anchor: blankLineStart }, effects: restoreSource.of(paragraph) });
  view.contentDOM.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true, cancelable: true }));
  expect(view.state.doc.toString()).toBe('First paragraph.\n\n \nSecond paragraph.');
  expect(view.state.selection.main.head).toBe(blankLineStart + 1);
  expect(savedSource(view.state.field(sourceField))).toBe('\uFEFFFirst paragraph.\r\r\n \nSecond paragraph.');
  view.contentDOM.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true, cancelable: true }));
  expect(view.state.doc.toString()).toBe('First paragraph.\n\n\n \nSecond paragraph.');
  expect(view.state.selection.main.head).toBe(blankLineStart + 2);
  expect(savedSource(view.state.field(sourceField))).toBe('\uFEFFFirst paragraph.\r\r\n\n \nSecond paragraph.');
  view.destroy();
});
