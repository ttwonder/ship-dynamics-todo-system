import assert from 'node:assert/strict';
import fs from 'node:fs';
import ts from 'typescript';

// Check the live App -> WorkCenter boundary, not a historical snapshot of other pages.
const printer = ts.createPrinter({ removeComments: true });
function workCenter(text) {
  const file = ts.createSourceFile('App.tsx', text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  assert.equal(file.parseDiagnostics.length, 0, 'invalid TSX');
  const calls = [];
  function visit(node) {
    if ((ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) && node.tagName.getText(file) === 'WorkCenter') calls.push(node);
    ts.forEachChild(node, visit);
  }
  visit(file);
  assert.equal(calls.length, 1, 'one WorkCenter call site');
  const [call] = calls;
  const print = node => printer.printNode(ts.EmitHint.Unspecified, node, file);
  const guards = [];
  for (let n = call; n.parent; n = n.parent) {
    const p = n.parent;
    if (ts.isBinaryExpression(p) && p.right === n && p.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) guards.push(print(p.left));
  }
  const props = new Map();
  for (const attr of call.attributes.properties) {
    assert.ok(ts.isJsxAttribute(attr), 'no spread overriding WorkCenter props');
    const name = attr.name.getText(file);
    assert.ok(!props.has(name), `duplicate ${name}`);
    props.set(name, attr);
  }
  return { call, guards, props, values: Object.fromEntries([...props].map(([name, attr]) => [name, print(attr)])) };
}

// Use the same TS printer on both sides so layout, comments and prop order can change.
const expected = workCenter(`<WorkCenter
  data={roleVisibleData} user={currentUser} vessels={activeVessels} batchContext={listBatchContext}
  onOpenTask={openTask} onOpenVessel={openVesselEditor}
  onOpenInternalControl={caseId=>{if(canAccessTab(currentUser,'internalControl'))setRequestedInternalControlCaseId(caseId);}}
  onBatchComplete={batchCompleteTasks} onDismiss={dismissFromMyWorkCenter}
  onBatchDelete={(taskIds,caseIds)=>batchDeleteTasks(taskIds,caseIds,true)}
  canComplete={canCloseTasks&&currentUser.role!=='vessel'} canDelete={canDeleteTasks} canPrint={canExportReports}
  onPrint={()=>print('我的待辦清單','work-center')}
  markAllRead={()=>setData(previous=>markOwnNotificationsRead(previous,currentUser.id,nowIso()))}
/>`).values;
function verify(text) {
  const view = workCenter(text);
  assert.ok(view.guards.includes("tab === 'work'"), 'work tab required');
  assert.ok(view.guards.includes('canAccessTab(currentUser, tab)'), 'tab access required');
  assert.deepEqual(view.values, expected, 'WorkCenter wiring');
  return view;
}
const source = fs.readFileSync('src/App.tsx', 'utf8');
const { call, props } = verify(source);
// Mutate only this call site, even when other lists share the same callbacks.
const mutations = {
  data: 'data', user: 'otherUser', vessels: 'data.vessels', batchContext: 'wrongContext',
  onDismiss: 'batchDeleteTasks', onBatchComplete: 'dismissFromMyWorkCenter',
  onBatchDelete: '(tasks,cases)=>batchDeleteTasks(cases,tasks,true)',
  canComplete: 'canCloseTasks', canDelete: 'true', canPrint: 'true',
};
for (const [name, value] of Object.entries(mutations)) {
  const attr = props.get(name);
  const broken = source.slice(0, attr.getStart()) + `${name}={${value}}` + source.slice(attr.end);
  assert.throws(() => verify(broken), /WorkCenter wiring/, name);
}
for (const [extra, message] of [['{...other}', /no spread/], ['data={data}', /duplicate data/]]) {
  assert.throws(() => verify(source.slice(0, call.tagName.end) + ' ' + extra + source.slice(call.tagName.end)), message);
}
verify(source + '\nconst unrelated = <aside>Other page</aside>;');
console.log('PASS WorkCenter: tab access, personal scope, session, editor, print, batch callbacks and permission bindings');
