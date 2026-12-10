// office-bridge: נקודת הכניסה של "המשרד" (חדר הסוכנים) אל LexTrack. שלב 1: קריאה בלבד.
//
// אבטחה:
//  • לא JWT של משתמש: הקורא הוא שרת. נפרס עם --no-verify-jwt, וההזדהות היא סוד משותף
//    בכותרת x-bridge-secret (השוואה בזמן קבוע).
//  • המשרד קבוע ב-OFFICE_BRIDGE_OFFICE_ID (Supabase secret). הבקשה לא יכולה לבחור משרד.
//  • בלי שני הסודות הפונקציה סגורה (503). סוד שגוי: 401, ונרשם ב-audit_logs כאירוע אבטחה.
//  • מפתח ה-service_role נשאר כאן (admin()), לא יוצא בתשובה ולא מגיע ל"המשרד".
//  • רק POST. אין CORS לדפדפנים: הגשר נקרא משרת בלבד.
//  • כל קריאה נרשמת ב-audit_logs בלי תוכן (פעולה ומספר תוצאות בלבד).

import { admin, loadOfficeDb } from '../_shared/db.ts';
import { timingSafeEqual } from '../_shared/crypto.ts';
import { audit } from '../_shared/audit.ts';
import { todayISO } from '../_shared/security.ts';
import { BridgeInputError, parseBridgeRequest, runBridgeOp } from '../_shared/office-bridge-core.ts';

const SECRET = Deno.env.get('OFFICE_BRIDGE_SECRET') || '';
const OFFICE_ID = Deno.env.get('OFFICE_BRIDGE_OFFICE_ID') || '';
const MAX_BODY = 8 * 1024;

const reply = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });

// הגבלת קצב (לכל מופע של הפונקציה): עד 120 בקשות בדקה, ועד 10 ניסיונות עם סוד שגוי בדקה.
// הקורא היחיד הוא השרת של "המשרד", כך שזה לא מגביל שימוש רגיל, ומאט ניצול של סוד שדלף או ניחושים.
const RATE = { windowMs: 60_000, max: 120, maxBadAuth: 10 };
const hits: number[] = [];
const badAuth: number[] = [];
function overLimit(list: number[], max: number, now: number): boolean {
  while (list.length && now - list[0] > RATE.windowMs) list.shift();
  return list.length >= max;
}

Deno.serve(async (req) => {
  if (req.method !== 'POST') return reply({ error: 'method_not_allowed' }, 405);
  if (SECRET.length < 32 || !/^[0-9a-f-]{36}$/i.test(OFFICE_ID)) return reply({ error: 'bridge_not_configured' }, 503);
  const now = Date.now();
  if (overLimit(hits, RATE.max, now) || overLimit(badAuth, RATE.maxBadAuth, now)) return reply({ error: 'rate_limited' }, 429);
  hits.push(now);

  const sb = admin();
  const given = req.headers.get('x-bridge-secret') || '';
  if (!timingSafeEqual(given, SECRET)) {
    badAuth.push(now);
    await audit(sb, { officeId: OFFICE_ID, actorType: 'webhook', action: 'office_bridge.unauthorized', severity: 'security', req });
    return reply({ error: 'unauthorized' }, 401);
  }

  let body: unknown;
  try {
    const raw = await req.text();
    if (raw.length > MAX_BODY) return reply({ error: 'too_large' }, 413);
    body = JSON.parse(raw);
  } catch {
    return reply({ error: 'bad_json' }, 400);
  }

  try {
    const request = parseBridgeRequest(body);
    const db = await loadOfficeDb(sb, OFFICE_ID);
    const result = runBridgeOp(db, request, todayISO());
    const count = Object.values(result as Record<string, unknown>).find(Array.isArray)?.length ?? ((result as { case?: unknown }).case ? 1 : 0);
    await audit(sb, { officeId: OFFICE_ID, actorType: 'webhook', actorId: 'ashwal-office', action: `office_bridge.${request.op}`, after: { count } });
    return reply({ ok: true, op: request.op, result });
  } catch (e) {
    if (e instanceof BridgeInputError) return reply({ error: 'bad_request', message: e.message }, 400);
    console.error('[office-bridge]', e instanceof Error ? e.message : e);
    return reply({ error: 'internal' }, 500);
  }
});
