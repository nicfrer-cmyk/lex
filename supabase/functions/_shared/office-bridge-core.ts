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
export const READ_OPS = ['find_clients', 'find_cases', 'get_case', 'list_deadlines', 'list_docs', 'client_details'] as const;
export const PROPOSE_OPS = ['propose_task', 'propose_deadline', 'propose_diary', 'propose_file', 'propose_client', 'propose_case'] as const;
export const BRIDGE_OPS = [...READ_OPS, ...PROPOSE_OPS, 'proposal_status'] as const;
export type BridgeOp = (typeof BRIDGE_OPS)[number];

export class BridgeInputError extends Error {}

const MAX_Q = 80;
const MAX_RESULTS = 20;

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
    propose_task: ['ref', 'text', 'due', 'caseId', 'priority', 'notes', 'reason'],
    propose_deadline: ['ref', 'title', 'date', 'time', 'caseId', 'notes', 'reason'],
    propose_diary: ['ref', 'caseId', 'text', 'reason'],
    propose_file: ['ref', 'caseId', 'name', 'category', 'notes', 'mime', 'contentBase64', 'reason'],
    propose_client: ['ref', 'name', 'type', 'phone', 'email', 'idNum', 'address', 'notes', 'caseTitle', 'caseType', 'court', 'caseNumber', 'opponent', 'caseNotes', 'reason'],
    propose_case: ['ref', 'clientId', 'title', 'caseType', 'court', 'caseNumber', 'opponent', 'notes', 'reason'],
    proposal_status: ['refs'],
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
    case 'proposal_status':
      throw new BridgeInputError('פעולת הצעה לא רצה כאן (buildProposal / parseStatusRefs)');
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
  }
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

export type Proposal = {
  ref: string;
  actionType: 'create_task' | 'create_deadline' | 'add_diary_entry' | 'file_document' | 'create_client' | 'create_matter' | 'open_client_case';
  label: string;
  risk: 'low' | 'medium';
  reason: string;
  caseId: string | null;
  clientId: string | null;
  payload: Record<string, unknown>;
  file?: { name: string; ext: string; mime: string; base64: string };
  /** לקוח/תיק חדשים: המזהים שייווצרו באישור (נגזרים מה-ref), ולקוח קיים שנמצא כפול */
  created?: { clientId?: string; caseId?: string; existingClient?: { id: string; name: string; by: 'phone' | 'idNum' } | null };
};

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
      const phone = str(p.phone, 30, 'phone');
      if (phone && !/^[+\d][\d\s()-]{6,24}$/.test(phone)) throw new BridgeInputError('phone לא תקין');
      const email = str(p.email, 120, 'email');
      if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new BridgeInputError('email לא תקין');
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

/** הדלי של docs.ext שהמסכים של LexTrack מכירים (getExt ב-app.js). */
export const docExtBucket = (ext: string) => (ext === 'pdf' ? 'pdf' : ext === 'doc' || ext === 'docx' ? 'doc' : 'img');
