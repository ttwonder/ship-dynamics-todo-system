import assert from 'node:assert/strict';
import { expiredRestorePoints } from '../src/recordRetention.ts';
const generatedAt='2026-12-22T20:00:00+08:00', old='2026-12-19T11:59:59Z';
const boundary='2026-12-19T12:00:00Z';
const preview=(times,extra={})=>expiredRestorePoints({sourceAuthority:{source:'records-v1',admitted:true},generatedAt,
  revisionHistoryCount:times.length,currentRevision:times.length,
  revisions:times.map((savedAt,i)=>({revision:i+1,savedAt,current:i+1===times.length})).reverse(),...extra});
const times=[old,old,old,boundary,generatedAt];
assert.deepEqual(preview(times),[1,2]);
assert.deepEqual(preview([old,old,old]),[1,2]);
assert.deepEqual(preview([old,boundary,old,generatedAt]),[]);
assert.deepEqual(preview([old,old,'wrong',generatedAt]),[]);
assert.deepEqual(preview(Array(251).fill(old)).length,250);
for (const extra of [{currentRevision:4},{revisionHistoryCount:3},{generatedAt:'invalid'},
  {sourceAuthority:{source:'legacy',admitted:true}},{sourceAuthority:{source:'records-v1',admitted:false}}]) {
  assert.deepEqual(preview(times,extra),[]);
}
console.log('PASS server time, inclusive 72h, protected boundary and head, partial/invalid/legacy/inactive/large');
