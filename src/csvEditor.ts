import * as vscode from 'vscode';
import * as fs from 'fs';
import * as ExcelJS from 'exceljs';
import * as os from 'os';
import { maybePromptForReview } from './reviewPrompt';
import { computeSqlPayloadLimit, estimateJsonBytes, formatMB } from './sqlLimits';
import { validateSqlQuery } from './sqlValidate';
import { cleanFloatNoise } from './sqlResult';
import { diffText, applyChange } from './textDiff';
import { csvEscapeField, jsonlToCsv } from './toCsv';
import { openParquet, readParquetLines, ParquetFile } from './parquet';
import { gunzip, isGzipPath } from './gzip';

// TextDecoder/TextEncoder rather than Buffer: the web extension host has no Buffer.
// ignoreBOM keeps a leading BOM in the text, as Buffer.toString did, so saving preserves it.
const utf8Decoder = new TextDecoder('utf-8', { ignoreBOM: true });
const decodeUtf8 = (bytes: Uint8Array): string => utf8Decoder.decode(bytes);
const encodeUtf8 = (text: string): Uint8Array => new TextEncoder().encode(text);

/** True when the file can be read with Node's fs: not in the web host, not on a virtual file system. */
function hasLocalFs(uri: vscode.Uri): boolean {
	return uri.scheme === 'file' && typeof fs.openSync === 'function';
}

let _alasql: ((query: string, params?: any[]) => any) | null = null;
function getAlasql(): (query: string, params?: any[]) => any {
	if (!_alasql) {
		_alasql = require('alasql');
	}
	return _alasql!;
}

function isExcelFile(uri: vscode.Uri): boolean {
	return uri.fsPath.toLowerCase().endsWith('.xlsx');
}

function isJsonlFile(uri: vscode.Uri): boolean {
	return /\.(jsonl|ndjson)$/i.test(uri.fsPath);
}

function isParquetFile(uri: vscode.Uri): boolean {
	return uri.fsPath.toLowerCase().endsWith('.parquet');
}

/** Name of a format shown as converted CSV text, or '' for delimited text files. */
function sourceFormatOf(uri: vscode.Uri): '' | 'Excel' | 'JSONL' | 'Parquet' {
	return isExcelFile(uri) ? 'Excel' : isJsonlFile(uri) ? 'JSONL' : isParquetFile(uri) ? 'Parquet' : '';
}

/** A user-defined, named delimiter persisted in settings. */
interface SavedDelimiter {
	name: string;
	value: string;
	isRegex: boolean;
}

/** Most saved delimiters a user can keep — bounds both the picker and the settings blob. */
const MAX_SAVED_DELIMITERS = 50;
const MAX_DELIMITER_NAME_LENGTH = 40;
const MAX_DELIMITER_VALUE_LENGTH = 64;

/**
 * Read saved delimiters from settings, discarding anything malformed.
 * The setting is user-editable JSON, so it cannot be trusted to match the schema.
 */
function readSavedDelimiters(cfg: vscode.WorkspaceConfiguration): SavedDelimiter[] {
	const raw = cfg.get<unknown>('savedDelimiters');
	if (!Array.isArray(raw)) { return []; }
	const out: SavedDelimiter[] = [];
	const seen = new Set<string>();
	for (const entry of raw) {
		if (!entry || typeof entry !== 'object') { continue; }
		const e = entry as Record<string, unknown>;
		const name = typeof e.name === 'string' ? e.name.trim() : '';
		const value = typeof e.value === 'string' ? e.value : '';
		if (!name || !value) { continue; }
		if (name.length > MAX_DELIMITER_NAME_LENGTH || value.length > MAX_DELIMITER_VALUE_LENGTH) { continue; }
		const key = name.toLowerCase();
		if (seen.has(key)) { continue; }
		const isRegex = e.isRegex === true;
		// A stored regex must still compile, or the picker would offer a broken entry.
		if (isRegex) {
			try { new RegExp(value); } catch { continue; }
		}
		seen.add(key);
		out.push({ name, value, isRegex });
		if (out.length >= MAX_SAVED_DELIMITERS) { break; }
	}
	return out;
}

/** Persist the saved-delimiter list to the user's global settings. */
async function writeSavedDelimiters(list: SavedDelimiter[]): Promise<void> {
	await vscode.workspace.getConfiguration('csvClearView').update(
		'savedDelimiters',
		list.slice(0, MAX_SAVED_DELIMITERS),
		vscode.ConfigurationTarget.Global
	);
}

/** Resolve an ExcelJS cell to its display string (formula results, rich text, dates). */
function excelCellToString(cell: ExcelJS.Cell): string {
	let value: unknown = cell.value;
	if (value === null || value === undefined) { return ''; }

	if (typeof value === 'object') {
		if ('result' in (value as any)) {
			value = (value as any).result;
		} else if ('richText' in (value as any)) {
			value = (value as any).richText.map((run: any) => run.text).join('');
		} else if ('text' in (value as any)) {
			value = (value as any).text;
		} else if (value instanceof Date) {
			return value.toISOString();
		} else if ('hyperlink' in (value as any)) {
			value = (value as any).text ?? (value as any).hyperlink;
		}
	}

	if (value === null || value === undefined) { return ''; }
	if (value instanceof Date) { return value.toISOString(); }
	return String(value);
}

/** Convert an ExcelJS worksheet into CSV text, using its declared column count for ragged rows. */
function worksheetToCsv(worksheet: ExcelJS.Worksheet): string {
	const lines: string[] = [];
	worksheet.eachRow({ includeEmpty: true }, row => {
		const fields: string[] = [];
		const colCount = Math.max(worksheet.columnCount, row.cellCount);
		for (let col = 1; col <= colCount; col++) {
			fields.push(csvEscapeField(excelCellToString(row.getCell(col))));
		}
		lines.push(fields.join(','));
	});
	return lines.join('\r\n') + (lines.length ? '\r\n' : '');
}

const CHUNKED_MODE_THRESHOLD = 500 * 1024 * 1024; // 500 MB
const PARQUET_SAMPLE_ROWS = 1000; // Show Head / Show Tail for Parquet
const CHUNK_ROWS = 500; // rows per page delivered to the webview
// Largest SQL request/result message this machine should attempt (see sqlLimits.ts).
// The web host cannot read physical memory: assume a modest 8 GB there.
const SQL_PAYLOAD_LIMIT = computeSqlPayloadLimit(typeof os.totalmem === 'function' ? os.totalmem() : 8 * 1024 ** 3);

/**
 * Define a custom document for CSV files.
 * This allows us to handle large files without VS Code's TextDocument limitations.
 */
class CsvDocument implements vscode.CustomDocument {
	/** Current content (with unsaved edits) once loaded in Full or Text view; null = read from disk. */
	text: string | null = null;
	/** True after an edit, undo or redo until the next save or revert. */
	dirty = false;
	/** mtime of our own last save, so the file watcher can skip it. */
	selfWrite: Promise<number> | null = null;
	/** Re-sends the current content to the open webview. Set by resolveCustomEditor. */
	refresh: (isUndo?: boolean) => Promise<void> = async () => { };

	constructor(
		public readonly uri: vscode.Uri,
		public readonly size: number
	) { }

	dispose(): void {
		// CsvDocument holds no resources of its own (file handles are opened and
		// closed per-operation). The webview panel and file-system watcher are
		// disposed via the panel's onDidDispose listener in openCustomDocument.
	}
}

/**
 * Sampled byte-offset index for a single file.
 *
 * Rather than recording every row (which overflows for 10GB+ files with hundreds
 * of millions of rows), we record one checkpoint every SAMPLE_INTERVAL bytes.
 * Each checkpoint stores the byte offset of a row boundary and the cumulative
 * row count up to that point.  When seeking to a specific row we jump to the
 * nearest checkpoint behind it and scan forward from there.
 *
 * Memory cost: ~16 bytes per checkpoint × (fileSize / SAMPLE_INTERVAL).
 * At 4MB intervals a 10 GB file produces ~2,500 checkpoints — tiny.
 */
interface RowIndex {
	/** Byte offset of the start of the row at each checkpoint. */
	checkpointBytes: number[];
	/** Cumulative row count at each checkpoint (0-based; row 0 = header). */
	checkpointRows: number[];
	/** Total number of rows in the file (including the header row). */
	totalRows: number;
	/** Path to the file (needed by readRows to re-open for scanning). */
	fsPath: string;
}

export class CsvEditorProvider implements vscode.CustomEditorProvider<CsvDocument> {

	public static register(context: vscode.ExtensionContext): vscode.Disposable {
		const provider = new CsvEditorProvider(context);
		const options = {
			webviewOptions: {
				retainContextWhenHidden: true
			},
			supportsMultipleEditorsPerDocument: false
		};
		// JSONL has its own view type so it can be an optional editor (text stays the default).
		return vscode.Disposable.from(
			vscode.window.registerCustomEditorProvider(CsvEditorProvider.viewType, provider, options),
			vscode.window.registerCustomEditorProvider(CsvEditorProvider.jsonlViewType, provider, options)
		);
	}

	private static readonly viewType = 'csvClearView.edit';
	public static readonly jsonlViewType = 'csvClearView.jsonl';

	/** Stored so it can be disposed when the provider is released. */
	private readonly _onDidChangeCustomDocumentEmitter = new vscode.EventEmitter<vscode.CustomDocumentEditEvent<CsvDocument>>();
	readonly onDidChangeCustomDocument = this._onDidChangeCustomDocumentEmitter.event;

	constructor(
		private readonly context: vscode.ExtensionContext
	) { }

	async openCustomDocument(
		uri: vscode.Uri,
		openContext: vscode.CustomDocumentOpenContext,
		_token: vscode.CancellationToken
	): Promise<CsvDocument> {
		const stats = await vscode.workspace.fs.stat(uri);
		const document = new CsvDocument(uri, stats.size);
		if (openContext.backupId) {
			// Restoring unsaved edits after a restart (hot exit).
			const backup = await vscode.workspace.fs.readFile(vscode.Uri.parse(openContext.backupId));
			document.text = decodeUtf8(backup);
			document.dirty = true;
		}
		return document;
	}

	public async resolveCustomEditor(
		document: CsvDocument,
		webviewPanel: vscode.WebviewPanel,
		_token: vscode.CancellationToken
	): Promise<void> {
		webviewPanel.webview.options = {
			enableScripts: true,
			localResourceRoots: [vscode.Uri.joinPath(this.context.extensionUri, 'media')]
		};

		webviewPanel.webview.html = this.getHtmlForWebview(webviewPanel.webview, sourceFormatOf(document.uri) || 'CSV');

		// Count the open and, after sustained use, ask once for a rating.
		// Fire-and-forget: never block or fail opening the file over this.
		maybePromptForReview(this.context).catch(() => { /* ignore */ });

		type ViewMode = 'full' | 'head' | 'tail' | 'text' | 'chunked';
		let viewMode: ViewMode = 'full';

		const isExcel = isExcelFile(document.uri);
		const isJsonl = isJsonlFile(document.uri);
		// Converted to CSV in memory: read-only, comma-delimited, no streaming views.
		const isConverted = isExcel || isJsonl;
		const isParquet = isParquetFile(document.uri);
		// Shown as a table of CSV text: read-only, comma-delimited, no comment lines.
		const isTableFormat = isConverted || isParquet;
		// shortcut: gzipped text is read-only and always loaded whole; add write-back or streaming if users ask
		const isGzip = isGzipPath(document.uri.path);
		const localFs = hasLocalFs(document.uri);
		// Paged View streams CSV rows with Node's fs; Parquet pages come from row groups, so they work anywhere.
		const canPage = !isConverted && !isGzip && (isParquet || localFs);
		// The delimiter hint comes from the name without ".gz": data.tsv.gz is tab-separated.
		const fileExtension = document.uri.path.replace(/\.gz$/i, '').split('.').pop()?.toLowerCase() || 'csv';

		const config = vscode.workspace.getConfiguration('csvClearView');
		const safeModeThresholdMB = config.get<number>('safeModeThreshold') || 20;
		const LARGE_FILE_THRESHOLD = safeModeThresholdMB * 1024 * 1024;

		// Whether the first row is a header (affects chunked-mode row offsets).
		// Read once at open; the webview toggles its own copy for non-chunked modes.
		const hasHeaders = isParquet || config.get<boolean>('firstRowIsHeader') !== false;

		// Row index built lazily for chunked mode
		let rowIndex: RowIndex | null = null;

		// Parsed workbook, cached for the lifetime of the panel (Excel files only).
		// Re-parsing per sheet-switch or file-change would be wasteful.
		let workbook: ExcelJS.Workbook | null = null;
		let activeSheetName: string | null = null;
		const ensureWorkbook = async (): Promise<ExcelJS.Workbook> => {
			if (workbook) { return workbook; }
			const wb = new ExcelJS.Workbook();
			const bytes = await vscode.workspace.fs.readFile(document.uri);
			const NodeBuffer = (globalThis as any).Buffer; // absent in the web host, where ExcelJS's browser build takes the bytes as they are
			await wb.xlsx.load((NodeBuffer ? NodeBuffer.from(bytes) : bytes) as any);
			workbook = wb;
			return wb;
		};

		// Parquet footer (schema, row count, row groups), cached like the workbook.
		// Rows are decoded per request: a line range for full/head/tail, a page for Paged View.
		let parquet: ParquetFile | null = null;
		const ensureParquet = async (): Promise<ParquetFile> => {
			if (!parquet) {
				parquet = await openParquet(localFs ? document.uri.fsPath : await vscode.workspace.fs.readFile(document.uri));
			}
			return parquet;
		};
		const parquetCsv = async (start: number, count: number, withHeader = false): Promise<string> => {
			const pq = await ensureParquet();
			const lines = await readParquetLines(pq, start, count);
			if (withHeader && start > 0) { lines.unshift(pq.header); }
			return lines.map(fields => fields.map(csvEscapeField).join(',') + '\r\n').join('');
		};
		// A bad file is reported by updateWebview; here it just skips the picker.
		const parquetInfo = isParquet ? await ensureParquet().catch(() => null) : null;
		// Parquet is compressed: what lands in memory is the uncompressed size.
		const openSize = parquetInfo ? parquetInfo.uncompressedBytes : document.size;

		// Becomes true when the panel is closed — prevents postMessage on a dead webview
		let disposed = false;

		// ----------------------------------------------------------------
		// Determine view mode for large files
		//
		// Excel files skip this entirely: the CSV-specific streaming/preview
		// modes (chunked/head/tail/text) don't map onto a binary zip/XML
		// format, so we always fully parse the workbook, just warning first
		// if it's large enough that parsing may be slow.
		// ----------------------------------------------------------------
		if (isConverted || isGzip) {
			if (document.size > LARGE_FILE_THRESHOLD) {
				vscode.window.showWarningMessage(
					`CSV ClearView: "${document.uri.fsPath.split(/[\\/]/).pop()}" is large (${(document.size / (1024 * 1024)).toFixed(2)} MB) — loading the full ${isExcel ? 'workbook' : 'file'} may be slow.`
				);
			}
		} else if (openSize > LARGE_FILE_THRESHOLD) {
			const isHuge = openSize > CHUNKED_MODE_THRESHOLD;
			const sizeMB = (openSize / (1024 * 1024)).toFixed(2);
			const sample = isParquet ? `${PARQUET_SAMPLE_ROWS.toLocaleString()} rows` : '~256KB of rows';

			const options: (vscode.QuickPickItem & { id: ViewMode })[] = [
				...(isHuge ? [] : [{
					id: 'full' as ViewMode,
					label: '$(file-binary) Open Full File',
					description: 'Load all data into the grid (may be slow)',
					detail: isParquet ? `Uncompressed size: ${sizeMB} MB` : `Full file size: ${sizeMB} MB`
				}]),
				...(canPage ? [{
					id: 'chunked' as ViewMode,
					label: '$(list-flat) Paged View',
					description: 'Stream rows on demand — works for any file size',
					detail: isHuge
						? `${isParquet ? 'Data expands to' : 'File is'} ${(openSize / (1024 * 1024 * 1024)).toFixed(2)} GB — full load is disabled`
						: undefined
				}] : []),
				{
					id: 'head',
					label: '$(arrow-up) Show Head',
					description: `Preview the first ${sample} (read-only)`
				},
				{
					id: 'tail',
					label: '$(arrow-down) Show Tail',
					description: `Preview the last ${sample} (read-only)`
				},
				// Parquet is binary: there is no plain text to show.
				...(isParquet ? [] : [{
					id: 'text' as ViewMode,
					label: '$(file-code) Open as Plain Text',
					description: 'Fast raw text view without grid features'
				}])
			];

			const selection = await vscode.window.showQuickPick(options, {
				placeHolder: parquetInfo
					? `This Parquet file expands to ~${sizeMB} MB (${parquetInfo.totalRows.toLocaleString()} rows). How would you like to open it?`
					: `This file is large (${sizeMB} MB). How would you like to open it?`,
				ignoreFocusOut: true
			}, _token);

			if (selection) {
				viewMode = selection.id;
			} else {
				// User cancelled — default to chunked for huge files, head otherwise
				viewMode = isHuge && canPage ? 'chunked' : 'head';
			}
		}

		// ----------------------------------------------------------------
		// Build row-offset index (chunked mode only).
		// buildRowIndex is async and yields the event loop between blocks,
		// so it does not block the extension host.
		// ----------------------------------------------------------------
		let indexReady = false;
		const ensureIndex = async (): Promise<RowIndex> => {
			if (rowIndex) { return rowIndex; }
			const freshStats = await vscode.workspace.fs.stat(document.uri);
			rowIndex = await this.buildRowIndex(document.uri, freshStats.size);
			indexReady = true;
			return rowIndex;
		};

		// ----------------------------------------------------------------
		// updateWebview — sends initial data to the webview
		// ----------------------------------------------------------------
		const updateWebview = async (isUndo = false) => {
			try {
				const cfg = vscode.workspace.getConfiguration('csvClearView');
				let text = '';
				let excelSheets: string[] | undefined;
				let excelActiveSheet: string | undefined;
				let parquetExtras: Record<string, number> | undefined;

				if (isExcel) {
					if (typeof ExcelJS.Workbook !== 'function') {
						// shortcut: the web build ships without ExcelJS (see webpack.config.js); add a crypto-free xlsx reader if web users ask
						vscode.window.showErrorMessage('CSV ClearView: Excel files are not supported in VS Code for the Web yet. Open this workbook in desktop VS Code.');
						return;
					}
					const wb = await ensureWorkbook();
					if (!activeSheetName || !wb.getWorksheet(activeSheetName)) {
						activeSheetName = wb.worksheets[0]?.name ?? null;
					}
					const worksheet = activeSheetName ? wb.getWorksheet(activeSheetName) : undefined;
					text = worksheet ? worksheetToCsv(worksheet) : '';
					excelSheets = wb.worksheets.map(ws => ws.name);
					excelActiveSheet = activeSheetName ?? undefined;
				} else if (isJsonl) {
					// The whole file and its CSV copy are held in memory at once.
					if (document.size > CHUNKED_MODE_THRESHOLD) {
						vscode.window.showErrorMessage(`CSV ClearView: JSONL files over ${CHUNKED_MODE_THRESHOLD / (1024 * 1024)} MB are too large to open as a table. Use Reopen Editor With… → Text Editor.`);
						return;
					}
					text = jsonlToCsv(decodeUtf8(await vscode.workspace.fs.readFile(document.uri)));
				} else if (isParquet) {
					// Lines number like a CSV file's: 0 is the header, i is data row i - 1.
					const pq = await ensureParquet();
					const lineCount = pq.totalRows + 1;
					if (viewMode === 'chunked') {
						text = await parquetCsv(0, 1 + CHUNK_ROWS);
						// Row count comes from the footer, so there is no index to build.
						parquetExtras = { totalRows: pq.totalRows + (hasHeaders ? 0 : 1), chunkSize: CHUNK_ROWS };
					} else if (viewMode === 'head') {
						text = await parquetCsv(0, 1 + PARQUET_SAMPLE_ROWS);
						parquetExtras = { sampleRows: PARQUET_SAMPLE_ROWS };
					} else if (viewMode === 'tail') {
						text = await parquetCsv(Math.max(1, lineCount - PARQUET_SAMPLE_ROWS), PARQUET_SAMPLE_ROWS, hasHeaders);
						parquetExtras = { sampleRows: PARQUET_SAMPLE_ROWS };
					} else {
						text = await parquetCsv(0, lineCount);
					}
				} else if (viewMode === 'chunked') {
					// Fast path: send the first ~512 KB immediately so the webview
					// can show the header and first rows while the index builds in
					// the background.
					const FIRST_CHUNK_BYTES = 512 * 1024;
					const firstBytes = await this.readRange(document.uri, 0, FIRST_CHUNK_BYTES);
					let firstText = decodeUtf8(firstBytes);
					// Trim to a complete line
					const lastNl = firstText.lastIndexOf('\n');
					if (lastNl !== -1) { firstText = firstText.substring(0, lastNl + 1); }

					// Send with totalRows = -1 to signal "index still building"
				webviewPanel.webview.postMessage({
					type: 'update',
					text: firstText,
					isLargeFile: true,
					viewMode: 'chunked',
					totalRows: -1,        // placeholder — updated once index is ready
					chunkSize: CHUNK_ROWS,
					fileExtension,
					config: {
						stickyHeader: cfg.get('stickyHeader'),
						alternatingRows: cfg.get('alternatingRows'),
						forceTextColumnColoring: cfg.get('forceTextColumnColoring'),
						safeModeThreshold: safeModeThresholdMB,
						showSlowLoadPrompt: cfg.get('showSlowLoadPrompt'),
						delimiter: cfg.get('delimiter') || 'auto',
						delimiterIsRegex: cfg.get('delimiterIsRegex') === true,
						savedDelimiters: readSavedDelimiters(cfg),
						firstRowIsHeader: hasHeaders
					}
				});

				// Build the index in the background; when done, update the webview
				// with the real total row count.
				ensureIndex().then(idx => {
					if (disposed) { return; }
					webviewPanel.webview.postMessage({
							type: 'indexReady',
							totalRows: idx.totalRows - (hasHeaders ? 1 : 0) // exclude header row if present
						});
					}).catch(err => {
						console.error('Error building row index:', err);
						vscode.window.showErrorMessage('CSV ClearView: Failed to index large file.');
					});

					return;
				} else if (viewMode === 'full' || viewMode === 'text') {
					if (document.text === null) {
						const uint8Array = await vscode.workspace.fs.readFile(document.uri);
						document.text = decodeUtf8(isGzip ? await gunzip(uint8Array, CHUNKED_MODE_THRESHOLD) : uint8Array);
					}
					text = document.text;
				} else if (viewMode === 'head') {
					// Read the first 256KB as a safe "head" buffer
					const headSize = Math.min(document.size, 256 * 1024);
					const uint8Array = await this.readRange(document.uri, 0, headSize);
					text = decodeUtf8(uint8Array);
					// Ensure we don't end with a partial line
					const lastNewline = text.lastIndexOf('\n');
					if (lastNewline !== -1) {
						text = text.substring(0, lastNewline + 1);
					}
				} else if (viewMode === 'tail') {
					// Re-stat: document.size is frozen at open time and may be stale
					const tailStats = await vscode.workspace.fs.stat(document.uri);
					const currentSize = tailStats.size;

					// Read header (first 10KB) — skipped when the file has no header row
					let headerText = '';
					if (hasHeaders) {
						const headerSize = Math.min(currentSize, 10 * 1024);
						const headerBytes = await this.readRange(document.uri, 0, headerSize);
						headerText = decodeUtf8(headerBytes);
						const firstNewline = headerText.indexOf('\n');
						if (firstNewline !== -1) {
							headerText = headerText.substring(0, firstNewline + 1);
						}
					}

					// Read tail (last 256KB)
					const tailSize = Math.min(currentSize, 256 * 1024);
					const tailBytes = await this.readRange(document.uri, currentSize - tailSize, tailSize);
					let tailText = decodeUtf8(tailBytes);
					// Ensure we start with a full line
					const firstNewlineInTail = tailText.indexOf('\n');
					if (firstNewlineInTail !== -1) {
						tailText = tailText.substring(firstNewlineInTail + 1);
					}
					text = headerText + tailText;
				}

			const isLargeFile = openSize > LARGE_FILE_THRESHOLD;

			if (disposed) { return; }
			webviewPanel.webview.postMessage({
					type: 'update',
					text: text,
					isUndo,
					isLargeFile: isLargeFile,
					viewMode: viewMode,
					fileExtension,
					...(excelSheets ? { sheets: excelSheets, activeSheet: excelActiveSheet } : {}),
					...parquetExtras,
					config: {
						stickyHeader: cfg.get('stickyHeader'),
						alternatingRows: cfg.get('alternatingRows'),
						forceTextColumnColoring: cfg.get('forceTextColumnColoring'),
						safeModeThreshold: safeModeThresholdMB,
						showSlowLoadPrompt: cfg.get('showSlowLoadPrompt'),
						// Converted text is always comma-delimited with a header row.
						delimiter: isTableFormat ? ',' : (cfg.get('delimiter') || 'auto'),
						delimiterIsRegex: !isTableFormat && cfg.get('delimiterIsRegex') === true,
						savedDelimiters: readSavedDelimiters(cfg),
						firstRowIsHeader: hasHeaders,
						// These formats have no comment lines: a leading # there is cell data.
						commentPrefix: isTableFormat ? '' : (cfg.get<string>('commentPrefix') ?? '#'),
						readOnly: isTableFormat || isGzip,
						// Drives format-specific UI: no delimiter badge, no Plain Text for converted files.
						sourceFormat: sourceFormatOf(document.uri),
						pagedViewAvailable: canPage,
						sqlPayloadLimit: SQL_PAYLOAD_LIMIT
					}
				});
			} catch (err) {
				console.error('Error updating webview:', err);
				vscode.window.showErrorMessage(isParquet || isGzip
					? `Error loading ${isParquet ? 'Parquet' : 'gzip'} file: ${err instanceof Error ? err.message : String(err)}`
					: `Error loading ${isExcel ? 'Excel' : isJsonl ? 'JSONL' : 'CSV'} file contents.`);
			}
		};

		document.refresh = updateWebview;

		// Initial update
		updateWebview();

		// Handle file changes
		// A pattern relative to the file's folder also works on virtual file systems (vscode.dev).
		const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(
			vscode.Uri.joinPath(document.uri, '..'), document.uri.path.split('/').pop() || '*'));
		// Our own saves are skipped (document.selfWrite holds their mtime): the webview
		// already shows that content, and reloading would clear filters/sort/query.
		const watcherListener = watcher.onDidChange(async () => {
			try {
				const own = document.selfWrite ? await document.selfWrite.catch(() => -1) : -1;
				if ((await vscode.workspace.fs.stat(document.uri)).mtime === own) { return; }
			} catch { /* stat failed — reload below */ }
			if (document.dirty) {
				// Reloading would throw away the user's unsaved edits.
				vscode.window.showWarningMessage(
					'CSV ClearView: The file changed on disk. Your unsaved edits are kept — save to overwrite it, or run "File: Revert File" to load the version on disk.');
				return;
			}
			// Invalidate row index / cached workbook / text so they are rebuilt on next access
			rowIndex = null;
			workbook = null;
			parquet = null;
			document.text = null;
			updateWebview();
		});

		webviewPanel.onDidDispose(() => {
			disposed = true;
			watcherListener.dispose();
			watcher.dispose();
		});

		// ----------------------------------------------------------------
		// Message handler — receives requests from the webview
		// ----------------------------------------------------------------
		webviewPanel.webview.onDidReceiveMessage(async e => {
			switch (e.type) {
				case 'edit':
					if (isTableFormat || isGzip) {
						console.warn('CSV ClearView: edit ignored — converted and gzipped files are read-only');
						return;
					}
					// Paged/Head/Tail hold only part of the file: saving would overwrite the rest.
					if (viewMode === 'chunked' || viewMode === 'head' || viewMode === 'tail') {
						console.warn(`CSV ClearView: edit ignored — ${viewMode} view is read-only`);
						return;
					}
					if (typeof e.text !== 'string') {
						console.error('Invalid edit message: text must be a string');
						return;
					}
					// Guard against implausibly large payloads (100MB)
					if (e.text.length > 100 * 1024 * 1024) {
						vscode.window.showErrorMessage('CSV ClearView: This file is too large to save edits (over 100 MB). Your change was NOT saved.');
						return;
					}
					{
						const before = document.text
							?? decodeUtf8(await vscode.workspace.fs.readFile(document.uri));
						if (before === e.text) { return; }
						// Keep only the changed span per undo step, not a full copy of the file.
						const change = diffText(before, e.text);
						document.text = e.text;
						document.dirty = true;
						const step = (backward: boolean) => async () => {
							document.text = applyChange(document.text ?? '', change, backward);
							document.dirty = true;
							await document.refresh(true);
						};
						this._onDidChangeCustomDocumentEmitter.fire({ document, label: 'Edit', undo: step(true), redo: step(false) });
						// Row/column changes shift indices, so the view re-parses instead of patching in place.
						if (e.reload === true) { await document.refresh(true); }
					}
					return;

				case 'runQuery': {
				// Execute an AlaSQL SELECT query on the extension host (avoids unsafe-eval in webview CSP).
				// e.query: SQL string, e.data: array of row-objects to query against
				if (typeof e.query !== 'string' || !Array.isArray(e.data)) {
					webviewPanel.webview.postMessage({ type: 'queryError', message: 'Invalid query request' });
					return;
				}
				// Server-side SQL validation (defence-in-depth alongside webview checks)
				const sqlError = validateSqlQuery(e.query);
				if (sqlError) {
					webviewPanel.webview.postMessage({ type: 'queryError', message: sqlError });
					return;
				}
				try {
					const result = getAlasql()(e.query, [e.data]);
					// The result travels back as one message, so it hits the same
					// size ceiling as the request (e.g. SELECT * with no WHERE).
					if (Array.isArray(result)) {
						const resultBytes = estimateJsonBytes(result);
						if (resultBytes > SQL_PAYLOAD_LIMIT) {
							webviewPanel.webview.postMessage({
								type: 'queryError',
								message: `The query returned ${result.length.toLocaleString()} rows (about ${formatMB(resultBytes)}), more than can be displayed (limit ${formatMB(SQL_PAYLOAD_LIMIT)} on this machine). Add a WHERE clause or LIMIT to narrow it.`
							});
							return;
						}
						cleanFloatNoise(result);
					}
					webviewPanel.webview.postMessage({ type: 'queryResult', result });
				} catch (err: any) {
					webviewPanel.webview.postMessage({ type: 'queryError', message: err.message || String(err) });
				}
				return;
			}

			case 'exportData': {
					const allowedFormats: Record<string, { ext: string; filterName: string }> = {
						csv: { ext: 'csv', filterName: 'CSV Files' },
						json: { ext: 'json', filterName: 'JSON Files' },
						markdown: { ext: 'md', filterName: 'Markdown Files' },
						html: { ext: 'html', filterName: 'HTML Files' }
					};
					const formatInfo = typeof e.format === 'string' ? allowedFormats[e.format] : undefined;
					if (!formatInfo || typeof e.content !== 'string') {
						vscode.window.showErrorMessage('CSV ClearView: Invalid export request.');
						return;
					}
					// Guard against implausibly large payloads (200MB)
					if (e.content.length > 200 * 1024 * 1024) {
						vscode.window.showErrorMessage('CSV ClearView: Export payload too large.');
						return;
					}
					const baseName = document.uri.path.split('/').pop()?.replace(/\.gz$/i, '').replace(/\.[^./]+$/, '') || 'export';
					const suffix = e.scope === 'view' ? '-view' : '';
					const saveUri = await vscode.window.showSaveDialog({
						defaultUri: vscode.Uri.joinPath(document.uri, '..', `${baseName}${suffix}.${formatInfo.ext}`),
						filters: { [formatInfo.filterName]: [formatInfo.ext] }
					});
					if (!saveUri) { return; }
					await vscode.workspace.fs.writeFile(saveUri, encodeUtf8(e.content));
					vscode.window.showInformationMessage(`Exported: ${saveUri.fsPath}`);
					return;
				}

				case 'openAsText':
					// Reopen this file with the default text editor so the user can
					// fix issues (e.g. a row with a stray delimiter) directly.
					vscode.commands.executeCommand('vscode.openWith', document.uri, 'default');
					return;

				case 'requestPage': {
					// Webview requests a specific page of rows.
					// e.startRow: 0-based data row index (excludes header)
					// e.rowCount: number of rows requested
					if (viewMode !== 'chunked') { return; }
					const startDataRow = typeof e.startRow === 'number' ? e.startRow : 0;
					const rowCount = typeof e.rowCount === 'number' ? e.rowCount : CHUNK_ROWS;

				try {
					// Row 0 in the index is the header (when the file has one);
					// data rows start after it.
					const indexStart = startDataRow + (hasHeaders ? 1 : 0);
					const text = isParquet
						? await parquetCsv(indexStart, rowCount)
						: await this.readRows(await ensureIndex(), indexStart, rowCount);
					if (disposed) { return; }
					webviewPanel.webview.postMessage({
							type: 'pageData',
							startRow: startDataRow,
							text
						});
					} catch (err) {
						console.error('Error serving page request:', err);
						if (!disposed) {
							webviewPanel.webview.postMessage({ type: 'queryError', message: `Error loading page: ${err instanceof Error ? err.message : String(err)}` });
						}
					}
					return;
				}

				case 'saveDelimiter': {
					// Persist a named delimiter from the Custom… dialog.
					const name = typeof e.name === 'string' ? e.name.trim() : '';
					const value = typeof e.value === 'string' ? e.value : '';
					const isRegex = e.isRegex === true;
					if (!name || !value) { return; }
					if (name.length > MAX_DELIMITER_NAME_LENGTH || value.length > MAX_DELIMITER_VALUE_LENGTH) { return; }
					if (isRegex) {
						try { new RegExp(value); } catch { return; }
					}
					const current = readSavedDelimiters(vscode.workspace.getConfiguration('csvClearView'));
					if (current.length >= MAX_SAVED_DELIMITERS
						&& !current.some(d => d.name.toLowerCase() === name.toLowerCase())) {
						vscode.window.showWarningMessage(
							`CSV ClearView: you can save at most ${MAX_SAVED_DELIMITERS} delimiters.`);
						return;
					}
					// Saving under an existing name replaces that entry in place.
					const next = current.filter(d => d.name.toLowerCase() !== name.toLowerCase());
					next.push({ name, value, isRegex });
					next.sort((a, b) => a.name.localeCompare(b.name));
					try {
						await writeSavedDelimiters(next);
					} catch (err) {
						vscode.window.showErrorMessage(
							`CSV ClearView: could not save delimiter — ${err instanceof Error ? err.message : String(err)}`);
						return;
					}
					webviewPanel.webview.postMessage({ type: 'savedDelimiters', savedDelimiters: next });
					return;
				}

				case 'deleteDelimiter': {
					const name = typeof e.name === 'string' ? e.name.trim() : '';
					if (!name) { return; }
					const current = readSavedDelimiters(vscode.workspace.getConfiguration('csvClearView'));
					const next = current.filter(d => d.name.toLowerCase() !== name.toLowerCase());
					if (next.length === current.length) { return; }
					try {
						await writeSavedDelimiters(next);
					} catch (err) {
						vscode.window.showErrorMessage(
							`CSV ClearView: could not delete delimiter — ${err instanceof Error ? err.message : String(err)}`);
						return;
					}
					webviewPanel.webview.postMessage({ type: 'savedDelimiters', savedDelimiters: next });
					return;
				}

				case 'switchToPagedView': {
					// From the slow-load prompt: abandon the full in-memory load and
					// stream the file a page at a time instead (works at any size).
					if (!canPage || viewMode === 'chunked') { return; }
					viewMode = 'chunked';
					await updateWebview();
					return;
				}

				case 'prompt': {
					// Webviews can't use window.prompt; ask with an input box and reply by id.
					if (typeof e.id !== 'number' || typeof e.prompt !== 'string') { return; }
					const value = await vscode.window.showInputBox({ prompt: e.prompt, value: typeof e.value === 'string' ? e.value : '' });
					if (disposed) { return; }
					webviewPanel.webview.postMessage({ type: 'promptResult', id: e.id, value }); // undefined when cancelled
					return;
				}

				case 'notify': {
					if (typeof e.message === 'string') { vscode.window.showInformationMessage(`CSV ClearView: ${e.message.slice(0, 300)}`); }
					return;
				}

				case 'switchSheet': {
					if (!isExcel || typeof e.sheetName !== 'string') { return; }
					const wb = await ensureWorkbook();
					if (!wb.getWorksheet(e.sheetName)) { return; }
					activeSheetName = e.sheetName;
					updateWebview();
					return;
				}
			}
		});
	}

	// ----------------------------------------------------------------
	// Build a sampled byte-offset index.
	//
	// We scan the file in 4MB blocks, yielding the Node event loop between
	// blocks so the extension host stays responsive.  One checkpoint is
	// recorded every SAMPLE_INTERVAL bytes so the index stays tiny even for
	// 10 GB+ files (a 10 GB file at 4 MB intervals → ~2,500 checkpoints).
	// ----------------------------------------------------------------
	private async buildRowIndex(uri: vscode.Uri, fileSize: number): Promise<RowIndex> {
		const SCAN_BLOCK     = 4 * 1024 * 1024;  // 4 MB read blocks
		const SAMPLE_INTERVAL = 4 * 1024 * 1024; // one checkpoint per 4 MB

		const fd = fs.openSync(uri.fsPath, 'r');

		const checkpointBytes: number[] = [0]; // checkpoint 0: byte 0, row 0
		const checkpointRows:  number[] = [0];

		let offset    = 0;
		let rowCount  = 0; // rows seen so far (row 0 = header at byte 0)
		let inQuotes  = false;
		let prevWasQuote = false; // for tracking escaped "" inside quoted fields
		let nextSample = SAMPLE_INTERVAL; // next byte offset at which to save a checkpoint
		let lastByteWasNewline = false;

		try {
			const buf = Buffer.alloc(SCAN_BLOCK);
			while (offset < fileSize) {
				// Yield the event loop every block so the extension host stays responsive
				await new Promise<void>(resolve => setImmediate(resolve));

				const toRead   = Math.min(SCAN_BLOCK, fileSize - offset);
				const bytesRead = fs.readSync(fd, buf, 0, toRead, offset);
				if (bytesRead === 0) { break; }

			for (let i = 0; i < bytesRead; i++) {
				const ch = buf[i];
				if (ch === 0x22 /* " */) {
					if (!inQuotes) {
						// Opening quote — enter quoted field
						inQuotes = true;
						prevWasQuote = false;
					} else if (prevWasQuote) {
						// Second " of a "" escape sequence — stay inside quoted field
						prevWasQuote = false;
					} else {
						// First " while in a quoted field — may be closing or start of ""
						// Defer: set flag and resolve on the next byte
						prevWasQuote = true;
					}
				} else {
					if (inQuotes && prevWasQuote) {
						// Previous " was the closing quote (confirmed by this non-" byte)
						inQuotes = false;
					}
					prevWasQuote = false;
					if (!inQuotes && ch === 0x0a /* \n */) {
						rowCount++;
						const nextRowByte = offset + i + 1;
						if (nextRowByte < fileSize && nextRowByte >= nextSample) {
							checkpointBytes.push(nextRowByte);
							checkpointRows.push(rowCount);
							nextSample = nextRowByte + SAMPLE_INTERVAL;
						}
					}
				}
				lastByteWasNewline = (ch === 0x0a);
			}
				offset += bytesRead;
			}
		} finally {
			fs.closeSync(fd);
		}

		// If the file does NOT end with a newline, the final row wasn't counted yet — add 1.
		// If it does end with a newline, rowCount is already the total row count.
		const totalRows = lastByteWasNewline ? rowCount : rowCount + 1;

		return { checkpointBytes, checkpointRows, totalRows, fsPath: uri.fsPath };
	}

	// ----------------------------------------------------------------
	// Read `rowCount` rows starting at `startRowIndex` using the sampled index.
	//
	// 1. Binary-search checkpoints for the one just before startRowIndex.
	// 2. Open the file, seek to that checkpoint's byte offset.
	// 3. Scan forward row-by-row until we reach startRowIndex, then read
	//    rowCount rows and return them as a UTF-8 string.
	// ----------------------------------------------------------------
	private async readRows(index: RowIndex, startRowIndex: number, rowCount: number): Promise<string> {
		if (index.totalRows === 0) { return ''; }

		const clampedStart = Math.max(0, Math.min(startRowIndex, index.totalRows - 1));
		const clampedEnd   = Math.min(clampedStart + rowCount, index.totalRows);
		if (clampedStart >= clampedEnd) { return ''; }

		// Binary search: find the last checkpoint whose row index <= clampedStart
		const { checkpointBytes, checkpointRows } = index;
		let lo = 0, hi = checkpointRows.length - 1;
		while (lo < hi) {
			const mid = (lo + hi + 1) >> 1;
			if (checkpointRows[mid] <= clampedStart) { lo = mid; } else { hi = mid - 1; }
		}
		const cpByte = checkpointBytes[lo];
		const cpRow  = checkpointRows[lo];

		const fd = fs.openSync(index.fsPath, 'r');

		try {
			const SCAN_BLOCK = 256 * 1024; // 256 KB forward-scan buffer
			const buf = Buffer.alloc(SCAN_BLOCK);
			let offset    = cpByte;
			let currentRow = cpRow;
			let inQuotes  = false;
			let prevWasQuoteR = false; // mirrors prevWasQuote in buildRowIndex

			// Phase 1: scan forward until we reach clampedStart
			while (currentRow < clampedStart) {
				const bytesRead = fs.readSync(fd, buf, 0, SCAN_BLOCK, offset);
				if (bytesRead === 0) { return ''; }

				for (let i = 0; i < bytesRead; i++) {
					const ch = buf[i];
					if (ch === 0x22) {
						if (!inQuotes) { inQuotes = true; prevWasQuoteR = false; }
						else if (prevWasQuoteR) { prevWasQuoteR = false; }
						else { prevWasQuoteR = true; }
					} else {
						if (inQuotes && prevWasQuoteR) { inQuotes = false; }
						prevWasQuoteR = false;
						if (!inQuotes && ch === 0x0a) {
							currentRow++;
							if (currentRow >= clampedStart) {
								// The next byte is the start of clampedStart
								offset = offset + i + 1;
								// Break both loops by jumping to Phase 2
								// eslint-disable-next-line no-labels
								break;
							}
						}
					}
				}
				if (currentRow < clampedStart) {
					offset += bytesRead;
				}
			}

			// Phase 2: read from offset until we have collected (clampedEnd - clampedStart) rows
			const chunks: Buffer[] = [];
			let rowsCollected = 0;
			const needed = clampedEnd - clampedStart;

			while (rowsCollected < needed) {
				const bytesRead = fs.readSync(fd, buf, 0, SCAN_BLOCK, offset);
				if (bytesRead === 0) { break; }

				let segEnd = -1;
				for (let i = 0; i < bytesRead; i++) {
					const ch = buf[i];
					if (ch === 0x22) {
						if (!inQuotes) { inQuotes = true; prevWasQuoteR = false; }
						else if (prevWasQuoteR) { prevWasQuoteR = false; }
						else { prevWasQuoteR = true; }
					} else {
						if (inQuotes && prevWasQuoteR) { inQuotes = false; }
						prevWasQuoteR = false;
						if (!inQuotes && ch === 0x0a) {
							rowsCollected++;
							if (rowsCollected >= needed) {
								segEnd = i + 1; // include the newline
								break;
							}
						}
					}
				}

				if (segEnd !== -1) {
					chunks.push(buf.slice(0, segEnd));
					break;
				} else {
					chunks.push(Buffer.from(buf.slice(0, bytesRead)));
					offset += bytesRead;
				}
			}

			return Buffer.concat(chunks).toString('utf8');
		} finally {
			fs.closeSync(fd);
		}
	}

	private async readRange(uri: vscode.Uri, offset: number, length: number): Promise<Uint8Array> {
		if (length <= 0) { return new Uint8Array(0); }
		if (!hasLocalFs(uri)) {
			// shortcut: no ranged reads on virtual file systems, so the whole file is fetched; fine at vscode.dev sizes
			return (await vscode.workspace.fs.readFile(uri)).subarray(offset, offset + length);
		}
		const fd = fs.openSync(uri.fsPath, 'r');
		try {
			const buffer = Buffer.alloc(length);
			const bytesRead = fs.readSync(fd, buffer, 0, length, offset);
			return bytesRead < length ? buffer.slice(0, bytesRead) : buffer;
		} finally {
			fs.closeSync(fd);
		}
	}

	private async saveDocument(document: CsvDocument, text: string) {
		await vscode.workspace.fs.writeFile(document.uri, encodeUtf8(text));
	}

	async saveCustomDocument(document: CsvDocument, _cancellation: vscode.CancellationToken): Promise<void> {
		if (document.text === null) { return; } // nothing loaded, so nothing edited
		if (isGzipPath(document.uri.path)) { return; } // read-only: never overwrite the archive with plain text
		document.selfWrite = this.saveDocument(document, document.text)
			.then(async () => (await vscode.workspace.fs.stat(document.uri)).mtime);
		await document.selfWrite; // a failure propagates so VS Code reports it and keeps the file dirty
		document.dirty = false;
	}

	async saveCustomDocumentAs(document: CsvDocument, destination: vscode.Uri, _cancellation: vscode.CancellationToken): Promise<void> {
		const uint8Array = document.text !== null
			? encodeUtf8(document.text)
			: await vscode.workspace.fs.readFile(document.uri);
		await vscode.workspace.fs.writeFile(destination, uint8Array);
	}

	async backupCustomDocument(document: CsvDocument, context: vscode.CustomDocumentBackupContext, _token: vscode.CancellationToken): Promise<vscode.CustomDocumentBackup> {
		const bytes = document.text !== null
			? encodeUtf8(document.text)
			: await vscode.workspace.fs.readFile(document.uri);
		await vscode.workspace.fs.writeFile(context.destination, bytes);
		return {
			id: context.destination.toString(),
			delete: () => { vscode.workspace.fs.delete(context.destination).then(undefined, () => { /* already gone */ }); }
		};
	}

	async revertCustomDocument(document: CsvDocument, _token: vscode.CancellationToken): Promise<void> {
		document.text = null;
		document.dirty = false;
		await document.refresh();
	}

	private getHtmlForWebview(webview: vscode.Webview, formatLabel: string): string {
		const scriptUri = webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, 'media', 'csv.js'));
		const styleUri = webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, 'media', 'csv.css'));

		const nonce = getNonce();

		return `
			<!DOCTYPE html>
			<html lang="en">
			<head>
				<meta charset="UTF-8">
				<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}';">
				<meta name="viewport" content="width=device-width, initial-scale=1.0">
				<link href="${styleUri}" rel="stylesheet" />
				<title>CSV ClearView</title>
			</head>
			<body>
				<div id="loader" class="loader-overlay hidden">
					<div class="loader-container">
						<div class="progress-container indeterminate">
							<div class="progress-bar"></div>
						</div>
						<div class="loader-text">Loading ${formatLabel}...</div>
					</div>
				</div>

				<div id="slow-load-modal" class="loader-overlay hidden">
					<div class="loader-container slow-load-dialog" role="dialog" aria-labelledby="slow-load-title">
						<div id="slow-load-title" class="slow-load-title">Rendering is taking a while...</div>
						<div id="slow-load-message" class="slow-load-message">This file is very large. Switch to Paged View to browse it right away as a table, or Plain Text to see the raw file.</div>
						<div class="slow-load-actions">
							<button id="switch-to-paged">Paged View</button>
							<button id="switch-to-text" class="secondary">Plain Text</button>
							<button id="continue-waiting" class="secondary">Continue</button>
						</div>
					</div>
				</div>
				<div id="error-ruler" class="error-ruler"></div>
				<div id="warning-container" class="warning-container hidden"></div>
				<div id="controls" class="controls">
					<div id="sheet-tabs-row" class="controls-row controls-row-sheets hidden"></div>
					<div class="controls-row controls-row-query">
						<div class="autocomplete-container">
							<input type="text" id="sql-query" placeholder="SELECT * FROM ? WHERE [Last Name] = 'Smith'" autocomplete="off" />
							<div id="history-list" class="history-list hidden"></div>
						</div>
						<button id="history-btn" class="toolbar-btn" title="Query History (↑/↓ to navigate)">History</button>
						<button id="run-query" class="toolbar-btn toolbar-btn-primary" title="Run SQL query">Run</button>
						<button id="reset-query" class="toolbar-btn" title="Reset to original data">Reset</button>
					</div>
					<div class="controls-row controls-row-tools">
						<button id="export-btn" class="toolbar-btn" title="Export the full file or the current view">Export</button>
						<div class="toolbar-divider"></div>
						<button id="headers-btn" class="toolbar-btn" title="Toggle whether the first row is treated as a header">Headers</button>
						<button id="goto-row-btn" class="toolbar-btn" title="Go to row by number">Go to Row</button>
						<button id="filter-btn" class="toolbar-btn" title="Toggle column filters">Filter</button>
					<button id="find-replace-btn" class="toolbar-btn" title="Find &amp; Replace (Ctrl/Cmd+F)">Find</button>
						<button id="profile-btn" class="toolbar-btn" title="Toggle column profile panel">Profile</button>
						<button id="dupes-btn" class="toolbar-btn" title="Find duplicate rows">Duplicates</button>
						<button id="chart-btn" class="toolbar-btn" title="Chart the current view as bars or a line">Chart</button>
						<button id="raw-view-btn" class="toolbar-btn" title="Toggle between table and raw file view">Raw</button>
						<div class="toolbar-right">
							<div id="delimiter-display" class="delimiter-badge hidden" title="Click to change delimiter">Delim: ,</div>
							<div id="row-count-badge" class="row-count-badge hidden" title="Rows × columns in the current view"></div>
						</div>
					</div>
				</div>
				<div id="error-container" class="error-container hidden"></div>
				<div id="dupes-banner" class="dupes-banner hidden"></div>
				<div class="table-area">
					<div class="header-container">
						<table id="header-table"></table>
					</div>
					<div class="table-container">
						<div id="virtual-spacer" class="virtual-spacer"></div>
						<table id="csv-table"></table>
					</div>
				</div>
				<div id="schema-panel" class="schema-panel hidden">
					<div class="schema-panel-header">
						<span class="schema-panel-title">Column Profile</span>
						<button id="schema-close-btn" class="schema-close-btn" title="Close panel">✕</button>
					</div>
					<div id="schema-panel-body" class="schema-panel-body"></div>
				</div>
				<div id="stats-popover" class="stats-popover hidden"></div>
				<div id="chart-tip" class="chart-tip hidden"></div>
			<div id="export-modal" class="goto-row-modal hidden">
				<div class="export-modal-inner">
					<div class="export-modal-header">
						<span>Export Data</span>
						<button id="export-modal-close" title="Close">✕</button>
					</div>
					<div class="export-section">
						<div class="export-section-title">Full File</div>
						<div class="export-btn-row">
							<button class="export-format-btn" data-scope="full" data-format="json">JSON</button>
							<button class="export-format-btn" data-scope="full" data-format="markdown">Markdown</button>
							<button class="export-format-btn" data-scope="full" data-format="html">HTML</button>
						</div>
					</div>
					<div class="export-section">
						<div class="export-section-title">Current View <span class="export-hint">(filters, sort &amp; query results applied)</span></div>
						<div class="export-btn-row">
							<button class="export-format-btn" data-scope="view" data-format="csv">CSV</button>
							<button class="export-format-btn" data-scope="view" data-format="json">JSON</button>
							<button class="export-format-btn" data-scope="view" data-format="markdown">Markdown</button>
							<button class="export-format-btn" data-scope="view" data-format="html">HTML</button>
						</div>
					</div>
				</div>
			</div>
			<div id="chart-modal" class="goto-row-modal hidden">
				<div class="export-modal-inner chart-modal-inner">
					<div class="export-modal-header">
						<span>Chart <span class="export-hint">(current view: filters, sort &amp; query results applied)</span></span>
						<button id="chart-modal-close" title="Close">✕</button>
					</div>
					<div class="chart-controls">
						<label>Type <select id="chart-type"><option value="bar">Bar</option><option value="line">Line</option></select></label>
						<label>X <select id="chart-x"></select></label>
						<label>Y <select id="chart-y"></select></label>
					</div>
					<div id="chart-area" class="chart-area"></div>
					<div id="chart-note" class="export-hint"></div>
				</div>
			</div>
			<div id="goto-row-modal" class="goto-row-modal hidden">
				<div class="goto-row-inner">
					<label for="goto-row-input">Go to row:</label>
					<input type="number" id="goto-row-input" min="1" placeholder="Row number…" />
					<button id="goto-row-ok">Go</button>
					<button id="goto-row-cancel">✕</button>
				</div>
			</div>
			<div id="find-replace-bar" class="find-replace-bar hidden">
				<input type="text" id="find-input" placeholder="Find…" autocomplete="off" />
				<span id="find-match-count" class="find-match-count">0 / 0</span>
				<button id="find-prev-btn" class="find-nav-btn" title="Previous match (Shift+Enter)">↑</button>
				<button id="find-next-btn" class="find-nav-btn" title="Next match (Enter)">↓</button>
				<div class="toolbar-divider"></div>
				<input type="text" id="replace-input" placeholder="Replace with…" autocomplete="off" />
				<button id="replace-btn" title="Replace current match">Replace</button>
				<button id="replace-all-btn" title="Replace all matches">Replace All</button>
				<button id="find-replace-close" title="Close (Esc)">✕</button>
			</div>
			<div id="text-container" class="text-container hidden">
					<pre id="raw-text"></pre>
			</div>
			<script nonce="${nonce}" src="${scriptUri}"></script>
			</body>
			</html>`;
	}
}

function getNonce(): string {
	const bytes: Uint8Array = (globalThis as any).crypto.getRandomValues(new Uint8Array(16)); // Web Crypto: Node and web hosts
	return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
}
