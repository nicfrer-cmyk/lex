// בדיקות לגשר ל"המשרד" (office-bridge), שלב 1: קריאה בלבד.
// מייבא את הקוד שרץ בשרת עצמו (type-stripping של Node), לא העתק שלו.

'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const SHARED = path.join(__dirname, '..', 'supabase', 'functions', '_shared');
const load = () => import('file://' + path.join(SHARED, 'office-bridge-core.ts').replace(/\\/g, '/'));

const TODAY = '2026-12-04';
const db = () => ({
  clients: [
    { id: 'cl-leon', name: 'לאון בדיקה', type: 'individual', phone: '050-0000001', email: 'leon@example.test', idNum: '000000018', address: 'רחוב 1', notes: 'פנימי' },
    { id: 'cl-dana', name: 'דנה דוגמה', phone: '050-0000002' },
  ],
  cases: [
    { id: 'cs-egged', name: 'אגד', client: 'cl-leon', status: 'active', stage: 'execution', court: 'לשכת הוצאה לפועל', number: '500000-01-26', debtorName: 'חברת דוגמה בע"מ', notes: 'הערה פנימית', amount: 12500, debtorId: '123' },
    { id: 'cs-other', name: 'דוגמה נ\' דוגמה', client: 'cl-dana', status: 'active' },
    { id: 'cs-closed', name: 'תיק סגור', client: 'cl-leon', status: 'closed' },
  ],
  events: [
    { id: 'ev-1', title: 'מועד להגשה', date: '2026-12-10', caseId: 'cs-egged', type: 'deadline' },
    { id: 'ev-2', title: 'דיון', date: '2026-12-20', time: '09:30', caseId: 'cs-other' },
    { id: 'ev-old', title: 'עבר', date: '2026-01-05', caseId: 'cs-egged' },
    { id: 'ev-far', title: 'רחוק', date: '2027-06-01', caseId: 'cs-egged' },
  ],
  tasks: [
    { id: 'tk-1', text: 'ייפוי כוח מלאון', due: '2026-12-05', caseId: 'cs-egged', done: false, priority: 'urgent' },
    { id: 'tk-2', text: 'בוצע', due: '2026-12-06', caseId: 'cs-egged', done: true },
  ],
  docs: [{ id: 'dc-1', name: 'בקשת ביצוע', cat: 'בקשות', caseId: 'cs-egged', date: '1.12.2026', ext: 'doc', filePath: 'office/docs/x.docx' }],
  payments: [{ id: 'p', caseId: 'cs-egged', amount: 100, date: '2026-12-01' }],
  leads: [], timeEntries: [], trustTransactions: [], efilingBundles: {}, counters: {}, settings: {},
});

test('רק פעולות מהרשימה הסגורה', async () => {
  const { parseBridgeRequest, BridgeInputError } = await load();
  for (const op of ['save_db', 'delete_case', 'update', '', null, 42]) {
    assert.throws(() => parseBridgeRequest({ op }), BridgeInputError, String(op));
  }
  assert.throws(() => parseBridgeRequest(null), BridgeInputError);
  assert.throws(() => parseBridgeRequest([]), BridgeInputError);
});

test('המשרד לא נבחר מהבקשה: שדה office_id או פרמטר לא מוכר נדחים', async () => {
  const { parseBridgeRequest, BridgeInputError } = await load();
  assert.throws(() => parseBridgeRequest({ op: 'find_clients', office_id: 'x', params: { q: 'a' } }), BridgeInputError);
  assert.throws(() => parseBridgeRequest({ op: 'find_clients', params: { q: 'a', officeId: 'x' } }), BridgeInputError);
  assert.throws(() => parseBridgeRequest({ op: 'get_case', params: { id: 'a', include: 'all' } }), BridgeInputError);
});

test('ולידציה של פרמטרים', async () => {
  const { parseBridgeRequest, runBridgeOp, BridgeInputError } = await load();
  const run = (op, params) => runBridgeOp(db(), parseBridgeRequest({ op, params }), TODAY);
  assert.throws(() => run('find_clients', {}), BridgeInputError);
  assert.throws(() => run('find_clients', { q: 'x'.repeat(81) }), BridgeInputError);
  assert.throws(() => run('find_clients', { q: { $ne: 1 } }), BridgeInputError);
  assert.throws(() => run('find_cases', {}), BridgeInputError);
  assert.throws(() => run('list_deadlines', { days: 0 }), BridgeInputError);
  assert.throws(() => run('list_deadlines', { days: 1.5 }), BridgeInputError);
  assert.throws(() => run('list_deadlines', { days: '30' }), BridgeInputError);
  assert.throws(() => run('find_cases', { q: 'a', includeClosed: 'yes' }), BridgeInputError);
});

test('find_clients: מוצא את לאון, בלי ת"ז, כתובת והערות', async () => {
  const { parseBridgeRequest, runBridgeOp } = await load();
  const r = runBridgeOp(db(), parseBridgeRequest({ op: 'find_clients', params: { q: 'לאון' } }), TODAY);
  assert.equal(r.total, 1);
  assert.deepEqual(Object.keys(r.clients[0]).sort(), ['email', 'id', 'name', 'phone', 'type']);
  assert.equal(r.clients[0].name, 'לאון בדיקה');
  assert.ok(!JSON.stringify(r).includes('000000018'));
});

test('find_cases: לפי שם תיק, שם לקוח ומספר; תיק סגור רק כשמבקשים', async () => {
  const { parseBridgeRequest, runBridgeOp } = await load();
  const run = (params) => runBridgeOp(db(), parseBridgeRequest({ op: 'find_cases', params }), TODAY);
  assert.deepEqual(run({ q: 'אגד' }).cases.map((c) => c.id), ['cs-egged']);
  assert.deepEqual(run({ q: 'לאון' }).cases.map((c) => c.id), ['cs-egged']);
  assert.deepEqual(run({ q: 'לאון', includeClosed: true }).cases.map((c) => c.id), ['cs-egged', 'cs-closed']);
  assert.deepEqual(run({ q: '500000-01-26' }).cases.map((c) => c.id), ['cs-egged']);
  assert.deepEqual(run({ clientId: 'cl-dana' }).cases.map((c) => c.id), ['cs-other']);
  const c = run({ q: 'אגד' }).cases[0];
  assert.deepEqual(c.client, { id: 'cl-leon', name: 'לאון בדיקה' });
  const s = JSON.stringify(c);
  for (const hidden of ['הערה פנימית', '12500', 'debtorId']) assert.ok(!s.includes(hidden), hidden);
});

test('get_case: משימות פתוחות ומועדים עתידיים בלבד', async () => {
  const { parseBridgeRequest, runBridgeOp } = await load();
  const r = runBridgeOp(db(), parseBridgeRequest({ op: 'get_case', params: { id: 'cs-egged' } }), TODAY);
  assert.deepEqual(r.case.openTasks.map((t) => t.id), ['tk-1']);
  assert.deepEqual(r.case.upcoming.map((e) => e.id), ['ev-1', 'ev-far']);
  assert.equal(r.case.docsCount, 1);
  assert.deepEqual(runBridgeOp(db(), parseBridgeRequest({ op: 'get_case', params: { id: 'nope' } }), TODAY), { case: null });
});

test('list_deadlines: חלון זמן, ממוין, בלי עבר ובלי משימות שבוצעו', async () => {
  const { parseBridgeRequest, runBridgeOp } = await load();
  const r = runBridgeOp(db(), parseBridgeRequest({ op: 'list_deadlines', params: { days: 30 } }), TODAY);
  assert.equal(r.until, '2027-01-03');
  assert.deepEqual(r.items.map((i) => i.id), ['tk-1', 'ev-1', 'ev-2']);
  const one = runBridgeOp(db(), parseBridgeRequest({ op: 'list_deadlines', params: { caseId: 'cs-other' } }), TODAY);
  assert.deepEqual(one.items.map((i) => i.id), ['ev-2']);
});

test('list_docs: בלי נתיב הקובץ באחסון', async () => {
  const { parseBridgeRequest, runBridgeOp } = await load();
  const r = runBridgeOp(db(), parseBridgeRequest({ op: 'list_docs', params: { caseId: 'cs-egged' } }), TODAY);
  assert.deepEqual(r.docs, [{ id: 'dc-1', name: 'בקשת ביצוע', category: 'בקשות', date: '1.12.2026', ext: 'doc' }]);
});

test('הגשר לא משנה את הנתונים', async () => {
  const { parseBridgeRequest, runBridgeOp } = await load();
  const d = db();
  const before = JSON.stringify(d);
  for (const [op, params] of [['find_clients', { q: 'ל' }], ['find_cases', { q: 'א' }], ['get_case', { id: 'cs-egged' }], ['list_deadlines', {}], ['list_docs', { caseId: 'cs-egged' }]]) {
    runBridgeOp(d, parseBridgeRequest({ op, params }), TODAY);
  }
  assert.equal(JSON.stringify(d), before);
});
