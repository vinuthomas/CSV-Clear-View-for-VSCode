export function isGzipPath(path: string): boolean {
	return /\.gz$/i.test(path);
}

/**
 * Decompress gzip bytes, refusing output over maxBytes so a small archive
 * cannot exhaust memory. Uses the web-standard stream, which exists in both
 * the desktop (Node) and the web extension host.
 */
export async function gunzip(bytes: Uint8Array, maxBytes: number): Promise<Uint8Array> {
	const g = globalThis as any; // Blob / DecompressionStream are not in the es2020 lib typings
	const reader = new g.Blob([bytes]).stream().pipeThrough(new g.DecompressionStream('gzip')).getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	for (;;) {
		let part: { done: boolean; value?: Uint8Array };
		try {
			part = await reader.read();
		} catch {
			throw new Error('the file is not a valid gzip archive or is truncated');
		}
		const { done, value } = part;
		if (done) { break; }
		if (!value) { continue; }
		total += value.length;
		if (total > maxBytes) {
			await reader.cancel().catch(() => { /* already closed */ });
			throw new Error(`it expands to more than ${Math.round(maxBytes / (1024 * 1024))} MB`);
		}
		chunks.push(value);
	}
	const out = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) { out.set(chunk, offset); offset += chunk.length; }
	return out;
}
