import assert from 'node:assert/strict';
import { gzipSync } from 'node:zlib';
import { build } from 'vite';

// Follow the actual production graph: a smaller main file alone can just mean
// that the same bytes moved into a statically imported shared chunk.
const { output } = await build({ build: { write: false } });
const chunks = new Map(output.filter(file => file.type === 'chunk').map(c => [c.fileName, c]));
const main = [...chunks.values()].find(c => c.isEntry && c.name === 'main');
assert.ok(main, 'main entry');
const html = output.find(file => file.fileName === 'index.html').source;
const initial = new Set();
function visit(name) {
  if (initial.has(name)) return;
  const chunk = chunks.get(name);
  assert.ok(chunk, `missing import: ${name}`);
  initial.add(name);
  chunk.imports.forEach(visit);
}
visit(main.fileName);
for (const name of chunks.keys()) if (html.includes(name)) visit(name);
let bytes = 0, gzipBytes = 0;
for (const name of initial) {
  const { code } = chunks.get(name);
  bytes += Buffer.byteLength(code);
  gzipBytes += gzipSync(code).length;
}
console.log({ mainBytes: Buffer.byteLength(main.code), initialJsFiles: initial.size, bytes, gzipBytes });
const deferred = ['/src/WorkCenter.tsx', '/src/VesselDetailPage.tsx', '/src/PageStatistics.tsx', '/node_modules/exceljs/'];
for (const modulePath of deferred) {
  const owners = [...chunks.values()].filter(c => Object.keys(c.modules).some(id => id.replaceAll('\\', '/').includes(modulePath)));
  assert.ok(owners.length, `${modulePath} must still be built`);
  for (const c of owners) assert.ok(!initial.has(c.fileName), `${modulePath} eagerly loaded via ${c.fileName}`);
}
console.log('PASS main entry: personal list, vessel detail, statistics and ExcelJS outside the initial JS graph');
