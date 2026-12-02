/**
 * SQL result float-noise tests (src/sqlResult.ts)
 *
 * Run with: node tests/sqlResult.test.js
 */

const fs = require('fs');
const path = require('path');
const Module = require('module');
const ts = require('typescript');
const alasql = require('alasql');

let passed = 0;
let failed = 0;
function assert(condition, testName) {
    if (condition) { passed++; console.log(`  ✅ ${testName}`); }
    else { failed++; console.log(`  ❌ ${testName}`); }
}

const srcPath = path.join(__dirname, '..', 'src', 'sqlResult.ts');
const js = ts.transpileModule(fs.readFileSync(srcPath, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 }
}).outputText;
const mod = new Module(srcPath);
mod._compile(js, srcPath);
const { cleanFloat, cleanFloatNoise } = mod.exports;

console.log('\n📋 cleanFloat');
assert(cleanFloat(361455.26999999996) === 361455.27, '361455.26999999996 → 361455.27');
assert(cleanFloat(0.1 + 0.2) === 0.3, '0.1 + 0.2 → 0.3');
assert(cleanFloat(3.14159) === 3.14159, 'ordinary decimals unchanged');
assert(cleanFloat(9007199254740993n) === 9007199254740993n, 'BigInt untouched');
assert(cleanFloat(9007199254740991) === 9007199254740991, 'large integers untouched');
assert(cleanFloat('0.30000000000000004') === '0.30000000000000004', 'strings untouched');
assert(Number.isNaN(cleanFloat(NaN)) && cleanFloat(Infinity) === Infinity, 'NaN / Infinity untouched');
assert(cleanFloat(null) === null && cleanFloat(undefined) === undefined, 'null / undefined untouched');

console.log('\n📋 cleanFloatNoise on a real AlaSQL SUM');
{
    const data = [{ p: 'A', t: 0.1 }, { p: 'A', t: 0.2 }, { p: 'B', t: 1.1 }, { p: 'B', t: 2.2 }];
    const raw = alasql('SELECT p, SUM(t) AS s FROM ? GROUP BY p ORDER BY p', [data]);
    assert(raw[0].s !== 0.3, 'AlaSQL really produces float noise (precondition)');
    cleanFloatNoise(raw);
    assert(raw[0].s === 0.3 && raw[1].s === 3.3, 'SUM results are clean after tidy');
    assert(raw[0].p === 'A', 'non-numeric columns unchanged');
}
{
    const rows = [null, 5, [0.1 + 0.2]];
    cleanFloatNoise(rows);
    assert(rows[0] === null && rows[1] === 5 && rows[2][0] === 0.3, 'tolerates null/scalar rows and array rows');
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
