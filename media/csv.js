const vscode = acquireVsCodeApi();

// --- State ---
let currentConfig = {};
let originalDataObjects = []; // Array of Objects for SQL
// Largest SQL message (bytes of JSON) to send to the extension host. The host
// computes it from physical memory (src/sqlLimits.ts); this is a safe fallback.
let sqlPayloadLimit = 32 * 1024 * 1024;
let originalRawData = []; // Array of Arrays for Render
let currentDisplayData = []; // Data currently being shown (full or filtered)
let findMatches = [];       // [{row, col}] — indices into currentDisplayData
let findMatchIndex = -1;    // index into findMatches of the current match
let autocompleteOptions = []; // Shared source for autocomplete
let currentFocus = -1; // Shared focus state for autocomplete
let isUpdating = false; // Guard for overlapping updates
// Header row of the last SQL result. Query rows are copies, so edits to them
// would never reach the file; sorting keeps this header object at [0].
let queryResultHeader = null;
function isShowingQueryResult() {
    return queryResultHeader !== null && currentDisplayData[0] === queryResultHeader;
}
let loadGeneration = 0; // Bumped on every new load; an in-flight load with an older value abandons itself
let pendingUpdateTimeout = null; // Tracks the scheduled render so a newer message can cancel it

// --- Query History State ---
let queryHistory = [];  // Most-recent first; max 50 entries
let historyIndex = -1;  // -1 = not navigating; 0 = most recent entry
let historyDraft = '';  // Draft text saved before navigating history

// --- Virtual Scrolling State ---
let rowHeight = 30; // Matches CSS height
let totalRows = 0;
let lastScrollTop = 0;
let columnWidths = []; // Array of pixel widths for columns
let userColWidths = {}; // colIndex -> px set by dragging a header edge; kept while the column count is unchanged
let userColWidthsCols = 0;
const MIN_COL_WIDTH = 100; // th/td min-width in csv.css
const MAX_COL_WIDTH = 800; // th/td max-width in csv.css

// Browsers clamp scrollTop at ~16–33 million px depending on engine.
// We cap the virtual spacer at 10M px and scale logical row positions into
// that range so files with billions of rows remain fully scrollable.
const MAX_SPACER_PX = 10_000_000;

// --- New Feature State ---
let detectedDelimiter = ',';    // auto-detected or user-overridden delimiter (literal string or regex source)
let delimiterIsRegex = false;   // true when detectedDelimiter is a regular expression source
let delimiterIsUserOverride = false; // true once the user picks a delimiter, so reloads keep it
let savedDelimiters = [];       // [{ name, value, isRegex }] persisted in settings
let columnTypes = [];           // 'integer' | 'float' | 'date' | 'boolean' | 'string' per column
let sortState = { col: -1, dir: 'none' }; // col: index, dir: 'asc'|'desc'|'none'
let frozenCols = new Set();     // set of frozen column indices
let activePopoverCol = -1;      // which column's stats popover is open (-1 = none)
let hiddenCols = new Set();     // column indices hidden from the grid (view only; data, SQL and exports keep them)
let hiddenColsKey = '';         // header row the indices belong to; a different header clears them

// --- Column Filter State ---
let columnFilters = {};         // colIndex -> filter string (case-insensitive contains)
let filtersActive = false;      // true when filter row is visible

// --- Duplicate Detection State ---
let dupesMode = false;          // true when duplicate rows are highlighted
let dupesOnlyMode = false;      // true when table is filtered to show only dupes with line numbers

// --- Header Mode State ---
// When false, the file has no header row: a synthetic "Column 1..N" header is
// injected at data[0] so all downstream code (render, SQL, filters, export)
// keeps its data[0]-is-header invariant. Initialized from config on 'update'.
let hasHeaders = true;

// --- Read-only / multi-sheet (Excel) State ---
let isReadOnly = false;       // true when editing should be disabled (Excel source, or a regex delimiter)
let sourceFormat = ''; // 'Excel' | 'JSONL' | 'Parquet' when showing a converted file, '' for delimited text
let sourceIsReadOnly = false; // true when the *file itself* is read-only, independent of delimiter mode
let currentSheets = null;  // array of sheet names, or null for non-workbook sources
let currentActiveSheet = null;

// Convert a logical row index (0-based data rows, i.e. excluding header) to
// a scrollTop pixel value within the capped spacer.
function rowToScrollTop(rowIndex, dataRowCount) {
    const totalPx = dataRowCount * rowHeight;
    if (totalPx <= MAX_SPACER_PX) {
        return rowIndex * rowHeight; // no scaling needed
    }
    return (rowIndex / dataRowCount) * MAX_SPACER_PX;
}

// Convert a scrollTop pixel value back to a logical 0-based data row index.
function scrollTopToRow(scrollTop, dataRowCount) {
    const totalPx = dataRowCount * rowHeight;
    let row;
    if (totalPx <= MAX_SPACER_PX) {
        row = Math.floor(scrollTop / rowHeight); // no scaling needed
    } else {
        row = Math.floor((scrollTop / MAX_SPACER_PX) * dataRowCount);
    }
    // Clamp to valid range so the last page is always reachable when scrolled
    // to the very bottom (scrollTop === spacerHeight may map to dataRowCount).
    return Math.min(row, Math.max(0, dataRowCount - 1));
}

// Return the spacer height to use (capped).
function spacerHeight(dataRowCount) {
    return Math.min(dataRowCount * rowHeight, MAX_SPACER_PX);
}

// --- Chunked Paging State ---
// Active only when viewMode === 'chunked' (files >500MB)
let isChunkedMode = false;
let chunkedTotalRows = 0;       // Total data rows (excludes header) reported by extension
let chunkSize = 500;            // Rows per page (mirrors CHUNK_ROWS in extension)
let chunkedHeader = [];         // Header row (array of strings)
let chunkedCache = new Map();   // page index -> array of row arrays
let chunkedPending = new Set(); // pages currently in-flight
let chunkedLoadedPage = -1;     // The page currently rendered in the virtual table
let chunkedLoadedPageHasData = false; // true if the current render shows real data (not placeholders)
let chunkedScrollRaf = null;    // rAF handle — cancelled on each new scroll event

// --- DOM Elements ---
const queryInput = document.getElementById('sql-query');
const runButton = document.getElementById('run-query');
const resetButton = document.getElementById('reset-query');
const historyBtn = document.getElementById('history-btn');
const historyListEl = document.getElementById('history-list');
const errorContainer = document.getElementById('error-container');
const loader = document.getElementById('loader');
const warningContainer = document.getElementById('warning-container');
const tableArea = document.querySelector('.table-area');
const headerContainer = document.querySelector('.header-container');
const headerTable = document.getElementById('header-table');
const tableContainer = document.querySelector('.table-container');
const virtualSpacer = document.getElementById('virtual-spacer');
const textContainer = document.getElementById('text-container');
const rawTextArea = document.getElementById('raw-text');
const table = document.getElementById('csv-table'); // This is now the body table
const controls = document.getElementById('controls');
const errorRuler = document.getElementById('error-ruler');
const slowLoadModal = document.getElementById('slow-load-modal');
const switchToTextBtn = document.getElementById('switch-to-text');
const slowLoadMessage = document.getElementById('slow-load-message');
const continueWaitingBtn = document.getElementById('continue-waiting');
const switchToPagedBtn = document.getElementById('switch-to-paged');
const profileBtn = document.getElementById('profile-btn');
const schemaPanel = document.getElementById('schema-panel');
const schemaPanelBody = document.getElementById('schema-panel-body');
const schemaCloseBtn = document.getElementById('schema-close-btn');
const statsPopover = document.getElementById('stats-popover');
const delimiterDisplay = document.getElementById('delimiter-display');
const gotoRowBtn = document.getElementById('goto-row-btn');
const gotoRowModal = document.getElementById('goto-row-modal');
const gotoRowInput = document.getElementById('goto-row-input');
const gotoRowOk = document.getElementById('goto-row-ok');
const gotoRowCancel = document.getElementById('goto-row-cancel');
const filterBtn = document.getElementById('filter-btn');
const filterRowContainer = document.getElementById('filter-row-container');
const findReplaceBtn = document.getElementById('find-replace-btn');
const findReplaceBar = document.getElementById('find-replace-bar');
const findInput = document.getElementById('find-input');
const findMatchCount = document.getElementById('find-match-count');
const findPrevBtn = document.getElementById('find-prev-btn');
const findNextBtn = document.getElementById('find-next-btn');
const replaceInput = document.getElementById('replace-input');
const replaceBtn = document.getElementById('replace-btn');
const replaceAllBtn = document.getElementById('replace-all-btn');
const findReplaceCloseBtn = document.getElementById('find-replace-close');
const dupesBtn = document.getElementById('dupes-btn');
const exportBtn = document.getElementById('export-btn');
const exportModal = document.getElementById('export-modal');
const exportModalCloseBtn = document.getElementById('export-modal-close');
const chartTip = document.getElementById('chart-tip');
const dupesBanner = document.getElementById('dupes-banner');
const rowCountBadge = document.getElementById('row-count-badge');
const rawViewBtn = document.getElementById('raw-view-btn');
const sheetTabsRow = document.getElementById('sheet-tabs-row');
const headersBtn = document.getElementById('headers-btn');
const chartBtn = document.getElementById('chart-btn');
const chartModal = document.getElementById('chart-modal');
const chartTypeSelect = document.getElementById('chart-type');
const chartXSelect = document.getElementById('chart-x');
const chartYSelect = document.getElementById('chart-y');
const chartArea = document.getElementById('chart-area');
const chartNote = document.getElementById('chart-note');

// --- Constants ---
const sqlKeywords = ['SELECT', 'FROM', 'WHERE', 'ORDER BY', 'GROUP BY', 'LIMIT', 'JOIN', 'ON', 'AS', 'DISTINCT', 'COUNT', 'SUM', 'AVG', 'MAX', 'MIN', 'LIKE', 'IN', 'AND', 'OR', 'NOT', 'NULL', 'IS', 'CASE', 'WHEN', 'THEN', 'ELSE', 'END'];
const SLOW_LOAD_TIMEOUT = 25000; // 25 seconds
const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const DELIMITER_LABELS = { ',': ',  CSV', '\t': '⇥  TSV', '|': '|  PSV', ';': ';  semicolon' };
const TYPE_BADGES = { integer: '#', float: '1.0', date: 'date', boolean: 'T/F', string: 'abc' };
const TYPE_TITLES = { integer: 'Integer', float: 'Float/Decimal', date: 'Date/Time', boolean: 'Boolean', string: 'String/Text' };

let slowLoadTimer;
let isRenderingInterrupted = false;
let currentText = "";

// =============================================================================
// COMMENT LINES — e.g. "# generated by …" rows that are not data
// =============================================================================

// Parsed row array -> comment lines just before it; key 'end' holds comments after the last row.
// Rows are shared, mutated-in-place arrays, so comments follow their row through sort and edits.
let rowComments = new Map();

/** The comment prefix from settings, or '' (off) when the host did not send one. */
function commentPrefixOf(config) {
    return config && typeof config.commentPrefix === 'string' ? config.commentPrefix : '';
}

/**
 * Remove lines starting with `prefix` (outside quoted fields) from the text.
 * Returns { text, comments } where comments maps the index of the parsed row
 * that follows each run of comment lines to those lines.
 */
function extractCommentLines(text, prefix) {
    const comments = new Map();
    // Fast exit keeps files without comments free of the extra pass.
    if (!prefix || !(text.startsWith(prefix) || text.includes('\n' + prefix) || text.includes('\r' + prefix))) {
        return { text, comments };
    }
    const kept = [];
    const lineBreak = /\r\n|\r|\n/g;
    let pos = 0, row = 0, inQuotes = false;
    while (pos < text.length) {
        lineBreak.lastIndex = pos;
        const m = lineBreak.exec(text);
        const eol = m ? m.index : text.length;
        const next = m ? eol + m[0].length : text.length;
        if (!inQuotes && text.startsWith(prefix, pos)) {
            if (!comments.has(row)) { comments.set(row, []); }
            comments.get(row).push(text.slice(pos, eol));
        } else {
            for (let q = text.indexOf('"', pos); q !== -1 && q < eol; q = text.indexOf('"', q + 1)) { inQuotes = !inQuotes; }
            kept.push(text.slice(pos, next));
            if (!inQuotes) { row++; }
        }
        pos = next;
    }
    return { text: kept.join(''), comments };
}

/** Number of comment lines currently held for the file. */
function commentLineCount() {
    let n = 0;
    rowComments.forEach(lines => { n += lines.length; });
    return n;
}

/** Hand a removed row's comments to the row that now follows it (or the end of the file). */
function carryComments(removedRow, nextRow) {
    const lines = rowComments.get(removedRow);
    if (!lines) { return; }
    rowComments.delete(removedRow);
    const key = nextRow || 'end';
    rowComments.set(key, lines.concat(rowComments.get(key) || []));
}

// =============================================================================
// DELIMITER AUTO-DETECTION
// =============================================================================

/**
 * Detect the delimiter by sampling up to the first 8 KB of text.
 * Counts occurrences of each candidate per line and picks the one
 * with the most consistent (lowest CV) non-zero per-line count.
 * Returns one of: ',' | '\t' | '|' | ';'
 */
function detectDelimiter(text, hintExtension, commentPrefix) {
    // Hard-wired extension hints
    if (hintExtension === 'tsv' || hintExtension === 'tab') { return '\t'; }
    if (hintExtension === 'psv') { return '|'; }

    const sample = text.slice(0, 8192);
    const lines = sample.split(/\r?\n/)
        .filter(l => l.length > 0 && !(commentPrefix && l.startsWith(commentPrefix))).slice(0, 20);
    if (lines.length === 0) { return ','; }

    const candidates = [',', '\t', '|', ';'];
    let bestDelim = ',';
    let bestScore = -1;

    for (const d of candidates) {
        const counts = lines.map(l => {
            let n = 0;
            let inQ = false;
            for (let i = 0; i < l.length; i++) {
                if (l[i] === '"') { inQ = !inQ; }
                else if (!inQ && l[i] === d) { n++; }
            }
            return n;
        });

        const nonZero = counts.filter(c => c > 0);
        if (nonZero.length === 0) { continue; }

        const mean = nonZero.reduce((a, b) => a + b, 0) / nonZero.length;
        if (mean < 1) { continue; }

        const variance = nonZero.reduce((acc, c) => acc + (c - mean) ** 2, 0) / nonZero.length;
        const cv = Math.sqrt(variance) / mean; // coefficient of variation — lower is more consistent

        // Score: high mean (many columns), low cv (consistent), and most lines have it
        const score = mean * (nonZero.length / lines.length) * (1 / (1 + cv));
        if (score > bestScore) {
            bestScore = score;
            bestDelim = d;
        }
    }

    return bestDelim;
}

// =============================================================================
// MULTI-CHARACTER & REGEX DELIMITERS
// =============================================================================
// The hot parser in parseCSV() is a single-character state machine — it is what
// keeps 500MB files responsive, so it must not grow a per-character branch for
// the rare multi-char/regex cases. Instead we do one O(n) pre-pass that rewrites
// every *unquoted* delimiter occurrence to a single sentinel control character,
// then hand the rewritten text to the untouched fast loop.

// Control characters that cannot legally appear unescaped in a text CSV field.
const DELIM_SENTINELS = ['\u0000', '\u0001', '\u0002', '\u0003', '\u0004', '\u0005', '\u0006', '\u0007', '\u0008'];

// Longest pattern we will accept. Bounds both the ReDoS surface and the UI.
const MAX_DELIMITER_LENGTH = 64;
const MAX_DELIMITER_NAME_LENGTH = 40;

/** Pick a sentinel that does not already occur in the text, or null if all are taken. */
function pickDelimiterSentinel(text) {
    for (const c of DELIM_SENTINELS) {
        if (text.indexOf(c) === -1) { return c; }
    }
    return null;
}

/**
 * Compile a user-supplied regex delimiter.
 * Returns { re } on success or { error } with a message safe to show in the UI.
 * A user-authored pattern runs against every byte of a file that may be 500MB,
 * so this rejects the two ways that goes wrong: a pattern that can match the
 * empty string (infinite loop) and nested quantifiers (catastrophic backtracking).
 */
function compileDelimiterRegex(pattern) {
    if (!pattern) { return { error: 'Pattern is empty.' }; }
    if (pattern.length > MAX_DELIMITER_LENGTH) {
        return { error: 'Pattern is too long (max ' + MAX_DELIMITER_LENGTH + ' characters).' };
    }
    // Nested quantifiers such as (a+)+ or [a-z]*+ are the classic ReDoS shape.
    if (/\([^)]*[+*][^)]*\)\s*[+*{]/.test(pattern) || /\[[^\]]*\][+*]\s*[+*]/.test(pattern)) {
        return { error: 'Nested quantifiers are not allowed — they can hang on large files.' };
    }
    let re;
    try {
        re = new RegExp(pattern, 'g');
    } catch (e) {
        return { error: 'Invalid regular expression: ' + e.message };
    }
    // A zero-width match would never advance the scan, so the parse would not terminate.
    if (new RegExp(pattern, 'g').test('')) { return { error: 'Pattern must not match an empty string.' }; }
    const probe = new RegExp(pattern, 'g').exec('abc');
    if (probe && probe[0] === '') { return { error: 'Pattern must not match an empty string.' }; }
    return { re };
}

/**
 * Rewrite every unquoted delimiter occurrence to `sentinel`.
 * Quote state is tracked incrementally so a delimiter inside "a,b" is left alone.
 * `matcher` is either { literal } or { re } (a global RegExp).
 */
function replaceDelimiterOutsideQuotes(text, matcher, sentinel) {
    const len = text.length;
    const parts = [];
    let copiedTo = 0;   // everything before this index is already pushed to `parts`
    let scan = 0;       // quote state has been computed up to this index
    let inQuotes = false;
    let pos = 0;

    const find = matcher.literal
        ? (from) => {
            const idx = text.indexOf(matcher.literal, from);
            return idx === -1 ? null : { index: idx, length: matcher.literal.length };
        }
        : (from) => {
            matcher.re.lastIndex = from;
            const m = matcher.re.exec(text);
            return m ? { index: m.index, length: m[0].length } : null;
        };

    while (pos < len) {
        const m = find(pos);
        if (!m) { break; }
        while (scan < m.index) {
            if (text.charCodeAt(scan) === 34) { inQuotes = !inQuotes; }
            scan++;
        }
        if (inQuotes) {
            // Inside a quoted field — skip past it without rewriting.
            pos = m.index + Math.max(1, m.length);
            continue;
        }
        // A match must never swallow a row boundary: a pattern like \s+ happily
        // matches the newline between two rows, which would fuse the whole file
        // into a single line. Clip the match at the first CR/LF it contains.
        let matchLen = m.length;
        if (matcher.re) {
            const matched = text.substr(m.index, m.length);
            const nl = matched.search(/[\r\n]/);
            if (nl === 0) {
                // The match *starts* at the newline — it is a row break, not a delimiter.
                pos = m.index + 1;
                continue;
            }
            if (nl > 0) { matchLen = nl; }
        }
        parts.push(text.slice(copiedTo, m.index), sentinel);
        copiedTo = m.index + matchLen;
        // Keep the quote cursor in step with the text we just consumed.
        while (scan < copiedTo) {
            if (text.charCodeAt(scan) === 34) { inQuotes = !inQuotes; }
            scan++;
        }
        pos = copiedTo;
    }
    parts.push(text.slice(copiedTo));
    return parts.join('');
}

/**
 * Normalize text for the fast parser.
 * Returns { text, delim } — unchanged for a single-character delimiter, or the
 * sentinel-rewritten text otherwise. Returns { error } if it cannot be done.
 */
function normalizeForFastParse(text, delim, isRegex) {
    if (!isRegex && delim.length === 1) { return { text: text, delim: delim }; }
    const sentinel = pickDelimiterSentinel(text);
    if (!sentinel) {
        return { error: 'This file already uses every available control character, so a multi-character delimiter cannot be applied to it.' };
    }
    let matcher;
    if (isRegex) {
        const compiled = compileDelimiterRegex(delim);
        if (compiled.error) { return { error: compiled.error }; }
        matcher = { re: compiled.re };
    } else {
        matcher = { literal: delim };
    }
    return { text: replaceDelimiterOutsideQuotes(text, matcher, sentinel), delim: sentinel };
}

/**
 * True when the current delimiter cannot be written back to disk unambiguously.
 * A regex describes a *set* of separators, so there is no single string to
 * re-join fields with — those files are opened read-only.
 */
function delimiterIsLossy() {
    return delimiterIsRegex;
}

function updateDelimiterBadge(delim) {
    if (!delimiterDisplay) { return; }
    let label;
    let title;
    if (delimiterIsRegex) {
        label = '/' + delim + '/';
        title = 'Regex delimiter: /' + delim + '/\nRegex mode is read-only — a pattern matches many separators, so edits cannot be written back.\nClick to change';
    } else if (delim.length > 1) {
        label = '"' + delim + '"';
        title = 'Custom delimiter: "' + delim + '"\nClick to change';
    } else {
        label = DELIMITER_LABELS[delim] || delim;
        title = 'Detected delimiter: ' + label + '\nClick to override';
    }
    delimiterDisplay.textContent = 'Delim: ' + label;
    // Converted files are always comma-separated text; there is no delimiter to choose.
    delimiterDisplay.classList.toggle('hidden', !!sourceFormat);
    delimiterDisplay.classList.toggle('delimiter-badge-custom', delimiterIsRegex || delim.length > 1);
    delimiterDisplay.title = title;
}

/**
 * Refresh the row/column count badge in the toolbar.
 * Shows "N rows × M cols" normally, or "X of Y rows (Z hidden) × M cols"
 * when a filter, query or dupes view has reduced the visible set.
 * Counts exclude the header row.
 */
function updateRowCountBadge() {
    if (!rowCountBadge) { return; }
    // The toolbar is hidden in chunked mode; the warning banner shows totals there.
    if (isChunkedMode) {
        rowCountBadge.classList.add('hidden');
        return;
    }
    if (!originalRawData || originalRawData.length === 0) {
        rowCountBadge.classList.add('hidden');
        return;
    }
    const totalDataRows = Math.max(0, originalRawData.length - 1);
    const shownDataRows = Math.max(0, currentDisplayData.length - 1);
    const cols = ((currentDisplayData[0] || originalRawData[0]) || []).length;
    let text;
    if (shownDataRows < totalDataRows) {
        const hidden = totalDataRows - shownDataRows;
        text = `${shownDataRows.toLocaleString()} of ${totalDataRows.toLocaleString()} rows (${hidden.toLocaleString()} hidden) × ${cols} cols`;
    } else {
        text = `${shownDataRows.toLocaleString()} rows × ${cols} cols`;
    }
    if (hiddenCols.size) { text += ` · ${hiddenCols.size} column${hiddenCols.size === 1 ? '' : 's'} hidden`; }
    const comments = commentLineCount();
    if (comments) { text += ` · ${comments.toLocaleString()} comment line${comments === 1 ? '' : 's'}`; }
    rowCountBadge.title = comments
        ? `Lines starting with "${commentPrefixOf(currentConfig)}" are comments: hidden from the grid and kept when you save.\nChange with the csvClearView.commentPrefix setting.`
        : '';
    rowCountBadge.textContent = text;
    rowCountBadge.classList.remove('hidden');
}

// Delimiter override dropdown
if (delimiterDisplay) {
    delimiterDisplay.addEventListener('click', (e) => {
        e.stopPropagation();
        showDelimiterPicker();
    });
}

/**
 * Position a popup under `anchorEl`, kept inside the viewport.
 * The delimiter badge sits at the right-hand end of the toolbar, so a popup
 * left-aligned to it runs off-screen in a narrow editor and gets clipped.
 * Flips above the anchor when there is more room there than below.
 */
function positionPopupUnder(popup, anchorEl) {
    const GAP = 4;
    const MARGIN = 8;
    const rect = anchorEl.getBoundingClientRect();

    // Measure only after the element is in the DOM and its width is settled.
    const width = popup.offsetWidth;
    const height = popup.offsetHeight;

    let left = rect.left;
    if (left + width > window.innerWidth - MARGIN) {
        left = Math.max(MARGIN, window.innerWidth - width - MARGIN);
    }
    left = Math.max(MARGIN, left);

    let top = rect.bottom + GAP;
    const spaceBelow = window.innerHeight - rect.bottom - GAP;
    if (height > spaceBelow && rect.top - GAP > spaceBelow) {
        top = Math.max(MARGIN, rect.top - height - GAP);
    }

    popup.style.left = left + 'px';
    popup.style.top = top + 'px';
}

/**
 * Switch the active delimiter and re-parse the file.
 * Regex delimiters force read-only mode: a pattern describes a set of possible
 * separators, so there is no single string to re-join edited fields with.
 */
function applyDelimiter(delim, isRegex) {
    detectedDelimiter = delim;
    delimiterIsRegex = !!isRegex;
    delimiterIsUserOverride = true;
    updateDelimiterBadge(delim);
    updateReadOnlyForDelimiter();
    showLoader();
    setTimeout(async () => {
        try {
            await updateContent(currentText, currentConfig);
        } finally {
            hideLoader();
        }
    }, 50);
}

/** Regex mode is inherently read-only; restore the source's own mode when leaving it. */
function updateReadOnlyForDelimiter() {
    isReadOnly = sourceIsReadOnly || delimiterIsLossy();
    if (rawViewBtn) { rawViewBtn.classList.toggle('hidden', isReadOnly); }
}

/** List saved delimiters with apply/delete actions. */
function showManageDelimitersDialog() {
    document.querySelectorAll('.delimiter-custom, .delimiter-manage').forEach(el => el.remove());

    const box = document.createElement('div');
    box.className = 'delimiter-picker delimiter-manage';

    const label = document.createElement('div');
    label.className = 'delimiter-custom-label';
    label.textContent = 'Saved delimiters';
    box.appendChild(label);

    const list = document.createElement('div');
    list.className = 'delimiter-manage-list';

    function renderRows() {
        list.textContent = '';
        if (!savedDelimiters.length) {
            const empty = document.createElement('div');
            empty.className = 'delimiter-custom-preview';
            empty.textContent = 'No saved delimiters yet. Name one in the Custom… dialog to save it.';
            list.appendChild(empty);
            return;
        }
        savedDelimiters.forEach(saved => {
            const row = document.createElement('div');
            row.className = 'delimiter-manage-row';

            const text = document.createElement('div');
            text.className = 'delimiter-manage-text';
            const nameEl = document.createElement('div');
            nameEl.className = 'delimiter-saved-name';
            nameEl.textContent = saved.name;
            const valueEl = document.createElement('div');
            valueEl.className = 'delimiter-saved-value';
            valueEl.textContent = saved.isRegex ? '/' + saved.value + '/  (regex, read-only)' : saved.value;
            text.appendChild(nameEl);
            text.appendChild(valueEl);

            const useBtn = document.createElement('button');
            useBtn.className = 'delimiter-manage-use';
            useBtn.textContent = 'Use';
            useBtn.title = 'Apply this delimiter to the current file';
            useBtn.addEventListener('click', () => {
                box.remove();
                applyDelimiter(saved.value, !!saved.isRegex);
            });

            const delBtn = document.createElement('button');
            delBtn.className = 'delimiter-manage-delete';
            delBtn.textContent = '\u00d7';
            delBtn.title = 'Delete "' + saved.name + '"';
            delBtn.setAttribute('aria-label', 'Delete ' + saved.name);
            delBtn.addEventListener('click', () => {
                // Optimistic removal; the host echoes the authoritative list back.
                savedDelimiters = savedDelimiters.filter(d => d.name !== saved.name);
                vscode.postMessage({ type: 'deleteDelimiter', name: saved.name });
                renderRows();
                positionPopupUnder(box, delimiterDisplay);
            });

            row.appendChild(text);
            row.appendChild(useBtn);
            row.appendChild(delBtn);
            list.appendChild(row);
        });
    }

    renderRows();
    box.appendChild(list);

    const hint = document.createElement('div');
    hint.className = 'delimiter-custom-preview';
    hint.textContent = 'Saved delimiters are stored in your VS Code settings and are available in every file.';
    box.appendChild(hint);

    document.body.appendChild(box);
    positionPopupUnder(box, delimiterDisplay);

    setTimeout(() => {
        document.addEventListener('click', function closeManage(ev) {
            if (!box.contains(ev.target)) {
                box.remove();
                document.removeEventListener('click', closeManage);
            }
        });
    }, 0);
}

/** Prompt for a multi-character or regex delimiter, with a live column-count preview. */
function showCustomDelimiterDialog() {
    document.querySelectorAll('.delimiter-custom').forEach(el => el.remove());

    const box = document.createElement('div');
    box.className = 'delimiter-picker delimiter-custom';

    const label = document.createElement('div');
    label.className = 'delimiter-custom-label';
    label.textContent = 'Custom delimiter';

    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'delimiter-custom-input';
    input.maxLength = MAX_DELIMITER_LENGTH;
    input.placeholder = 'e.g.  ||  or  ::';
    input.value = (detectedDelimiter.length > 1 || delimiterIsRegex) ? detectedDelimiter : '';

    const regexRow = document.createElement('label');
    regexRow.className = 'delimiter-custom-regex';
    const regexBox = document.createElement('input');
    regexBox.type = 'checkbox';
    regexBox.checked = delimiterIsRegex;
    regexRow.appendChild(regexBox);
    regexRow.appendChild(document.createTextNode(' Regular expression (read-only)'));

    const preview = document.createElement('div');
    preview.className = 'delimiter-custom-preview';

    // Optional name — filling it in saves the delimiter to the picker for reuse.
    const nameInput = document.createElement('input');
    nameInput.type = 'text';
    nameInput.className = 'delimiter-custom-input delimiter-custom-name';
    nameInput.maxLength = MAX_DELIMITER_NAME_LENGTH;
    nameInput.placeholder = 'Name (optional) — saves it to the list';

    const buttons = document.createElement('div');
    buttons.className = 'delimiter-custom-buttons';

    const apply = document.createElement('button');
    apply.className = 'delimiter-custom-apply';
    apply.textContent = 'Apply';

    let valid = false;
    function refreshPreview() {
        const pattern = input.value;
        if (!pattern) {
            preview.textContent = 'Enter one or more characters.';
            preview.classList.remove('delimiter-custom-error', 'delimiter-custom-warn');
            valid = false;
            apply.disabled = true;
            return;
        }
        if (regexBox.checked) {
            const compiled = compileDelimiterRegex(pattern);
            if (compiled.error) {
                preview.textContent = compiled.error;
                preview.classList.add('delimiter-custom-error');
                valid = false;
                apply.disabled = true;
                return;
            }
        }
        // Preview against the first 20 lines only — the file may be enormous.
        const sample = currentText.split(/\r?\n/).filter(l => l.length > 0).slice(0, 20).join('\n');
        const normalized = normalizeForFastParse(sample, pattern, regexBox.checked);
        if (normalized.error) {
            preview.textContent = normalized.error;
            preview.classList.add('delimiter-custom-error');
            valid = false;
            apply.disabled = true;
            return;
        }
        const counts = normalized.text.split('\n').map(l => l.split(normalized.delim).length);
        const max = counts.length ? Math.max.apply(null, counts) : 0;
        const min = counts.length ? Math.min.apply(null, counts) : 0;
        preview.classList.remove('delimiter-custom-error', 'delimiter-custom-warn');
        if (max <= 1) {
            preview.textContent = 'No match in the first ' + counts.length + ' lines — the file would stay one column.';
        } else if (min !== max) {
            // A ragged split is almost always the pattern being too greedy — the
            // classic case is \s+ on an aligned log, where spaces inside the last
            // field split it further. Say so before the user applies it.
            preview.textContent = 'Ragged split: ' + min + '–' + max + ' columns across the first '
                + counts.length + ' lines. The pattern may be matching inside a field'
                + (regexBox.checked ? ' — try a stricter one such as  {2,}  for aligned columns.' : '.');
            preview.classList.add('delimiter-custom-warn');
        } else {
            preview.textContent = max + ' columns detected in the first ' + counts.length + ' lines';
        }
        valid = true;
        apply.disabled = false;
    }

    function refreshApplyLabel() {
        apply.textContent = nameInput.value.trim() ? 'Save & apply' : 'Apply';
    }

    function commit() {
        if (!valid) { return; }
        const pattern = input.value;
        const isRegex = regexBox.checked;
        const name = nameInput.value.trim();
        box.remove();
        if (name) {
            // Persisting happens on the extension host; the picker refreshes when
            // it echoes the updated list back.
            vscode.postMessage({ type: 'saveDelimiter', name: name, value: pattern, isRegex: isRegex });
        }
        applyDelimiter(pattern, isRegex);
    }

    input.addEventListener('input', refreshPreview);
    regexBox.addEventListener('change', refreshPreview);
    nameInput.addEventListener('input', refreshApplyLabel);
    nameInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') { e.preventDefault(); commit(); }
        if (e.key === 'Escape') { e.preventDefault(); box.remove(); }
    });
    input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') { e.preventDefault(); commit(); }
        if (e.key === 'Escape') { e.preventDefault(); box.remove(); }
    });
    apply.addEventListener('click', commit);

    box.appendChild(label);
    box.appendChild(input);
    box.appendChild(regexRow);
    box.appendChild(preview);
    box.appendChild(nameInput);
    buttons.appendChild(apply);
    box.appendChild(buttons);

    document.body.appendChild(box);
    refreshPreview();
    refreshApplyLabel();
    // Position after the preview text is in place, so the measured height is real.
    positionPopupUnder(box, delimiterDisplay);
    input.focus();
    input.select();

    setTimeout(() => {
        document.addEventListener('click', function closeCustom(ev) {
            if (!box.contains(ev.target)) {
                box.remove();
                document.removeEventListener('click', closeCustom);
            }
        });
    }, 0);
}

function showDelimiterPicker() {
    // Remove any existing picker
    document.querySelectorAll('.delimiter-picker').forEach(el => el.remove());

    const picker = document.createElement('div');
    picker.className = 'delimiter-picker';

    const options = [
        { label: 'Auto-detect', value: 'auto' },
        { label: ', CSV', value: ',' },
        { label: '⇥ Tab (TSV)', value: '\t' },
        { label: '| Pipe (PSV)', value: '|' },
        { label: '; Semicolon', value: ';' },
    ];

    options.forEach(opt => {
        const item = document.createElement('div');
        item.className = 'delimiter-picker-item';
        if (!delimiterIsRegex && ((opt.value === detectedDelimiter) || (opt.value === 'auto' && detectedDelimiter === 'auto'))) {
            item.classList.add('delimiter-picker-active');
        }
        item.textContent = opt.label;
        item.addEventListener('click', () => {
            picker.remove();
            let newDelim;
            if (opt.value === 'auto') {
                newDelim = detectDelimiter(currentText, '', commentPrefixOf(currentConfig));
            } else {
                newDelim = opt.value;
            }
            applyDelimiter(newDelim, false);
        });
        picker.appendChild(item);
    });

    // Saved (named) delimiters
    if (savedDelimiters.length) {
        const sep = document.createElement('div');
        sep.className = 'delimiter-picker-heading';
        sep.textContent = 'Saved';
        picker.appendChild(sep);

        savedDelimiters.forEach(saved => {
            const item = document.createElement('div');
            item.className = 'delimiter-picker-item delimiter-picker-saved';
            if (saved.value === detectedDelimiter && !!saved.isRegex === delimiterIsRegex) {
                item.classList.add('delimiter-picker-active');
            }
            const nameEl = document.createElement('span');
            nameEl.className = 'delimiter-saved-name';
            nameEl.textContent = saved.name;
            const valueEl = document.createElement('span');
            valueEl.className = 'delimiter-saved-value';
            valueEl.textContent = saved.isRegex ? '/' + saved.value + '/' : saved.value;
            item.appendChild(nameEl);
            item.appendChild(valueEl);
            item.title = (saved.isRegex ? 'Regex: ' : 'Delimiter: ') + saved.value;
            item.addEventListener('click', () => {
                picker.remove();
                applyDelimiter(saved.value, !!saved.isRegex);
            });
            picker.appendChild(item);
        });
    }

    // Custom multi-character / regex delimiter
    const customItem = document.createElement('div');
    customItem.className = 'delimiter-picker-item delimiter-picker-action';
    if ((delimiterIsRegex || detectedDelimiter.length > 1)
        && !savedDelimiters.some(d => d.value === detectedDelimiter && !!d.isRegex === delimiterIsRegex)) {
        customItem.classList.add('delimiter-picker-active');
    }
    customItem.textContent = 'Custom…';
    customItem.addEventListener('click', () => {
        picker.remove();
        showCustomDelimiterDialog();
    });
    picker.appendChild(customItem);

    if (savedDelimiters.length) {
        const manageItem = document.createElement('div');
        manageItem.className = 'delimiter-picker-item delimiter-picker-action';
        manageItem.textContent = 'Manage saved…';
        manageItem.addEventListener('click', () => {
            picker.remove();
            showManageDelimitersDialog();
        });
        picker.appendChild(manageItem);
    }

    document.body.appendChild(picker);
    positionPopupUnder(picker, delimiterDisplay);

    // Close on outside click
    setTimeout(() => {
        document.addEventListener('click', function closePicker() {
            picker.remove();
            document.removeEventListener('click', closePicker);
        });
    }, 0);
}

// =============================================================================
// DATA TYPE INFERENCE
// =============================================================================

/**
 * Infer the data type of each column by scanning up to 1000 data rows.
 * Returns an array of type strings parallel to the header array.
 */
function inferColumnTypes(data) {
    if (data.length < 2) { return []; }
    const headers = data[0];
    const sampleRows = data.slice(1, Math.min(1001, data.length));
    const numCols = headers.length;
    const types = [];

    for (let c = 0; c < numCols; c++) {
        let isInt = true;
        let isFloat = true;
        let isDate = true;
        let isBool = true;
        let nonEmptyCount = 0;

        for (const row of sampleRows) {
            const raw = String(row[c] == null ? '' : row[c]).trim();
            if (raw === '' || raw === null || raw === undefined) { continue; }
            nonEmptyCount++;

            // Integer: optional sign, only digits
            if (isInt && !/^-?\d+$/.test(raw)) { isInt = false; }
            // Float: optional sign, digits, at most one dot
            if (isFloat && !/^-?\d*\.?\d+([eE][+-]?\d+)?$/.test(raw)) { isFloat = false; }
            // Boolean
            if (isBool && !/^(true|false|yes|no|1|0|y|n)$/i.test(raw)) { isBool = false; }
            // Date: require a recognisable date pattern first, then native parse + year sanity check.
            // This prevents plain numbers and booleans from being mis-classified as dates.
            if (isDate) {
                const DATE_PATTERN = /^\d{4}[-/]\d{1,2}[-/]\d{1,2}([ T]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$|^\d{1,2}[-/]\d{1,2}[-/]\d{2,4}$/;
                if (!DATE_PATTERN.test(raw)) {
                    isDate = false;
                } else {
                    const d = new Date(raw);
                    if (isNaN(d.getTime()) || d.getFullYear() < 1900 || d.getFullYear() > 2100) {
                        isDate = false;
                    }
                }
            }
        }

        if (nonEmptyCount === 0) {
            types.push('string');
        } else if (isBool && nonEmptyCount > 0) {
            types.push('boolean');
        } else if (isInt) {
            types.push('integer');
        } else if (isFloat) {
            types.push('float');
        } else if (isDate) {
            types.push('date');
        } else {
            types.push('string');
        }
    }

    return types;
}

// =============================================================================
// COLUMN STATISTICS
// =============================================================================

/**
 * Compute detailed statistics for a single column (0-based colIndex in data).
 * data[0] is header row; data[1..] are data rows.
 */
function computeColStats(data, colIndex) {
    if (data.length < 2) { return null; }
    const type = columnTypes[colIndex] || 'string';
    const values = [];
    const freqMap = Object.create(null);
    let nullCount = 0;

    for (let i = 1; i < data.length; i++) {
        const raw = (data[i][colIndex] || '').trim();
        if (raw === '') {
            nullCount++;
        } else {
            values.push(raw);
            freqMap[raw] = (freqMap[raw] || 0) + 1;
        }
    }

    const total = data.length - 1;
    const nonNull = values.length;
    const distinct = Object.keys(freqMap).length;

    // Top-5 most frequent values
    const topValues = Object.entries(freqMap)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 5)
        .map(([val, cnt]) => ({ val, cnt }));

    const stats = { type, total, nonNull, nullCount, distinct, topValues };

    if (type === 'integer' || type === 'float') {
        const nums = values.map(v => parseFloat(v)).filter(n => !isNaN(n));
        if (nums.length > 0) {
            nums.sort((a, b) => a - b);
            stats.min = nums[0];
            stats.max = nums[nums.length - 1];
            stats.mean = nums.reduce((a, b) => a + b, 0) / nums.length;
            stats.median = median(nums);
            stats.p25 = percentile(nums, 0.25);
            stats.p75 = percentile(nums, 0.75);
            const variance = nums.reduce((acc, n) => acc + (n - stats.mean) ** 2, 0) / nums.length;
            stats.stddev = Math.sqrt(variance);

            const NUM_BUCKETS = 10;
            if (stats.max > stats.min) {
                const bucketSize = (stats.max - stats.min) / NUM_BUCKETS;
                const buckets = Array.from({ length: NUM_BUCKETS }, (_, i) => ({
                    min: stats.min + i * bucketSize,
                    max: stats.min + (i + 1) * bucketSize,
                    count: 0
                }));
                for (const n of nums) {
                    let bi = Math.floor((n - stats.min) / bucketSize);
                    if (bi >= NUM_BUCKETS) { bi = NUM_BUCKETS - 1; }
                    buckets[bi].count++;
                }
                stats.histogram = buckets;
            } else {
                stats.histogram = [{ min: stats.min, max: stats.max, count: nums.length }];
            }
        }
    } else if (type === 'date') {
        const dates = values.map(v => new Date(v)).filter(d => !isNaN(d.getTime()));
        if (dates.length > 0) {
            dates.sort((a, b) => a - b);
            stats.minDate = dates[0].toLocaleDateString();
            stats.maxDate = dates[dates.length - 1].toLocaleDateString();
        }
    } else if (type === 'string') {
        // A loop, not Math.min(...lens): spreading ~150k+ values overflows the call stack.
        if (values.length > 0) {
            let minLen = Infinity, maxLen = 0, totalLen = 0;
            for (const v of values) {
                if (v.length < minLen) minLen = v.length;
                if (v.length > maxLen) maxLen = v.length;
                totalLen += v.length;
            }
            stats.minLen = minLen;
            stats.maxLen = maxLen;
            stats.avgLen = (totalLen / values.length).toFixed(1);
        }
    }

    return stats;
}

function median(sorted) {
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 !== 0 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function percentile(sorted, p) {
    const idx = p * (sorted.length - 1);
    const lo = Math.floor(idx);
    const hi = Math.ceil(idx);
    return lo === hi ? sorted[lo] : sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo);
}

function fmtNum(n, decimals = 2) {
    if (n === undefined || n === null) { return '—'; }
    if (Number.isInteger(n)) { return n.toLocaleString(); }
    return n.toLocaleString(undefined, { minimumFractionDigits: 0, maximumFractionDigits: decimals });
}

// =============================================================================
// STATS POPOVER
// =============================================================================

function showStatsPopover(colIndex, thElement) {
    if (!statsPopover) { return; }

    if (activePopoverCol === colIndex) {
        hideStatsPopover();
        return;
    }

    activePopoverCol = colIndex;
    const stats = computeColStats(currentDisplayData, colIndex);
    if (!stats) { return; }

    const colName = currentDisplayData[0] ? currentDisplayData[0][colIndex] : `Col ${colIndex}`;
    const type = columnTypes[colIndex] || 'string';
    const badge = TYPE_BADGES[type] || 'abc';
    const typeLabel = TYPE_TITLES[type] || 'String';

    let html = `
        <div class="sp-header">
            <span class="sp-colname">${escapeHtml(colName)}</span>
            <span class="sp-type-badge sp-type-${escapeHtml(type)}">${escapeHtml(badge)}</span>
            <span class="sp-close" id="sp-close-btn">✕</span>
        </div>
        <div class="sp-type-label">${escapeHtml(typeLabel)}</div>
        <table class="sp-table">
            <tr><td class="sp-label">Total rows</td><td class="sp-val">${stats.total.toLocaleString()}</td></tr>
            <tr><td class="sp-label">Non-empty</td><td class="sp-val">${stats.nonNull.toLocaleString()}</td></tr>
            <tr><td class="sp-label">Empty / null</td><td class="sp-val">${stats.nullCount.toLocaleString()} <span class="sp-pct">(${stats.total > 0 ? ((stats.nullCount / stats.total) * 100).toFixed(1) : 0}%)</span></td></tr>
            <tr><td class="sp-label">Distinct</td><td class="sp-val">${stats.distinct.toLocaleString()}</td></tr>
    `;

    if (type === 'integer' || type === 'float') {
        html += `
            <tr><td class="sp-label">Min</td><td class="sp-val">${fmtNum(stats.min)}</td></tr>
            <tr><td class="sp-label">Max</td><td class="sp-val">${fmtNum(stats.max)}</td></tr>
            <tr><td class="sp-label">Mean</td><td class="sp-val">${fmtNum(stats.mean)}</td></tr>
            <tr><td class="sp-label">Median</td><td class="sp-val">${fmtNum(stats.median)}</td></tr>
            <tr><td class="sp-label">Std Dev</td><td class="sp-val">${fmtNum(stats.stddev)}</td></tr>
            <tr><td class="sp-label">P25 / P75</td><td class="sp-val">${fmtNum(stats.p25)} / ${fmtNum(stats.p75)}</td></tr>
        `;
    } else if (type === 'date') {
        html += `
            <tr><td class="sp-label">Earliest</td><td class="sp-val">${escapeHtml(stats.minDate || '—')}</td></tr>
            <tr><td class="sp-label">Latest</td><td class="sp-val">${escapeHtml(stats.maxDate || '—')}</td></tr>
        `;
    } else if (type === 'string') {
        html += `
            <tr><td class="sp-label">Min length</td><td class="sp-val">${stats.minLen !== undefined ? stats.minLen : '—'}</td></tr>
            <tr><td class="sp-label">Max length</td><td class="sp-val">${stats.maxLen !== undefined ? stats.maxLen : '—'}</td></tr>
            <tr><td class="sp-label">Avg length</td><td class="sp-val">${stats.avgLen !== undefined ? stats.avgLen : '—'}</td></tr>
        `;
    }

    html += `</table>`;

    if ((type === 'integer' || type === 'float') && stats.histogram && stats.histogram.length > 0) {
        const maxCount = Math.max(...stats.histogram.map(b => b.count));
        const chartW = 258;
        const chartH = 52;
        const gap = 1;
        const barW = Math.floor((chartW - gap * (stats.histogram.length - 1)) / stats.histogram.length);
        let bars = '';
        stats.histogram.forEach((bucket, i) => {
            const barH = maxCount > 0 ? Math.max(2, Math.round((bucket.count / maxCount) * chartH)) : 0;
            const x = i * (barW + gap);
            const y = chartH - barH;
            const title = `${fmtNum(bucket.min)}–${fmtNum(bucket.max)}: ${bucket.count}`;
            bars += `<rect x="${x}" y="${y}" width="${barW}" height="${barH}" fill="var(--vscode-progressBar-background,#0078d4)" rx="1" opacity="0.85" data-tip="${escapeHtml(title)}"></rect>`;
        });
        html += `
            <div class="sp-section-title">Distribution</div>
            <div class="sp-chart-wrap">
                <svg width="${chartW}" height="${chartH}" class="sp-chart" xmlns="http://www.w3.org/2000/svg">${bars}</svg>
                <div class="sp-chart-labels">
                    <span>${fmtNum(stats.min, 2)}</span>
                    <span>${fmtNum(stats.max, 2)}</span>
                </div>
            </div>`;
    }

    if (stats.topValues && stats.topValues.length > 0) {
        html += `<div class="sp-section-title">Top Values</div>`;
        const maxCnt = stats.topValues[0].cnt;
        stats.topValues.forEach(({ val, cnt }) => {
            const barPct = maxCnt > 0 ? (cnt / maxCnt) * 100 : 0;
            html += `
                <div class="sp-top-row">
                    <span class="sp-top-val" title="${escapeHtml(val)}">${escapeHtml(val.length > 20 ? val.slice(0, 20) + '…' : val)}</span>
                    <div class="sp-bar-wrap"><div class="sp-bar" style="width:${barPct.toFixed(1)}%"></div></div>
                    <span class="sp-top-cnt">${cnt}</span>
                </div>
            `;
        });
    }

    statsPopover.innerHTML = html;
    statsPopover.classList.remove('hidden');

    // Position: below the th element, clamped to viewport
    const thRect = thElement.getBoundingClientRect();
    const popWidth = 280;
    let left = thRect.left;
    if (left + popWidth > window.innerWidth - 10) {
        left = window.innerWidth - popWidth - 10;
    }
    statsPopover.style.left = left + 'px';
    statsPopover.style.top = (thRect.bottom + 4) + 'px';

    document.getElementById('sp-close-btn').addEventListener('click', (e) => {
        e.stopPropagation();
        hideStatsPopover();
    });
}

function hideStatsPopover() {
    if (statsPopover) { statsPopover.classList.add('hidden'); }
    activePopoverCol = -1;
}

// Close popover on outside click
document.addEventListener('click', (e) => {
    if (statsPopover && !statsPopover.classList.contains('hidden')) {
        if (!statsPopover.contains(e.target) && !e.target.closest('.col-stats-trigger')) {
            hideStatsPopover();
        }
    }
});

// Instant custom tooltip for histogram bars (replaces slow native <title> delay)
document.addEventListener('mousemove', (e) => {
    const bar = e.target.closest('rect[data-tip]');
    if (!bar || !chartTip) { return; }
    chartTip.textContent = bar.dataset.tip;
    chartTip.classList.remove('hidden');
    const x = Math.min(e.clientX + 12, window.innerWidth - chartTip.offsetWidth - 8);
    const y = e.clientY - chartTip.offsetHeight - 8;
    chartTip.style.left = x + 'px';
    chartTip.style.top = (y < 4 ? e.clientY + 16 : y) + 'px';
});
document.addEventListener('mouseleave', (e) => {
    if (e.target.closest && e.target.closest('rect[data-tip]') && chartTip) {
        chartTip.classList.add('hidden');
    }
}, true);
document.addEventListener('mouseout', (e) => {
    if (e.target.matches && e.target.matches('rect[data-tip]') && chartTip) {
        chartTip.classList.add('hidden');
    }
});

// =============================================================================
// SCHEMA SUMMARY PANEL
// =============================================================================

if (profileBtn) {
    profileBtn.addEventListener('click', () => {
        if (!schemaPanel) { return; }
        if (schemaPanel.classList.contains('hidden')) {
            buildSchemaPanel();
            schemaPanel.classList.remove('hidden');
            profileBtn.classList.add('profile-btn-active');
        } else {
            schemaPanel.classList.add('hidden');
            profileBtn.classList.remove('profile-btn-active');
        }
    });
}

if (schemaCloseBtn) {
    schemaCloseBtn.addEventListener('click', () => {
        if (schemaPanel) { schemaPanel.classList.add('hidden'); }
        if (profileBtn) { profileBtn.classList.remove('profile-btn-active'); }
    });
}

function buildSchemaPanel() {
    if (!schemaPanelBody || !currentDisplayData || currentDisplayData.length < 2) { return; }
    const headers = currentDisplayData[0];
    const numRows = currentDisplayData.length - 1;

    let html = `
        <table class="schema-table">
            <thead>
                <tr>
                    <th>#</th>
                    <th>Column</th>
                    <th>Type</th>
                    <th>Non-empty</th>
                    <th>Null %</th>
                    <th>Distinct</th>
                    <th>Min / Max</th>
                </tr>
            </thead>
            <tbody>
    `;

    headers.forEach((colName, colIndex) => {
        const type = columnTypes[colIndex] || 'string';
        const badge = TYPE_BADGES[type] || 'abc';
        const stats = computeColStats(currentDisplayData, colIndex);
        const nullPct = stats && numRows > 0 ? ((stats.nullCount / numRows) * 100).toFixed(1) : '0.0';
        const nullBarWidth = stats ? Math.min(100, parseFloat(nullPct)) : 0;
        let minMax = '—';
        if (stats) {
            if (type === 'integer' || type === 'float') {
                minMax = `${fmtNum(stats.min)} / ${fmtNum(stats.max)}`;
            } else if (type === 'date') {
                minMax = `${stats.minDate || '—'} / ${stats.maxDate || '—'}`;
            } else if (type === 'string' && stats.minLen !== undefined) {
                minMax = `len ${stats.minLen}–${stats.maxLen}`;
            }
        }

        html += `
            <tr class="schema-row" data-col="${colIndex}" title="Click to view column stats">
                <td class="schema-idx">${colIndex + 1}</td>
                <td class="schema-name">${escapeHtml(colName)}</td>
                <td class="schema-type"><span class="type-badge type-${escapeHtml(type)}">${escapeHtml(badge)}</span></td>
                <td class="schema-nonnull">${stats ? stats.nonNull.toLocaleString() : '—'}</td>
                <td class="schema-null-pct">
                    <div class="null-bar-wrap">
                        <div class="null-bar" style="width:${nullBarWidth}%"></div>
                    </div>
                    <span class="null-pct-label">${nullPct}%</span>
                </td>
                <td class="schema-distinct">${stats ? stats.distinct.toLocaleString() : '—'}</td>
                <td class="schema-minmax">${escapeHtml(minMax)}</td>
            </tr>
        `;
    });

    html += `</tbody></table>`;
    schemaPanelBody.innerHTML = html;

    // Click on a schema row: inline histogram for numeric columns, stats popover for others
    schemaPanelBody.querySelectorAll('.schema-row').forEach(row => {
        row.addEventListener('click', () => {
            const colIndex = parseInt(row.dataset.col, 10);
            const type = columnTypes[colIndex] || 'string';
            if (type === 'integer' || type === 'float') {
                const stats = computeColStats(currentDisplayData, colIndex);
                if (stats) { toggleSchemaHistogram(row, colIndex, stats); }
            } else {
                const ths = headerTable ? headerTable.querySelectorAll('th') : [];
                const th = ths[colIndex];
                if (th) { showStatsPopover(colIndex, th); }
            }
        });
    });
}

function toggleSchemaHistogram(row, colIndex, stats) {
    const next = row.nextElementSibling;
    if (next && next.classList.contains('schema-hist-row')) {
        next.remove();
        row.classList.remove('schema-row-expanded');
        return;
    }
    // Close any other open histogram
    schemaPanelBody.querySelectorAll('.schema-hist-row').forEach(r => r.remove());
    schemaPanelBody.querySelectorAll('.schema-row-expanded').forEach(r => r.classList.remove('schema-row-expanded'));

    if (!stats.histogram || stats.histogram.length === 0) { return; }

    const maxCount = Math.max(...stats.histogram.map(b => b.count));
    const VB_W = 400, VB_H = 48;
    const gap = 2;
    const barW = Math.floor((VB_W - gap * (stats.histogram.length - 1)) / stats.histogram.length);
    let bars = '';
    stats.histogram.forEach((bucket, i) => {
        const barH = maxCount > 0 ? Math.max(2, Math.round((bucket.count / maxCount) * VB_H)) : 0;
        const x = i * (barW + gap);
        const y = VB_H - barH;
        const label = `${fmtNum(bucket.min, 2)}–${fmtNum(bucket.max, 2)}: ${bucket.count}`;
        bars += `<rect x="${x}" y="${y}" width="${barW}" height="${barH}" fill="var(--vscode-progressBar-background,#0078d4)" rx="1" opacity="0.85" data-tip="${escapeHtml(label)}"></rect>`;
    });

    const histRow = document.createElement('tr');
    histRow.className = 'schema-hist-row';
    histRow.innerHTML = `
        <td colspan="7" class="schema-hist-cell">
            <svg viewBox="0 0 ${VB_W} ${VB_H}" width="100%" height="${VB_H}" class="sp-chart" xmlns="http://www.w3.org/2000/svg">${bars}</svg>
            <div class="sp-chart-labels">
                <span>${fmtNum(stats.min, 2)}</span>
                <span>${fmtNum(stats.max, 2)}</span>
            </div>
        </td>`;
    row.after(histRow);
    row.classList.add('schema-row-expanded');
}

// =============================================================================
// COLUMN SORTING
// =============================================================================

function applySortToData(data, colIndex, dir) {
    if (data.length < 2 || dir === 'none') { return data; }
    const header = data[0];
    const rows = data.slice(1);
    const type = columnTypes[colIndex] || 'string';

    rows.sort((a, b) => {
        const av = (a[colIndex] || '').trim();
        const bv = (b[colIndex] || '').trim();

        // Empty values always sort last
        if (av === '' && bv === '') { return 0; }
        if (av === '') { return 1; }
        if (bv === '') { return -1; }

        let cmp = 0;
        if (type === 'integer' || type === 'float') {
            cmp = parseFloat(av) - parseFloat(bv);
        } else if (type === 'date') {
            cmp = new Date(av) - new Date(bv);
        } else {
            cmp = av.localeCompare(bv, undefined, { sensitivity: 'base' });
        }

        return dir === 'asc' ? cmp : -cmp;
    });

    return [header, ...rows];
}

function cycleSortDir(colIndex) {
    if (sortState.col !== colIndex) {
        sortState.col = colIndex;
        sortState.dir = 'asc';
    } else {
        if (sortState.dir === 'asc') { sortState.dir = 'desc'; }
        else if (sortState.dir === 'desc') { sortState.dir = 'none'; sortState.col = -1; }
        else { sortState.dir = 'asc'; sortState.col = colIndex; }
    }
}

function updateSortIndicators() {
    if (!headerTable) { return; }
    const ths = headerTable.querySelectorAll('th');
    ths.forEach((th, i) => {
        const indicator = th.querySelector('.sort-indicator');
        if (indicator) {
            if (i === sortState.col) {
                indicator.textContent = sortState.dir === 'asc' ? ' ▲' : ' ▼';
            } else {
                indicator.textContent = '';
            }
        }
    });
}

// =============================================================================
// COLUMN FREEZE/PIN
// =============================================================================

// Context menu for freeze
let contextMenu = null;

/** Show a context menu at the cursor. items: [{ label, action, danger? }] */
function openContextMenu(e, items) {
    if (contextMenu) { contextMenu.remove(); contextMenu = null; }
    const menu = document.createElement('div');
    menu.className = 'context-menu';
    items.forEach(({ label, action, danger }) => {
        const item = document.createElement('div');
        item.className = 'context-menu-item' + (danger ? ' context-menu-item-danger' : '');
        item.textContent = label;
        item.addEventListener('click', () => {
            menu.remove();
            contextMenu = null;
            action();
        });
        menu.appendChild(item);
    });
    document.body.appendChild(menu);
    menu.style.left = Math.max(0, Math.min(e.clientX, window.innerWidth - menu.offsetWidth)) + 'px';
    menu.style.top = Math.max(0, Math.min(e.clientY, window.innerHeight - menu.offsetHeight)) + 'px';
    contextMenu = menu;

    // Close on outside click
    setTimeout(() => {
        document.addEventListener('click', function closeMenu() {
            // Only close this menu: a menu item may have just opened a submenu.
            menu.remove();
            if (contextMenu === menu) { contextMenu = null; }
            document.removeEventListener('click', closeMenu);
        });
    }, 0);
}

/** Right-click on a column header: freeze pane, plus column editing when allowed. */
function showColumnContextMenu(colIndex, e) {
    // "Freeze pane here" means freeze all columns 0..colIndex as a contiguous pane.
    const currentFreezeAt = frozenCols.size > 0 ? Math.max(...frozenCols) : -1;
    const isPaneFrozenHere = currentFreezeAt === colIndex;
    const items = [{
        label: isPaneFrozenHere ? 'Unfreeze pane' : 'Freeze pane here',
        action: () => {
            frozenCols.clear();
            if (!isPaneFrozenHere) {
                // A frozen pane shows every column in it, so hidden ones come back.
                for (let i = 0; i <= colIndex; i++) { frozenCols.add(i); hiddenCols.delete(i); }
            }
            renderTable(currentDisplayData, []);
        }
    }];
    if (frozenCols.size > 0) {
        items.push({ label: 'Unfreeze all', danger: true, action: () => { frozenCols.clear(); renderTable(currentDisplayData, []); } });
    }
    const isLineNumberCol = dupesOnlyMode && colIndex === 0;
    if (!frozenCols.has(colIndex) && !isLineNumberCol && columnWidths.length - hiddenCols.size > 1) {
        items.push({ label: 'Hide column', action: () => { hiddenCols.add(colIndex); renderTable(currentDisplayData, []); } });
    }
    if (hiddenCols.size > 0) {
        items.push({ label: `Show ${hiddenCols.size} hidden column${hiddenCols.size === 1 ? '' : 's'}`, action: () => { hiddenCols.clear(); renderTable(currentDisplayData, []); } });
    }
    if (canExpandJson(colIndex)) {
        items.push({ label: 'Expand JSON column', action: () => {
            const result = expandJsonColumn(colIndex);
            if (typeof result === 'string') { notify(result); }
        } });
    }
    if (canEditStructure()) {
        const colCount = originalRawData[0].length;
        if (hasHeaders) {
            items.push({ label: 'Rename column…', action: () => {
                askHost('Rename column', originalRawData[0][colIndex] || '', name => renameColumn(colIndex, name));
            } });
        }
        items.push({ label: 'Insert column left', action: () => insertColumn(colIndex) });
        items.push({ label: 'Insert column right', action: () => insertColumn(colIndex + 1) });
        items.push({ label: 'Clean column…', action: () => showCleanColumnMenu(colIndex, e) });
        if (colIndex > 0) { items.push({ label: 'Move column left', action: () => swapColumns(colIndex, colIndex - 1) }); }
        if (colIndex < colCount - 1) { items.push({ label: 'Move column right', action: () => swapColumns(colIndex, colIndex + 1) }); }
        if (colCount > 1) { items.push({ label: 'Delete column', action: () => deleteColumn(colIndex) }); }
    }
    openContextMenu(e, items);
}

// =============================================================================
// STRUCTURAL EDITING — rows and columns
// Every change mutates originalRawData, then sends the whole file as one edit
// with reload: true. The host records it for undo and reloads the view, which
// clears sort/filters — needed anyway, since column indices shift.
// =============================================================================

function canEditStructure() {
    return !isChunkedMode && !isReadOnly && !isShowingQueryResult() && !dupesOnlyMode
        && originalRawData.length > 0;
}

function commitStructuralEdit() {
    if (delimiterIsLossy()) { return; }
    clearTimeout(saveTimeout); // a pending cell edit is already in originalRawData; send it with this one
    const rows = hasHeaders ? originalRawData : originalRawData.slice(1);
    vscode.postMessage({ type: 'edit', text: dataToCSV(rows, detectedDelimiter, true), reload: true });
}

/** Pad ragged rows so a column index exists in every row before splicing at it. */
function padRows(width) {
    originalRawData.forEach(row => { while (row.length < width) { row.push(''); } });
}

function uniqueColumnName() {
    const taken = new Set(originalRawData[0]);
    let n = 1;
    while (taken.has(`New Column ${n}`)) { n++; }
    return `New Column ${n}`;
}

function insertColumn(at) {
    padRows(at);
    const name = uniqueColumnName();
    originalRawData.forEach((row, i) => row.splice(at, 0, i === 0 ? name : ''));
    commitStructuralEdit();
}

function deleteColumn(col) {
    originalRawData.forEach(row => row.splice(col, 1));
    commitStructuralEdit();
}

function swapColumns(a, b) {
    padRows(Math.max(a, b) + 1);
    originalRawData.forEach(row => { [row[a], row[b]] = [row[b], row[a]]; });
    commitStructuralEdit();
}

function renameColumn(col, name) {
    if (!canEditStructure() || !hasHeaders || typeof name !== 'string' || !originalRawData[0]) { return; }
    if (originalRawData[0][col] === name) { return; }
    padRows(col + 1);
    originalRawData[0][col] = name;
    commitStructuralEdit();
}

/** Index in originalRawData of the row shown at currentDisplayData[displayIdx] (rows are shared arrays). */
function sourceRowIndex(displayIdx) {
    const row = currentDisplayData[displayIdx];
    return row ? originalRawData.indexOf(row) : -1;
}

function insertRow(at) {
    originalRawData.splice(at, 0, new Array(originalRawData[0].length).fill(''));
    commitStructuralEdit();
}

function deleteRow(at) {
    carryComments(originalRawData[at], originalRawData[at + 1]);
    originalRawData.splice(at, 1);
    commitStructuralEdit();
}

// --- Prompts: webviews can't use window.prompt, so the host shows an input box ---
const pendingPrompts = new Map(); // id -> callback(value)
let promptSeq = 0;
function askHost(prompt, value, callback) {
    const id = ++promptSeq;
    pendingPrompts.set(id, callback);
    vscode.postMessage({ type: 'prompt', id, prompt, value });
}

function handlePromptResult(message) {
    if (!Number.isSafeInteger(message.id)) { return; }
    const callback = pendingPrompts.get(message.id);
    pendingPrompts.delete(message.id);
    if (typeof callback === 'function' && typeof message.value === 'string') {
        callback(message.value);
    }
}

function notify(message) {
    vscode.postMessage({ type: 'notify', message });
}

// =============================================================================
// CLEANING — whole-column operations; each is one undo step
// =============================================================================

/** Replace every data cell in a column with fn(cell). Returns how many cells changed. */
function mapColumn(col, fn) {
    let changed = 0;
    for (let i = 1; i < originalRawData.length; i++) {
        const row = originalRawData[i];
        const before = row[col] == null ? '' : row[col];
        const after = fn(before);
        if (after !== before) {
            while (row.length < col) { row.push(''); }
            row[col] = after;
            changed++;
        }
    }
    if (changed) { commitStructuralEdit(); }
    return changed;
}

/** Keep the header plus data rows where keep(row) is true, in place. Returns how many were removed. */
function filterDataRows(keep) {
    let w = 1;
    const dropped = [];
    for (let i = 1; i < originalRawData.length; i++) {
        const row = originalRawData[i];
        if (!keep(row)) { dropped.push(row); continue; }
        while (dropped.length) { carryComments(dropped.pop(), row); } // pop keeps the file order of the lines
        originalRawData[w++] = row;
    }
    while (dropped.length) { carryComments(dropped.pop(), null); }
    const removed = originalRawData.length - w;
    originalRawData.length = w;
    if (removed) { commitStructuralEdit(); }
    return removed;
}

const isBlank = v => v == null || v.trim() === '';

function toTitleCase(s) {
    return s.toLowerCase().replace(/(^|\s)(\S)/g, (_, space, ch) => space + ch.toUpperCase());
}

function deleteRowsWhereEmpty(col) {
    return filterDataRows(row => !isBlank(row[col]));
}

/** Remove repeated rows, keeping the first of each. */
function removeDuplicateRows() {
    const seen = new Set();
    return filterDataRows(row => {
        const key = row.join('\x00');
        if (seen.has(key)) { return false; }
        seen.add(key);
        return true;
    });
}

const MAX_SPLIT_COLUMNS = 50;

/** Split a column on a fixed string into "Name 1", "Name 2", …; short rows get blanks. Returns new column count, or an error string. */
function splitColumn(col, delim) {
    if (!delim) { return 'Enter the text to split on.'; }
    let width = 1;
    for (let i = 1; i < originalRawData.length; i++) {
        const v = originalRawData[i][col];
        if (v) { width = Math.max(width, v.split(delim).length); }
    }
    if (width < 2) { return `No cell in this column contains "${delim}".`; }
    if (width > MAX_SPLIT_COLUMNS) { return `That would create ${width} columns (limit ${MAX_SPLIT_COLUMNS}).`; }
    padRows(col + 1);
    const name = originalRawData[0][col] || `Column ${col + 1}`;
    originalRawData.forEach((row, i) => {
        const parts = i === 0
            ? Array.from({ length: width }, (_, k) => `${name} ${k + 1}`)
            : (row[col] || '').split(delim);
        while (parts.length < width) { parts.push(''); }
        row.splice(col, 1, ...parts);
    });
    commitStructuralEdit();
    return width;
}

/** True when a column can be expanded: the view is the file's own rows and some cell looks like a JSON object. */
function canExpandJson(col) {
    if (isChunkedMode || isShowingQueryResult() || dupesOnlyMode) { return false; }
    const end = Math.min(originalRawData.length, 201);
    for (let i = 1; i < end; i++) {
        const v = originalRawData[i][col];
        if (v && v.trimStart().startsWith('{')) { return true; }
    }
    return false;
}

/**
 * Unnest one level of a column of JSON objects: one "name.key" column per key, in
 * first-seen order, inserted after it. The original column stays, so cells that are
 * not objects lose nothing; nested values stay JSON and can be expanded again.
 * Read-only sources (JSONL, Parquet) change in the view only and are never saved.
 * Returns the number of columns added, or an error string.
 */
function expandJsonColumn(col) {
    const objects = new Array(originalRawData.length);
    const keys = [];
    const seen = new Set();
    for (let i = 1; i < originalRawData.length; i++) {
        const v = originalRawData[i][col];
        if (!v || !v.trimStart().startsWith('{')) { continue; }
        let o;
        try { o = JSON.parse(v); } catch { continue; }
        if (!o || typeof o !== 'object' || Array.isArray(o)) { continue; }
        objects[i] = o;
        for (const k of Object.keys(o)) {
            if (!seen.has(k)) { seen.add(k); keys.push(k); }
        }
    }
    if (keys.length === 0) { return 'No cell in this column holds a JSON object.'; }
    if (keys.length > MAX_SPLIT_COLUMNS) { return `That would create ${keys.length} columns (limit ${MAX_SPLIT_COLUMNS}).`; }
    padRows(col + 1);
    const name = originalRawData[0][col] || `Column ${col + 1}`;
    originalRawData.forEach((row, i) => {
        const o = objects[i];
        row.splice(col + 1, 0, ...keys.map(k => {
            if (i === 0) { return `${name}.${k}`; }
            // Own keys only: a key such as "constructor" must not read an inherited value.
            const value = o && Object.prototype.hasOwnProperty.call(o, k) ? o[k] : null;
            return value == null ? '' : typeof value === 'object' ? JSON.stringify(value) : String(value);
        }));
    });
    if (canEditStructure()) { commitStructuralEdit(); } else { showData(originalRawData, []); }
    return keys.length;
}

function showCleanColumnMenu(col, e) {
    const name = (hasHeaders && originalRawData[0][col]) || `Column ${col + 1}`;
    const report = (n, what) => { if (!n) { notify(`Nothing to change: ${what}.`); } };
    openContextMenu(e, [
        { label: 'Trim whitespace', action: () => report(mapColumn(col, v => v.trim()), 'no leading or trailing spaces') },
        { label: 'UPPERCASE', action: () => report(mapColumn(col, v => v.toUpperCase()), 'already uppercase') },
        { label: 'lowercase', action: () => report(mapColumn(col, v => v.toLowerCase()), 'already lowercase') },
        { label: 'Title Case', action: () => report(mapColumn(col, toTitleCase), 'already title case') },
        { label: 'Fill empty cells…', action: () => askHost(`Fill empty cells in "${name}" with`, '', value => {
            report(mapColumn(col, v => isBlank(v) ? value : v), 'no empty cells');
        }) },
        { label: 'Delete rows where empty', action: () => {
            const n = deleteRowsWhereEmpty(col);
            notify(n ? `Deleted ${n.toLocaleString()} row(s) with an empty "${name}".` : `No rows have an empty "${name}".`);
        } },
        { label: 'Split column…', action: () => askHost(`Split "${name}" on (for example , or a space)`, ',', delim => {
            const result = splitColumn(col, delim);
            if (typeof result === 'string') { notify(result); }
        }) }
    ]);
}

function showRowContextMenu(displayIdx, e) {
    const idx = sourceRowIndex(displayIdx);
    if (idx < 1) { return; } // 0 is the header row
    openContextMenu(e, [
        { label: 'Insert row above', action: () => insertRow(idx) },
        { label: 'Insert row below', action: () => insertRow(idx + 1) },
        { label: 'Delete row', action: () => deleteRow(idx) }
    ]);
}

// =============================================================================
// EVENT LISTENERS (Attached Once)
// =============================================================================

if (tableContainer) {
    tableContainer.addEventListener('scroll', () => {
        // Sync horizontal scroll
        if (headerContainer) {
            headerContainer.scrollLeft = tableContainer.scrollLeft;
        }
        // Sync frozen table vertical scroll
        const frozenBody = document.getElementById('frozen-body-table');
        if (frozenBody) {
            frozenBody.style.transform = `translateY(-${tableContainer.scrollTop}px)`;
        }

        if (isChunkedMode) {
            handleChunkedScroll();
        } else if (currentDisplayData.length > 50 && tableContainer.scrollTop !== lastVirtualScrollTop) {
            // Virtual vertical scroll. Horizontal scrolling (e.g. Tab into an off-screen
            // column) must not re-render: that would destroy the cell being edited.
            lastVirtualScrollTop = tableContainer.scrollTop;
            handleScroll();
        }
    });
}

let lastVirtualScrollTop = 0;

function handleScroll() {
    requestAnimationFrame(() => {
        updateVirtualTable();
    });
}

// ---- Chunked paging scroll handler ----
// Cancels any pending rAF from a prior scroll event so only the final
// scroll position of a drag gesture triggers a page change.
function handleChunkedScroll() {
    if (chunkedScrollRaf !== null) {
        cancelAnimationFrame(chunkedScrollRaf);
    }
    chunkedScrollRaf = requestAnimationFrame(() => {
        chunkedScrollRaf = null;
        const scrollTop = tableContainer.scrollTop;
        const firstVisibleRow = scrollTopToRow(scrollTop, chunkedTotalRows); // 0-based data row
        const currentPage = Math.floor(firstVisibleRow / chunkSize);
        // Always render the current page — show placeholder rows if not cached yet
        renderChunkedPage(currentPage);

        // Fetch current page, one page ahead, and one page behind if not cached or in-flight.
        // Including currentPage-1 ensures backward scrolls don't flash placeholders.
        const maxPage = chunkedTotalRows > 0 ? Math.ceil(chunkedTotalRows / chunkSize) - 1 : 0;
        [currentPage - 1, currentPage, currentPage + 1].forEach(page => {
            if (page >= 0 && page <= maxPage && !chunkedCache.has(page) && !chunkedPending.has(page)) {
                fetchChunkedPage(page);
            }
        });
    });
}

function fetchChunkedPage(page) {
    chunkedPending.add(page);
    const startRow = page * chunkSize;
    vscode.postMessage({
        type: 'requestPage',
        startRow,
        rowCount: chunkSize
    });
}

// Render a cached page (or placeholder rows) into the virtual table body.
function renderChunkedPage(page) {
    const rows = chunkedCache.get(page) || null;
    const hasData = rows !== null;

    // Skip re-render only if we already rendered this page with real data.
    if (chunkedLoadedPage === page && chunkedLoadedPageHasData) { return; }
    // Also skip if same page and still no data (nothing would change).
    if (chunkedLoadedPage === page && !hasData) { return; }

    chunkedLoadedPage = page;
    chunkedLoadedPageHasData = hasData;

    const pageStartDataRow = page * chunkSize; // 0-based in data space

    const tbody = table.querySelector('tbody');
    if (!tbody) { return; }

    // Move the tbody to the correct position BEFORE writing rows,
    tbody.style.transform = `translateY(${rowToScrollTop(pageStartDataRow, chunkedTotalRows)}px)`;

    const rowCount = hasData
        ? rows.length
        : Math.max(0, Math.min(chunkSize, chunkedTotalRows - pageStartDataRow));

    let html = '';
    const chunkFrozenSpacerWidth = frozenCols.size > 0
        ? [...frozenCols].reduce((sum, i) => sum + (columnWidths[i] || 0), 0)
        : 0;
    for (let i = 0; i < rowCount; i++) {
        html += `<tr style="height: ${rowHeight}px">`;
        if (chunkFrozenSpacerWidth > 0) {
            html += `<td style="width:${chunkFrozenSpacerWidth}px;min-width:${chunkFrozenSpacerWidth}px;padding:0;border:none;" aria-hidden="true"></td>`;
        }
        if (hasData) {
            const row = rows[i];
            for (let c = 0; c < columnWidths.length; c++) {
                if (frozenCols.has(c)) { continue; }
                html += `<td>${escapeHtml(row[c] || '')}</td>`;
            }
        } else {
            // Placeholder: empty cells while the page loads
            for (let c = 0; c < columnWidths.length; c++) {
                if (frozenCols.has(c)) { continue; }
                html += `<td class="chunked-loading-cell"></td>`;
            }
        }
        html += '</tr>';
    }
    tbody.innerHTML = html;
}

function updateVirtualTable() {
    if (isChunkedMode) { return; } // chunked mode manages its own rendering
    if (!currentDisplayData || currentDisplayData.length === 0) return;
    
    const scrollTop = tableContainer.scrollTop;
    lastVirtualScrollTop = scrollTop; // rows now match this position
    const containerHeight = tableContainer.clientHeight;
    const visibleRowCount = Math.ceil(containerHeight / rowHeight);
    const dataRowCount = currentDisplayData.length - 1; // exclude header

    // Map scrollTop → logical data row index (accounts for spacer scaling)
    let startRow = scrollTopToRow(scrollTop, dataRowCount);
    // Data starts at index 1 (row 0 is header)
    startRow = Math.max(1, startRow);
    
    const buffer = 10;
    const renderStart = Math.max(1, startRow - buffer);
    const renderEnd = Math.min(currentDisplayData.length, startRow + visibleRowCount + buffer);
    
    const slice = currentDisplayData.slice(renderStart, renderEnd);
    
    const tbody = table.querySelector('tbody');
    if (!tbody) return;
    
    let html = '';
    // Compute frozen spacer width once for the body rows
    const frozenSpacerWidth = frozenCols.size > 0
        ? [...frozenCols].reduce((sum, i) => sum + (columnWidths[i] || 0), 0)
        : 0;
    for (let i = 0; i < slice.length; i++) {
        const row = slice[i];
        const absoluteRowIdx = renderStart + i; // index into currentDisplayData (1-based data)
        const isDupe = dupesMode && dupeIndicesGlobal.has(absoluteRowIdx);
        // In dupes-only mode, blank rows are group separators
        const isSeparator = dupesOnlyMode && row.every(c => c === '');
        const rowClass = isSeparator ? 'dupe-separator-row' : (isDupe ? 'dupe-row' : '');
        html += `<tr data-row="${absoluteRowIdx}" style="height: ${rowHeight}px"${rowClass ? ` class="${rowClass}"` : ''}>`;
        // Spacer td that sits under the frozen overlay
        if (frozenCols.size > 0) {
            html += `<td style="width:${frozenSpacerWidth}px;min-width:${frozenSpacerWidth}px;padding:0;border:none;" aria-hidden="true"></td>`;
        }
        for (let colIndex = 0; colIndex < columnWidths.length; colIndex++) {
            if (frozenCols.has(colIndex)) { continue; } // rendered in frozen overlay
            const cell = row[colIndex] || '';
            if (dupesOnlyMode && colIndex === 0) {
                // Line number column — styled as a pin, not editable
                html += `<td class="dupe-linenum-cell">${escapeHtml(cell)}</td>`;
            } else {
                html += `<td>${escapeHtml(cell)}</td>`;
            }
        }
        html += '</tr>';
    }
    
    tbody.innerHTML = html;
    
    // Position the tbody using the scaled pixel offset for renderStart
    const tbodyOffset = rowToScrollTop(renderStart - 1, dataRowCount);
    tbody.style.transform = `translateY(${tbodyOffset}px)`;

    applyHiddenColumns();

    // Update frozen columns
    updateFrozenBody(renderStart, renderEnd, tbodyOffset);
}

function updateFrozenBody(renderStart, renderEnd, tbodyOffset) {
    const frozenBodyTable = document.getElementById('frozen-body-table');
    if (!frozenBodyTable || frozenCols.size === 0) { return; }

    const slice = currentDisplayData.slice(renderStart, renderEnd);
    const frozenArr = [...frozenCols].sort((a, b) => a - b);

    let html = '';
    for (let i = 0; i < slice.length; i++) {
        const row = slice[i];
        html += `<tr style="height: ${rowHeight}px">`;
        for (const c of frozenArr) {
            const cell = row[c] || '';
            html += `<td>${escapeHtml(cell)}</td>`;
        }
        html += '</tr>';
    }
    frozenBodyTable.querySelector('tbody').innerHTML = html;
    frozenBodyTable.querySelector('tbody').style.transform = `translateY(${tbodyOffset}px)`;
}

function positionErrorRuler() {
    if (!errorRuler) return;
    const activeContainer = tableContainer.classList.contains('hidden') ? textContainer : tableContainer;
    const rect = activeContainer.getBoundingClientRect();
    errorRuler.style.top = rect.top + 'px';
    errorRuler.style.height = rect.height + 'px';
    errorRuler.style.bottom = 'auto';
}

window.addEventListener('resize', positionErrorRuler);

// Update ruler position when containers are shown/hidden
const layoutObserver = new MutationObserver(() => {
    positionErrorRuler();
});
if (errorContainer) layoutObserver.observe(errorContainer, { attributes: true, attributeFilter: ['class'] });
if (warningContainer) layoutObserver.observe(warningContainer, { attributes: true, attributeFilter: ['class'] });
if (tableContainer) layoutObserver.observe(tableContainer, { attributes: true, attributeFilter: ['class'] });
if (textContainer) layoutObserver.observe(textContainer, { attributes: true, attributeFilter: ['class'] });

// Modal handlers
if (switchToPagedBtn) {
    switchToPagedBtn.addEventListener('click', () => {
        isRenderingInterrupted = true;
        if (slowLoadModal) slowLoadModal.classList.add('hidden');
        // Cancel the in-flight full parse now rather than when the host replies.
        loadGeneration++;
        isUpdating = false;
        showLoader();
        vscode.postMessage({ type: 'switchToPagedView' });
    });
}

if (switchToTextBtn) {
    switchToTextBtn.addEventListener('click', () => {
        isRenderingInterrupted = true;
        if (slowLoadModal) slowLoadModal.classList.add('hidden');
        switchToPlainTextMode();
    });
}

if (continueWaitingBtn) {
    continueWaitingBtn.addEventListener('click', () => {
        if (slowLoadModal) slowLoadModal.classList.add('hidden');
    });
}

function switchToPlainTextMode() {
    if (currentConfig.forceTextColumnColoring) {
        warningContainer.textContent = "Viewing as Plain Text: Row stripes & Column coloring enabled (Force Mode).";
        rawTextArea.innerHTML = colorizeCSV(currentText);
    } else {
        warningContainer.textContent = "Viewing as Plain Text: Row stripes enabled. Column coloring is disabled to ensure instant performance.";
        rawTextArea.textContent = currentText;
    }
    warningContainer.classList.remove('hidden');
    tableContainer.classList.add('hidden');
    textContainer.classList.remove('hidden');
    controls.classList.add('hidden');
    if (errorRuler) errorRuler.classList.add('hidden');
    hideLoader();
}

// =============================================================================
// HEADER MODE TOGGLE
// =============================================================================

/**
 * Build a synthetic header row ("Column 1".."Column N") sized to the widest
 * row in the parsed data, for files that have no header row.
 */
function syntheticHeader(data) {
    let width = 0;
    for (const row of data) {
        if (row.length > width) { width = row.length; }
    }
    return Array.from({ length: width }, (_, i) => `Column ${i + 1}`);
}

function updateHeadersBtnState() {
    if (!headersBtn) { return; }
    headersBtn.classList.toggle('headers-btn-active', hasHeaders);
    headersBtn.title = hasHeaders
        ? 'First row is treated as a header — click to treat it as data'
        : 'First row is treated as data — click to treat it as a header';
}

// Render (or hide) the sheet-tab row for multi-sheet Excel workbooks.
function updateSheetTabs(sheets, activeSheet) {
    if (!sheetTabsRow) { return; }
    currentSheets = Array.isArray(sheets) && sheets.length > 0 ? sheets : null;
    currentActiveSheet = activeSheet || null;

    if (!currentSheets) {
        sheetTabsRow.classList.add('hidden');
        sheetTabsRow.innerHTML = '';
        return;
    }

    sheetTabsRow.innerHTML = '';

    const label = document.createElement('span');
    label.className = 'sheet-tabs-label';
    label.textContent = 'Sheet';
    sheetTabsRow.appendChild(label);

    for (const name of currentSheets) {
        const tab = document.createElement('button');
        tab.className = 'sheet-tab' + (name === currentActiveSheet ? ' sheet-tab-active' : '');
        tab.textContent = name;
        tab.title = `Switch to sheet "${name}"`;
        tab.addEventListener('click', () => {
            if (name === currentActiveSheet) { return; }
            showLoader();
            vscode.postMessage({ type: 'switchSheet', sheetName: name });
        });
        sheetTabsRow.appendChild(tab);
    }
    sheetTabsRow.classList.remove('hidden');
}

if (headersBtn) {
    headersBtn.addEventListener('click', () => {
        if (isChunkedMode) { return; } // toolbar is hidden in chunked mode anyway
        hasHeaders = !hasHeaders;
        updateHeadersBtnState();
        showLoader();
        setTimeout(async () => {
            try {
                await updateContent(currentText, currentConfig);
            } finally {
                hideLoader();
            }
        }, 50);
    });
}

// =============================================================================
// RAW FILE VIEW TOGGLE
// =============================================================================

// True while the raw text view is shown instead of the table (toolbar "Raw" button).
let rawViewActive = false;
// warningContainer content saved on entering raw view, restored on exit.
let rawViewSavedBanner = null;

// Controls that operate on the table and are meaningless in the raw view.
function rawViewDisabledControls() {
    return [queryInput, runButton, resetButton, historyBtn, exportBtn,
            gotoRowBtn, filterBtn, profileBtn, dupesBtn, headersBtn, chartBtn].filter(Boolean);
}

function makeOpenAsTextButton() {
    const btn = document.createElement('button');
    btn.className = 'open-as-text-btn';
    btn.textContent = 'Open in Text Editor';
    btn.title = 'Reopen this file with the default text editor to edit it directly';
    btn.addEventListener('click', () => {
        vscode.postMessage({ type: 'openAsText' });
    });
    return btn;
}

function enterRawView() {
    rawViewActive = true;
    hideStatsPopover();
    if (schemaPanel) { schemaPanel.classList.add('hidden'); }
    if (currentConfig.forceTextColumnColoring) {
        rawTextArea.innerHTML = colorizeCSV(currentText);
    } else {
        rawTextArea.textContent = currentText;
    }
    rawViewSavedBanner = {
        html: warningContainer.innerHTML,
        hidden: warningContainer.classList.contains('hidden')
    };
    warningContainer.textContent = 'Raw file view (read-only). Toggle "Table" to return to the grid.';
    warningContainer.appendChild(makeOpenAsTextButton());
    warningContainer.classList.remove('hidden');
    headerContainer.classList.add('hidden');
    tableContainer.classList.add('hidden');
    textContainer.classList.remove('hidden');
    if (errorRuler) { errorRuler.classList.add('hidden'); }
    rawViewDisabledControls().forEach(el => { el.disabled = true; });
    if (rawViewBtn) {
        rawViewBtn.textContent = 'Table';
        rawViewBtn.classList.add('raw-view-active');
        rawViewBtn.title = 'Back to table view';
    }
}

function exitRawView() {
    rawViewActive = false;
    if (rawViewSavedBanner) {
        warningContainer.innerHTML = rawViewSavedBanner.html;
        warningContainer.classList.toggle('hidden', rawViewSavedBanner.hidden);
        rawViewSavedBanner = null;
    }
    textContainer.classList.add('hidden');
    headerContainer.classList.remove('hidden');
    tableContainer.classList.remove('hidden');
    if (errorRuler) { errorRuler.classList.remove('hidden'); }
    rawViewDisabledControls().forEach(el => { el.disabled = false; });
    if (rawViewBtn) {
        rawViewBtn.textContent = 'Raw';
        rawViewBtn.classList.remove('raw-view-active');
        rawViewBtn.title = 'Toggle between table and raw file view';
    }
    // Re-sync the virtual table in case the file changed while hidden.
    updateVirtualTable();
}

// Reset raw-view state without touching visibility — used when a fresh
// 'update' message arrives (its mode branches set visibility themselves).
function resetRawViewState() {
    rawViewActive = false;
    rawViewSavedBanner = null;
    rawViewDisabledControls().forEach(el => { el.disabled = false; });
    if (rawViewBtn) {
        rawViewBtn.textContent = 'Raw';
        rawViewBtn.classList.remove('raw-view-active');
        rawViewBtn.title = 'Toggle between table and raw file view';
    }
}

if (rawViewBtn) {
    rawViewBtn.addEventListener('click', () => {
        if (isChunkedMode) { return; }
        if (rawViewActive) { exitRawView(); } else { enterRawView(); }
    });
}

// =============================================================================
// MESSAGE HANDLER
// =============================================================================

window.addEventListener('message', event => {
    // Only accept messages from the VS Code webview host.
    // event.origin is '' in most VS Code webview contexts; block any non-empty
    // origin that does not match the expected vscode-webview:// scheme.
    if (event.origin !== '' && !event.origin.startsWith('vscode-webview://')) {
        console.warn('Ignoring message from unexpected origin:', event.origin);
        return;
    }
    const message = event.data;
    switch (message.type) {
        case 'promptResult': {
            handlePromptResult(message); // undefined value means cancelled
            return;
        }

        case 'savedDelimiters':
            // Authoritative list echoed back after a save or delete.
            if (Array.isArray(message.savedDelimiters)) {
                savedDelimiters = message.savedDelimiters;
                // Keep an open Manage dialog in step with the persisted list.
                if (document.querySelector('.delimiter-manage')) {
                    showManageDelimitersDialog();
                }
            }
            return;

        case 'update':
            currentText = message.text;
            // Reset guard — a fresh 'update' message always supersedes any prior render in progress
            isUpdating = false;
            loadGeneration++;
            // Leave raw view — the branches below set visibility for the new mode
            resetRawViewState();
            // Header mode comes from the setting on every fresh load; undo/redo keeps the user's choice
            if (!message.isUndo) {
                hasHeaders = !message.config || message.config.firstRowIsHeader !== false;
            }
            updateHeadersBtnState();

            // Head/Tail show only part of the file — saving an edit would overwrite the rest.
            sourceFormat = message.config && typeof message.config.sourceFormat === 'string' ? message.config.sourceFormat : '';
            sourceIsReadOnly = !!(message.config && message.config.readOnly)
                || message.viewMode === 'head' || message.viewMode === 'tail';
            if (message.config && typeof message.config.sqlPayloadLimit === 'number' && message.config.sqlPayloadLimit > 0) {
                sqlPayloadLimit = message.config.sqlPayloadLimit;
            }
            if (message.config && Array.isArray(message.config.savedDelimiters)) {
                savedDelimiters = message.config.savedDelimiters;
            }
            updateSheetTabs(message.sheets, message.activeSheet);

            showLoader();
            isRenderingInterrupted = false;
            clearTimeout(slowLoadTimer);

            // Determine delimiter. A custom delimiter chosen in this session survives
            // a document change; otherwise fall back to the setting, then autodetect.
            if (delimiterIsUserOverride) {
                // keep detectedDelimiter / delimiterIsRegex as the user set them
            } else if (message.config && message.config.delimiter && message.config.delimiter !== 'auto') {
                detectedDelimiter = message.config.delimiter;
                delimiterIsRegex = !!(message.config && message.config.delimiterIsRegex);
                if (delimiterIsRegex) {
                    const compiled = compileDelimiterRegex(detectedDelimiter);
                    if (compiled.error) {
                        // A bad pattern in settings must not brick the file — fall back to autodetect.
                        delimiterIsRegex = false;
                        detectedDelimiter = detectDelimiter(message.text, message.fileExtension || '', commentPrefixOf(message.config));
                    }
                }
            } else {
                detectedDelimiter = detectDelimiter(message.text, message.fileExtension || '', commentPrefixOf(message.config));
                delimiterIsRegex = false;
            }
            updateDelimiterBadge(detectedDelimiter);
            updateReadOnlyForDelimiter();

            // Paged View streams rows from disk: CSV and Parquet only (Excel and JSONL are
            // converted in memory). Plain Text of a converted file would only show our CSV copy.
            const pagedOk = !!(message.config && message.config.pagedViewAvailable);
            if (switchToPagedBtn) { switchToPagedBtn.classList.toggle('hidden', !pagedOk); }
            if (switchToTextBtn) { switchToTextBtn.classList.toggle('hidden', !!sourceFormat); }
            if (slowLoadMessage) {
                slowLoadMessage.textContent = 'This file is very large. ' + (
                    pagedOk && !sourceFormat ? 'Switch to Paged View to browse it right away as a table, or Plain Text to see the raw file.'
                    : pagedOk ? 'Switch to Paged View to browse it right away as a table.'
                    : 'Continue to keep waiting while it loads.');
            }

            if (message.config.showSlowLoadPrompt && message.viewMode !== 'chunked') {
                slowLoadTimer = setTimeout(() => {
                    if (loader && !loader.classList.contains('hidden')) {
                        if (slowLoadModal) slowLoadModal.classList.remove('hidden');
                    }
                }, SLOW_LOAD_TIMEOUT);
            }

            if (message.viewMode === 'chunked') {
                // ---- Chunked paging mode (files >500MB) ----
                isChunkedMode = true;
                chunkedTotalRows = message.totalRows || 0;
                chunkSize = message.chunkSize || 500;
                chunkedCache.clear();
                chunkedPending.clear();
                chunkedLoadedPage = -1;
                chunkedLoadedPageHasData = false;
                if (chunkedScrollRaf !== null) { cancelAnimationFrame(chunkedScrollRaf); chunkedScrollRaf = null; }

                warningContainer.textContent =
                    chunkedTotalRows > 0
                        ? `Paged View: ${chunkedTotalRows.toLocaleString()} rows total. ` +
                          `Showing ${chunkSize} rows at a time. SQL queries and editing are disabled in this mode.`
                        : `Paged View: Indexing file\u2026 SQL queries and editing are disabled in this mode.`;
                warningContainer.classList.remove('hidden');
                tableContainer.classList.remove('hidden');
                headerContainer.classList.remove('hidden');
                textContainer.classList.add('hidden');
                controls.classList.add('hidden'); // SQL bar hidden
                if (errorRuler) errorRuler.classList.add('hidden');

                setTimeout(async () => {
                    try {
                        await initChunkedView(message.text, message.config);
                    } catch (e) {
                        console.error('Error initialising chunked view:', e);
                        errorContainer.textContent = 'Error loading ' + (sourceFormat || 'CSV') + ': ' + e.message;
                        errorContainer.classList.remove('hidden');
                    } finally {
                        hideLoader();
                    }
                }, 50);

            } else if (message.viewMode === 'head') {
                isChunkedMode = false;
                warningContainer.textContent = `Viewing Sample: First ${message.sampleRows ? message.sampleRows.toLocaleString() + ' rows' : '~256KB of rows'} (read-only). SQL queries will only run against this sample.`;
                warningContainer.classList.remove('hidden');
                tableContainer.classList.remove('hidden');
                headerContainer.classList.remove('hidden');
                textContainer.classList.add('hidden');
                controls.classList.remove('hidden');
                if (errorRuler) errorRuler.classList.remove('hidden');
            } else if (message.viewMode === 'tail') {
                isChunkedMode = false;
                warningContainer.textContent = `Viewing Sample: Last ${message.sampleRows ? message.sampleRows.toLocaleString() + ' rows' : '~256KB of rows'} (read-only). SQL queries will only run against this sample.`;
                warningContainer.classList.remove('hidden');
                tableContainer.classList.remove('hidden');
                headerContainer.classList.remove('hidden');
                textContainer.classList.add('hidden');
                controls.classList.remove('hidden');
                if (errorRuler) errorRuler.classList.remove('hidden');
            } else if (message.viewMode === 'text') {
                isChunkedMode = false;
                if (message.config.forceTextColumnColoring) {
                    warningContainer.textContent = "Viewing as Plain Text: Row stripes & Column coloring enabled (Force Mode).";
                    rawTextArea.innerHTML = colorizeCSV(message.text);
                } else {
                    warningContainer.textContent = "Viewing as Plain Text: Row stripes enabled. Column coloring is disabled to ensure instant performance.";
                    rawTextArea.textContent = message.text;
                }
                warningContainer.classList.remove('hidden');
                tableContainer.classList.add('hidden');
                headerContainer.classList.add('hidden');
                textContainer.classList.remove('hidden');
                controls.classList.add('hidden');
                if (errorRuler) errorRuler.classList.add('hidden');
            } else if (message.isLargeFile) {
                isChunkedMode = false;
                const threshold = message.config.safeModeThreshold || 5;
                warningContainer.textContent = `Warning: This file is large (>${threshold}MB) and may cause performance issues.`;
                warningContainer.classList.remove('hidden');
                tableContainer.classList.remove('hidden');
                headerContainer.classList.remove('hidden');
                textContainer.classList.add('hidden');
                controls.classList.remove('hidden');
                if (errorRuler) errorRuler.classList.remove('hidden');
            } else {
                isChunkedMode = false;
                warningContainer.classList.add('hidden');
                tableContainer.classList.remove('hidden');
                headerContainer.classList.remove('hidden');
                textContainer.classList.add('hidden');
                controls.classList.remove('hidden');
                if (errorRuler) errorRuler.classList.remove('hidden');
            }

            // Use setTimeout to allow the browser to render the loader
            // (skip for chunked — it handles its own async path above)
            if (message.viewMode !== 'chunked') {
                if (pendingUpdateTimeout !== null) {
                    clearTimeout(pendingUpdateTimeout);
                    pendingUpdateTimeout = null;
                }
                pendingUpdateTimeout = setTimeout(async () => {
                    pendingUpdateTimeout = null;
                    if (isUpdating) return;
                    isUpdating = true;
                    const gen = loadGeneration;

                    // Preserve scroll position
                    const savedScrollTop = tableContainer.scrollTop;
                    const savedScrollLeft = tableContainer.scrollLeft;

                    try {
                        if (message.viewMode !== 'text') {
                            await updateContent(message.text, message.config);
                            // Superseded by a newer load — it owns the view and the loader now.
                            if (gen !== loadGeneration) { return; }

                            // Restore scroll position
                            tableContainer.scrollTop = savedScrollTop;
                            tableContainer.scrollLeft = savedScrollLeft;
                            // Trigger one manual virtual sync to ensure correct rows are shown
                            updateVirtualTable();
                        }
                    } catch (e) {
                        console.error("Error updating content:", e);
                        errorContainer.textContent = 'Error loading ' + (sourceFormat || 'CSV') + ': ' + e.message;
                        errorContainer.classList.remove('hidden');
                    } finally {
                        if (gen === loadGeneration) {
                            isUpdating = false;
                            hideLoader();
                        }
                    }
                }, 50);
            }
            break;

        case 'pageData':
            // Response to a 'requestPage' message — parse and cache, then render.
            handlePageData(message);
            break;

        case 'indexReady':
            // The extension has finished building the row index.
            chunkedTotalRows = message.totalRows;
            if (virtualSpacer) {
                virtualSpacer.style.height = spacerHeight(chunkedTotalRows) + 'px';
            }
            // Update the warning banner with the real row count.
            if (warningContainer && isChunkedMode) {
                warningContainer.textContent =
                    `Paged View: ${chunkedTotalRows.toLocaleString()} rows total. ` +
                    `Showing ${chunkSize} rows at a time. SQL queries and editing are disabled in this mode.`;
            }
            if (isChunkedMode) {
                chunkedLoadedPage = -1;
                chunkedLoadedPageHasData = false;
                handleChunkedScroll();
            }
            break;

        case 'queryResult':
            // Response from the extension host after running an AlaSQL query.
            (async () => {
                try {
                    const result = message.result;
                    if (!result || result.length === 0) {
                        currentDisplayData = [];
                        columnTypes = [];
                        await renderTable([], []);
                    } else {
                        const newData = objectsToData(result);
                        queryResultHeader = newData[0];
                        currentDisplayData = newData;
                        columnTypes = inferColumnTypes(newData);
                        sortState = { col: -1, dir: 'none' };
                        await renderTable(newData, []);
                        errorContainer.classList.add('hidden');
                    }
                } catch (e) {
                    errorContainer.textContent = "Query Error: " + e.message;
                    errorContainer.classList.remove('hidden');
                } finally {
                    hideLoader();
                }
            })();
            break;

        case 'queryError':
            errorContainer.textContent = "Query Error: " + message.message;
            errorContainer.classList.remove('hidden');
            hideLoader();
            break;
    }
});

// =============================================================================
// CHUNKED MODE INIT
// =============================================================================

async function initChunkedView(text, config) {
    currentConfig = config;
    const { data } = await parseCSV(text, detectedDelimiter);
    if (data.length === 0) { return; }

    // First row is the header — unless the file has none, in which case a
    // synthetic header is used and every row is data. The extension host
    // applies the same offset when serving pages (its hasHeaders flag reads
    // the same firstRowIsHeader setting).
    chunkedHeader = hasHeaders ? data[0] : syntheticHeader(data);

    // Cache page 0 (data rows from the first chunk, excluding any header row)
    const page0Rows = hasHeaders ? data.slice(1) : data;
    chunkedCache.set(0, page0Rows);
    chunkedLoadedPage = -1; // force re-render
    chunkedLoadedPageHasData = false;

    // Build the table skeleton (header + empty body + correct spacer height)
    await renderChunkedTable();

    // Render page 0 immediately
    renderChunkedPage(0);
}

async function renderChunkedTable() {
    if (!table || !virtualSpacer) { return; }

    if (currentConfig.alternatingRows) {
        table.classList.add('alternating-rows');
    } else {
        table.classList.remove('alternating-rows');
    }

    // Calculate column widths from the header (no data sample available yet)
    columnWidths = chunkedHeader.map(h => {
        const charWidth = 9;
        const padding = 24;
        return Math.max(100, Math.min(600, (h.length * charWidth) + padding));
    });

    // Widen columns once page 0 rows arrive
    const page0 = chunkedCache.get(0) || [];
    const sample = page0.slice(0, 50);
    columnWidths = chunkedHeader.map((h, colIndex) => {
        let maxLen = h.length;
        sample.forEach(row => {
            const len = row[colIndex] ? row[colIndex].length : 0;
            if (len > maxLen) { maxLen = len; }
        });
        const charWidth = 9;
        const padding = 24;
        return Math.max(100, Math.min(600, (maxLen * charWidth) + padding));
    });

    const totalWidth = columnWidths.reduce((a, b) => a + b, 0);

    // Header table
    if (headerTable) {
        headerTable.innerHTML = '';
        headerTable.appendChild(createColGroup(columnWidths));
        headerTable.style.width = totalWidth + 'px';
        const thead = document.createElement('thead');
        const trHead = document.createElement('tr');
        chunkedHeader.forEach(colName => {
            const th = document.createElement('th');
            th.textContent = colName;
            trHead.appendChild(th);
        });
        thead.appendChild(trHead);
        headerTable.appendChild(thead);
    }

    // Body table
    table.innerHTML = '';
    table.appendChild(createColGroup(columnWidths));
    table.style.width = totalWidth + 'px';
    const tbody = document.createElement('tbody');
    table.appendChild(tbody);

    // Scrollbar compensation
    const scrollbarWidth = tableContainer.offsetWidth - tableContainer.clientWidth;
    if (headerContainer) {
        headerContainer.style.paddingRight = scrollbarWidth + 'px';
    }

    // Virtual spacer: capped height covering all data rows
    virtualSpacer.style.height = spacerHeight(chunkedTotalRows) + 'px';
}

// Handle a 'pageData' message from the extension host.
function handlePageData(message) {
    const startRow = message.startRow || 0; // 0-based data row
    const page = Math.floor(startRow / chunkSize);
    parseCSV(message.text, detectedDelimiter).then(({ data }) => {
        chunkedPending.delete(page);
        chunkedCache.set(page, data);

        // Evict pages far from the current view (keep a window of ±15 pages).
        const currentViewPage = chunkedLoadedPage >= 0 ? chunkedLoadedPage : page;
        for (const key of [...chunkedCache.keys()]) {
            if (Math.abs(key - currentViewPage) > 15) {
                chunkedCache.delete(key);
            }
        }
        // Hard size cap as a backstop against runaway memory usage.
        const MAX_CACHED_PAGES = 50;
        if (chunkedCache.size > MAX_CACHED_PAGES) {
            // Evict the oldest entries (Map preserves insertion order)
            const toDelete = chunkedCache.size - MAX_CACHED_PAGES;
            let deleted = 0;
            for (const key of chunkedCache.keys()) {
                chunkedCache.delete(key);
                if (++deleted >= toDelete) { break; }
            }
        }

        if (page === chunkedLoadedPage) {
            chunkedLoadedPageHasData = false;
            renderChunkedPage(page);
        }
    });
}

function showLoader() {
    if (loader) loader.classList.remove('hidden');
}

function hideLoader() {
    if (loader) loader.classList.add('hidden');
}

// =============================================================================
// BUTTON HANDLERS
// =============================================================================

runButton.addEventListener('click', runQuery);
resetButton.addEventListener('click', resetQuery);

// History Button Handler
if (historyBtn) {
    historyBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        const isOpen = historyListEl && !historyListEl.classList.contains('hidden');
        if (isOpen) {
            closeHistoryList();
        } else {
            openHistoryList();
        }
        queryInput.focus();
    });
}

// Close history list when clicking outside
document.addEventListener('click', (e) => {
    if (historyListEl && e.target !== historyBtn && e.target !== queryInput && !historyListEl.contains(e.target)) {
        closeHistoryList();
    }
});

// --- History Helpers ---

function openHistoryList() {
    if (!historyListEl) return;
    renderHistoryList();
    historyListEl.classList.remove('hidden');
    if (historyBtn) historyBtn.classList.add('history-open');
}

function closeHistoryList() {
    if (!historyListEl) return;
    historyListEl.classList.add('hidden');
    if (historyBtn) historyBtn.classList.remove('history-open');
}

function renderHistoryList() {
    if (!historyListEl) return;
    historyListEl.innerHTML = '';

    if (queryHistory.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'history-empty';
        empty.textContent = 'No query history yet. Run a query to start.';
        historyListEl.appendChild(empty);
        return;
    }

    queryHistory.forEach((query, i) => {
        const item = document.createElement('div');
        item.className = 'history-item';
        item.dataset.query = query;
        item.dataset.index = i;

        const idxSpan = document.createElement('span');
        idxSpan.className = 'history-item-index';
        idxSpan.textContent = `#${i + 1}`;

        const textSpan = document.createElement('span');
        textSpan.className = 'history-item-text';
        textSpan.textContent = query;
        textSpan.title = query;

        item.appendChild(idxSpan);
        item.appendChild(textSpan);

        item.addEventListener('click', () => {
            queryInput.value = query;
            closeHistoryList();
            historyIndex = -1;
            historyDraft = '';
            queryInput.focus();
            queryInput.selectionStart = queryInput.selectionEnd = queryInput.value.length;
        });

        historyListEl.appendChild(item);
    });
}

function navigateHistoryPanel(direction) {
    if (!historyListEl) return;
    const items = Array.from(historyListEl.querySelectorAll('.history-item'));
    if (items.length === 0) return;

    const currentActiveIdx = items.findIndex(el => el.classList.contains('history-active'));
    let nextIdx = currentActiveIdx + direction;
    if (nextIdx < 0) nextIdx = 0;
    if (nextIdx >= items.length) nextIdx = items.length - 1;

    items.forEach(el => el.classList.remove('history-active'));
    const nextItem = items[nextIdx];
    nextItem.classList.add('history-active');
    nextItem.scrollIntoView({ block: 'nearest' });

    queryInput.value = nextItem.dataset.query;
    queryInput.selectionStart = queryInput.selectionEnd = queryInput.value.length;
}

if (tableContainer) {
    // Double-click to edit
    tableContainer.addEventListener('contextmenu', (e) => {
        const tr = e.target.closest && e.target.closest('tr[data-row]');
        if (!tr || !canEditStructure()) { return; }
        e.preventDefault();
        showRowContextMenu(Number(tr.dataset.row), e);
    });

    tableContainer.addEventListener('dblclick', (e) => {
        if (isChunkedMode || isReadOnly) { return; }
        if (isShowingQueryResult()) {
            errorContainer.textContent = 'Query results are read-only. Click Reset to edit the file.';
            errorContainer.classList.remove('hidden');
            return;
        }
        const cell = e.target;
        if ((cell.tagName === 'TD' || cell.tagName === 'TH') && cell.contentEditable !== 'true') {
            startCellEdit(cell);
        }
    });

    function startCellEdit(cell) {
        cell.contentEditable = 'true';
        cell.focus();
        const range = document.createRange();
        range.selectNodeContents(cell);
        const sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(range);
    }

    /** Next (or previous) editable cell, wrapping across rows; skips the frozen spacer and line-number pins. */
    function adjacentEditableCell(cell, backward) {
        const cells = [...table.querySelectorAll('tbody td')]
            .filter(td => !td.hasAttribute('aria-hidden') && !td.classList.contains('dupe-linenum-cell') && !td.classList.contains('col-hidden'));
        const i = cells.indexOf(cell);
        return i === -1 ? null : cells[backward ? i - 1 : i + 1] || null;
    }

    tableContainer.addEventListener('focusout', (e) => {
        if (e.target.tagName === 'TD' || e.target.tagName === 'TH') {
            onCellChange(e);
            e.target.contentEditable = 'false';
        }
    }, true);

    tableContainer.addEventListener('keydown', (e) => {
        const cell = e.target;
        if ((cell.tagName === 'TD' || cell.tagName === 'TH') && cell.contentEditable === 'true') {
            if (['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key)) {
                e.stopPropagation();
            }
            if (e.key === 'Tab') {
                // Tab / Shift+Tab: save this cell and edit the next / previous one.
                e.preventDefault();
                e.stopPropagation();
                const next = adjacentEditableCell(cell, e.shiftKey);
                cell.blur(); // focusout saves the edit
                if (next) { startCellEdit(next); }
            }
        }
    }, true);

    // Hover tooltip
    tableContainer.addEventListener('mouseover', (e) => {
        const cell = e.target;
        if (cell.tagName === 'TD' || cell.tagName === 'TH') {
            if (!cell.title) {
                const colIndex = cell.cellIndex;
                const headerRow = currentDisplayData[0] || [];
                const colName = headerRow[colIndex] || `Column ${colIndex}`;
                
                const rowInTable = cell.parentElement.rowIndex;
                const scrollTop = tableContainer.scrollTop;
                const dataRowCount = currentDisplayData.length - 1;
                const startRow = Math.max(1, scrollTopToRow(scrollTop, dataRowCount));
                const buffer = 10;
                const renderStart = Math.max(1, startRow - buffer);
                
                const absoluteRowIndex = renderStart + rowInTable; 
                cell.title = `Row: ${absoluteRowIndex}\nColumn: ${colName}`;
            }
        }
    });
}

// =============================================================================
// AUTOCOMPLETE
// =============================================================================

queryInput.addEventListener("input", function(e) {
    let a, b, i, val = this.value;
    closeAllLists();
    if (!val) { return false;}
    currentFocus = -1;
    
    const cursorMoved = this.selectionStart;
    const textBefore = val.substring(0, cursorMoved);
    const match = textBefore.match(/([a-zA-Z0-9_[\]]+)$/); 
    
    if (!match) return false;
    
    const currentWord = match[0];
    const isBracketStart = currentWord.startsWith('[');
    const searchWord = isBracketStart ? currentWord.substring(1) : currentWord;

    a = document.createElement("DIV");
    a.setAttribute("id", this.id + "autocomplete-list");
    a.setAttribute("class", "autocomplete-items");
    this.parentNode.appendChild(a);
    
    let matches = [];

    for (i = 0; i < autocompleteOptions.length; i++) {
        const item = autocompleteOptions[i];
        let isMatch = false;
        let insertVal = item;

        if (item.toUpperCase().startsWith(currentWord.toUpperCase())) {
            isMatch = true;
        } 
        else if (isBracketStart) {
            if (!item.startsWith('[') && item.toUpperCase().startsWith(searchWord.toUpperCase())) {
                isMatch = true;
                insertVal = /^[a-zA-Z0-9_]+$/.test(item) ? item : `[${item.replace(/\]/g, ']]')}]`;
            }
        }

        if (isMatch) {
            matches.push(insertVal);
            b = document.createElement("DIV");

            const strongEl = document.createElement("strong");
            const trailingText = document.createTextNode("");
            if (item.toUpperCase().startsWith(currentWord.toUpperCase())) {
                strongEl.textContent = item.substr(0, currentWord.length);
                trailingText.textContent = item.substr(currentWord.length);
            } else if (isBracketStart) {
                strongEl.textContent = "[" + item.substr(0, searchWord.length);
                trailingText.textContent = item.substr(searchWord.length) + "]";
            }
            b.appendChild(strongEl);
            b.appendChild(trailingText);

            const hiddenInput = document.createElement("input");
            hiddenInput.type = "hidden";
            hiddenInput.value = insertVal;
            b.appendChild(hiddenInput);

            b.addEventListener("click", function(e) {
                insertValue(this.getElementsByTagName("input")[0].value);
                closeAllLists();
                queryInput.focus();
            });
            a.appendChild(b);
        }
    }
    
    a.dataset.matches = JSON.stringify(matches);
    a.dataset.word = currentWord;
});

queryInput.addEventListener("keydown", function(e) {
    let x = document.getElementById(this.id + "autocomplete-list");
    if (x) x = x.getElementsByTagName("div");
    
    const autocompleteOpen = x && x.length > 0;
    const historyOpen = historyListEl && !historyListEl.classList.contains('hidden');

    if (e.key === "ArrowDown") {
        if (autocompleteOpen) {
            currentFocus++;
            if (currentFocus >= x.length) currentFocus = 0; 
            addActive(x);
            e.preventDefault();
        } else if (historyOpen) {
            navigateHistoryPanel(1);
            e.preventDefault();
        } else {
            if (historyIndex > -1) {
                historyIndex--;
                queryInput.value = historyIndex === -1 ? historyDraft : queryHistory[historyIndex];
                queryInput.selectionStart = queryInput.selectionEnd = queryInput.value.length;
                e.preventDefault();
            }
        }
    } else if (e.key === "ArrowUp") {
        if (autocompleteOpen) {
            currentFocus--;
            if (currentFocus < -1) currentFocus = x.length - 1; 
            addActive(x);
            e.preventDefault();
        } else if (historyOpen) {
            navigateHistoryPanel(-1);
            e.preventDefault();
        } else {
            if (queryHistory.length > 0) {
                if (historyIndex === -1) {
                    historyDraft = queryInput.value;
                }
                if (historyIndex < queryHistory.length - 1) {
                    historyIndex++;
                    queryInput.value = queryHistory[historyIndex];
                    queryInput.selectionStart = queryInput.selectionEnd = queryInput.value.length;
                }
                e.preventDefault();
            }
        }
    } else if (e.key === "Escape") {
        if (historyOpen) {
            closeHistoryList();
            e.preventDefault();
        }
    } else if (e.key === "Enter") {
        if (historyOpen) {
            const activeItem = historyListEl.querySelector('.history-item.history-active');
            if (activeItem) {
                const query = activeItem.dataset.query;
                queryInput.value = query;
                closeHistoryList();
                historyIndex = -1;
                historyDraft = '';
                queryInput.focus();
                e.preventDefault();
                return;
            }
        }
        if (currentFocus > -1) {
            if (autocompleteOpen) {
                e.preventDefault();
                x[currentFocus].click();
            }
        } else {
            if (autocompleteOpen) {
                closeAllLists();
            } else {
                runQuery(); 
            }
        }
    } else if (e.key === "Tab") {
         if (x && x.length > 0) {
             e.preventDefault();
             const container = document.getElementById(this.id + "autocomplete-list");
             if (!container) return;
             
             const matches = JSON.parse(container.dataset.matches || "[]");
             const currentWord = container.dataset.word;
             
             if (matches.length === 1) {
                 insertValue(matches[0]);
                 closeAllLists();
             } else if (matches.length > 1) {
                 const common = sharedStart(matches);
                 if (common.length > currentWord.length) {
                      insertValue(common);
                      const event = new Event('input', { bubbles: true });
                      this.dispatchEvent(event);
                 }
             }
         }
    }
});

document.addEventListener("click", function (e) {
    closeAllLists(e.target);
});

// =============================================================================
// GO TO ROW
// =============================================================================

function openGotoRowModal() {
    if (!gotoRowModal || !gotoRowInput) { return; }
    gotoRowModal.classList.remove('hidden');
    gotoRowInput.value = '';
    gotoRowInput.focus();
}

function closeGotoRowModal() {
    if (gotoRowModal) { gotoRowModal.classList.add('hidden'); }
}

function executeGotoRow() {
    if (!gotoRowInput) { return; }
    const raw = parseInt(gotoRowInput.value, 10);
    if (isNaN(raw) || raw < 1) { return; }
    closeGotoRowModal();
    scrollToDataRow(raw - 1); // 0-based data row
}

/** Scroll the table so that 0-based data row `dataRowIndex` is visible. */
function scrollToDataRow(dataRowIndex) {
    if (!tableContainer) { return; }
    const rowCount = isChunkedMode ? chunkedTotalRows : (currentDisplayData.length - 1);
    const clamped = Math.max(0, Math.min(dataRowIndex, rowCount - 1));
    const targetScrollTop = rowToScrollTop(clamped, rowCount);
    tableContainer.scrollTop = targetScrollTop;
    if (!isChunkedMode) {
        updateVirtualTable();
        // Brief highlight on target row
        setTimeout(() => {
            highlightDataRow(clamped);
        }, 60);
    }
}

function highlightDataRow(dataRowIndex) {
    // dataRowIndex is 0-based (excluding header)
    const scrollTop = tableContainer.scrollTop;
    const rowCount = currentDisplayData.length - 1;
    const startRow = scrollTopToRow(scrollTop, rowCount);
    const buffer = 10;
    const renderStart = Math.max(1, startRow - buffer);
    const absoluteIndex = dataRowIndex + 1; // +1 for header
    const relativeIndex = absoluteIndex - renderStart;
    const tbody = table ? table.querySelector('tbody') : null;
    if (tbody && tbody.rows[relativeIndex]) {
        const row = tbody.rows[relativeIndex];
        row.classList.add('goto-row-highlight');
        setTimeout(() => row.classList.remove('goto-row-highlight'), 1500);
    }
}

if (gotoRowBtn) {
    gotoRowBtn.addEventListener('click', openGotoRowModal);
}
if (gotoRowOk) {
    gotoRowOk.addEventListener('click', executeGotoRow);
}
if (gotoRowCancel) {
    gotoRowCancel.addEventListener('click', closeGotoRowModal);
}
if (gotoRowInput) {
    gotoRowInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') { executeGotoRow(); }
        if (e.key === 'Escape') { closeGotoRowModal(); }
    });
}
// Close on outside click
document.addEventListener('click', (e) => {
    if (gotoRowModal && !gotoRowModal.classList.contains('hidden')) {
        if (!gotoRowModal.contains(e.target) && e.target !== gotoRowBtn) {
            closeGotoRowModal();
        }
    }
});

// =============================================================================
// FIND & REPLACE
// =============================================================================

function isFindReplaceAvailable() {
    return !isChunkedMode && !isReadOnly;
}

function openFindReplaceBar() {
    if (!findReplaceBar || !isFindReplaceAvailable()) { return; }
    findReplaceBar.classList.remove('hidden');
    if (findInput) {
        findInput.focus();
        findInput.select();
        computeFindMatches(findInput.value);
    }
}

function closeFindReplaceBar() {
    if (!findReplaceBar) { return; }
    findReplaceBar.classList.add('hidden');
    findMatches = [];
    findMatchIndex = -1;
}

function updateFindMatchCountUI() {
    if (!findMatchCount) { return; }
    if (findMatches.length === 0) {
        findMatchCount.textContent = '0 / 0';
    } else {
        findMatchCount.textContent = `${findMatchIndex + 1} / ${findMatches.length}`;
    }
}

/** Scan currentDisplayData (rows 1..end, skipping the header row) for a case-insensitive substring match. */
function computeFindMatches(query) {
    findMatches = [];
    findMatchIndex = -1;

    if (!query) {
        updateFindMatchCountUI();
        return;
    }

    const needle = query.toLowerCase();
    for (let row = 1; row < currentDisplayData.length; row++) {
        const dataRow = currentDisplayData[row];
        if (!dataRow) { continue; }
        for (let col = 0; col < dataRow.length; col++) {
            const cell = dataRow[col];
            if (cell !== undefined && cell !== null && String(cell).toLowerCase().includes(needle)) {
                findMatches.push({ row, col });
            }
        }
    }

    if (findMatches.length > 0) {
        findMatchIndex = 0;
    }
    updateFindMatchCountUI();
    if (findMatchIndex !== -1) {
        gotoFindMatch(findMatchIndex);
    }
}

/** Flash the specific cell at (dataRowIndex, colIndex) — dataRowIndex is 0-based (excluding header). */
function highlightDataCell(dataRowIndex, colIndex) {
    const scrollTop = tableContainer.scrollTop;
    const rowCount = currentDisplayData.length - 1;
    const startRow = scrollTopToRow(scrollTop, rowCount);
    const buffer = 10;
    const renderStart = Math.max(1, startRow - buffer);
    const absoluteIndex = dataRowIndex + 1; // +1 for header
    const relativeIndex = absoluteIndex - renderStart;
    const tbody = table ? table.querySelector('tbody') : null;
    if (tbody && tbody.rows[relativeIndex] && tbody.rows[relativeIndex].cells[colIndex]) {
        const cell = tbody.rows[relativeIndex].cells[colIndex];
        cell.classList.add('find-cell-highlight');
        setTimeout(() => cell.classList.remove('find-cell-highlight'), 1500);
    }
}

function gotoFindMatch(index) {
    if (findMatches.length === 0) { return; }
    findMatchIndex = ((index % findMatches.length) + findMatches.length) % findMatches.length;
    const match = findMatches[findMatchIndex];
    scrollToDataRow(match.row - 1); // -1 for header, to make it 0-based
    setTimeout(() => highlightDataCell(match.row - 1, match.col), 60);
    updateFindMatchCountUI();
}

function findNextMatch() {
    if (findMatches.length === 0) { return; }
    gotoFindMatch(findMatchIndex + 1);
}

function findPrevMatch() {
    if (findMatches.length === 0) { return; }
    gotoFindMatch(findMatchIndex - 1);
}

function replaceCurrentMatch() {
    if (findMatches.length === 0 || !isFindReplaceAvailable() || isShowingQueryResult()) { return; }
    const { row, col } = findMatches[findMatchIndex];
    const replacement = replaceInput ? replaceInput.value : '';
    if (!currentDisplayData[row]) { return; }
    currentDisplayData[row][col] = replacement;
    debounceSave();
    renderTable(currentDisplayData, []);
}

function replaceAllMatches() {
    if (findMatches.length === 0 || !isFindReplaceAvailable() || isShowingQueryResult()) { return; }
    const replacement = replaceInput ? replaceInput.value : '';
    findMatches.forEach(({ row, col }) => {
        if (currentDisplayData[row]) {
            currentDisplayData[row][col] = replacement;
        }
    });
    debounceSave();
    renderTable(currentDisplayData, []);
}

let findInputTimeout;
if (findInput) {
    findInput.addEventListener('input', () => {
        clearTimeout(findInputTimeout);
        findInputTimeout = setTimeout(() => computeFindMatches(findInput.value), 300);
    });
    findInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
            e.preventDefault();
            if (e.shiftKey) { findPrevMatch(); } else { findNextMatch(); }
        } else if (e.key === 'Escape') {
            closeFindReplaceBar();
        }
    });
}
if (findReplaceBtn) {
    findReplaceBtn.addEventListener('click', () => {
        if (findReplaceBar.classList.contains('hidden')) {
            openFindReplaceBar();
        } else {
            closeFindReplaceBar();
        }
    });
}
if (findPrevBtn) { findPrevBtn.addEventListener('click', findPrevMatch); }
if (findNextBtn) { findNextBtn.addEventListener('click', findNextMatch); }
if (replaceBtn) { replaceBtn.addEventListener('click', replaceCurrentMatch); }
if (replaceAllBtn) { replaceAllBtn.addEventListener('click', replaceAllMatches); }
if (findReplaceCloseBtn) { findReplaceCloseBtn.addEventListener('click', closeFindReplaceBar); }
if (replaceInput) {
    replaceInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
            e.preventDefault();
            replaceCurrentMatch();
        } else if (e.key === 'Escape') {
            closeFindReplaceBar();
        }
    });
}

document.addEventListener('keydown', (e) => {
    const isFindShortcut = (e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'f';
    if (isFindShortcut && isFindReplaceAvailable()) {
        e.preventDefault();
        openFindReplaceBar();
        return;
    }
    if (e.key === 'Escape' && findReplaceBar && !findReplaceBar.classList.contains('hidden')) {
        closeFindReplaceBar();
    }
});

// =============================================================================
// COLUMN FILTERS
// =============================================================================

function buildFilterRow() {
    if (!headerTable || !currentDisplayData || currentDisplayData.length === 0) { return; }
    const headers = currentDisplayData[0];
    const thead = headerTable.querySelector('thead');
    if (!thead) { return; }

    // Remember which visible column index had focus so we can restore it
    let focusedVisibleIdx = -1;
    thead.querySelectorAll('.filter-input').forEach((inp, i) => {
        if (document.activeElement === inp) { focusedVisibleIdx = i; }
    });

    // Remove any existing filter row
    const existing = thead.querySelector('#filter-tr');
    if (existing) { existing.remove(); }

    const tr = document.createElement('tr');
    tr.id = 'filter-tr';

    // Frozen spacer cell — mirrors the spacer th in the header row
    const frozenArr = [...frozenCols].sort((a, b) => a - b);
    if (frozenArr.length > 0) {
        const frozenTotalWidth = frozenArr.reduce((sum, i) => sum + (columnWidths[i] || 0), 0);
        const td = document.createElement('td');
        td.style.width = frozenTotalWidth + 'px';
        td.style.padding = '0';
        td.style.border = 'none';
        td.setAttribute('aria-hidden', 'true');
        tr.appendChild(td);
    }

    // Ensure columnWidths covers all header columns
    while (columnWidths.length < headers.length) { columnWidths.push(150); }

    let visibleIdx = 0;
    headers.forEach((colName, colIndex) => {
        if (frozenCols.has(colIndex)) { return; }

        const td = document.createElement('td');
        td.className = 'filter-cell';

        const input = document.createElement('input');
        input.type = 'text';
        input.className = 'filter-input';
        input.placeholder = 'Filter…';
        input.title = `Filter: ${colName}`;
        input.value = columnFilters[colIndex] || '';
        input.dataset.colIndex = colIndex;

        input.addEventListener('input', () => {
            columnFilters[colIndex] = input.value;
            applyFilters();
        });
        input.addEventListener('keydown', (e) => {
            if (e.key === 'Escape') { clearAllFilters(); }
        });

        td.appendChild(input);
        tr.appendChild(td);

        if (visibleIdx === focusedVisibleIdx) {
            const captured = input;
            Promise.resolve().then(() => {
                captured.focus();
                captured.selectionStart = captured.selectionEnd = captured.value.length;
            });
        }
        visibleIdx++;
    });

    thead.appendChild(tr);
    applyHiddenColumns();
}

function applyFilters() {
    if (!originalRawData || originalRawData.length === 0) { return; }
    const activeFilters = Object.entries(columnFilters).filter(([, v]) => v.trim() !== '');
    if (activeFilters.length === 0) {
        currentDisplayData = originalRawData.slice();
    } else {
        const header = originalRawData[0];
        const filtered = originalRawData.slice(1).filter(row => {
            return activeFilters.every(([colIdx, filterVal]) => {
                const cell = (row[colIdx] || '').toLowerCase();
                return cell.includes(filterVal.toLowerCase());
            });
        });
        currentDisplayData = [header, ...filtered];
    }
    // Re-apply sort if active
    if (sortState.col >= 0 && sortState.dir !== 'none') {
        currentDisplayData = applySortToData(currentDisplayData, sortState.col, sortState.dir);
    }

    // renderTable rebuilds the header — which detaches and reattaches the filter
    // row's DOM node, blurring whichever input the user is typing in — and can
    // reset horizontal scroll. Capture both beforehand and restore them right
    // after; renderTable has no internal await so the DOM is already rebuilt by
    // the time the call below returns.
    const savedScrollLeft = tableContainer ? tableContainer.scrollLeft : 0;
    const activeInput = document.activeElement && document.activeElement.classList.contains('filter-input')
        ? document.activeElement : null;
    const focusedColIndex = activeInput ? activeInput.dataset.colIndex : null;
    const focusedSelStart = activeInput ? activeInput.selectionStart : null;
    const focusedSelEnd = activeInput ? activeInput.selectionEnd : null;

    renderTable(currentDisplayData, []);

    if (tableContainer && savedScrollLeft) {
        tableContainer.scrollLeft = savedScrollLeft;
        if (headerContainer) { headerContainer.scrollLeft = savedScrollLeft; }
    }
    if (focusedColIndex !== null && headerTable) {
        const target = headerTable.querySelector(`.filter-input[data-col-index="${focusedColIndex}"]`);
        if (target) {
            target.focus();
            target.setSelectionRange(focusedSelStart, focusedSelEnd);
        }
    }
    updateFilterBtnState();
}

function clearAllFilters() {
    columnFilters = {};
    currentDisplayData = originalRawData.slice();
    if (sortState.col >= 0 && sortState.dir !== 'none') {
        currentDisplayData = applySortToData(currentDisplayData, sortState.col, sortState.dir);
    }
    const savedScrollLeft = tableContainer ? tableContainer.scrollLeft : 0;
    renderTable(currentDisplayData, []);
    if (tableContainer && savedScrollLeft) {
        tableContainer.scrollLeft = savedScrollLeft;
        if (headerContainer) { headerContainer.scrollLeft = savedScrollLeft; }
    }
    if (filtersActive) { buildFilterRow(); } // reset input values
    updateFilterBtnState();
}

function updateFilterBtnState() {
    if (!filterBtn) { return; }
    const hasActiveFilters = Object.values(columnFilters).some(v => v.trim() !== '');
    if (hasActiveFilters) {
        filterBtn.classList.add('filter-btn-active');
        filterBtn.title = 'Filters active — click to toggle filter row';
    } else {
        filterBtn.classList.remove('filter-btn-active');
        filterBtn.title = 'Toggle column filters';
    }
}

if (filterBtn) {
    filterBtn.addEventListener('click', () => {
        filtersActive = !filtersActive;
        if (filtersActive) {
            buildFilterRow();
            filterBtn.classList.add('filter-row-open');
            filterBtn.title = 'Hide filter row';
        } else {
            removeFilterRow();
            filterBtn.classList.remove('filter-row-open');
            clearAllFilters();
        }
    });
}

function removeFilterRow() {
    if (!headerTable) { return; }
    const tr = headerTable.querySelector('#filter-tr');
    if (tr) { tr.remove(); }
}

// =============================================================================
// DUPLICATE ROW DETECTION
// =============================================================================

function findDuplicateRows(data) {
    // Returns a Set of 1-based row indices (in data[]) that are duplicates.
    if (!data || data.length < 2) { return new Set(); }
    const seen = new Map(); // serialized row -> first occurrence index
    const dupeIndices = new Set();
    for (let i = 1; i < data.length; i++) {
        const key = data[i].join('\x00'); // use null byte as safe separator
        if (seen.has(key)) {
            dupeIndices.add(i);
            dupeIndices.add(seen.get(key)); // also mark the first occurrence
        } else {
            seen.set(key, i);
        }
    }
    return dupeIndices;
}

// Returns Map<key, originalLineNumbers[]> — groups of duplicate rows with their
// 1-based CSV line numbers (header = line 1, first data row = line 2).
function buildDupeGroups(data) {
    if (!data || data.length < 2) { return new Map(); }
    const seen = new Map(); // key -> [ {lineNum, row} ]
    for (let i = 1; i < data.length; i++) {
        const key = data[i].join('\x00');
        if (!seen.has(key)) { seen.set(key, []); }
        seen.get(key).push({ lineNum: i + 1, row: data[i] }); // line 1 = header
    }
    // Keep only keys with >1 occurrence
    const groups = new Map();
    for (const [key, entries] of seen) {
        if (entries.length > 1) { groups.set(key, entries); }
    }
    return groups;
}

let dupeIndicesGlobal = new Set(); // currently highlighted dupe rows

function runDuplicateDetection() {
    if (isChunkedMode) {
        if (dupesBanner) {
            dupesBanner.innerHTML = '<span>Duplicate detection is not available in Paged View mode.</span>';
            dupesBanner.classList.remove('hidden');
        }
        return;
    }
    const dupeIndices = findDuplicateRows(currentDisplayData);
    dupeIndicesGlobal = dupeIndices;
    dupesMode = dupeIndices.size > 0;

    if (!dupesBanner) { return; }

    if (dupeIndices.size === 0) {
        dupesBanner.innerHTML = '<span class="dupes-none">✓ No duplicate rows found.</span> <button id="dupes-clear-btn" class="dupes-clear-btn">Dismiss</button>';
        dupesBanner.classList.remove('hidden');
    } else {
        const groups = buildDupeGroups(currentDisplayData);
        dupesBanner.innerHTML =
            `<span class="dupes-found">⚠ ${dupeIndices.size} duplicate rows found across ${groups.size} group(s).</span>` +
            ` <button id="dupes-show-only-btn" class="dupes-action-btn">Show only duplicates</button>` +
            (canEditStructure() ? ` <button id="dupes-remove-btn" class="dupes-action-btn" title="Delete repeated rows from the file, keeping the first of each">Remove duplicates</button>` : '') +
            ` <button id="dupes-clear-btn" class="dupes-clear-btn">Dismiss</button>`;
        dupesBanner.classList.remove('hidden');
    }
    const removeBtn = document.getElementById('dupes-remove-btn');
    if (removeBtn) {
        removeBtn.addEventListener('click', () => {
            dismissDupesBanner();
            const n = removeDuplicateRows();
            notify(`Removed ${n.toLocaleString()} duplicate row(s). Press Ctrl+Z to undo.`);
        });
    }
    // Attach banner button handlers
    const clearBtn = document.getElementById('dupes-clear-btn');
    if (clearBtn) { clearBtn.addEventListener('click', dismissDupesBanner); }

    const showOnlyBtn = document.getElementById('dupes-show-only-btn');
    if (showOnlyBtn) {
        showOnlyBtn.addEventListener('click', () => showDupesOnly(currentDisplayData));
    }

    // Re-render to apply highlight classes
    renderTable(currentDisplayData, []);
}

// Build and display the grouped duplicate-only view with a leading # (line number) column.
function showDupesOnly(data) {
    const groups = buildDupeGroups(data);
    if (groups.size === 0) { return; }

    // Build flat display data:
    // Row 0 = header with "#" prepended
    // Then for each group: its rows (with line number prepended), followed by a blank separator row
    const header = data[0];
    const lineNumHeader = ['#', ...header];
    const displayRows = [lineNumHeader];

    let groupIdx = 0;
    for (const entries of groups.values()) {
        for (const { lineNum, row } of entries) {
            displayRows.push([String(lineNum), ...row]);
        }
        // Blank separator between groups (except after the last one)
        groupIdx++;
        if (groupIdx < groups.size) {
            displayRows.push(new Array(lineNumHeader.length).fill(''));
        }
    }

    dupesOnlyMode = true;
    dupesMode = false;
    dupeIndicesGlobal = new Set();
    currentDisplayData = displayRows;
    dupeIndicesGlobal = findDuplicateRows(displayRows);
    dupesMode = true;
    renderTable(displayRows, []);

    if (dupesBanner) {
        const totalRows = displayRows.length - 1 - (groups.size - 1); // subtract separator rows
        dupesBanner.innerHTML =
            `<span class="dupes-found">Showing ${totalRows} duplicate rows in ${groups.size} group(s).</span>` +
            ` <button id="dupes-reset-btn" class="dupes-action-btn">Show all rows</button>` +
            ` <button id="dupes-clear-btn" class="dupes-clear-btn">Dismiss</button>`;
        const resetBtn = document.getElementById('dupes-reset-btn');
        if (resetBtn) { resetBtn.addEventListener('click', resetFromDupes); }
        const cb = document.getElementById('dupes-clear-btn');
        if (cb) { cb.addEventListener('click', dismissDupesBanner); }
    }
}

function dismissDupesBanner() {
    dupesMode = false;
    dupesOnlyMode = false;
    dupeIndicesGlobal = new Set();
    if (dupesBanner) { dupesBanner.classList.add('hidden'); }
    if (dupesBtn) { dupesBtn.classList.remove('dupes-btn-active'); }
    // If we were in dupes-only mode, restore the full dataset
    currentDisplayData = originalRawData.slice();
    if (sortState.col >= 0 && sortState.dir !== 'none') {
        currentDisplayData = applySortToData(currentDisplayData, sortState.col, sortState.dir);
    }
    renderTable(currentDisplayData, []);
}

function resetFromDupes() {
    dupesMode = false;
    dupesOnlyMode = false;
    dupeIndicesGlobal = new Set();
    currentDisplayData = originalRawData.slice();
    if (sortState.col >= 0 && sortState.dir !== 'none') {
        currentDisplayData = applySortToData(currentDisplayData, sortState.col, sortState.dir);
    }
    renderTable(currentDisplayData, []);
    if (dupesBanner) { dupesBanner.classList.add('hidden'); }
    if (dupesBtn) { dupesBtn.classList.remove('dupes-btn-active'); }
}

if (dupesBtn) {
    dupesBtn.addEventListener('click', () => {
        if (dupesMode) {
            dismissDupesBanner();
        } else {
            dupesBtn.classList.add('dupes-btn-active');
            runDuplicateDetection();
        }
    });
}

// =============================================================================
// CORE LOGIC
// =============================================================================

async function updateContent(text, config) {
    currentConfig = config;
    // A newer load (e.g. switching to Paged View from the slow-load prompt)
    // supersedes this one: stop parsing and leave the state alone.
    const gen = loadGeneration;
    const extracted = extractCommentLines(text, commentPrefixOf(config));
    const parsed = await parseCSV(extracted.text, detectedDelimiter, undefined, () => gen !== loadGeneration);
    if (parsed.cancelled || gen !== loadGeneration) { return; }
    const { data, errors } = parsed;
    rowComments = new Map();
    extracted.comments.forEach((lines, i) => rowComments.set(data[i] || 'end', lines));

    // No header row in the file: inject a synthetic one so data[0] stays the header.
    if (!hasHeaders && data.length > 0) {
        data.unshift(syntheticHeader(data));
    }

    await showData(data, errors);
}

/** Make `data` (row 0 = header) the file's rows and render it, resetting sort, filters and duplicate state. */
async function showData(data, errors) {
    originalRawData = data;
    currentDisplayData = data;
    originalDataObjects = [];

    // Infer column types after parsing
    columnTypes = inferColumnTypes(data);

    // Reset sort state on fresh data
    sortState = { col: -1, dir: 'none' };
    frozenCols = new Set();

    // Reset filter and dupe state on fresh data
    columnFilters = {};
    filtersActive = false;
    dupesMode = false;
    dupesOnlyMode = false;
    dupeIndicesGlobal = new Set();
    removeFilterRow();
    if (filterBtn) { filterBtn.classList.remove('filter-row-open', 'filter-btn-active'); }
    if (dupesBanner) { dupesBanner.classList.add('hidden'); }
    if (dupesBtn) { dupesBtn.classList.remove('dupes-btn-active'); }

    const columns = data.length > 0 ? data[0].map(c => {
        return /^[a-zA-Z0-9_]+$/.test(c) ? c : `[${c.replace(/\]/g, ']]')}]`;
    }) : [];
    
    autocompleteOptions = [...sqlKeywords, ...columns];

    await renderTable(data, errors);
}

// --- Autocomplete Helpers ---

function addActive(x) {
    if (!x) return false;
    removeActive(x);
    if (currentFocus < 0 || currentFocus >= x.length) return; 
    x[currentFocus].classList.add("autocomplete-active");
    x[currentFocus].scrollIntoView({ block: 'nearest' });
}

function removeActive(x) {
    for (var i = 0; i < x.length; i++) {
        x[i].classList.remove("autocomplete-active");
    }
}

function closeAllLists(elmnt) {
    const x = document.getElementsByClassName("autocomplete-items");
    for (let i = 0; i < x.length; i++) {
        if (elmnt != x[i] && elmnt != queryInput) {
            x[i].parentNode.removeChild(x[i]);
        }
    }
}

function insertValue(val) {
    const cursor = queryInput.selectionStart;
    const text = queryInput.value;
    const textBefore = text.substring(0, cursor);
    const match = textBefore.match(/([a-zA-Z0-9_[\]]+)$/);
    if (match) {
        const wordToReplace = match[0];
        const newTextBefore = textBefore.substring(0, textBefore.length - wordToReplace.length);
        const textAfter = text.substring(cursor);
        queryInput.value = newTextBefore + val + textAfter;
        queryInput.selectionStart = queryInput.selectionEnd = newTextBefore.length + val.length;
    }
}

function sharedStart(array){
    const A = array.concat().sort();
    const a1 = A[0], a2 = A[A.length-1];
    let L = a1.length, i = 0;
    while(i<L && a1.charAt(i).toLowerCase()=== a2.charAt(i).toLowerCase()) i++;
    return a1.substring(0, i);
}

// =============================================================================
// SQL QUERY ENGINE
// =============================================================================

function runQuery() {
    const query = queryInput.value.trim();
    if (!query) return;

    const normalizedQuery = query.replace(/\/\*[\s\S]*?\*\//g, '').trim();
    if (!/^SELECT\s/i.test(normalizedQuery)) {
        errorContainer.textContent = "Query Error: Only SELECT queries are allowed.";
        errorContainer.classList.remove('hidden');
        return;
    }
    // Block semicolons (prevent multi-statement injection)
    if (/;/.test(normalizedQuery)) {
        errorContainer.textContent = "Query Error: Semicolons are not allowed in queries.";
        errorContainer.classList.remove('hidden');
        return;
    }
    const blockedPattern = /\b(INSERT|UPDATE|DELETE|DROP|CREATE|ALTER|TRUNCATE|EXEC|EXECUTE|INTO|ATTACH|DETACH|SOURCE|PRAGMA|SHOW\s+TABLES|SHOW\s+DATABASES|SET\s+OPTION)\b/i;
    if (blockedPattern.test(normalizedQuery)) {
        errorContainer.textContent = "Query Error: Data modification statements are not allowed.";
        errorContainer.classList.remove('hidden');
        return;
    }
    // Detect double-quoted string literals (invalid in AlaSQL — use single quotes)
    // Match a " that is not part of a bracket-quoted identifier like [col]
    if (/(?<!\])"(?!\[)/.test(normalizedQuery.replace(/\[[^\]]*\]/g, ''))) {
        errorContainer.textContent = "Query Error: Use single quotes for string values, not double quotes. Example: WHERE [Column]='value'";
        errorContainer.classList.remove('hidden');
        return;
    }

    if (queryHistory.length === 0 || queryHistory[0] !== query) {
        queryHistory.unshift(query);
        if (queryHistory.length > 50) queryHistory.pop();
    }
    historyIndex = -1;
    historyDraft = '';
    closeHistoryList();

    showLoader();

    setTimeout(async () => {
        try {
            if (originalDataObjects.length === 0 && originalRawData.length > 0) {
                // The whole dataset is sent to the extension host in one message.
                // Past the limit that message can't be built (V8 string ceiling)
                // or exhausts memory, crashing the webview — so refuse up front.
                const payloadBytes = estimateSqlPayloadBytes(originalRawData);
                if (payloadBytes > sqlPayloadLimit) {
                    const mb = (n) => Math.round(n / (1024 * 1024)) + 'MB';
                    errorContainer.textContent =
                        `Query Error: This file is too large for SQL — a query needs about ${mb(payloadBytes)} of data, ` +
                        `and the limit on this machine is ${mb(sqlPayloadLimit)}. ` +
                        `Use Filter to narrow rows, or reopen the file with Show Head / Show Tail to query a sample.`;
                    errorContainer.classList.remove('hidden');
                    hideLoader();
                    return;
                }
                originalDataObjects = await dataToObjects(originalRawData);
            }

            // Execute query on the extension host (avoids unsafe-eval in CSP).
            vscode.postMessage({ type: 'runQuery', query, data: originalDataObjects });
            // Result handled asynchronously via 'queryResult' / 'queryError' messages.
        } catch (e) {
            errorContainer.textContent = "Query Error: " + e.message;
            errorContainer.classList.remove('hidden');
            hideLoader();
        }
    }, 50);
}

function resetQuery() {
    queryInput.value = '';
    historyIndex = -1;
    historyDraft = '';
    closeHistoryList();
    showLoader();
    sortState = { col: -1, dir: 'none' };
    setTimeout(async () => {
        try {
            currentDisplayData = originalRawData;
            columnTypes = inferColumnTypes(originalRawData);
            await renderTable(originalRawData, []);
            errorContainer.classList.add('hidden');
        } finally {
            hideLoader();
        }
    }, 50);
}

function serializeToCSV(data) {
    return data.map(row =>
        row.map(cell => {
            const s = cell == null ? '' : String(cell);
            return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
        }).join(',')
    ).join('\n');
}

// =============================================================================
// EXPORT
// =============================================================================

function dataToJSON(data) {
    if (!data || data.length === 0) { return '[]'; }
    const headers = data[0];
    const rows = data.slice(1).map(row => {
        const obj = {};
        headers.forEach((h, i) => {
            obj[h || `Column ${i + 1}`] = row[i] ?? '';
        });
        return obj;
    });
    return JSON.stringify(rows, null, 2);
}

function escapeMarkdownCell(value) {
    const s = value == null ? '' : String(value);
    // Escape backslashes first so a literal backslash preceding a pipe
    // doesn't combine with the pipe-escaping backslash below into `\\|`,
    // which Markdown reads as an escaped backslash followed by an
    // unescaped (table-breaking) pipe.
    return s.replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/\r?\n/g, '<br>');
}

function dataToMarkdownTable(data) {
    if (!data || data.length === 0) { return ''; }
    const headers = data[0];
    const lines = [
        '| ' + headers.map(escapeMarkdownCell).join(' | ') + ' |',
        '| ' + headers.map(() => '---').join(' | ') + ' |'
    ];
    for (let i = 1; i < data.length; i++) {
        lines.push('| ' + data[i].map(escapeMarkdownCell).join(' | ') + ' |');
    }
    return lines.join('\n');
}

function dataToHTMLTable(data) {
    const headers = data && data.length > 0 ? data[0] : [];
    const headHtml = '<tr>' + headers.map(h => `<th>${escapeHtml(h)}</th>`).join('') + '</tr>';
    const bodyHtml = (data || []).slice(1).map(row =>
        '<tr>' + row.map(c => `<td>${escapeHtml(c)}</td>`).join('') + '</tr>'
    ).join('\n');
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<title>Exported Data</title>
<style>
  body { font-family: sans-serif; padding: 16px; }
  table { border-collapse: collapse; width: 100%; }
  th, td { border: 1px solid #ccc; padding: 6px 10px; text-align: left; }
  th { background: #f0f0f0; }
  tr:nth-child(even) { background: #fafafa; }
</style>
</head>
<body>
<table>
<thead>
${headHtml}
</thead>
<tbody>
${bodyHtml}
</tbody>
</table>
</body>
</html>
`;
}

// =============================================================================
// QUICK CHART — bar or line chart of the current view
// =============================================================================

const CHART_MAX_BARS = 30;
const CHART_MAX_POINTS = 500;

/**
 * Points for a chart of `data` (row 0 = header). yCol -1 counts rows instead of reading a column.
 * Bar: one bar per distinct X value in first-seen order (so a SQL ORDER BY is kept), Y summed.
 * Line: one point per row in view order, thinned evenly past CHART_MAX_POINTS.
 * Rows whose Y is not a number are skipped and counted.
 */
function chartSeries(data, xCol, yCol, type) {
    const groups = new Map();
    const rows = [];
    let skipped = 0;
    for (let i = 1; i < data.length; i++) {
        const row = data[i];
        const label = row[xCol] == null ? '' : String(row[xCol]);
        let value = 1;
        if (yCol >= 0) {
            const raw = row[yCol] == null ? '' : String(row[yCol]).trim();
            value = raw === '' ? NaN : Number(raw);
            if (!Number.isFinite(value)) { skipped++; continue; }
        }
        if (type === 'bar') { groups.set(label, (groups.get(label) || 0) + value); }
        else { rows.push({ label, value }); }
    }
    if (type === 'bar') {
        const all = [...groups].map(([label, value]) => ({ label, value }));
        return { points: all.slice(0, CHART_MAX_BARS), total: all.length, skipped };
    }
    const step = Math.max(1, Math.ceil(rows.length / CHART_MAX_POINTS));
    return { points: rows.filter((_, i) => i % step === 0), total: rows.length, skipped };
}

/** SVG markup for chartSeries points. Hover text rides on rect[data-tip], like the histograms. */
function chartSvg(points, type) {
    const W = 640, H = 300, L = 64, R = 12, T = 12, B = 70;
    const plotW = W - L - R;
    const plotH = H - T - B;
    let min = 0;
    let max = 0;
    points.forEach(p => { if (p.value < min) { min = p.value; } if (p.value > max) { max = p.value; } });
    const span = (max - min) || 1;
    const yOf = v => T + plotH * (1 - (v - min) / span);
    const slot = plotW / Math.max(1, points.length);
    const n = v => v.toFixed(1);
    const tip = p => escapeHtml(`${p.label}: ${fmtNum(p.value)}`);
    let marks = '';
    if (type === 'bar') {
        points.forEach((p, i) => {
            const y0 = yOf(0);
            const y1 = yOf(p.value);
            marks += `<rect class="chart-bar" x="${n(L + i * slot + slot * 0.1)}" y="${n(Math.min(y0, y1))}" width="${n(slot * 0.8)}" height="${n(Math.max(1, Math.abs(y1 - y0)))}" data-tip="${tip(p)}"></rect>`;
        });
    } else {
        const xy = points.map((p, i) => `${n(L + i * slot + slot / 2)},${n(yOf(p.value))}`).join(' ');
        marks += `<polyline class="chart-line" points="${xy}"></polyline>`;
        // Full-height invisible strips give each point a hover target.
        points.forEach((p, i) => {
            marks += `<rect class="chart-hit" x="${n(L + i * slot)}" y="${T}" width="${n(slot)}" height="${plotH}" data-tip="${tip(p)}"></rect>`;
        });
    }
    // Axes: a zero line, min/max on Y, and up to 12 evenly spaced X labels.
    let axes = `<line class="chart-axis" x1="${L}" y1="${n(yOf(0))}" x2="${W - R}" y2="${n(yOf(0))}"></line>`;
    [...new Set([min, 0, max])].forEach(v => {
        axes += `<text class="chart-label" x="${L - 6}" y="${n(yOf(v) + 3)}" text-anchor="end">${escapeHtml(fmtNum(v))}</text>`;
    });
    const labelStep = Math.max(1, Math.ceil(points.length / 12));
    points.forEach((p, i) => {
        if (i % labelStep !== 0) { return; }
        const x = n(L + i * slot + slot / 2);
        const y = T + plotH + 12;
        const text = p.label.length > 12 ? p.label.slice(0, 11) + '…' : p.label;
        axes += `<text class="chart-label" x="${x}" y="${y}" text-anchor="end" transform="rotate(-40 ${x} ${y})">${escapeHtml(text)}</text>`;
    });
    return `<svg viewBox="0 0 ${W} ${H}" class="quick-chart" role="img" aria-label="Chart of the current view" xmlns="http://www.w3.org/2000/svg">${axes}${marks}</svg>`;
}

function drawChart() {
    if (!chartArea || !chartNote) { return; }
    const header = currentDisplayData[0] || [];
    const type = chartTypeSelect.value === 'line' ? 'line' : 'bar';
    const xCol = Number(chartXSelect.value);
    const yCol = Number(chartYSelect.value);
    const { points, total, skipped } = chartSeries(currentDisplayData, xCol, yCol, type);
    chartArea.innerHTML = points.length ? chartSvg(points, type) : '';
    const notes = [];
    if (points.length === 0) {
        notes.push('No numbers to chart in that Y column.');
    } else if (type === 'bar') {
        notes.push(yCol >= 0 ? `Sum of ${header[yCol]} by ${header[xCol]}.` : `Rows per ${header[xCol]}.`);
        if (total > points.length) { notes.push(`Showing the first ${points.length} of ${total.toLocaleString()} groups; sort the view, or use SQL with ORDER BY and LIMIT, to choose which.`); }
    } else if (total > points.length) {
        notes.push(`Showing ${points.length} of ${total.toLocaleString()} rows, evenly spaced.`);
    }
    if (skipped && points.length) { notes.push(`${skipped.toLocaleString()} row(s) without a number in Y were skipped.`); }
    chartNote.textContent = notes.join(' ');
}

function openChartModal() {
    if (!chartModal || currentDisplayData.length < 2) { return; }
    const header = currentDisplayData[0];
    // A column counts as numeric when its first 50 non-empty cells are all numbers.
    const isNumeric = col => {
        let seen = 0;
        for (let i = 1; i < currentDisplayData.length && seen < 50; i++) {
            const raw = currentDisplayData[i][col] == null ? '' : String(currentDisplayData[i][col]).trim();
            if (raw === '') { continue; }
            if (!Number.isFinite(Number(raw))) { return false; }
            seen++;
        }
        return seen > 0;
    };
    const options = header.map((name, i) => `<option value="${i}">${escapeHtml(name || `Column ${i + 1}`)}</option>`).join('');
    chartXSelect.innerHTML = options;
    chartYSelect.innerHTML = '<option value="-1">Count of rows</option>' + options;
    // Default: first text column across, first numeric column up (or a row count when there is none).
    const numeric = header.map((_, i) => i).filter(isNumeric);
    const xCol = Math.max(0, header.findIndex((_, i) => !numeric.includes(i)));
    const yCol = numeric.find(i => i !== xCol);
    chartXSelect.value = String(xCol);
    chartYSelect.value = String(yCol === undefined ? -1 : yCol);
    chartModal.classList.remove('hidden');
    drawChart();
}

function closeChartModal() {
    if (chartModal) { chartModal.classList.add('hidden'); }
}

if (chartBtn && chartModal) {
    chartBtn.addEventListener('click', () => {
        if (chartModal.classList.contains('hidden')) { openChartModal(); } else { closeChartModal(); }
    });
    [chartTypeSelect, chartXSelect, chartYSelect].forEach(el => el.addEventListener('change', drawChart));
    document.getElementById('chart-modal-close').addEventListener('click', closeChartModal);
    chartModal.addEventListener('click', (e) => { if (e.target === chartModal) { closeChartModal(); } });
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape') { closeChartModal(); } });
}

function openExportModal() {
    if (exportModal) { exportModal.classList.remove('hidden'); }
}

function closeExportModal() {
    if (exportModal) { exportModal.classList.add('hidden'); }
}

if (exportBtn) {
    exportBtn.addEventListener('click', () => {
        if (!exportModal) { return; }
        if (exportModal.classList.contains('hidden')) { openExportModal(); } else { closeExportModal(); }
    });
}
if (exportModalCloseBtn) {
    exportModalCloseBtn.addEventListener('click', closeExportModal);
}
document.addEventListener('click', (e) => {
    if (exportModal && !exportModal.classList.contains('hidden')) {
        if (!exportModal.contains(e.target) && e.target !== exportBtn) {
            closeExportModal();
        }
    }
});
document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && exportModal && !exportModal.classList.contains('hidden')) {
        closeExportModal();
    }
});

document.querySelectorAll('.export-format-btn').forEach(btn => {
    btn.addEventListener('click', () => {
        const scope = btn.dataset.scope; // 'full' | 'view'
        const format = btn.dataset.format; // 'csv' | 'json' | 'markdown' | 'html'
        let data = scope === 'full' ? originalRawData : currentDisplayData;
        if (!data || data.length === 0) { return; }
        // CSV exports of headerless files must not include the synthetic header.
        // (JSON/Markdown/HTML keep the synthetic names as keys/headings.)
        if (!hasHeaders && format === 'csv') {
            data = data.slice(1);
            if (data.length === 0) { return; }
        }

        let content;
        switch (format) {
            case 'json': content = dataToJSON(data); break;
            case 'markdown': content = dataToMarkdownTable(data); break;
            case 'html': content = dataToHTMLTable(data); break;
            case 'csv': default: content = serializeToCSV(data); break;
        }
        vscode.postMessage({ type: 'exportData', format, scope, content });
        closeExportModal();
    });
});

async function dataToObjects(data) {
    if (data.length < 2) return [];
    const headers = data[0];
    const safeHeaders = headers.map(h => DANGEROUS_KEYS.has(h) ? `_${h}` : h);
    const objects = [];
    for (let i = 1; i < data.length; i++) {
        const row = data[i];
        const obj = Object.create(null);
        safeHeaders.forEach((h, index) => {
            const val = row[index];
            // Coerce numeric strings to numbers so AlaSQL aggregates (AVG, SUM, etc.) work correctly.
            if (val != null && val.trim() !== '' && !isNaN(Number(val.trim()))) {
                obj[h] = Number(val.trim());
            } else {
                obj[h] = val;
            }
        });
        objects.push(obj);

        if (i % 5000 === 0) {
            await new Promise(resolve => setTimeout(resolve, 0));
        }
    }
    return objects;
}

/**
 * Estimate the JSON size of the SQL message that dataToObjects + postMessage
 * would produce, from an evenly spaced sample of rows — milliseconds even for
 * millions of rows, and without building the objects.
 */
function estimateSqlPayloadBytes(data, sampleSize) {
    if (!data || data.length < 2) return 0;
    const headers = data[0];
    const rowCount = data.length - 1;
    const step = Math.max(1, Math.floor(rowCount / (sampleSize || 1000)));
    let sampled = 0;
    let bytes = 0;
    for (let i = 1; i < data.length; i += step) {
        const row = data[i];
        const obj = {};
        for (let j = 0; j < headers.length; j++) {
            const val = row[j];
            obj[headers[j]] = (val != null && val.trim() !== '' && !isNaN(Number(val.trim()))) ? Number(val.trim()) : val;
        }
        bytes += JSON.stringify(obj).length + 1;
        sampled++;
    }
    return Math.ceil((bytes / sampled) * rowCount);
}

function objectsToData(objects) {
    if (objects.length === 0) return [];
    const headers = Object.keys(objects[0]);
    const data = [headers];
    objects.forEach(obj => {
        const row = headers.map(h => obj[h] == null ? '' : String(obj[h]));
        data.push(row);
    });
    return data;
}

// =============================================================================
// CSV PARSER — now accepts a delimiter parameter
// =============================================================================

// isCancelled (optional): checked at each yield point; when it returns true the
// parse stops early and resolves to { data: [], errors: [], cancelled: true }.
async function parseCSV(text, delimiter, isRegex, isCancelled) {
    let delim = delimiter || detectedDelimiter || ',';
    const useRegex = (isRegex === undefined) ? delimiterIsRegex : isRegex;

    // Multi-character and regex delimiters are rewritten to a single sentinel
    // character up front so the hot loop below stays a single-char scanner.
    if (useRegex || delim.length > 1) {
        const normalized = normalizeForFastParse(text, delim, useRegex);
        if (normalized.error) {
            return { data: [], errors: [{ line: 1, message: normalized.error }] };
        }
        text = normalized.text;
        delim = normalized.delim;
    }

    const data = [];
    const errors = [];
    let currentRow = [];
    let fieldStart = 0;
    let inQuotes = false;
    const len = text.length;

    for (let i = 0; i < len; i++) {
        const char = text[i];

        if (i % 500000 === 0 && i > 0) {
            await new Promise(resolve => setTimeout(resolve, 0));
            if (isCancelled && isCancelled()) {
                return { data: [], errors: [], cancelled: true };
            }
        }

        if (inQuotes) {
            if (char === '"') {
                if (i + 1 < len && text[i + 1] === '"') {
                    i++;
                } else {
                    inQuotes = false;
                }
            }
        } else {
            if (char === '"') {
                inQuotes = true;
            } else if (char === delim) {
                let field = text.slice(fieldStart, i);
                if (field.startsWith('"') && field.endsWith('"')) {
                    field = field.slice(1, -1).replace(/""/g, '"');
                }
                currentRow.push(field);
                fieldStart = i + 1;
            } else if (char === '\n') {
                let field = text.slice(fieldStart, i);
                if (field.startsWith('"') && field.endsWith('"')) {
                    field = field.slice(1, -1).replace(/""/g, '"');
                }
                currentRow.push(field);
                data.push(currentRow);
                currentRow = [];
                fieldStart = i + 1;
            } else if (char === '\r') {
                let field = text.slice(fieldStart, i);
                if (field.startsWith('"') && field.endsWith('"')) {
                    field = field.slice(1, -1).replace(/""/g, '"');
                }
                currentRow.push(field);
                data.push(currentRow);
                currentRow = [];
                if (i + 1 < len && text[i + 1] === '\n') {
                    i++;
                }
                fieldStart = i + 1;
            }
        }
    }
    
    if (fieldStart < len || text.endsWith(delim)) {
        let field = text.slice(fieldStart);
        if (field.startsWith('"') && field.endsWith('"')) {
            field = field.slice(1, -1).replace(/""/g, '"');
        }
        currentRow.push(field);
        data.push(currentRow);
    }

    if (inQuotes) {
        errors.push({
            line: data.length + 1,
            message: `Row ${data.length + 1}: Unclosed quote detected.`
        });
    }

    if (data.length > 0) {
        const headerLength = data[0].length;
        data.forEach((row, index) => {
            if (row.length !== headerLength) {
                errors.push({
                    line: index + 1,
                    message: `Row ${index + 1}: Expected ${headerLength} columns, found ${row.length}.`
                });
            }
        });
    }

    return { data, errors };
}

let saveTimeout;
function debounceSave() {
    // A regex delimiter has no inverse — re-joining fields would silently rewrite
    // the file with a delimiter the user never chose. Editing is disabled in that
    // mode, but guard the write path too.
    if (delimiterIsLossy()) { return; }
    clearTimeout(saveTimeout);
    saveTimeout = setTimeout(() => {
        // Never write the synthetic header row back to the file
        const rows = hasHeaders ? originalRawData : originalRawData.slice(1);
        const csvContent = dataToCSV(rows, detectedDelimiter, true);
        vscode.postMessage({
            type: 'edit',
            text: csvContent
        });
    }, 300);
}

async function onCellChange(e) {
    const cell = e.target;
    const scrollTop = tableContainer.scrollTop;
    const dataRowCount = currentDisplayData.length - 1;
    const startRow = Math.max(1, scrollTopToRow(scrollTop, dataRowCount));
    const buffer = 10;
    const renderStart = Math.max(1, startRow - buffer);
    
    const rowInDisplay = renderStart + cell.parentElement.rowIndex;
    const col = cell.cellIndex;
    const newValue = cell.textContent;

    if (currentDisplayData[rowInDisplay] && currentDisplayData[rowInDisplay][col] === newValue) return;
    if (!currentDisplayData[rowInDisplay]) return;

    currentDisplayData[rowInDisplay][col] = newValue;
    debounceSave();
}

/** withComments: put the file's comment lines back (saving); exports leave them out. */
function dataToCSV(data, delimiter, withComments) {
    const delim = delimiter || ',';
    // Preserve the original file's line endings (CRLF vs LF).
    const lineEnding = currentText && currentText.includes('\r\n') ? '\r\n' : '\n';
    const lines = data.map(row => {
        const comments = withComments && rowComments.get(row);
        return (comments ? comments.join(lineEnding) + lineEnding : '') + row.map((cell, index) => {
            const text = cell || '';
            const prefix = withComments && commentPrefixOf(currentConfig);
            if ((index === 0 && prefix && text.startsWith(prefix)) || text.includes(delim) || text.includes('"') || text.includes('\n') || text.includes('\r')) {
                return `"${text.replace(/"/g, '""')}"`;
            }
            return text;
        }).join(delim);
    });
    const trailing = withComments && rowComments.get('end');
    if (trailing) { lines.push(trailing.join(lineEnding)); }
    return lines.join(lineEnding);
}

/** Width that fits the header and the first 100 data rows, capped at 600px. */
function autoColumnWidth(data, colIndex) {
    let maxWidth = data[0] && data[0][colIndex] ? data[0][colIndex].length : 0;
    data.slice(1, 101).forEach(row => {
        const cellLength = row[colIndex] ? row[colIndex].length : 0;
        if (cellLength > maxWidth) maxWidth = cellLength;
    });
    const charWidth = 9;
    const padding = 24;
    return Math.max(MIN_COL_WIDTH, Math.min(600, (maxWidth * charWidth) + padding));
}

/** Set one column's width in place, without re-rendering the grid. */
function setColumnWidth(colIndex, px) {
    const width = Math.round(Math.max(MIN_COL_WIDTH, Math.min(MAX_COL_WIDTH, px)));
    columnWidths[colIndex] = width;
    // Frozen columns sit in the overlay; when any exist the main colgroups start with one spacer <col>.
    let colPos = frozenCols.size ? 1 : 0;
    for (let i = 0; i < colIndex; i++) { if (!frozenCols.has(i)) { colPos++; } }
    const total = shownTableWidth();
    [headerTable, table].forEach(t => {
        if (!t) { return; }
        const col = t.querySelectorAll('colgroup > col')[colPos];
        if (col) { col.style.width = width + 'px'; }
        t.style.width = total + 'px';
    });
}

/** Drag a header's right edge to resize its column. */
function startColumnResize(e, colIndex) {
    e.preventDefault();
    e.stopPropagation();
    const startX = e.clientX;
    const startWidth = columnWidths[colIndex];
    document.body.classList.add('col-resizing');
    const onMove = ev => setColumnWidth(colIndex, startWidth + ev.clientX - startX);
    const onUp = () => {
        document.removeEventListener('mousemove', onMove);
        document.removeEventListener('mouseup', onUp);
        document.body.classList.remove('col-resizing');
        userColWidths[colIndex] = columnWidths[colIndex];
    };
    document.addEventListener('mousemove', onMove);
    document.addEventListener('mouseup', onUp);
}

/** Width of the main tables: every column except the hidden ones. */
function shownTableWidth() {
    return columnWidths.reduce((sum, w, i) => sum + (hiddenCols.has(i) ? 0 : w), 0);
}

/**
 * Mark the cells of hidden columns in the header, filter row and rendered body rows.
 * The cells stay in the DOM, so column indices, colours and editing are unaffected.
 */
function applyHiddenColumns() {
    const tables = [headerTable, table].filter(Boolean);
    tables.forEach(t => t.querySelectorAll('.col-hidden').forEach(el => el.classList.remove('col-hidden')));
    if (hiddenCols.size === 0) { return; }
    // Frozen columns sit in the overlay; when any exist each main row starts with one spacer cell.
    let pos = frozenCols.size ? 1 : 0;
    const selectors = [];
    for (let c = 0; c < columnWidths.length; c++) {
        if (frozenCols.has(c)) { continue; }
        pos++;
        if (hiddenCols.has(c)) { selectors.push(`tr > :nth-child(${pos})`, `col:nth-child(${pos})`); }
    }
    if (selectors.length === 0) { return; }
    tables.forEach(t => t.querySelectorAll(selectors.join(',')).forEach(el => el.classList.add('col-hidden')));
}

function createColGroup(widths) {
    const colgroup = document.createElement('colgroup');
    widths.forEach(w => {
        const col = document.createElement('col');
        col.style.width = w + 'px';
        colgroup.appendChild(col);
    });
    return colgroup;
}

// =============================================================================
// RENDER TABLE — with type badges, sort headers, frozen columns
// =============================================================================

async function renderTable(data, errors) {
    if (!table || !virtualSpacer) return;

    if (errors.length > 0) {
        const errorMessages = errors.map(e => typeof e === 'string' ? e : e.message);
        errorContainer.textContent = "CSV Parsing Errors:\n" + errorMessages.slice(0, 10).join('\n') + (errorMessages.length > 10 ? `\n...and ${errorMessages.length - 10} more.` : '');
        // Let the user inspect the raw line and fix it in a real editor
        errorContainer.appendChild(makeOpenAsTextButton());
        errorContainer.classList.remove('hidden');
    } else {
        if (errors.length === 0 && !errorContainer.textContent.startsWith("Query Error")) {
             errorContainer.classList.add('hidden');
        }
    }

    updateErrorRuler(errors, data.length);

    // Remove any existing frozen table overlay
    const existingFrozen = document.getElementById('frozen-overlay');
    if (existingFrozen) { existingFrozen.remove(); }

    // Detach the filter row before wiping the header so we can reattach it
    // afterwards without rebuilding — this preserves focus during keystroke filtering.
    const existingFilterTr = headerTable ? headerTable.querySelector('#filter-tr') : null;
    if (existingFilterTr) { existingFilterTr.remove(); }

    if (headerTable) headerTable.innerHTML = '';
    table.innerHTML = '';
    
    if (data.length === 0) {
        virtualSpacer.style.height = '0px';
        updateRowCountBadge();
        return;
    }

    if (currentConfig.alternatingRows) {
        table.classList.add('alternating-rows');
    } else {
        table.classList.remove('alternating-rows');
    }

    const headerRow = data[0] || [];
    // Hidden columns are tracked by index, so they hold only while the header row is the same.
    const headerKey = headerRow.join('\x00');
    if (headerKey !== hiddenColsKey) { hiddenCols.clear(); hiddenColsKey = headerKey; }
    const frozenArr = [...frozenCols].sort((a, b) => a - b);
    const hasFrozen = frozenArr.length > 0;

    // Apply current sort
    let displayData = data;
    if (sortState.col >= 0 && sortState.dir !== 'none') {
        displayData = applySortToData(data, sortState.col, sortState.dir);
        currentDisplayData = displayData;
    }
    
    // Calculate Column Widths (sample first 100 rows).
    // Skip recalculation when filters are active — preserve the widths from the
    // full dataset so filter fields stay aligned even with zero result rows.
    const hasExistingWidths = filtersActive && columnWidths.length === headerRow.length;
    if (!hasExistingWidths) {
        if (userColWidthsCols !== headerRow.length) { userColWidths = {}; userColWidthsCols = headerRow.length; }
        columnWidths = headerRow.map((h, colIndex) => userColWidths[colIndex] || autoColumnWidth(displayData, colIndex));
    }

    // Widths for visible (non-frozen) columns
    const visibleWidths = columnWidths.filter((_, i) => !frozenCols.has(i));
    const frozenWidths = frozenArr.map(i => columnWidths[i]);

    const frozenTotalWidth = frozenWidths.reduce((a, b) => a + b, 0);

    // Build colgroup for main tables.
    // When frozen: prepend one spacer <col> that is exactly frozenTotalWidth wide,
    // followed by the visible column widths. This keeps header and body perfectly aligned
    // without relying on padding-left (which has cross-browser scroll quirks).
    function buildMainColGroup() {
        const colgroup = document.createElement('colgroup');
        if (hasFrozen) {
            const spacerCol = document.createElement('col');
            spacerCol.style.width = frozenTotalWidth + 'px';
            colgroup.appendChild(spacerCol);
        }
        visibleWidths.forEach(w => {
            const col = document.createElement('col');
            col.style.width = w + 'px';
            colgroup.appendChild(col);
        });
        return colgroup;
    }

    // Add colgroups to both tables for perfect alignment
    if (headerTable) headerTable.appendChild(hasFrozen ? buildMainColGroup() : createColGroup(columnWidths));
    table.appendChild(hasFrozen ? buildMainColGroup() : createColGroup(columnWidths));

    // Frozen or not, the main tables span every column that is not hidden.
    const mainTableWidth = shownTableWidth();
    if (headerTable) headerTable.style.width = mainTableWidth + 'px';
    table.style.width = mainTableWidth + 'px';

    // No padding-left needed — the spacer col handles the offset.
    const scrollbarWidth = tableContainer.offsetWidth - tableContainer.clientWidth;
    if (headerContainer) {
        headerContainer.style.paddingRight = scrollbarWidth + 'px';
        headerContainer.style.paddingLeft = '0';
    }
    if (tableContainer) {
        tableContainer.style.paddingLeft = '0';
    }

    // Build Header Table
    const thead = document.createElement('thead');
    const trHead = document.createElement('tr');

    // Spacer th to reserve space under the frozen overlay
    if (hasFrozen) {
        const spacerTh = document.createElement('th');
        spacerTh.style.width = frozenTotalWidth + 'px';
        spacerTh.style.minWidth = frozenTotalWidth + 'px';
        spacerTh.style.padding = '0';
        spacerTh.style.border = 'none';
        spacerTh.setAttribute('aria-hidden', 'true');
        trHead.appendChild(spacerTh);
    }
    headerRow.forEach((colName, index) => {
        if (frozenCols.has(index)) { return; } // frozen headers rendered separately
        const th = document.createElement('th');
        th.dataset.colIndex = index;

        // In dupes-only mode, column 0 is the line-number pin — render simply
        if (dupesOnlyMode && index === 0) {
            th.className = 'dupe-linenum-header';
            th.textContent = '#';
            trHead.appendChild(th);
            return;
        }

        // Type badge
        const type = columnTypes[index] || 'string';
        const badgeSpan = document.createElement('span');
        badgeSpan.className = `type-badge type-${type}`;
        badgeSpan.textContent = TYPE_BADGES[type] || 'abc';
        badgeSpan.title = TYPE_TITLES[type] || 'String';
        th.appendChild(badgeSpan);

        // Column name
        const nameSpan = document.createElement('span');
        nameSpan.className = 'col-name-text';
        nameSpan.textContent = ' ' + colName;
        th.appendChild(nameSpan);

        // Sort indicator
        const sortSpan = document.createElement('span');
        sortSpan.className = 'sort-indicator';
        if (index === sortState.col) {
            sortSpan.textContent = sortState.dir === 'asc' ? ' ▲' : ' ▼';
        }
        th.appendChild(sortSpan);

        // Click: sort on single click, stats popover on shift+click
        th.addEventListener('click', (e) => {
            if (e.shiftKey) {
                showStatsPopover(index, th);
            } else {
                hideStatsPopover();
                cycleSortDir(index);
                updateSortIndicators();
                // Re-render with sort applied
                showLoader();
                setTimeout(async () => {
                    try {
                        // Preserve horizontal scroll position
                        const savedScrollLeft = tableContainer.scrollLeft;
                        
                        const sorted = applySortToData(currentDisplayData, sortState.col, sortState.dir);
                        currentDisplayData = sorted;
                        await renderTable(sorted, []);
                        
                        // Restore horizontal scroll position
                        tableContainer.scrollLeft = savedScrollLeft;
                        headerContainer.scrollLeft = savedScrollLeft;
                    } finally {
                        hideLoader();
                    }
                }, 10);
            }
        });

        // Right-click: freeze context menu
        th.addEventListener('contextmenu', (e) => {
            e.preventDefault();
            showColumnContextMenu(index, e);
        });

        // Right edge: drag to resize, double-click to fit the content again.
        const resizer = document.createElement('span');
        resizer.className = 'col-resizer';
        resizer.title = 'Drag to resize · Double-click to fit';
        resizer.addEventListener('mousedown', (e) => startColumnResize(e, index));
        resizer.addEventListener('click', (e) => e.stopPropagation()); // not a sort click
        resizer.addEventListener('dblclick', (e) => {
            e.stopPropagation();
            delete userColWidths[index];
            setColumnWidth(index, autoColumnWidth(currentDisplayData, index));
        });
        th.appendChild(resizer);

        th.title = `${colName} (${TYPE_TITLES[type] || 'String'})\nClick to sort | Shift+click for stats | Right-click for column options | Drag the right edge to resize`;
        th.classList.add('col-stats-trigger');
        trHead.appendChild(th);
    });
    thead.appendChild(trHead);
    if (headerTable) headerTable.appendChild(thead);

    // Build Body Table Structure
    const tbody = document.createElement('tbody');
    table.appendChild(tbody);

    const dataRowCount = displayData.length - 1; // exclude header
    virtualSpacer.style.height = spacerHeight(dataRowCount) + 'px';

    // Build Frozen overlay (header + body) if any columns are frozen
    if (hasFrozen) {
        buildFrozenOverlay(displayData, frozenArr, frozenWidths, frozenTotalWidth, dataRowCount);
    }

    updateVirtualTable();

    // Rebuild schema panel if it's open
    if (schemaPanel && !schemaPanel.classList.contains('hidden')) {
        buildSchemaPanel();
    }

    // Reattach or build the filter row
    if (filtersActive) {
        const thead = headerTable ? headerTable.querySelector('thead') : null;
        if (thead) {
            if (existingFilterTr) {
                // Reattach the existing row — inputs, values and focus intact
                thead.appendChild(existingFilterTr);
            } else {
                buildFilterRow();
            }
        }
    }

    applyHiddenColumns(); // again, now that the filter row is attached
    updateRowCountBadge();

    if (findReplaceBar && !findReplaceBar.classList.contains('hidden')) {
        computeFindMatches(findInput ? findInput.value : '');
    }

    clearTimeout(slowLoadTimer);
    if (slowLoadModal) slowLoadModal.classList.add('hidden');
}

/**
 * Build the frozen column overlay: a fixed-position div containing
 * a header table and a body table (for visible rows).
 */
function buildFrozenOverlay(data, frozenArr, frozenWidths, totalFrozenWidth, dataRowCount) {
    // Remove old
    const old = document.getElementById('frozen-overlay');
    if (old) { old.remove(); }

    const overlay = document.createElement('div');
    overlay.id = 'frozen-overlay';
    overlay.className = 'frozen-overlay';
    overlay.style.width = totalFrozenWidth + 'px';

    // Frozen header table
    const frozenHeaderWrap = document.createElement('div');
    frozenHeaderWrap.className = 'frozen-header-wrap';
    frozenHeaderWrap.style.height = headerContainer ? (headerContainer.offsetHeight || 33) + 'px' : '33px';

    const fHeaderTable = document.createElement('table');
    fHeaderTable.id = 'frozen-header-table';
    fHeaderTable.className = 'frozen-header-table';
    fHeaderTable.appendChild(createColGroup(frozenWidths));
    fHeaderTable.style.width = totalFrozenWidth + 'px';
    const fThead = document.createElement('thead');
    const fTrHead = document.createElement('tr');
    frozenArr.forEach((colIndex) => {
        const th = document.createElement('th');
        th.className = 'frozen-col-header';
        th.dataset.colIndex = colIndex;

        const type = columnTypes[colIndex] || 'string';
        const badgeSpan = document.createElement('span');
        badgeSpan.className = `type-badge type-${type}`;
        badgeSpan.textContent = TYPE_BADGES[type] || 'abc';
        th.appendChild(badgeSpan);

        const nameSpan = document.createElement('span');
        nameSpan.className = 'col-name-text';
        nameSpan.textContent = ' ' + (data[0][colIndex] || '');
        th.appendChild(nameSpan);

        // Sort on frozen header click
        th.addEventListener('click', (e) => {
            if (e.shiftKey) {
                showStatsPopover(colIndex, th);
            } else {
                cycleSortDir(colIndex);
                showLoader();
                setTimeout(async () => {
                    try {
                        // Preserve horizontal scroll position
                        const savedScrollLeft = tableContainer.scrollLeft;
                        
                        const sorted = applySortToData(currentDisplayData, sortState.col, sortState.dir);
                        currentDisplayData = sorted;
                        await renderTable(sorted, []);
                        
                        // Restore horizontal scroll position
                        tableContainer.scrollLeft = savedScrollLeft;
                        headerContainer.scrollLeft = savedScrollLeft;
                    } finally {
                        hideLoader();
                    }
                }, 10);
            }
        });

        th.addEventListener('contextmenu', (e) => {
            e.preventDefault();
            showColumnContextMenu(colIndex, e);
        });

        fTrHead.appendChild(th);
    });
    fThead.appendChild(fTrHead);
    fHeaderTable.appendChild(fThead);
    frozenHeaderWrap.appendChild(fHeaderTable);
    overlay.appendChild(frozenHeaderWrap);

    // Frozen body wrap — clips to table container height
    const frozenBodyWrap = document.createElement('div');
    frozenBodyWrap.className = 'frozen-body-wrap';

    const fBodyTable = document.createElement('table');
    fBodyTable.id = 'frozen-body-table';
    fBodyTable.className = 'frozen-body-table';
    if (currentConfig.alternatingRows) { fBodyTable.classList.add('alternating-rows'); }
    fBodyTable.appendChild(createColGroup(frozenWidths));
    fBodyTable.style.width = totalFrozenWidth + 'px';
    fBodyTable.appendChild(document.createElement('tbody'));
    frozenBodyWrap.appendChild(fBodyTable);
    overlay.appendChild(frozenBodyWrap);

    // Append overlay into the positioned .table-area wrapper so it sits
    // on top of both header and body without affecting flex flow.
    const area = tableArea || tableContainer.parentElement;
    if (area) {
        area.appendChild(overlay);
    }
}

// =============================================================================
// HTML ESCAPE
// =============================================================================

function escapeHtml(text) {
    if (text === null || text === undefined) return '';
    const str = String(text);
    return str
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#039;");
}

// =============================================================================
// PLAIN TEXT COLORIZER
// =============================================================================

function colorizeCSV(text) {
    const lines = text.split(/\r?\n/);
    let html = '';
    const limit = Math.min(lines.length, 5000); 
    for (let i = 0; i < limit; i++) {
        let line = lines[i];
        let rowHtml = '';
        let colIndex = 0;
        let currentField = '';
        let inQuotes = false;
        let delim = detectedDelimiter || ',';
        // Raw view uses the same sentinel trick as the parser so that
        // multi-character delimiters colorize correctly.
        if (delimiterIsRegex || delim.length > 1) {
            const normalized = normalizeForFastParse(line, delim, delimiterIsRegex);
            if (normalized.error) { continue; }
            line = normalized.text;
            delim = normalized.delim;
        }
        for (let j = 0; j < line.length; j++) {
            const char = line[j];
            if (inQuotes) {
                if (char === '"' && line[j+1] === '"') {
                     currentField += '"';
                     j++;
                } else if (char === '"') {
                    inQuotes = false;
                    currentField += char;
                } else {
                    currentField += char;
                }
            } else {
                if (char === '"') {
                    inQuotes = true;
                    currentField += char;
                } else if (char === delim) {
                    const colorClass = 'col-color-' + ((colIndex % 10) + 1);
                    rowHtml += `<span class="${colorClass}">${escapeHtml(currentField)}</span>${escapeHtml(delim)}`;
                    currentField = '';
                    colIndex++;
                } else {
                    currentField += char;
                }
            }
        }
        const colorClass = 'col-color-' + ((colIndex % 10) + 1);
        rowHtml += `<span class="${colorClass}">${escapeHtml(currentField)}</span>`;
        html += rowHtml + '\n';
    }
    if (lines.length > limit) {
        html += `\n... (Coloring limited to first ${limit} rows for performance)`;
    }
    return html;
}

// =============================================================================
// ERROR RULER
// =============================================================================

function updateErrorRuler(errors, totalLines) {
    if (!errorRuler) return;
    positionErrorRuler();
    errorRuler.innerHTML = '';
    if (errors.length === 0 || totalLines === 0) return;
    const errorLines = [...new Set(errors.map(e => typeof e === 'string' ? -1 : e.line).filter(l => l !== -1))];
    errorLines.forEach(line => {
        const marker = document.createElement('div');
        marker.className = 'error-marker';
        const percentage = (line / totalLines) * 100;
        marker.style.top = percentage + '%';
        marker.title = 'Error on line ' + line;
                marker.onclick = (e) => {
                    e.stopPropagation();
                    const targetScrollTop = Math.max(0, (line - 2) * rowHeight);
                    tableContainer.scrollTop = targetScrollTop;
                    
                    setTimeout(() => {
                        const scrollTop = tableContainer.scrollTop;
                        const startRow = Math.max(1, Math.floor(scrollTop / rowHeight));
                        const buffer = 10;
                        const renderStart = Math.max(1, startRow - buffer);
                        
                        const relativeIndex = line - renderStart - 1; 
                        const tbody = table.querySelector('tbody');
                        if (tbody && tbody.rows[relativeIndex]) {
                            const row = tbody.rows[relativeIndex];
                            const originalBg = row.style.backgroundColor;
                            row.style.backgroundColor = 'var(--vscode-inputValidation-errorBackground)';
                            setTimeout(() => {
                                row.style.backgroundColor = originalBg;
                            }, 2000);
                        }
                    }, 100);
                };
        
        errorRuler.appendChild(marker);
    });
}
