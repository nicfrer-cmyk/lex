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

// ---------- שלב 2: הצעות ----------

const REF = 'office:approval:0001';

test('propose_task: הצעה בשדות ש-aiApplyApproval קורא, בלי לגעת בנתונים', async () => {
  const { parseBridgeRequest, buildProposal } = await load();
  const d = db();
  const before = JSON.stringify(d);
  const pr = buildProposal(d, parseBridgeRequest({ op: 'propose_task', params: { ref: REF, text: 'לקבל ייפוי כוח חתום', due: '2026-12-08', caseId: 'cs-egged', priority: 'urgent' } }), TODAY);
  assert.equal(pr.actionType, 'create_task');
  assert.equal(pr.caseId, 'cs-egged');
  assert.equal(pr.clientId, 'cl-leon');
  assert.equal(pr.risk, 'low');
  assert.deepEqual(pr.payload, { _origin: 'office', _ref: REF, text: 'לקבל ייפוי כוח חתום', due: '2026-12-08', caseId: 'cs-egged', priority: 'urgent', notes: '' });
  assert.equal(JSON.stringify(d), before);
});

test('propose_deadline: תאריך שעבר, תאריך לא קיים ושעה שבורה נדחים', async () => {
  const { parseBridgeRequest, buildProposal, BridgeInputError } = await load();
  const bp = (params) => buildProposal(db(), parseBridgeRequest({ op: 'propose_deadline', params: { ref: REF, title: 'הגשת תגובה', ...params } }), TODAY);
  assert.equal(bp({ date: '2026-12-15', time: '09:30', caseId: 'cs-egged' }).actionType, 'create_deadline');
  for (const bad of [{ date: '2026-12-01' }, { date: '2026-02-30' }, { date: '15.12.2026' }, { date: '2026-12-15', time: '25:00' }]) {
    assert.throws(() => bp(bad), BridgeInputError, JSON.stringify(bad));
  }
});

test('הצעה לתיק שלא קיים נדחית', async () => {
  const { parseBridgeRequest, buildProposal, BridgeInputError } = await load();
  assert.throws(() => buildProposal(db(), parseBridgeRequest({ op: 'propose_diary', params: { ref: REF, caseId: 'nope', text: 'x' } }), TODAY), BridgeInputError);
  assert.throws(() => buildProposal(db(), parseBridgeRequest({ op: 'propose_diary', params: { ref: REF, text: 'x' } }), TODAY), BridgeInputError);
});

test('ref חובה ובפורמט סגור', async () => {
  const { parseBridgeRequest, buildProposal, BridgeInputError } = await load();
  for (const ref of [undefined, 'short', 'a b c d e f g h', '<script>alert(1)</script>']) {
    assert.throws(() => buildProposal(db(), parseBridgeRequest({ op: 'propose_task', params: { ref, text: 'x' } }), TODAY), BridgeInputError, String(ref));
  }
});

test('propose_file: סוג, גודל, קטגוריה ושם קובץ בטוח', async () => {
  const { parseBridgeRequest, buildProposal, BridgeInputError, MAX_FILE_BYTES } = await load();
  const pdf = Buffer.from('%PDF-1.4 test').toString('base64');
  const bp = (params) => buildProposal(db(), parseBridgeRequest({ op: 'propose_file', params: { ref: REF, caseId: 'cs-egged', name: 'ייפוי כוח/חתום.pdf', mime: 'application/pdf', contentBase64: pdf, ...params } }), TODAY);
  const pr = bp({});
  assert.equal(pr.actionType, 'file_document');
  assert.equal(pr.payload.name, 'ייפוי כוח_חתום.pdf');
  assert.equal(pr.payload.cat, 'אחר');
  assert.equal(pr.file.base64, pdf);
  assert.equal(pr.payload.filePath, undefined, 'הנתיב נקבע רק אחרי ההעלאה, בשרת');
  assert.throws(() => bp({ mime: 'application/x-msdownload' }), BridgeInputError);
  assert.throws(() => bp({ category: 'משהו' }), BridgeInputError);
  assert.throws(() => bp({ contentBase64: 'not base64!' }), BridgeInputError);
  assert.throws(() => bp({ contentBase64: Buffer.alloc(MAX_FILE_BYTES + 1).toString('base64') }), BridgeInputError);
});

test('הצעה לא רצה דרך runBridgeOp, ו-proposal_status מקבל רק refs תקינים', async () => {
  const { parseBridgeRequest, runBridgeOp, parseStatusRefs, BridgeInputError } = await load();
  assert.throws(() => runBridgeOp(db(), parseBridgeRequest({ op: 'propose_task', params: { ref: REF, text: 'x' } }), TODAY), BridgeInputError);
  assert.deepEqual(parseStatusRefs(parseBridgeRequest({ op: 'proposal_status', params: { refs: [REF, REF] } })), [REF]);
  for (const refs of [[], 'x', ['bad ref'], Array(51).fill(REF)]) {
    assert.throws(() => parseStatusRefs(parseBridgeRequest({ op: 'proposal_status', params: { refs } })), BridgeInputError);
  }
  assert.throws(() => parseBridgeRequest({ op: 'propose_task', params: { ref: REF, text: 'x', officeId: 'other' } }), BridgeInputError);
});

test('find_clients: חיפוש לפי טלפון בכל צורה', async () => {
  const { parseBridgeRequest, runBridgeOp } = await load();
  const d = db();
  const phone = d.clients.find((c) => c.name === 'לאון בדיקה').phone;
  const digits = String(phone).replace(/\D/g, '');
  for (const q of [phone, digits, '972' + digits.slice(1)]) {
    const r = runBridgeOp(d, parseBridgeRequest({ op: 'find_clients', params: { q } }), TODAY);
    assert.equal(r.clients[0]?.name, 'לאון בדיקה', q);
  }
});

test('client_details: כרטיס מלא עם ת"ז וכתובת, ורק לפי מזהה', async () => {
  const { parseBridgeRequest, runBridgeOp, BridgeInputError } = await load();
  const d = db();
  const leon = d.clients.find((c) => c.name === 'לאון בדיקה');
  const r = runBridgeOp(d, parseBridgeRequest({ op: 'client_details', params: { id: leon.id } }), TODAY);
  assert.equal(r.client.name, 'לאון בדיקה');
  assert.equal(r.client.idNum, '000000018');
  assert.ok('address' in r.client && 'notes' in r.client);
  assert.ok(Array.isArray(r.cases));
  assert.deepEqual(runBridgeOp(d, parseBridgeRequest({ op: 'client_details', params: { id: 'nope' } }), TODAY), { client: null });
  assert.throws(() => runBridgeOp(d, parseBridgeRequest({ op: 'client_details', params: {} }), TODAY), BridgeInputError);
  assert.throws(() => parseBridgeRequest({ op: 'client_details', params: { id: leon.id, q: 'x' } }), BridgeInputError);
});

test('propose_client: לקוח חדש + תיק בכרטיס אחד, מזהים יציבים מראש', async () => {
  const { parseBridgeRequest, buildProposal, derivedId } = await load();
  const req = parseBridgeRequest({ op: 'propose_client', params: { ref: 'office:client:aaaa1111', name: 'רונית חדשה', phone: '052-1112233', idNum: '012345678', caseTitle: 'רונית נ\' המעסיק', caseType: 'litigation', court: 'בית הדין לעבודה' } });
  const pr = buildProposal(db(), req, TODAY);
  assert.equal(pr.actionType, 'open_client_case');
  assert.equal(pr.payload.client.name, 'רונית חדשה');
  assert.equal(pr.payload.case.name, 'רונית נ\' המעסיק');
  assert.equal(pr.payload.case.caseType, 'litigation');
  assert.equal(pr.created.caseId, derivedId('case', 'office:client:aaaa1111'));
  assert.equal(pr.created.clientId, pr.payload.client.id);
  assert.equal(pr.created.existingClient, null);
  assert.match(pr.created.caseId, /^[A-Za-z0-9]{20,40}$/);
  // אותו ref = אותם מזהים (ניסיון חוזר)
  assert.equal(buildProposal(db(), req, TODAY).created.caseId, pr.created.caseId);
});

test('propose_client: לקוח קיים לפי טלפון בכל צורה או לפי ת"ז, התיק נפתח אצלו', async () => {
  const { parseBridgeRequest, buildProposal } = await load();
  const byPhone = buildProposal(db(), parseBridgeRequest({ op: 'propose_client', params: { ref: 'office:client:bbbb2222', name: 'לאון', phone: '+972 50-000-0001', caseTitle: 'תיק שני' } }), TODAY);
  assert.equal(byPhone.created.existingClient.id, 'cl-leon');
  assert.equal(byPhone.created.clientId, 'cl-leon');
  assert.match(byPhone.label, /ללקוח הקיים/);
  const withId = db();
  withId.clients.push({ id: 'cl-tz', name: 'בעל ת"ז', idNum: '012345678' });
  const byId = buildProposal(withId, parseBridgeRequest({ op: 'propose_client', params: { ref: 'office:client:cccc3333', name: 'מישהו', idNum: '12345678' } }), TODAY);
  assert.equal(byId.created.existingClient.id, 'cl-tz', 'אפסים מובילים לא משנים');
  assert.equal(byId.actionType, 'create_client');
  assert.equal(byId.created.existingClient.by, 'idNum');
});

test('propose_case: תיק ללקוח קיים; לקוח לא קיים נדחה', async () => {
  const { parseBridgeRequest, buildProposal, BridgeInputError } = await load();
  const pr = buildProposal(db(), parseBridgeRequest({ op: 'propose_case', params: { ref: 'office:case:dddd4444', clientId: 'cl-dana', title: 'תיק חדש לדנה' } }), TODAY);
  assert.equal(pr.actionType, 'create_matter');
  assert.equal(pr.payload.client, 'cl-dana');
  assert.equal(pr.payload.caseType, 'general');
  assert.equal(pr.created.caseId, pr.payload.id);
  assert.throws(() => buildProposal(db(), parseBridgeRequest({ op: 'propose_case', params: { ref: 'office:case:eeee5555', clientId: 'nope', title: 'x' } }), TODAY), BridgeInputError);
});

test('propose_client: ולידציה', async () => {
  const { parseBridgeRequest, buildProposal, BridgeInputError } = await load();
  const run = (params) => buildProposal(db(), parseBridgeRequest({ op: 'propose_client', params: { ref: 'office:client:ffff6666', ...params } }), TODAY);
  assert.throws(() => run({}), BridgeInputError);
  assert.throws(() => run({ name: 'x', idNum: '12a' }), BridgeInputError);
  assert.throws(() => run({ name: 'x', type: 'אחר' }), BridgeInputError);
  assert.throws(() => run({ name: 'x', email: 'לא מייל' }), BridgeInputError);
  assert.throws(() => run({ name: 'x', caseTitle: 'y', caseType: 'bad' }), BridgeInputError);
  assert.throws(() => parseBridgeRequest({ op: 'propose_client', params: { ref: 'office:client:ffff6666', name: 'x', id: 'hack' } }), BridgeInputError);
  assert.equal(run({ name: 'x', idNum: '51-234567-8' }).payload.idNum, '512345678');
});

test('approve_proposal: לקוח ותיק נוצרים בדיוק כמו "אשר ובצע", ופעם שנייה לא יוצרת כפילות', async () => {
  const { applyOfficeProposal, buildProposal, parseBridgeRequest } = await load();
  const d = db();
  d.counters = { nextClientNumber: 7, caseCounters: {} };
  d.docs = []; d.tasks = []; d.events = [];
  const before = { clients: d.clients.length, cases: d.cases.length };
  const pr = buildProposal(d, parseBridgeRequest({ op: 'propose_client', params: { ref: 'office:client:bbbb2222', name: 'אופק קפיטל בע"מ', type: 'חברה', caseTitle: 'ירין נ אופק קפיטל', caseType: 'litigation' } }), TODAY);
  const r = applyOfficeProposal(d, pr.actionType, pr.payload, new Date('2026-12-11T14:00:00Z'));
  assert.equal(r.message, 'הלקוח והתיק נפתחו');
  assert.equal(r.clientId, pr.created.clientId);
  assert.equal(r.caseId, pr.created.caseId);
  const cl = d.clients.find((c) => c.id === r.clientId);
  const cs = d.cases.find((c) => c.id === r.caseId);
  assert.equal(cl.clientNumber, '7');
  assert.equal(cl.type, 'חברה');
  assert.equal(d.counters.nextClientNumber, 8);
  assert.equal(cs.client, cl.id);
  assert.equal(cs.caseSubNumber, '7/1');
  assert.equal(cs.stage, 'הכנת כתב טענות');
  assert.equal(cs.status, 'active');
  assert.equal(cs.opened, '11.12.2026');
  const again = applyOfficeProposal(d, pr.actionType, pr.payload);
  assert.equal(again.message, 'התיק כבר נפתח');
  assert.equal(d.clients.length, before.clients + 1);
  assert.equal(d.cases.length, before.cases + 1);
});

test('approve_proposal: תיוק מסמך, משימה ויומן; סוג לא מוכר נדחה', async () => {
  const { applyOfficeProposal, BridgeInputError } = await load();
  const d = db();
  d.docs = []; d.tasks = []; d.events = []; d.counters = {};
  const filePath = '11111111-2222-3333-4444-555555555555/documents/abc-x';
  const r = applyOfficeProposal(d, 'file_document', { caseId: 'cs-egged', name: 'חוזה.pdf', cat: 'אחר', filePath });
  assert.equal(r.message, 'המסמך תויק בתיק');
  assert.equal(d.docs[0].ext, 'pdf');
  assert.equal(applyOfficeProposal(d, 'file_document', { caseId: 'cs-egged', name: 'חוזה.pdf', filePath }).message, 'המסמך כבר מתויק');
  assert.throws(() => applyOfficeProposal(d, 'file_document', { caseId: 'cs-egged', name: 'x', filePath: '../etc' }), BridgeInputError);
  applyOfficeProposal(d, 'create_task', { text: 'להתקשר', caseId: 'cs-egged' });
  assert.equal(d.tasks[0].text, 'להתקשר');
  applyOfficeProposal(d, 'add_diary_entry', { caseId: 'cs-egged', text: 'שיחה' });
  assert.equal(d.cases[0].diary.at(-1).text, 'שיחה');
  assert.throws(() => applyOfficeProposal(d, 'send_email', {}), BridgeInputError);
});

test('propose_case_status: סטטוס תיק בהוראת ירין. רק סטטוסים מהטופס, לא אותו סטטוס, ונאמנות כמו במסך התיק', async () => {
  const { buildProposal, parseBridgeRequest, BridgeInputError, OFFICE_APPLY_TYPES } = await load();
  const d = db();
  const req = (params) => parseBridgeRequest({ op: 'propose_case_status', params: { ref: 'office:status:0001', ...params } });
  const pr = buildProposal(d, req({ caseId: 'cs-egged', status: 'closed', reason: 'ירין: התיק לא רלוונטי' }), TODAY);
  assert.equal(pr.actionType, 'update_case_status');
  assert.equal(pr.caseId, 'cs-egged');
  assert.equal(pr.clientId, 'cl-leon');
  assert.deepEqual({ status: pr.payload.status, from: pr.payload.from }, { status: 'closed', from: 'active' });
  assert.match(pr.label, /אגד: פעיל ← סגור/);
  assert.ok(OFFICE_APPLY_TYPES.includes('update_case_status'));
  assert.throws(() => buildProposal(d, req({ caseId: 'cs-egged', status: 'deleted' }), TODAY), BridgeInputError);
  assert.throws(() => buildProposal(d, req({ caseId: 'cs-closed', status: 'closed' }), TODAY), /כבר במצב "סגור"/);
  assert.throws(() => buildProposal(d, req({ caseId: 'nope', status: 'closed' }), TODAY), /התיק לא נמצא/);
  assert.throws(() => parseBridgeRequest({ op: 'propose_case_status', params: { ref: 'office:status:0001', caseId: 'cs-egged', status: 'closed', stage: 'x' } }), /לא מוכרים/);
  // יתרת נאמנות: הפקדה 1,000, הוצאה 300, סימון 200 (לא מזיז את היתרה) = 700
  d.trustTransactions = [
    { id: 't1', caseId: 'cs-egged', type: 'deposit', amount: 1000, status: 'posted' },
    { id: 't2', caseId: 'cs-egged', type: 'expense', amount: 300 },
    { id: 't3', caseId: 'cs-egged', type: 'earmark', amount: 200 },
    { id: 't4', caseId: 'cs-egged', type: 'deposit', amount: 999, status: 'reversed' },
  ];
  assert.throws(() => buildProposal(d, req({ caseId: 'cs-egged', status: 'closed' }), TODAY), /700/);
  const ok = buildProposal(d, req({ caseId: 'cs-egged', status: 'closed', trustNote: 'הוחזרה ללקוח' }), TODAY);
  assert.equal(ok.payload.trustNote, 'הוחזרה ללקוח');
  // סטטוס שאינו סגירה לא נבדק מול הנאמנות
  assert.equal(buildProposal(d, req({ caseId: 'cs-egged', status: 'pending' }), TODAY).payload.status, 'pending');
});

test('approve_proposal: סגירה, פתיחה מחדש ונאמנות, כמו saveCase', async () => {
  const { applyOfficeProposal, BridgeInputError } = await load();
  const d = db();
  const now = new Date('2026-12-11T20:30:00Z');
  const r = applyOfficeProposal(d, 'update_case_status', { caseId: 'cs-egged', status: 'closed' }, now);
  const c = d.cases.find((x) => x.id === 'cs-egged');
  assert.equal(r.message, 'התיק נסגר');
  assert.equal(c.status, 'closed');
  assert.equal(c.closedAt, now.toISOString());
  assert.equal(c.trustCloseNote, '');
  assert.match(c.diary.at(-1).text, /מ"פעיל" ל"סגור"/);
  assert.equal(applyOfficeProposal(d, 'update_case_status', { caseId: 'cs-egged', status: 'closed' }).message, 'התיק כבר במצב "סגור"');
  applyOfficeProposal(d, 'update_case_status', { caseId: 'cs-egged', status: 'active' }, now);
  assert.equal(c.status, 'active');
  assert.equal(c.closedAt, null);
  // הופקד כסף בין ההצעה לאישור: בלי הסבר לא נסגר, ושום דבר לא משתנה
  d.trustTransactions = [{ id: 't1', caseId: 'cs-egged', type: 'deposit', amount: 500 }];
  assert.throws(() => applyOfficeProposal(d, 'update_case_status', { caseId: 'cs-egged', status: 'closed' }), BridgeInputError);
  assert.equal(c.status, 'active');
  applyOfficeProposal(d, 'update_case_status', { caseId: 'cs-egged', status: 'closed', trustNote: 'מיועדת להוצאה עתידית' }, now);
  assert.equal(c.trustCloseNote, 'מיועדת להוצאה עתידית');
  assert.throws(() => applyOfficeProposal(d, 'update_case_status', { caseId: 'cs-egged', status: 'gone' }), /סטטוס לא מוכר/);
  assert.throws(() => applyOfficeProposal(d, 'update_case_status', { caseId: 'nope', status: 'closed' }), /התיק לא נמצא/);
});

// ---------- עדכונים בהוראת ירין (12.12.2026): משימה, פרטי תיק, פרטי לקוח, ביטול הצעה ----------

test('list_tasks: לפי מילים, תיק או לקוח. כולל באיחור ובלי תאריך, ובוצעו רק כשמבקשים', async () => {
  const { runBridgeOp, parseBridgeRequest } = await load();
  const d = db();
  d.tasks.push({ id: 'tk-late', text: 'להגיש תגובה', due: '2026-11-30', caseId: 'cs-other', done: false }, { id: 'tk-nodate', text: 'להתקשר לבנק', caseId: '', done: false });
  const run = (params) => runBridgeOp(d, parseBridgeRequest({ op: 'list_tasks', params }), TODAY);
  assert.deepEqual(run({}).tasks.map((t) => t.id), ['tk-late', 'tk-1', 'tk-nodate']);
  assert.equal(run({}).tasks[0].overdue, true);
  assert.equal(run({}).tasks[1].overdue, false);
  // מילים לא צמודות, ושם הלקוח של התיק
  assert.deepEqual(run({ q: 'כוח לאון' }).tasks.map((t) => t.id), ['tk-1']);
  assert.deepEqual(run({ q: 'דנה' }).tasks.map((t) => t.id), ['tk-late']);
  assert.deepEqual(run({ caseId: 'cs-egged' }).tasks.map((t) => t.id), ['tk-1']);
  assert.deepEqual(run({ caseId: 'cs-egged', includeDone: true }).tasks.map((t) => [t.id, t.done]), [['tk-1', false], ['tk-2', true]]);
});

test('propose_task_update: בוצעה, נדחתה, נפתחה מחדש. בקשה ריקה או כפולה נדחית', async () => {
  const { buildProposal, applyOfficeProposal, parseBridgeRequest, OFFICE_APPLY_TYPES } = await load();
  const d = db();
  const build = (params) => buildProposal(d, parseBridgeRequest({ op: 'propose_task_update', params: { ref: 'office:task_update:1', ...params } }), TODAY);
  const now = new Date('2026-12-12T09:00:00Z');
  const t = d.tasks[0];

  const later = build({ taskId: 'tk-1', due: '2026-12-15' });
  assert.equal(later.actionType, 'update_task');
  assert.ok(OFFICE_APPLY_TYPES.includes('update_task'));
  assert.equal(later.caseId, 'cs-egged');
  assert.deepEqual(later.payload.from, { done: false, due: '2026-12-05' });
  assert.match(applyOfficeProposal(d, later.actionType, later.payload, now).message, /05\/12\/2026 ל-15\/12\/2026/);
  assert.equal(t.due, '2026-12-15');
  assert.equal(t.done, false);

  const done = build({ taskId: 'tk-1', done: true });
  assert.match(applyOfficeProposal(d, done.actionType, done.payload, now).message, /סומנה כבוצעה/);
  assert.equal(t.done, true);
  assert.equal(t.completedAt, now.toISOString());
  assert.equal(t.due, '2026-12-15');
  // פעם שנייה: לא משנה כלום
  assert.match(applyOfficeProposal(d, done.actionType, done.payload, new Date()).message, /כבר במצב הזה/);
  assert.equal(t.completedAt, now.toISOString());

  assert.throws(() => build({ taskId: 'tk-1', done: true }), /כבר מסומנת כבוצעה/);
  assert.throws(() => build({ taskId: 'tk-1', due: '2026-12-20' }), /לפתוח אותה מחדש/);
  const again = build({ taskId: 'tk-1', done: false, due: '2026-12-20' });
  applyOfficeProposal(d, again.actionType, again.payload, now);
  assert.deepEqual([t.done, t.completedAt, t.due], [false, null, '2026-12-20']);

  assert.throws(() => build({ taskId: 'tk-1' }), /צריך done או due/);
  assert.throws(() => build({ taskId: 'tk-1', due: '2026-12-20' }), /כבר תאריך היעד/);
  assert.throws(() => build({ taskId: 'tk-1', due: '2026-12-01' }), /כבר עבר/);
  assert.throws(() => build({ taskId: 'nope', done: true }), /המשימה לא נמצאה/);
  assert.throws(() => build({ taskId: 'tk-1', text: 'x' }), /לא מוכרים/);
  assert.throws(() => applyOfficeProposal(d, 'update_task', { taskId: 'nope', done: true }), /המשימה לא נמצאה/);
});

test('propose_case_update: שלב לפי סוג התיק, ופרטים. "סגור" הוא לא שלב, ושום שדה אחר לא משתנה', async () => {
  const { buildProposal, applyOfficeProposal, parseBridgeRequest } = await load();
  const d = db();
  const c = d.cases.find((x) => x.id === 'cs-egged');
  Object.assign(c, { caseType: 'litigation', stage: 'כתב הגנה' });
  const before = JSON.parse(JSON.stringify(c));
  const build = (params) => buildProposal(d, parseBridgeRequest({ op: 'propose_case_update', params: { ref: 'office:case_update:1', caseId: 'cs-egged', ...params } }), TODAY);

  // "גישור/פשרה" בלי רווחים נשמר כמו שהוא כתוב ב-LexTrack. ערכאה זהה לא נכנסת לשינויים
  const pr = build({ stage: 'גישור/פשרה', court: before.court, courtNumber: '12345-01-27' });
  assert.equal(pr.actionType, 'update_case_details');
  assert.deepEqual(pr.payload.changes, { stage: 'גישור / פשרה', courtNumber: '12345-01-27' });
  assert.deepEqual(pr.payload.from, { stage: 'כתב הגנה', courtNumber: '' });
  const r = applyOfficeProposal(d, pr.actionType, pr.payload, new Date('2026-12-12T09:00:00Z'));
  assert.match(r.message, /שלב מ"כתב הגנה" ל"גישור \/ פשרה"/);
  assert.match(c.diary.at(-1).text, /בהוראת ירין בוואטסאפ/);
  const { diary, ...rest } = c;
  assert.deepEqual(rest, { ...before, stage: 'גישור / פשרה', courtNumber: '12345-01-27' });
  assert.equal(diary.length, 1);
  assert.equal(applyOfficeProposal(d, pr.actionType, pr.payload).message, 'הפרטים כבר רשומים כך בתיק');
  assert.equal(c.diary.length, 1);

  assert.throws(() => build({ stage: 'סגור' }), /משנים את הסטטוס/);
  assert.throws(() => build({ stage: 'הוצאה לפועל' }), /השלבים: הכנת כתב טענות/);
  assert.throws(() => build({}), /לפחות אחד/);
  assert.throws(() => build({ courtNumber: '12345-01-27' }), /כבר רשומים/);
  assert.throws(() => build({ status: 'closed' }), /לא מוכרים/);
  // שדה שלא ברשימה (סכום, סטטוס, שכר טרחה) לא נכתב גם אם הגיע בתוך ההצעה, ושלב זר נדחה גם בביצוע
  applyOfficeProposal(d, 'update_case_details', { caseId: 'cs-egged', changes: { opponent: 'x', amount: '1', status: 'closed', feePct: '1', court: 'שלום תל אביב' } });
  assert.deepEqual([c.amount, c.status, c.feePct, c.court], [12500, 'active', undefined, 'שלום תל אביב']);
  assert.throws(() => applyOfficeProposal(d, 'update_case_details', { caseId: 'cs-egged', changes: { stage: 'סגור' } }), /הסטטוס/);
  assert.throws(() => applyOfficeProposal(d, 'update_case_details', { caseId: 'nope', changes: {} }), /התיק לא נמצא/);
});

test('propose_client_update: טלפון ומייל בלבד, עם מה שהיה קודם ואזהרה על אותו טלפון אצל לקוח אחר', async () => {
  const { buildProposal, applyOfficeProposal, parseBridgeRequest } = await load();
  const d = db();
  const cl = d.clients[0];
  const before = { ...cl };
  const build = (params) => buildProposal(d, parseBridgeRequest({ op: 'propose_client_update', params: { ref: 'office:client_update:1', clientId: 'cl-leon', ...params } }), TODAY);
  const pr = build({ phone: '050-0000009', email: 'new@example.test' });
  assert.deepEqual(pr.payload.from, { phone: '050-0000001', email: 'leon@example.test' });
  assert.equal(pr.created.samePhone, null);
  assert.match(applyOfficeProposal(d, pr.actionType, pr.payload).message, /טלפון מ"050-0000001" ל"050-0000009"/);
  assert.deepEqual(cl, { ...before, phone: '050-0000009', email: 'new@example.test' });
  // אותו טלפון אצל דנה, בצורה אחרת: מותר, עם אזהרה
  assert.deepEqual(build({ phone: '+972 50-0000002' }).created.samePhone, { id: 'cl-dana', name: 'דנה דוגמה' });
  assert.throws(() => build({ phone: 'לא מספר' }), /phone לא תקין/);
  assert.throws(() => build({ email: 'x@y' }), /email לא תקין/);
  assert.throws(() => build({}), /צריך phone או email/);
  assert.throws(() => build({ email: 'new@example.test' }), /כבר רשומים/);
  assert.throws(() => build({ idNum: '123456782' }), /לא מוכרים/);
  applyOfficeProposal(d, 'update_client_details', { clientId: 'cl-leon', changes: { idNum: '1', name: 'x', notes: 'x' } });
  assert.deepEqual([cl.idNum, cl.name, cl.notes], [before.idNum, before.name, before.notes]);
});

test('list_proposals / withdraw_proposal: בלי תוכן ההצעה, והסיבה כתובה כמו שירין אמר', async () => {
  const { pendingView, parseWithdraw, parseListProposals, parseBridgeRequest, runBridgeOp, BridgeInputError } = await load();
  const rows = [
    { action_type: 'create_deadline', action_label: '"המשרד": מועד 21/12/2026: הגשת תגובה', matter_id: 'cs-egged', requested_at: '2026-12-11T10:00:00Z', proposed_payload: { _ref: 'office:deadline:1', notes: 'סודי' } },
    { action_type: 'open_client_case', action_label: null, matter_id: null, requested_at: '2026-12-11T09:00:00Z', proposed_payload: { _ref: 'office:client:1', client: { idNum: '000000018' } } },
    { action_type: 'create_task', action_label: 'ישן', matter_id: null, requested_at: '2026-12-01T09:00:00Z', proposed_payload: {} },
  ];
  const view = pendingView(rows, db());
  assert.deepEqual(view[0], { ref: 'office:deadline:1', what: 'מועד 21/12/2026: הגשת תגובה', type: 'create_deadline', caseId: 'cs-egged', caseName: 'אגד', requestedAt: '2026-12-11T10:00:00Z' });
  assert.equal(view.length, 2);
  assert.ok(!JSON.stringify(view).includes('000000018') && !JSON.stringify(view).includes('סודי'));
  const req = (op, params) => parseBridgeRequest({ op, params });
  assert.deepEqual(parseWithdraw(req('withdraw_proposal', { ref: 'office:deadline:1', reason: 'המסמך לא אמיתי' })), { ref: 'office:deadline:1', reason: 'בוטל בוואטסאפ בהוראת ירין: המסמך לא אמיתי' });
  assert.equal(parseWithdraw(req('withdraw_proposal', { ref: 'office:deadline:1' })).reason, 'בוטל בוואטסאפ בהוראת ירין');
  assert.throws(() => parseWithdraw(req('withdraw_proposal', {})), BridgeInputError);
  assert.equal(parseListProposals(req('list_proposals', {})).caseId, '');
  for (const op of ['list_proposals', 'withdraw_proposal']) assert.throws(() => runBridgeOp(db(), req(op, {}), TODAY), BridgeInputError);
});

test('find_docs: לפי שם בכל התיקים, ורק Word כשמבקשים', async () => {
  const { parseBridgeRequest, runBridgeOp, BridgeInputError } = await load();
  const d = db();
  d.docs = [
    { id: 'a', name: 'ייפוי כוח אושר תיק חדש', origName: 'ייפוי כוח.docx', ext: 'doc', caseId: 'cs-other', filePath: 'o/documents/a' },
    { id: 'b', name: 'ייפוי כוח חתום.pdf', ext: 'pdf', caseId: 'cs-egged', filePath: 'o/documents/b' },
    { id: 'c', name: 'ייפוי כוח ישן', origName: 'x.doc', ext: 'doc', caseId: 'cs-egged', filePath: 'o/documents/c' },
    { id: 'd', name: 'כתב הגנה', origName: 'h.docx', ext: 'doc', caseId: 'cs-egged', filePath: 'o/documents/d' },
  ];
  const run = (params) => runBridgeOp(d, parseBridgeRequest({ op: 'find_docs', params }), TODAY);
  assert.deepEqual(run({ q: 'ייפוי כוח' }).docs.map((x) => x.id), ['a', 'b', 'c']);
  assert.deepEqual(run({ q: 'ייפוי כוח', wordOnly: true }).docs.map((x) => x.id), ['a', 'c']);
  assert.deepEqual(run({ q: 'ייפוי כוח לאון' }).docs.map((x) => x.id), ['b', 'c']); // לאון הוא הלקוח בתיק
  assert.deepEqual(run({ q: 'לאון' }).docs, []); // רק שם הלקוח, בלי התאמה בשם המסמך
  assert.ok(!JSON.stringify(run({ q: 'ייפוי כוח' })).includes('o/documents'));
  assert.throws(() => run({ q: ' - ' }), BridgeInputError);
});

test('get_file: רק קובץ של המשרד, והנתיב לא יוצא', async () => {
  const { parseBridgeRequest, fileToSend, BridgeInputError } = await load();
  const OFFICE = '11111111-1111-4111-8111-111111111111';
  const d = db();
  d.docs = [
    { id: 'ok', name: 'ייפוי כוח', origName: 'poa.docx', ext: 'doc', caseId: 'cs-egged', filePath: `${OFFICE}/documents/x` },
    { id: 'other', name: 'זר', filePath: '22222222-2222-4222-8222-222222222222/documents/x' },
    { id: 'up', name: 'זר', filePath: `${OFFICE}/../2222/x` },
    { id: 'none', name: 'בלי קובץ' },
  ];
  const run = (docId) => fileToSend(d, parseBridgeRequest({ op: 'get_file', params: { docId } }), OFFICE);
  const r = run('ok');
  assert.equal(r.path, `${OFFICE}/documents/x`);
  assert.equal(r.view.ext, 'docx');
  assert.equal(r.view.caseName, 'אגד');
  assert.ok(!JSON.stringify(r.view).includes(OFFICE));
  for (const id of ['other', 'up', 'none', 'missing', '']) assert.throws(() => run(id), BridgeInputError, id);
  assert.throws(() => parseBridgeRequest({ op: 'get_file', params: { docId: 'ok', path: 'x' } }), BridgeInputError);
});
