# Handoff: editor scroll freeze

This is a handoff for the next person. It is not a product spec. The bug is still open.

## What the user sees

The installed MarkDew app freezes while scrolling the editor. It does not freeze on the first movement. Scrolling works, then the UI locks.

That was reported against the earlier 1.7.26 deb, then again after installing the rebuild described below. The second report is the one that matters: the window-slice change is already in the binary they are running, and the freeze is still there.

## Which binary they are running

Checked 2026-12-04 after the second report:

| Path | Size | mtime |
| --- | --- | --- |
| `/usr/bin/markdew-desktop` | 13,129,904 | 2026-12-04 17:22:12 +0800 |
| `src/desktop/target/release/markdew-desktop` | 13,129,904 | 2026-12-04 17:22:12 |
| `src/desktop/target/release/bundle/deb/MarkDew_1.7.26_amd64.deb` | 6,203,984 | 2026-12-04 17:22:12 |

`dpkg -s mark-dew` reports version 1.7.26, status `install ok installed`. The installed binary matches that deb. Do not spend time arguing that they are on the old 25 MiB binary.

The package version did not change, so the in-app updater will not offer this build. Replacement is `sudo dpkg -i` of that deb, then a full quit and relaunch. Sudo needs a password; the agent cannot install it.

A strings search for `coveredFrom` in the binary finds nothing. The frontend is minified into the Tauri binary. Absence of that identifier does not mean the source change is missing.

## What was changed, and why it is not the fix

`src/web/preview.ts` used to grow a prefix from byte 0 to the viewport. On a 1 MiB fixture of repeated `# Heading` / paragraph blocks, headless `expandPreview.of({ until })` measured:

| until | time | mode | decoration ranges |
| --- | --- | --- | --- |
| 2,048 | 13.1 ms | partial | 261 |
| 20,000 | 12.4 ms | partial | 2,541 |
| 100,000 | 29.2 ms | partial | 12,698 |
| 500,000 | 78.8 ms | partial | 63,493 |
| 1,048,576 | 113.9 ms | full | 133,154 |

That matches "fine at first, worse later" for that code path. The 17:22 build replaced it. `expandPartialPreview` now dispatches `expandPreview.of({ from, until })` for a slice around `view.viewport`, capped at 48 KiB (`src/web/preview.ts`, `expandPartialPreview`). `previewField` paints that slice and stays `partial` (`paintWindow`). A selection inside the slice stays `partial` too.

`tests/web/scroll-preview.test.ts` passes. It dispatches the effect on an `EditorState`. It never creates an `EditorView`, never scrolls, never lays out widgets, and never runs WebKit. It does not prove the installed app can scroll.

Treat the prefix-growth story as a real cost that was removed, not as the cause of the freeze the user still hits.

## Code that still runs on scroll

Large docs (`state.doc.length > 16 * 1024`) start `partial` with `coveredFrom: 0`, `coveredTo: 0`, and no decorations (`previewField.create`).

`expandPartialPreview.update` runs unless the update is a doc change without `viewportChanged`. It schedules `requestAnimationFrame`. In vitest it uses `queueMicrotask` instead. Each frame:

1. If `view.viewport` is empty (`to <= from`), request `0 .. min(doc, 2048)`.
2. Otherwise request `[viewport.from - 4096, viewport.to + 4096]`, capped at 48 KiB around the viewport center.
3. Return without dispatching when the current slice already covers the viewport, or when a capped slice still contains the viewport center.
4. If `syntaxTreeAvailable(state, until)` is false, call `forceParsing(view, until, 50)` and schedule again. This does not dispatch `expandPreview`.
5. Otherwise `view.dispatch({ effects: expandPreview.of({ from, until }) })`.

`previewField.update` while `partial`:

- Doc edits rebuild the mapped `[coveredFrom, coveredTo]`.
- An expand effect with both `from` and `until` calls `paintWindow` for that slice.
- `expandPreview.of(null)` still grows a prefix from 0. The view plugin does not send that. `tests/performance/first-paint-render.test.ts` and `expand-overhead.test.ts` do, and they are gated on `MARKDEW_RENDER_BENCH=1`.
- A quiet transaction (no selection, no path change, no active change, no effects) still calls `collectCachedPreview` on the whole tree and switches to `mode: 'full'`. That exists so headless `update({})` keeps full decorations. Any production transaction that looks quiet will format the whole file on the UI thread and leave ~133k ranges in place for later scrolling.
- Anything else keeps the current slice.

`collectCachedPreview` with a window uses `windowBlocks`, which `tree.resolveInner`s to a top-level block and walks siblings across the slice. If a top-level node is an unnamed balance group, `windowBlocks` returns null and `visit` walks from the start of the document, skipping children that end at or before `start`. If that walk also fails, it falls back to `collectPreview` of the whole tree. The repeated heading fixture does not hit the fallback. A real user file might.

Other `viewportChanged` work in the live editor (`src/web/main.ts` extension list):

- `textDirection` rebuilds a line decoration per visible line.
- `collapseDataUris` scans visible lines for long base64 payloads.
- `changeIndicators` calls `render()` on every viewport change. `renderRuler()` runs on doc, height, or geometry changes and calls `lineBlockAt` per diff chunk.
- `writingSizeMeasurement` (`src/web/writing-size-measure.ts`) and `createScrollStabilizer` (`src/web/scroll-stabilizer.ts`) adjust `scrollTop` after layout. The stabilizer anchors typing, not a bare scroll.

`previewItems()` on a partial plan calls `collectPreview` for the whole tree. Nothing else in `src/web` calls it. Do not call it from a scroll path.

## What to measure next

Do not ship another theory. Reproduce the freeze in a surface that can record a long task, then name the function.

1. Confirm the process is the 13,129,904-byte binary (`stat /usr/bin/markdew-desktop`) and that it was started after install. A process that was already running keeps the old image.
2. Open the same file the user scrolls. The freeze may depend on that file (math, images, tables, HTML, one huge line) rather than on the synthetic heading fixture.
3. Run the same scroll in `npm run dev` under Chrome's performance panel, with a copy of that file. If Chrome stays smooth, stop editing `previewField` and look at WebKitGTK. If Chrome freezes, the profile is the bug.
4. On the freezing scroll, log for each animation frame: `previewField.mode`, `coveredFrom`, `coveredTo`, `viewport.from/to`, whether `syntaxTreeAvailable` was false, and the duration of the `expandPreview` transaction. The decision is which of these is true:
   - `mode` becomes `full` (quiet transaction or a window that covers the whole doc).
   - `forceParsing` keeps scheduling because the tree never reaches `until`.
   - `expandPreview` dispatches every frame because the slice never covers the viewport. Formatting the slice changes heights, the viewport moves, the old slice is thrown away, heights above the viewport collapse, scroll position jumps. The hysteresis in `expandPartialPreview` was written for this and was not observed in the app.
   - The long task is outside `previewField` (height map, line wrapping, change ruler, WebKit).

A passing `tests/web/scroll-preview.test.ts` is not a fix. The next test has to scroll an `EditorView` whose viewport actually moves, or it has to assert the log from the real window.

## Do not

- Do not mark the 100× size / speed / memory goal complete. Scroll freeze is a separate bug. The goal's baselines and the unfinished response numbers are in the session that produced this file. `/tmp/markdew-100x-baseline.json` was already missing; do not invent a replacement.
- Do not "fix" `tests/web/note-preview-production.test.ts` or `tests/web/parser-selection-experiment.test.ts` by weakening partial preview. They were already red before this bug.
- Do not commit unless the user asks. The working tree contains the scroll change plus earlier uncommitted performance work (source splice, heading cache, letter-edit parse, recovery, preview index). Read the diff before deciding any of it belongs in a scroll fix.
- Do not trust a profile that calls `state.update()` and discards the result. An earlier run reported 0.005 ms and 0 index calls that way.
