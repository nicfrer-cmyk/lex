// בדיקה מקצה לקצה של office-bridge מול סביבת הבדיקה המקומית (test-env, נתונים סינתטיים).
//
//   OFFICE_BRIDGE_SECRET=<הסוד המקומי> node scripts/check-office-bridge.mjs [url]
//
// ברירת מחדל: http://127.0.0.1:54721/functions/v1/office-bridge. לא להריץ מול הייצור.

const url = process.argv[2] || 'http://127.0.0.1:54721/functions/v1/office-bridge';
const secret = process.env.OFFICE_BRIDGE_SECRET;
if (!secret) { console.error('חסר OFFICE_BRIDGE_SECRET'); process.exit(2); }
if (!/^http:\/\/(127\.0\.0\.1|localhost)[:/]/.test(url)) { console.error('הבדיקה רצה רק מול סביבה מקומית'); process.exit(2); }

let failed = 0;
const call = async (body, { key = secret, method = 'POST' } = {}) => {
  const headers = { 'content-type': 'application/json' };
  if (key !== null) headers['x-bridge-secret'] = key;
  const res = await fetch(url, { method, headers, body: method === 'POST' ? JSON.stringify(body) : undefined });
  let json = null;
  try { json = await res.json(); } catch {}
  return { status: res.status, json };
};
const check = (name, ok, detail = '') => {
  console.log(`${ok ? '✓' : '✗'} ${name}${ok ? '' : `  ← ${detail}`}`);
  if (!ok) failed++;
};

const noKey = await call({ op: 'find_clients', params: { q: 'לאון' } }, { key: null });
check('בלי סוד: 401', noKey.status === 401, JSON.stringify(noKey));
const wrong = await call({ op: 'find_clients', params: { q: 'לאון' } }, { key: 'x'.repeat(64) });
check('סוד שגוי: 401', wrong.status === 401, JSON.stringify(wrong));
const get = await call(null, { method: 'GET' });
check('GET: 405', get.status === 405, JSON.stringify(get));
const badOp = await call({ op: 'save_db', params: {} });
check('פעולת כתיבה לא קיימת: 400', badOp.status === 400, JSON.stringify(badOp));
const office = await call({ op: 'find_clients', office_id: '00000000-0000-4000-a000-000000000002', params: { q: 'לקוח' } });
check('ניסיון לבחור משרד אחר: 400', office.status === 400, JSON.stringify(office));

const leon = await call({ op: 'find_clients', params: { q: 'לאון' } });
check('find_clients: לאון נמצא', leon.status === 200 && leon.json?.result?.clients?.[0]?.name === 'לאון בדיקה', JSON.stringify(leon));
check('find_clients: בלי ת"ז', !JSON.stringify(leon.json).includes('000000018'), 'ת"ז דלפה');

const egged = await call({ op: 'find_cases', params: { q: 'אגד' } });
const eggedCase = egged.json?.result?.cases?.[0];
check('find_cases: תיק אגד של לאון', eggedCase?.id === 'cs-egged' && eggedCase?.client?.name === 'לאון בדיקה', JSON.stringify(egged));

const detail = await call({ op: 'get_case', params: { id: 'cs-egged' } });
check('get_case: משימה פתוחה ומועד עתידי', detail.json?.result?.case?.openTasks?.length >= 1 && detail.json?.result?.case?.upcoming?.length >= 1, JSON.stringify(detail));

const dl = await call({ op: 'list_deadlines', params: { days: 60 } });
check('list_deadlines: יש פריטים, ממוינים', Array.isArray(dl.json?.result?.items) && dl.json.result.items.every((x, i, a) => i === 0 || a[i - 1].date <= x.date), JSON.stringify(dl));

const docs = await call({ op: 'list_docs', params: { caseId: 'cs-egged' } });
check('list_docs: בלי נתיב אחסון', docs.status === 200 && docs.json.result.docs.length === 1 && !JSON.stringify(docs.json).includes('filePath'), JSON.stringify(docs));

const iso1 = await call({ op: 'find_clients', params: { q: 'משרד אחר' } });
const iso2 = await call({ op: 'get_case', params: { id: 'cs-secret' } });
check('בידוד: לא רואים נתונים של משרד אחר', iso1.json?.result?.total === 0 && iso2.json?.result?.case === null, JSON.stringify([iso1, iso2]));

// ---------- עדכונים בהוראת ירין וביטול הצעה (כותב לנתוני הבדיקה) ----------
const run = Date.now().toString(36);
const ref = (k) => `office:e2e:${k}:${run}`;
const inDays = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);
const doNow = async (op, k, params) => {
  const p = await call({ op, params: { ref: ref(k), ...params } });
  if (p.status !== 200) return p;
  return call({ op: 'approve_proposal', params: { ref: ref(k) } });
};

const found = await call({ op: 'find_docs', params: { q: docs.json.result.docs[0].name } });
check('find_docs: מוצא לפי שם, בלי נתיב אחסון', found.status === 200 && found.json.result.docs.length >= 1 && !JSON.stringify(found.json).includes('/documents/'), JSON.stringify(found));
const noFile = await call({ op: 'get_file', params: { docId: 'no-such-doc' } });
check('get_file: מסמך לא קיים נדחה', noFile.status === 400, JSON.stringify(noFile));

const tasks = await call({ op: 'list_tasks', params: { caseId: 'cs-egged' } });
const task = tasks.json?.result?.tasks?.[0];
check('list_tasks: משימה פתוחה עם שם התיק', tasks.status === 200 && !!task?.id && !!task?.caseName, JSON.stringify(tasks));
const due = task?.due === inDays(20) ? inDays(21) : inDays(20);
const moved = await doNow('propose_task_update', 'task', { taskId: task?.id, due });
const tasks2 = await call({ op: 'list_tasks', params: { caseId: 'cs-egged' } });
check('משימה נדחתה ונשמרה', moved.json?.result?.status === 'applied' && tasks2.json?.result?.tasks?.find((t) => t.id === task.id)?.due === due, JSON.stringify(moved));
const doneT = await doNow('propose_task_update', 'done', { taskId: task?.id, done: true });
const back = await doNow('propose_task_update', 'undone', { taskId: task?.id, done: false });
check('משימה סומנה כבוצעה ונפתחה מחדש', doneT.json?.result?.status === 'applied' && back.json?.result?.status === 'applied', JSON.stringify([doneT, back]));

const num = `12345-${run}`;
const upd = await doNow('propose_case_update', 'case', { caseId: 'cs-egged', courtNumber: num });
const after = await call({ op: 'get_case', params: { id: 'cs-egged' } });
check('פרטי תיק: המספר עודכן והשאר נשאר', upd.json?.result?.status === 'applied' && after.json?.result?.case?.courtNumber === num && after.json?.result?.case?.court === detail.json?.result?.case?.court, JSON.stringify([upd, after]));
const badStage = await call({ op: 'propose_case_update', params: { ref: ref('stage'), caseId: 'cs-egged', stage: 'סגור' } });
check('"סגור" הוא לא שלב: 400', badStage.status === 400, JSON.stringify(badStage));
const mail = `leon-${run}@example.test`;
const cli = await doNow('propose_client_update', 'client', { clientId: leon.json?.result?.clients?.[0]?.id, email: mail });
const leon2 = await call({ op: 'find_clients', params: { q: 'לאון' } });
check('מייל של לקוח עודכן', cli.json?.result?.status === 'applied' && leon2.json?.result?.clients?.[0]?.email === mail, JSON.stringify(cli));

await call({ op: 'propose_deadline', params: { ref: ref('dl'), title: 'מועד לביטול', date: inDays(9), caseId: 'cs-egged' } });
const pend = await call({ op: 'list_proposals', params: { caseId: 'cs-egged' } });
check('list_proposals: ההצעה מחכה, עם שם התיק', pend.json?.result?.proposals?.some((x) => x.ref === ref('dl') && x.caseName), JSON.stringify(pend));
const wd = await call({ op: 'withdraw_proposal', params: { ref: ref('dl'), reason: 'בדיקה' } });
const st = await call({ op: 'proposal_status', params: { refs: [ref('dl')] } });
check('withdraw_proposal: נדחתה עם הסיבה', wd.json?.result?.status === 'rejected' && st.json?.result?.proposals?.[0]?.status === 'rejected' && /בהוראת ירין: בדיקה/.test(st.json?.result?.proposals?.[0]?.rejectionReason ?? ''), JSON.stringify([wd, st]));
const late = await call({ op: 'approve_proposal', params: { ref: ref('dl') } });
const evs = await call({ op: 'get_case', params: { id: 'cs-egged' } });
check('הצעה שבוטלה לא ניתנת לביצוע, והמועד לא נוצר', late.status === 400 && !JSON.stringify(evs.json).includes('מועד לביטול'), JSON.stringify(late));
const wdApplied = await call({ op: 'withdraw_proposal', params: { ref: ref('case') } });
check('הצעה שבוצעה לא ניתנת לביטול: 400', wdApplied.status === 400, JSON.stringify(wdApplied));
const pend2 = await call({ op: 'list_proposals', params: { caseId: 'cs-egged' } });
check('ההצעה ירדה מהרשימה', Array.isArray(pend2.json?.result?.proposals) && !pend2.json.result.proposals.some((x) => x.ref === ref('dl')), JSON.stringify(pend2));

console.log(failed ? `\n${failed} בדיקות נכשלו` : '\nכל הבדיקות עברו');
process.exit(failed ? 1 : 0);
