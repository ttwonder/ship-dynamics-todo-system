import assert from 'node:assert/strict';
import fs from 'node:fs';

export const statsPatch = 'supabase/migrations/20261222193000_record_storage_sections.sql';
export const statsCheck = 'supabase/verification/record_storage_sections_readback.sql';
export const readSql = path => fs.readFileSync(path, 'utf8').replaceAll('\r\n', '\n');

// Development fixtures start private. Use only the published stats RPC's actual
// release permissions before rehearsing the incremental production patch.
export async function publishOriginalStats(db) {
  const lines = readSql('supabase/release/05_install_record_storage.sql').split('\n')
    .filter(line => /^(ALTER FUNCTION|REVOKE ALL ON FUNCTION|GRANT EXECUTE ON FUNCTION) public\.get_ship_dynamics_record_storage_stats_v1\(text, text\)/.test(line));
  assert.equal(lines.length, 4);
  await db.exec(lines.join('\n'));
}
