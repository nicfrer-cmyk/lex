// הגשר ל"המשרד" (חדר הסוכנים החיצוני): הלוגיקה הטהורה.
//
// שלב 1 = קריאה. שלב 2 = הצעות בלבד: פעולת propose_* לא נוגעת ב-CRM. היא בונה הצעה
// שנשמרת ב-ai_approvals, ומוחלת רק כשעורך הדין מאשר אותה בדפדפן (aiApplyApproval,
// דרך saveDB הבטוח). רשימת הפעולות סגורה (BRIDGE_OPS), וכל פרמטר נבדק.
//
// עקרונות:
//  • המשרד (office_id) לעולם לא מגיע מהבקשה. הוא קבוע בסוד של הפונקציה (index.ts).
//  • מחזירים רק את השדות שהסוכנים צריכים (צמצום מידע): בלי ת"ז, בלי נתיבי קבצים,
//    בלי הערות פנימיות של התיק ובלי נתוני נאמנות ותשלומים.
//  • הקובץ טהור (בלי Deno, בלי fetch, imports של טיפוסים בלבד), כדי ש-node --test
//    יבדוק את הקוד שרץ בשרת עצמו (ראה test/office-bridge.test.js).

import type { CrmDb, CrmCase, CrmClient } from './db.ts';

// client_details: כרטיס לקוח מלא (כולל ת"ז, כתובת והערות). במשרד רק אורי, ורק בפקודה של ירין מהמספר האישי שלו.
// list_tasks: משימות לפי טקסט או תיק, כולל באיחור ובלי תאריך (list_deadlines מחזיר רק מהיום והלאה).
// find_docs: מסמך לפי שם בכל התיקים. get_file: הקובץ עצמו (12.12.2026, החלטת ירין), כדי שאורי יערוך Word ויחזיר לו. קריאה בלבד;
// במשרד שתי הפעולות פתוחות רק לאורי, ורק בפקודה של ירין מהמספר האישי שלו.
export const READ_OPS = ['find_clients', 'find_cases', 'get_case', 'list_deadlines', 'list_docs', 'list_tasks', 'client_details', 'find_docs', 'get_file'] as const;
// propose_case_status: שינוי סטטוס תיק (פעיל/דחוף/ממתין/סגור) בהוראה של ירין (החלטה 11.12.2026). לא מחיקה.
export const PROPOSE_OPS = ['propose_task', 'propose_deadline', 'propose_diary', 'propose_file', 'propose_client', 'propose_case', 'propose_case_status', 'propose_task_update', 'propose_case_update', 'propose_client_update'] as const;
// propose_*_update (12.12.2026, החלטת ירין): משימה (בוצעה/תאריך יעד), פרטי תיק (שלב, מספרים, ערכאה, צד שכנגד) וטלפון/מייל של לקוח.
// לא מוחקים ערך, ולא נוגעים במועדים שביומן, בנאמנות, בשכר טרחה או בסכומים.
// approve_proposal: ירין אישר בוואטסאפ ("מאשר") הצעה של "המשרד", והגשר מבצע אותה ב-LexTrack בעצמו (החלטה 11.12.2026).
// list_proposals / withdraw_proposal: ההצעות של "המשרד" שעוד מחכות, וביטול של הצעה כזו בהוראת ירין (כמו "דחה" במסך האישורים).
export const BRIDGE_OPS = [...READ_OPS, ...PROPOSE_OPS, 'proposal_status', 'approve_proposal', 'list_proposals', 'withdraw_proposal'] as const;
export type BridgeOp = (typeof BRIDGE_OPS)[number];

export class BridgeInputError extends Error {}

const MAX_Q = 80;
const MAX_RESULTS = 20;
const MAX_TASKS = 40;

function str(v: unknown, max: number, field: string, required = false): string {
  if (v === undefined || v === null || v === '') {
    if (required) throw new BridgeInputError(`חסר ${field}`);
    return '';
  }
  if (typeof v !== 'string') throw new BridgeInputError(`${field} חייב להיות טקסט`);
  const t = v.trim();
  if (t.length > max) throw new BridgeInputError(`${field} ארוך מדי`);
  return t;
}

function int(v: unknown, min: number, max: number, def: number, field: string): number {
  if (v === undefined || v === null) return def;
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) throw new BridgeInputError(`${field} חייב להיות מספר שלם בין ${min} ל-${max}`);
  return v;
}

function bool(v: unknown, def: boolean, field: string): boolean {
  if (v === undefined || v === null) return def;
  if (typeof v !== 'boolean') throw new BridgeInputError(`${field} חייב להיות true/false`);
  return v;
}

export type BridgeRequest = { op: BridgeOp; params: Record<string, unknown> };

/** בודק את גוף הבקשה. כל דבר לא צפוי נדחה, כולל שדות שלא קיימים בפעולה. */
export function parseBridgeRequest(body: unknown): BridgeRequest {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new BridgeInputError('גוף הבקשה חייב להיות אובייקט JSON');
  const { op, params = {}, ...rest } = body as Record<string, unknown>;
  if (Object.keys(rest).length) throw new BridgeInputError(`שדות לא מוכרים: ${Object.keys(rest).join(', ')}`);
  if (typeof op !== 'string' || !(BRIDGE_OPS as readonly string[]).includes(op)) throw new BridgeInputError('פעולה לא מוכרת');
  if (!params || typeof params !== 'object' || Array.isArray(params)) throw new BridgeInputError('params חייב להיות אובייקט');
  const allowed: Record<BridgeOp, string[]> = {
    find_clients: ['q'],
    client_details: ['id'],
    find_cases: ['q', 'clientId', 'includeClosed'],
    get_case: ['id'],
    list_deadlines: ['days', 'caseId'],
    list_docs: ['caseId'],
    find_docs: ['q', 'wordOnly'],
    get_file: ['docId'],
    list_tasks: ['q', 'caseId', 'includeDone'],
    propose_task: ['ref', 'text', 'due', 'caseId', 'priority', 'notes', 'reason'],
    propose_deadline: ['ref', 'title', 'date', 'time', 'caseId', 'notes', 'reason'],
    propose_diary: ['ref', 'caseId', 'text', 'reason'],
    propose_file: ['ref', 'caseId', 'name', 'category', 'notes', 'mime', 'contentBase64', 'reason'],
    propose_client: ['ref', 'name', 'type', 'phone', 'email', 'idNum', 'address', 'notes', 'caseTitle', 'caseType', 'court', 'caseNumber', 'opponent', 'caseNotes', 'reason'],
    propose_case: ['ref', 'clientId', 'title', 'caseType', 'court', 'caseNumber', 'opponent', 'notes', 'reason'],
    propose_case_status: ['ref', 'caseId', 'status', 'trustNote', 'reason'],
    propose_task_update: ['ref', 'taskId', 'done', 'due', 'reason'],
    propose_case_update: ['ref', 'caseId', 'stage', 'caseNumber', 'courtNumber', 'court', 'opponent', 'reason'],
    propose_client_update: ['ref', 'clientId', 'phone', 'email', 'reason'],
    proposal_status: ['refs'],
    approve_proposal: ['ref'],
    list_proposals: ['caseId'],
    withdraw_proposal: ['ref', 'reason'],
  };
  const extra = Object.keys(params).filter((k) => !allowed[op as BridgeOp].includes(k));
  if (extra.length) throw new BridgeInputError(`פרמטרים לא מוכרים: ${extra.join(', ')}`);
  return { op: op as BridgeOp, params: params as Record<string, unknown> };
}

const norm = (s: unknown) => String(s ?? '').toLowerCase().replace(/["'״׳\-\s]+/g, ' ').trim();
const matches = (q: string, ...fields: unknown[]) => {
  const n = norm(q);
  return !n || fields.some((f) => norm(f).includes(n));
};

// ---------- תצוגות מצומצמות ----------

/** ספרות בלבד, ו-972 בהתחלה הופך ל-0 (כמו שהמספרים שמורים ב-LexTrack). */
function phoneDigits(v: unknown): string {
  const d = String(v ?? '').replace(/\D/g, '');
  return d.startsWith('972') ? '0' + d.slice(3) : d;
}

function clientView(c: CrmClient) {
  return { id: c.id, name: c.name, type: c.type ?? null, phone: c.phone || null, email: c.email || null };
}

function caseView(c: CrmCase, db: CrmDb) {
  const client = db.clients.find((x) => x.id === c.client);
  return {
    id: c.id,
    name: c.name,
    title: (c.title as string) || null,
    status: c.status || 'active',
    stage: c.stage || null,
    caseType: c.caseType || null,
    court: c.court || null,
    number: c.number || null,
    courtNumber: c.courtNumber || null,
    opponent: c.debtorName || null,
    client: client ? { id: client.id, name: client.name } : null,
  };
}

// ---------- הפעולות ----------

export function runBridgeOp(db: CrmDb, req: BridgeRequest, today: string): unknown {
  const p = req.params;
  switch (req.op) {
    case 'propose_task':
    case 'propose_deadline':
    case 'propose_diary':
    case 'propose_file':
    case 'propose_client':
    case 'propose_case':
    case 'propose_case_status':
    case 'propose_task_update':
    case 'propose_case_update':
    case 'propose_client_update':
    case 'proposal_status':
    case 'approve_proposal':
    case 'list_proposals':
    case 'withdraw_proposal':
    case 'get_file':
      throw new BridgeInputError('הפעולה הזו לא רצה כאן (index.ts)');
    case 'find_clients': {
      const q = str(p.q, MAX_Q, 'q', true);
      // טלפון בכל צורה: 050-1234567, 0501234567, 972501234567
      const qd = phoneDigits(q);
      const all = db.clients.filter((c) => matches(q, c.name, c.phone, c.email) || (qd.length >= 7 && [c.phone, c.contactPhone].some((x) => phoneDigits(x).includes(qd))));
      return { clients: all.slice(0, MAX_RESULTS).map(clientView), total: all.length };
    }
    case 'client_details': {
      const id = str(p.id, 64, 'id', true);
      const c = db.clients.find((x) => x.id === id);
      if (!c) return { client: null };
      const cases = db.cases.filter((k) => k.client === c.id).map((k) => caseView(k, db));
      return {
        client: {
          ...clientView(c),
          clientNumber: c.clientNumber || null,
          idNum: c.idNum || null,
          address: c.address || null,
          contact: c.contact || null,
          contactPhone: c.contactPhone || null,
          notes: c.notes || null,
        },
        cases,
      };
    }
    case 'find_cases': {
      const q = str(p.q, MAX_Q, 'q');
      const clientId = str(p.clientId, 64, 'clientId');
      const includeClosed = bool(p.includeClosed, false, 'includeClosed');
      if (!q && !clientId) throw new BridgeInputError('צריך q או clientId');
      const all = db.cases.filter((c) => {
        if (!includeClosed && c.status === 'closed') return false;
        if (clientId && c.client !== clientId) return false;
        const client = db.clients.find((x) => x.id === c.client);
        return matches(q, c.name, c.title, c.number, c.debtorName, client?.name);
      });
      return { cases: all.slice(0, MAX_RESULTS).map((c) => caseView(c, db)), total: all.length };
    }
    case 'get_case': {
      const id = str(p.id, 64, 'id', true);
      const c = db.cases.find((x) => x.id === id);
      if (!c) return { case: null };
      const openTasks = db.tasks.filter((t) => t.caseId === id && !t.done).map((t) => ({ id: t.id, text: t.text, due: t.due || null, priority: t.priority || null }));
      const upcoming = db.events.filter((e) => e.caseId === id && e.date >= today).sort((a, b) => a.date.localeCompare(b.date)).map((e) => ({ id: e.id, title: e.title, date: e.date, time: e.time || null, type: e.type || null }));
      return { case: { ...caseView(c, db), openTasks, upcoming, docsCount: db.docs.filter((d) => d.caseId === id).length } };
    }
    case 'list_deadlines': {
      const days = int(p.days, 1, 365, 30, 'days');
      const caseId = str(p.caseId, 64, 'caseId');
      const until = addDays(today, days);
      const inRange = (d?: string) => !!d && /^\d{4}-\d{2}-\d{2}$/.test(d) && d >= today && d <= until;
      const events = db.events
        .filter((e) => inRange(e.date) && (!caseId || e.caseId === caseId))
        .map((e) => ({ kind: 'event' as const, id: e.id, title: e.title, date: e.date, time: e.time || null, type: e.type || null, caseId: e.caseId || null }));
      const tasks = db.tasks
        .filter((t) => !t.done && inRange(t.due) && (!caseId || t.caseId === caseId))
        .map((t) => ({ kind: 'task' as const, id: t.id, title: t.text, date: t.due as string, time: null, type: t.priority || null, caseId: t.caseId || null }));
      const items = [...events, ...tasks].sort((a, b) => a.date.localeCompare(b.date) || String(a.time ?? '').localeCompare(String(b.time ?? '')));
      return { from: today, until, items: items.slice(0, 100) };
    }
    case 'list_docs': {
      const caseId = str(p.caseId, 64, 'caseId', true);
      const docs = db.docs.filter((d) => d.caseId === caseId).map((d) => ({ id: d.id, name: d.name, category: d.cat || null, date: d.date || null, ext: d.ext || null }));
      return { docs };
    }
    case 'find_docs': {
      // כל מילה בנפרד, בשם המסמך, בשם התיק או בשם הלקוח: "ייפוי כוח אושר" מוצא גם כשהסדר אחר
      const words = norm(str(p.q, MAX_Q, 'q', true)).split(' ').filter(Boolean);
      const wordOnly = bool(p.wordOnly, false, 'wordOnly');
      if (!words.length) throw new BridgeInputError('חסר q');
      const all = db.docs
        .filter((d) => !wordOnly || ['docx', 'doc'].includes(fileExtOf(d)))
        .map((d) => {
          const k = db.cases.find((x) => x.id === d.caseId);
          const client = k ? db.clients.find((x) => x.id === k.client) : undefined;
          const name = norm(`${d.name} ${d.origName ?? ''}`);
          const hay = `${name} ${norm(`${k?.name ?? ''} ${client?.name ?? ''}`)}`;
          const inName = words.filter((w) => name.includes(w)).length;
          return { inName, hit: inName > 0 && words.every((w) => hay.includes(w)), view: { id: d.id, name: d.name, file: fileExtOf(d) || null, category: d.cat || null, date: d.date || null, caseId: d.caseId || null, caseName: k?.name ?? null, client: client?.name ?? null } };
        })
        .filter((x) => x.hit)
        .sort((a, b) => b.inName - a.inName);
      return { docs: all.slice(0, MAX_RESULTS).map((x) => x.view), total: all.length };
    }
    case 'list_tasks': {
      const words = norm(str(p.q, MAX_Q, 'q')).split(' ').filter(Boolean);
      const caseId = str(p.caseId, 64, 'caseId');
      const includeDone = bool(p.includeDone, false, 'includeDone');
      const all = db.tasks
        .filter((t) => (includeDone || !t.done) && (!caseId || t.caseId === caseId))
        .map((t) => {
          const k = t.caseId ? db.cases.find((x) => x.id === t.caseId) : undefined;
          const client = k ? db.clients.find((x) => x.id === k.client) : undefined;
          const hay = norm(`${t.text} ${k?.name ?? ''} ${client?.name ?? ''}`);
          return { hit: words.every((w) => hay.includes(w)), view: { id: t.id, text: t.text, due: t.due || null, priority: t.priority || null, done: !!t.done, overdue: !t.done && !!t.due && t.due < today, caseId: t.caseId || null, caseName: k?.name ?? null } };
        })
        .filter((x) => x.hit)
        .map((x) => x.view)
        .sort((a, b) => Number(a.done) - Number(b.done) || (a.due ?? '9999').localeCompare(b.due ?? '9999'));
      return { tasks: all.slice(0, MAX_TASKS), total: all.length };
    }
  }
}

/** סוג הקובץ האמיתי. השדה ext במסמך הוא רק קבוצה ("doc" הוא גם docx וגם doc הישן), ולכן לפי השם המקורי. */
function fileExtOf(d: { origName?: unknown; name?: unknown; ext?: unknown }): string {
  for (const n of [d.origName, d.name]) {
    const m = /\.([a-z0-9]{2,5})$/i.exec(String(n ?? '').trim());
    if (m && FILE_EXT_MIME[m[1].toLowerCase()]) return m[1].toLowerCase();
  }
  const ext = String(d.ext ?? '').toLowerCase();
  return ext === 'pdf' ? 'pdf' : '';
}
const FILE_EXT_MIME: Record<string, string> = {
  pdf: 'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  doc: 'application/msword',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
};

/** get_file: איזה קובץ להוריד. הנתיב נבדק מול המשרד של הגשר, ולא יוצא בתשובה. */
export function fileToSend(db: CrmDb, req: BridgeRequest, officeId: string) {
  const id = str(req.params.docId, 64, 'docId', true);
  const d = db.docs.find((x) => x.id === id);
  if (!d) throw new BridgeInputError('המסמך לא נמצא');
  const path = String(d.filePath ?? '').replace(/\\/g, '/');
  if (!path) throw new BridgeInputError('למסמך הזה אין קובץ ב-LexTrack');
  if (!path.startsWith(`${officeId}/`) || path.split('/').includes('..')) throw new BridgeInputError('נתיב הקובץ לא תקין');
  const k = db.cases.find((x) => x.id === d.caseId);
  const ext = fileExtOf(d);
  return { path, view: { id: d.id, name: d.name, ext: ext || null, mime: FILE_EXT_MIME[ext] ?? 'application/octet-stream', category: d.cat || null, date: d.date || null, caseId: d.caseId || null, caseName: k?.name ?? null } };
}

function addDays(iso: string, days: number): string {
  const [y, m, d] = iso.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  dt.setUTCDate(dt.getUTCDate() + days);
  return dt.toISOString().slice(0, 10);
}

// ---------- שלב 2: הצעות ----------

export const isProposeOp = (op: BridgeOp): op is (typeof PROPOSE_OPS)[number] => (PROPOSE_OPS as readonly string[]).includes(op);

/** קבצים שאפשר לתייק, וגודל מרבי אחרי פענוח. */
export const FILE_MIMES: Record<string, string> = {
  'application/pdf': 'pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/msword': 'doc',
  'image/jpeg': 'jpg',
  'image/png': 'png',
};
export const MAX_FILE_BYTES = 10 * 1024 * 1024;
export const DOC_CATEGORIES = ['תביעות וכתבי בי דין', 'התראות ומכתבים', 'חוזים ונספחים', 'פסקי דין', 'ראיות', 'אחר'];
const TASK_PRIORITIES = ['urgent', 'normal', 'low'];

export const CLIENT_TYPES = ['יחיד', 'חברה', 'עוסק מורשה'];
export const CASE_TYPES = ['general', 'debt', 'litigation', 'contract'];
/** הסטטוסים של תיק, כמו בטופס התיק (case-status ב-app.html). */
export const CASE_STATUSES = ['active', 'urgent', 'pending', 'closed'];
export const CASE_STATUS_HE: Record<string, string> = { active: 'פעיל', urgent: 'דחוף', pending: 'ממתין', closed: 'סגור' };

/** יתרת כספי הנאמנות בתיק, באותו כלל כמו caseTrustTotals ב-app.js (סימון/שחרור לא מזיזים את היתרה). */
export function caseTrustBalance(db: CrmDb, caseId: string): number {
  let b = 0;
  for (const t of db.trustTransactions) {
    if (t.caseId !== caseId || ['reversed', 'cancelled', 'draft'].includes(String(t.status))) continue;
    const a = Number(t.amount) || 0;
    if (t.type === 'deposit' || t.type === 'transfer_in' || t.type === 'correction') b += a;
    else if (t.type === 'expense' || t.type === 'refund' || t.type === 'transfer_out') b -= a;
  }
  return Math.round(b * 100) / 100;
}

/** סגירת תיק עם יתרת נאמנות: כמו במסך התיק, חייבים לומר מה נעשה ביתרה. */
function trustCloseError(balance: number) {
  return new BridgeInputError(`בתיק יש יתרת כספי נאמנות של ₪${balance.toLocaleString('he-IL')}. כדי לסגור אותו צריך לומר מה נעשה ביתרה (trustNote), למשל "הוחזרה ללקוח"`);
}

export type Proposal = {
  ref: string;
  actionType: 'create_task' | 'create_deadline' | 'add_diary_entry' | 'file_document' | 'create_client' | 'create_matter' | 'open_client_case' | 'update_case_status' | 'update_task' | 'update_case_details' | 'update_client_details';
  label: string;
  risk: 'low' | 'medium';
  reason: string;
  caseId: string | null;
  clientId: string | null;
  payload: Record<string, unknown>;
  file?: { name: string; ext: string; mime: string; base64: string };
  /** לקוח/תיק חדשים: המזהים שייווצרו באישור (נגזרים מה-ref), ולקוח קיים שנמצא כפול */
  created?: { clientId?: string; caseId?: string; existingClient?: { id: string; name: string; by: 'phone' | 'idNum' } | null; samePhone?: { id: string; name: string } | null };
};

/** השדות ש"המשרד" יכול לעדכן בתיק ובלקוח, עם השם שלהם במסך. כל שדה אחר לא נוגעים בו. */
export const CASE_UPDATE_FIELDS: Record<string, string> = { stage: 'שלב', number: 'מספר תיק', courtNumber: 'מס\' תיק בביהמ"ש / הוצל"פ', court: 'ערכאה', debtorName: 'צד שכנגד' };
export const CLIENT_UPDATE_FIELDS: Record<string, string> = { phone: 'טלפון', email: 'מייל' };

const changeText = (label: string, from: string, to: string) => (from ? `${label} מ"${from}" ל"${to}"` : `${label}: "${to}"`);

/** מה באמת משתנה: רק שדות מהרשימה, רק ערך לא ריק, ורק אם הוא שונה ממה שרשום. */
function fieldChanges(target: Record<string, unknown>, labels: Record<string, string>, want: Record<string, unknown>) {
  const changes: Record<string, string> = {};
  const from: Record<string, string> = {};
  for (const k of Object.keys(labels)) {
    const to = typeof want[k] === 'string' ? (want[k] as string).trim() : '';
    const cur = typeof target[k] === 'string' ? (target[k] as string) : '';
    if (to && to !== cur) { changes[k] = to; from[k] = cur; }
  }
  return { changes, from, text: Object.keys(changes).map((k) => changeText(labels[k], from[k], changes[k])).join(', ') };
}

/** השלבים של התיק לפי הסוג שלו, כמו getCaseStages ב-app.js (תיק ישן בלי סוג = גבייה). */
const stagesOf = (c: CrmCase) => STAGES[String(c.caseType)] || STAGES.debt;

/** שם השלב כמו שהוא כתוב ב-LexTrack. סימני פיסוק לא משנים ("גישור/פשרה"). "סגור" הוא סטטוס, עם הכללים שלו. */
function stageName(c: CrmCase, v: string): string {
  if (!v) return '';
  const letters = (t: string) => t.toLowerCase().replace(/[^\u05d0-\u05eaa-z0-9]/g, '');
  if (letters(v) === 'סגור') throw new BridgeInputError('לסגירת תיק משנים את הסטטוס (propose_case_status), לא את השלב');
  const hit = stagesOf(c).find((x) => letters(x) === letters(v));
  if (!hit) throw new BridgeInputError(`אין שלב כזה בתיק. השלבים: ${stagesOf(c).filter((x) => x !== 'סגור').join(', ')}`);
  return hit;
}

function phoneOf(v: unknown): string {
  const phone = str(v, 30, 'phone');
  if (phone && !/^[+\d][\d\s()-]{6,24}$/.test(phone)) throw new BridgeInputError('phone לא תקין');
  return phone;
}
function emailOf(v: unknown): string {
  const email = str(v, 120, 'email');
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new BridgeInputError('email לא תקין');
  return email;
}

/** מזהה יציב לרשומה חדשה, נגזר מה-ref (אותה הצעה = אותו מזהה). אותיות וספרות בלבד, כמו uid() של LexTrack. */
export function derivedId(kind: 'client' | 'case', ref: string): string {
  // FNV-1a 64 ביט, פעמיים (שני seeds). סינכרוני, בלי תלות ב-crypto
  const fnv = (seed: bigint) => {
    let h = seed;
    for (const ch of `${kind}|${ref}`) {
      h ^= BigInt(ch.codePointAt(0) as number);
      h = (h * 0x100000001b3n) & 0xffffffffffffffffn;
    }
    return h.toString(16).padStart(16, '0');
  };
  return `of${kind === 'client' ? 'c' : 'm'}${fnv(0xcbf29ce484222325n)}${fnv(0x84222325cbf29ce4n)}`.slice(0, 26);
}

/** ספרות בלבד; 972 בהתחלה הופך ל-0. */
export function digitsOf(v: unknown): string {
  const d = String(v ?? '').replace(/\D/g, '');
  return d.startsWith('972') ? '0' + d.slice(3) : d;
}

/** לקוח קיים עם אותה ת"ז/ח.פ. או אותו טלפון (9 ספרות ומעלה). */
export function findClientMatch(db: CrmDb, phone: string, idNum: string): { id: string; name: string; by: 'phone' | 'idNum' } | null {
  const id = digitsOf(idNum).replace(/^0+/, '');
  if (id.length >= 5) {
    const c = db.clients.find((x) => digitsOf(x.idNum).replace(/^0+/, '') === id);
    if (c) return { id: c.id, name: c.name, by: 'idNum' };
  }
  const ph = digitsOf(phone);
  if (ph.length >= 9) {
    const c = db.clients.find((x) => [x.phone, x.contactPhone].some((v) => digitsOf(v) === ph));
    if (c) return { id: c.id, name: c.name, by: 'phone' };
  }
  return null;
}

function caseFields(p: Record<string, unknown>, title: string, notesKey: string) {
  const caseType = str(p.caseType, 20, 'caseType') || 'general';
  if (!CASE_TYPES.includes(caseType)) throw new BridgeInputError(`caseType חייב להיות אחד מ: ${CASE_TYPES.join(', ')}`);
  return {
    name: title,
    caseType,
    court: str(p.court, 120, 'court'),
    number: str(p.caseNumber, 60, 'caseNumber'),
    debtorName: str(p.opponent, 120, 'opponent'),
    notes: str(p[notesKey], 2000, notesKey),
  };
}

const REF_RE = /^[A-Za-z0-9:_-]{8,80}$/;

function isoDate(v: unknown, field: string, required: boolean, notBefore?: string): string {
  const d = str(v, 10, field, required);
  if (!d) return '';
  const ok = /^\d{4}-\d{2}-\d{2}$/.test(d) && !Number.isNaN(Date.parse(d + 'T00:00:00Z')) && new Date(d + 'T00:00:00Z').toISOString().slice(0, 10) === d;
  if (!ok) throw new BridgeInputError(`${field} חייב להיות תאריך בפורמט YYYY-MM-DD`);
  if (notBefore && d < notBefore) throw new BridgeInputError(`${field} כבר עבר`);
  return d;
}

function caseRef(db: CrmDb, v: unknown, required: boolean): CrmCase | null {
  const id = str(v, 64, 'caseId', required);
  if (!id) return null;
  const c = db.cases.find((x) => x.id === id);
  if (!c) throw new BridgeInputError('התיק לא נמצא ב-LexTrack');
  return c;
}

const dmy = (iso: string) => iso.split('-').reverse().join('/');
const short = (t: string, n = 60) => (t.length > n ? t.slice(0, n - 1) + '…' : t);
const safeName = (t: string) => t.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').replace(/\s+/g, ' ').trim();

/**
 * בונה הצעה מבקשת propose_*. טהור: לא כותב כלום. ה-office_id, ה-insert ל-ai_approvals
 * וההעלאה ל-Storage קורים ב-index.ts. השדות ב-payload הם בדיוק מה ש-aiApplyApproval קורא.
 */
export function buildProposal(db: CrmDb, req: BridgeRequest, today: string): Proposal {
  const p = req.params;
  const ref = str(p.ref, 80, 'ref', true);
  if (!REF_RE.test(ref)) throw new BridgeInputError('ref חייב להיות 8–80 תווים: אותיות לטיניות, ספרות, -, _ או :');
  const reason = str(p.reason, 300, 'reason') || 'הצעה של סוכן ב"המשרד"';
  const base = { _origin: 'office', _ref: ref };

  switch (req.op) {
    case 'propose_task': {
      const text = str(p.text, 500, 'text', true);
      const c = caseRef(db, p.caseId, false);
      const priority = str(p.priority, 10, 'priority') || 'normal';
      if (!TASK_PRIORITIES.includes(priority)) throw new BridgeInputError(`priority חייב להיות אחד מ: ${TASK_PRIORITIES.join(', ')}`);
      const due = isoDate(p.due, 'due', false);
      return {
        ref, actionType: 'create_task', risk: 'low', reason,
        label: `"המשרד": משימה חדשה: ${short(text)}`,
        caseId: c?.id ?? null, clientId: c?.client ?? null,
        payload: { ...base, text, due, caseId: c?.id ?? '', priority, notes: str(p.notes, 2000, 'notes') },
      };
    }
    case 'propose_deadline': {
      const title = str(p.title, 200, 'title', true);
      const date = isoDate(p.date, 'date', true, today);
      const time = str(p.time, 5, 'time');
      if (time && !/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) throw new BridgeInputError('time חייב להיות HH:MM');
      const c = caseRef(db, p.caseId, false);
      return {
        ref, actionType: 'create_deadline', risk: 'medium', reason,
        label: `"המשרד": מועד ${date.split('-').reverse().join('/')}: ${short(title)}`,
        caseId: c?.id ?? null, clientId: c?.client ?? null,
        payload: { ...base, title, date, time, caseId: c?.id ?? '', notes: str(p.notes, 2000, 'notes') },
      };
    }
    case 'propose_diary': {
      const c = caseRef(db, p.caseId, true) as CrmCase;
      const text = str(p.text, 2000, 'text', true);
      return {
        ref, actionType: 'add_diary_entry', risk: 'low', reason,
        label: `"המשרד": רישום ביומן התיק ${short(c.name, 40)}`,
        caseId: c.id, clientId: c.client ?? null,
        payload: { ...base, caseId: c.id, text },
      };
    }
    case 'propose_file': {
      const c = caseRef(db, p.caseId, true) as CrmCase;
      const mime = str(p.mime, 100, 'mime', true);
      const ext = FILE_MIMES[mime];
      if (!ext) throw new BridgeInputError('סוג קובץ לא נתמך (PDF, Word, JPG, PNG)');
      const b64 = str(p.contentBase64, Math.ceil(MAX_FILE_BYTES / 3) * 4 + 4, 'contentBase64', true);
      if (!/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) throw new BridgeInputError('contentBase64 לא תקין');
      const bytes = Math.floor((b64.length * 3) / 4) - (b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0);
      if (bytes < 1 || bytes > MAX_FILE_BYTES) throw new BridgeInputError('הקובץ ריק או גדול מ-10MB');
      const category = str(p.category, 60, 'category') || 'אחר';
      if (!DOC_CATEGORIES.includes(category)) throw new BridgeInputError(`category חייב להיות אחד מ: ${DOC_CATEGORIES.join(', ')}`);
      let name = safeName(str(p.name, 160, 'name', true)).replace(/\.[A-Za-z0-9]{1,5}$/, '');
      if (!name) throw new BridgeInputError('חסר name');
      name = `${name}.${ext}`;
      return {
        ref, actionType: 'file_document', risk: 'medium', reason,
        label: `"המשרד": תיוק "${short(name, 50)}" בתיק ${short(c.name, 40)}`,
        caseId: c.id, clientId: c.client ?? null,
        payload: { ...base, caseId: c.id, name, cat: category, notes: str(p.notes, 2000, 'notes'), ext, mime, bytes },
        file: { name, ext, mime, base64: b64 },
      };
    }
    case 'propose_client': {
      const name = str(p.name, 120, 'name', true);
      const type = str(p.type, 20, 'type') || 'יחיד';
      if (!CLIENT_TYPES.includes(type)) throw new BridgeInputError(`type חייב להיות אחד מ: ${CLIENT_TYPES.join(', ')}`);
      const phone = phoneOf(p.phone);
      const email = emailOf(p.email);
      const idNum = str(p.idNum, 20, 'idNum').replace(/[\s-]/g, '');
      if (idNum && !/^\d{5,9}$/.test(idNum)) throw new BridgeInputError('idNum חייב להיות 5–9 ספרות (ת"ז או ח.פ.)');
      const client = { id: derivedId('client', ref), name, type, phone, email, idNum, address: str(p.address, 200, 'address'), notes: str(p.notes, 2000, 'notes') };
      const match = findClientMatch(db, phone, idNum);
      const caseTitle = str(p.caseTitle, 200, 'caseTitle');
      const by = match ? (match.by === 'idNum' ? 'אותה ת"ז/ח.פ.' : 'אותו טלפון') : '';
      if (!caseTitle) {
        return {
          ref, actionType: 'create_client', risk: 'medium', reason,
          label: `"המשרד": לקוח חדש: ${short(name, 50)}${match ? ` (קיים לקוח עם ${by}: ${short(match.name, 30)})` : ''}`,
          caseId: null, clientId: match?.id ?? null,
          payload: { ...base, ...client, matchClientId: match?.id ?? '', matchClientName: match?.name ?? '' },
          created: { clientId: match?.id ?? client.id, existingClient: match },
        };
      }
      const kase = { id: derivedId('case', ref), ...caseFields(p, caseTitle, 'caseNotes') };
      return {
        ref, actionType: 'open_client_case', risk: 'medium', reason,
        label: match
          ? `"המשרד": תיק חדש "${short(caseTitle, 40)}" ללקוח הקיים ${short(match.name, 30)} (${by})`
          : `"המשרד": לקוח חדש ${short(name, 40)} + תיק "${short(caseTitle, 40)}"`,
        caseId: null, clientId: match?.id ?? null,
        payload: { ...base, client, case: kase, matchClientId: match?.id ?? '', matchClientName: match?.name ?? '' },
        created: { clientId: match?.id ?? client.id, caseId: kase.id, existingClient: match },
      };
    }
    case 'propose_case': {
      const cid = str(p.clientId, 64, 'clientId', true);
      const cl = db.clients.find((x) => x.id === cid);
      if (!cl) throw new BridgeInputError('הלקוח לא נמצא ב-LexTrack');
      const title = str(p.title, 200, 'title', true);
      const kase = { id: derivedId('case', ref), ...caseFields(p, title, 'notes') };
      return {
        ref, actionType: 'create_matter', risk: 'medium', reason,
        label: `"המשרד": תיק חדש "${short(title, 40)}" ללקוח ${short(cl.name, 30)}`,
        caseId: null, clientId: cl.id,
        payload: { ...base, ...kase, client: cl.id },
        created: { clientId: cl.id, caseId: kase.id, existingClient: null },
      };
    }
    case 'propose_case_status': {
      const c = caseRef(db, p.caseId, true) as CrmCase;
      const status = str(p.status, 10, 'status', true);
      if (!CASE_STATUSES.includes(status)) throw new BridgeInputError(`status חייב להיות אחד מ: ${CASE_STATUSES.join(', ')}`);
      const from = CASE_STATUSES.includes(String(c.status)) ? String(c.status) : 'active';
      if (from === status) throw new BridgeInputError(`התיק כבר במצב "${CASE_STATUS_HE[status]}"`);
      const trustNote = str(p.trustNote, 500, 'trustNote');
      const balance = status === 'closed' ? caseTrustBalance(db, c.id) : 0;
      if (balance !== 0 && !trustNote) throw trustCloseError(balance);
      return {
        ref, actionType: 'update_case_status', risk: 'medium', reason,
        label: `"המשרד": התיק ${short(c.name, 40)}: ${CASE_STATUS_HE[from]} ← ${CASE_STATUS_HE[status]}`,
        caseId: c.id, clientId: c.client ?? null,
        payload: { ...base, caseId: c.id, status, from, trustNote },
      };
    }
    case 'propose_task_update': {
      const id = str(p.taskId, 64, 'taskId', true);
      const t = db.tasks.find((x) => x.id === id);
      if (!t) throw new BridgeInputError('המשימה לא נמצאה ב-LexTrack');
      const was = !!t.done;
      const done = bool(p.done, was, 'done');
      const due = isoDate(p.due, 'due', false, today);
      if (due && done) throw new BridgeInputError('המשימה מסומנת כבוצעה. כדי לקבוע לה תאריך יעד צריך לפתוח אותה מחדש (done=false)');
      const newDue = due && due !== (t.due || '') ? due : '';
      if (done === was && !newDue) throw new BridgeInputError(due ? 'זה כבר תאריך היעד של המשימה' : was ? 'המשימה כבר מסומנת כבוצעה' : 'צריך done או due');
      const what = [done !== was ? (done ? 'בוצעה' : 'נפתחה מחדש') : '', newDue ? `תאריך יעד ${dmy(newDue)}` : ''].filter(Boolean).join(', ');
      const c = t.caseId ? db.cases.find((x) => x.id === t.caseId) : undefined;
      return {
        ref, actionType: 'update_task', risk: 'low', reason,
        label: `"המשרד": משימה "${short(t.text)}": ${what}`,
        caseId: c?.id ?? null, clientId: c?.client ?? null,
        payload: { ...base, taskId: t.id, text: t.text, done, due: newDue, from: { done: was, due: t.due || '' } },
      };
    }
    case 'propose_case_update': {
      const c = caseRef(db, p.caseId, true) as CrmCase;
      const want = {
        stage: stageName(c, str(p.stage, 40, 'stage')),
        number: str(p.caseNumber, 60, 'caseNumber'),
        courtNumber: str(p.courtNumber, 60, 'courtNumber'),
        court: str(p.court, 120, 'court'),
        debtorName: str(p.opponent, 120, 'opponent'),
      };
      if (!Object.values(want).some(Boolean)) throw new BridgeInputError('צריך לפחות אחד מ: stage, caseNumber, courtNumber, court, opponent');
      const { changes, from, text } = fieldChanges(c, CASE_UPDATE_FIELDS, want);
      if (!text) throw new BridgeInputError('הפרטים האלה כבר רשומים כך בתיק');
      return {
        ref, actionType: 'update_case_details', risk: 'medium', reason,
        label: `"המשרד": התיק ${short(c.name, 40)}: ${short(text, 160)}`,
        caseId: c.id, clientId: c.client ?? null,
        payload: { ...base, caseId: c.id, changes, from },
      };
    }
    case 'propose_client_update': {
      const id = str(p.clientId, 64, 'clientId', true);
      const cl = db.clients.find((x) => x.id === id);
      if (!cl) throw new BridgeInputError('הלקוח לא נמצא ב-LexTrack');
      const want = { phone: phoneOf(p.phone), email: emailOf(p.email) };
      if (!want.phone && !want.email) throw new BridgeInputError('צריך phone או email');
      const { changes, from, text } = fieldChanges(cl, CLIENT_UPDATE_FIELDS, want);
      if (!text) throw new BridgeInputError('הפרטים האלה כבר רשומים כך אצל הלקוח');
      // אותו טלפון אצל לקוח אחר: לא חוסמים (בני זוג, מנהל של כמה חברות), אבל אומרים
      const ph = changes.phone ? digitsOf(changes.phone) : '';
      const same = ph.length >= 9 ? db.clients.find((x) => x.id !== cl.id && [x.phone, x.contactPhone].some((v) => digitsOf(v) === ph)) : undefined;
      return {
        ref, actionType: 'update_client_details', risk: 'medium', reason,
        label: `"המשרד": הלקוח ${short(cl.name, 40)}: ${short(text, 160)}`,
        caseId: null, clientId: cl.id,
        payload: { ...base, clientId: cl.id, changes, from },
        created: { samePhone: same ? { id: same.id, name: same.name } : null },
      };
    }
    default:
      throw new BridgeInputError('לא פעולת הצעה');
  }
}

/** proposal_status: עד 50 מזהי ref. */
export function parseStatusRefs(req: BridgeRequest): string[] {
  const refs = req.params.refs;
  if (!Array.isArray(refs) || !refs.length || refs.length > 50) throw new BridgeInputError('refs חייב להיות רשימה של 1–50 מזהים');
  for (const r of refs) if (typeof r !== 'string' || !REF_RE.test(r)) throw new BridgeInputError('ref לא תקין ברשימה');
  return [...new Set(refs as string[])];
}

/** list_proposals: תיק אחד, או כל ההצעות שמחכות. */
export const parseListProposals = (req: BridgeRequest) => ({ caseId: str(req.params.caseId, 64, 'caseId') });

/** withdraw_proposal: ה-ref, והסיבה כמו שהיא תופיע ליד "נדחה" במסך האישורים. */
export function parseWithdraw(req: BridgeRequest): { ref: string; reason: string } {
  const [ref] = parseStatusRefs({ op: req.op, params: { refs: [req.params.ref] } });
  const why = str(req.params.reason, 300, 'reason');
  return { ref, reason: `בוטל בוואטסאפ בהוראת ירין${why ? `: ${why}` : ''}` };
}

export type PendingRow = { action_type: string; action_label: string | null; matter_id: string | null; requested_at: string; proposed_payload: Record<string, unknown> | null };

/** ההצעות שמחכות, בלי תוכן ההצעה עצמה (בהצעת לקוח יש ת"ז): מה מציעים, לאיזה תיק ומתי. */
export function pendingView(rows: PendingRow[], db: CrmDb) {
  return rows
    .filter((a) => typeof a.proposed_payload?._ref === 'string')
    .map((a) => ({
      ref: a.proposed_payload?._ref as string,
      what: (a.action_label || a.action_type).replace(/^"המשרד": /, ''),
      type: a.action_type,
      caseId: a.matter_id || null,
      caseName: (a.matter_id && db.cases.find((x) => x.id === a.matter_id)?.name) || null,
      requestedAt: a.requested_at,
    }));
}

/** הדלי של docs.ext שהמסכים של LexTrack מכירים (getExt ב-app.js). */
export const docExtBucket = (ext: string) => (ext === 'pdf' ? 'pdf' : ext === 'doc' || ext === 'docx' ? 'doc' : 'img');

// ---------- ביצוע הצעה שאושרה בוואטסאפ ----------
//
// אותה תוצאה בדיוק כמו "אשר ובצע" במסך האישורים (aiApplyApproval ב-src/ai-center.js): אותם שדות,
// אותם מונים, אותה אידמפוטנטיות. הפונקציה טהורה ומשנה את db שקיבלה; השמירה ב-saveOfficeDb
// (בדיקת גרסה), והדפדפן הפתוח ממזג את השינוי בשמירה הבאה שלו (db-merge.js), בלי לדרוס.

/** סוגי ההצעות של "המשרד" שאפשר לאשר מהוואטסאפ. */
export const OFFICE_APPLY_TYPES = ['open_client_case', 'create_client', 'create_matter', 'file_document', 'create_task', 'create_deadline', 'add_diary_entry', 'update_case_status', 'update_task', 'update_case_details', 'update_client_details'];

const STAGES: Record<string, string[]> = {
  debt: ['איסוף מסמכים', 'התראה ראשונה', 'גישור', 'כתב תביעה', 'דיון', 'הוצאה לפועל', 'סגור'],
  general: ['פתיחה', 'בטיפול', "ממתין לצד ג'", 'דיון', 'סגור'],
  litigation: ['הכנת כתב טענות', 'הוגש כתב תביעה', 'כתב הגנה', 'קדם משפט', 'הליכים מקדמיים', 'גישור / פשרה', 'הוכחות', 'סיכומים', 'פסק דין', 'ערעור', 'סגור'],
  contract: ['טיוטה', 'משא ומתן', 'ממתין לחתימה', 'נחתם', 'בתוקף', 'חידוש / הארכה', 'הסתיים'],
};
const PALETTE = [
  ['rgba(37,99,235,0.15)', 'var(--accent2)'],
  ['rgba(22,163,74,0.15)', 'var(--success)'],
  ['rgba(217,119,6,0.15)', 'var(--warning)'],
  ['rgba(220,38,38,0.15)', 'var(--danger)'],
];
const newUid = () => Date.now().toString(36) + Math.random().toString(36).substring(2, 7);
const safeId = (id: unknown, list: Array<{ id: string }>) =>
  typeof id === 'string' && /^[A-Za-z0-9_-]{6,40}$/.test(id) && !list.some((x) => x.id === id) ? id : newUid();
const heDate = (d: Date) => d.toLocaleDateString('he-IL', { timeZone: 'Asia/Jerusalem' });
const heDateTime = (d: Date) => d.toLocaleString('he-IL', { timeZone: 'Asia/Jerusalem' });
const s = (v: unknown) => (v == null ? '' : String(v));

function counters(db: CrmDb) {
  const c = db.counters as { nextClientNumber?: number; caseCounters?: Record<string, number> };
  if (!(Number(c.nextClientNumber) >= 1)) c.nextClientNumber = 1;
  if (!c.caseCounters || typeof c.caseCounters !== 'object') c.caseCounters = {};
  return c as { nextClientNumber: number; caseCounters: Record<string, number> };
}

function createClient(db: CrmDb, p: Record<string, unknown>): CrmClient {
  const [color, textColor] = PALETTE[db.clients.length % 4];
  const name = s(p.name);
  const k = counters(db);
  const c = {
    id: safeId(p.id, db.clients), clientNumber: String(k.nextClientNumber++), name,
    type: CLIENT_TYPES.includes(s(p.type)) ? s(p.type) : 'יחיד',
    phone: s(p.phone), email: s(p.email), address: s(p.address), idNum: s(p.idNum), contact: '', contactPhone: '',
    notes: s(p.notes), color, textColor,
    initials: name.split(' ').filter(Boolean).slice(0, 2).map((w) => w[0]).join('').toUpperCase(),
  } as unknown as CrmClient;
  db.clients.push(c);
  return c;
}

function createMatter(db: CrmDb, p: Record<string, unknown>, clientId: string, now: Date): CrmCase {
  const caseType = STAGES[s(p.caseType)] ? s(p.caseType) : 'general';
  const stages = STAGES[caseType];
  const cl = db.clients.find((x) => x.id === clientId);
  const k = counters(db);
  let sub = '';
  if (cl?.clientNumber) {
    if (!k.caseCounters[clientId]) k.caseCounters[clientId] = 1;
    sub = `${cl.clientNumber}/${k.caseCounters[clientId]++}`;
  }
  const c = {
    id: safeId(p.id, db.cases), name: s(p.name), caseType, client: clientId, amount: Number(p.amount) || 0,
    stage: stages.includes(s(p.stage)) ? s(p.stage) : stages[0],
    status: 'active', number: s(p.number), notes: s(p.notes), court: s(p.court), courtNumber: '',
    debtorName: s(p.debtorName), debtorId: '', debtorAddress: '', debtorPhone: '', debtorEmail: '', debtorType: 'יחיד', debtDesc: '',
    feeType: 'percent', feePct: 15, feeFixed: 0, feeVat: 'yes', expensesType: 'client', retainer: 0, feeNotes: '',
    opened: heDate(now),
    diary: [{ text: 'התיק נפתח בהצעה מ"המשרד" ואושר בוואטסאפ', date: heDateTime(now) }],
    legalDocs: {}, collected: 0, caseSubNumber: sub, closedAt: null, trustCloseNote: '',
  } as unknown as CrmCase;
  db.cases.unshift(c);
  return c;
}

export type ApplyResult = { message: string; clientId?: string; caseId?: string; docId?: string };

/** מבצע הצעה של "המשרד" על ה-CRM. זורק BridgeInputError כשאי אפשר (תיק שנמחק וכו'). */
export function applyOfficeProposal(db: CrmDb, actionType: string, payload: Record<string, unknown>, now = new Date()): ApplyResult {
  const p = payload || {};
  switch (actionType) {
    case 'open_client_case': {
      const cl = (p.client || {}) as Record<string, unknown>;
      const cs = (p.case || {}) as Record<string, unknown>;
      const done = cs.id ? db.cases.find((x) => x.id === cs.id) : null;
      if (done) return { message: 'התיק כבר נפתח', clientId: done.client as string, caseId: done.id };
      let client: CrmClient | null = cl.id ? db.clients.find((x) => x.id === cl.id) || null : null;
      let linked = false;
      if (!client && !p._forceNewClient) {
        const m = findClientMatch(db, s(cl.phone), s(cl.idNum));
        if (m) { client = db.clients.find((x) => x.id === m.id) || null; linked = !!client; }
      }
      if (!client) client = createClient(db, cl);
      const kase = createMatter(db, cs, client.id, now);
      return { message: linked ? `התיק נפתח אצל הלקוח הקיים ${client.name}` : 'הלקוח והתיק נפתחו', clientId: client.id, caseId: kase.id };
    }
    case 'create_client': {
      if (p.id && db.clients.some((x) => x.id === p.id)) return { message: 'הלקוח כבר קיים', clientId: s(p.id) };
      const m = p._forceNewClient ? null : findClientMatch(db, s(p.phone), s(p.idNum));
      if (m) return { message: `לא נוצר לקוח כפול: קיים ${m.name}`, clientId: m.id };
      return { message: 'הלקוח נוצר', clientId: createClient(db, p).id };
    }
    case 'create_matter': {
      const clientId = s(p.client || p.clientId);
      if (!db.clients.some((c) => c.id === clientId)) throw new BridgeInputError('הלקוח לא נמצא');
      const done = p.id ? db.cases.find((x) => x.id === p.id) : null;
      if (done) return { message: 'התיק כבר נפתח', clientId, caseId: done.id };
      return { message: 'התיק נפתח', clientId, caseId: createMatter(db, p, clientId, now).id };
    }
    case 'file_document': {
      const c = db.cases.find((x) => x.id === p.caseId);
      if (!c) throw new BridgeInputError('התיק לא נמצא');
      const filePath = s(p.filePath);
      if (!/^[0-9a-f-]{36}\/documents\/[^/]+$/i.test(filePath)) throw new BridgeInputError('נתיב הקובץ לא תקין');
      const had = db.docs.find((d) => d.filePath === filePath);
      if (had) return { message: 'המסמך כבר מתויק', caseId: c.id, docId: had.id };
      const name = s(p.name) || 'מסמך';
      const ext = (name.split('.').pop() || '').toLowerCase();
      const doc = { id: newUid(), name, cat: s(p.cat) || 'אחר', caseId: c.id, notes: s(p.notes), date: heDate(now), ext: docExtBucket(ext), filePath, origName: name };
      db.docs.unshift(doc as never);
      return { message: 'המסמך תויק בתיק', caseId: c.id, docId: doc.id };
    }
    case 'create_task': {
      const t = { id: newUid(), text: s(p.text), due: s(p.due), caseId: s(p.caseId), priority: s(p.priority) || 'normal', notes: s(p.notes), done: false };
      db.tasks.unshift(t as never);
      return { message: 'המשימה נוצרה' };
    }
    case 'create_deadline': {
      db.events.push({ id: newUid(), title: s(p.title), date: s(p.date), time: s(p.time), location: '', type: 'מועד אחרון', caseId: s(p.caseId), notes: s(p.notes), aiSuggested: true, aiConfirmedAt: now.toISOString() } as never);
      return { message: 'המועד נקבע' };
    }
    case 'add_diary_entry': {
      const c = db.cases.find((x) => x.id === p.caseId) as (CrmCase & { diary?: unknown[] }) | undefined;
      if (!c) throw new BridgeInputError('התיק לא נמצא');
      if (!Array.isArray(c.diary)) c.diary = [];
      c.diary.push({ text: s(p.text), date: heDateTime(now) });
      return { message: 'הרישום נוסף ליומן התיק', caseId: c.id };
    }
    case 'update_case_status': {
      // כמו saveCase ב-app.js: closedAt כשנסגר (מתנקה כשנפתח מחדש), והסבר על יתרת נאמנות. היתרה נבדקת שוב כאן,
      // כי בין ההצעה לאישור אפשר היה להפקיד כסף לתיק
      const c = db.cases.find((x) => x.id === p.caseId) as CrmCase | undefined;
      if (!c) throw new BridgeInputError('התיק לא נמצא');
      const to = s(p.status);
      if (!CASE_STATUSES.includes(to)) throw new BridgeInputError('סטטוס לא מוכר');
      const from = CASE_STATUSES.includes(String(c.status)) ? String(c.status) : 'active';
      if (from === to) return { message: `התיק כבר במצב "${CASE_STATUS_HE[to]}"`, caseId: c.id };
      if (to === 'closed') {
        const balance = caseTrustBalance(db, c.id);
        const note = s(p.trustNote).trim();
        if (balance !== 0 && !note) throw trustCloseError(balance);
        c.trustCloseNote = balance !== 0 ? note : '';
        c.closedAt = now.toISOString();
      } else {
        c.trustCloseNote = '';
        c.closedAt = null;
      }
      c.status = to;
      if (!Array.isArray(c.diary)) c.diary = [];
      c.diary.push({ text: `הסטטוס שונה מ"${CASE_STATUS_HE[from]}" ל"${CASE_STATUS_HE[to]}" בהוראת ירין בוואטסאפ ("המשרד")`, date: heDateTime(now) });
      return { message: to === 'closed' ? 'התיק נסגר' : `התיק עבר למצב "${CASE_STATUS_HE[to]}"`, caseId: c.id };
    }
    case 'update_task': {
      // כמו toggleTask ב-app.js: done ו-completedAt ביחד
      const t = db.tasks.find((x) => x.id === p.taskId);
      if (!t) throw new BridgeInputError('המשימה לא נמצאה');
      const out: string[] = [];
      if (typeof p.done === 'boolean' && p.done !== !!t.done) {
        t.done = p.done;
        t.completedAt = p.done ? now.toISOString() : null;
        out.push(p.done ? 'סומנה כבוצעה' : 'נפתחה מחדש');
      }
      const due = s(p.due);
      if (due && due !== (t.due || '')) {
        out.push(t.due ? `תאריך היעד עבר מ-${dmy(t.due)} ל-${dmy(due)}` : `תאריך היעד ${dmy(due)}`);
        t.due = due;
      }
      return { message: `המשימה "${short(t.text)}": ${out.join(', ') || 'כבר במצב הזה'}`, ...(t.caseId ? { caseId: t.caseId } : {}) };
    }
    case 'update_case_details': {
      const c = db.cases.find((x) => x.id === p.caseId);
      if (!c) throw new BridgeInputError('התיק לא נמצא');
      const want = { ...((p.changes || {}) as Record<string, unknown>) };
      if (want.stage) want.stage = stageName(c, s(want.stage));
      const { changes, text } = fieldChanges(c, CASE_UPDATE_FIELDS, want);
      if (!text) return { message: 'הפרטים כבר רשומים כך בתיק', caseId: c.id };
      Object.assign(c, changes);
      if (!Array.isArray(c.diary)) c.diary = [];
      c.diary.push({ text: `עודכן בהוראת ירין בוואטסאפ ("המשרד"): ${text}`, date: heDateTime(now) });
      return { message: `עודכן בתיק ${c.name}: ${text}`, caseId: c.id };
    }
    case 'update_client_details': {
      const cl = db.clients.find((x) => x.id === p.clientId);
      if (!cl) throw new BridgeInputError('הלקוח לא נמצא');
      const { changes, text } = fieldChanges(cl, CLIENT_UPDATE_FIELDS, (p.changes || {}) as Record<string, unknown>);
      if (!text) return { message: 'הפרטים כבר רשומים כך אצל הלקוח', clientId: cl.id };
      Object.assign(cl, changes);
      return { message: `עודכן אצל ${cl.name}: ${text}`, clientId: cl.id };
    }
    default:
      throw new BridgeInputError('אי אפשר לאשר את סוג ההצעה הזה מהוואטסאפ');
  }
}
