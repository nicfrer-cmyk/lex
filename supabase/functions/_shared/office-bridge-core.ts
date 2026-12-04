// הגשר ל"המשרד" (חדר הסוכנים החיצוני): הלוגיקה הטהורה.
//
// שלב 1 = קריאה בלבד. אין כאן אף פעולה שכותבת, ואין דרך להוסיף אחת דרך הבקשה:
// רשימת הפעולות סגורה (BRIDGE_OPS), וכל פרמטר נבדק.
//
// עקרונות:
//  • המשרד (office_id) לעולם לא מגיע מהבקשה. הוא קבוע בסוד של הפונקציה (index.ts).
//  • מחזירים רק את השדות שהסוכנים צריכים (צמצום מידע): בלי ת"ז, בלי נתיבי קבצים,
//    בלי הערות פנימיות של התיק ובלי נתוני נאמנות ותשלומים.
//  • הקובץ טהור (בלי Deno, בלי fetch, imports של טיפוסים בלבד), כדי ש-node --test
//    יבדוק את הקוד שרץ בשרת עצמו (ראה test/office-bridge.test.js).

import type { CrmDb, CrmCase, CrmClient } from './db.ts';

export const BRIDGE_OPS = ['find_clients', 'find_cases', 'get_case', 'list_deadlines', 'list_docs'] as const;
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
    find_cases: ['q', 'clientId', 'includeClosed'],
    get_case: ['id'],
    list_deadlines: ['days', 'caseId'],
    list_docs: ['caseId'],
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
    case 'find_clients': {
      const q = str(p.q, MAX_Q, 'q', true);
      const all = db.clients.filter((c) => matches(q, c.name, c.phone, c.email));
      return { clients: all.slice(0, MAX_RESULTS).map(clientView), total: all.length };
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
