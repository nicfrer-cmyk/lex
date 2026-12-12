// בדיקות אינטגרציה לנתיב הכתיבה של מרכז ה-AI (מפרט §23.2).
//
// ## למה דווקא כאן
// aiApplyApproval() ב-src/ai-center.js היא הפונקציה **היחידה** בכל המערכת
// שכותבת נתונים שסוכן ייצר אל תוך ה-CRM. אם היא תכתוב שם שדה שגוי, הרשומה
// תישמר בשקט ופשוט לא תופיע במסכים — בלי שגיאה, בלי אזהרה, ועם נתונים
// שנראים תקינים ב-JSON.
//
// המלכודות שהבדיקות כאן שומרות עליהן, כולן מהקוד האמיתי:
//   • ב-case מזהה הלקוח הוא `client` ולא `clientId`   (app.js:445)
//   • tasks.due / events.date הם YYYY-MM-DD           (app.js:2499, 2615)
//   • cases.opened / docs.date הם "5.7.2026" he-IL     (app.js:465, 3117)
//   • cases.diary[].date כולל שעה (toLocaleString)     (app.js:1037)
//   • docs.ext מוגבל ל-pdf|doc|xls|img                 (app.js:3105)
//
// שני הקבצים נטענים לאותו vm context, בדיוק בסדר שבו build.mjs טוען אותם,
// כי ai-center.js משתמש בגלובלים של app.js (db, uid, saveDB, notify).

'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SRC = path.join(__dirname, '..', 'src');
const appJs = fs.readFileSync(path.join(SRC, 'app.js'), 'utf8');
const aiJs = fs.readFileSync(path.join(SRC, 'ai-center.js'), 'utf8');

const bridge = `
;globalThis.__test = {
  getDb: () => db,
  setDb: (v) => { db = v; },
  saves: () => __saveCount,
};
`;

function loadBoth() {
  const notifications = [];
  const sandbox = {
    console: { log() {}, warn() {}, error() {} },
    __req: () => ({}),
    localStorage: { getItem: () => null, setItem: () => {} },
    document: {
      querySelectorAll: () => [],
      addEventListener: () => {},
      getElementById: () => null,
    },
    window: { addEventListener: () => {} },
    navigator: { userAgent: 'test' },
    setTimeout: () => 0,
    clearTimeout: () => {},
    Platform: {
      saveDB: async () => true,
      saveFile: async () => 'office/documents/mock-file.docx',
      openFile: async () => {},
    },
    __saveCount: 0,
  };
  vm.createContext(sandbox);
  vm.runInContext(appJs + bridge, sandbox, { filename: 'app.js' });

  // saveDB האמיתי נוגע ב-DOM ובענן. מחליפים במונה, כדי שהבדיקות יוכלו
  // לוודא שהשמירה אכן נקראה — זו חצי מהנקודה של הפונקציה.
  vm.runInContext('saveDB = function(){ __saveCount++; };', sandbox);
  vm.runInContext('notify = function(m){ globalThis.__notes = (globalThis.__notes||[]); globalThis.__notes.push(m); };', sandbox);

  vm.runInContext(aiJs, sandbox, { filename: 'ai-center.js' });
  sandbox.__notifications = notifications;
  return sandbox;
}

function freshDb(app) {
  app.__test.setDb({
    cases: [], clients: [], tasks: [], events: [], docs: [], payments: [], leads: [],
    timeEntries: [], trustTransactions: [], settings: {}, efilingBundles: {},
    counters: { nextClientNumber: 1, caseCounters: {} },
  });
  return app.__test.getDb();
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const HE_DATE = /^\d{1,2}\.\d{1,2}\.\d{4}$/;

// ============================================================

test('create_task: נכתב בדיוק בשמות השדות ש-saveTask כותב', async () => {
  const app = loadBoth();
  const db = freshDb(app);
  db.cases.push({ id: 'case1', name: 'תיק בדיקה', client: '', diary: [] });

  const res = await app.aiApplyApproval({
    action_type: 'create_task',
    proposed_payload: {
      text: 'להגיש בקשה לביטול עיקול', due: '2026-08-20',
      caseId: 'case1', priority: 'urgent', notes: 'דחוף',
    },
  });

  assert.equal(db.tasks.length, 1);
  const t = db.tasks[0];
  assert.equal(t.text, 'להגיש בקשה לביטול עיקול');
  assert.equal(t.caseId, 'case1');
  assert.equal(t.priority, 'urgent');
  assert.equal(t.done, false, 'משימה חדשה חייבת להיווצר כלא-מבוצעת');
  assert.match(t.due, ISO_DATE, 'due חייב להיות YYYY-MM-DD — כך הוא מושווה ב-app.js:2534');
  assert.ok(t.id && typeof t.id === 'string');
  assert.equal(app.__test.saves(), 1, 'חייב לקרוא ל-saveDB');
  assert.ok(res.message);
});

test('create_deadline: נשמר כאירוע עם סימון שהמועד אושר', async () => {
  const app = loadBoth();
  const db = freshDb(app);
  db.cases.push({ id: 'case1', name: 'תיק', client: '', diary: [] });

  await app.aiApplyApproval({
    action_type: 'create_deadline',
    proposed_payload: {
      title: 'מועד אחרון להגשת תגובה', date: '2026-09-01',
      caseId: 'case1', deadlineStatus: 'suggested',
    },
  });

  assert.equal(db.events.length, 1);
  const e = db.events[0];
  assert.equal(e.title, 'מועד אחרון להגשת תגובה');
  assert.match(e.date, ISO_DATE);
  assert.equal(e.type, 'מועד אחרון', 'חייב להיות ערך מרשימת סוגי האירועים ב-app.html');
  assert.equal(e.caseId, 'case1');
  // המעבר suggested → confirmed קורה רק ברגע האישור האנושי (מפרט §5.9).
  assert.ok(e.aiConfirmedAt, 'חייב לתעד מתי המועד אושר');
  assert.equal(e.aiSuggested, true, 'חייב לשמר שהמועד מקורו בחילוץ אוטומטי');
});

test('add_diary_entry: הפורמט תואם את daysSinceHE שקורא אותו', async () => {
  const app = loadBoth();
  const db = freshDb(app);
  db.cases.push({ id: 'case1', name: 'תיק', client: '', diary: [] });

  await app.aiApplyApproval({
    action_type: 'add_diary_entry',
    proposed_payload: { caseId: 'case1', text: 'נשלחה התראה לחייב' },
  });

  const entry = db.cases[0].diary[0];
  assert.equal(entry.text, 'נשלחה התראה לחייב');
  // toLocaleString('he-IL') → "5.7.2026, 14:23:10". daysSinceHE (app.js:494)
  // מפצל על פסיק ואז על נקודה; פורמט אחר היה מחזיר null בשקט וכל התיק
  // היה נראה "ללא פעילות מעולם".
  assert.equal(app.daysSinceHE(entry.date), 0, 'daysSinceHE חייב לפרסר את מה שכתבנו');
});

test('add_diary_entry: תיק שלא קיים נכשל במפורש ולא בשקט', async () => {
  const app = loadBoth();
  freshDb(app);
  await assert.rejects(
    () => app.aiApplyApproval({
      action_type: 'add_diary_entry',
      proposed_payload: { caseId: 'nope', text: 'x' },
    }),
    /התיק לא נמצא/,
  );
});

test('create_client: מקבל מספר לקוח, ראשי תיבות וצבע כמו saveClient', async () => {
  const app = loadBoth();
  const db = freshDb(app);

  await app.aiApplyApproval({
    action_type: 'create_client',
    proposed_payload: {
      name: 'ישראל ישראלי', type: 'יחיד',
      phone: '+972501234567', email: 'a@b.co.il', idNum: '123456789',
    },
  });

  const c = db.clients[0];
  assert.equal(c.name, 'ישראל ישראלי');
  assert.equal(c.idNum, '123456789', 'השדה נקרא idNum, לא idNumber');
  assert.equal(c.clientNumber, '1', 'clientNumber הוא מחרוזת של מספר שלם');
  assert.equal(c.initials, 'יי', 'ראשי תיבות משתי המילים הראשונות');
  assert.ok(c.color && c.textColor, 'חייב צבע כדי שה-client-avatar יוצג');
  assert.equal(db.counters.nextClientNumber, 2, 'המונה חייב להתקדם');
});

test('create_matter: מזהה הלקוח נשמר בשדה client ולא clientId', async () => {
  const app = loadBoth();
  const db = freshDb(app);
  db.clients.push({ id: 'cl1', name: 'לקוח', clientNumber: '7' });

  await app.aiApplyApproval({
    action_type: 'create_matter',
    proposed_payload: {
      name: 'תביעת חוב', client: 'cl1', caseType: 'debt',
      amount: 50000, court: 'שלום תל אביב', debtorName: 'החייב',
    },
  });

  const c = db.cases[0];
  // המלכודת המרכזית: app.js:445 שומר `client`, וכל הקוד שמחפש תיקים של
  // לקוח מסנן לפי c.client. שדה בשם clientId היה נשמר ופשוט לא נקשר לאיש.
  assert.equal(c.client, 'cl1');
  assert.equal(c.clientId, undefined, 'אסור שיהיה שדה clientId מבלבל');
  assert.equal(c.status, 'active');
  assert.equal(c.amount, 50000);
  assert.match(c.opened, HE_DATE, 'opened הוא he-IL ("5.7.2026") ולא ISO');
  assert.equal(c.caseSubNumber, '7/1', 'תת-מספר נגזר ממספר הלקוח');
  assert.equal(c.closedAt, null);
  assert.ok(Array.isArray(c.diary) && c.diary.length === 1, 'תיק חדש מתועד ביומן');
  assert.ok(c.stage, 'חייב שלב התחלתי');
});

test('create_matter: לקוח שלא קיים נדחה', async () => {
  const app = loadBoth();
  freshDb(app);
  await assert.rejects(
    () => app.aiApplyApproval({
      action_type: 'create_matter',
      proposed_payload: { name: 'תיק', client: 'ghost' },
    }),
    /הלקוח לא נמצא/,
  );
});

test('tag_document: מסמן שהמסמך נותח כדי שלא ינותח שוב', async () => {
  const app = loadBoth();
  const db = freshDb(app);
  db.docs.push({ id: 'd1', name: 'החלטה.pdf', cat: 'אחר', caseId: '', ext: 'pdf' });

  await app.aiApplyApproval({
    action_type: 'tag_document',
    proposed_payload: { docId: 'd1', cat: 'פסקי דין', caseId: 'case1', aiSummary: 'החלטה בבקשה' },
  });

  const d = db.docs[0];
  assert.equal(d.cat, 'פסקי דין');
  assert.equal(d.caseId, 'case1');
  assert.equal(d.aiSummary, 'החלטה בבקשה');
  // בלי החותמת הזו האוטומציה "מסמך חדש" הייתה מנתחת את אותו מסמך שוב ושוב
  // ומשלמת על כך בכל סבב.
  assert.ok(d.aiAnalyzedAt, 'חייב לסמן aiAnalyzedAt');
});

test('create_lead + update_lead_score: מחזור החיים של ליד', async () => {
  const app = loadBoth();
  const db = freshDb(app);

  await app.aiApplyApproval({
    action_type: 'create_lead',
    proposed_payload: { name: 'פונה חדש', phone: '+972501234567', area: 'הוצאה לפועל', source: 'whatsapp' },
  });
  const lead = db.leads[0];
  assert.equal(lead.name, 'פונה חדש');
  assert.equal(lead.status, 'new');
  assert.ok(lead.createdAt);

  await app.aiApplyApproval({
    action_type: 'update_lead_score',
    proposed_payload: {
      leadId: lead.id, score: 82, scoreReason: 'סכום גבוה ומועד קרוב',
      urgency: 'high', missingInfo: ['מספר תיק'], followUpQuestions: ['מתי הוטל העיקול?'],
    },
  });
  assert.equal(db.leads[0].score, 82);
  assert.equal(db.leads[0].urgency, 'high');
  assert.deepEqual(db.leads[0].missingInfo, ['מספר תיק']);
});

test('פעולה לא מוכרת נכשלת במפורש במקום להיבלע', async () => {
  const app = loadBoth();
  freshDb(app);
  // מוטב שהמשתמש יראה "אין מנגנון החלה" מאשר שהאישור יסומן כבוצע
  // בזמן שבפועל לא קרה דבר.
  await assert.rejects(
    () => app.aiApplyApproval({ action_type: 'transfer_funds', proposed_payload: {} }),
    /אין מנגנון החלה/,
  );
});

test('edited_payload גובר על proposed_payload — "עריכה ואישור"', async () => {
  const app = loadBoth();
  const db = freshDb(app);

  await app.aiApplyApproval({
    action_type: 'create_task',
    proposed_payload: { text: 'הנוסח של הסוכן', priority: 'low' },
    edited_payload: { text: 'הנוסח שהמשתמש תיקן', priority: 'urgent' },
  });

  assert.equal(db.tasks[0].text, 'הנוסח שהמשתמש תיקן');
  assert.equal(db.tasks[0].priority, 'urgent');
});

// ============================================================
// עזרי תאריך של ai-center.js מול אלה של app.js
// ============================================================

test('aiTodayISO ו-localDateISO מסכימים על אותו יום', () => {
  const app = loadBoth();
  // שתי מימושים נפרדים באותה מערכת שנותנים תאריך שונה = מועד שמופיע
  // ביום אחר בשני מסכים. שניהם חייבים להיות בזמן מקומי ולא UTC.
  assert.equal(app.aiTodayISO(), app.localDateISO(new Date()));
});

test('aiIdleDays מפרסר את פורמט היומן של app.js', () => {
  const app = loadBoth();
  const tenDaysAgo = new Date(Date.now() - 10 * 86400000);
  const c = { diary: [{ text: 'x', date: tenDaysAgo.toLocaleString('he-IL') }] };
  assert.equal(app.aiIdleDays(c), 10);
  assert.equal(app.aiIdleDays({ diary: [] }), null, 'תיק ללא יומן מוחזר null ולא 0');
  assert.equal(app.aiIdleDays({}), null);
});

test('aiAddDays חוצה חודשים ושנים נכון', () => {
  const app = loadBoth();
  assert.equal(app.aiAddDays('2026-07-05', 7), '2026-07-12');
  assert.equal(app.aiAddDays('2026-12-28', 7), '2027-01-04');
  assert.equal(app.aiAddDays('2024-02-28', 1), '2024-02-29');
});

test('aiDisplayDate הוא DD/MM/YYYY', () => {
  const app = loadBoth();
  assert.equal(app.aiDisplayDate('2026-07-05'), '05/07/2026');
});

// ============================================================
// אבטחת ה-UI
// ============================================================

test('כל טקסט שמגיע מסוכן עובר escapeHtml', () => {
  const app = loadBoth();
  // הפלט של סוכן הוא טקסט שמקורו, בין השאר, במסמכים של הצד שכנגד.
  // XSS דרך שם תיק או תוכן מסמך יריץ קוד אצל כל מי שיפתח את המסך.
  const evil = '<img src=x onerror="alert(1)">';
  const out = app.RiskBadge('high') + app.StatusChip('completed');
  assert.ok(!out.includes('<img'), 'בדיקת שפיות לרכיבים ללא קלט');

  const cited = app.SourceCitation([{ documentId: null, quote: evil }]);
  assert.ok(!cited.includes('<img src=x'), 'ציטוט מסמך חייב להיות מוברח');
  assert.ok(cited.includes('&lt;img'), 'הציטוט אמור להופיע מוברח, לא להיעלם');
});

test('StatusChip ו-RiskBadge כוללים טקסט ולא רק צבע', () => {
  const app = loadBoth();
  // מפרט §19.1: "הצג סטטוסים עם טקסט ואייקון, לא רק צבע" — נגישות.
  for (const s of ['completed', 'failed', 'waiting_approval', 'running']) {
    const html = app.StatusChip(s);
    assert.ok(/[֐-׿]/.test(html), `${s} חייב טקסט עברי`);
  }
  for (const r of ['none', 'low', 'medium', 'high', 'critical']) {
    assert.ok(/[֐-׿]/.test(app.RiskBadge(r)), `${r} חייב טקסט עברי`);
  }
});

test('file_document (הצעה מ"המשרד"): נרשם כמו saveDoc, ולא פעמיים', async () => {
  const app = loadBoth();
  const db = freshDb(app);
  db.cases.push({ id: 'case1', name: 'אגד', client: 'cl1', diary: [] });
  const a = {
    action_type: 'file_document', source: 'office',
    proposed_payload: { _origin: 'office', _ref: 'office:1234567', caseId: 'case1', name: 'ייפוי כוח חתום.pdf', cat: 'אחר', notes: '', filePath: '00000000-0000-4000-a000-000000000001/documents/abc-x' },
  };
  await app.aiApplyApproval(a);
  assert.equal(db.docs.length, 1);
  const d = db.docs[0];
  assert.equal(d.caseId, 'case1');
  assert.equal(d.ext, 'pdf');
  assert.match(d.date, HE_DATE);
  assert.equal(d.filePath, a.proposed_payload.filePath);
  assert.equal(d._ref, undefined, 'מפתחות פנימיים לא נכנסים ל-CRM');
  await app.aiApplyApproval(a);
  assert.equal(db.docs.length, 1, 'אישור חוזר לא מתייק פעמיים');
});

test('file_document: נתיב מחוץ לתיקיית המסמכים נדחה', async () => {
  const app = loadBoth();
  const db = freshDb(app);
  db.cases.push({ id: 'case1', name: 'אגד', client: '', diary: [] });
  for (const filePath of ['../etc/passwd', 'other/documents/x', '00000000-0000-4000-a000-000000000001/documents/../x/y']) {
    await assert.rejects(() => app.aiApplyApproval({ action_type: 'file_document', proposed_payload: { caseId: 'case1', name: 'x.pdf', filePath } }));
  }
  assert.equal(db.docs.length, 0);
});

test('open_client_case (מ"המשרד"): לקוח ותיק נוצרים עם המזהים מההצעה, ופעם שנייה לא יוצרת כפילות', async () => {
  const app = loadBoth();
  const db = freshDb(app);
  const a = {
    source: 'office', action_type: 'open_client_case',
    proposed_payload: {
      client: { id: 'ofcAAAAAAAAAAAA', name: 'רונית חדשה', type: 'יחיד', phone: '052-1112233', idNum: '012345678', email: '' },
      case: { id: 'ofmBBBBBBBBBBBB', name: 'רונית נ\' המעסיק', caseType: 'litigation', court: 'בית הדין לעבודה', number: '', debtorName: 'המעסיק', notes: '' },
    },
  };
  const r = await app.aiApplyApproval(a);
  assert.equal(r.message, 'הלקוח והתיק נפתחו');
  assert.equal(db.clients.length, 1);
  assert.equal(db.clients[0].id, 'ofcAAAAAAAAAAAA');
  assert.equal(db.clients[0].idNum, '012345678');
  const c = db.cases[0];
  assert.equal(c.id, 'ofmBBBBBBBBBBBB');
  assert.equal(c.client, 'ofcAAAAAAAAAAAA');
  assert.equal(c.caseType, 'litigation');
  assert.equal(c.stage, 'הכנת כתב טענות');
  assert.equal(c.caseSubNumber, '1/1');
  assert.match(c.opened, HE_DATE);
  const again = await app.aiApplyApproval(a);
  assert.equal(again.message, 'התיק כבר נפתח');
  assert.equal(db.clients.length, 1);
  assert.equal(db.cases.length, 1);
});

test('open_client_case: לקוח קיים (אותו טלפון) מקבל את התיק, ולא נוצר כפול; "צור בכל זאת" יוצר', async () => {
  const app = loadBoth();
  const db = freshDb(app);
  db.clients.push({ id: 'cl1', name: 'לאון', clientNumber: '7', phone: '050-0000001' });
  const base = { source: 'office', action_type: 'open_client_case' };
  const r = await app.aiApplyApproval(Object.assign({}, base, { proposed_payload: { client: { id: 'ofcNEW1111111', name: 'לאון', phone: '+972500000001' }, case: { id: 'ofmCASE111111', name: 'תיק שני', caseType: 'general' } } }));
  assert.match(r.message, /הלקוח הקיים לאון/);
  assert.equal(db.clients.length, 1);
  assert.equal(db.cases[0].client, 'cl1');
  await app.aiApplyApproval(Object.assign({}, base, { proposed_payload: { _forceNewClient: true, client: { id: 'ofcNEW2222222', name: 'לאון אחר', phone: '0500000001' }, case: { id: 'ofmCASE222222', name: 'תיק שלישי' } } }));
  assert.equal(db.clients.length, 2);
  assert.equal(db.cases[0].client, 'ofcNEW2222222');
  assert.equal(db.clients[1]._forceNewClient, undefined, 'מפתח פנימי לא נשמר ברשומה');
});

test('create_client / create_matter מ"המשרד": מזהה לא בטוח לא נשמר, וכפילות נחסמת', async () => {
  const app = loadBoth();
  const db = freshDb(app);
  db.clients.push({ id: 'cl1', name: 'דנה', clientNumber: '3', idNum: '123456782' });
  const dup = await app.aiApplyApproval({ source: 'office', action_type: 'create_client', proposed_payload: { id: 'ofcX12345678', name: 'דנה ד', idNum: '123456782' } });
  assert.match(dup.message, /לא נוצר לקוח כפול/);
  assert.equal(db.clients.length, 1);
  await app.aiApplyApproval({ source: 'office', action_type: 'create_matter', proposed_payload: { id: "x'); alert(1);//", client: 'cl1', name: 'תיק', caseType: 'contract' } });
  assert.match(db.cases[0].id, /^[a-z0-9]+$/, 'מזהה זדוני הוחלף ב-uid()');
  assert.equal(db.cases[0].stage, 'טיוטה');
});

test('"אשר את כולם": רק מסמכים מ"המשרד" לאותו תיק, שניים ומעלה, לא קריטיים', () => {
  const app = loadBoth();
  const p = (id, extra) => Object.assign({ id, source: 'office', action_type: 'file_document', risk_level: 'medium', matter_id: 'm1' }, extra || {});
  const groups = app.aiOfficeFileGroupsOf([
    p('a'), p('b'), p('c', { matter_id: 'm2' }), p('d', { source: 'agent' }), p('e', { risk_level: 'critical' }), p('f', { action_type: 'create_task' }),
  ]);
  assert.deepEqual(JSON.parse(JSON.stringify(groups)), [['m1', ['a', 'b']]]);
});

test('update_case_status ("המשרד"): אותה תוצאה כמו saveCase, ויתרת נאמנות בלי הסבר נדחית', async () => {
  const app = loadBoth();
  const db = freshDb(app);
  db.cases.push({ id: 'case1', name: 'תיק', client: '', status: 'active', diary: [] });
  const res = await app.aiApplyApproval({ action_type: 'update_case_status', proposed_payload: { caseId: 'case1', status: 'closed' } });
  const c = db.cases[0];
  assert.equal(res.message, 'התיק נסגר');
  assert.equal(c.status, 'closed');
  assert.ok(c.closedAt && !Number.isNaN(Date.parse(c.closedAt)), 'closedAt נדרש לדוח "תיקים שנסגרו"');
  assert.equal(app.daysSinceHE(c.diary[0].date), 0);
  assert.equal(app.__test.saves(), 1);
  await app.aiApplyApproval({ action_type: 'update_case_status', proposed_payload: { caseId: 'case1', status: 'active' } });
  assert.equal(c.closedAt, null);
  db.trustTransactions.push({ id: 't1', caseId: 'case1', type: 'deposit', amount: 250, date: '2026-12-01' });
  await assert.rejects(() => app.aiApplyApproval({ action_type: 'update_case_status', proposed_payload: { caseId: 'case1', status: 'closed' } }), /יתרת כספי נאמנות/);
  assert.equal(c.status, 'active');
  await app.aiApplyApproval({ action_type: 'update_case_status', proposed_payload: { caseId: 'case1', status: 'closed', trustNote: 'הוחזרה ללקוח' } });
  assert.equal(c.trustCloseNote, 'הוחזרה ללקוח');
});

test('עדכונים מ"המשרד" במסך האישורים: משימה, פרטי תיק ופרטי לקוח, כמו בגשר', async () => {
  const app = loadBoth();
  const db = freshDb(app);
  db.cases.push({ id: 'case1', name: 'תיק', client: 'cl1', caseType: 'general', stage: 'פתיחה', status: 'active', amount: 100, diary: [] });
  db.clients.push({ id: 'cl1', name: 'לקוח בדיקה', phone: '050-0000001', email: '', idNum: '1' });
  db.tasks.push({ id: 't1', text: 'לבדוק', due: '2026-12-05', done: false });
  const apply = (action_type, proposed_payload) => app.aiApplyApproval({ action_type, source: 'office', proposed_payload });

  await apply('update_task', { taskId: 't1', done: true, due: '' });
  assert.equal(db.tasks[0].done, true);
  assert.ok(!Number.isNaN(Date.parse(db.tasks[0].completedAt)), 'completedAt נדרש לדוחות');
  assert.equal(db.tasks[0].due, '2026-12-05');
  await apply('update_task', { taskId: 't1', done: false, due: '2026-12-20' });
  assert.deepEqual([db.tasks[0].done, db.tasks[0].completedAt, db.tasks[0].due], [false, null, '2026-12-20']);

  await apply('update_case_details', { caseId: 'case1', changes: { stage: 'דיון', court: 'שלום', amount: '5', status: 'closed' } });
  const c = db.cases[0];
  assert.deepEqual([c.stage, c.court, c.amount, c.status], ['דיון', 'שלום', 100, 'active']);
  assert.match(c.diary[0].text, /שלב מ"פתיחה" ל"דיון"/);
  assert.equal(app.daysSinceHE(c.diary[0].date), 0);
  await assert.rejects(() => apply('update_case_details', { caseId: 'case1', changes: { stage: 'סגור' } }), /השלב לא מתאים/);
  await assert.rejects(() => apply('update_case_details', { caseId: 'case1', changes: { stage: 'הוכחות' } }), /השלב לא מתאים/);

  await apply('update_client_details', { clientId: 'cl1', changes: { phone: '050-0000009', idNum: '999' } });
  assert.deepEqual([db.clients[0].phone, db.clients[0].idNum], ['050-0000009', '1']);
  assert.equal(app.__test.saves(), 4);
});
