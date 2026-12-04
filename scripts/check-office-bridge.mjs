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

console.log(failed ? `\n${failed} בדיקות נכשלו` : '\nכל הבדיקות עברו');
process.exit(failed ? 1 : 0);
