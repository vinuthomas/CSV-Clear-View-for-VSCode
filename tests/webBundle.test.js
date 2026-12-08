/**
 * Web extension (vscode.dev) smoke test, plus .csv.gz opening.
 *
 * Builds the bundles, then runs dist/web/extension.js in a sandbox that has web
 * worker globals only (no Buffer, process, setImmediate or Node require) with
 * a stub `vscode` API on a virtual file system, and opens one file of each
 * format through the real provider. This catches a Node-only API creeping
 * into the web build; it is not a substitute for trying vscode.dev itself.
 *
 * Run with: node tests/webBundle.test.js
 */

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const zlib = require('zlib');
const { execFileSync } = require('child_process');

let passed = 0;
let failed = 0;
function assert(condition, testName) {
    if (condition) { passed++; console.log(`  ✅ ${testName}`); }
    else { failed++; console.log(`  ❌ ${testName}`); }
}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const root = path.join(__dirname, '..');
execFileSync(process.execPath, [path.join(root, 'node_modules', 'webpack', 'bin', 'webpack.js')], { cwd: root, stdio: 'pipe' });

// --- Virtual files ---
const csvBytes = fs.readFileSync(path.join(root, 'samples', 'valid_data.csv'));
const files = {
    '/data/valid.csv': csvBytes,
    '/data/valid.csv.gz': zlib.gzipSync(csvBytes),
    '/data/tabs.tsv.gz': zlib.gzipSync(Buffer.from('a\tb\n1\t2\n')),
    '/data/bad.csv.gz': Buffer.from('invalid gzip'),
    '/data/bomb.csv.gz': zlib.gzipSync(Buffer.alloc(600 * 1024 * 1024)), // 600 MB of zeros, ~600 KB compressed
    '/data/book.xlsx': fs.readFileSync(path.join(root, 'samples', 'sample_multi_sheet.xlsx')),
    '/data/rows.jsonl': fs.readFileSync(path.join(root, 'samples', 'sample.jsonl')),
    '/data/types.parquet': fs.readFileSync(path.join(root, 'tests', 'fixtures', 'types.snappy.parquet'))
};

// --- Sandbox: web worker globals only ---
const sandbox = {
    console, setTimeout, clearTimeout, queueMicrotask, TextDecoder, TextEncoder, URL, WebAssembly,
    Blob, Response, DecompressionStream, crypto: globalThis.crypto, performance, atob, btoa
};
sandbox.self = sandbox;
sandbox.globalThis = sandbox;
vm.createContext(sandbox);
// Bytes must be the sandbox's own Uint8Array, as they would be in a real worker.
const toSandboxBytes = vm.runInContext('(arr => new Uint8Array(arr))', sandbox);

class Uri {
    constructor(scheme, p) { this.scheme = scheme; this.path = p; this.fsPath = p; }
    toString() { return `${this.scheme}://${this.path}`; }
    static joinPath(base, ...parts) { return new Uri(base.scheme, path.posix.join(base.path, ...parts)); }
    static parse(s) { const m = /^([a-z-]+):\/\/(.*)$/.exec(s); return new Uri(m[1], m[2]); }
    static file(p) { return new Uri('file', p); }
}

const errors = [];
const written = [];
let provider = null;
const disposable = { dispose() { } };
const vscodeStub = {
    Uri,
    Disposable: { from: () => disposable },
    EventEmitter: class { constructor() { this.event = () => disposable; } fire() { } },
    RelativePattern: class { constructor(base, pattern) { this.base = base; this.pattern = pattern; } },
    ConfigurationTarget: { Global: 1 },
    workspace: {
        fs: {
            stat: async uri => ({ size: files[uri.path].length, mtime: 1 }),
            readFile: async uri => toSandboxBytes(files[uri.path]),
            writeFile: async (uri, bytes) => { written.push(uri.path); files[uri.path] = Buffer.from(bytes); }
        },
        getConfiguration: () => ({ get: () => undefined, update: async () => { } }),
        createFileSystemWatcher: () => ({ onDidChange: () => disposable, dispose() { } })
    },
    window: {
        registerCustomEditorProvider: (_viewType, p) => { provider = p; return disposable; },
        showWarningMessage: async () => undefined,
        showInformationMessage: async () => undefined,
        showErrorMessage: async message => { errors.push(message); },
        showQuickPick: async () => undefined
    },
    commands: { registerCommand: () => disposable, executeCommand: async () => undefined }
};

const bundle = fs.readFileSync(path.join(root, 'dist', 'web', 'extension.js'), 'utf8');
const mod = { exports: {} };
vm.runInContext(`(function (module, exports, require) {${bundle}\n})`, sandbox, { filename: 'dist/web/extension.js' })(
    mod, mod.exports, name => {
        if (name === 'vscode') { return vscodeStub; }
        throw new Error(`web bundle required a Node module: ${name}`);
    });

const context = {
    subscriptions: [],
    extensionUri: new Uri('https', '/ext'),
    globalState: { get: () => undefined, update: async () => { } }
};

/** Open a virtual file through the provider; resolves with its first 'update' message, or null. */
async function open(filePath) {
    const messages = [];
    let handler = null;
    const panel = {
        webview: {
            options: {}, html: '', cspSource: 'https://ext',
            asWebviewUri: uri => uri,
            postMessage: m => { messages.push(m); },
            onDidReceiveMessage: h => { handler = h; }
        },
        onDidDispose: () => disposable
    };
    const document = await provider.openCustomDocument(new Uri('vscode-vfs', filePath), {}, {});
    await provider.resolveCustomEditor(document, panel, {});
    for (let i = 0; i < 400 && !messages.some(m => m.type === 'update') && errors.length === 0; i++) {
        await new Promise(resolve => setTimeout(resolve, 25));
    }
    return { update: messages.find(m => m.type === 'update') || null, messages, handler, document, html: () => panel.webview.html };
}

(async () => {
    console.log('\n📋 Web bundle on a virtual file system');
    mod.exports.activate(context);
    assert(provider !== null, 'activates and registers the editor without Node built-ins');

    const csv = await open('/data/valid.csv');
    assert(!!csv.update && csv.update.text === csvBytes.toString('utf8'), 'CSV opens with its exact text');
    assert(csv.update.config.pagedViewAvailable === false, 'Paged View is not offered where there is no local disk');
    assert(/script-src 'nonce-[0-9a-f]{32}'/.test(csv.html()), 'the webview CSP gets a Web Crypto nonce');

    const gz = await open('/data/valid.csv.gz');
    assert(!!gz.update && gz.update.text === csvBytes.toString('utf8'), '.csv.gz is decompressed to the same text');
    assert(gz.update.config.readOnly === true && gz.update.fileExtension === 'csv', '.csv.gz is read-only and hinted as csv');
    await gz.handler({ type: 'edit', text: 'x,y\n1,2\n' });
    gz.document.text = 'x,y\n1,2\n';
    await provider.saveCustomDocument(gz.document, {});
    assert(written.length === 0, 'a gzip file is never overwritten, by an edit or by save');

    const tsvGz = await open('/data/tabs.tsv.gz');
    assert(!!tsvGz.update && tsvGz.update.fileExtension === 'tsv', '.tsv.gz is hinted as tsv');

    const bomb = await open('/data/bomb.csv.gz');
    assert(bomb.update === null && errors.some(e => /expands to more than 500 MB/.test(e)), 'a gzip that expands past 500 MB is refused');
    errors.length = 0;

    const bad = await open('/data/bad.csv.gz');
    assert(bad.update === null && errors.some(e => /not a valid gzip archive or is truncated/.test(e)), 'invalid gzip reports a useful error');
    errors.length = 0;

    const xlsx = await open('/data/book.xlsx');
    assert(!!xlsx.update && same(xlsx.update.sheets, ['Summary', 'Sales Data', '2026 Q1']) && xlsx.update.activeSheet === 'Summary',
        'Excel workbook opens with its sheet list');
    await xlsx.handler({ type: 'switchSheet', sheetName: 'Sales Data' });
    const updates = () => xlsx.messages.filter(m => m.type === 'update');
    for (let i = 0; i < 200 && updates().length < 2; i++) { await new Promise(resolve => setTimeout(resolve, 25)); } // the host replies asynchronously
    const second = updates()[1];
    // ExcelJS (the reader up to 2.0.1, now a dev dependency) must give the same text for this file.
    const ExcelJS = require('exceljs');
    const reference = new ExcelJS.Workbook();
    await reference.xlsx.load(files['/data/book.xlsx']);
    const esc = v => /[",\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
    const expected = name => { const lines = []; reference.getWorksheet(name).eachRow({ includeEmpty: true }, row => {
        const cells = []; for (let c = 1; c <= reference.getWorksheet(name).columnCount; c++) { const v = row.getCell(c).value; cells.push(esc(v == null ? '' : v instanceof Date ? v.toISOString() : String(typeof v === 'object' && 'result' in v ? v.result : v))); }
        lines.push(cells.join(',')); }); return lines.join('\r\n') + '\r\n'; };
    assert(xlsx.update.text === expected('Summary') && !!second && second.text === expected('Sales Data'),
        'Excel sheets match what ExcelJS produced, including after a sheet switch');

    // ExcelJS was dropped because its browser bundle embeds a cryptography polyfill.
    assert(!/elliptic|secp256k1|createCipheriv|crypto-browserify|sha512/.test(bundle), 'no cryptography library is bundled');

    const jsonl = await open('/data/rows.jsonl');
    assert(!!jsonl.update && jsonl.update.text.startsWith('id,name,'), 'JSONL opens as a table');

    const parquet = await open('/data/types.parquet');
    assert(!!parquet.update && parquet.update.text.split('\r\n').length > 2, 'Parquet (snappy) opens from in-memory bytes');
    assert(parquet.update.config.pagedViewAvailable === true, 'Parquet keeps Paged View without a local disk');

    await csv.handler({ type: 'runQuery', query: 'SELECT COUNT(*) AS n FROM ? WHERE [a] > 1', data: [{ a: 1 }, { a: 2 }, { a: 3 }] });
    const result = csv.messages.find(m => m.type === 'queryResult');
    assert(!!result && result.result[0].n === 2, 'SQL runs with the bundled alasql');
    await csv.handler({ type: 'runQuery', query: 'SELECT value FROM ?', data: [{ value: 1.2345678901234567 }] });
    const precise = csv.messages.filter(m => m.type === 'queryResult').at(-1);
    assert(precise.result[0].value === 1.2345678901234567, 'SQL preserves significant digits in selected values');

    assert(errors.length === 0, `no error messages were shown${errors.length ? ': ' + errors.join(' | ') : ''}`);

    console.log(`\n${passed} passed, ${failed} failed`);
    process.exit(failed > 0 ? 1 : 0);
})().catch(err => { console.error(err); process.exit(1); });
