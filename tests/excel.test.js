/**
 * Excel (.xlsx) Read-Only Viewing Tests for CSV ClearView
 *
 * Tests the workbook -> CSV conversion used to render .xlsx files
 * through the existing CSV grid pipeline (src/csvEditor.ts).
 * Run with: node tests/excel.test.js
 */

const ExcelJS = require('exceljs');

let passed = 0;
let failed = 0;
const failures = [];

function assert(condition, testName) {
    if (condition) {
        passed++;
        console.log(`  ✅ ${testName}`);
    } else {
        failed++;
        failures.push(testName);
        console.log(`  ❌ ${testName}`);
    }
}

function assertEqual(actual, expected, testName) {
    if (JSON.stringify(actual) === JSON.stringify(expected)) {
        passed++;
        console.log(`  ✅ ${testName}`);
    } else {
        failed++;
        failures.push(testName);
        console.log(`  ❌ ${testName}`);
        console.log(`     Expected: ${JSON.stringify(expected)}`);
        console.log(`     Actual:   ${JSON.stringify(actual)}`);
    }
}

// ============================================================
// The real path: read-excel-file reads the bytes, rowsToCsv (src/toCsv.ts) makes the text.
// ExcelJS is a dev dependency here, used only to write test workbooks.
// ============================================================

const fs = require('fs');
const path = require('path');
const ts = require('typescript');
const readXlsx = require('read-excel-file/universal-single-thread');

const toCsvModule = { exports: {} };
new Function('module', 'exports', ts.transpileModule(
    fs.readFileSync(path.join(__dirname, '..', 'src', 'toCsv.ts'), 'utf8'),
    { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } }).outputText)(toCsvModule, toCsvModule.exports);
const { rowsToCsv } = toCsvModule.exports;

/** Sheets of a workbook as the extension reads them: [{ sheet, data }]. */
async function read(wb) {
    return readXlsx(new Uint8Array(await wb.xlsx.writeBuffer()), { trim: false });
}
async function sheetCsv(wb, name) {
    return rowsToCsv((await read(wb)).find(s => s.sheet === name).data);
}

async function runTests() {
    console.log('📊 Excel (.xlsx) Support Tests\n');

    // --------------------------------------------------------
    console.log('1. Basic worksheet -> CSV conversion');
    // --------------------------------------------------------
    {
        const wb = new ExcelJS.Workbook();
        const ws = wb.addWorksheet('Sheet1');
        ws.addRow(['Name', 'Age', 'City']);
        ws.addRow(['Alice', 30, 'NYC']);
        ws.addRow(['Bob', 25, 'LA']);

        const csv = await sheetCsv(wb, 'Sheet1');
        assertEqual(
            csv,
            'Name,Age,City\r\nAlice,30,NYC\r\nBob,25,LA\r\n',
            'Simple grid converts to CSV with header + data rows'
        );
    }

    // --------------------------------------------------------
    console.log('\n2. CSV-escaping edge cases');
    // --------------------------------------------------------
    {
        const wb = new ExcelJS.Workbook();
        const ws = wb.addWorksheet('Sheet1');
        ws.addRow(['Smith, John', 'He said "hi"', 'Line1\nLine2']);

        const csv = await sheetCsv(wb, 'Sheet1');
        assertEqual(
            csv,
            '"Smith, John","He said ""hi""","Line1\nLine2"\r\n',
            'Comma, quote, and embedded-newline cells are all correctly quoted/escaped'
        );
    }

    // --------------------------------------------------------
    console.log('\n3. Formulas, dates, and empty cells');
    // --------------------------------------------------------
    {
        const wb = new ExcelJS.Workbook();
        const ws = wb.addWorksheet('Sheet1');
        ws.getCell('A1').value = { formula: 'A2+A3', result: 42 };
        ws.getCell('B1').value = new Date('2026-01-15T00:00:00.000Z');
        ws.getCell('C1').value = null;

        const csv = await sheetCsv(wb, 'Sheet1');
        assertEqual(csv, '42,2026-01-15T00:00:00.000Z\r\n', 'Formula result and ISO date rendered; a trailing empty cell adds no column');
    }

    // --------------------------------------------------------
    console.log('\n4. Multi-sheet workbook name extraction');
    // --------------------------------------------------------
    {
        const wb = new ExcelJS.Workbook();
        wb.addWorksheet('Summary');
        wb.addWorksheet('Raw Data');
        wb.addWorksheet('2026 Q1');

        wb.worksheets.forEach(ws => ws.addRow(['x']));
        const names = (await read(wb)).map(s => s.sheet);
        assertEqual(names, ['Summary', 'Raw Data', '2026 Q1'], 'Sheet names extracted in workbook order');
    }

    // --------------------------------------------------------
    console.log('\n5. Rich text, hyperlinks, merged cells, formula errors and ragged rows');
    // --------------------------------------------------------
    {
        const wb = new ExcelJS.Workbook();
        const ws = wb.addWorksheet('Sheet1');
        ws.addRow([{ richText: [{ text: 'bold', font: { bold: true } }, { text: ' tail' }] }, { text: 'site', hyperlink: 'https://example.com' }, '  spaced  ']);
        ws.addRow([{ formula: '1/0', result: { error: '#DIV/0!' } }, 1, 2, 'extra']);
        ws.mergeCells('A3:C3'); ws.getCell('A3').value = 'merged';
        assertEqual(await sheetCsv(wb, 'Sheet1'),
            'bold tail,site,  spaced  ,\r\n,1,2,extra\r\nmerged,,,\r\n',
            'Rich text and links give their text, spaces are kept, an error formula is empty, a merged value sits in its first cell');
    }

    // --------------------------------------------------------
    console.log('\n' + '='.repeat(50));
    console.log(`Results: ${passed} passed, ${failed} failed`);
    if (failed > 0) {
        console.log('\nFailed tests:');
        failures.forEach(f => console.log(`  ❌ ${f}`));
        process.exit(1);
    } else {
        console.log('All tests passed! ✅');
        process.exit(0);
    }
}

runTests().catch(e => {
    console.error('Test runner error:', e);
    process.exit(1);
});
