# CSV ClearView — CSV Viewer & Editor with SQL for VS Code

<table>
<tr>
<td valign="middle"><strong>VS Code Marketplace</strong></td>
<td valign="middle"><a href="https://marketplace.visualstudio.com/items?itemName=VinuThomas.csv-clearview"><img src="https://vsmarketplacebadges.dev/version/VinuThomas.csv-clearview.svg" alt="Version" /></a> <a href="https://marketplace.visualstudio.com/items?itemName=VinuThomas.csv-clearview"><img src="https://vsmarketplacebadges.dev/downloads/VinuThomas.csv-clearview.svg" alt="Downloads" /></a> <a href="https://marketplace.visualstudio.com/items?itemName=VinuThomas.csv-clearview&ssr=false#review-details"><img src="https://vsmarketplacebadges.dev/rating-star/VinuThomas.csv-clearview.svg" alt="Rating" /></a></td>
</tr>
<tr>
<td valign="middle"><strong>Open VSX</strong></td>
<td valign="middle"><a href="https://open-vsx.org/extension/vinuthomas/csv-clearview"><img src="https://img.shields.io/open-vsx/v/vinuthomas/csv-clearview?label=Open%20VSX" alt="Version" /></a> <a href="https://open-vsx.org/extension/vinuthomas/csv-clearview"><img src="https://img.shields.io/open-vsx/dt/vinuthomas/csv-clearview" alt="Downloads" /></a></td>
</tr>
</table>

**View, query, and profile CSV files without leaving VS Code — including the big ones.** CSV ClearView opens `.csv`, `.tsv`, `.psv`, Excel `.xlsx`, Parquet and JSONL files in a fast, color-coded grid. Query them with real SQL, profile every column, find duplicates, and edit cells with full undo, all inside your editor. Multi-GB files open too, and nothing ever leaves your machine.

Built for data engineers, analysts, and developers who would rather not open Excel or start a Python notebook just to look at a file.

![Demo: finding and removing duplicate rows, column statistics popovers, and a SQL GROUP BY query in CSV ClearView](screenshots/csv-clearview-demo.gif)

## Why CSV ClearView?

- **🗻 Built for large CSV files** — Virtual scrolling and chunked parsing open files up to 500MB fully in the grid. Past 500MB, Paged View streams rows on demand so even multi-GB files open and scroll. See [Large File Support](#-large-file-support) for what works at each size.
- **🔍 Real SQL, not a lookalike** — Run full `SELECT` statements with `WHERE`, `GROUP BY`, aggregates, and `ORDER BY` against your CSV. The SQL you already know, no new query language to learn.
- **📈 Column profiling without a notebook** — Inferred types, null counts, distinct values, min/max, percentiles, and histograms are one click away. No Python, no pandas, no kernel.
- **✏️ A real editor, not just a viewer** — Edit cells, insert and delete rows and columns, clean up messy columns, and remove duplicates. Undo, redo and Ctrl+S work like any other VS Code editor.
- **🔎 Duplicate row finder** — One click finds every duplicate row, groups matches together, and shows each row's original line number.
- **📗 Excel viewer included** — Open `.xlsx` workbooks in the same grid, with a sheet-tab switcher for multi-sheet files.
- **🪵 Parquet and JSONL viewer** — Open `.parquet` files (snappy, zstd, gzip, brotli, lz4) and `.jsonl` / `.ndjson` logs read-only in the same grid, with SQL and profiling. No Python needed.
- **🔣 Any delimiter, even regex** — Comma, tab, pipe, and semicolon are auto-detected. Multi-character separators like `||`, or a regular expression for space-aligned log files, are one click away.
- **♻️ Non-destructive by default** — Filters, queries, sorting, and duplicate views change what you see, never what's on disk.
- **🔒 100% local, no telemetry** — Parsing, SQL and profiling all run inside VS Code. Your data is never uploaded anywhere, and the extension collects no usage data.

## How it compares

Rainbow CSV, Edit CSV and Data Wrangler are good tools, and each does things CSV ClearView does not (Rainbow CSV works inside the normal text editor, for example). This table covers what people most often ask about, taken from each extension's own Marketplace page in December 2026.

| | CSV ClearView | Rainbow CSV | Edit CSV | Data Wrangler |
| --- | --- | --- | --- | --- |
| View | Table grid | Colored text in the editor | Table grid | Table grid |
| Edit cells in a grid | Yes | No (text editing) | Yes | No (changes are exported) |
| Queries | SQL | RBQL (SQL-like) | None listed | Generates pandas code |
| Excel, Parquet, JSONL | Yes, read-only | Not listed | Not listed | Yes |
| Column statistics | Yes | Not listed | Not listed | Yes |
| Duplicate-row finder | Yes | Not listed | Not listed | Not listed |
| Large files | Paged View for multi-GB files | Features turn off above 50 MB | "Does not scale very well with large csv files" | No limit stated |
| Needs Python | No | No | No | Yes |

## Quick Start

1. **Install** CSV ClearView from the Extensions view (search for `CSV ClearView`).
2. **Open any `.csv`, `.tsv`, `.tab`, `.psv`, `.xlsx`, or `.parquet` file** — it opens in the grid automatically.
3. **Query it** — type SQL in the query bar: `SELECT * FROM ? WHERE [Department] = 'Sales' ORDER BY [Salary] DESC`
4. **Explore it** — click **Profile** for a summary of every column, or Shift+click a column header for stats and a histogram.

Have a `.jsonl`, `.ndjson`, `.log`, `.txt`, or `.dat` file? Right-click it in the Explorer and choose **Open with CSV ClearView**.

## Screenshots

![CSV ClearView showing a CSV file as a color-coded grid with sticky header and alternating rows in VS Code](screenshots/csv-colored-columns.png)

*Every column gets its own color, with a sticky header and zebra rows, in dark and light themes.*

![SQL query bar running a SELECT query against a CSV file in VS Code](screenshots/csv-sql-query.png)

*Run SQL SELECT queries directly on your CSV. Filter, sort, and aggregate — powered by a full in-memory SQL engine.*

![Data profile panel showing column types, null percentage, distinct counts and ranges for every CSV column](screenshots/csv-data-profile.png)

*The Profile panel gives you a complete schema summary at a glance: inferred data types, null percentage, distinct value counts, and min/max ranges for every column.*

![Column statistics popover with a distribution histogram, min, max, mean, median and percentiles](screenshots/csv-column-histogram.png)

*Shift+click any numeric column header to see an instant distribution histogram alongside min, max, mean, median, and percentile stats.*

![Excel xlsx workbook open in VS Code in read-only mode with a sheet-tab switcher](screenshots/excel-xlsx-viewer.png)

*Open `.xlsx` files directly — no more converting to CSV first. Multi-sheet workbooks get a sheet-tab switcher right in the toolbar.*

![Parquet file of orders open in VS Code as a color-coded grid with inferred column types, ISO timestamps and list values shown as JSON](screenshots/parquet-features.png)

*Open `.parquet` files without Python. Column types are inferred, timestamps show as ISO dates, and nested lists and structs show as JSON, with SQL, filters and profiling ready to go.*

![Custom regex delimiter dialog splitting a space-aligned log file into columns](screenshots/regex-delimiter-log-parsing.png)

*Not everything is comma-separated. Set a multi-character delimiter such as `||`, or a regular expression, and watch the column count update live before you apply. Here a space-aligned application log is split into clean `timestamp / level / service / message` columns with `[\s]{2,}`.*

## Features

### 🎨 Visual Clarity
- **Colored Columns:** Each column is automatically color-coded for instant visual separation (adapts to dark/light themes)
- **Sticky Header:** Header row stays fixed at the top while scrolling through thousands of rows
- **Alternating Rows:** Zebra-striping for improved row readability
- **Freeze Panes:** Right-click any column header and choose **Freeze pane here** for Excel-style frozen columns
- **Resize Columns:** Drag the right edge of a column header to resize it; double-click the edge to fit the content again
- **Hide Columns:** Right-click a column header and choose **Hide column** to get wide files out of the way; **Show hidden columns** brings them back. SQL, profiling and exports still see every column

### 🔍 Data Analysis & Profiling
- **SQL Queries:** Run full SQL SELECT statements on your CSV data (powered by AlaSQL)
  - Example: `SELECT * FROM ? WHERE [Price] > 100 ORDER BY [Date] DESC`
  - Query history with bash-style ↑/↓ navigation (stores up to 50 queries)
- **Column Filters:** Click **Filter** to show a per-column filter row — type in any column's box to instantly narrow rows by case-insensitive substring match. Press **Esc** to clear all filters.
- **Column Statistics:** Shift+click any column header for instant stats
  - Numeric: min, max, mean, median, std dev, percentiles, **inline histogram**
  - Date: earliest, latest
  - String: length stats, frequency distribution
  - All: null count, distinct values, top-5 most common values
- **Schema Summary Panel:** Click **Profile** for a complete data dictionary showing type, nulls, distinct count, and ranges for every column
- **Quick Chart:** Click **Chart** for a bar or line chart of the current view — filters, sorting and SQL results apply, so `GROUP BY` output charts in one click. Bars sum a numeric column (or count rows) per category; lines plot one point per row
- **Data Type Inference:** Automatic detection of integers, floats, dates, booleans, and strings with visual badges
- **Export:** Click **Export** to save your data via a native save dialog
  - **Full File:** export the entire file to JSON, Markdown table, or HTML table
  - **Current View:** export whatever's currently displayed — filtered rows, sorted order, or SQL query/aggregation results — to CSV, JSON, Markdown, or HTML

### 🔎 Duplicate Detection
- **One-click scan:** Click **Duplicates** to instantly find all duplicate rows across the entire file
- **Grouped view:** "Show only duplicates" hides non-duplicate rows and groups matching rows together with a thin divider between each group
- **Original line numbers:** A **#** column shows the exact CSV line number of every duplicate row so you can find it in the source file immediately
- **Amber highlights:** Duplicate rows are tinted amber in the normal view for quick visual scanning
- **Review or remove:** Dismiss the results to leave your data unchanged, or choose **Remove duplicates** to keep the first of each repeated row. Removal can be undone

### 🧭 Navigation
- **Go to Row:** Jump to any row by number instantly — the target row flashes to confirm navigation
- **Row & Column Count:** A live toolbar badge shows the total rows × columns — and how many rows are hidden when filters or queries are active
- **Error markers:** Visual markers in the scrollbar for quick jumping to parsing errors

### 📊 Large File Support
- **Virtual Scrolling:** Only visible rows are rendered, so large grids stay responsive
- **You choose how to open it:** Files over 20MB (configurable) ask how to open them — **Open Full File**, **Paged View**, **Show Head** / **Show Tail** (the first or last ~256KB of rows, read-only), or **Plain Text**. Parquet files are measured by their uncompressed size and offer the same choices except Plain Text; Show Head / Show Tail there means the first or last 1,000 rows
- **Full grid up to 500MB:** Choose **Open Full File** and every row is loaded into the grid. Edits save on files up to about 100MB; past that, you're told the change can't be saved
- **SQL up to about 150–175MB:** The exact limit depends on your machine's memory (about 160MB on 8GB, 175MB on 16GB or more). Past it, the query bar says so instead of freezing VS Code; use **Filter**, or **Show Head** / **Show Tail** to query a sample. A query that *returns* too many rows (for example `SELECT *` with no `WHERE`) is stopped the same way
- **Switch mid-load:** If a full load is taking a while, the prompt offers **Paged View** or **Plain Text** so you're never stuck waiting
- **Paged View for anything bigger:** Files over 500MB stream rows on demand from a row index, so multi-GB files open and scroll. Paged View is for browsing — SQL and editing are turned off in this mode
- **Smart Chunking:** Files are processed in chunks to keep VS Code responsive

### ✏️ Editing & Validation
- **In-Place Cell Editing:** Double-click any cell to edit it; **Tab** / **Shift+Tab** move to the next or previous cell. **Ctrl+Z / Ctrl+Y** (Cmd+Z / Cmd+Shift+Z on macOS) undo and redo edits, and **Ctrl+S** saves — like any other VS Code editor, unsaved edits show a dot on the tab and survive a restart
- **Rows & Columns:** Right-click a cell to insert a row above or below, or delete it. Right-click a column header to rename, insert, move, or delete a column. All of it can be undone
- **Clean a Column:** Right-click a column header → **Clean column…** to trim whitespace, change case (UPPERCASE, lowercase, Title Case), fill empty cells, delete rows where the column is empty, or split it into several columns on a separator
- **Remove Duplicates:** After **Duplicates** finds repeated rows, **Remove duplicates** deletes them and keeps the first of each
- **Find & Replace:** Search and replace across the rows in the current view (filters applied)
- **Comment Lines:** Lines starting with `#` (outside quoted fields) are kept out of the grid, SQL, stats and exports, and written back where they were when you save. Change the prefix, or turn this off, with `csvClearView.commentPrefix`
- **Read-only views:** Editing is off for Excel, JSONL, Parquet and gzipped files, regex delimiters, Show Head / Show Tail, Paged View, and SQL query results (click **Reset** to edit again)
- **CSV Linting:** Automatic detection of rows with inconsistent column counts and unclosed quotes, marked in the scrollbar
- **Raw File View:** Click **Raw** to flip between the table and the underlying file text — perfect for eyeballing a row with a stray delimiter, then flip back
- **Open in Text Editor:** Parse errors include a one-click button that reopens the file in VS Code's text editor so you can fix the offending line directly

### 🔧 Format Flexibility
- **Excel (.xlsx) Viewing:** Open `.xlsx` workbooks directly — each sheet renders through the same colored grid, SQL query, filter, profile, and export tools as CSV. Multi-sheet workbooks get a **sheet-tab switcher** in the toolbar. Currently read-only (no cell editing or save-back to Excel).
- **JSONL / NDJSON Viewing:** Right-click a `.jsonl` or `.ndjson` file → **Open with CSV ClearView** (or **Reopen Editor With…**) to see it as a table: one row per line, one column per top-level key, nested values shown as JSON. Lines that aren't a JSON object go in a `_raw` column instead of being dropped. Read-only, up to 500MB
- **Expand JSON Columns:** Right-click a column of JSON objects → **Expand JSON column** to split one level into `name.key` columns you can sort, filter and query. Works on CSV (as an undoable edit) and on JSONL and Parquet (view only)
- **Gzipped CSV / TSV:** `.csv.gz` and `.tsv.gz` open directly, read-only, without unpacking them first (up to 500MB uncompressed)
- **Parquet (.parquet) Viewing:** Open Parquet files directly, read-only. 64-bit integers keep full precision, dates and timestamps show as ISO 8601, nested list/map/struct columns show as JSON, and binary values show as `<binary N bytes>`. Files that expand past the Safe Mode threshold (uncompressed size) offer the same choices as large CSVs: Open Full File, Paged View, or Show Head / Show Tail (first or last 1,000 rows).
- **Auto-Delimiter Detection:** Automatically recognizes comma, tab, pipe, and semicolon delimiters
- **Multi-Character Delimiters:** Files separated by `||`, `::`, `<SEP>` or any other string parse correctly — pick **Custom…** from the delimiter badge. Fully editable and saved back with the same separator
- **Regex Delimiters:** Split on a pattern such as `[\s]{2,}` or `[,;]` for column-aligned logs and mixed-separator exports, with a live column-count preview that warns you when a pattern splits unevenly. Read-only, since a pattern has no single separator to write back
- **Saved Delimiters:** Give a custom delimiter a name and it joins the picker for every file you open. Stored in your VS Code settings, so it follows your profile across workspaces
- **Open Any File:** Use **"Open with CSV ClearView"** (right-click in the Explorer, or the Command Palette) to open `.txt`, `.dat`, `.log`, or any other file in the grid
- **Headerless Files:** Click **Headers** to toggle whether the first row is a header — files without one get generic `Column 1..N` names so filtering and SQL still work
- **Type-Aware Sorting:** Click column headers to sort with intelligent handling of numbers, dates, and strings

## Use Cases

- **Data engineers** — debug ETL pipelines, validate transformations, inspect data quality
- **Data scientists** — quick dataset exploration and ML data validation without starting a kernel
- **Analysts** — ad-hoc SQL queries, statistical summaries, large report inspection
- **Developers** — review database exports and test fixtures, parse log files with regex delimiters
- **SREs / platform engineers** — turn space-aligned log exports, `ps`/`df` dumps, and legacy pipe-delimited feeds into a sortable, queryable grid

## FAQ

### How do I open a large CSV file in VS Code?
Install CSV ClearView and open the file. Files over 20MB ask how you'd like to open them: load the full file into the grid (up to 500MB; SQL up to about 150–175MB), browse it in **Paged View** (any size), preview the first or last ~256KB of rows, or open it as plain text.

### How do I run SQL queries on a CSV file in VS Code?
Open the CSV in CSV ClearView and type a query in the SQL bar at the top of the grid. Use `?` as the table name and brackets for column names: `SELECT [Region], SUM([Sales]) FROM ? GROUP BY [Region]`. Only `SELECT` statements are allowed, so a query can never change your file. SQL works on files up to about 150–175MB, depending on your machine's memory. See the [SQL Query Guide](#sql-query-guide).

### Can I view Excel `.xlsx` files in VS Code?
Yes. `.xlsx` files open in the same grid as CSV files, with a sheet-tab switcher for multi-sheet workbooks. SQL, filters, profiling, and export all work. Excel files are read-only for now.

### Can I view Parquet or JSONL files in VS Code?
Yes. `.parquet` files open in the grid automatically. For `.jsonl` and `.ndjson`, right-click the file and choose **Open with CSV ClearView** (the text editor stays the default for them). Both are read-only, and SQL, filters, profiling and export all work. Nested values show as JSON in the cell. Large Parquet files offer Paged View, so you can browse millions of rows without loading them all.

### My CSV has `#` comment lines at the top. Will they break the grid?
No. Lines starting with `#` are kept out of the grid, SQL and exports, and written back where they were when you save. Change the prefix or turn this off with the `csvClearView.commentPrefix` setting.

### How do I find duplicate rows in a CSV file?
Click **Duplicates** in the toolbar. Every duplicate row is highlighted, and **Show only duplicates** groups matching rows together with their original line numbers.

### Does it work with tab, pipe, semicolon, or custom delimiters?
Comma, tab, pipe, and semicolon are detected automatically. For anything else — `||`, `::`, or a regular expression for space-aligned logs — click the **Delim:** badge and choose **Custom…**. See [Delimiters & Log Parsing](#delimiters--log-parsing).

### Does it work in Cursor, Windsurf, or VSCodium?
Yes. CSV ClearView is published on the [Open VSX Registry](https://open-vsx.org/extension/vinuthomas/csv-clearview), which these editors use. Search for `CSV ClearView` in their Extensions view.

### Does CSV ClearView change my file?
Only when you save (Ctrl+S, or auto-save if you have it on) after editing a cell or using Replace — and you can undo those edits first. Sorting, filtering, SQL queries, profiling, and duplicate views only change what you see.

## Configuration

Customize CSV ClearView through VS Code settings:

| Setting | Default | Description |
|---------|---------|-------------|
| `csvClearView.stickyHeader` | `true` | Keep header row fixed at top while scrolling |
| `csvClearView.firstRowIsHeader` | `true` | Treat the first row as a header; when `false`, generic `Column 1..N` names are used and the first row is shown as data |
| `csvClearView.commentPrefix` | `#` | Lines starting with this are comments: hidden from the grid and kept when you save. Empty string turns it off. Not applied in Paged View |
| `csvClearView.alternatingRows` | `true` | Enable zebra-stripe row coloring |
| `csvClearView.safeModeThreshold` | `20` | File size (MB) above which you're asked how to open the file (full, paged, head, tail, or plain text) |
| `csvClearView.showSlowLoadPrompt` | `true` | When the grid takes too long to render, offer to switch to Paged View or Plain Text |
| `csvClearView.forceTextColumnColoring` | `false` | Force column coloring in Plain Text mode (may impact performance) |
| `csvClearView.delimiter` | `auto` | Delimiter: `auto`, a single character (`,`, `\t`, `\|`, `;`), a multi-character string (`\|\|`, `::`), or a regex when `delimiterIsRegex` is on |
| `csvClearView.delimiterIsRegex` | `false` | Treat `delimiter` as a regular expression. Files parsed this way are read-only |
| `csvClearView.savedDelimiters` | `[]` | Named delimiters shown in the picker — `{ "name", "value", "isRegex" }`. Managed from the toolbar, or edited here directly |

## Delimiters & Log Parsing

Plenty of useful files aren't comma-separated. Click the **Delim:** badge in the
toolbar to change how the file is split — the picker offers the usual suspects
plus **Custom…** for anything else.

### Multi-character delimiters

Legacy exports and hand-rolled feeds often use a separator that is more than one
character, precisely so it can't collide with the data:

```
order_id||customer||product||qty
1001||Ada Lovelace||Analytical Engine||1
```

Enter `||` in **Custom…** and you get four clean columns. A single `|` inside a
value won't split it. Multi-character delimiters are fully editable — edits save
back with the same separator.

### Regex delimiters

Tick **Regular expression** to split on a pattern instead of a fixed string.
The dialog shows a live column count for the first 20 lines, so you can tell
whether the pattern is right *before* applying it.

| Pattern | Splits on | Good for |
| --- | --- | --- |
| `[\s]{2,}` | Two or more spaces | Space-aligned logs, `ps`/`df`/`netstat` output |
| `\s*\\|\s*` | A pipe with optional padding | `mysql`/`psql` table output |
| `[,;]` | Either a comma or a semicolon | Exports with mixed separators |
| `\t+` | One or more tabs | Ragged tab-aligned reports |

**Log parsing example.** A typical aligned application log:

```
timestamp             level    service        message
2026-09-09T10:14:02   INFO     auth-service   user login succeeded
2026-09-09T10:15:31   ERROR    payment-api    upstream timeout after 30s
```

Apply `[\s]{2,}` and it becomes a four-column grid — then sort by `level`, filter
to one service, or run SQL over it:

```sql
SELECT [service], COUNT(*) AS errors
FROM ? WHERE [level] = 'ERROR'
GROUP BY [service] ORDER BY errors DESC
```

> **Use `[\s]{2,}`, not `\s+`, for aligned columns.** `\s+` matches *every* run of
> whitespace, including the single spaces inside `user login succeeded` — that
> field would split into three more columns. The preview warns you when a pattern
> produces a ragged split.

Regex mode is **read-only**: a pattern matches many different separators, so
there is no single string to write edited rows back with. Sorting, filtering,
SQL, profiling, and export all still work.

### Saving delimiters you use often

Type a name in the **Custom…** dialog and the button becomes **Save & apply** —
the delimiter then appears in the picker for every file you open. Use
**Manage saved…** to apply or delete them. The list lives in your VS Code user
settings, so it follows your profile across workspaces:

```json
"csvClearView.savedDelimiters": [
  { "name": "Legacy feed", "value": "||", "isRegex": false },
  { "name": "Aligned log", "value": "[\\s]{2,}", "isRegex": true }
]
```

### Opening files that aren't `.csv`

Logs rarely end in `.csv`. Right-click any file in the Explorer and choose
**"Open with CSV ClearView"** to open a `.log`, `.txt`, `.dat`, or extension-less
file in the grid.

## SQL Query Guide

CSV ClearView includes a full SQL engine (AlaSQL) for ad-hoc data analysis:

- **Table name:** Always use `?` to reference your CSV data
- **Column names with spaces:** Wrap in brackets: `[First Name]`, `[Unit Price]`
- **Column names are case-sensitive:** `[Price]` and `[price]` are treated as different columns — use the exact casing from the header row
- **String literals:** Use single quotes: `'Smith'`, `'New York'`
- **Allowed operations:** Only `SELECT` statements (safety restriction)
- **Blocked operations:** `DROP`, `DELETE`, `INSERT`, `UPDATE`, `CREATE`, `ALTER`, etc.

**Example queries:**
```sql
-- Filter and sort
SELECT * FROM ? WHERE [Age] > 25 ORDER BY [Salary] DESC

-- Aggregate statistics
SELECT [Department], COUNT(*) as count, AVG([Salary]) as avg_salary 
FROM ? GROUP BY [Department]

-- Complex conditions
SELECT * FROM ? WHERE [Status] = 'Active' AND [Revenue] > 10000
```

## Supported File Formats

| Extension | Delimiter | Notes |
|-----------|-----------|-------|
| `.csv` | Auto-detected | Usually comma, but intelligently detects tab, pipe, semicolon |
| `.tsv`, `.tab` | Tab | Tab-separated values |
| `.psv` | Pipe (`\|`) | Pipe-separated values |
| `.csv.gz`, `.tsv.gz` | Auto-detected | Gzip-compressed text — read-only, up to 500MB uncompressed |
| `.xlsx` | N/A | Excel workbook — read-only, with a sheet-tab switcher for multi-sheet files |
| `.jsonl`, `.ndjson` | N/A | JSON Lines — read-only table; opens in the text editor by default, use **Open with CSV ClearView** |
| `.parquet` | N/A | Parquet file — read-only; large files offer Paged View and Show Head / Show Tail |
| `.log`, `.txt`, `.dat`, any | Custom or regex | Open via right-click → **"Open with CSV ClearView"**, then set the delimiter from the toolbar badge |

## Installation

- **VS Code:** search for `CSV ClearView` in the Extensions view, or install from the [VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=VinuThomas.csv-clearview).
- **Cursor, Windsurf, VSCodium, Gitpod, and other VS Code-compatible editors:** install from the [Open VSX Registry](https://open-vsx.org/extension/vinuthomas/csv-clearview).
- **Manual (.vsix):** download the latest `csv-clearview-x.x.x.vsix` from [GitHub Releases](https://github.com/vinuthomas/CSV-Clear-View-for-VSCode/releases), then in the Extensions view open the `...` menu and choose **Install from VSIX...**

## What's New

See the [CHANGELOG](CHANGELOG.md) for detailed release notes.

### Latest Release (v2.0.0)
- **Parquet files:** Open `.parquet` files read-only in the grid, with SQL, filters and profiling. Large files offer Paged View and Show Head / Show Tail
- **JSONL / NDJSON files:** Right-click → **Open with CSV ClearView** to see JSON Lines as a table; nested values show as JSON
- **Comment lines:** `#` lines no longer show up as broken rows. They are hidden from the grid and kept when you save (`csvClearView.commentPrefix`)
- **Resize columns:** Drag a column header's edge to resize it; double-click it to fit the content
- **Fixed:** A delimiter setting such as `;` no longer splits Excel sheets wrongly

## Support the Project

If CSV ClearView saves you time, the most helpful thing you can do is [leave a rating on the Marketplace](https://marketplace.visualstudio.com/items?itemName=VinuThomas.csv-clearview&ssr=false#review-details) or [on Open VSX](https://open-vsx.org/extension/vinuthomas/csv-clearview/reviews) — it's how other people find the extension. A ⭐ [star on GitHub](https://github.com/vinuthomas/CSV-Clear-View-for-VSCode) helps too. Found a bug or have an idea? [Open an issue](https://github.com/vinuthomas/CSV-Clear-View-for-VSCode/issues). Want to contribute? See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

MIT
