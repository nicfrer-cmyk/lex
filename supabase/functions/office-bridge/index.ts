// office-bridge: נקודת הכניסה של "המשרד" (חדר הסוכנים) אל LexTrack.
// שלב 1: קריאה. שלב 2: הצעות (propose_*) שנכנסות ל-ai_approvals כ-pending, ומוחלות רק
// כשעורך הדין מאשר אותן במסך האישורים בדפדפן. הגשר עצמו לעולם לא כותב ל-app_data.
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
import { BridgeInputError, buildProposal, isProposeOp, parseBridgeRequest, parseStatusRefs, runBridgeOp, type Proposal } from '../_shared/office-bridge-core.ts';

const SECRET = Deno.env.get('OFFICE_BRIDGE_SECRET') || '';
const OFFICE_ID = Deno.env.get('OFFICE_BRIDGE_OFFICE_ID') || '';
const MAX_BODY = 8 * 1024;
const MAX_FILE_BODY = 15 * 1024 * 1024; // propose_file בלבד: עד 10MB אחרי פענוח base64
const BUCKET = 'documents';
const PROPOSAL_TTL_DAYS = 30;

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
    if (raw.length > MAX_FILE_BODY) return reply({ error: 'too_large' }, 413);
    body = JSON.parse(raw);
    if (raw.length > MAX_BODY && (body as { op?: unknown })?.op !== 'propose_file') return reply({ error: 'too_large' }, 413);
  } catch {
    return reply({ error: 'bad_json' }, 400);
  }

  try {
    const request = parseBridgeRequest(body);
    if (request.op === 'proposal_status') {
      const result = await proposalStatus(sb, parseStatusRefs(request));
      await audit(sb, { officeId: OFFICE_ID, actorType: 'webhook', actorId: 'ashwal-office', action: 'office_bridge.proposal_status', after: { count: result.proposals.length } });
      return reply({ ok: true, op: request.op, result });
    }
    const db = await loadOfficeDb(sb, OFFICE_ID);
    if (isProposeOp(request.op)) {
      const proposal = buildProposal(db, request, todayISO());
      // לקוח/תיק חדשים: המשרד מקבל מראש את המזהים שייווצרו באישור (ולקוח כפול, אם נמצא)
      const result = { ...(await saveProposal(sb, proposal)), ...(proposal.created ?? {}) };
      await audit(sb, { officeId: OFFICE_ID, actorType: 'webhook', actorId: 'ashwal-office', action: `office_bridge.${request.op}`, entityType: 'ai_approval', entityId: result.id, after: { duplicate: result.duplicate } });
      return reply({ ok: true, op: request.op, result });
    }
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

type Admin = ReturnType<typeof admin>;

/**
 * שומר הצעה כ-pending ב-ai_approvals. אידמפוטנטי לפי ref: אותה הצעה שנשלחה פעמיים
 * (ניסיון חוזר אחרי תקלת רשת) מחזירה את השורה הקיימת ולא יוצרת כפילות.
 */
async function saveProposal(sb: Admin, pr: Proposal): Promise<{ id: string; status: string; duplicate: boolean }> {
  const existing = await findByRef(sb, pr.ref);
  if (existing) return { id: existing.id, status: existing.status, duplicate: true };

  const payload: Record<string, unknown> = { ...pr.payload };
  let uploaded: string | null = null;
  if (pr.file) {
    // אותו מבנה נתיב כמו Platform.saveFile: התיקייה הראשונה היא המשרד (מדיניות ה-RLS של ה-bucket)
    const key = btoa(unescape(encodeURIComponent(pr.file.name))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    uploaded = `${OFFICE_ID}/documents/${crypto.randomUUID()}-${key}`;
    const bytes = Uint8Array.from(atob(pr.file.base64), (ch) => ch.charCodeAt(0));
    const { error } = await sb.storage.from(BUCKET).upload(uploaded, bytes, { contentType: pr.file.mime, upsert: false });
    if (error) throw new Error(`storage: ${error.message}`);
    payload.filePath = uploaded;
  }

  const { data, error } = await sb.from('ai_approvals').insert({
    office_id: OFFICE_ID,
    source: 'office',
    client_id: pr.clientId,
    matter_id: pr.caseId,
    action_type: pr.actionType,
    action_label: pr.label,
    risk_level: pr.risk,
    proposed_payload: payload,
    reason_required: pr.reason,
    source_refs: [{ type: 'office', ref: pr.ref }],
    status: 'pending',
    expires_at: new Date(Date.now() + PROPOSAL_TTL_DAYS * 86400000).toISOString(),
    // לולאת הלמידה של LexTrack לומדת מהסוכנים שלו. הצעות של "המשרד" לא שייכות לה.
    learned_at: new Date().toISOString(),
  }).select('id, status').single();

  if (error) {
    if (uploaded) await sb.storage.from(BUCKET).remove([uploaded]);
    // מרוץ על אותו ref (האינדקס הייחודי): מחזירים את מה שנשמר
    const again = await findByRef(sb, pr.ref);
    if (again) return { id: again.id, status: again.status, duplicate: true };
    throw new Error(`ai_approvals: ${error.message}`);
  }
  return { id: data.id, status: data.status, duplicate: false };
}

async function findByRef(sb: Admin, ref: string) {
  const { data } = await sb.from('ai_approvals').select('id, status')
    .eq('office_id', OFFICE_ID).eq('source', 'office').eq('proposed_payload->>_ref', ref).maybeSingle();
  return data as { id: string; status: string } | null;
}

/** מה קרה להצעות: ממתינה, בוצעה, נדחתה (עם הסיבה), נכשלה או פגה. */
async function proposalStatus(sb: Admin, refs: string[]) {
  const { data, error } = await sb.from('ai_approvals')
    .select('id, status, action_type, rejection_reason, apply_error, applied_at, requested_at, proposed_payload')
    .eq('office_id', OFFICE_ID).eq('source', 'office').in('proposed_payload->>_ref', refs);
  if (error) throw new Error(`ai_approvals: ${error.message}`);
  const proposals = (data ?? []).map((a) => ({
    ref: (a.proposed_payload as Record<string, unknown>)?._ref ?? null,
    id: a.id, status: a.status, actionType: a.action_type,
    rejectionReason: a.rejection_reason ?? null, applyError: a.apply_error ?? null,
    appliedAt: a.applied_at ?? null, requestedAt: a.requested_at,
  }));
  return { proposals, missing: refs.filter((r) => !proposals.some((p) => p.ref === r)) };
}
