/**
 * Tidies SQL results before they are shown or exported.
 *
 * Floating-point sums pick up binary noise (SUM of prices → 361455.26999999996).
 * A double holds 15–17 significant digits, so rounding to 15 removes the noise
 * without changing any value that was typed or stored in the file.
 */
export function cleanFloat(v: unknown): unknown {
	return typeof v === 'number' && Number.isFinite(v) && !Number.isInteger(v)
		? Number(v.toPrecision(15))
		: v;
}

/** Rounds float noise in every top-level value of each result row, in place. */
export function cleanFloatNoise(rows: unknown[]): void {
	for (const row of rows) {
		if (row && typeof row === 'object') {
			const r = row as Record<string, unknown>;
			for (const k of Object.keys(r)) { r[k] = cleanFloat(r[k]); }
		}
	}
}
