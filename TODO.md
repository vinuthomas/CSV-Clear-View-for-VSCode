# CSV ClearView — Backlog

Planned work, roughly in priority order. Nothing here is scheduled for a release
until explicitly requested — see "Release Management Guidelines" in `AGENTS.md`.

---

## From the December 2026 competitive analysis

Features, in the order they were ranked:

| Feature | Notes |
| --- | --- |
| Cell range selection with copy/paste to Excel | Table stakes: Edit CSV, ReprEng CSV and CSV Grid Editor all have it, and CSV Grid Editor leads its listing with it. The grid has no clipboard code today. Copy the selection as TSV so it pastes into Excel/Sheets; paste a block back into editable files. |
| Multi-file SQL JOIN | Rainbow CSV can join against a second file. AlaSQL already supports joins: load a second file as a named table. Strengthens "csv sql", the best-ranking search term. |
| Natural language to SQL | Use VS Code's language-model API (the user's own Copilot, no key). Must be opt-in and clearly labelled, since it weakens the "100% local" claim. |
| CSV diff | "csv diff" has no strong competitor, but it is a big build (row matching by key, Git integration). |
| Avro / Arrow viewing | Data Preview (800K installs) is abandoned and covered these; each needs a new dependency. |

Marketplace listing (nothing here is code; change one thing at a time and re-check search rank):

| Item | Notes |
| --- | --- |
| Ratings | One rating is the weakest signal on the listing. Check whether the review prompt (`src/reviewPrompt.ts`) fires too rarely. |
| Display name | It does not mention Excel or Parquet, where the extension ranks 36th and 42nd. Candidate: "CSV ClearView: CSV, Excel & Parquet Viewer with SQL". Do not keyword-stuff. |
| Keywords (30-tag cap) | Drop `comma separated values`, `dataframe`, `json lines`, `large files`, `data analysis`. Add `duplicate rows`, `remove duplicates`, `csv to json`, `csv to markdown`, `tsv viewer`. |
| Restricted Mode | Declare `capabilities.untrustedWorkspaces` so the viewer works in untrusted folders, after checking nothing reads workspace settings unsafely. |
| README comparison table | vs Rainbow CSV, Edit CSV, Data Wrangler; catches "rainbow csv alternative" searches. |
| Category | Add "Programming Languages" (three languages are contributed). |

Follow-ups to the features built from that analysis:

| Item | Notes |
| --- | --- |
| Try the web build on vscode.dev | `dist/web/extension.js` is only smoke-tested in a sandbox (`tests/webBundle.test.js`). Run it with `npx @vscode/test-web --extensionDevelopmentPath=.` or sideload it on vscode.dev before advertising web support. |
| Hidden columns in exports and Paged View | Hide is view-only: exports and SQL still include hidden columns, and Paged View headers have no menu. |
| Excel on the web | The web build leaves ExcelJS out, because its browser bundle embeds a cryptography polyfill that trips "bundled crypto" scanners. Needs a crypto-free xlsx reader. |
| Gzip write-back, `.jsonl.gz` | `.csv.gz` / `.tsv.gz` open read-only and whole (500 MB uncompressed cap). |
| Chart export | The quick chart cannot be saved as PNG/SVG yet. |

---

## Other gaps identified in competitive analysis

Not yet planned; listed so they are not lost.

| Gap | Notes |
| --- | --- |
| Quote-style preservation on write | Worth auditing what the editor currently does on save |
| Drag-to-autofill (Excel-like series) | |
| Multi-cursor / whole-column edit | Pairs naturally with Find & Replace |
| `.xlsx` write-back | Currently read-only |
