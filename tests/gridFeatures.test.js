/**
 * Hide columns, Expand JSON column and Quick chart (media/csv.js).
 * csv.js touches `document` at load time, so the functions are pulled out by
 * name and run against stubs, as in tests/structuralEdit.test.js.
 *
 * Run with: node tests/gridFeatures.test.js
 */

const fs = require('fs');
const path = require('path');

let passed = 0;
let failed = 0;
function assert(condition, testName) {
    if (condition) { passed++; console.log(`  ✅ ${testName}`); }
    else { failed++; console.log(`  ❌ ${testName}`); }
}
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

const csv = fs.readFileSync(path.join(__dirname, '..', 'media', 'csv.js'), 'utf8');
const fn = name => {
    const m = csv.match(new RegExp(`function ${name}\\([\\s\\S]*?\\n}\\n`));
    if (!m) { throw new Error(`${name} not found in media/csv.js`); }
    return m[0];
};
const constant = name => {
    const m = csv.match(new RegExp(`const ${name} = .*;`));
    if (!m) { throw new Error(`${name} not found in media/csv.js`); }
    return m[0];
};

// ---------------------------------------------------------------------------
console.log('\n📋 Expand JSON column');

function expand(data, col, { editable = true, query = false } = {}) {
    const calls = { commits: 0, shown: 0 };
    const api = new Function('originalRawData', 'calls', `
        const isChunkedMode = false, dupesOnlyMode = false;
        const isShowingQueryResult = () => ${query};
        const canEditStructure = () => ${editable};
        const commitStructuralEdit = () => { calls.commits++; };
        const showData = () => { calls.shown++; };
        ${constant('MAX_SPLIT_COLUMNS')}
        ${fn('padRows')} ${fn('canExpandJson')} ${fn('expandJsonColumn')}
        return { canExpandJson, expandJsonColumn };`)(data, calls);
    return { api, calls };
}

{
    const data = [
        ['id', 'address', 'note'],
        ['1', '{"city":"London","geo":{"lat":51.5}}', 'a'],
        ['2', 'not json', 'b'],
        ['3', '{"zip":null,"city":"Paris","tags":["x"]}', 'c'],
        ['4']
    ];
    const { api, calls } = expand(data, 1);
    assert(api.canExpandJson(1) && !api.canExpandJson(2), 'offered only for a column holding JSON objects');
    const added = api.expandJsonColumn(1);
    assert(added === 4 && same(data[0], ['id', 'address', 'address.city', 'address.geo', 'address.zip', 'address.tags', 'note']),
        'adds one parent.key column per key, in first-seen order, after the original');
    assert(same(data[1], ['1', '{"city":"London","geo":{"lat":51.5}}', 'London', '{"lat":51.5}', '', '', 'a']),
        'scalars become text, nested values stay JSON, missing keys are empty');
    assert(same(data[2], ['2', 'not json', '', '', '', '', 'b']), 'a non-JSON cell keeps its value and gets empty children');
    assert(same(data[3].slice(2, 6), ['Paris', '', '', '["x"]']), 'null becomes an empty cell');
    assert(data[4].length === 6 && data[4][1] === '', 'ragged rows are padded');
    assert(calls.commits === 1 && calls.shown === 0, 'an editable file gets one undoable edit');
}

{
    const data = [['payload'], ['{"a":1}']];
    const { api, calls } = expand(data, 0, { editable: false });
    api.expandJsonColumn(0);
    assert(calls.commits === 0 && calls.shown === 1, 'a read-only file changes in the view only and is never saved');
}

{
    const data = [['p'], ['{"constructor":1,"__proto__":{"x":1}}'], ['{"b":2}']];
    const { api } = expand(data, 0);
    api.expandJsonColumn(0);
    assert(same(data[0], ['p', 'p.constructor', 'p.__proto__', 'p.b']) && same(data[2], ['{"b":2}', '', '', '2']),
        'keys named constructor or __proto__ never read inherited values');
}

{
    const wide = {};
    for (let i = 0; i < 51; i++) { wide['k' + i] = i; }
    const data = [['p'], [JSON.stringify(wide)]];
    const { api, calls } = expand(data, 0);
    assert(typeof api.expandJsonColumn(0) === 'string' && data[0].length === 1 && calls.commits === 0, 'more than 50 keys is refused, data untouched');
    const arrays = [['p'], ['[1,2]'], ['{bad']];
    assert(typeof expand(arrays, 0).api.expandJsonColumn(0) === 'string', 'arrays and broken JSON are not expanded');
    assert(!expand([['p'], ['{"a":1}']], 0, { query: true }).api.canExpandJson(0), 'not offered on SQL results');
}

// ---------------------------------------------------------------------------
console.log('\n📋 Quick chart');

const chart = new Function(`
    const escapeHtml = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
    ${constant('CHART_MAX_BARS')} ${constant('CHART_MAX_POINTS')}
    ${fn('fmtNum')} ${fn('chartSeries')} ${fn('chartSvg')}
    return { chartSeries, chartSvg };`)();

{
    const data = [['region', 'sales'], ['West', '10'], ['East', '5.5'], ['West', '2'], ['North', 'n/a'], ['East', '']];
    const bar = chart.chartSeries(data, 0, 1, 'bar');
    assert(same(bar.points, [{ label: 'West', value: 12 }, { label: 'East', value: 5.5 }]) && bar.skipped === 2,
        'bar: sums Y per X in first-seen order and skips non-numbers');
    const count = chart.chartSeries(data, 0, -1, 'bar');
    assert(same(count.points.map(p => p.value), [2, 2, 1]) && count.skipped === 0, 'bar: Count of rows counts every row');
    const line = chart.chartSeries(data, 0, 1, 'line');
    assert(same(line.points.map(p => p.value), [10, 5.5, 2]), 'line: one point per numeric row, in view order');
}

{
    const data = [['k', 'v']];
    for (let i = 0; i < 2000; i++) { data.push(['k' + i, String(i)]); }
    const bar = chart.chartSeries(data, 0, 1, 'bar');
    assert(bar.points.length === 30 && bar.total === 2000, 'bar: capped at 30 groups, total reported');
    const line = chart.chartSeries(data, 0, 1, 'line');
    assert(line.points.length === 500 && line.total === 2000 && line.points[1].value === 4, 'line: thinned evenly to 500 points');
}

{
    const svg = chart.chartSvg([{ label: '<b>"x"', value: -3 }, { label: 'y', value: 7 }], 'bar');
    assert(!svg.includes('<b>') && svg.includes('&lt;b'), 'labels are escaped in the SVG');
    assert((svg.match(/<rect class="chart-bar"/g) || []).length === 2 && !/NaN|Infinity/.test(svg), 'bar: one rect per point, negative values included');
    assert(!svg.includes('<title') && !svg.includes('style='), 'no <title> or inline style (CSP)');
    const flat = chart.chartSvg([{ label: 'a', value: 0 }], 'line');
    assert(flat.includes('<polyline') && !/NaN|Infinity/.test(flat), 'line: an all-zero series still draws');
}

// ---------------------------------------------------------------------------
console.log('\n📋 Hide columns');

function hidden({ widths, hide, frozen = [] }) {
    const queries = [];
    const fakeTable = { querySelectorAll: sel => { queries.push(sel); return []; } };
    const api = new Function('headerTable', 'table', 'columnWidths', 'hiddenCols', 'frozenCols',
        `${fn('shownTableWidth')} ${fn('applyHiddenColumns')} return { shownTableWidth, applyHiddenColumns };`)(
        fakeTable, fakeTable, widths, new Set(hide), new Set(frozen));
    api.applyHiddenColumns();
    return { width: api.shownTableWidth(), selectors: queries.filter(q => q !== '.col-hidden') };
}

{
    const plain = hidden({ widths: [100, 200, 300, 400], hide: [1, 3] });
    assert(plain.width === 400, 'table width leaves out hidden columns');
    assert(plain.selectors[0] === 'tr > :nth-child(2),col:nth-child(2),tr > :nth-child(4),col:nth-child(4)',
        'hidden cells are addressed by their position in the row');
    const withPane = hidden({ widths: [100, 200, 300, 400], hide: [2], frozen: [0] });
    assert(withPane.selectors[0] === 'tr > :nth-child(3),col:nth-child(3)',
        'with a frozen pane, positions count the spacer cell and skip frozen columns');
    assert(hidden({ widths: [100, 200], hide: [] }).selectors.length === 0, 'nothing hidden: only stale marks are cleared');
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
