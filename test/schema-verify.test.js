import { readdirSync, readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { schemaDb } from './d1.js';

// `npm run db:verify` is the check that a live database has every migrated
// column. It is only worth running if it names all of them: a database patched
// by hand with 027's first column alone passed it, then failed every booking.
const scripts = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).scripts;
const verify = scripts['db:verify'].match(/--command="([\s\S]+)"\s*$/)[1];

function checkedColumns() {
  const checked = new Map();
  for (const [, columns, table] of verify.matchAll(/\(SELECT ((?:[^()]|\([^()]*\))*?) FROM (\w+)\)/g)) {
    const names = checked.get(table) || new Set();
    for (const [, column] of columns.matchAll(/count\((\w+)\)/g)) names.add(column);
    checked.set(table, names);
  }
  return checked;
}

it('checks every column a migration adds', () => {
  const checked = checkedColumns();
  const dir = new URL('../migrations/', import.meta.url);
  const missing = [];
  for (const file of readdirSync(dir).filter((name) => name.endsWith('.sql'))) {
    const text = readFileSync(new URL(file, dir), 'utf8').replace(/--.*$/gm, '');
    for (const [, table, column] of text.matchAll(/ALTER TABLE\s+(\w+)\s+ADD COLUMN\s+(\w+)/gi)) {
      if (!checked.get(table)?.has(column)) missing.push(`${file}: ${table}.${column}`);
    }
  }
  expect(missing).toEqual([]);
});

// The health check reads it, and a database created between 13 and 25 Aug
// 2026 never got it from the migrations alone.
it('checks the heartbeat table behind the health check', () => {
  expect(checkedColumns().get('heartbeat')?.has('beat_at')).toBe(true);
});

it('runs cleanly against a fresh schema', () => {
  const sql = schemaDb();
  try {
    // The figure is a count of whatever rows exist; only an error matters.
    expect(sql.prepare(verify).get()).toEqual({ schema_ok: expect.any(Number) });
  } finally { sql.close(); }
});
