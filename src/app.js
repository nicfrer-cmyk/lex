
const { Document, Packer, Paragraph, TextRun, Table, TableRow, TableCell,
        AlignmentType, BorderStyle, WidthType, LineRuleType, UnderlineType, LevelFormat,
        Footer, PageNumber } = __req('docx');

// ===== OFFICE INFO =====
// The office's identity as printed on generated documents (letterhead, signature line).
// It used to be one lawyer's details hardcoded here, so every office using the system
// got that lawyer's name, license and phone on its documents. Now each office keeps its
// own profile in db.settings.officeProfile (edited by the owner in Settings), and this
// object is refreshed from it by applyOfficeProfile() after every load.
const OFFICE = { name: '', license: '', address: '', phone: '', email: '', title: '' };

// The original office's details — applied once, automatically, only to the account
// they belong to (matched by its sign-in email), so its documents stay identical.
const LEGACY_OFFICE_PROFILE = {
  lawyerName: 'ירין אשואל', license: '99198', address: 'הכנסת 11/4, חולון',
  phone: '053-678-5147', email: 'nicfrer@gmail.com', firmTitle: 'משרד עורכי דין ירין אשואל',
};

function officeProfile() {
  return (db.settings && db.settings.officeProfile) || {};
}
function applyOfficeProfile() {
  const p = officeProfile();
  OFFICE.name = p.lawyerName || '';
  OFFICE.license = p.license || '';
  OFFICE.address = p.address || '';
  OFFICE.phone = p.phone || '';
  OFFICE.email = p.email || '';
  OFFICE.title = p.firmTitle || (p.lawyerName ? `משרד עורכי דין ${p.lawyerName}` : '');
  const brand = OFFICE.name ? `${OFFICE.name}, עו"ד` : (OFFICE.title || '');
  document.title = brand ? `LexTrack – ${brand}` : 'LexTrack';
  const sub = document.querySelector('.logo-sub');
  if (sub) sub.textContent = brand ? `${brand} | ניהול המשרד` : 'ניהול המשרד';
}
// One-time seeding after load: the original account gets its existing details; any
// other office starts empty and is reminded to fill them in before drafting documents.
async function ensureOfficeProfile() {
  if (!db.settings) db.settings = {};
  if (!db.settings.officeProfile) {
    let email = '';
    try { email = ((await Platform.getUser()) || {}).email || ''; } catch (e) { /* offline — retry next load */ }
    if (email && email.toLowerCase() === LEGACY_OFFICE_PROFILE.email) {
      db.settings.officeProfile = { ...LEGACY_OFFICE_PROFILE };
      saveDB().catch(() => {});
    }
  }
  applyOfficeProfile();
}
// Letterhead line under the title, built only from the fields the office filled in.
function officeContactLine() {
  return [
    OFFICE.address && `רח' ${OFFICE.address}`,
    OFFICE.phone && `טל': ${OFFICE.phone}`,
    OFFICE.email,
    OFFICE.license && `רישיון: ${OFFICE.license}`,
  ].filter(Boolean).join(' | ');
}

// Stage lists per case type — single source of truth (used to be the same 7-value
// collection-pipeline array hardcoded in ~5 places). Cases saved before caseType
// existed have no value for it; every read goes through getCaseStages(), which
// defaults to 'debt', so those cases keep behaving exactly as before with zero migration.
const CASE_STAGES = {
  debt: ['איסוף מסמכים','התראה ראשונה','גישור','כתב תביעה','דיון','הוצאה לפועל','סגור'],
  general: ['פתיחה','בטיפול','ממתין לצד ג\'','דיון','סגור'],
  // Civil litigation, in the order a claim moves through the courts under the 2018
  // Civil Procedure Regulations.
  litigation: ['הכנת כתב טענות','הוגש כתב תביעה','כתב הגנה','קדם משפט','הליכים מקדמיים','גישור / פשרה','הוכחות','סיכומים','פסק דין','ערעור','סגור'],
  // Contracts and agreements, from first draft to the end of the term.
  contract: ['טיוטה','משא ומתן','ממתין לחתימה','נחתם','בתוקף','חידוש / הארכה','הסתיים']
};
const CASE_TYPE_LABELS = { debt: 'גבייה', litigation: 'ליטיגציה אזרחית', contract: 'חוזים והסכמים', general: 'כללי' };
function getCaseStages(c) { return CASE_STAGES[c && c.caseType] || CASE_STAGES.debt; }
// Debt-collection cases are the only ones with a debtor and "collected" money; every
// other type (litigation, contracts, general) talks about a counterparty and a value.
function isDebtCase(c) { return !c || !c.caseType || c.caseType === 'debt'; }
function caseAmountLabel(c) {
  const t = c && c.caseType;
  return t === 'litigation' ? 'סכום התביעה' : t === 'contract' ? 'שווי העסקה' : t === 'general' ? 'סכום / שווי' : 'סכום חוב';
}

// `leads` נוספה עבור מרכז ה-AI (קליטת לידים מוואטסאפ/מייל/שיחות). היא כלולה
// כאן ולא רק ב-loadDB() כי השורה הזו היא מה שמשרד *חדש* מקבל — הבלוק ב-loadDB
// רץ רק כש-Platform.loadDB() החזיר נתונים, ולכן משרד חדש היה נשאר בלי המפתח
// (בדיוק כפי שקורה היום ל-timeEntries ול-counters).
let db = {cases:[], clients:[], tasks:[], events:[], docs:[], payments:[], leads:[], timeEntries:[], trustTransactions:[], settings:{}, efilingBundles:{}, counters:{nextClientNumber:1, caseCounters:{}}};
let currentCaseId = null;
let selectedFile = null;
// In-case docs tab (ct-docs) sort/filter state — read by openCaseDetail() on every
// re-render, set by the controls in that tab; kept as plain globals (not per-case)
// since only one case-detail page is ever open at a time. docsTabCaseId tracks which
// case they currently apply to, so openCaseDetail() can reset them back to defaults
// when switching to a DIFFERENT case (a filter silently hiding documents in a case the
// user never applied it to, with only an easy-to-miss dropdown value as evidence, is
// a real correctness risk in a legal document-tracking tool).
let docsTabSort = 'added';
let docsTabFilterExt = '';
let docsTabCaseId = null;
// E-filing tab: null = showing the list of prepared filings for the open case;
// otherwise the id of the specific filing currently being edited (see efilingTabHtml).
let currentEfilingBundleId = null;
let currentLegalDocType = null;
let casesView = localStorage.getItem('lextrack-view') || 'table';
let currentClientId = null;
// Set by openClientQuickAdd() when "+ לקוח" is clicked from inside the case form —
// lets saveClient()/closeModal() know to return to (and reselect the new client in)
// the case modal instead of the normal clients-grid flow, whether the user saves or
// cancels out of the client modal.
let quickAddClientForCase = false;
// Cached from openSettingsModal() — used by the delete-account confirm dialog to
// show/check against the real office name without a redundant extra fetch.
let _currentOfficeName = '';

// ===== DB =====
async function loadDB() {
  // A reload while a save is still in flight would replace db with the pre-save
  // version and reset the save baseline under it — the user's last change would be
  // silently reverted. Wait for pending saves first.
  await _saveChain;
  const data = await Platform.loadDB();
  if (data) {
    db = data;
    if (!db.payments) db.payments = [];
    if (!db.trustTransactions) db.trustTransactions = [];
    if (!db.timeEntries) db.timeEntries = [];
    // לידים — קולקציה שנוספה עם מרכז ה-AI. blob של משרד קיים נשמר לפניה,
    // ולכן חייבת אתחול הגנתי כמו payments/trustTransactions למעלה.
    if (!db.leads) db.leads = [];
    if (!db.settings) db.settings = {};
    if (!db.efilingBundles) db.efilingBundles = {};
    if (!db.counters) db.counters = { nextClientNumber: 1, caseCounters: {} };
    if (!db.counters.caseCounters) db.counters.caseCounters = {};
    // A blob first created server-side (voice agent / WhatsApp lead) used to carry
    // `counters: {}` — with no nextClientNumber the next client got the number "NaN".
    if (!(Number(db.counters.nextClientNumber) >= 1)) db.counters.nextClientNumber = 1;
    let dirty = false;
    // db.efilingBundles[caseId] used to be a single {items:[...]} object (one filing
    // per case) — now it's a list of named filings, since a real case can need several
    // separate court submissions over its life. Wrap any old-shape entry into a
    // one-item list rather than discarding it, so nothing already prepared is lost.
    Object.keys(db.efilingBundles).forEach(cid => {
      const v = db.efilingBundles[cid];
      if (v && !Array.isArray(v)) {
        db.efilingBundles[cid] = [{
          id: uid(), name: 'הגשה', items: v.items || [],
          createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
          preparedAt: v.preparedAt || null, tocFilePath: v.tocFilePath || null, tocFilename: v.tocFilename || null
        }];
        dirty = true;
      }
    });
    // Migrate legacy C-XXX → plain numbers
    db.clients.forEach(c => {
      if (c.clientNumber && /^C-\d+$/.test(c.clientNumber)) {
        c.clientNumber = String(parseInt(c.clientNumber.replace('C-',''))||'');
        dirty = true;
      }
    });
    // Ensure nextClientNumber is ahead of all existing numbers
    const maxCN = db.clients.map(c=>parseInt(c.clientNumber)||0).reduce((m,n)=>Math.max(m,n),0);
    if (db.counters.nextClientNumber <= maxCN) { db.counters.nextClientNumber = maxCN + 1; dirty = true; }
    // Ensure per-client case counters are ahead of existing sub-numbers
    db.cases.forEach(c => {
      if (c.client && c.caseSubNumber) {
        const parts = c.caseSubNumber.split('/');
        if (parts.length === 2) {
          const cn = parseInt(parts[1])||0;
          if (!db.counters.caseCounters[c.client]) db.counters.caseCounters[c.client] = 1;
          if (db.counters.caseCounters[c.client] <= cn) { db.counters.caseCounters[c.client] = cn + 1; dirty = true; }
        }
      }
    });
    if (dirty) await Platform.saveDB(db);
  }
  await ensureOfficeProfile();
  refreshAll();
}

// Most of the ~60 call sites fire saveDB() without awaiting it, so this function owns
// the user-facing outcome: saves run one at a time (overlapping saves from the same
// tab used to race each other), a failure is shown instead of a silent "saved", and
// closing the tab while a save is in flight asks first.
let _saveChain = Promise.resolve();
let _savesPending = 0;
// A save that is queued but hasn't started yet. Every save uploads the whole current
// db, so further saveDB() calls made while one is waiting just join it — a burst of
// edits (typing in the diary, ticking several tasks) becomes one upload, not one each.
let _queuedSave = null;
function queueSave() {
  if (_queuedSave) return _queuedSave;
  const p = _saveChain.then(() => { _queuedSave = null; return Platform.saveDB(db); });
  _queuedSave = p;
  _saveChain = p.catch(() => {});
  return p;
}
async function saveDB() {
  _savesPending++;
  const run = queueSave();
  const statusEl = document.getElementById('save-status');
  let outcome = null;
  try {
    outcome = await run;
  } catch (e) {
    console.error('saveDB failed:', e);
    if (statusEl) statusEl.textContent = 'השמירה נכשלה ⚠';
    notify('⚠ השמירה נכשלה: ' + (e && e.message ? e.message : String(e)) + ' — השינויים האחרונים לא נשמרו בשרת.');
    throw e;
  } finally {
    _savesPending--;
  }
  if (statusEl) {
    statusEl.textContent = 'נשמר ✓';
    setTimeout(()=>statusEl.textContent='', 2000);
  }
  // Someone else (another lawyer, the voice agent, WhatsApp) wrote meanwhile and their
  // changes were merged into db — show them where it's cheap to re-render.
  if (outcome && outcome.merged && currentPanel === 'dashboard') renderDashboard();
  if (outcome && outcome.renumbered && outcome.renumbered.length) {
    notify('מספר לקוח שונה כי נוצר במקביל לקוח עם אותו מספר: ' +
      outcome.renumbered.map(r => `${r.name} ${r.from}→${r.to}`).join(', '));
  }
  refreshSidebar();
}
window.addEventListener('beforeunload', (e) => {
  if (_savesPending > 0) { e.preventDefault(); e.returnValue = ''; }
});

// Initial load failed (network blip, expired session): the in-memory db is the empty
// default, so the app must not look usable — editing it would mean working on a blank
// office. Platform.saveDB also refuses to save until a load succeeds.
function showLoadFailure(e) {
  console.error('loadDB failed:', e);
  let el = document.getElementById('load-failure-gate');
  if (!el) {
    el = document.createElement('div');
    el.id = 'load-failure-gate';
    el.style.cssText = 'position:fixed;inset:0;z-index:10000;background:rgba(0,0,0,0.6);display:flex;align-items:center;justify-content:center;direction:rtl';
    el.innerHTML = `<div class="card" style="max-width:420px;padding:24px;text-align:center">
      <div style="font-size:18px;font-weight:600;margin-bottom:10px">לא ניתן לטעון את נתוני המשרד</div>
      <div id="load-failure-msg" style="font-size:13px;color:var(--text3);margin-bottom:16px"></div>
      <button class="btn btn-primary" onclick="location.reload()">נסה שוב</button>
    </div>`;
    document.body.appendChild(el);
  }
  const msg = navigator.onLine === false ? 'אין חיבור לאינטרנט. בדוק/י את החיבור ונסה/י שוב.' : 'שגיאה: ' + (e && e.message ? e.message : String(e));
  document.getElementById('load-failure-msg').textContent = msg;
}

function uid() { return Date.now().toString(36)+Math.random().toString(36).substr(2,5); }
// Nearly all UI here is built by assigning innerHTML template literals with user-typed
// fields (case/client/task/note/debtor text, etc.) interpolated directly — with no
// escaping, a case or client named e.g. `<img src=x onerror=alert(1)>` would silently
// execute for every other member of the same office who opens that list. Escapes all
// 5 HTML-significant characters so this is also safe inside `value="${...}"` attributes,
// not just text nodes.
function escapeHtml(s) {
  return String(s==null?'':s)
    .replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;')
    .replace(/"/g,'&quot;').replace(/'/g,'&#39;');
}
// A value passed as a JS string argument inside an onclick="..." attribute. Removing or
// backslash-escaping quotes isn't enough: the browser decodes HTML entities (&#39;)
// before the handler runs, so a file name like `x'),alert(1),('` stayed executable.
// JSON.stringify makes a valid JS literal, escapeHtml protects the attribute boundary.
// Use WITHOUT surrounding quotes: onclick="f(${jsArg(v)})"
function jsArg(v) {
  return escapeHtml(JSON.stringify(String(v == null ? '' : v)));
}
// Values that end up in a class name or are compared as enums (status, stage keys,
// file extensions): anything outside a plain token becomes empty instead of markup.
function safeToken(v) {
  return String(v == null ? '' : v).replace(/[^\w-]/g, '');
}
// A user-chosen colour going into style="": only a hex/rgb(a)/named colour is allowed.
function safeColor(v, fallback) {
  const s = String(v == null ? '' : v).trim();
  return /^(#[0-9a-f]{3,8}|rgba?\([\d\s.,%]+\)|[a-z]+|var\(--[\w-]+\))$/i.test(s) ? s : (fallback || 'transparent');
}
// HTML converted from an uploaded .docx (mammoth does no sanitisation of its own): keeps
// the document's text formatting, drops anything active — scripts, frames, event
// handlers, javascript:/data: links — before it is put into innerHTML for preview.
function sanitizeDocHtml(html) {
  const doc = new DOMParser().parseFromString(`<body>${html || ''}</body>`, 'text/html');
  doc.querySelectorAll('script,style,iframe,object,embed,link,meta,base,form,input,button,textarea,select,svg,math').forEach(n => n.remove());
  doc.querySelectorAll('*').forEach(el => {
    for (const attr of Array.from(el.attributes)) {
      const name = attr.name.toLowerCase();
      const val = attr.value.trim().toLowerCase();
      if (name.startsWith('on') || name === 'style' || name === 'srcset') { el.removeAttribute(attr.name); continue; }
      if (name === 'href' || name === 'src' || name === 'xlink:href' || name === 'action') {
        const okImg = name === 'src' && el.tagName === 'IMG' && /^data:image\/(png|jpe?g|gif|webp|bmp);/.test(val);
        const okLink = name === 'href' && /^(https?:|mailto:|#)/.test(val);
        if (!okImg && !okLink) el.removeAttribute(attr.name);
      }
    }
    if (el.tagName === 'A') { el.setAttribute('target', '_blank'); el.setAttribute('rel', 'noopener noreferrer'); }
  });
  return doc.body.innerHTML;
}
function getNextClientNumber() {
  if (!db.counters) db.counters = { nextClientNumber: 1, caseCounters: {} };
  return String(db.counters.nextClientNumber++);
}
function getNextCaseSubNumber(clientId) {
  const cl = db.clients.find(x => x.id === clientId);
  if (!cl || !cl.clientNumber) return '';
  if (!db.counters) db.counters = { nextClientNumber: 1, caseCounters: {} };
  if (!db.counters.caseCounters) db.counters.caseCounters = {};
  if (!db.counters.caseCounters[clientId]) db.counters.caseCounters[clientId] = 1;
  return cl.clientNumber + '/' + db.counters.caseCounters[clientId]++;
}

// Search boxes re-render a whole list (innerHTML over every case/client/document) —
// on each keystroke that stalls typing on a large office. Waits for a short pause.
const _renderTimers = {};
function debouncedRender(fnName, value) {
  clearTimeout(_renderTimers[fnName]);
  _renderTimers[fnName] = setTimeout(() => { const f = window[fnName] || globalThis[fnName]; if (typeof f === 'function') f(value); }, 180);
}

function refreshAll() {
  refreshSidebar();
  renderDashboard();
}

function refreshSidebar() {
  const urgent = db.cases.filter(c=>c.status==='urgent').length;
  const b = document.getElementById('urgent-badge');
  b.style.display = urgent ? 'inline' : 'none';
  b.textContent = urgent;
  const openTasks = db.tasks.filter(t=>!t.done).length;
  const tb = document.getElementById('tasks-badge');
  tb.style.display = openTasks > 0 ? 'inline' : 'none';
  tb.textContent = openTasks;
  document.getElementById('data-count').textContent = `${db.cases.length} תיקים · ${db.clients.length} לקוחות`;
}

// ===== NAV =====
let currentPanel = 'dashboard';
function nav(id, el) {
  if ((id === 'finance' || id === 'analytics' || id === 'billing') && currentRole === 'secretary') { id = 'dashboard'; el = null; }
  document.querySelectorAll('.panel').forEach(p=>p.classList.remove('active'));
  document.querySelectorAll('.nav-item').forEach(n=>n.classList.remove('active'));
  document.getElementById('panel-'+id).classList.add('active');
  if(el) el.classList.add('active');
  // Keep the mobile bottom-nav's active state in sync regardless of whether nav()
  // was triggered from the sidebar/drawer or from the bottom nav itself.
  document.querySelectorAll('.bottom-nav-item').forEach(n=>n.classList.remove('active'));
  const bn = document.getElementById('bottomnav-'+id);
  if (bn) bn.classList.add('active');
  if (typeof closeMobileDrawer === 'function') closeMobileDrawer();
  currentPanel = id;
  if(id==='dashboard') renderDashboard();
  if(id==='cases') renderCases();
  if(id==='clients') renderClients();
  if(id==='tasks') renderTasks();
  if(id==='calendar') renderCalendar();
  if(id==='finance') renderFinance();
  if(id==='docs') renderDocs();
  if(id==='analytics') renderAnalytics();
  if(id==='templates' && typeof tmRender==='function') tmRender();
  if(id==='billing' && typeof renderBilling==='function') renderBilling();
  if(id==='ai-center' && typeof renderAiCenter==='function') renderAiCenter();
  if(id==='automations' && typeof renderOfficeChecks==='function') renderOfficeChecks();
}

// ===== MOBILE DRAWER (sidebar-as-drawer on small screens) =====
function openMobileDrawer() {
  document.getElementById('sidebar').classList.add('drawer-open');
  document.getElementById('drawer-backdrop').classList.add('open');
}
function closeMobileDrawer() {
  const sb = document.getElementById('sidebar');
  const bd = document.getElementById('drawer-backdrop');
  if (sb) sb.classList.remove('drawer-open');
  if (bd) bd.classList.remove('open');
}

// ===== MODAL =====
function openModal(id) {
  populateSelects();
  document.getElementById(id).classList.add('open');
  if(id==='modal-case') {
    const eid=document.getElementById('case-edit-id').value;
    if(!eid) {
      document.getElementById('case-modal-title').textContent='תיק חדש';
      ['case-name','case-amount','case-number','case-notes','case-court','case-court-number',
       'case-debtor-name','case-debtor-id','case-debtor-address','case-debtor-phone','case-debtor-email',
       'case-debt-desc','case-fee-pct','case-fee-fixed','case-retainer','case-fee-notes'].forEach(f=>{
        const el=document.getElementById(f);if(el)el.value='';
      });
      document.getElementById('case-fee-pct').value='15';
      document.getElementById('case-status').selectedIndex=0;
      // These selects don't get rebuilt like case-client does — without resetting
      // them explicitly, a new case silently inherits fee type/VAT/debtor type/
      // expenses-on from whichever case was last edited in this session.
      document.getElementById('case-debtor-type').selectedIndex=0;
      document.getElementById('case-fee-type').selectedIndex=0;
      document.getElementById('case-fee-vat').selectedIndex=0;
      document.getElementById('case-expenses-type').selectedIndex=0;
      document.getElementById('case-type').selectedIndex=0;
      updateCaseTypeUI();
      updateFeeFields();
    }
  }
  if(id==='modal-client' && !document.getElementById('client-edit-id').value) {
    document.getElementById('client-modal-title').textContent='לקוח חדש';
    ['client-name','client-phone','client-email','client-address','client-idnum','client-contact','client-contact-phone','client-notes'].forEach(f=>document.getElementById(f).value='');
  }
  if(id==='modal-task'){['task-text','task-due','task-notes'].forEach(f=>document.getElementById(f).value='');document.getElementById('task-priority').value='normal';document.getElementById('task-case').value='';}
  if(id==='modal-event'){['event-title','event-date','event-time','event-location','event-notes'].forEach(f=>document.getElementById(f).value='');document.getElementById('event-type').selectedIndex=0;document.getElementById('event-case').value='';}
  if(id==='modal-doc'){['doc-name','doc-notes'].forEach(f=>document.getElementById(f).value='');selectedFile=null;document.getElementById('file-info').style.display='none';document.getElementById('doc-case').value='';}
  if(id==='modal-payment'){['pay-amount','pay-note'].forEach(f=>document.getElementById(f).value='');document.getElementById('pay-date').value=localDateISO(new Date());document.getElementById('pay-case').value='';document.getElementById('pay-type').value='debt';document.getElementById('pay-method').selectedIndex=0;}
}

// Opens the "new client" modal on top of an in-progress case form, without losing
// whatever the user already typed into the case (a plain closeModal('modal-case')
// here would clear case-edit-id and make the case modal reopen in "new case" mode,
// wiping every field). See quickAddClientForCase and saveClient()/closeModal().
function openClientQuickAdd() {
  quickAddClientForCase = true;
  document.getElementById('modal-case').classList.remove('open');
  openModal('modal-client');
}

function closeModal(id) {
  document.getElementById(id).classList.remove('open');
  if(id==='modal-doc-preview' && docPreviewBlobUrl){ URL.revokeObjectURL(docPreviewBlobUrl); docPreviewBlobUrl=null; }
  if(id==='modal-case') document.getElementById('case-edit-id').value='';
  if(id==='modal-client') {
    document.getElementById('client-edit-id').value='';
    // Covers both cancelling out of the quick-add (X button / backdrop click) and
    // the post-save path in saveClient() — either way the case form must reappear.
    if(quickAddClientForCase) {
      quickAddClientForCase=false;
      document.getElementById('modal-case').classList.add('open');
    }
  }
  if(id==='modal-payment') { document.getElementById('pay-edit-id').value=''; document.getElementById('pay-modal-title').textContent='רישום תשלום'; }
  // Dismissing via backdrop click / Escape (routed here, see the listener below)
  // must still resolve the pending Promise — otherwise customConfirm()/
  // customAlert()'s caller would hang forever waiting on a dialog no longer on screen.
  if(id==='modal-confirm' && _confirmResolve) { const r=_confirmResolve; _confirmResolve=null; r(false); }
}

// Routed through closeModal(), not a bare classList.remove('open') — otherwise
// dismissing a modal by clicking its backdrop skips the per-modal cleanup above
// (stale case/client edit-id sticking around for the next "new" open, or the
// quick-add-from-case flow never returning to the case form).
document.querySelectorAll('.modal-overlay').forEach(m=>m.addEventListener('click',function(e){if(e.target===this)closeModal(this.id);}));

// ===== CUSTOM CONFIRM/ALERT (replaces native confirm()/alert(), unstyleable and
// jarring next to the rest of the app) =====
let _confirmResolve = null;
function customConfirm(message, opts){
  opts = opts || {};
  return new Promise(resolve => {
    _confirmResolve = resolve;
    document.getElementById('confirm-title').textContent = opts.title || 'אישור';
    document.getElementById('confirm-message').textContent = message;
    const okBtn = document.getElementById('confirm-ok-btn');
    okBtn.textContent = opts.okText || 'אישור';
    okBtn.className = opts.danger ? 'btn btn-danger' : 'btn btn-primary';
    document.getElementById('confirm-cancel-btn').style.display = '';
    document.getElementById('modal-confirm').classList.add('open');
  });
}
function customAlert(message, title){
  return new Promise(resolve => {
    _confirmResolve = resolve;
    document.getElementById('confirm-title').textContent = title || 'LexTrack';
    document.getElementById('confirm-message').textContent = message;
    const okBtn = document.getElementById('confirm-ok-btn');
    okBtn.textContent = 'הבנתי';
    okBtn.className = 'btn btn-primary';
    document.getElementById('confirm-cancel-btn').style.display = 'none';
    document.getElementById('modal-confirm').classList.add('open');
  });
}
function resolveConfirmModal(result){
  const resolve = _confirmResolve;
  _confirmResolve = null;
  closeModal('modal-confirm');
  if (resolve) resolve(result);
}

// ===== OVERFLOW MENU ("⋮ עוד") =====
function toggleOverflowMenu(btn){
  const menu = btn.nextElementSibling;
  const wasOpen = menu.classList.contains('open');
  closeAllOverflowMenus();
  if(!wasOpen) menu.classList.add('open');
}
function closeAllOverflowMenus(){
  document.querySelectorAll('.overflow-menu.open').forEach(m=>m.classList.remove('open'));
}
// Click-outside-to-close — the button's own onclick already stopped it from
// re-closing itself (see toggleOverflowMenu's own event bubbling up to here after
// already having opened the menu on the same click).
document.addEventListener('click', function(e){
  if(!e.target.closest('.overflow-menu-wrap')) closeAllOverflowMenus();
});

// Delegated so it works for every task-cb rendered anywhere (dashboard, tasks
// screen, case detail) without a listener per element. A div with role="checkbox"
// only gets a11y semantics from the role/aria attributes (see taskCbHtml) — the
// browser doesn't wire up Enter/Space activation for it the way a real
// <input type=checkbox> gets for free, so this does it by hand.
document.addEventListener('keydown', function(e){
  if((e.key===' '||e.key==='Enter') && e.target.matches && e.target.matches('.task-cb[role="checkbox"]')){
    e.preventDefault();
    e.target.click();
  }
});

// ===== CLIENT-SIDE ERROR LOGGING (see client_errors table / fix8.sql) =====
// A lightweight, zero-new-account alternative to a third-party error monitoring
// service — logs to the same Supabase project this app already runs on, so there's
// nothing new to sign up for. Deduped by message text and capped per session so a
// tight error loop can't flood the table.
const _loggedErrorKeys = new Set();
let _clientErrorCount = 0;
function logClientErrorOnce(message, stack) {
  if (_clientErrorCount >= 20) return;
  const key = String(message).slice(0, 200);
  if (_loggedErrorKeys.has(key)) return;
  _loggedErrorKeys.add(key);
  _clientErrorCount++;
  if (typeof Platform !== 'undefined' && Platform.logClientError) {
    Platform.logClientError({ message, stack, url: location.href }).catch(()=>{});
  }
}
window.addEventListener('error', (e) => {
  logClientErrorOnce(e.message, e.error && e.error.stack);
});
window.addEventListener('unhandledrejection', (e) => {
  const reason = e.reason;
  logClientErrorOnce(reason && reason.message ? reason.message : String(reason), reason && reason.stack);
});

function populateSelects() {
  const co='<option value="">בחר לקוח...</option>'+db.clients.map(c=>`<option value="${c.id}">${escapeHtml(c.name)}</option>`).join('');
  const cas='<option value="">ללא תיק</option>'+db.cases.map(c=>`<option value="${c.id}">${escapeHtml(c.name)}</option>`).join('');
  const casReq='<option value="">בחר תיק...</option>'+db.cases.map(c=>`<option value="${c.id}">${escapeHtml(c.name)}</option>`).join('');
  document.getElementById('case-client').innerHTML=co;
  document.getElementById('task-case').innerHTML=cas;
  document.getElementById('event-case').innerHTML=cas;
  document.getElementById('doc-case').innerHTML=cas;
  const bdc=document.getElementById('batch-doc-case');
  if(bdc) bdc.innerHTML=cas;
  document.getElementById('pay-case').innerHTML=casReq;
  const tlc=document.getElementById('tl-case');
  if(tlc) tlc.innerHTML=cas;
  // tasks filter
  const tf=document.getElementById('tasks-filter');
  if(tf) tf.innerHTML='<option value="">כל התיקים</option>'+db.cases.map(c=>`<option value="${c.id}">${escapeHtml(c.name)}</option>`).join('');
}

function switchFormTab(el,id) {
  el.closest('.tabs').querySelectorAll('.tab').forEach(t=>t.classList.remove('active'));
  el.classList.add('active');
  ['ctab-basic','ctab-debtor','ctab-fee'].forEach(t=>{const e=document.getElementById(t);if(e)e.style.display='none';});
  document.getElementById(id).style.display='block';
}

function updateFeeFields() {
  const t=document.getElementById('case-fee-type').value;
  document.getElementById('fee-pct-group').style.display=(t==='percent'||t==='both')?'block':'none';
  document.getElementById('fee-fixed-group').style.display=(t==='fixed'||t==='both'||t==='hourly')?'block':'none';
}

// Rebuilds the stage <select> for the chosen case type and relabels the debtor/
// opposing-party tab — called on #case-type change and whenever the case form is
// (re)opened, so a 'general' case never shows the collection-only stage list or
// a "debtor"-required framing.
function updateCaseTypeUI() {
  const type=document.getElementById('case-type').value||'debt';
  const stages=CASE_STAGES[type]||CASE_STAGES.debt;
  const stageSel=document.getElementById('case-stage');
  const prevValue=stageSel.value;
  stageSel.innerHTML=stages.map(s=>`<option>${s}</option>`).join('');
  stageSel.value=stages.includes(prevValue)?prevValue:stages[0];
  const debtorTabBtn=document.querySelector(`[onclick="switchFormTab(this,'ctab-debtor')"]`);
  const isGeneral=type!=='debt';
  if(debtorTabBtn) debtorTabBtn.textContent=isGeneral?'צד קשור':'פרטי חייב';
  const alertEl=document.getElementById('debtor-tab-alert');
  if(alertEl) alertEl.style.display=isGeneral?'none':'';
  const lblName=document.getElementById('lbl-debtor-name');
  if(lblName) lblName.textContent=isGeneral?'שם הצד שכנגד':'שם החייב *';
  const lblAmount=document.getElementById('lbl-case-amount');
  if(lblAmount) lblAmount.textContent=caseAmountLabel({caseType:type})+' (₪)';
  if (typeof practiceCaseTypeUI === 'function') practiceCaseTypeUI(type);
  const lblType=document.getElementById('lbl-debtor-type');
  if(lblType) lblType.textContent=isGeneral?'סוג צד':'סוג חייב';
  const lblDesc=document.getElementById('lbl-debt-desc');
  if(lblDesc) lblDesc.textContent=isGeneral?'תיאור התיק':'מקור החוב / תיאור קצר';
}

// ===== CASES =====
async function saveCase() {
  const name=document.getElementById('case-name').value.trim();
  if(!name){notify('נא להזין שם תיק');return;}
  const eid=document.getElementById('case-edit-id').value;
  const old = eid ? db.cases.find(c=>c.id===eid) : {};
  const newStatus=document.getElementById('case-status').value;
  // Closing a case with a nonzero trust balance doesn't touch the ledger itself (the
  // history stays intact either way) — it just requires the user to say what happened
  // to the money, so a real balance can't silently vanish from view once the case is
  // no longer in the active list.
  let trustCloseNote = eid ? (old.trustCloseNote||'') : '';
  if (eid && newStatus==='closed' && old.status!=='closed') {
    const trust=caseTrustTotals(eid);
    // balance, not available: money that is reserved (earmarked) is still physically
    // in trust and must be accounted for just the same.
    if (trust.balance !== 0) {
      const proceed=await customConfirm(`קיימת יתרת כספי נאמנות בתיק זה (₪${trust.balance.toLocaleString()}). לסגור את התיק בכל זאת?`,{title:'יתרת כספי נאמנות בתיק'});
      if (!proceed) return;
      const note=prompt('מה נעשה ביתרת כספי הנאמנות? (לדוגמה: הוחזרה ללקוח / מיועדת להוצאה עתידית / הועברה באישור לתיק אחר / התיק נסגר אך הכרטסת נותרת פתוחה)');
      // Cancelling the explanation used to close the case anyway with no note —
      // exactly the "balance silently vanishes" case this check exists to prevent.
      if (note===null || !note.trim()) { notify('התיק לא נסגר — יש לפרט מה נעשה ביתרת כספי הנאמנות.'); return; }
      trustCloseNote=note.trim();
    }
  } else if (newStatus!=='closed') {
    trustCloseNote='';
  }
  // Stamped the moment status becomes 'closed' (kept as-is on a re-save while still
  // closed; cleared if reopened) — used for period-based "cases closed" analytics,
  // which the status flag alone can't answer since it carries no timestamp.
  const closedAt = newStatus==='closed'
    ? (eid && old.status==='closed' ? (old.closedAt||new Date().toISOString()) : new Date().toISOString())
    : null;
  const obj={
    id:eid||uid(), name,
    caseType:document.getElementById('case-type').value||'debt',
    client:document.getElementById('case-client').value,
    amount:parseFloat(document.getElementById('case-amount').value)||0,
    stage:document.getElementById('case-stage').value,
    status:newStatus,
    number:document.getElementById('case-number').value.trim(),
    notes:document.getElementById('case-notes').value.trim(),
    court:document.getElementById('case-court').value.trim(),
    courtNumber:document.getElementById('case-court-number').value.trim(),
    debtorName:document.getElementById('case-debtor-name').value.trim(),
    debtorId:document.getElementById('case-debtor-id').value.trim(),
    debtorAddress:document.getElementById('case-debtor-address').value.trim(),
    debtorPhone:document.getElementById('case-debtor-phone').value.trim(),
    debtorEmail:document.getElementById('case-debtor-email').value.trim(),
    debtorType:document.getElementById('case-debtor-type').value,
    debtDesc:document.getElementById('case-debt-desc').value.trim(),
    feeType:document.getElementById('case-fee-type').value,
    feePct:parseFloat(document.getElementById('case-fee-pct').value)||15,
    feeFixed:parseFloat(document.getElementById('case-fee-fixed').value)||0,
    feeVat:document.getElementById('case-fee-vat').value,
    expensesType:document.getElementById('case-expenses-type').value,
    retainer:parseFloat(document.getElementById('case-retainer').value)||0,
    feeNotes:document.getElementById('case-fee-notes').value.trim(),
    opened:eid?(old.opened||new Date().toLocaleDateString('he-IL')):new Date().toLocaleDateString('he-IL'),
    diary:eid?(old.diary||[]):[],
    legalDocs:eid?(old.legalDocs||{}):{},
    collected:eid?(old.collected||0):0,
    caseSubNumber:eid?(old.caseSubNumber||''):'',
    closedAt,
    trustCloseNote
  };
  // Generate a sub-number on first save, and also if a client gets attached later
  // via edit to a case that started with none — otherwise it silently never gets
  // one at all.
  if(obj.client && !obj.caseSubNumber) obj.caseSubNumber = getNextCaseSubNumber(obj.client);

  if(eid){const i=db.cases.findIndex(c=>c.id===eid);if(i>=0)db.cases[i]=obj;}
  else db.cases.unshift(obj);
  saveDB(); closeModal('modal-case'); notify(eid?'התיק עודכן':'תיק נוצר! ✓');
  if(currentPanel==='cases') renderCases();
  else if(currentPanel==='case-detail') openCaseDetail(obj.id);
  else if(currentPanel==='client-detail') openClientDetail(currentClientId);
  else renderDashboard();
}

// Diary entries are stamped with toLocaleString('he-IL') ("5.7.2026, 14:23:10"),
// while c.opened etc. use toLocaleDateString('he-IL') ("5.7.2026") — splitting the
// whole string on "." used to only handle the date-only shape correctly; for a
// datetime string, the 3rd "."-separated part came out as "2026, 14:23:10", making
// +p[2] === NaN and silently returning null for every case with ANY diary history.
// That broke analyzeCaseload's/getRecommendations' entire "stuck/neglected" (14+/30+
// day) detection for exactly the cases most likely to have diary entries.
function daysSinceHE(dateStr){
  if(!dateStr) return null;
  const datePart=dateStr.split(',')[0];
  const p=datePart.split('.');
  const d=p.length===3?new Date(+p[2],+p[1]-1,+p[0]):new Date(dateStr);
  if(isNaN(d)) return null;
  return Math.floor((Date.now()-d)/86400000);
}
function heToISO(dateStr){
  if(!dateStr) return '';
  const p=dateStr.split('.');
  if(p.length!==3) return dateStr;
  return `${p[2]}-${p[1].padStart(2,'0')}-${p[0].padStart(2,'0')}`;
}
// YYYY-MM-DD using LOCAL date parts. Same issue as localMonthKey below: plain
// `d.toISOString().split('T')[0]` converts to UTC first, so it returns YESTERDAY's
// date for the ~2-3 hours after local midnight in Israel — wrong "today" for
// default form dates, overdue-task checks, and upcoming-event filters.
function localDateISO(d){
  return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;
}
// YYYY-MM using LOCAL date parts — d.toISOString() converts to UTC first, which in
// Israel (UTC+2/+3) shifts local midnight of the 1st into the previous UTC day,
// silently bucketing everything into the wrong month for finance reporting.
function localMonthKey(d){
  return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}`;
}

// Single source of truth for expected fee, covering all 4 fee types + VAT — this
// used to be duplicated inline in 4+ places, and the 'both' case (percent + fixed)
// was wrong everywhere except the AI's getFinancialReport tool (it silently dropped
// the percent portion). Hourly wasn't computed anywhere despite being a selectable
// fee type — it's now (hours logged in timeEntries) × feeFixed-as-hourly-rate.
function calcExpectedFee(c){
  const vatMult = c.feeVat==='yes' ? 1+((officeVatRate ?? 18)/100) : 1;
  let base = 0;
  if (c.feeType==='percent') base = (c.amount||0)*((c.feePct||15)/100);
  else if (c.feeType==='fixed') base = c.feeFixed||0;
  else if (c.feeType==='both') base = (c.feeFixed||0) + (c.amount||0)*((c.feePct||0)/100);
  else if (c.feeType==='hourly') {
    const totalSecs = (db.timeEntries||[]).filter(t=>t.caseId===c.id).reduce((s,t)=>s+(t.duration||0),0);
    base = (totalSecs/3600) * (c.feeFixed||0);
  }
  return base * vatMult;
}
// How much of the expected fee has actually been earned so far. Preserves the
// existing (correct) business rule: a percent-of-collection fee is earned
// PROPORTIONALLY as debt payments come in; a fixed fee is only earned once the debt
// is fully collected (all-or-nothing); hourly is earned as time gets logged,
// independent of collection. 'both' combines the proportional percent piece with
// the all-or-nothing fixed piece. Now also applies VAT, and requires a real
// positive debt amount for the "fully collected" fixed-fee check — previously
// `0 >= 0` made an unset debt amount look fully collected with zero payments.
function calcCollectedFee(c){
  if (c.feeType==='hourly') return calcExpectedFee(c);
  const vatMult = c.feeVat==='yes' ? 1+((officeVatRate ?? 18)/100) : 1;
  const cPay=db.payments.filter(p=>p.caseId===c.id&&p.type==='debt').reduce((s,p)=>s+(p.amount||0),0);
  const debtAmount=c.amount||0;
  const fixedEarned=(debtAmount>0 && cPay>=debtAmount)?(c.feeFixed||0):0;
  let base=0;
  if (c.feeType==='percent') base=cPay*((c.feePct||15)/100);
  else if (c.feeType==='fixed') base=fixedEarned;
  else if (c.feeType==='both') base=fixedEarned+cPay*((c.feePct||0)/100);
  return base*vatMult;
}
// Was a local const duplicated inline (differently, and wrong for 'both'/'hourly')
// in renderFinance — single source of truth now, matching calcExpectedFee/
// calcCollectedFee's existing "don't repeat the 4-fee-type branching" precedent.
function feeTypeLabel(c){
  if(c.feeType==='percent') return `${c.feePct||15}%`;
  if(c.feeType==='fixed') return `₪${(c.feeFixed||0).toLocaleString()}`;
  if(c.feeType==='both') return `${c.feePct||15}% + ₪${(c.feeFixed||0).toLocaleString()}`;
  return 'שעתי';
}
// c.collected is a running total kept in sync by every payment add/edit/delete path
// (saveCase/savePayment/delPayment/the AI agent's addPayment) — correctly maintained
// today, but it's a second source of truth for the same number db.payments already
// holds, one missed update site away from silently diverging (e.g. the AI agent's
// tools all read c.collected while every human-facing screen recomputes fresh from
// db.payments). Computing it live instead removes that risk entirely.
function caseCollectedTotal(c){
  return db.payments.filter(p=>p.caseId===c.id&&p.type==='debt').reduce((s,p)=>s+(p.amount||0),0);
}

// ===== TRUST ACCOUNTING (כספי נאמנות והוצאות) =====
// A separate ledger from db.payments (client fees/retainer/office income) — this
// tracks money the CLIENT deposited in trust to fund case-related disbursements
// (court fees, process-server, etc.), never the firm's own fees. Lives as its own
// db.trustTransactions array, same pattern as db.payments (flat, caseId-linked),
// so no schema/migration is needed — it's just another array in the office's JSON blob.
const TRUST_EXPENSE_CATEGORIES = [
  'אגרת בית משפט','אגרת הוצאה לפועל','אגרת פתיחת תיק','אגרת בקשה','שליחות','מסירה משפטית',
  'איתור מען','איתור חייב','עיקול','רישום עיקול','תפיסת רכב או נכס','גרירה','אחסנה',
  'פרסום','שמאות','חוות דעת מומחה','תרגום','נוטריון','צילום והדפסה','דואר רשום',
  'נסח טאבו','רשם המשכונות','רשם החברות','רשות מקרקעי ישראל','מידע ממאגר','אגרת רשות',
  'עמלת בנק','הוצאה אחרת'
];
const TRUST_TX_LABELS = {
  deposit:'הפקדה', expense:'הוצאה', refund:'החזר ללקוח',
  transfer_out:'העברה לתיק אחר', transfer_in:'העברה מתיק אחר',
  earmark:'שמירה להוצאה עתידית', release:'שחרור סכום שמור'
};
// Only these types actually move the ledger; 'earmark'/'release' don't touch the real
// balance (the money is still physically in trust) — they just track how much of it is
// already spoken for, shown separately as "reserved" so it isn't double-counted as free.
// How one transaction moves the real trust balance — the single rule both the ledger
// table's running "balance after" column and the printed statement use, matching
// caseTrustTotals(). earmark/release only track reserved money, so they move nothing
// (they used to be counted as an expense/deposit there, so the column disagreed with
// the summary card on any case with a reservation).
function trustLedgerDelta(t){
  if(t.status==='reversed'||t.status==='cancelled'||t.status==='draft') return 0;
  if(t.type==='deposit'||t.type==='transfer_in') return t.amount||0;
  if(t.type==='expense'||t.type==='refund'||t.type==='transfer_out') return -(t.amount||0);
  if(t.type==='correction') return t.amount||0;
  return 0;
}

function caseTrustTotals(caseId){
  const all=(db.trustTransactions||[]).filter(t=>t.caseId===caseId);
  const active=t=>t.status!=='reversed'&&t.status!=='cancelled'&&t.status!=='draft';
  const sum=(type)=>all.filter(t=>t.type===type&&active(t)).reduce((s,t)=>s+(t.amount||0),0);
  const deposits=sum('deposit')+sum('transfer_in');
  const expenses=sum('expense');
  const refunds=sum('refund');
  const transfersOut=sum('transfer_out');
  const corrections=all.filter(t=>t.type==='correction'&&active(t)).reduce((s,t)=>s+(t.amount||0),0);
  const balance=deposits-expenses-refunds-transfersOut+corrections;
  const earmarked=sum('earmark')-sum('release');
  return {
    all, deposits, expenses, refunds, transfersOut, corrections,
    balance, reserved:Math.max(0,earmarked), available:balance-Math.max(0,earmarked),
    lastActivity:all.filter(active).map(t=>t.date).sort().slice(-1)[0]||null
  };
}

function toggleCasesView(){
  casesView=casesView==='table'?'board':'table';
  localStorage.setItem('lextrack-view',casesView);
  renderCases(document.getElementById('cases-search').value);
}

function renderCases(filter=''){
  const statusF=document.getElementById('cases-filter-status').value;
  const stageF=document.getElementById('cases-filter-stage').value;
  let cases=db.cases;
  if(filter) cases=cases.filter(c=>
    c.name.includes(filter)||(c.number||'').includes(filter)||
    (c.caseSubNumber||'').includes(filter)||
    (db.clients.find(x=>x.id===c.client)||{name:''}).name.includes(filter)||
    (c.debtorName||'').includes(filter)||(c.debtorId||'').includes(filter)
  );
  if(statusF) cases=cases.filter(c=>c.status===statusF);
  if(stageF) cases=cases.filter(c=>c.stage===stageF);

  const toggleBtn=document.getElementById('cases-view-toggle');
  if(toggleBtn) toggleBtn.textContent=casesView==='board'?'☰ טבלה':'⊞ לוח';

  const tableWrap=document.getElementById('cases-table-wrap');
  const boardWrap=document.getElementById('cases-board-wrap');
  if(casesView==='board'){
    tableWrap.style.display='none';
    boardWrap.style.display='';
    renderCasesBoard(cases);
  } else {
    tableWrap.style.display='';
    boardWrap.style.display='none';
    renderCasesTable(cases);
  }
}

function renderCasesTable(cases){
  const tbody=document.getElementById('cases-tbody');
  const empty=document.getElementById('cases-empty');
  if(!cases.length){tbody.innerHTML='';empty.style.display='block';return;}
  empty.style.display='none';
  const smap={active:'פעיל',urgent:'דחוף',pending:'ממתין',closed:'סגור'};
  const feeLabel=feeTypeLabel;
  tbody.innerHTML=cases.map(c=>{
    const cl=db.clients.find(x=>x.id===c.client);
    const hasAtf=c.legalDocs&&c.legalDocs.atfDraft;
    const hasPoa=c.legalDocs&&c.legalDocs.poaDraft;
    return `<tr onclick="openCaseDetail('${c.id}')">
      <td>
        <div style="display:flex;align-items:center;gap:6px">
          <b style="color:var(--navy)">${escapeHtml(c.name)}</b>
          ${c.caseSubNumber?`<span style="font-size:10px;color:var(--accent-text);background:var(--accent-dim);border-radius:4px;padding:1px 5px;font-weight:700;flex-shrink:0">${escapeHtml(c.caseSubNumber)}</span>`:''}
        </div>
        <span style="font-size:11px;color:var(--text3)">${escapeHtml(c.number||'')} ${c.courtNumber?'| '+escapeHtml(c.courtNumber):''}</span>
      </td>
      <td>
        <div style="color:var(--text2);font-size:12px">${cl?escapeHtml(cl.name):'—'}</div>
        ${c.debtorName?`<div style="font-size:11px;color:var(--text3)">${isDebtCase(c)?'חייב':'צד שכנגד'}: ${escapeHtml(c.debtorName)}</div>`:''}
      </td>
      <td style="color:var(--accent-text);font-weight:600">${c.amount?'₪'+c.amount.toLocaleString():'—'}</td>
      <td style="color:var(--text2);font-size:12px">${escapeHtml(c.stage)}</td>
      <td style="color:var(--text3);font-size:12px">${c.opened||''}</td>
      <td style="font-size:12px;color:var(--warning)">${feeLabel(c)}</td>
      <td>
        <div style="display:flex;align-items:center;gap:4px">
          <span class="badge badge-${safeToken(c.status)}">${escapeHtml(smap[c.status]||c.status)}</span>
          ${hasAtf?'<span title="יש הסכם שכ״ט" style="font-size:10px;color:var(--success)">✓שכ"ט</span>':''}
          ${hasPoa?'<span title="יש ייפוי כוח" style="font-size:10px;color:var(--success)">✓י"כ</span>':''}
        </div>
      </td>
      <td><button class="btn btn-sm" onclick="event.stopPropagation();openCaseDetail('${c.id}')">פתח</button></td>
    </tr>`;
  }).join('');
}

function renderCasesBoard(cases){
  const stages=[...new Set([...CASE_STAGES.debt,...CASE_STAGES.general])];
  const smap={active:'פעיל',urgent:'דחוף',pending:'ממתין',closed:'סגור'};
  const board=document.getElementById('cases-board');
  board.innerHTML=stages.map(stage=>{
    const cols=cases.filter(c=>c.stage===stage);
    const cards=cols.map(c=>{
      const days=daysSinceHE(c.opened);
      return `<div class="kanban-card" onclick="openCaseDetail('${c.id}')">
        <div class="kanban-card-name">
          ${c.caseSubNumber?`<span style="font-size:10px;color:var(--accent-text);font-weight:700;opacity:0.85;margin-left:5px">${escapeHtml(c.caseSubNumber)}</span>`:''}${escapeHtml(c.name)}
        </div>
        ${c.debtorName?`<div class="kanban-card-sub">${escapeHtml(c.debtorName)}</div>`:''}
        <div class="kanban-card-amount">${c.amount?'₪'+c.amount.toLocaleString():'—'}</div>
        <div class="kanban-card-foot">
          <span class="badge badge-${safeToken(c.status)}" style="font-size:10px;padding:2px 7px">${escapeHtml(smap[c.status]||c.status)}</span>
          <span class="kanban-days">${days!==null?days+' ימים':''}</span>
        </div>
      </div>`;
    }).join('');
    return `<div class="kanban-col">
      <div class="kanban-col-hd">
        <span class="kanban-col-title">${stage}</span>
        <span class="kanban-count">${cols.length}</span>
      </div>
      <div class="kanban-body">${cards||`<div style="font-size:12px;color:var(--text3);padding:8px 4px">אין תיקים</div>`}</div>
    </div>`;
  }).join('');
}

// Every mutation inside case-detail (delete a doc/task/event/payment, log time,
// rename a doc, etc.) re-renders the whole panel via openCaseDetail(), which
// always redraws with יומן טיפול as the active tab per its own default markup —
// silently kicking the user back to a different tab after every single action,
// e.g. deleting a document from the מסמכים tab lands back on the diary tab
// instead of staying put. This wraps that refresh to re-select whichever tab
// was actually open beforehand, the same fix already proven for the e-filing
// tab specifically (refreshEfilingTab) — generalized here to every tab/action.
function reopenCaseDetailKeepingTab(caseId) {
  const activeTab = document.querySelector('#panel-case-detail .tabs .tab.active');
  const match = activeTab && activeTab.getAttribute('onclick') ? activeTab.getAttribute('onclick').match(/'(ct-[a-z]+)'/) : null;
  openCaseDetail(caseId);
  if (match) {
    const btn = document.querySelector(`[onclick*="switchTab(this,'${match[1]}')"]`);
    if (btn) switchTab(btn, match[1]);
  }
}

function trustTabHtml(caseId, trust) {
  trust = trust || caseTrustTotals(caseId);
  const caseObj = db.cases.find(x=>x.id===caseId);
  // Running balance shown per row needs chronological (ascending) order to accumulate
  // correctly, but the table itself displays newest-first like every other tab here —
  // compute the cumulative balance in ascending order first, then reverse for display.
  const active=t=>t.status!=='reversed'&&t.status!=='cancelled'&&t.status!=='draft';
  const chrono=trust.all.slice().sort((a,b)=>(a.date||'')<(b.date||'')?-1:(a.date||'')>(b.date||'')?1:0);
  let running=0;
  const withBalance=chrono.map(t=>{
    running += trustLedgerDelta(t);
    return {t,balanceAfter:running};
  });
  const rows=withBalance.slice().reverse();
  const canReverse = currentRole!=='secretary';
  const rowHtml=({t,balanceAfter})=>{
    const isIn = t.type==='deposit'||t.type==='transfer_in'||t.type==='release';
    const reversed = t.status==='reversed';
    const statusLabel = {draft:'טיוטה',pending:'ממתין לאישור',paid:'שולם',cancelled:'בוטל',reversed:'הופך'}[t.status]||'';
    return `<tr style="${reversed?'opacity:0.5;text-decoration:line-through':''}">
      <td style="font-size:12px;color:var(--text3)">${escapeHtml(t.date||'')}</td>
      <td style="font-size:12px">${escapeHtml(TRUST_TX_LABELS[t.type]||t.type)}</td>
      <td style="font-size:12px">${escapeHtml(t.category||t.source||'')}</td>
      <td style="font-size:12px;max-width:200px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${escapeHtml(t.description||'')}">${escapeHtml(t.description||'')}${t.payee?' · '+escapeHtml(t.payee):''}</td>
      <td style="font-size:12px;font-weight:600;color:${isIn?'var(--success)':'var(--danger)'}">${isIn?'+':'-'}₪${(t.amount||0).toLocaleString()}</td>
      <td style="font-size:12px;color:var(--text2)">₪${balanceAfter.toLocaleString()}</td>
      <td style="font-size:11px;color:var(--text3)">${t.reference?escapeHtml(t.reference):''}</td>
      <td style="font-size:11px;color:var(--text3)">${statusLabel}</td>
      <td>
        <div style="display:flex;gap:4px">
          ${t.receiptFilePath?`<button class="btn btn-sm" title="פתח קבלה" onclick="Platform.openFile(${jsArg(t.receiptFilePath)},${jsArg(t.receiptFilename||'receipt')})">🧾</button>`:''}
          ${!reversed&&t.status!=='cancelled'&&canReverse?`<button class="btn btn-sm" style="color:var(--danger)" title="בטל תנועה" onclick="reverseTrustTransaction('${caseId}','${t.id}')">↩</button>`:''}
        </div>
      </td>
    </tr>`;
  };
  return `
    <div style="display:flex;flex-wrap:wrap;gap:8px;margin-bottom:12px">
      <button class="btn btn-sm btn-primary" onclick="openTrustDeposit('${caseId}')">+ הפקדה</button>
      <button class="btn btn-sm" onclick="openTrustExpense('${caseId}')">+ הוצאה</button>
      ${trust.all.length?`<button class="btn btn-sm" onclick="exportTrustLedger('${caseId}')">📋 העתק כרטסת</button>`:''}
    </div>
    <div class="stats-grid" style="grid-template-columns:repeat(4,1fr);margin-bottom:14px">
      <div class="stat"><div class="stat-label">יתרה זמינה</div><div class="stat-value" style="color:${trust.available<0?'var(--danger)':'var(--success)'};font-size:18px">₪${trust.available.toLocaleString()}</div></div>
      <div class="stat"><div class="stat-label">סה"כ הופקד</div><div class="stat-value" style="font-size:16px">₪${trust.deposits.toLocaleString()}</div></div>
      <div class="stat"><div class="stat-label">סה"כ שולם</div><div class="stat-value" style="font-size:16px">₪${trust.expenses.toLocaleString()}</div></div>
      <div class="stat"><div class="stat-label">שמור להוצאה עתידית</div><div class="stat-value" style="font-size:16px">₪${trust.reserved.toLocaleString()}</div></div>
    </div>
    ${trust.available<0?'<div class="alert alert-warning">⚠ היתרה הזמינה שלילית — יש הוצאות שחורגות מהכספים שהופקדו בנאמנות.</div>':''}
    ${caseObj&&caseObj.status==='closed'&&caseObj.trustCloseNote?`<div class="alert alert-info">📌 התיק נסגר עם יתרת נאמנות — מה נעשה: ${escapeHtml(caseObj.trustCloseNote)}</div>`:''}
    ${trust.all.length?`<div style="overflow-x:auto"><table class="data-table">
      <thead><tr><th>תאריך</th><th>סוג</th><th>קטגוריה/מקור</th><th>תיאור</th><th>סכום</th><th>יתרה</th><th>אסמכתא</th><th>סטטוס</th><th></th></tr></thead>
      <tbody>${rows.map(rowHtml).join('')}</tbody>
    </table></div>`:'<div class="empty" style="padding:16px">אין עדיין תנועות בכספי הנאמנות של תיק זה</div>'}
  `;
}

function openCaseDetail(id) {
  currentCaseId=id;
  const c=db.cases.find(x=>x.id===id);
  if(!c) return;
  // Any full re-render below rebuilds the diary textarea/button from scratch (wiping
  // whatever the user had typed and resetting the button back to "הוסף") — so a
  // pending edit can never actually be resumed past this point regardless of cause,
  // and leaving diaryEditIndex/diaryEditCaseId set past it is exactly what let an
  // in-progress edit for a DIFFERENT case silently overwrite the wrong entry.
  diaryEditIndex=null; diaryEditCaseId=null;
  // Docs-tab sort/filter are global (not per-case) by design so they persist across a
  // same-case re-render (e.g. after adding a doc) — but must not silently carry over
  // and hide documents when switching to a DIFFERENT case with no visible indicator.
  if(docsTabCaseId!==id){ docsTabSort='added'; docsTabFilterExt=''; docsTabCaseId=id; }
  const cl=db.clients.find(x=>x.id===c.client);
  const caseTasks=db.tasks.filter(t=>t.caseId===id);
  const caseEfBundleCount=efilingBundlesFor(id).length;
  const allCaseDocs=db.docs.filter(d=>d.caseId===id); // unfiltered — the e-filing tab's "existing documents" source list must not be affected by the (unrelated) docs-tab sort/filter below
  let caseDocs=db.docs.filter(d=>d.caseId===id);
  if(docsTabFilterExt) caseDocs=caseDocs.filter(d=>d.ext===docsTabFilterExt);
  if(docsTabSort==='opened') caseDocs=caseDocs.slice().sort((a,b)=>(b.lastOpenedAt||'').localeCompare(a.lastOpenedAt||''));
  else if(docsTabSort==='type') caseDocs=caseDocs.slice().sort((a,b)=>(a.ext||'').localeCompare(b.ext||''));
  // else 'added': db.docs is always unshift()ed on save, so filtering alone already
  // preserves newest-first order — no explicit sort needed.
  const caseEvents=db.events.filter(e=>e.caseId===id);
  const casePayments=db.payments.filter(p=>p.caseId===id);
  const caseTime=(db.timeEntries||[]).filter(t=>t.caseId===id);
  const caseTimeSecs=caseTime.reduce((s,t)=>s+(t.duration||0),0);
  const smap={active:'פעיל',urgent:'דחוף',pending:'ממתין',closed:'סגור'};
  const stages=getCaseStages(c);
  const stageIdx=stages.indexOf(c.stage);
  const pct=Math.round(((stageIdx+1)/stages.length)*100);
  const totalCollected=casePayments.filter(p=>p.type==='debt').reduce((s,p)=>s+p.amount,0);
  const expectedFee=Math.round(calcExpectedFee(c));
  const caseTrust=caseTrustTotals(id);

  document.getElementById('case-detail-body').innerHTML=`
    <div style="display:flex;align-items:flex-start;justify-content:space-between;margin-bottom:16px">
      <div>
        <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap">
          <h2 style="font-size:20px;font-weight:700;color:var(--navy)">${escapeHtml(c.name)}</h2>
          ${c.caseSubNumber?`<span style="font-size:13px;color:var(--accent-text);background:var(--accent-dim);border:1px solid rgba(37,99,235,0.3);border-radius:6px;padding:2px 9px;font-weight:700">${escapeHtml(c.caseSubNumber)}</span>`:''}
        </div>
        <div style="font-size:12px;color:var(--text3);margin-top:4px">
          ${c.number?'#'+escapeHtml(c.number)+' · ':''}נפתח ${escapeHtml(c.opened||'')}
          ${c.courtNumber?' · ביהמ"ש: '+escapeHtml(c.courtNumber):''}
          ${c.court?' | '+escapeHtml(c.court):''}
        </div>
      </div>
      <div style="display:flex;flex-direction:column;align-items:flex-end;gap:8px">
        <span class="badge badge-${safeToken(c.status)}" style="font-size:13px;padding:4px 12px">${smap[c.status]}</span>
        <div style="display:flex;align-items:center;gap:8px">
          ${caseTimeSecs>0?`<span style="font-size:12px;color:var(--text3)">⏱ ${Math.floor(caseTimeSecs/3600)}:${String(Math.floor((caseTimeSecs%3600)/60)).padStart(2,'0')} שעות</span>`:''}
          <button id="case-timer-btn" class="btn btn-sm ${timerRunning&&timerCaseId===id?'btn-danger':timerRunning?'':'btn-success'}" onclick="toggleCaseTimer('${id}')">${timerRunning&&timerCaseId===id?'⏹ עצור · '+formatDuration(timerSeconds):timerRunning?'▶ טיימר פועל לתיק אחר':'▶ הפעל טיימר'}</button>
        </div>
      </div>
    </div>

    <!-- Stats row -->
    <div class="stats-grid" style="margin-bottom:16px">
      <div class="stat"><div class="stat-label">${caseAmountLabel(c)}</div><div class="stat-value" style="color:var(--accent-text);font-size:20px">${c.amount?'₪'+c.amount.toLocaleString():'—'}</div></div>
      <div class="stat"><div class="stat-label">${isDebtCase(c)?'גבוי בפועל':'התקבל בפועל'}</div><div class="stat-value" style="color:var(--success);font-size:20px">₪${totalCollected.toLocaleString()}</div></div>
      <div class="stat"><div class="stat-label">שכ"ט צפוי</div><div class="stat-value" style="color:var(--warning);font-size:18px">₪${expectedFee.toLocaleString()}</div></div>
      <div class="stat"><div class="stat-label">שלב</div><div style="font-size:14px;font-weight:600;color:var(--navy);margin-top:4px">${escapeHtml(c.stage)}</div>
        <div class="stage-bar">${stages.map((s,i)=>`<div class="stage-step ${i<stageIdx?'done':i===stageIdx?'current':''}"></div>`).join('')}</div>
      </div>
    </div>

    ${typeof practiceCaseSection === 'function' ? practiceCaseSection(c) : ''}

    <!-- Debtor + Client info -->
    <div class="two-col" style="margin-bottom:0">
      ${c.debtorName?`<div class="debtor-card">
        <div style="font-size:11px;color:var(--text3);text-transform:uppercase;letter-spacing:0.06em;margin-bottom:8px">${isDebtCase(c)?'פרטי חייב':'הצד שכנגד'}</div>
        <div style="font-weight:600;color:var(--navy);margin-bottom:4px">${escapeHtml(c.debtorName)} ${c.debtorId?'('+escapeHtml(c.debtorId)+')':''}</div>
        ${c.debtorAddress?`<div style="font-size:12px;color:var(--text2)">📍 ${escapeHtml(c.debtorAddress)}</div>`:''}
        ${c.debtorPhone?`<div style="font-size:12px;color:var(--text2)">📞 ${escapeHtml(c.debtorPhone)}</div>`:''}
        ${c.debtorEmail?`<div style="font-size:12px;color:var(--text2)">✉ ${escapeHtml(c.debtorEmail)}</div>`:''}
        ${c.debtDesc?`<div style="font-size:11px;color:var(--text3);margin-top:6px">${escapeHtml(c.debtDesc)}</div>`:''}
      </div>`:'<div></div>'}
      ${cl?`<div class="debtor-card" style="border-right-color:var(--success)">
        <div style="font-size:11px;color:var(--text3);text-transform:uppercase;letter-spacing:0.06em;margin-bottom:8px">פרטי לקוח</div>
        <div style="font-weight:600;color:var(--navy);margin-bottom:4px">${escapeHtml(cl.name)}</div>
        ${cl.phone?`<div style="font-size:12px;color:var(--text2)">📞 ${escapeHtml(cl.phone)}</div>`:''}
        ${cl.email?`<div style="font-size:12px;color:var(--text2)">✉ ${escapeHtml(cl.email)}</div>`:''}
        ${cl.address?`<div style="font-size:12px;color:var(--text2)">📍 ${escapeHtml(cl.address)}</div>`:''}
      </div>`:'<div></div>'}
    </div>

    ${(c.feeVat==='yes'||c.expensesType||c.retainer||c.feeNotes)?`<div class="card" style="padding:12px 14px">
      <div class="card-title" style="margin-bottom:8px">פרטי שכר טרחה נוספים</div>
      <div style="display:flex;flex-wrap:wrap;gap:14px;font-size:12px;color:var(--text2)">
        ${c.feeVat==='yes'?`<span>מע"מ: כולל (+${officeVatRate}%)</span>`:''}
        ${c.expensesType?`<span>הוצאות: ${c.expensesType==='client'?'על חשבון הלקוח':c.expensesType==='office'?'על חשבון המשרד':'לא רלוונטי'}</span>`:''}
        ${c.retainer?`<span>מקדמה/ריטיינר: ₪${c.retainer.toLocaleString()}</span>`:''}
      </div>
      ${c.feeNotes?`<div style="font-size:12px;color:var(--text3);margin-top:8px">${escapeHtml(c.feeNotes)}</div>`:''}
    </div>`:''}

    ${c.notes?`<div class="card"><div class="card-title">הערות</div><div style="font-size:13px;color:var(--text2);line-height:1.7">${escapeHtml(c.notes)}</div></div>`:''}

    <!-- פעולות AI בכרטיס התיק (מפרט מרכז ה-AI, סעיף 6.2).
         נקודת הזרקה אחת ל-ai-center.js, במקום לפזר כפתורים בתוך הפונקציה
         הענקית הזו. הבדיקה typeof מונעת שבירה אם הקובץ לא נטען מסיבה כלשהי. -->
    ${typeof AiMatterActions==='function'?AiMatterActions(id):''}

    <!-- Tabs -->
    <div class="card">
      <div class="tabs">
        <div class="tab active" onclick="switchTab(this,'ct-diary')">יומן טיפול</div>
        <div class="tab" onclick="switchTab(this,'ct-tasks')">משימות (${caseTasks.length})</div>
        <div class="tab" onclick="switchTab(this,'ct-docs')">מסמכים (${caseDocs.length})</div>
        <div class="tab" onclick="switchTab(this,'ct-payments')">תשלומים (${casePayments.length})</div>
        <div class="tab" onclick="switchTab(this,'ct-events')">דיונים (${caseEvents.length})</div>
        <div class="tab" onclick="switchTab(this,'ct-time')">שעות (${caseTime.length})</div>
        <div class="tab" onclick="switchTab(this,'ct-efiling')">הגשה לנט המשפט${caseEfBundleCount?' ('+caseEfBundleCount+')':''}</div>
        <div class="tab" onclick="switchTab(this,'ct-trust')">כספי נאמנות והוצאות${caseTrust.all.length?' (₪'+caseTrust.available.toLocaleString()+')':''}</div>
      </div>

      <!-- Tasks -->
      <div id="ct-tasks" style="display:none">
        <button class="btn btn-sm" style="margin-bottom:10px" onclick="addTaskForCase('${id}')">+ משימה</button>
        ${caseTasks.length?caseTasks.map(t=>`<div class="task-item">
          ${taskCbHtml(t,true)}
          <div class="prio-dot prio-${t.priority||'normal'}"></div>
          <div style="flex:1"><div class="task-text ${t.done?'done':''}">${escapeHtml(t.text)}</div>${t.notes?`<div style="font-size:11px;color:var(--text3)">${escapeHtml(t.notes)}</div>`:''}</div>
          <div class="task-meta ${t.priority==='urgent'&&!t.done?'urgent':''}">${t.due||''}</div>
          <button class="btn btn-sm" style="color:var(--danger);border:none;padding:2px 6px;font-size:12px" onclick="delTask('${t.id}',true)">✕</button>
        </div>`).join(''):'<div class="empty" style="padding:16px">אין משימות</div>'}
      </div>

      <!-- Events -->
      <div id="ct-events" style="display:none">
        <button class="btn btn-sm" style="margin-bottom:10px" onclick="addEventForCase('${id}')">+ דיון</button>
        ${caseEvents.length?caseEvents.sort((a,b)=>a.date>b.date?1:-1).map(e=>`<div class="task-item">
          <div style="width:40px;height:40px;border-radius:8px;background:var(--accent-dim);display:flex;flex-direction:column;align-items:center;justify-content:center;flex-shrink:0">
            <div style="font-size:13px;font-weight:700;color:var(--accent-text)">${(e.date||'').split('-')[2]||''}</div>
            <div style="font-size:9px;color:var(--text3)">${monthHE((e.date||'').split('-')[1])}</div>
          </div>
          <div style="flex:1"><div style="font-weight:500;color:var(--navy)">${escapeHtml(e.title)}</div><div style="font-size:11px;color:var(--text3)">${escapeHtml(e.type||'')} ${e.location?'| '+escapeHtml(e.location):''} ${e.time?'| '+escapeHtml(e.time):''}</div>${e.notes?`<div style="font-size:11px;color:var(--text3)">${escapeHtml(e.notes)}</div>`:''}</div>
          <button class="btn btn-sm" style="color:var(--danger);border:none;padding:2px 6px" onclick="delEvent('${e.id}',true)">✕</button>
        </div>`).join(''):'<div class="empty" style="padding:16px">אין דיונים</div>'}
      </div>

      <!-- Docs -->
      <div id="ct-docs" style="display:none">
        <div style="display:flex;gap:8px;margin-bottom:10px;flex-wrap:wrap;align-items:center">
          <button class="btn btn-sm" onclick="addDocForCase('${id}')">+ מסמך</button>
          <button class="btn btn-sm" onclick="openBatchUpload('${id}')">📎 העלאה מרובה</button>
          <button class="btn btn-sm btn-primary" onclick="openRequestGenModal('${id}')">✍ הכן בקשה</button>
          <select class="form-input btn filter-select" style="font-size:12px" onchange="docsTabSort=this.value;openCaseDetail('${id}')">
            <option value="added" ${docsTabSort==='added'?'selected':''}>מיון: נוסף לאחרונה</option>
            <option value="opened" ${docsTabSort==='opened'?'selected':''}>מיון: נפתח לאחרונה</option>
            <option value="type" ${docsTabSort==='type'?'selected':''}>מיון: סוג קובץ</option>
          </select>
          <select class="form-input btn filter-select" style="font-size:12px" onchange="docsTabFilterExt=this.value;openCaseDetail('${id}')">
            <option value="">כל הסוגים</option>
            <option value="pdf" ${docsTabFilterExt==='pdf'?'selected':''}>PDF</option>
            <option value="doc" ${docsTabFilterExt==='doc'?'selected':''}>Word</option>
            <option value="xls" ${docsTabFilterExt==='xls'?'selected':''}>Excel</option>
            <option value="img" ${docsTabFilterExt==='img'?'selected':''}>תמונה</option>
          </select>
        </div>
        ${caseDocs.length?caseDocs.map(d=>docItemHtml(d,{inDetail:true})).join(''):'<div class="empty" style="padding:16px">אין מסמכים</div>'}
      </div>

      <!-- Payments -->
      <div id="ct-payments" style="display:none">
        <button class="btn btn-sm" style="margin-bottom:10px" onclick="addPaymentForCase('${id}')">+ תשלום</button>
        ${casePayments.length?casePayments.map(p=>`<div class="fin-row">
          <div><div style="font-weight:500;color:var(--navy)">₪${p.amount.toLocaleString()}</div><div style="font-size:11px;color:var(--text3)">${p.type==='debt'?'גבייה':p.type==='retainer'?'מקדמה':'הוצאה'} | ${escapeHtml(p.method||'')}</div></div>
          <div style="display:flex;align-items:center;gap:6px">
            <div style="text-align:left"><div style="font-size:12px;color:var(--text2)">${p.date||''}</div><div style="font-size:11px;color:var(--text3)">${escapeHtml(p.note||'')}</div></div>
            <button class="btn btn-sm" onclick="editPayment('${p.id}')">✏</button>
            <button class="btn btn-sm" style="color:var(--danger);border:none;padding:2px 6px" onclick="delPayment('${p.id}')">✕</button>
          </div>
        </div>`).join(''):'<div class="empty" style="padding:16px">אין תשלומים</div>'}
        ${casePayments.length?`<div class="fin-row" style="margin-top:8px"><b style="color:var(--text2)">סה"כ גבוי</b><b style="color:var(--success)">₪${casePayments.filter(p=>p.type==='debt').reduce((s,p)=>s+p.amount,0).toLocaleString()}</b></div>`:''}
      </div>

      <!-- Diary -->
      <div id="ct-diary">
        <div style="display:flex;gap:8px;margin-bottom:12px">
          <textarea class="form-input" id="diary-input" placeholder="רשום פעולה, שיחה, הערה, התפתחות..." style="flex:1;min-height:60px"></textarea>
          <button class="btn btn-primary btn-sm" onclick="addDiary('${id}')">הוסף</button>
        </div>
        ${(c.diary||[]).map((e,idx)=>({e,idx})).reverse().map(({e,idx})=>`<div style="background:var(--bg3);border-radius:var(--radius);padding:12px;margin-bottom:8px;border-right:2px solid var(--border2)">
          <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:8px;margin-bottom:4px">
            <div style="font-size:11px;color:var(--text3)">${escapeHtml(e.date)}</div>
            <div style="display:flex;gap:4px;flex-shrink:0">
              <button class="btn btn-sm" style="padding:1px 6px;font-size:11px" onclick="editDiary('${id}',${idx})">✏</button>
              <button class="btn btn-sm" style="padding:1px 6px;font-size:11px;color:var(--danger);border:none" onclick="delDiary('${id}',${idx})">✕</button>
            </div>
          </div>
          <div style="font-size:13px;color:var(--text2);line-height:1.6;white-space:pre-wrap">${escapeHtml(e.text)}</div>
        </div>`).join('') || '<div class="empty" style="padding:16px">אין רישומים</div>'}
      </div>

      <!-- Time Entries -->
      <div id="ct-time" style="display:none">
        <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:12px">
          <div style="font-size:13px;color:var(--accent-text);font-weight:600">⏱ סה"כ: ${Math.floor(caseTimeSecs/3600)}:${String(Math.floor((caseTimeSecs%3600)/60)).padStart(2,'0')} שעות</div>
          <button class="btn btn-sm btn-primary" onclick="openManualTime('${id}')">+ הוסף ידנית</button>
        </div>
        ${caseTime.length?caseTime.map(t=>`<div class="fin-row">
          <div>
            <div style="font-weight:500;color:var(--navy)">${escapeHtml(t.description||'—')}</div>
            <div style="font-size:11px;color:var(--text3)">${formatDuration(t.duration)} | ${escapeHtml(t.date||'')}</div>
          </div>
          <button class="btn btn-sm" style="color:var(--danger);border:none;padding:2px 6px" onclick="delTimeEntry('${t.id}')">✕</button>
        </div>`).join(''):'<div class="empty" style="padding:12px 0">אין רשומות שעות</div>'}
      </div>

      <!-- E-filing (נט המשפט) -->
      <div id="ct-efiling" style="display:none">${efilingTabHtml(id, allCaseDocs)}</div>

      <!-- Trust accounting (כספי נאמנות והוצאות) -->
      <div id="ct-trust" style="display:none">${trustTabHtml(id, caseTrust)}</div>
    </div>
  `;
  document.querySelectorAll('.panel').forEach(p=>p.classList.remove('active'));
  document.querySelectorAll('.nav-item').forEach(n=>n.classList.remove('active'));
  document.getElementById('panel-case-detail').classList.add('active');
  document.querySelectorAll('.nav-item')[1].classList.add('active');
  currentPanel='case-detail';
}

function monthHE(m){const a=['','ינו','פבר','מרץ','אפר','מאי','יוני','יולי','אוג','ספט','אוק','נוב','דצמ'];return a[+m]||'';}

// Editing reuses the same textarea/button rather than a separate form — diaryEditIndex
// tracks which entry (by index into the underlying, non-reversed c.diary array) is being
// edited, if any, and diaryEditCaseId which case it belongs to. Both are reset on every
// openCaseDetail() render (which always redraws the button back to its default "הוסף"
// state) so the two can never drift apart — without diaryEditCaseId, editing an entry in
// case A and then, WITHOUT saving, navigating straight to case B and adding a new note
// there would silently overwrite whatever entry happened to sit at that same index in
// case B's diary instead of adding a new one.
let diaryEditIndex = null;
let diaryEditCaseId = null;
function addDiary(caseId) {
  const text=document.getElementById('diary-input').value.trim();
  if(!text) return;
  const c=db.cases.find(x=>x.id===caseId);
  if(!c.diary) c.diary=[];
  if(diaryEditCaseId===caseId && diaryEditIndex!==null && c.diary[diaryEditIndex]) c.diary[diaryEditIndex].text=text;
  else c.diary.push({text, date:new Date().toLocaleString('he-IL')});
  diaryEditIndex=null; diaryEditCaseId=null;
  saveDB(); openCaseDetail(caseId);
}

function editDiary(caseId, idx) {
  const c=db.cases.find(x=>x.id===caseId);
  if(!c || !c.diary || !c.diary[idx]) return;
  diaryEditIndex=idx;
  diaryEditCaseId=caseId;
  const input=document.getElementById('diary-input');
  input.value=c.diary[idx].text;
  input.focus();
  const btn=document.querySelector(`[onclick="addDiary('${caseId}')"]`);
  if(btn) btn.textContent='עדכן רישום';
}

async function delDiary(caseId, idx) {
  if(!await customConfirm('למחוק רישום זה מיומן הטיפול?', {danger:true, okText:'מחק', title:'מחיקת רישום'})) return;
  const c=db.cases.find(x=>x.id===caseId);
  if(!c || !c.diary) return;
  c.diary.splice(idx,1);
  // Keep a still-pending edit pointed at the right entry if a LOWER-index one was just
  // removed — otherwise the in-progress edit (already loaded into the textarea) would
  // save onto whichever entry shifted into its old index instead of the one intended.
  if(diaryEditCaseId===caseId && diaryEditIndex!==null){
    if(diaryEditIndex===idx){ diaryEditIndex=null; diaryEditCaseId=null; }
    else if(idx<diaryEditIndex) diaryEditIndex--;
  }
  saveDB(); openCaseDetail(caseId);
}

// ===== E-FILING (הגשה לנט המשפט) =====
// Modeled directly on how עודכנית (a comparable Israeli practice-management tool)
// structures this, per the owner's explicit request: a case can have several
// SEPARATE named filings prepared over its life (db.efilingBundles[caseId] is a
// LIST, not one bundle) — "+ הכן מסמך חדש" starts one, opens the same two-pane
// workspace as before (existing case docs on one side, the filing being built on
// the other), and finishing offers three distinct actions: שמור (save the draft as
// itself), שמור למסמכי התיק (commit — generates numbered cover pages + TOC and adds
// them to the case's regular documents), and הורד PDF (a print-ready view, no local
// download of the working files). Attachment numbering is still never stored — it's
// always the item's 1-based position among role==='nispach' items, so reordering
// can never desync numbers from what's displayed.
// currentEfilingBundleId is declared with docsTabSort etc. near the top of the file.

function efilingOpenFile(p, ext, name) { previewRawFile(p, ext, name); }

function efilingBundlesFor(caseId) {
  if (!db.efilingBundles) db.efilingBundles = {};
  if (!Array.isArray(db.efilingBundles[caseId])) db.efilingBundles[caseId] = [];
  return db.efilingBundles[caseId];
}
function findEfilingBundle(caseId, bundleId) {
  return efilingBundlesFor(caseId).find(b => b.id === bundleId) || null;
}

// openCaseDetail() always redraws with the diary tab active (item 5's default) — a
// plain re-render after every workspace action would silently kick the user back to
// a different tab on every single click while building a filing. Re-selects the
// e-filing tab right after so repeated actions (pulling in several docs, reordering)
// stay in place.
function refreshEfilingTab(caseId) {
  openCaseDetail(caseId);
  const tabBtn = document.querySelector('[onclick*="ct-efiling"]');
  if (tabBtn) switchTab(tabBtn, 'ct-efiling');
}

function startNewEfiling(caseId) {
  const name = prompt('שם ההגשה/הבקשה (לדוגמה: בקשה לעיכוב הליכים):');
  if (name === null) return;
  const bundle = {
    id: uid(), name: name.trim() || 'הגשה ללא שם', items: [],
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    preparedAt: null, tocFilePath: null, tocFilename: null
  };
  efilingBundlesFor(caseId).push(bundle);
  saveDB();
  currentEfilingBundleId = bundle.id;
  refreshEfilingTab(caseId);
}

function openEfilingEditor(caseId, bundleId) {
  currentEfilingBundleId = bundleId;
  refreshEfilingTab(caseId);
}

function closeEfilingEditor(caseId) {
  currentEfilingBundleId = null;
  refreshEfilingTab(caseId);
}

function renameEfilingBundle(caseId, bundleId, name) {
  const b = findEfilingBundle(caseId, bundleId);
  if (!b) return;
  b.name = (name || '').trim() || b.name;
  b.updatedAt = new Date().toISOString();
  saveDB();
}

async function deleteEfilingBundle(caseId, bundleId) {
  if (!await customConfirm('למחוק הגשה זו? הקבצים המקוריים שכבר שויכו לתיק (אם נשמרו למסמכים) לא יימחקו.', { danger: true, okText: 'מחק הגשה', title: 'מחיקת הגשה' })) return;
  db.efilingBundles[caseId] = efilingBundlesFor(caseId).filter(b => b.id !== bundleId);
  saveDB();
  if (currentEfilingBundleId === bundleId) currentEfilingBundleId = null;
  refreshEfilingTab(caseId);
}

async function addEfilingFile(caseId, bundleId) {
  const result = await Platform.pickFile();
  if (!result) return;
  let filePath;
  try { filePath = await Platform.saveFile({ buffer: result.buffer, filename: result.filename }); }
  catch (e) { notify('שגיאה: ' + e.message); return; }
  const bundle = findEfilingBundle(caseId, bundleId);
  if (!bundle) return;
  const hasMain = bundle.items.some(i => i.role === 'main');
  bundle.items.push({
    id: uid(), role: hasMain ? 'nispach' : 'main',
    filePath, origName: result.filename, ext: getExt(result.filename),
    title: result.filename.replace(/\.[^.]+$/, '')
  });
  bundle.updatedAt = new Date().toISOString();
  saveDB();
  if (currentPanel === 'case-detail') refreshEfilingTab(caseId);
}

// Pulls a document already sitting in the case's own docs list into the filing being
// built, instead of requiring it be picked from the computer again — points at the
// SAME Storage object (no re-upload), matching how duplicateDoc() shares files by
// reference elsewhere in this codebase.
function addExistingDocToEfiling(caseId, bundleId, docId) {
  const d = db.docs.find(x => x.id === docId);
  if (!d || !d.filePath) return;
  const bundle = findEfilingBundle(caseId, bundleId);
  if (!bundle) return;
  if (bundle.items.some(i => i.filePath === d.filePath)) { notify('המסמך כבר נמצא בהגשה זו'); return; }
  const hasMain = bundle.items.some(i => i.role === 'main');
  bundle.items.push({
    id: uid(), role: hasMain ? 'nispach' : 'main',
    filePath: d.filePath, origName: d.origName || d.name, ext: d.ext,
    title: (d.origName || d.name || '').replace(/\.[^.]+$/, '') || d.name
  });
  bundle.updatedAt = new Date().toISOString();
  saveDB();
  if (currentPanel === 'case-detail') refreshEfilingTab(currentCaseId);
}

function setEfilingRole(caseId, bundleId, itemId, role) {
  const bundle = findEfilingBundle(caseId, bundleId);
  if (!bundle) return;
  const it = bundle.items.find(x => x.id === itemId);
  if (!it) return;
  it.role = role;
  bundle.updatedAt = new Date().toISOString();
  saveDB();
  if (currentPanel === 'case-detail') refreshEfilingTab(caseId);
}

function moveEfilingItem(caseId, bundleId, itemId, dir) {
  const bundle = findEfilingBundle(caseId, bundleId);
  if (!bundle) return;
  const i = bundle.items.findIndex(x => x.id === itemId);
  const j = i + dir;
  if (i < 0 || j < 0 || j >= bundle.items.length) return;
  [bundle.items[i], bundle.items[j]] = [bundle.items[j], bundle.items[i]];
  bundle.updatedAt = new Date().toISOString();
  saveDB();
  if (currentPanel === 'case-detail') refreshEfilingTab(caseId);
}

async function deleteEfilingItem(caseId, bundleId, itemId) {
  if (!await customConfirm('להסיר קובץ זה מההגשה?', { danger: true, okText: 'הסר', title: 'הסרת קובץ' })) return;
  const bundle = findEfilingBundle(caseId, bundleId);
  if (!bundle) return;
  bundle.items = bundle.items.filter(x => x.id !== itemId);
  bundle.updatedAt = new Date().toISOString();
  saveDB();
  if (currentPanel === 'case-detail') refreshEfilingTab(caseId);
}

// This is a work surface, not a compact list — the whole point is quick access to
// every action (reorder, role, open, remove) without a menu in the way, per the
// owner's explicit ask.
function efilingItemsHtml(caseId, bundleId, items) {
  if (!items.length) return '<div class="empty" style="padding:16px">עדיין לא נוספו קבצים — הוסף מהמחשב או ממסמכים קיימים בתיק מהצד</div>';
  let nCount = 0;
  return items.map((it, i) => {
    const isMain = it.role === 'main';
    if (!isMain) nCount++;
    const badge = isMain ? 'ראשי' : ('#' + nCount);
    const title = it.title || it.origName || '';
    return `<div class="doc-item" style="min-width:0">
      <div style="width:38px;height:38px;border-radius:8px;display:flex;align-items:center;justify-content:center;font-size:12px;font-weight:700;flex-shrink:0;background:${isMain ? 'var(--accent-dim)' : 'var(--bg4)'};color:${isMain ? 'var(--accent2)' : 'var(--text2)'}">${badge}</div>
      <div class="doc-icon ${it.ext || 'doc'}">${(it.ext || '').toUpperCase()}</div>
      <div style="flex:1;min-width:0">
        <div style="font-size:13px;font-weight:500;color:var(--navy);overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${escapeHtml(title)}">${escapeHtml(title)}</div>
        <div style="font-size:11px;color:var(--text3)">${isMain ? 'מסמך ראשי' : 'נספח ' + nCount}</div>
      </div>
      <div style="display:flex;gap:3px;flex-shrink:0">
        <button class="btn btn-sm" title="${isMain ? 'סמן כנספח' : 'סמן כמסמך ראשי'}" onclick="setEfilingRole('${caseId}','${bundleId}','${it.id}','${isMain ? 'nispach' : 'main'}')">🔀</button>
        <button class="btn btn-sm" title="הזז למעלה" onclick="moveEfilingItem('${caseId}','${bundleId}','${it.id}',-1)" ${i === 0 ? 'disabled' : ''}>↑</button>
        <button class="btn btn-sm" title="הזז למטה" onclick="moveEfilingItem('${caseId}','${bundleId}','${it.id}',1)" ${i === items.length - 1 ? 'disabled' : ''}>↓</button>
        ${it.filePath ? `<button class="btn btn-sm" title="פתח" onclick="efilingOpenFile(${jsArg((it.filePath || '').replace(/\\/g, '/'))},${jsArg(it.ext || '')},${jsArg(it.origName || it.title || '')})">👁</button>` : ''}
        <button class="btn btn-sm" title="הסר" style="color:var(--danger)" onclick="deleteEfilingItem('${caseId}','${bundleId}','${it.id}')">✕</button>
      </div>
    </div>`;
  }).join('');
}

// Source panel: documents already uploaded to this case (excluding e-filing's own
// previously-generated covers/TOC, and anything already pulled into this filing) —
// one click adds a reference to the SAME Storage file, no re-upload.
function efilingSourceDocsHtml(caseId, bundleId, allDocs, bundleItems) {
  const usedPaths = new Set(bundleItems.map(i => i.filePath));
  const available = allDocs.filter(d => d.cat !== 'הגשה לנט המשפט' && !usedPaths.has(d.filePath));
  if (!available.length) return '<div class="empty" style="padding:16px">אין מסמכים זמינים בתיק להוספה</div>';
  return available.map(d => `<div class="doc-item" style="min-width:0">
    <div class="doc-icon ${d.ext || 'doc'}">${(d.ext || '').toUpperCase()}</div>
    <div style="flex:1;min-width:0">
      <div style="font-size:13px;font-weight:500;color:var(--navy);overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${escapeHtml(d.name||'')}">${escapeHtml(d.name||'')}</div>
      <div style="font-size:11px;color:var(--text3)">${d.date || ''}</div>
    </div>
    <button class="btn btn-sm btn-primary" onclick="addExistingDocToEfiling('${caseId}','${bundleId}','${d.id}')">+ הוסף</button>
  </div>`).join('');
}

// Top-level render for the whole tab: list of prepared filings, or the editor for
// whichever one is currently open. Called from openCaseDetail().
function efilingTabHtml(caseId, allCaseDocs) {
  const bundles = efilingBundlesFor(caseId);
  const editing = currentEfilingBundleId ? findEfilingBundle(caseId, currentEfilingBundleId) : null;

  if (!editing) {
    const rows = bundles.slice().reverse().map(b => `
      <div class="doc-item" style="cursor:pointer;min-width:0" onclick="openEfilingEditor('${caseId}','${b.id}')">
        <div class="doc-icon doc">📑</div>
        <div style="flex:1;min-width:0">
          <div style="font-size:13px;font-weight:500;color:var(--navy);overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${escapeHtml(b.name||'')}</div>
          <div style="font-size:11px;color:var(--text3)">${b.items.length} מסמכים ${b.preparedAt ? '· נשמר למסמכי התיק ב-' + new Date(b.preparedAt).toLocaleDateString('he-IL') : '· טיוטה, טרם נשמר למסמכי התיק'}</div>
        </div>
        <button class="btn btn-sm" style="color:var(--danger)" onclick="event.stopPropagation();deleteEfilingBundle('${caseId}','${b.id}')">🗑</button>
      </div>`).join('');
    return `
      <div class="alert alert-info">כל הגשה/בקשה לבית המשפט היא רשימה נפרדת של מסמך ראשי + נספחים ממוספרים — אפשר להכין כמה הגשות שונות לאותו תיק (לדוגמה: כתב תביעה, ואחר כך בקשה נפרדת לעיכוב הליכים).</div>
      <button class="btn btn-primary" style="margin-bottom:12px" onclick="startNewEfiling('${caseId}')">+ הכן מסמך חדש</button>
      ${bundles.length ? `<div style="display:flex;flex-direction:column;gap:6px">${rows}</div>` : '<div class="empty" style="padding:16px">עדיין לא הוכנו הגשות לתיק זה</div>'}
    `;
  }

  return `
    <div style="display:flex;align-items:center;gap:8px;margin-bottom:10px">
      <button class="btn btn-sm" onclick="closeEfilingEditor('${caseId}')">→ חזרה לרשימת ההגשות</button>
      <input class="form-input" style="flex:1;font-weight:600" value="${escapeHtml(editing.name||'')}" onchange="renameEfilingBundle('${caseId}','${editing.id}',this.value)" placeholder="שם ההגשה">
    </div>
    <div class="alert alert-info">סמן כל מסמך כ"מסמך ראשי" או כ"נספח" וסדר את הנספחים לפי הסדר הרצוי. כל נספח נשאר קובץ נפרד (לא מאוחדים לקובץ אחד), כנדרש להגשה בנט המשפט.</div>
    <div class="two-col" style="align-items:start">
      <div class="card" style="margin-bottom:0;min-width:0">
        <div class="card-title" style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px">
          <span>משטח עבודה${editing.items.length ? ' (' + editing.items.length + ')' : ''}</span>
          <button class="btn btn-sm btn-primary" onclick="addEfilingFile('${caseId}','${editing.id}')">+ קובץ חדש מהמחשב</button>
        </div>
        <div style="display:flex;flex-direction:column;gap:6px;min-width:0">${efilingItemsHtml(caseId, editing.id, editing.items)}</div>
      </div>
      <div class="card" style="margin-bottom:0;min-width:0">
        <div class="card-title">מסמכים קיימים בתיק</div>
        <div style="display:flex;flex-direction:column;gap:6px;min-width:0">${efilingSourceDocsHtml(caseId, editing.id, allCaseDocs, editing.items)}</div>
      </div>
    </div>
    <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-top:14px;font-size:13px;color:var(--text2)">
      <label style="display:flex;align-items:center;gap:6px;cursor:pointer">
        <input type="checkbox" id="ef-pagenum-enable" onchange="document.getElementById('ef-pagenum-start-wrap').style.display=this.checked?'inline-flex':'none'">
        הוסף מספרי עמודים בתחתית העמוד (למסמך ה-PDF המורד)
      </label>
      <span id="ef-pagenum-start-wrap" style="display:none;align-items:center;gap:6px">
        התחל ממספר עמוד
        <input type="number" id="ef-pagenum-start" value="1" min="1" class="form-input" style="width:70px">
      </span>
    </div>
    <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:10px">
      <button class="btn btn-primary" onclick="saveEfilingDraft('${caseId}','${editing.id}')">💾 שמור</button>
      <button class="btn" onclick="commitEfilingToDocuments('${caseId}','${editing.id}')">📥 שמור למסמכי התיק</button>
      <button class="btn" onclick="downloadEfilingPDF('${caseId}','${editing.id}')">⬇ הורד PDF למחשב</button>
    </div>
    <div id="efiling-status-msg" style="margin-top:10px">${editing.preparedAt ? `<div class="alert alert-info">נשמר למסמכי התיק לאחרונה: ${new Date(editing.preparedAt).toLocaleString('he-IL')}${editing.tocFilePath ? ' · כולל תוכן עניינים' : ''}</div>` : ''}</div>
  `;
}

function saveEfilingDraft(caseId, bundleId) {
  const bundle = findEfilingBundle(caseId, bundleId);
  if (!bundle) return;
  bundle.updatedAt = new Date().toISOString();
  saveDB();
  notify('ההגשה נשמרה ✓');
}

// Format constants per the Courts Administrator's directive on document form/structure
// (הודעה בדבר הוראת מנהל בתי המשפט בדבר צורת מסמך ומבנהו): A4, 2.5cm margins, David
// font, 1.5 line spacing, 12pt body / 14pt titles / 36pt cover-page title, continuous
// page numbers. MARGIN matches the existing 2.5cm constant already used in
// draftDocument() (app.js, AI tool handlers) — kept in sync rather than reusing
// generateReport's unrelated 2cm constant.
const EFILING_MARGIN = 1418;
const EFILING_FNT = { name: 'David', cs: 'David' };
const EFILING_LANG = { value: 'he-IL', eastAsia: 'he-IL', bidi: 'he-IL' };
function efP(text, opts = {}) {
  return new Paragraph({
    bidirectional: true,
    alignment: opts.center ? AlignmentType.CENTER : AlignmentType.RIGHT,
    spacing: { line: 360, lineRule: LineRuleType.AUTO, after: opts.after !== undefined ? opts.after : 200 },
    children: [new TextRun({ text: String(text || ''), bold: !!opts.bold, size: opts.size || 24, font: EFILING_FNT, language: EFILING_LANG, color: '000000' })]
  });
}
function efSection(children) {
  return {
    properties: { page: { size: { width: 11906, height: 16838 }, margin: { top: EFILING_MARGIN, right: EFILING_MARGIN, bottom: EFILING_MARGIN, left: EFILING_MARGIN } }, rtl: true },
    footers: { default: new Footer({ children: [new Paragraph({ alignment: AlignmentType.CENTER, children: [new TextRun({ children: [PageNumber.CURRENT], font: EFILING_FNT, size: 20 })] })] }) },
    children
  };
}
function efilingSetStatus(html) {
  const el = document.getElementById('efiling-status-msg');
  if (el) el.innerHTML = html;
}

// "שמור למסמכי התיק" — was previously the ONLY action ("הכן להגשה"), and its
// validation (needs ≥1 main + ≥1 attachment) only ever showed a ~3-second toast,
// easy to miss entirely if you weren't looking right at it — which is almost
// certainly why it could look like clicking the button "did nothing." Validation
// failures now also render as a persistent inline message that stays on screen.
let efilingActionBusy = false;
async function commitEfilingToDocuments(caseId, bundleId) {
  if (efilingActionBusy) return;
  const bundle = findEfilingBundle(caseId, bundleId);
  if (!bundle) return;
  const caseObj = db.cases.find(x => x.id === caseId);
  if (!caseObj) return;
  if (!bundle.items.length) { efilingSetStatus('<div class="alert alert-warning">⚠ אין עדיין קבצים בהגשה — הוסף לפחות מסמך ראשי אחד ונספח אחד.</div>'); return; }
  const mainItems = bundle.items.filter(i => i.role === 'main');
  const attachments = bundle.items.filter(i => i.role === 'nispach');
  if (!mainItems.length) { efilingSetStatus('<div class="alert alert-warning">⚠ יש לסמן מסמך ראשי אחד לפחות (כפתור 🔀 ליד אחד המסמכים).</div>'); return; }
  if (!attachments.length) { efilingSetStatus('<div class="alert alert-warning">⚠ יש להוסיף נספח אחד לפחות (כפתור 🔀 ליד אחד המסמכים).</div>'); return; }
  efilingActionBusy = true;
  efilingSetStatus('<div class="alert alert-info">שומר למסמכי התיק...</div>');
  // Re-committing (e.g. after adding one more attachment) previously left every
  // earlier run's cover/TOC docx files sitting in the docs list alongside the new,
  // correct ones — indistinguishable from each other, with real risk of the wrong
  // cover page getting e-filed. Drop THIS filing's previously-generated set (tagged
  // by bundleId) before building the new one — other filings' generated docs for the
  // same case are untouched. The underlying Storage objects are simply orphaned,
  // matching how this codebase already treats Storage as append-only elsewhere.
  db.docs = db.docs.filter(d => !(d.caseId === caseId && d.efilingBundleId === bundleId));
  try {
    for (let i = 0; i < attachments.length; i++) {
      const item = attachments[i];
      const number = i + 1;
      // A separate numbered cover page per attachment — never merged into the
      // attachment's own file, matching the Israel Bar Association's guidance that
      // e-filed attachments must stay separate files, not one combined PDF.
      const coverDoc = new Document({ sections: [efSection([
        efP(caseObj.name, { size: 28, bold: true, after: 400 }),
        efP(`נספח ${number}`, { center: true, bold: true, size: 72, after: 200 }),
        efP(item.title || item.origName || '', { center: true, size: 28, after: 0 }),
      ])] });
      const coverBuf = await Packer.toBuffer(coverDoc);
      const coverFilename = `נספח ${number} - שער.docx`;
      const coverPath = await Platform.saveFile({ buffer: Array.from(coverBuf), filename: coverFilename });
      item.coverFilePath = coverPath;
      item.coverFilename = coverFilename;
      db.docs.unshift({ id: uid(), name: coverFilename, cat: 'הגשה לנט המשפט', caseId, efilingBundleId: bundleId, notes: '', date: new Date().toLocaleDateString('he-IL'), ext: 'doc', filePath: coverPath, origName: coverFilename });
    }
    // Table of contents is only required once a submission has more than 5
    // attachments, per the directive.
    let tocFilePath = null, tocFilename = null;
    if (attachments.length > 5) {
      const tocDoc = new Document({ sections: [efSection([
        efP('תוכן עניינים', { center: true, bold: true, size: 72, after: 400 }),
        efP(caseObj.name, { center: true, size: 28, after: 400 }),
        ...attachments.map((a, i) => efP(`${i + 1}. ${a.title || a.origName || ''}`, { size: 24, after: 160 })),
      ])] });
      const tocBuf = await Packer.toBuffer(tocDoc);
      tocFilename = `תוכן עניינים - ${caseObj.name}.docx`;
      tocFilePath = await Platform.saveFile({ buffer: Array.from(tocBuf), filename: tocFilename });
      db.docs.unshift({ id: uid(), name: tocFilename, cat: 'הגשה לנט המשפט', caseId, efilingBundleId: bundleId, notes: '', date: new Date().toLocaleDateString('he-IL'), ext: 'doc', filePath: tocFilePath, origName: tocFilename });
    }
    bundle.tocFilePath = tocFilePath;
    bundle.tocFilename = tocFilename;
    bundle.preparedAt = new Date().toISOString();
    saveDB();
    notify(`נשמר למסמכי התיק! ${attachments.length} נספחים${tocFilePath ? ' + תוכן עניינים' : ''} ✓`);
    if (currentPanel === 'case-detail') refreshEfilingTab(caseId);
  } catch (e) {
    efilingSetStatus(`<div class="alert alert-warning">שגיאה בשמירה למסמכי התיק: ${e.message}</div>`);
  } finally {
    efilingActionBusy = false;
  }
}

function efilingEscapeHtml(s) { return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }

// ---- "הורד PDF למחשב" ----
// Builds an actual .pdf file (via pdf-lib, vendor/pdf-lib.min.js) — not a print
// dialog — containing ONE continuous document: main pleading, then a table of
// contents of the attachments, then per attachment a numbered cover (חוצץ) page
// immediately followed by that attachment's own real content. Matches the shape
// of a real bundle produced by other Israeli practice-management tools (a sample
// of one was used as the spec). This is a courtesy "read/keep a copy" document
// only: commitEfilingToDocuments() above is what actually satisfies נט המשפט's
// own upload rules, which require every attachment to stay a separate file —
// this download intentionally does the opposite, merging everything into one file.
//
// Every source document contributes real, countable pages, which is what makes
// the TOC's page numbers exact rather than estimated:
//  - PDF attachments: pages are copied directly from the source PDF (pdf-lib
//    copyPages) — lossless, vector-quality, and the count comes straight from
//    the file itself.
//  - Images: embedded as one page each (embedPng/embedJpg; gif/webp/bmp are
//    re-encoded to PNG via a canvas round-trip first, since pdf-lib only embeds
//    PNG/JPEG natively).
//  - Everything this feature generates itself (cover pages, the TOC, and a
//    .docx's content, which mammoth turns into flowing HTML with no page concept
//    at all) is rasterized into page images via the browser's own HTML/CSS
//    engine — wrapping the HTML in an SVG <foreignObject> and drawing that onto
//    a canvas — rather than adding a whole separate "HTML to canvas" dependency
//    for a handful of self-contained pages (no external stylesheets/resources,
//    since every image involved is already inlined as a data: URI by this point).
//    A .docx is paginated first by measuring real rendered height against the
//    same content box and greedily packing whole top-level nodes per page — a
//    node taller than a full page on its own (e.g. a huge table) is left
//    overflowing that one page rather than split further, the one accepted
//    imprecision.
const EF2_PT = { pageW: 595.28, pageH: 841.89, margin: 70.87 }; // A4 in PDF points, 25mm margin
const EF2_CONTENT_W_PT = EF2_PT.pageW - EF2_PT.margin * 2;
const EF2_CONTENT_H_PT = EF2_PT.pageH - EF2_PT.margin * 2;
// Oversampling factor for the HTML→image rasterization path, in raster-px per PDF
// point — keeps generated text crisp once placed onto the true point-sized page.
// Any font-size/spacing written into that HTML must be expressed via ef2Px() (a
// "points" value converted through this same factor), or text ends up illegibly
// tiny relative to the oversized raster box it's actually laid out in.
// Capped at 2.0 (not higher) on purpose: html2canvas was confirmed, via an actual
// Chromium screenshot, to silently DUPLICATE rendered content once the output
// canvas height crosses somewhere around 1700–1900px (reproduced consistently,
// independent of how the size was specified — raw element size or html2canvas's
// own `scale` option, and independent of viewport size or DOM complexity — so this
// reads as a real html2canvas limit around tall canvases, not a misuse on our end).
// 2.0 keeps the tallest page (a full A4 content box) at ~1400px, a safe margin
// under that boundary, while still rendering sharp enough to read comfortably.
const EF2_RASTER_SCALE = 2.0;
const EF2_HTML_PX_W = Math.round(EF2_CONTENT_W_PT * EF2_RASTER_SCALE);
const EF2_HTML_PX_H = Math.round(EF2_CONTENT_H_PT * EF2_RASTER_SCALE);
function ef2Px(pt) { return Math.round(pt * EF2_RASTER_SCALE); }
function ef2RealImageExt(filename) { return /\.(jpe?g|png|gif|webp|bmp)$/i.test(filename || ''); }

function ef2DataUrlToBytes(dataUrl) {
  const base64 = dataUrl.split(',')[1];
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

// Rasterizes a self-contained HTML fragment into a PNG data URL at an exact pixel
// size, via html2canvas — a real DOM renderer (handles tables/RTL/flex layout
// correctly), not a hand-rolled trick. An SVG <foreignObject>-based approach was
// tried first specifically to avoid this dependency, but it silently DUPLICATED
// content whenever the HTML contained a <table> (confirmed via an actual
// Chromium screenshot) — not an acceptable risk on a legal document.
async function ef2HtmlToPng(bodyHtml, pxW, pxH) {
  const container = document.createElement('div');
  container.style.cssText = `position:fixed;left:-99999px;top:0;width:${pxW}px;height:${pxH}px;box-sizing:border-box;background:#fff;direction:rtl;font-family:'David','Times New Roman',serif;color:#000;overflow:hidden`;
  container.innerHTML = bodyHtml;
  document.body.appendChild(container);
  try {
    const canvas = await window.html2canvas(container, { width: pxW, height: pxH, backgroundColor: '#ffffff', scale: 1, logging: false });
    return canvas.toDataURL('image/png');
  } finally {
    document.body.removeChild(container);
  }
}

// Greedy pagination for a .docx's mammoth-rendered HTML: appends its top-level
// nodes one at a time into an offscreen box sized to EXACTLY the same pixel
// dimensions later used to rasterize each resulting page (so wrapping decisions
// made here match what actually gets drawn), and whenever the next node would
// push scrollHeight past the page budget, that node starts a fresh page instead.
async function ef2PaginateDocxHtml(buffer) {
  const result = await window.mammoth.convertToHtml({ arrayBuffer: new Uint8Array(buffer).buffer });
  const measure = document.createElement('div');
  measure.style.cssText = `position:fixed;left:-99999px;top:0;width:${EF2_HTML_PX_W}px;font-family:David,'Times New Roman',serif;font-size:${ef2Px(12)}px;line-height:1.5;direction:rtl;text-align:right`;
  document.body.appendChild(measure);
  measure.innerHTML = sanitizeDocHtml(result.value) || '<p><i>מסמך ריק</i></p>';
  const nodes = Array.from(measure.childNodes);
  measure.innerHTML = '';
  let current = document.createElement('div');
  measure.appendChild(current);
  const pageChunks = [];
  for (const node of nodes) {
    current.appendChild(node);
    if (current.scrollHeight > EF2_HTML_PX_H && current.childNodes.length > 1) {
      const overflowing = current.removeChild(current.lastChild);
      pageChunks.push(current.innerHTML);
      current = document.createElement('div');
      measure.appendChild(current);
      current.appendChild(overflowing);
    }
  }
  if (current.childNodes.length) pageChunks.push(current.innerHTML);
  document.body.removeChild(measure);
  return pageChunks.map(html => `<div style="font-family:David,'Times New Roman',serif;font-size:${ef2Px(12)}px;line-height:1.5;direction:rtl;text-align:right;width:100%;height:100%;overflow:hidden">${html}</div>`);
}

function ef2FallbackHtml(title, message) {
  return `<div style="text-align:center;padding-top:30%">
    <div style="font-size:${ef2Px(14)}px;font-weight:bold;margin-bottom:${ef2Px(12)}px">${efilingEscapeHtml(message)}</div>
    <div style="font-size:${ef2Px(12)}px">${efilingEscapeHtml(title)}</div>
    <div style="font-size:${ef2Px(10)}px;color:#666;margin-top:${ef2Px(12)}px">הקובץ המקורי עדיין קיים במסמכי התיק</div>
  </div>`;
}

// pdf-lib only embeds PNG/JPEG directly — gif/webp/bmp are re-encoded to PNG via
// a normal <img>/canvas round-trip first (the browser can decode any format it
// natively supports; pdf-lib just can't ingest most of them itself).
async function ef2EmbedImageForPdf(outDoc, buffer, filename) {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  if (/\.jpe?g$/i.test(filename)) return await outDoc.embedJpg(bytes);
  if (/\.png$/i.test(filename)) return await outDoc.embedPng(bytes);
  const blobUrl = URL.createObjectURL(new Blob([bytes]));
  try {
    const img = new Image();
    await new Promise((resolve, reject) => { img.onload = resolve; img.onerror = () => reject(new Error('פענוח התמונה נכשל')); img.src = blobUrl; });
    const canvas = document.createElement('canvas');
    canvas.width = img.naturalWidth; canvas.height = img.naturalHeight;
    canvas.getContext('2d').drawImage(img, 0, 0);
    return await outDoc.embedPng(ef2DataUrlToBytes(canvas.toDataURL('image/png')));
  } finally {
    URL.revokeObjectURL(blobUrl);
  }
}

// Dispatches by real file type — mirrors renderPreviewBody()'s own dispatch logic
// (pdf, .docx via mammoth, real image extensions) so the same files that preview
// correctly in-app also render correctly into this document; anything else
// (legacy .doc, unrecognized types) gets an honest "no preview" page instead of
// a broken image, since this output is a real file the lawyer will hand someone.
// Returns one of: {kind:'pdfcopy', doc, count} | {kind:'image', embedded} | {kind:'htmlpages', pages:[html,...]}
async function ef2BuildItemDescriptor(outDoc, item) {
  const filename = item.origName || item.title || '';
  const title = item.title || filename || 'מסמך';
  try {
    if (item.ext === 'pdf') {
      const { buffer } = await Platform.downloadFileBytes(item.filePath);
      const srcDoc = await window.PDFLib.PDFDocument.load(buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer));
      return { kind: 'pdfcopy', doc: srcDoc, count: srcDoc.getPageCount() };
    }
    if (/\.docx$/i.test(filename) && window.mammoth) {
      const { buffer } = await Platform.downloadFileBytes(item.filePath);
      return { kind: 'htmlpages', pages: await ef2PaginateDocxHtml(buffer) };
    }
    if (item.ext === 'img' && ef2RealImageExt(filename)) {
      const { buffer } = await Platform.downloadFileBytes(item.filePath);
      return { kind: 'image', embedded: await ef2EmbedImageForPdf(outDoc, buffer, filename) };
    }
  } catch (e) {
    return { kind: 'htmlpages', pages: [ef2FallbackHtml(title, '⚠ שגיאה בטעינת הקובץ: ' + (e.message || ''))] };
  }
  return { kind: 'htmlpages', pages: [ef2FallbackHtml(title, 'אין תצוגה מקדימה זמינה לסוג קובץ זה')] };
}
function ef2PageCountOf(descriptor) {
  if (descriptor.kind === 'pdfcopy') return descriptor.count;
  if (descriptor.kind === 'image') return 1;
  return descriptor.pages.length;
}

async function downloadEfilingPDF(caseId, bundleId) {
  if (efilingActionBusy) return;
  const bundle = findEfilingBundle(caseId, bundleId);
  if (!bundle) return;
  const caseObj = db.cases.find(x => x.id === caseId);
  if (!caseObj) return;
  const mainItems = bundle.items.filter(i => i.role === 'main');
  const attachments = bundle.items.filter(i => i.role === 'nispach');
  if (!attachments.length) { efilingSetStatus('<div class="alert alert-warning">⚠ יש להוסיף נספח אחד לפחות לפני הורדה.</div>'); return; }
  if (!window.PDFLib) { efilingSetStatus('<div class="alert alert-warning">שגיאה: ספריית ה-PDF לא נטענה. רענן/י את הדף ונסה/י שוב.</div>'); return; }

  const numberingOn = !!document.getElementById('ef-pagenum-enable')?.checked;
  const startPage = numberingOn ? (parseInt(document.getElementById('ef-pagenum-start')?.value, 10) || 1) : 1;

  efilingActionBusy = true;
  efilingSetStatus('<div class="alert alert-info">מכין PDF להורדה — טוען ומעבד את כל הקבצים, זה עשוי לקחת מספר שניות...</div>');
  try {
    const { PDFDocument, StandardFonts, rgb } = window.PDFLib;
    const outDoc = await PDFDocument.create();

    const mainDescriptors = [];
    for (const item of mainItems) mainDescriptors.push(await ef2BuildItemDescriptor(outDoc, item));
    const mainPageCount = mainDescriptors.reduce((n, d) => n + ef2PageCountOf(d), 0);

    const attachmentDescriptors = [];
    for (const item of attachments) attachmentDescriptors.push(await ef2BuildItemDescriptor(outDoc, item));

    // Running page counter across the whole document: main doc → TOC (1 page) →
    // per attachment (cover page + its own content) — every page increments it,
    // exactly mirroring how the reference sample counts pages. Computed ahead of
    // actually assembling the PDF so the TOC/cover text can state real ranges.
    let counter = startPage + mainPageCount;
    counter += 1; // the TOC page itself
    const attachmentRanges = attachments.map((item, i) => {
      counter += 1; // cover page
      const contentStart = counter;
      counter += ef2PageCountOf(attachmentDescriptors[i]);
      return { item, contentStart, contentEnd: counter - 1 };
    });

    const tocRows = attachmentRanges.map((r, i) => `
      <tr>
        <td style="padding:${ef2Px(5)}px ${ef2Px(8)}px;text-align:center;border-bottom:1px solid #ccc;width:${ef2Px(50)}px">${r.contentStart}</td>
        <td style="padding:${ef2Px(5)}px ${ef2Px(8)}px;text-align:right;border-bottom:1px solid #ccc">נספח ${i + 1}: ${efilingEscapeHtml(r.item.title || r.item.origName || '')} (עמודים ${r.contentStart} עד ${r.contentEnd})</td>
      </tr>`).join('');
    const tocHtml = `
      <div style="text-align:center;font-size:${ef2Px(20)}px;font-weight:bold;margin-bottom:${ef2Px(20)}px">תוכן הנספחים</div>
      <div style="text-align:center;font-size:${ef2Px(13)}px;margin-bottom:${ef2Px(16)}px">${efilingEscapeHtml(caseObj.name)}</div>
      <table style="width:100%;border-collapse:collapse;font-size:${ef2Px(12)}px">
        <thead><tr><th style="padding:${ef2Px(5)}px ${ef2Px(8)}px;border-bottom:2px solid #000">עמוד</th><th style="padding:${ef2Px(5)}px ${ef2Px(8)}px;border-bottom:2px solid #000;text-align:right">שם המסמך</th></tr></thead>
        <tbody>${tocRows}</tbody>
      </table>`;

    const helv = await outDoc.embedFont(StandardFonts.Helvetica);
    let pageCounter = startPage;
    function drawFooter(page) {
      if (numberingOn) {
        const text = String(pageCounter);
        const textW = helv.widthOfTextAtSize(text, 10);
        page.drawText(text, { x: (EF2_PT.pageW - textW) / 2, y: EF2_PT.margin / 2, size: 10, font: helv, color: rgb(0.2, 0.2, 0.2) });
      }
      pageCounter++;
    }
    async function appendHtmlPage(html) {
      const pngDataUrl = await ef2HtmlToPng(html, EF2_HTML_PX_W, EF2_HTML_PX_H);
      const embedded = await outDoc.embedPng(ef2DataUrlToBytes(pngDataUrl));
      const page = outDoc.addPage([EF2_PT.pageW, EF2_PT.pageH]);
      page.drawImage(embedded, { x: EF2_PT.margin, y: EF2_PT.margin, width: EF2_CONTENT_W_PT, height: EF2_CONTENT_H_PT });
      drawFooter(page);
    }
    function appendImagePage(embedded) {
      const page = outDoc.addPage([EF2_PT.pageW, EF2_PT.pageH]);
      const scale = Math.min(EF2_CONTENT_W_PT / embedded.width, EF2_CONTENT_H_PT / embedded.height, 1);
      const w = embedded.width * scale, h = embedded.height * scale;
      page.drawImage(embedded, { x: EF2_PT.margin + (EF2_CONTENT_W_PT - w) / 2, y: EF2_PT.margin + (EF2_CONTENT_H_PT - h) / 2, width: w, height: h });
      drawFooter(page);
    }
    async function appendPdfCopyPages(srcDoc) {
      const copied = await outDoc.copyPages(srcDoc, srcDoc.getPageIndices());
      for (const p of copied) { outDoc.addPage(p); drawFooter(p); }
    }
    async function appendDescriptor(desc) {
      if (desc.kind === 'pdfcopy') return appendPdfCopyPages(desc.doc);
      if (desc.kind === 'image') return appendImagePage(desc.embedded);
      for (const html of desc.pages) await appendHtmlPage(html);
    }

    for (const d of mainDescriptors) await appendDescriptor(d);
    await appendHtmlPage(tocHtml);
    for (let i = 0; i < attachments.length; i++) {
      const r = attachmentRanges[i];
      await appendHtmlPage(`<div style="text-align:center;padding-top:30%">
        <div style="font-size:${ef2Px(16)}px;font-weight:bold;margin-bottom:${ef2Px(30)}px">${efilingEscapeHtml(caseObj.name)}</div>
        <div style="font-size:${ef2Px(32)}px;font-weight:bold;margin-bottom:${ef2Px(18)}px">נספח ${i + 1}</div>
        <div style="font-size:${ef2Px(16)}px;margin-bottom:${ef2Px(10)}px">${efilingEscapeHtml(r.item.title || r.item.origName || '')}</div>
        <div style="font-size:${ef2Px(13)}px;color:#444">(עמודים ${r.contentStart} עד ${r.contentEnd})</div>
      </div>`);
      await appendDescriptor(attachmentDescriptors[i]);
    }

    const pdfBytes = await outDoc.save();
    const blob = new Blob([pdfBytes], { type: 'application/pdf' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${(bundle.name || 'הגשה').replace(/[\\/:*?"<>|]/g, '_')}.pdf`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 15000);
    efilingSetStatus('<div class="alert alert-info">קובץ ה-PDF ירד למחשב ✓</div>');
  } catch (e) {
    efilingSetStatus(`<div class="alert alert-warning">שגיאה בהכנת ה-PDF: ${e.message}</div>`);
  } finally {
    efilingActionBusy = false;
  }
}

async function deleteCase() {
  const id=currentCaseId;
  const c=db.cases.find(x=>x.id===id);
  if(!c) return;
  // Financial records are never deleted with a case: the trust ledger and payment
  // history are the office's accounting record (and the client's money). A case
  // that has any is closed/archived instead, which keeps every record intact.
  const trustCount=(db.trustTransactions||[]).filter(t=>t.caseId===id).length;
  const payCount=(db.payments||[]).filter(p=>p.caseId===id).length;
  if(trustCount||payCount){
    const parts=[];
    if(trustCount) parts.push(`${trustCount} תנועות נאמנות`);
    if(payCount) parts.push(`${payCount} תשלומים`);
    if(c.status==='closed'){
      await customAlert(`לא ניתן למחוק תיק שיש בו ${parts.join(' ו-')}. התיק כבר סגור ושמור בארכיון, וכל הרישומים נשמרים.`, 'מחיקת תיק');
      return;
    }
    if(await customConfirm(`לא ניתן למחוק תיק שיש בו ${parts.join(' ו-')} — אלה רישומים כספיים שחייבים להישמר. לסגור את התיק ולהעביר אותו לארכיון במקום? כל הנתונים יישמרו, ואפשר לפתוח אותו מחדש בכל עת.`, {okText:'סגור והעבר לארכיון', title:'מחיקת תיק'})){
      c.status='closed';
      c.archivedAt=new Date().toISOString();
      if(!c.diary) c.diary=[];
      c.diary.push({text:'התיק נסגר והועבר לארכיון', date:new Date().toLocaleString('he-IL')});
      saveDB();
      reopenCaseDetailKeepingTab(id);
      notify('התיק נסגר והועבר לארכיון');
    }
    return;
  }
  if(!await customConfirm('למחוק תיק זה? יימחקו גם המשימות, האירועים, המסמכים (כולל הקבצים) ורישומי השעות שלו. הפעולה בלתי הפיכה.', {danger:true, okText:'מחק תיק', title:'מחיקת תיק'})) return;
  if(timerCaseId===id){
    clearInterval(timerInterval); timerRunning=false; timerSeconds=0; pendingTimerSecs=0; timerCaseId=null;
  }
  db.docs.filter(d=>d.caseId===id).forEach(d=>[d.filePath,...(d.versions||[]).map(v=>v.filePath)].filter(Boolean).forEach(fp=>Platform.deleteDocumentFile(fp).catch(()=>{})));
  db.cases=db.cases.filter(c=>c.id!==id);
  db.tasks=db.tasks.filter(t=>t.caseId!==id);
  db.events=db.events.filter(e=>e.caseId!==id);
  db.docs=db.docs.filter(d=>d.caseId!==id);
  db.payments=db.payments.filter(p=>p.caseId!==id);
  db.timeEntries=(db.timeEntries||[]).filter(t=>t.caseId!==id);
  db.trustTransactions=(db.trustTransactions||[]).filter(t=>t.caseId!==id);
  saveDB(); nav('cases',document.querySelectorAll('.nav-item')[1]); notify('תיק נמחק');
}

function editCase() {
  const c=db.cases.find(x=>x.id===currentCaseId);
  if(!c) return;
  populateSelects();
  document.getElementById('modal-case').classList.add('open');
  document.getElementById('case-modal-title').textContent='עריכת תיק';
  document.getElementById('case-edit-id').value=c.id;
  document.getElementById('case-name').value=c.name;
  document.getElementById('case-client').value=c.client||'';
  document.getElementById('case-amount').value=c.amount||'';
  document.getElementById('case-type').value=c.caseType||'debt';
  updateCaseTypeUI();
  document.getElementById('case-stage').value=c.stage;
  document.getElementById('case-status').value=c.status;
  document.getElementById('case-number').value=c.number||'';
  document.getElementById('case-notes').value=c.notes||'';
  document.getElementById('case-court').value=c.court||'';
  document.getElementById('case-court-number').value=c.courtNumber||'';
  document.getElementById('case-debtor-name').value=c.debtorName||'';
  document.getElementById('case-debtor-id').value=c.debtorId||'';
  document.getElementById('case-debtor-address').value=c.debtorAddress||'';
  document.getElementById('case-debtor-phone').value=c.debtorPhone||'';
  document.getElementById('case-debtor-email').value=c.debtorEmail||'';
  document.getElementById('case-debtor-type').value=c.debtorType||'יחיד';
  document.getElementById('case-debt-desc').value=c.debtDesc||'';
  document.getElementById('case-fee-type').value=c.feeType||'percent';
  document.getElementById('case-fee-pct').value=c.feePct||15;
  document.getElementById('case-fee-fixed').value=c.feeFixed||'';
  document.getElementById('case-fee-vat').value=c.feeVat||'yes';
  document.getElementById('case-expenses-type').value=c.expensesType||'client';
  document.getElementById('case-retainer').value=c.retainer||'';
  document.getElementById('case-fee-notes').value=c.feeNotes||'';
  updateFeeFields();
}

function addTaskForCase(id){openModal('modal-task');document.getElementById('task-case').value=id;}
function addDocForCase(id){openModal('modal-doc');document.getElementById('doc-case').value=id;}
function addEventForCase(id){openModal('modal-event');document.getElementById('event-case').value=id;}
function addPaymentForCase(id){openModal('modal-payment');document.getElementById('pay-case').value=id;}

// ===== LEGAL DOC GENERATOR =====
function generateLegalDoc(type) {
  const c = db.cases.find(x=>x.id===currentCaseId);
  if(!c) { notify('פתח תיק קודם'); return; }
  currentLegalDocType = type;
  const cl = db.clients.find(x=>x.id===c.client)||{};

  if(type==='attorney-fee') {
    document.getElementById('legal-gen-title').textContent = 'הסכם שכ"ט – ' + c.name;
    document.getElementById('legal-gen-body').innerHTML = `
      <div class="form-row">
        <div class="form-group"><label class="form-label">שם הלקוח</label><input class="form-input" id="lg-client-name" value="${escapeHtml(cl.name||'')}"></div>
        <div class="form-group"><label class="form-label">ת.ז / ח.פ</label><input class="form-input" id="lg-client-id" value="${escapeHtml(cl.idNum||'')}"></div>
      </div>
      <div class="form-row">
        <div class="form-group"><label class="form-label">נושא התיק</label><input class="form-input" id="lg-matter" value="${escapeHtml(c.name||'')}"></div>
        <div class="form-group"><label class="form-label">אחוז גבייה (%)</label><input class="form-input" type="number" id="lg-fee-pct" value="${c.feePct||15}"></div>
      </div>
    `;
    openModal('modal-legal-gen');
  } else if(type==='poa') {
    document.getElementById('legal-gen-title').textContent = 'ייפוי כוח – ' + c.name;
    document.getElementById('legal-gen-body').innerHTML = `
      <div class="form-row">
        <div class="form-group"><label class="form-label">שם הממנה</label><input class="form-input" id="poa-grantor-name" value="${escapeHtml(cl.name||'')}"></div>
        <div class="form-group"><label class="form-label">ת.ז / ח.פ</label><input class="form-input" id="poa-grantor-id" value="${escapeHtml(cl.idNum||'')}"></div>
      </div>
      <div class="form-group"><label class="form-label">נושא</label>
        <input class="form-input" id="poa-matter" value="${escapeHtml(isDebtCase(c)&&c.debtorName?'גביית חוב מ'+c.debtorName:c.name||'')}">
      </div>
    `;
    openModal('modal-legal-gen');
  }
}

let legalDocBusy=false;
async function downloadLegalDoc() {
  if(legalDocBusy) return;
  const c = db.cases.find(x=>x.id===currentCaseId);
  if(!c) return;
  legalDocBusy=true;
  try {
  if(currentLegalDocType==='attorney-fee') {
    const fields = {
      clientName: document.getElementById('lg-client-name').value,
      clientId:   document.getElementById('lg-client-id').value,
      matter:     document.getElementById('lg-matter').value,
      feePct:     document.getElementById('lg-fee-pct').value,
    };
    if (!fields.clientName.trim() && !await customConfirm('שם הלקוח ריק במסמך. ליצור בכל זאת?')) return;
    await buildWithTemplate('atf', fields, c);
  } else if(currentLegalDocType==='poa') {
    const fields = {
      grantorName: document.getElementById('poa-grantor-name').value,
      grantorId:   document.getElementById('poa-grantor-id').value,
      matter:      document.getElementById('poa-matter').value,
    };
    if (!fields.grantorName.trim() && !await customConfirm('שם מייפה הכוח ריק במסמך. ליצור בכל זאת?')) return;
    await buildWithTemplate('poa', fields, c);
  }
  } finally {
    legalDocBusy=false;
  }
}

function formatDateHE(iso) {
  if(!iso) return new Date().toLocaleDateString('he-IL');
  const [y,m,d]=iso.split('-');
  return `${d}.${m}.${y}`;
}

// The one way a .docx template is filled. All formatting stays in the template;
// this only substitutes values.
// - nullGetter: a tag with no value prints nothing, not the word "undefined"
//   (docxtemplater's default) — which had reached real documents.
// - Template errors (an unclosed {{tag}}, a tag split by Word into a broken form) come
//   back as docxtemplater's opaque "Multi error"; they're translated to which tag is
//   broken and how to fix the template.
// docxtemplater already joins placeholders that Word split across several XML runs
// inside one paragraph, which is the job merge_runs.py did for the Python pipeline.
const DOCX_OPTIONS = { paragraphLoop: true, linebreaks: true, delimiters: { start: '{{', end: '}}' }, nullGetter: () => '' };
function docxTemplateErrorHE(e, templateName) {
  const errs = (e && e.properties && Array.isArray(e.properties.errors)) ? e.properties.errors : [e];
  const parts = errs.slice(0, 5).map(x => {
    const p = (x && x.properties) || {};
    const tag = p.xtag || p.context || '';
    const id = p.id || '';
    if (id === 'unclosed_tag' || id === 'unopened_tag') return `תג לא סגור או לא פתוח${tag ? ` ("${tag}")` : ''}`;
    if (id === 'duplicate_open_tag' || id === 'duplicate_close_tag') return `סוגריים כפולים${tag ? ` ליד "${tag}"` : ''}`;
    if (id === 'unclosed_loop' || id === 'closing_tag_does_not_match_opening_tag') return `לולאה ({{#...}}) שלא נסגרה כראוי${tag ? ` ("${tag}")` : ''}`;
    return (x && x.message) || 'שגיאה לא מוכרת';
  });
  return `התבנית${templateName ? ` "${templateName}"` : ''} פגומה: ${parts.join('; ')}. יש לפתוח אותה ב-Word ולתקן את התגים ({{שם_שדה}}), ואז לייבא מחדש.`;
}
function renderDocxTemplate(buffer, data, templateName) {
  const PizZip = __req('pizzip');
  const Docxtemplater = __req('docxtemplater');
  let doc;
  try {
    doc = new Docxtemplater(new PizZip(Buffer.from(buffer)), DOCX_OPTIONS);
    doc.render(data);
  } catch (e) {
    throw new Error(docxTemplateErrorHE(e, templateName));
  }
  return doc.getZip().generate({ type: 'nodebuffer' });
}

async function fillLegalTemplate(type, data, caseObj) {
  const isAtf = type === 'atf';
  const templateName = isAtf ? 'טמפלט_הסכם_שכר_טרחה.docx' : 'טמפלט_ייפוי_כוח.docx';
  const res = await Platform.readTemplate(templateName);
  if (res.error) throw new Error(res.error);
  const templateBuf = Buffer.from(res.buffer);

  const now = new Date();
  const DAY_NAMES = ['ראשון','שני','שלישי','רביעי','חמישי','שישי','שבת'];
  const MON_NAMES = ['ינואר','פברואר','מרץ','אפריל','מאי','יוני','יולי','אוגוסט','ספטמבר','אוקטובר','נובמבר','דצמבר'];
  const dayName = DAY_NAMES[now.getDay()];
  const monthName = MON_NAMES[now.getMonth()];
  const day = now.getDate();
  const year = now.getFullYear();

  const placeholders = isAtf ? {
    'תאריך': `יום ${dayName} ${day} ${monthName} ${year}`,
    'מספר_תיק': caseObj.caseSubNumber || caseObj.number || '',
    'שם_לקוח': data.clientName || '',
    'תז_לקוח': data.clientId || '',
    'נושא_התיק': data.matter || '',
    'אחוז_גביה': String(data.feePct || '15'),
  } : {
    'שם_מרשה': data.grantorName || '',
    'תז_מרשה': data.grantorId || '',
    'נושא': data.matter || '',
    'תאריך': `יום ${day} לחודש ${monthName}, ${year}`,
  };

  const outBuf = renderDocxTemplate(templateBuf, placeholders, templateName);

  const dateStr = now.toLocaleDateString('he-IL');
  // Spelled out: the sanitizer below replaces '"', which turned 'הסכם שכ"ט' into 'שכ_ט'.
  const prefix = isAtf ? 'הסכם שכר טרחה' : 'ייפוי כוח';
  const label = caseObj.caseSubNumber || caseObj.name || '';
  const filename = `${prefix} – ${label} – ${dateStr}.docx`.replace(/[\\/:*?"<>|]/g, '_');
  const filePath = await Platform.saveFile({ buffer: Array.from(outBuf), filename });

  // Registered as a case document like every other generated file, so it shows in the
  // case's documents tab (it used to exist only as a path on caseObj.legalDocs).
  if (!db.docs) db.docs = [];
  db.docs.unshift({ id: uid(), name: prefix, cat: isAtf ? 'הסכמים' : 'ייפויי כוח', caseId: caseObj.id, notes: '', date: dateStr, ext: 'doc', filePath, origName: filename });
  if (!caseObj.legalDocs) caseObj.legalDocs = {};
  if (isAtf) {
    caseObj.legalDocs.atfDraft = true;
    caseObj.legalDocs.atfPath = filePath;
    caseObj.legalDocs.atfDate = dateStr;
  } else {
    caseObj.legalDocs.poaDraft = true;
    caseObj.legalDocs.poaPath = filePath;
    caseObj.legalDocs.poaDate = dateStr;
  }
  saveDB();
  return { filePath, filename };
}

async function buildWithTemplate(type, data, caseObj) {
  notify('מכין מסמך...');
  try {
    const { filePath, filename } = await fillLegalTemplate(type, data, caseObj);
    closeModal('modal-legal-gen');
    notify('המסמך נשמר! פותח...');
    await Platform.openFile(filePath, filename);
    // Only refresh if the user is still looking at the case this doc was generated for —
    // they may have navigated to a different case while fillLegalTemplate/openFile (real
    // file I/O) were still in flight; forcing a refresh (or worse, forcing navigation back
    // to caseObj) would yank them away from whatever they're doing now.
    if (currentPanel === 'case-detail' && caseObj && currentCaseId === caseObj.id) reopenCaseDetailKeepingTab(caseObj.id);
  } catch(e) {
    notify('שגיאה: ' + e.message);
    console.error(e);
  }
}

// ===== REQUEST GENERATION (הכן בקשה) =====
// A "request type" is a matched pair of files sitting in the same "תבניות" library
// folder used above: <baseName>.docx (an ordinary docxtemplater template — same
// {{...}} syntax, same merge path as fillLegalTemplate) + <baseName>.spec.json
// (tells this flow which placeholders are system-filled from case data, which are
// AI-written, which need a one-off user prompt, and which model/library folder to
// use). The AI is never shown the docx and never produces formatting — it only ever
// returns a flat {placeholder: text} JSON object merged into the existing template,
// exactly like ATF/POA already are.

// Court vs. Execution Office framing. Same distinction the AI agent's draftDocument
// tool already makes (ddIsHp there) — a case's "בית משפט / לשכת הוצל"פ" field is one
// free-text box that can hold either, so a template that always says "ראש ההוצאה
// לפועל" reads as flatly wrong on a case actually headed to a court. draftDocument
// detects this from a caller-supplied document-type string; here there isn't one, so
// the same keyword check runs against the case's own court field instead.
function isExecutionOfficeCase(caseObj) {
  return /הוצל|הוצאה לפועל|הוצ"פ/.test(caseObj.court || '');
}

// Case fields a spec's systemFields entries may reference. תאריך is always supplied
// regardless of whether a spec lists it, so every request template can use it for
// free without declaring it. גורם_שיפוטי/תפקיד_מבקש/תפקיד_משיב let a template stay
// correct for both venues instead of hardcoding one.
const REQUEST_SYSTEM_FIELD_MAP = {
  'שם_זוכה': (c, client) => (client && client.name) || '',
  'שם_חייב': c => c.debtorName || '',
  'תז_חייב': c => c.debtorId || '',
  'לשכת_הוצלפ': c => c.court || '',
  'מספר_תיק_הוצלפ': c => c.courtNumber || '',
  'סכום_חוב': c => c.amount != null ? String(c.amount) : '',
  'תאריך': () => new Date().toLocaleDateString('he-IL'),
  'גורם_שיפוטי': c => isExecutionOfficeCase(c) ? 'ראש ההוצאה לפועל' : 'בית המשפט הנכבד',
  'תפקיד_מבקש': c => isExecutionOfficeCase(c) ? 'הזוכה' : 'התובע',
  'תפקיד_משיב': c => isExecutionOfficeCase(c) ? 'החייב' : 'הנתבע',
};

// Tags a .docx template actually contains, read via Docxtemplater's own tag scan —
// no render() call, so this works whether or not real values are on hand yet
// (used both to validate a spec/docx pair and, later, to catch a bad merge early).
function extractDocxPlaceholders(buffer) {
  const PizZip = __req('pizzip');
  const Docxtemplater = __req('docxtemplater');
  const zip = new PizZip(Buffer.from(buffer));
  let doc;
  // Constructing compiles the template, so a broken template fails here — at import /
  // validation time, with a readable message — instead of at generation time.
  try { doc = new Docxtemplater(zip, DOCX_OPTIONS); }
  catch (e) { throw new Error(docxTemplateErrorHE(e)); }
  // Headers and footers can hold tags too (case number, date on every page); checking
  // only the body let a tag there go unvalidated and print empty.
  const parts = [''].concat(Object.keys(zip.files).filter(n => /^word\/(header|footer)\d*\.xml$/.test(n)));
  const text = parts.map(p => { try { return p ? doc.getFullText(p) : doc.getFullText(); } catch (e) { return ''; } }).join('\n');
  const tags = new Set();
  const re = /\{\{([^}]+)\}\}/g;
  let m;
  while ((m = re.exec(text))) {
    // A "list" aiField (see REQUEST_SYSTEM_FIELD_MAP callers) renders as a
    // docxtemplater loop — {{#tag}}/{{/tag}} open/close markers plus a bare {{.}}
    // per-item reference — not three different placeholder names. Normalize back
    // to the plain tag (or drop {{.}}) so validation compares like with like.
    let tag = m[1].trim();
    if (tag.startsWith('#') || tag.startsWith('/') || tag.startsWith('^')) tag = tag.slice(1).trim();
    if (!tag || tag === '.') continue;
    tags.add(tag);
  }
  return tags;
}

// Scans the "תבניות" folder for every .spec.json, pairs it with its .docx, parses
// and validates both the JSON shape and that every field the spec promises actually
// has a matching {{tag}} in the docx (and vice versa). Never throws — a broken pair
// comes back as one more entry with specError set, so one bad template can't take
// the whole picker (or the template-manager screen) down with it.
async function loadRequestSpecs() {
  const folders = await Platform.tmListTree();
  const lib = folders.find(f => f.name === 'תבניות');
  const files = lib ? lib.files : [];
  const specFiles = files.filter(f => /\.spec\.json$/i.test(f));
  const docxFiles = new Set(files.filter(f => /\.docx$/i.test(f)));
  const pairedDocx = new Set();
  const results = [];

  for (const specFile of specFiles) {
    const baseName = specFile.replace(/\.spec\.json$/i, '');
    const docxFile = baseName + '.docx';
    // Mark this docx as "spoken for" as soon as a same-named spec.json exists, even
    // if that spec turns out to be broken — otherwise a malformed spec.json makes its
    // docx show up twice below: once with the real JSON error, once as a spurious
    // "missing spec" orphan.
    pairedDocx.add(docxFile);
    const entry = { baseName, specFile, docxFile, spec: null, specError: null, docxOk: false, missingInDocx: [], extraInDocx: [] };
    try {
      const { buffer } = await Platform.tmReadFileBytes('תבניות', specFile);
      const spec = JSON.parse(new TextDecoder('utf-8').decode(new Uint8Array(buffer)));
      if (!spec.displayName || typeof spec.displayName !== 'string') throw new Error('חסר displayName');
      if (!Array.isArray(spec.systemFields)) throw new Error('systemFields חייב להיות מערך');
      if (!Array.isArray(spec.aiFields)) throw new Error('aiFields חייב להיות מערך');
      for (const f of spec.aiFields) {
        if (!f.placeholder || !f.instruction) throw new Error('כל aiField חייב placeholder ו-instruction');
      }
      if (spec.userInputs && !Array.isArray(spec.userInputs)) throw new Error('userInputs חייב להיות מערך');
      entry.spec = spec;
    } catch (e) {
      entry.specError = 'JSON לא תקין: ' + e.message;
      results.push(entry);
      continue;
    }
    if (!docxFiles.has(docxFile)) {
      entry.specError = `חסר קובץ תבנית תואם "${docxFile}"`;
      results.push(entry);
      continue;
    }
    try {
      const { buffer } = await Platform.tmReadFileBytes('תבניות', docxFile);
      const tags = extractDocxPlaceholders(buffer);
      const specFields = [...entry.spec.systemFields, ...entry.spec.aiFields.map(f => f.placeholder), ...(entry.spec.userInputs || []).map(u => u.key)];
      entry.missingInDocx = specFields.filter(k => !tags.has(k));
      entry.extraInDocx = [...tags].filter(k => k !== 'תאריך' && !specFields.includes(k));
      entry.docxOk = entry.missingInDocx.length === 0;
    } catch (e) {
      entry.specError = 'שגיאה בקריאת קובץ ה-docx: ' + e.message;
    }
    results.push(entry);
  }

  // .docx files sitting in "תבניות" with no matching .spec.json — surfaced so the
  // template-manager screen can flag them, but they never reach the "הכן בקשה" picker.
  for (const docxFile of docxFiles) {
    if (pairedDocx.has(docxFile) || docxFile === 'טמפלט_הסכם_שכר_טרחה.docx' || docxFile === 'טמפלט_ייפוי_כוח.docx') continue;
    results.push({ baseName: docxFile.replace(/\.docx$/i, ''), specFile: null, docxFile, spec: null, specError: 'חסר מפרט (spec.json)', docxOk: false, missingInDocx: [], extraInDocx: [] });
  }
  return results;
}

// Loosely normalizes whatever a spec author wrote in "model" to this app's actual
// model-string constants (see chooseModel() above) — the spec format only needs to
// express "fast/templated" vs "deep/reasoned", not the exact API string.
function mapRequestModel(specModel) {
  return (specModel || '').includes('sonnet') ? 'claude-sonnet-4-6' : 'claude-haiku-4-5-20251001';
}

let rqCurrentCaseId = null;
let rqSpecs = [];
let rqBusy = false;

async function openRequestGenModal(caseId) {
  rqCurrentCaseId = caseId;
  openModal('modal-request-gen');
  const body = document.getElementById('rq-body');
  body.innerHTML = '<div class="empty">טוען סוגי בקשה...</div>';
  try {
    rqSpecs = (await loadRequestSpecs()).filter(s => s.docxOk);
  } catch (e) {
    body.innerHTML = `<div class="empty">שגיאה בטעינת סוגי בקשה: ${escapeHtml(e.message)}</div>`;
    return;
  }
  if (!rqSpecs.length) {
    body.innerHTML = '<div class="empty">אין עדיין סוגי בקשה זמינים. הוסף/י זוג תבנית docx + מפרט spec.json תקין דרך מסך "תבניות".</div>';
    return;
  }
  renderRqPicker();
}

function renderRqPicker() {
  const body = document.getElementById('rq-body');
  body.innerHTML = `
    <div class="form-group">
      <label class="form-label">סוג הבקשה</label>
      <select class="form-input" id="rq-type-select" onchange="rqOnTypeChange()">
        ${rqSpecs.map((s, i) => `<option value="${i}">${escapeHtml(s.spec.displayName)}</option>`).join('')}
      </select>
    </div>
    <div id="rq-inputs"></div>
    <div id="rq-status" style="margin:10px 0;font-size:13px;color:var(--text3)"></div>
    <div id="rq-result"></div>
    <div class="modal-footer">
      <button class="btn btn-primary" id="rq-generate-btn" onclick="rqGenerate()">✍ הפק</button>
      <button class="btn" onclick="closeModal('modal-request-gen')">סגור</button>
    </div>`;
  rqOnTypeChange();
}

function rqOnTypeChange() {
  const idx = Number(document.getElementById('rq-type-select').value);
  const spec = rqSpecs[idx].spec;
  const wrap = document.getElementById('rq-inputs');
  const inputs = spec.userInputs || [];
  wrap.innerHTML = inputs.map((u, i) => {
    const id = `rq-input-${i}`;
    if (u.type === 'select') {
      return `<div class="form-group"><label class="form-label">${escapeHtml(u.label || u.key)}</label>
        <select class="form-input" id="${id}">${(u.options || []).map(o => `<option value="${escapeHtml(o)}">${escapeHtml(o)}</option>`).join('')}</select></div>`;
    }
    const type = ['text', 'number', 'date'].includes(u.type) ? u.type : 'text';
    return `<div class="form-group"><label class="form-label">${escapeHtml(u.label || u.key)}${u.required ? ' *' : ''}</label>
      <input class="form-input" id="${id}" type="${type}"></div>`;
  }).join('');
  document.getElementById('rq-result').innerHTML = '';
  document.getElementById('rq-status').textContent = '';
}

async function rqGenerate() {
  if (rqBusy) return;
  const idx = Number(document.getElementById('rq-type-select').value);
  const { spec, docxFile } = rqSpecs[idx];
  const caseObj = db.cases.find(c => c.id === rqCurrentCaseId);
  if (!caseObj) { notify('תיק לא נמצא'); return; }

  const inputs = spec.userInputs || [];
  const inputValues = {};
  for (let i = 0; i < inputs.length; i++) {
    const u = inputs[i];
    const el = document.getElementById(`rq-input-${i}`);
    const val = el ? el.value.trim() : '';
    if (u.required && !val) { notify(`נא למלא "${u.label || u.key}"`); return; }
    inputValues[u.key] = val;
  }

  const client = caseObj.client ? db.clients.find(c => c.id === caseObj.client) : null;
  const systemValues = {};
  const missing = [];
  for (const key of spec.systemFields) {
    const resolver = REQUEST_SYSTEM_FIELD_MAP[key];
    const val = resolver ? resolver(caseObj, client) : '';
    systemValues[key] = val;
    if (!val && key !== 'תאריך') missing.push(key);
  }
  if (missing.length) {
    document.getElementById('rq-result').innerHTML =
      `<div class="alert alert-danger">חסרים בתיק השדות הבאים: ${missing.map(escapeHtml).join(', ')}. השלם/י אותם בפרטי התיק ונסה/י שוב.</div>`;
    return;
  }
  systemValues['תאריך'] = REQUEST_SYSTEM_FIELD_MAP['תאריך']();

  if (!caseObj.diary || !caseObj.diary.length) {
    if (!await customConfirm('ליומן הטיפול אין רשומות — פרק העובדות ייכתב על בסיס נתוני התיק בלבד. להמשיך?')) return;
  }

  rqBusy = true;
  document.getElementById('rq-generate-btn').disabled = true;
  document.getElementById('rq-result').innerHTML = '';
  const statusEl = document.getElementById('rq-status');
  try {
    statusEl.textContent = 'אוסף נתוני תיק...';
    const diaryText = (caseObj.diary || []).map(d => `[${d.date}] ${d.text}`).join('\n') || '(אין רשומות ביומן)';

    // Few-shot style examples — same library folders + reader the existing
    // draftDocument agent tool already uses (Platform.listFolderDocs/readLibraryDoc),
    // just simpler selection (first couple of docs, not keyword-scored).
    let fewShotText = '';
    if (spec.fewShotCategory) {
      try {
        const docsRes = await Platform.listFolderDocs({ folderName: spec.fewShotCategory });
        if (Array.isArray(docsRes) && docsRes.length) {
          const texts = [];
          for (const f of docsRes.slice(0, 2)) {
            const r = await Platform.readLibraryDoc({ folderName: spec.fewShotCategory, fileName: f });
            if (r && !r.error && r.text) texts.push(`### ${f}\n${r.text.substring(0, 4000)}`);
          }
          if (texts.length) fewShotText = '## דוגמאות סגנון מהספרייה:\n' + texts.join('\n\n---\n\n') + '\n\n';
        }
      } catch (e) { /* no library examples — proceed without failing, per spec */ }
    }

    statusEl.textContent = 'כותב את פרקי הבקשה...';
    // A field marked "list" becomes several separately-numbered paragraphs in the docx
    // (one per fact/argument, matching how real Israeli motions are drafted) via
    // docxtemplater's {{#field}}...{{/field}} loop — so it needs a JSON array of short
    // strings back, not one prose blob. Plain fields still get a single string.
    const fieldsBlock = spec.aiFields.map(f => `- "${f.placeholder}"${f.list ? ' (מערך JSON של מחרוזות — כל איבר הוא סעיף עובדתי/משפטי נפרד, ללא מספור עצמי)' : ''}: ${f.instruction}${f.maxSentences ? ` (עד ${f.maxSentences} ${f.list ? 'סעיפים' : 'משפטים'})` : ''}`).join('\n');
    const prompt = `${fewShotText}## נתוני התיק:\n${Object.entries(systemValues).map(([k, v]) => `${k}: ${v}`).join('\n')}\n\n## יומן הטיפול בתיק (כרונולוגי):\n${diaryText}\n\n${Object.keys(inputValues).length ? `## פרטים נוספים:\n${Object.entries(inputValues).map(([k, v]) => `${k}: ${v}`).join('\n')}\n\n` : ''}## המשימה:
כתוב את השדות הבאים עבור "${spec.displayName}":
${fieldsBlock}

## פורמט פלט חובה:
החזר אך ורק אובייקט JSON תקין שמפתחותיו הם בדיוק שמות השדות שלמעלה (${spec.aiFields.map(f => `"${f.placeholder}"`).join(', ')}), בלי טקסט לפני או אחרי, בלי backticks.`;

    // Venue-aware: the same request flow now serves civil litigation too, so the role is
    // taken from the case's own venue instead of always "an Execution Office specialist".
    const system = (isExecutionOfficeCase(caseObj)
      ? 'אתה עוזר משפטי במשרד עורכי דין ישראלי המתמחה בהוצאה לפועל. אתה כותב פרקים לבקשות המוגשות ללשכת ההוצאה לפועל.'
      : 'אתה עוזר משפטי במשרד עורכי דין ישראלי המתמחה בליטיגציה אזרחית. אתה כותב פרקים לבקשות ולכתבי טענות המוגשים לבית המשפט.') + ' כתוב בעברית משפטית תקנית, בגוף שלישי. הסתמך אך ורק על העובדות שסופקו — אסור להמציא עובדות, תאריכים, סכומים או סעיפי חוק. החזר אך ורק JSON תקין, בלי טקסט לפני או אחרי, בלי backticks.';

    const model = mapRequestModel(spec.model);
    const messages = [{ role: 'user', content: prompt }];
    let aiValues = null;
    let lastErr = null;
    for (let attempt = 0; attempt < 2 && !aiValues; attempt++) {
      const data = await Platform.callAI({ model, max_tokens: 3000, system, messages, useCaching: true, feature: 'request-gen' });
      if (data.error) {
        lastErr = (data.error && data.error.message) ? data.error.message : (typeof data.error === 'string' ? data.error : JSON.stringify(data.error));
        break;
      }
      const text = (data.content || []).filter(b => b.type === 'text').map(b => b.text).join('\n').trim();
      const cleaned = text.replace(/^```json\s*/i, '').replace(/^```\s*/, '').replace(/```\s*$/, '').trim();
      try {
        const parsed = JSON.parse(cleaned);
        const emptyKeys = spec.aiFields.map(f => {
          const v = parsed[f.placeholder];
          const bad = f.list ? !(Array.isArray(v) && v.length && v.every(s => String(s || '').trim())) : !(v && String(v).trim());
          return bad ? f.placeholder : null;
        }).filter(Boolean);
        if (emptyKeys.length) throw new Error('חסרים שדות בתשובה: ' + emptyKeys.join(', '));
        aiValues = parsed;
      } catch (e) {
        lastErr = e.message;
        messages.push({ role: 'assistant', content: text });
        messages.push({ role: 'user', content: `התשובה הקודמת לא הייתה JSON תקין (${e.message}). החזר שוב אך ורק אובייקט JSON תקין עם המפתחות ${spec.aiFields.map(f => `"${f.placeholder}"`).join(', ')}, בלי טקסט נוסף ובלי backticks.` });
      }
    }
    if (!aiValues) {
      statusEl.textContent = '';
      document.getElementById('rq-result').innerHTML = `<div class="alert alert-danger">שגיאה בהפקת התוכן מה-AI: ${escapeHtml(lastErr || 'תשובה לא תקינה')}. לא נוצר קובץ.</div>`;
      return;
    }

    statusEl.textContent = 'ממזג מסמך...';
    const { buffer: templateBuf } = await Platform.tmReadFileBytes('תבניות', docxFile);
    // The AI fills only its own declared fields, typed as the spec says (list → array of
    // strings, otherwise a string). Spreading its whole reply last used to let it
    // overwrite real case data (debtor name, file number) and the user's own inputs.
    const aiOnly = {};
    for (const f of spec.aiFields) {
      const v = aiValues[f.placeholder];
      aiOnly[f.placeholder] = f.list
        ? (Array.isArray(v) ? v.map(x => String(x == null ? '' : x).trim()).filter(Boolean) : [String(v || '').trim()].filter(Boolean))
        : (Array.isArray(v) ? v.map(String).join('\n') : String(v == null ? '' : v));
    }
    const placeholders = { ...aiOnly, ...inputValues, ...systemValues };
    const outBuf = renderDocxTemplate(templateBuf, placeholders, docxFile);

    const dateStr = new Date().toLocaleDateString('he-IL');
    const label = caseObj.caseSubNumber || caseObj.name || '';
    const filename = `${spec.displayName} – ${label} – ${dateStr}.docx`.replace(/[\\/:*?"<>|]/g, '_');
    const filePath = await Platform.saveFile({ buffer: Array.from(outBuf), filename });

    db.docs.unshift({ id: uid(), name: spec.displayName, cat: 'תביעות וכתבי בי דין', caseId: rqCurrentCaseId, notes: '', date: dateStr, ext: 'doc', filePath, origName: filename });
    caseObj.diary.push({ text: `הופקה "${spec.displayName}" באמצעות המערכת`, date: new Date().toLocaleString('he-IL') });
    saveDB();

    statusEl.textContent = '';
    // Phase 1 deliberately dropped the per-call dollar-cost display for end users
    // (see ai-proxy/index.ts) — this mirrors the rest of the app's quota-based
    // framing (agent-session-cost etc.) instead of reintroducing a $ figure.
    let quotaNote = '';
    try { quotaNote = ` (נוצלו ${await Platform.getAIUsageThisMonth()} פעולות AI החודש)`; } catch (e) { /* non-critical */ }
    document.getElementById('rq-result').innerHTML =
      `<div class="alert alert-success">המסמך "${escapeHtml(filename)}" נוצר ונשמר לתיק${quotaNote}.</div>
       <button class="btn btn-primary" onclick="Platform.openFile(${jsArg(filePath)},${jsArg(filename)})">⬇ פתח שוב</button>`;
    await Platform.openFile(filePath, filename);
    if (currentPanel === 'case-detail' && currentCaseId === rqCurrentCaseId) reopenCaseDetailKeepingTab(rqCurrentCaseId);
  } catch (e) {
    statusEl.textContent = '';
    document.getElementById('rq-result').innerHTML = `<div class="alert alert-danger">שגיאה: ${escapeHtml(e.message)}</div>`;
    console.error(e);
  } finally {
    rqBusy = false;
    const btn = document.getElementById('rq-generate-btn');
    if (btn) btn.disabled = false;
  }
}

// ===== CLIENTS =====
function saveClient() {
  const name=document.getElementById('client-name').value.trim();
  if(!name){notify('נא להזין שם');return;}
  const eid=document.getElementById('client-edit-id').value;
  const existingClient=eid?db.clients.find(c=>c.id===eid):null;
  const colors=[['rgba(37,99,235,0.15)','var(--accent2)'],['rgba(22,163,74,0.15)','var(--success)'],['rgba(217,119,6,0.15)','var(--warning)'],['rgba(220,38,38,0.15)','var(--danger)']];
  const [bg,tc]=colors[(eid?db.clients.findIndex(c=>c.id===eid):db.clients.length)%4];
  const obj={
    id:eid||uid(),
    clientNumber: eid ? (existingClient ? existingClient.clientNumber || '' : '') : getNextClientNumber(),
    name,
    type:document.getElementById('client-type').value,
    phone:document.getElementById('client-phone').value.trim(),
    email:document.getElementById('client-email').value.trim(),
    address:document.getElementById('client-address').value.trim(),
    idNum:document.getElementById('client-idnum').value.trim(),
    contact:document.getElementById('client-contact').value.trim(),
    contactPhone:document.getElementById('client-contact-phone').value.trim(),
    notes:document.getElementById('client-notes').value.trim(),
    color:bg, textColor:tc,
    initials:name.split(' ').map(w=>w[0]).join('').substr(0,2).toUpperCase()
  };
  if(eid){const i=db.clients.findIndex(c=>c.id===eid);if(i>=0)db.clients[i]=obj;}
  else db.clients.push(obj);
  saveDB();
  const wasQuickAdd=quickAddClientForCase;
  closeModal('modal-client'); notify(eid?'לקוח עודכן':'לקוח נוסף! ✓');
  if(wasQuickAdd){
    // closeModal('modal-client') already reopened modal-case — just refresh its
    // client dropdown and land on the client we came here to create.
    populateSelects();
    document.getElementById('case-client').value=obj.id;
  } else if(currentPanel==='client-detail') openClientDetail(obj.id);
  else renderClients();
}

function renderClients(filter='') {
  const grid=document.getElementById('clients-grid');
  const empty=document.getElementById('clients-empty');
  let clients = filter ? db.clients.filter(c=>
    c.name.includes(filter)||(c.idNum||'').includes(filter)||
    (c.clientNumber||'').includes(filter)||(c.phone||'').includes(filter)
  ) : db.clients;
  if(!clients.length){grid.innerHTML='';empty.style.display='block';return;}
  empty.style.display='none';
  grid.innerHTML=clients.map(c=>`<div class="client-card" onclick="openClientDetail('${c.id}')">
    <div style="display:flex;align-items:center;gap:10px;margin-bottom:8px">
      <div class="client-avatar" style="background:${safeColor(c.color)};color:${safeColor(c.textColor)};margin-bottom:0">${escapeHtml(c.initials)}</div>
      <div style="flex:1;min-width:0">
        ${c.clientNumber?`<div style="font-size:10px;color:var(--accent-text);font-weight:700;letter-spacing:0.04em">מספר לקוח: ${escapeHtml(c.clientNumber)}</div>`:''}
        <div style="font-weight:600;color:var(--navy);overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${escapeHtml(c.name)}</div>
        <div style="font-size:11px;color:var(--text3)">${escapeHtml(c.type)}${c.idNum?' · '+escapeHtml(c.idNum):''}</div>
      </div>
    </div>
    ${c.phone?`<div style="font-size:12px;color:var(--text2);margin-bottom:2px">📞 ${escapeHtml(c.phone)}</div>`:''}
    ${c.email?`<div style="font-size:12px;color:var(--text2);margin-bottom:2px">✉ ${escapeHtml(c.email)}</div>`:''}
    ${c.address?`<div style="font-size:11px;color:var(--text3);margin-bottom:4px">📍 ${escapeHtml(c.address)}</div>`:''}
    ${c.contact?`<div style="font-size:11px;color:var(--text3)">איש קשר: ${escapeHtml(c.contact)} ${c.contactPhone?'| '+escapeHtml(c.contactPhone):''}</div>`:''}
    ${c.notes?`<div style="font-size:11px;color:var(--text3);margin-top:4px;padding-top:4px;border-top:1px solid var(--border)">${escapeHtml(c.notes)}</div>`:''}
    <div style="display:flex;align-items:center;margin-top:10px;gap:6px">
      <span class="badge badge-active">${db.cases.filter(x=>x.client===c.id&&x.status!=='closed').length} תיקים פעילים</span>
      <button class="btn btn-sm" style="margin-right:auto;font-size:11px" onclick="event.stopPropagation();editClient('${c.id}')">עריכה</button>
      <button class="btn btn-sm btn-danger" style="font-size:11px;padding:3px 8px" onclick="event.stopPropagation();deleteClient('${c.id}')">מחק</button>
    </div>
  </div>`).join('')+`<div class="client-card" style="border:1px dashed var(--border2);display:flex;align-items:center;justify-content:center;min-height:150px;color:var(--text3);cursor:pointer" onclick="openModal('modal-client')"><div style="text-align:center"><div style="font-size:28px">+</div><div style="font-size:13px">לקוח חדש</div></div></div>`;
}

function editClient(id) {
  const c=db.clients.find(x=>x.id===id);
  if(!c) return;
  document.getElementById('client-edit-id').value=c.id;
  document.getElementById('client-modal-title').textContent='עריכת לקוח';
  document.getElementById('client-name').value=c.name;
  document.getElementById('client-type').value=c.type;
  document.getElementById('client-phone').value=c.phone||'';
  document.getElementById('client-email').value=c.email||'';
  document.getElementById('client-address').value=c.address||'';
  document.getElementById('client-idnum').value=c.idNum||'';
  document.getElementById('client-contact').value=c.contact||'';
  document.getElementById('client-contact-phone').value=c.contactPhone||'';
  document.getElementById('client-notes').value=c.notes||'';
  document.getElementById('modal-client').classList.add('open');
}

async function deleteClient(id){
  if(!await customConfirm('למחוק לקוח זה?', {danger:true, okText:'מחק לקוח', title:'מחיקת לקוח'}))return;
  const linked=db.cases.filter(c=>c.client===id);
  if(linked.length){notify('לא ניתן למחוק — ללקוח '+linked.length+' תיקים');return;}
  db.clients=db.clients.filter(c=>c.id!==id);
  saveDB();
  if(currentPanel==='client-detail') nav('clients',document.querySelectorAll('.nav-item')[2]);
  else renderClients();
  notify('לקוח נמחק');
}

function addCaseForClient(id) {
  openModal('modal-case');
  document.getElementById('case-client').value=id;
}

function openClientDetail(id) {
  currentClientId=id;
  const cl=db.clients.find(x=>x.id===id);
  if(!cl) return;
  const clientCases=db.cases.filter(c=>c.client===id);
  const activeCases=clientCases.filter(c=>c.status!=='closed');
  const caseIds=clientCases.map(c=>c.id);
  const allPayments=db.payments.filter(p=>caseIds.includes(p.caseId)).slice().sort((a,b)=>(a.date||'')<(b.date||'')?1:-1);
  const allEvents=db.events.filter(e=>caseIds.includes(e.caseId)).slice().sort((a,b)=>a.date<b.date?1:-1);
  const totalDebt=activeCases.reduce((s,c)=>s+(c.amount||0),0);
  const totalCollected=allPayments.filter(p=>p.type==='debt').reduce((s,p)=>s+p.amount,0);
  const smap={active:'פעיל',urgent:'דחוף',pending:'ממתין',closed:'סגור'};
  const clientTrust=clientCases.map(c=>({c,trust:caseTrustTotals(c.id)}));
  const clientTrustAvailable=clientTrust.reduce((s,x)=>s+x.trust.available,0);
  const clientTrustWithBalance=clientTrust.filter(x=>x.trust.all.length);

  document.getElementById('client-detail-body').innerHTML=`
    ${typeof AiClientActions==='function'?AiClientActions(id):''}
    <div style="display:flex;align-items:center;gap:16px;margin-bottom:20px">
      <div class="client-avatar" style="background:${safeColor(cl.color,'rgba(37,99,235,0.15)')};color:${safeColor(cl.textColor,'var(--accent2)')};width:56px;height:56px;font-size:18px;margin-bottom:0">
        ${escapeHtml(cl.initials||cl.name.substring(0,2).toUpperCase())}
      </div>
      <div>
        <h2 style="font-size:20px;font-weight:700;color:var(--navy);margin-bottom:3px">${escapeHtml(cl.name)}</h2>
        <div style="font-size:12px;color:var(--text3)">
          ${cl.clientNumber?`<span style="color:var(--accent-text);font-weight:700">מספר לקוח: ${escapeHtml(cl.clientNumber)}</span> · `:''}${escapeHtml(cl.type)}${cl.idNum?' · ת.ז/ח.פ: '+escapeHtml(cl.idNum):''}
        </div>
      </div>
    </div>

    <div class="stats-grid" style="grid-template-columns:repeat(3,1fr);margin-bottom:16px">
      <div class="stat"><div class="stat-label">תיקים פעילים</div><div class="stat-value">${activeCases.length}</div><div class="stat-sub">${clientCases.length} סה"כ</div></div>
      <div class="stat"><div class="stat-label">חוב בטיפול</div><div class="stat-value" style="color:var(--accent-text);font-size:20px">₪${totalDebt.toLocaleString()}</div></div>
      <div class="stat"><div class="stat-label">גבוי סה"כ</div><div class="stat-value" style="color:var(--success);font-size:20px">₪${totalCollected.toLocaleString()}</div></div>
    </div>

    <div class="card" style="margin-bottom:16px">
      <div class="card-title">פרטי קשר</div>
      <div class="two-col">
        <div>
          ${cl.phone?`<div style="font-size:13px;color:var(--text2);margin-bottom:6px">📞 ${escapeHtml(cl.phone)}</div>`:''}
          ${cl.email?`<div style="font-size:13px;color:var(--text2);margin-bottom:6px">✉ ${escapeHtml(cl.email)}</div>`:''}
          ${cl.address?`<div style="font-size:13px;color:var(--text2);margin-bottom:6px">📍 ${escapeHtml(cl.address)}</div>`:''}
        </div>
        <div>
          ${cl.contact?`<div style="font-size:13px;color:var(--text2);margin-bottom:6px">איש קשר: ${escapeHtml(cl.contact)}</div>`:''}
          ${cl.contactPhone?`<div style="font-size:13px;color:var(--text2);margin-bottom:6px">📞 ${escapeHtml(cl.contactPhone)}</div>`:''}
        </div>
      </div>
      ${cl.notes?`<div style="font-size:13px;color:var(--text2);margin-top:8px;padding-top:8px;border-top:1px solid var(--border)">${escapeHtml(cl.notes)}</div>`:''}
    </div>

    <div class="card" style="margin-bottom:16px">
      <div class="card-title">תיקים (${clientCases.length})</div>
      ${clientCases.length?`<table class="data-table"><thead><tr><th>שם תיק</th><th>סכום חוב</th><th>שלב</th><th>סטטוס</th></tr></thead><tbody>
        ${clientCases.map(c=>`<tr onclick="openCaseDetail('${c.id}')">
          <td>
            <div style="display:flex;align-items:center;gap:6px">
              ${c.caseSubNumber?`<span style="font-size:10px;color:var(--accent-text);font-weight:700;flex-shrink:0">${escapeHtml(c.caseSubNumber)}</span>`:''}
              <b style="color:var(--navy)">${escapeHtml(c.name)}</b>
            </div>
            ${c.number?`<span style="font-size:11px;color:var(--text3)">#${escapeHtml(c.number)}</span>`:''}
          </td>
          <td style="color:var(--accent-text);font-weight:600">${c.amount?'₪'+c.amount.toLocaleString():'—'}</td>
          <td style="font-size:12px;color:var(--text2)">${escapeHtml(c.stage)}</td>
          <td><span class="badge badge-${safeToken(c.status)}">${escapeHtml(smap[c.status]||c.status)}</span></td>
        </tr>`).join('')}
      </tbody></table>`:'<div class="empty" style="padding:16px">אין תיקים ללקוח זה</div>'}
    </div>

    ${clientTrustWithBalance.length?`<div class="card" style="margin-bottom:16px">
      <div class="card-title">כספי נאמנות — סיכום (${clientTrustWithBalance.length} תיקים עם תנועות)</div>
      <div class="fin-row" style="margin-bottom:6px"><b style="color:var(--text2)">יתרה זמינה בכל תיקי הלקוח</b><b style="color:${clientTrustAvailable<0?'var(--danger)':'var(--success)'}">₪${clientTrustAvailable.toLocaleString()}</b></div>
      ${clientTrustWithBalance.map(({c,trust})=>`<div class="fin-row" style="cursor:pointer" onclick="openCaseDetail('${c.id}')">
        <div style="font-size:12px;color:var(--text2)">${escapeHtml(c.name)}</div>
        <div style="font-size:12px;font-weight:600;color:${trust.available<0?'var(--danger)':'var(--text2)'}">₪${trust.available.toLocaleString()}</div>
      </div>`).join('')}
    </div>`:''}

    <div class="card" style="margin-bottom:16px">
      <div class="card-title">תשלומים (${allPayments.length})</div>
      ${allPayments.length?allPayments.map(p=>{
        const pc=db.cases.find(c=>c.id===p.caseId);
        return `<div class="fin-row">
          <div>
            <div style="font-weight:500;color:var(--navy)">₪${p.amount.toLocaleString()}</div>
            <div style="font-size:11px;color:var(--text3)">${p.type==='debt'?'גבייה':p.type==='retainer'?'מקדמה':'הוצאה'} | ${escapeHtml(p.method||'')}</div>
            ${pc?`<div style="font-size:11px;color:var(--accent-text)">${escapeHtml(pc.name)}</div>`:''}
          </div>
          <div style="text-align:left">
            <div style="font-size:12px;color:var(--text2)">${p.date||''}</div>
            ${p.note?`<div style="font-size:11px;color:var(--text3)">${escapeHtml(p.note)}</div>`:''}
          </div>
        </div>`;
      }).join('')+'<div class="fin-row" style="margin-top:8px"><b style="color:var(--text2)">סה"כ גבוי</b><b style="color:var(--success)">₪'+totalCollected.toLocaleString()+'</b></div>':'<div class="empty" style="padding:16px">אין תשלומים</div>'}
    </div>

    <div class="card">
      <div class="card-title">דיונים ואירועים (${allEvents.length})</div>
      ${allEvents.length?allEvents.map(e=>{
        const ec=db.cases.find(c=>c.id===e.caseId);
        return `<div class="task-item">
          <div style="width:38px;height:38px;border-radius:8px;background:var(--accent-dim);display:flex;flex-direction:column;align-items:center;justify-content:center;flex-shrink:0">
            <div style="font-size:13px;font-weight:700;color:var(--accent-text)">${(e.date||'').split('-')[2]||''}</div>
            <div style="font-size:9px;color:var(--text3)">${monthHE((e.date||'').split('-')[1])}</div>
          </div>
          <div style="flex:1">
            <div style="font-weight:500;color:var(--navy)">${escapeHtml(e.title)}</div>
            <div style="font-size:11px;color:var(--text3)">${escapeHtml(e.type||'')} ${e.location?'| '+escapeHtml(e.location):''} ${e.time?'| '+escapeHtml(e.time):''}</div>
            ${ec?`<div style="font-size:11px;color:var(--accent-text);cursor:pointer" onclick="openCaseDetail('${ec.id}')">${escapeHtml(ec.name)}</div>`:''}
          </div>
        </div>`;
      }).join(''):'<div class="empty" style="padding:16px">אין אירועים</div>'}
    </div>
  `;
  document.querySelectorAll('.panel').forEach(p=>p.classList.remove('active'));
  document.querySelectorAll('.nav-item').forEach(n=>n.classList.remove('active'));
  document.getElementById('panel-client-detail').classList.add('active');
  document.querySelectorAll('.nav-item')[2].classList.add('active');
  currentPanel='client-detail';
}

// ===== TASKS =====
function saveTask(){
  const text=document.getElementById('task-text').value.trim();
  if(!text){notify('נא להזין תיאור');return;}
  db.tasks.unshift({id:uid(),text,due:document.getElementById('task-due').value,caseId:document.getElementById('task-case').value,priority:document.getElementById('task-priority').value,notes:document.getElementById('task-notes').value.trim(),done:false});
  saveDB();closeModal('modal-task');notify('משימה נוספה! ✓');renderTasks();
}

function toggleTask(id,inDetail=false){
  const t=db.tasks.find(x=>x.id===id);
  if(t){t.done=!t.done;t.completedAt=t.done?new Date().toISOString():null;saveDB();}
  if(inDetail) reopenCaseDetailKeepingTab(currentCaseId);
  else renderTasks();
  if(currentPanel==='dashboard') renderDashboard();
}

// Every "task-cb" checkbox is a styled <div>, not a real <input type=checkbox> (the
// custom checkmark/coloring is easier this way) — role/aria-checked/tabindex make it
// identify as a checkbox to a screen reader, and the delegated keydown listener
// below (added once, near the other document-level listeners) gives it Enter/Space
// keyboard activation, since a plain div with onclick otherwise only responds to a
// mouse/touch click.
function taskCbHtml(t, inDetail){
  return `<div class="task-cb ${t.done?'done':''}" role="checkbox" aria-checked="${!!t.done}" tabindex="0" onclick="toggleTask('${t.id}'${inDetail?',true':''})">${t.done?'✓':''}</div>`;
}

function renderTasks(){
  const filterCase=document.getElementById('tasks-filter')?document.getElementById('tasks-filter').value:'';
  let allTasks=filterCase?db.tasks.filter(t=>t.caseId===filterCase):db.tasks;
  const open=allTasks.filter(t=>!t.done).sort((a,b)=>{
    const prio={urgent:0,normal:1,low:2};
    if(prio[a.priority]!==prio[b.priority]) return prio[a.priority]-prio[b.priority];
    return (a.due||'9999')>(b.due||'9999')?1:-1;
  });
  const done=allTasks.filter(t=>t.done).slice(0,20);
  const today=localDateISO(new Date());
  document.getElementById('tasks-open-count').textContent=`(${open.length})`;
  const row=t=>{
    const c=t.caseId?db.cases.find(x=>x.id===t.caseId):null;
    const ov=t.due&&t.due<today&&!t.done;
    return `<div class="task-item">
      ${taskCbHtml(t)}
      <div class="prio-dot prio-${t.priority||'normal'}"></div>
      <div style="flex:1">
        <div class="task-text ${t.done?'done':''}">${escapeHtml(t.text)}</div>
        ${c?`<div style="font-size:11px;color:var(--text3)">${escapeHtml(c.name)}</div>`:''}
        ${t.notes&&!t.done?`<div style="font-size:11px;color:var(--text3)">${escapeHtml(t.notes)}</div>`:''}
      </div>
      ${t.due?`<div class="task-meta ${(ov||t.priority==='urgent')&&!t.done?'urgent':''}">${t.due}</div>`:''}
      <button class="btn btn-sm" style="color:var(--danger);border:none;padding:2px 6px;font-size:12px" onclick="delTask('${t.id}')">✕</button>
    </div>`;
  };
  document.getElementById('tasks-open').innerHTML=open.length?open.map(row).join(''):'<div class="empty" style="padding:16px">ריק ✓</div>';
  document.getElementById('tasks-done').innerHTML=done.length?done.map(row).join(''):'<div class="empty" style="padding:16px">ריק</div>';
}

async function delTask(id,inDetail=false){if(!await customConfirm('למחוק את המשימה?',{danger:true,okText:'מחק',title:'מחיקת משימה'}))return;db.tasks=db.tasks.filter(t=>t.id!==id);saveDB();if(inDetail)reopenCaseDetailKeepingTab(currentCaseId);else renderTasks();}

// ===== CALENDAR =====
let calDate=new Date();
const HE_MONTHS=['ינואר','פברואר','מרץ','אפריל','מאי','יוני','יולי','אוגוסט','ספטמבר','אוקטובר','נובמבר','דצמבר'];

function renderCalendar(){
  const y=calDate.getFullYear(),m=calDate.getMonth();
  document.getElementById('cal-title').textContent=`יומן – ${HE_MONTHS[m]} ${y}`;
  const first=new Date(y,m,1).getDay(),days=new Date(y,m+1,0).getDate();
  const today=new Date();
  const evtDays=new Set(db.events.filter(e=>{if(!e.date)return false;const p=e.date.split('-');return +p[0]===y&&+p[1]-1===m;}).map(e=>+e.date.split('-')[2]));
  let h=['א׳','ב׳','ג׳','ד׳','ה׳','ו׳','ש׳'].map(d=>`<div class="cal-day-name">${d}</div>`).join('');
  for(let i=0;i<first;i++) h+=`<div class="cal-cell"></div>`;
  for(let d=1;d<=days;d++){
    const isT=d===today.getDate()&&m===today.getMonth()&&y===today.getFullYear();
    const dd=String(d).padStart(2,'0'), mm=String(m+1).padStart(2,'0');
    h+=`<div class="cal-cell ${isT?'today':''} ${evtDays.has(d)?'has-event':''}" onclick="calDayClick('${y}-${mm}-${dd}')">${d}</div>`;
  }
  document.getElementById('cal-grid').innerHTML=h;

  const yStr=String(y),mStr=String(m+1).padStart(2,'0');
  const monthEvts=db.events.filter(e=>(e.date||'').startsWith(yStr+'-'+mStr)).sort((a,b)=>a.date>b.date?1:-1);
  document.getElementById('events-month').innerHTML=monthEvts.length?monthEvts.map(eventRow).join(''):'<div class="empty" style="padding:12px">אין אירועים החודש</div>';

  const now=localDateISO(new Date());
  const up=db.events.filter(e=>e.date>=now).sort((a,b)=>a.date>b.date?1:-1).slice(0,5);
  document.getElementById('events-list').innerHTML=up.length?up.map(eventRow).join(''):'<div class="empty">אין אירועים קרובים</div>';
}

function eventRow(e) {
  const c=e.caseId?db.cases.find(x=>x.id===e.caseId):null;
  return `<div class="task-item">
    <div style="width:38px;height:38px;border-radius:8px;background:var(--accent-dim);display:flex;flex-direction:column;align-items:center;justify-content:center;flex-shrink:0">
      <div style="font-size:13px;font-weight:700;color:var(--accent-text)">${(e.date||'').split('-')[2]||''}</div>
      <div style="font-size:9px;color:var(--text3)">${monthHE((e.date||'').split('-')[1])}</div>
    </div>
    <div style="flex:1">
      <div style="font-weight:500;color:var(--navy)">${escapeHtml(e.title)}</div>
      <div style="font-size:11px;color:var(--text3)">${escapeHtml(e.type||'')} ${e.location?'| '+escapeHtml(e.location):''} ${e.time?'| '+escapeHtml(e.time):''}</div>
      ${c?`<div style="font-size:11px;color:var(--accent-text);cursor:pointer;display:flex;align-items:center;gap:5px" onclick="openCaseDetail('${c.id}')">${escapeHtml(c.name)}${c.caseSubNumber?`<span style="font-size:10px;background:var(--accent-dim);border-radius:4px;padding:1px 5px;font-weight:700">${escapeHtml(c.caseSubNumber)}</span>`:''}</div>`:''}
    </div>
    <button class="btn btn-sm" style="color:var(--danger);border:none;padding:2px 6px" onclick="delEvent('${e.id}')">✕</button>
  </div>`;
}

function calDayClick(dateStr) {
  openModal('modal-event');
  document.getElementById('event-date').value=dateStr;
}

function calMove(d){
  // Don't use calDate.setMonth() directly — it preserves the current day-of-month,
  // so e.g. moving back a month from the 31st lands on a nonexistent day and JS
  // silently rolls forward into the following month instead. Pin to the 1st first.
  calDate=new Date(calDate.getFullYear(),calDate.getMonth()+d,1);
  renderCalendar();
}
function calToday(){calDate=new Date();renderCalendar();}

function saveEvent(){
  const title=document.getElementById('event-title').value.trim();
  const date=document.getElementById('event-date').value;
  if(!title||!date){notify('נא למלא כותרת ותאריך');return;}
  db.events.push({id:uid(),title,date,time:document.getElementById('event-time').value,location:document.getElementById('event-location').value.trim(),type:document.getElementById('event-type').value,caseId:document.getElementById('event-case').value,notes:document.getElementById('event-notes').value.trim()});
  saveDB();closeModal('modal-event');notify('אירוע נוסף! ✓');renderCalendar();
}

async function delEvent(id,inDetail=false){if(!await customConfirm('למחוק את האירוע מהיומן?',{danger:true,okText:'מחק',title:'מחיקת אירוע'}))return;db.events=db.events.filter(e=>e.id!==id);saveDB();if(inDetail)reopenCaseDetailKeepingTab(currentCaseId);else renderCalendar();}

// ===== FINANCE =====
function savePayment(){
  const amount=parseFloat(document.getElementById('pay-amount').value);
  if(!amount||amount<=0){notify('נא להזין סכום');return;}
  const eid=document.getElementById('pay-edit-id').value;
  const caseId=document.getElementById('pay-case').value;
  const payData={caseId,amount,date:document.getElementById('pay-date').value,method:document.getElementById('pay-method').value,type:document.getElementById('pay-type').value,note:document.getElementById('pay-note').value.trim()};
  if(eid) {
    const i=db.payments.findIndex(p=>p.id===eid);
    if(i>=0) {
      const old=db.payments[i];
      if(old.caseId&&old.type==='debt'){const oc=db.cases.find(x=>x.id===old.caseId);if(oc)oc.collected=Math.max(0,(oc.collected||0)-old.amount);}
      db.payments[i]={...db.payments[i],...payData};
    }
  } else {
    db.payments.push({id:uid(),...payData});
  }
  if(caseId&&payData.type==='debt'){const c=db.cases.find(x=>x.id===caseId);if(c)c.collected=(c.collected||0)+amount;}
  saveDB();closeModal('modal-payment');notify(eid?'תשלום עודכן! ✓':'תשלום נרשם! ✓');
  if(currentPanel==='case-detail') reopenCaseDetailKeepingTab(currentCaseId); else renderFinance();
}

function editPayment(id){
  const p=db.payments.find(x=>x.id===id);if(!p)return;
  populateSelects();
  document.getElementById('pay-edit-id').value=p.id;
  document.getElementById('pay-modal-title').textContent='עריכת תשלום';
  document.getElementById('pay-case').value=p.caseId||'';
  document.getElementById('pay-amount').value=p.amount;
  document.getElementById('pay-date').value=p.date||'';
  document.getElementById('pay-method').value=p.method||'העברה בנקאית';
  document.getElementById('pay-type').value=p.type||'debt';
  document.getElementById('pay-note').value=p.note||'';
  document.getElementById('modal-payment').classList.add('open');
}

async function delPayment(id){
  const p=db.payments.find(x=>x.id===id);
  if(!p) return;
  if(!await customConfirm(`למחוק את התשלום על סך ₪${Number(p.amount||0).toLocaleString('he-IL')}? הסכום ייגרע מהנגבה בתיק.`,{danger:true,okText:'מחק תשלום',title:'מחיקת תשלום'}))return;
  if(p&&p.caseId&&p.type==='debt'){const c=db.cases.find(x=>x.id===p.caseId);if(c)c.collected=Math.max(0,(c.collected||0)-p.amount);}
  db.payments=db.payments.filter(x=>x.id!==id);
  saveDB();notify('תשלום נמחק');
  if(currentPanel==='case-detail') reopenCaseDetailKeepingTab(currentCaseId); else renderFinance();
}

// ===== TRUST ACCOUNTING actions (see caseTrustTotals/trustTabHtml above) =====
let trustDepositReceiptFile=null, trustExpenseReceiptFile=null, trustSaveBusy=false;

function openTrustDeposit(caseId){
  document.getElementById('trust-dep-case-id').value=caseId;
  document.getElementById('trust-dep-amount').value='';
  document.getElementById('trust-dep-date').value=localDateISO(new Date());
  document.getElementById('trust-dep-source').value='';
  document.getElementById('trust-dep-method').value='העברה בנקאית';
  document.getElementById('trust-dep-reference').value='';
  document.getElementById('trust-dep-desc').value='';
  document.getElementById('trust-dep-notes').value='';
  trustDepositReceiptFile=null;
  document.getElementById('trust-dep-file-info').style.display='none';
  openModal('modal-trust-deposit');
}
async function pickTrustDepositReceipt(){
  const result=await Platform.pickFile();
  if(!result) return;
  trustDepositReceiptFile=result;
  const info=document.getElementById('trust-dep-file-info');
  info.style.display='block'; info.textContent='✓ '+result.filename;
}
async function saveTrustDeposit(){
  if(trustSaveBusy) return;
  const caseId=document.getElementById('trust-dep-case-id').value;
  const c=db.cases.find(x=>x.id===caseId);
  if(!c) return;
  const amount=parseFloat(document.getElementById('trust-dep-amount').value);
  if(!amount||amount<=0){notify('נא להזין סכום הפקדה');return;}
  trustSaveBusy=true;
  try{
    let receiptFilePath=null, receiptFilename=null;
    if(trustDepositReceiptFile){
      receiptFilePath=await Platform.saveFile({buffer:trustDepositReceiptFile.buffer,filename:trustDepositReceiptFile.filename});
      receiptFilename=trustDepositReceiptFile.filename;
    }
    const user=await Platform.getUser().catch(()=>null);
    db.trustTransactions.push({
      id:uid(), caseId, type:'deposit', amount,
      date:document.getElementById('trust-dep-date').value||localDateISO(new Date()),
      source:document.getElementById('trust-dep-source').value.trim(),
      method:document.getElementById('trust-dep-method').value,
      reference:document.getElementById('trust-dep-reference').value.trim(),
      description:document.getElementById('trust-dep-desc').value.trim(),
      notes:document.getElementById('trust-dep-notes').value.trim(),
      receiptFilePath, receiptFilename, status:'paid',
      createdBy:user?user.email:'', createdAt:new Date().toISOString()
    });
    saveDB();
    closeModal('modal-trust-deposit');
    notify('ההפקדה נרשמה בנאמנות ✓');
    trustDepositReceiptFile=null;
    if(currentPanel==='case-detail'&&currentCaseId===caseId) reopenCaseDetailKeepingTab(caseId);
  }catch(e){
    notify('שגיאה: '+e.message);
  }finally{
    trustSaveBusy=false;
  }
}

function openTrustExpense(caseId){
  document.getElementById('trust-exp-case-id').value=caseId;
  document.getElementById('trust-exp-amount').value='';
  document.getElementById('trust-exp-date').value=localDateISO(new Date());
  document.getElementById('trust-exp-cat').value=TRUST_EXPENSE_CATEGORIES[0];
  document.getElementById('trust-exp-payee').value='';
  document.getElementById('trust-exp-method').value='העברה בנקאית';
  document.getElementById('trust-exp-reference').value='';
  document.getElementById('trust-exp-desc').value='';
  document.getElementById('trust-exp-notes').value='';
  document.getElementById('trust-exp-status').value='paid';
  trustExpenseReceiptFile=null;
  document.getElementById('trust-exp-file-info').style.display='none';
  const trust=caseTrustTotals(caseId);
  document.getElementById('trust-exp-balance-hint').textContent=`יתרה זמינה כרגע: ₪${trust.available.toLocaleString()}`;
  openModal('modal-trust-expense');
}
async function pickTrustExpenseReceipt(){
  const result=await Platform.pickFile();
  if(!result) return;
  trustExpenseReceiptFile=result;
  const info=document.getElementById('trust-exp-file-info');
  info.style.display='block'; info.textContent='✓ '+result.filename;
}
async function saveTrustExpense(){
  if(trustSaveBusy) return;
  const caseId=document.getElementById('trust-exp-case-id').value;
  const c=db.cases.find(x=>x.id===caseId);
  if(!c) return;
  const amount=parseFloat(document.getElementById('trust-exp-amount').value);
  if(!amount||amount<=0){notify('נא להזין סכום הוצאה');return;}
  const status=document.getElementById('trust-exp-status').value;
  let overrideReason='';
  const trust=caseTrustTotals(caseId);
  if(amount>trust.available){
    const proceed=await customConfirm(
      `היתרה הזמינה בנאמנות בתיק זה היא ₪${trust.available.toLocaleString()}. ההוצאה המבוקשת (₪${amount.toLocaleString()}) חורגת ממנה — היתרה לאחריה תהיה ₪${(trust.available-amount).toLocaleString()}. להמשיך בכל זאת?`,
      {danger:true, okText:'כן, אשר חריגה', title:'חריגה מיתרת נאמנות'}
    );
    if(!proceed) return;
    overrideReason=prompt('נא לציין סיבה לאישור החריגה מהיתרה:')||'';
    if(!overrideReason.trim()){notify('יש לציין סיבה לאישור החריגה');return;}
  }
  trustSaveBusy=true;
  try{
    let receiptFilePath=null, receiptFilename=null;
    if(trustExpenseReceiptFile){
      receiptFilePath=await Platform.saveFile({buffer:trustExpenseReceiptFile.buffer,filename:trustExpenseReceiptFile.filename});
      receiptFilename=trustExpenseReceiptFile.filename;
    }
    const user=await Platform.getUser().catch(()=>null);
    db.trustTransactions.push({
      id:uid(), caseId, type:'expense', amount,
      date:document.getElementById('trust-exp-date').value||localDateISO(new Date()),
      category:document.getElementById('trust-exp-cat').value,
      payee:document.getElementById('trust-exp-payee').value.trim(),
      method:document.getElementById('trust-exp-method').value,
      reference:document.getElementById('trust-exp-reference').value.trim(),
      description:document.getElementById('trust-exp-desc').value.trim(),
      notes:document.getElementById('trust-exp-notes').value.trim(),
      receiptFilePath, receiptFilename, status, overrideReason,
      createdBy:user?user.email:'', createdAt:new Date().toISOString()
    });
    saveDB();
    closeModal('modal-trust-expense');
    notify('ההוצאה נרשמה ✓');
    trustExpenseReceiptFile=null;
    if(currentPanel==='case-detail'&&currentCaseId===caseId) reopenCaseDetailKeepingTab(caseId);
  }catch(e){
    notify('שגיאה: '+e.message);
  }finally{
    trustSaveBusy=false;
  }
}

// Reversal, not deletion — the transaction stays visible (struck through, excluded
// from the balance) with who/when/why, instead of silently disappearing from history.
async function reverseTrustTransaction(caseId, txId){
  const t=(db.trustTransactions||[]).find(x=>x.id===txId);
  if(!t) return;
  if(!await customConfirm('לבטל תנועה זו? היא תישאר בהיסטוריה אך לא תיספר יותר ביתרה.',{danger:true,okText:'בטל תנועה',title:'ביטול תנועה'})) return;
  const reason=prompt('נא לציין סיבה לביטול התנועה:');
  if(reason===null) return;
  if(!reason.trim()){notify('יש לציין סיבה לביטול');return;}
  const user=await Platform.getUser().catch(()=>null);
  t.status='reversed';
  t.reversedBy=user?user.email:'';
  t.reversedAt=new Date().toISOString();
  t.reversedReason=reason.trim();
  saveDB();
  notify('התנועה בוטלה');
  if(currentPanel==='case-detail'&&currentCaseId===caseId) reopenCaseDetailKeepingTab(caseId);
}

function exportTrustLedger(caseId){
  const c=db.cases.find(x=>x.id===caseId);
  if(!c) return;
  const trust=caseTrustTotals(caseId);
  const chrono=trust.all.slice().sort((a,b)=>(a.date||'')<(b.date||'')?-1:(a.date||'')>(b.date||'')?1:0);
  let txt=`כרטסת כספי נאמנות – ${c.name}\n${'─'.repeat(40)}\n\n`;
  let running=0;
  chrono.forEach(t=>{
    running+=trustLedgerDelta(t);
    txt+=`${t.date||''} | ${TRUST_TX_LABELS[t.type]||t.type} | ${t.category||t.source||''} | ${t.description||''}${t.payee?' ('+t.payee+')':''} | ₪${(t.amount||0).toLocaleString()} | יתרה: ₪${running.toLocaleString()}${t.status==='reversed'?' [בוטל: '+(t.reversedReason||'')+']':t.status==='cancelled'?' [בוטל]':t.status==='draft'?' [טיוטה]':t.status==='pending'?' [ממתין]':''}\n`;
  });
  txt+=`\nיתרה זמינה נוכחית: ₪${trust.available.toLocaleString()}\n`;
  if(trust.reserved) txt+=`שמור להוצאה עתידית: ₪${trust.reserved.toLocaleString()}\n`;
  const ta=document.createElement('textarea');
  ta.value=txt;
  ta.style.position='fixed';ta.style.opacity='0';
  document.body.appendChild(ta);ta.select();
  try{document.execCommand('copy');notify('הכרטסת הועתקה ✓');}catch(e){notify('שגיאה בהעתקה');}
  document.body.removeChild(ta);
}

function renderFinance(){
  const totalDebt=db.cases.filter(c=>c.status!=='closed').reduce((s,c)=>s+(c.amount||0),0);
  const totalCollected=db.payments.filter(p=>p.type==='debt').reduce((s,p)=>s+p.amount,0);
  const expectedFees=db.cases.filter(c=>c.status!=='closed').reduce((s,c)=>s+calcExpectedFee(c),0);
  const collectedFees=db.cases.reduce((s,c)=>s+calcCollectedFee(c),0);
  document.getElementById('fin-total-debt').textContent='₪'+totalDebt.toLocaleString();
  document.getElementById('fin-total-collected').textContent='₪'+totalCollected.toLocaleString();
  document.getElementById('fin-expected-fee').textContent='₪'+expectedFees.toLocaleString();
  document.getElementById('fin-collected-fee').textContent='₪'+collectedFees.toLocaleString();

  // ── Monthly chart (last 6 months) ──
  const heM=['ינו','פבר','מרץ','אפר','מאי','יונ','יול','אוג','ספט','אוק','נוב','דצמ'];
  const now=new Date();
  const months=[];
  for(let i=5;i>=0;i--){
    const d=new Date(now.getFullYear(),now.getMonth()-i,1);
    months.push({key:localMonthKey(d),label:heM[d.getMonth()]});
  }
  const monthData=months.map(({key,label})=>{
    const collected=db.payments.filter(p=>p.type==='debt'&&(p.date||'').startsWith(key)).reduce((s,p)=>s+p.amount,0);
    const monthEnd=key+'-31';
    const debtByMonth=db.cases.filter(c=>heToISO(c.opened||'')<=monthEnd).reduce((s,c)=>s+(c.amount||0),0);
    const collectedToDate=db.payments.filter(p=>p.type==='debt'&&(p.date||'')<=monthEnd).reduce((s,p)=>s+p.amount,0);
    const outstanding=Math.max(0,debtByMonth-collectedToDate);
    return {key,label,collected,outstanding};
  });
  const maxVal=Math.max(...monthData.map(d=>Math.max(d.collected,d.outstanding)),1);
  const BAR_H=100;
  document.getElementById('fin-chart').innerHTML=`
    <div style="display:flex;align-items:flex-end;gap:8px;height:${BAR_H}px;border-bottom:1px solid var(--border);margin-bottom:0">
      ${monthData.map(d=>{
        const ch=Math.max(2,Math.round((d.collected/maxVal)*BAR_H));
        const oh=Math.max(2,Math.round((d.outstanding/maxVal)*BAR_H));
        return `<div style="flex:1;display:flex;align-items:flex-end;gap:2px;height:100%">
          <div class="has-tooltip" data-tip="גבוי: ₪${d.collected.toLocaleString()}" style="flex:1;height:${ch}px;background:var(--success);border-radius:3px 3px 0 0;opacity:0.85;position:relative;cursor:default"></div>
          <div class="has-tooltip" data-tip="יתרת חוב: ₪${d.outstanding.toLocaleString()}" style="flex:1;height:${oh}px;background:var(--danger-border);border-radius:3px 3px 0 0;position:relative;cursor:default"></div>
        </div>`;
      }).join('')}
    </div>
    <div style="display:flex;gap:8px;margin-bottom:10px">
      ${monthData.map(d=>`<div style="flex:1;text-align:center;font-size:10px;color:var(--text3);padding-top:5px">${d.label}</div>`).join('')}
    </div>
    <div style="display:flex;gap:16px;font-size:11px;color:var(--text3)">
      <span style="display:flex;align-items:center;gap:5px"><span style="width:10px;height:10px;border-radius:2px;background:var(--success);display:inline-block"></span>גבוי</span>
      <span style="display:flex;align-items:center;gap:5px"><span style="width:10px;height:10px;border-radius:2px;background:var(--danger-border);display:inline-block"></span>יתרת חוב</span>
    </div>`;

  // ── Cases financial list ──
  document.getElementById('fin-cases-list').innerHTML=db.cases.filter(c=>c.status!=='closed').map(c=>{
    const cPay=db.payments.filter(p=>p.caseId===c.id&&p.type==='debt').reduce((s,p)=>s+p.amount,0);
    const pct=c.amount?Math.round(cPay/c.amount*100):0;
    return `<div class="fin-row" onclick="openCaseDetail('${c.id}')" style="cursor:pointer">
      <div><div style="font-weight:500;color:var(--navy);font-size:13px">${escapeHtml(c.name)}</div>
        <div style="font-size:11px;color:var(--text3)">חוב: ₪${(c.amount||0).toLocaleString()} | שכ"ט: ${feeTypeLabel(c)}</div>
        <div class="progress-wrap" style="margin-top:4px;width:120px"><div class="progress-fill" style="width:${Math.min(pct,100)}%"></div></div>
      </div>
      <div style="text-align:left">
        <div style="color:var(--success);font-weight:600">₪${cPay.toLocaleString()}</div>
        <div style="font-size:11px;color:var(--text3)">${pct}% גבוי</div>
      </div>
    </div>`;
  }).join('')||'<div class="empty">אין תיקים פעילים</div>';

  // ── Recent payments ──
  document.getElementById('fin-payments-list').innerHTML=db.payments.slice(-10).reverse().map(p=>{
    const c=p.caseId?db.cases.find(x=>x.id===p.caseId):null;
    const typeMap={debt:'גבייה',retainer:'מקדמה',expense:'הוצאה'};
    return `<div class="fin-row">
      <div><div style="font-weight:600;color:${p.type==='expense'?'var(--danger)':'var(--success)'}">₪${p.amount.toLocaleString()}</div>
        <div style="font-size:11px;color:var(--text3)">${escapeHtml(typeMap[p.type]||p.type)} | ${escapeHtml(p.method||'')}</div>
        ${c?`<div style="font-size:11px;color:var(--text3)">${escapeHtml(c.name)}</div>`:''}
      </div>
      <div style="display:flex;align-items:center;gap:6px">
        <div style="text-align:left"><div style="font-size:12px;color:var(--text2)">${p.date||''}</div><div style="font-size:11px;color:var(--text3)">${escapeHtml(p.note||'')}</div></div>
        <button class="btn btn-sm" onclick="editPayment('${p.id}')">✏</button>
        <button class="btn btn-sm" style="color:var(--danger);border:none;padding:2px 6px" onclick="delPayment('${p.id}')">✕</button>
      </div>
    </div>`;
  }).join('')||'<div class="empty">אין תשלומים</div>';

  // ── Fee report per case ──
  const feeRows=db.cases.map(c=>{
    const cPay=db.payments.filter(p=>p.caseId===c.id&&p.type==='debt').reduce((s,p)=>s+p.amount,0);
    const expFee=Math.round(calcExpectedFee(c));
    const actFee=Math.round(calcCollectedFee(c));
    const delta=actFee-expFee;
    const smap={active:'פעיל',urgent:'דחוף',pending:'ממתין',closed:'סגור'};
    return `<div class="fin-row" onclick="openCaseDetail('${c.id}')" style="cursor:pointer">
      <div style="flex:2;min-width:0">
        <div style="font-weight:500;color:var(--navy);white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${escapeHtml(c.name)}</div>
        <div style="font-size:11px;color:var(--text3)">${escapeHtml(smap[c.status]||c.status)} | ${escapeHtml(feeTypeLabel(c))}</div>
      </div>
      <div style="flex:1;text-align:left">
        <div style="font-size:10px;color:var(--text3)">שכ"ט צפוי</div>
        <div style="color:var(--warning);font-weight:600;font-size:13px">₪${expFee.toLocaleString()}</div>
      </div>
      <div style="flex:1;text-align:left">
        <div style="font-size:10px;color:var(--text3)">שכ"ט גבוי</div>
        <div style="color:var(--success);font-weight:600;font-size:13px">₪${actFee.toLocaleString()}</div>
      </div>
      <div style="flex:1;text-align:left">
        <div style="font-size:10px;color:var(--text3)">הפרש</div>
        <div style="color:${delta>=0?'var(--success)':'var(--danger)'};font-weight:600;font-size:13px">${delta>=0?'+':''}₪${delta.toLocaleString()}</div>
      </div>
    </div>`;
  });
  document.getElementById('fin-fee-report').innerHTML=feeRows.join('')||'<div class="empty">אין תיקים</div>';
}

function exportFinanceSummary(){
  const totalDebt=db.cases.filter(c=>c.status!=='closed').reduce((s,c)=>s+(c.amount||0),0);
  const totalCollected=db.payments.filter(p=>p.type==='debt').reduce((s,p)=>s+p.amount,0);
  const totalRetainer=db.payments.filter(p=>p.type==='retainer').reduce((s,p)=>s+p.amount,0);
  const totalExpenses=db.payments.filter(p=>p.type==='expense').reduce((s,p)=>s+p.amount,0);
  const heML=['ינואר','פברואר','מרץ','אפריל','מאי','יוני','יולי','אוגוסט','ספטמבר','אוקטובר','נובמבר','דצמבר'];
  const now=new Date();
  let txt=`דוח כספי – ${now.toLocaleDateString('he-IL')}\n${'='.repeat(40)}\n\n`;
  txt+=`סיכום כללי:\n`;
  txt+=`  סה"כ חוב בטיפול:  ₪${totalDebt.toLocaleString()}\n`;
  txt+=`  סה"כ גבוי:         ₪${totalCollected.toLocaleString()}\n`;
  txt+=`  מקדמות:            ₪${totalRetainer.toLocaleString()}\n`;
  txt+=`  הוצאות:            ₪${totalExpenses.toLocaleString()}\n\n`;
  txt+=`גבייה חודשית (6 חודשים אחרונים):\n`;
  for(let i=5;i>=0;i--){
    const d=new Date(now.getFullYear(),now.getMonth()-i,1);
    const key=localMonthKey(d);
    const mc=db.payments.filter(p=>p.type==='debt'&&(p.date||'').startsWith(key)).reduce((s,p)=>s+p.amount,0);
    txt+=`  ${heML[d.getMonth()]} ${d.getFullYear()}: ₪${mc.toLocaleString()}\n`;
  }
  txt+=`\nדוח שכר טרחה לפי תיק:\n${'─'.repeat(40)}\n`;
  db.cases.forEach(c=>{
    const cPay=db.payments.filter(p=>p.caseId===c.id&&p.type==='debt').reduce((s,p)=>s+p.amount,0);
    const expFee=Math.round(calcExpectedFee(c));
    const actFee=Math.round(calcCollectedFee(c));
    const smap={active:'פעיל',urgent:'דחוף',pending:'ממתין',closed:'סגור'};
    txt+=`\n  ${c.name} [${smap[c.status]||c.status}]\n`;
    txt+=`    חוב: ₪${(c.amount||0).toLocaleString()} | גבוי: ₪${cPay.toLocaleString()}\n`;
    txt+=`    שכ"ט צפוי: ₪${expFee.toLocaleString()} | שכ"ט גבוי: ₪${actFee.toLocaleString()}\n`;
  });
  const ta=document.createElement('textarea');
  ta.value=txt;
  ta.style.position='fixed';ta.style.opacity='0';
  document.body.appendChild(ta);ta.select();
  try{document.execCommand('copy');notify('הדוח הועתק ✓');}catch(e){notify('שגיאה בהעתקה');}
  document.body.removeChild(ta);
}

// ===== OFFICE ANALYTICS =====
// Rolling windows rather than calendar-boundary ones (a "week" is the last 7 days, not
// "since Sunday") — simpler to reason about and avoids an empty-looking chart right
// after a calendar month/week flips over.
function analyticsPeriodStart(period) {
  if (period === 'all') return '0000-01-01';
  const days = period === 'month' ? 30 : period === 'quarter' ? 90 : 7;
  const d = new Date(); d.setDate(d.getDate() - days);
  return localDateISO(d);
}

// Single-series bar chart, same hand-rolled div-bars approach as renderFinance()'s
// fin-chart (no charting library in this project) — reused here for two independent
// one-metric-per-week trends instead of one two-series chart, since hours and ₪ don't
// share a meaningful scale.
function weeklyBarChartHtml(buckets, values, color, formatValue) {
  const maxVal = Math.max(...values, 1);
  const BAR_H = 90;
  return `
    <div style="display:flex;align-items:flex-end;gap:6px;height:${BAR_H}px;border-bottom:1px solid var(--border)">
      ${values.map((v,i)=>{
        const h = Math.max(2, Math.round((v/maxVal)*BAR_H));
        return `<div class="has-tooltip" data-tip="${buckets[i].label}: ${formatValue(v)}" style="flex:1;height:${h}px;background:${color};border-radius:3px 3px 0 0;opacity:0.85;cursor:default"></div>`;
      }).join('')}
    </div>
    <div style="display:flex;gap:6px;margin-top:4px">
      ${buckets.map(b=>`<div style="flex:1;text-align:center;font-size:9px;color:var(--text3)">${b.label}</div>`).join('')}
    </div>`;
}

function lastNWeekBuckets(n) {
  const buckets=[];
  const today=new Date();
  for (let i=n-1;i>=0;i--) {
    const end=new Date(today); end.setDate(end.getDate()-i*7);
    const start=new Date(end); start.setDate(start.getDate()-6);
    buckets.push({ startISO: localDateISO(start), endISO: localDateISO(end), label: `${start.getDate()}/${start.getMonth()+1}` });
  }
  return buckets;
}

function renderAnalytics() {
  const period = document.getElementById('analytics-period').value;
  const startISO = analyticsPeriodStart(period);
  const todayISO = localDateISO(new Date());

  const newCases = db.cases.filter(c => heToISO(c.opened||'') >= startISO);
  const closedCases = db.cases.filter(c => c.closedAt && localDateISO(new Date(c.closedAt)) >= startISO);
  const eventsInPeriod = db.events.filter(e => (e.date||'') >= startISO && (e.date||'') <= todayISO);
  const collectedInPeriod = db.payments.filter(p => p.type==='debt' && (p.date||'') >= startISO).reduce((s,p)=>s+p.amount,0);
  const hoursInPeriodSecs = (db.timeEntries||[]).filter(t => heToISO(t.date||'') >= startISO).reduce((s,t)=>s+(t.duration||0),0);
  const tasksCompletedInPeriod = db.tasks.filter(t => t.completedAt && localDateISO(new Date(t.completedAt)) >= startISO);

  document.getElementById('an-new-cases').textContent = newCases.length;
  document.getElementById('an-closed-cases').textContent = closedCases.length;
  document.getElementById('an-events').textContent = eventsInPeriod.length;
  document.getElementById('an-collected').textContent = '₪'+collectedInPeriod.toLocaleString();
  const ah=Math.floor(hoursInPeriodSecs/3600), am=Math.floor((hoursInPeriodSecs%3600)/60);
  document.getElementById('an-hours').textContent = `${ah}:${String(am).padStart(2,'0')}`;
  document.getElementById('an-tasks-done').textContent = tasksCompletedInPeriod.length;

  // ── Weekly trend charts (always last 8 weeks, independent of the period selector
  // above — a single week's worth of weekly buckets wouldn't be a trend) ──
  const weeks = lastNWeekBuckets(8);
  const hoursByWeek = weeks.map(w => (db.timeEntries||[]).filter(t => { const iso=heToISO(t.date||''); return iso>=w.startISO && iso<=w.endISO; }).reduce((s,t)=>s+(t.duration||0),0)/3600);
  const collectedByWeek = weeks.map(w => db.payments.filter(p => p.type==='debt' && (p.date||'')>=w.startISO && (p.date||'')<=w.endISO).reduce((s,p)=>s+p.amount,0));
  document.getElementById('an-hours-chart').innerHTML = weeklyBarChartHtml(weeks, hoursByWeek, 'var(--accent2)', v=>v.toFixed(1)+' שעות');
  document.getElementById('an-collected-chart').innerHTML = weeklyBarChartHtml(weeks, collectedByWeek, 'var(--success)', v=>'₪'+Math.round(v).toLocaleString());

  // ── Needs attention (current state, not period-scoped — "is anything neglected
  // right now" doesn't become less true just because the selected period is "today") ──
  const activeCases = db.cases.filter(c=>c.status!=='closed');
  const caseAge = c => { const ld = c.diary&&c.diary.length ? c.diary[c.diary.length-1].date : c.opened; return daysSinceHE(ld); };
  const stuck = activeCases.filter(c => { const d=caseAge(c); return d!==null && d>=14 && d<30; });
  const neglected = activeCases.filter(c => { const d=caseAge(c); return d!==null && d>=30; });
  const overdueTasks = db.tasks.filter(t=>!t.done && t.due && t.due<todayISO);
  const upcomingWeek = new Date(); upcomingWeek.setDate(upcomingWeek.getDate()+7);
  const hearingsThisWeek = db.events.filter(e => e.date>=todayISO && e.date<=localDateISO(upcomingWeek));
  document.getElementById('an-attention').innerHTML = `
    <div class="fin-row" style="cursor:pointer" onclick="nav('cases',document.querySelectorAll('.nav-item')[1])"><div>⚠️ תיקים תקועים (14-29 יום ללא עדכון)</div><b style="color:var(--warning)">${stuck.length}</b></div>
    <div class="fin-row" style="cursor:pointer" onclick="nav('cases',document.querySelectorAll('.nav-item')[1])"><div>🔴 תיקים מוזנחים (30+ יום ללא עדכון)</div><b style="color:var(--danger)">${neglected.length}</b></div>
    <div class="fin-row" style="cursor:pointer" onclick="nav('tasks',document.querySelectorAll('.nav-item')[3])"><div>⏰ משימות באיחור</div><b style="color:var(--danger)">${overdueTasks.length}</b></div>
    <div class="fin-row" style="cursor:pointer" onclick="nav('calendar',document.querySelectorAll('.nav-item')[4])"><div>📅 דיונים בשבוע הקרוב</div><b style="color:var(--accent-text)">${hearingsThisWeek.length}</b></div>
  `;

  // ── Office performance ──
  const resDays = closedCases.map(c=>{
    const openISO = heToISO(c.opened||'');
    if (!openISO) return null;
    const days = Math.round((new Date(localDateISO(new Date(c.closedAt))) - new Date(openISO))/86400000);
    return days>=0 ? days : null;
  }).filter(x=>x!==null);
  const avgResDays = resDays.length ? Math.round(resDays.reduce((a,b)=>a+b,0)/resDays.length) : null;
  const totalExpectedFee = activeCases.reduce((s,c)=>s+calcExpectedFee(c),0);
  const totalCollectedFee = db.cases.reduce((s,c)=>s+calcCollectedFee(c),0);
  document.getElementById('an-performance').innerHTML = `
    <div class="fin-row"><div>ממוצע ימי טיפול לתיק שנסגר בתקופה</div><b>${avgResDays!==null?avgResDays+' ימים':'—'}</b></div>
    <div class="fin-row"><div>תיקים פעילים כרגע</div><b>${activeCases.length}</b></div>
    <div class="fin-row"><div>שכ"ט צפוי (תיקים פעילים)</div><b style="color:var(--warning)">₪${Math.round(totalExpectedFee).toLocaleString()}</b></div>
    <div class="fin-row"><div>שכ"ט שנגבה (סה"כ)</div><b style="color:var(--success)">₪${Math.round(totalCollectedFee).toLocaleString()}</b></div>
  `;
}

// ===== DOCS =====
async function pickFile(){
  const result=await Platform.pickFile();
  if(!result) return;
  selectedFile=result;
  document.getElementById('file-info').style.display='block';
  document.getElementById('file-info').textContent='✓ '+result.filename;
  if(!document.getElementById('doc-name').value) document.getElementById('doc-name').value=result.filename.replace(/\.[^.]+$/,'');
}

function getExt(name){const e=(name||'').split('.').pop().toLowerCase();if(e==='pdf')return 'pdf';if(['doc','docx'].includes(e))return 'doc';if(['xls','xlsx','csv'].includes(e))return 'xls';return 'img';}

let docSaveBusy=false;
async function saveDoc(){
  if(docSaveBusy) return;
  const name=document.getElementById('doc-name').value.trim();
  if(!name){notify('נא להזין שם מסמך');return;}
  docSaveBusy=true;
  let filePath=null;
  try {
    if(selectedFile) filePath=await Platform.saveFile({buffer:selectedFile.buffer,filename:selectedFile.filename});
  } catch(e) { notify('שגיאה: ' + e.message); docSaveBusy=false; return; }
  db.docs.unshift({id:uid(),name,cat:document.getElementById('doc-cat').value,caseId:document.getElementById('doc-case').value,notes:document.getElementById('doc-notes').value.trim(),date:new Date().toLocaleDateString('he-IL'),ext:selectedFile?getExt(selectedFile.filename):'doc',filePath,origName:selectedFile?selectedFile.filename:null});
  saveDB();closeModal('modal-doc');notify('מסמך נשמר! ✓');renderDocs();selectedFile=null;
  docSaveBusy=false;
}

function renderDocs(filter=''){
  const list=document.getElementById('docs-list');
  const empty=document.getElementById('docs-empty');
  let docs=filter?db.docs.filter(d=>d.name.includes(filter)||(d.cat||'').includes(filter)||(d.notes||'').includes(filter)):db.docs;
  if(!docs.length){list.innerHTML='';empty.style.display='block';return;}
  empty.style.display='none';
  const cats=[...new Set(docs.map(d=>d.cat))];
  list.innerHTML=cats.map(cat=>`<div class="card">
    <div class="card-title">${cat}</div>
    ${docs.filter(d=>d.cat===cat).map(d=>docItemHtml(d)).join('')}
  </div>`).join('');
}
async function delDoc(id,inDetail=false){const d0=db.docs.find(d=>d.id===id);if(!await customConfirm(`למחוק את המסמך${d0&&d0.name?' "'+d0.name+'"':''}? גם הקובץ עצמו יימחק.`,{danger:true,okText:'מחק מסמך',title:'מחיקת מסמך'}))return;if(d0&&d0.filePath)Platform.deleteDocumentFile(d0.filePath).catch(()=>{});(d0&&d0.versions||[]).forEach(v=>Platform.deleteDocumentFile(v.filePath).catch(()=>{}));db.docs=db.docs.filter(d=>d.id!==id);saveDB();if(inDetail)reopenCaseDetailKeepingTab(currentCaseId);else renderDocs();}

// Shared row markup for both the global docs panel and the in-case docs tab. Clicking
// the row opens the in-app preview (previewDoc); the ⋮ menu holds everything else —
// this is what replaced the old behavior of "פתח" forcing an immediate browser
// download of every document just to look at it.
function docItemHtml(d, opts={}) {
  const inDetail = !!opts.inDetail;
  return `<div class="doc-item" ${d.filePath?`onclick="previewDoc('${d.id}')"`:''}>
    <div class="doc-icon ${safeToken(d.ext)}">${escapeHtml((d.ext||'').toUpperCase())}</div>
    <div style="flex:1;min-width:0">
      <div style="font-size:13px;font-weight:500;color:var(--navy);overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${escapeHtml(d.name)}</div>
      <div style="font-size:11px;color:var(--text3)">${d.date||''} ${d.notes?'· '+escapeHtml(d.notes):''}</div>
    </div>
    <div class="overflow-menu-wrap anchor-left" onclick="event.stopPropagation()">
      <button class="btn btn-sm" onclick="toggleOverflowMenu(this)">⋮</button>
      <div class="overflow-menu">
        ${d.filePath?`<button onclick="closeAllOverflowMenus();previewDoc('${d.id}')">👁 פתח / הצג</button>`:''}
        <button onclick="closeAllOverflowMenus();renameDoc('${d.id}')">✏ שנה שם</button>
        <button onclick="closeAllOverflowMenus();openDocCasePicker('${d.id}','move')">↔ העבר לתיק אחר</button>
        <button onclick="closeAllOverflowMenus();openDocCasePicker('${d.id}','copy')">📋 שכפל לתיק</button>
        ${d.filePath?`<button onclick="closeAllOverflowMenus();downloadDoc('${d.id}')">⬇ הורדה למחשב</button>`:''}
        ${d.filePath&&!Platform.isMobile&&/\.docx$/i.test(d.origName||d.name||'')?`<button onclick="closeAllOverflowMenus();openInWordLinked('${d.id}')">🔗 פתח ב-Word (מקושר לאתר)</button>`:''}
        <button onclick="closeAllOverflowMenus();uploadNewVersion('${d.id}')">🔄 עדכן גרסה (אחרי עריכה)</button>
        ${(d.versions||[]).length&&typeof practiceShowVersions==='function'?`<button onclick="closeAllOverflowMenus();practiceShowVersions('${d.id}')">📚 גרסאות קודמות (${d.versions.length})</button>`:''}
        ${d.filePath?`<button onclick="closeAllOverflowMenus();shareDocVia('${d.id}','email')">📧 שלח בדוא"ל</button>`:''}
        ${d.filePath?`<button onclick="closeAllOverflowMenus();shareDocVia('${d.id}','whatsapp')">💬 שלח בוואטסאפ</button>`:''}
        <button onclick="closeAllOverflowMenus();delDoc('${d.id}'${inDetail?',true':''})" style="color:var(--danger)">🗑 מחק</button>
      </div>
    </div>
  </div>`;
}

// In-app viewer. PDFs/images and .docx (via mammoth, already bundled — see the
// batch-upload preview, which this mirrors) all render from bytes fetched via
// Platform.downloadFileBytes() and shown through a local blob: URL — NOT a signed
// URL fed straight into an <iframe>. That was the first version of this feature, and
// it turned out to still just download the file for a real uploaded PDF: a signed
// URL's Content-Type comes from what's stored on the Storage object, and every
// upload before this session set none at all (fixed separately in Platform.saveFile,
// but that only helps files uploaded AFTER the fix — see uploadNewVersion() for the
// one-time re-upload path for older files); a signed URL embedded in an <iframe> can
// also be silently blocked by response-level framing restrictions the storage
// provider sets, independent of Content-Type entirely. Fetching the bytes ourselves
// sidesteps both failure modes at once — the browser renders exactly the MIME type
// we hand it, from same-origin content we already have in hand.
// PDF rendering: a real canvas-per-page render via pdf.js, NOT an <iframe src="blob:">
// (the previous approach). Desktop Chrome/Edge/Firefox have a built-in PDF viewer
// plugin that renders an embedded blob: PDF inside an iframe just fine, but mobile
// browsers — and, critically, the Android WebView this app's mobile wrapper uses (see
// capacitor.config.json's remote-URL mode) — have no such plugin for iframe/embed
// content, so the exact same iframe just renders blank there. Confirmed as the cause
// of "I don't see the document on my phone": a canvas is plain JS-driven pixels, so it
// renders identically everywhere, independent of any browser's native PDF support.
let pdfjsLibPromise = null;
function loadPdfJs() {
  if (!pdfjsLibPromise) {
    pdfjsLibPromise = import('./vendor/pdf.min.mjs').then((lib) => {
      lib.GlobalWorkerOptions.workerSrc = 'vendor/pdf.worker.min.mjs';
      return lib;
    });
  }
  return pdfjsLibPromise;
}

// myToken guards against a second preview (a different document, or the same one via
// uploadNewVersion()'s re-open) starting while this one's pages are still rendering —
// without it, two overlapping page-render loops would both append canvases into the
// same box and interleave two documents' pages together.
async function renderPdfPages(box, buffer, myToken) {
  const pdfjsLib = await loadPdfJs();
  const pdf = await pdfjsLib.getDocument({
    data: new Uint8Array(buffer),
    cMapUrl: 'vendor/cmaps/', cMapPacked: true,
    standardFontDataUrl: 'vendor/standard_fonts/',
  }).promise;
  if (myToken !== docPreviewToken) return;
  box.innerHTML = '';
  const targetWidth = Math.min(box.clientWidth || 600, 900);
  const dpr = window.devicePixelRatio || 1;
  for (let pageNum = 1; pageNum <= pdf.numPages; pageNum++) {
    const page = await pdf.getPage(pageNum);
    if (myToken !== docPreviewToken) return;
    const scale = targetWidth / page.getViewport({ scale: 1 }).width;
    const viewport = page.getViewport({ scale: scale * dpr });
    const canvas = document.createElement('canvas');
    canvas.width = viewport.width;
    canvas.height = viewport.height;
    canvas.style.cssText = `width:100%;display:block;margin-bottom:${pageNum < pdf.numPages ? 8 : 0}px;box-shadow:0 1px 4px rgba(15,23,41,0.15)`;
    box.appendChild(canvas);
    await page.render({ canvasContext: canvas.getContext('2d'), viewport }).promise;
    if (myToken !== docPreviewToken) return;
  }
}

let docPreviewBlobUrl = null;
let docPreviewToken = 0;
async function renderPreviewBody(filePath, ext, filename) {
  const myToken = ++docPreviewToken;
  const box = document.getElementById('doc-preview-body');
  box.innerHTML = '<div class="empty">טוען...</div>';
  box.style.cssText = 'min-height:200px;max-height:70vh;overflow-y:auto';
  if (docPreviewBlobUrl) { URL.revokeObjectURL(docPreviewBlobUrl); docPreviewBlobUrl = null; }
  try {
    if (ext === 'pdf') {
      const { buffer } = await Platform.downloadFileBytes(filePath);
      if (myToken !== docPreviewToken) return true;
      await renderPdfPages(box, buffer, myToken);
    } else if (ext === 'img') {
      const { buffer } = await Platform.downloadFileBytes(filePath);
      docPreviewBlobUrl = URL.createObjectURL(new Blob([new Uint8Array(buffer)]));
      box.innerHTML = `<img src="${docPreviewBlobUrl}" style="max-width:100%;max-height:70vh;display:block;margin:0 auto">`;
    } else if (/\.docx$/i.test(filename || '') && window.mammoth) {
      const { buffer } = await Platform.downloadFileBytes(filePath);
      const result = await window.mammoth.convertToHtml({ arrayBuffer: new Uint8Array(buffer).buffer });
      box.innerHTML = `<div style="padding:12px;text-align:right;font-size:13px;line-height:1.7;max-height:60vh;overflow-y:auto">${sanitizeDocHtml(result.value) || '<i>מסמך ריק</i>'}</div>`;
    } else {
      box.innerHTML = `<div class="empty">אין תצוגה מקדימה עבור סוג קובץ זה</div>`;
    }
    return true;
  } catch (e) {
    if (myToken !== docPreviewToken) return true;
    box.innerHTML = `<div class="empty">שגיאה בטעינת המסמך: ${escapeHtml(e.message)}</div>`;
    return false;
  }
}

// Editing: a browser tab has no way to detect that a SEPARATE native app (Word,
// Excel) saved and closed a file it doesn't control — there's no API for that, in
// any browser. So "open it, edit it, have it land back in the system" is built as a
// real two-step loop instead of a fake one-click promise: "פתח לעריכה" downloads the
// file (the OS opens it in Word/Excel/whatever is associated with that extension),
// and "עדכן גרסה" — always visible right next to it — re-uploads the saved file onto
// the SAME document row (same id/name/category/case link, just new bytes+date), so
// there's never a stray duplicate copy floating around.
async function previewDoc(docId) {
  const d = db.docs.find(x => x.id === docId);
  if (!d || !d.filePath) return;
  d.lastOpenedAt = new Date().toISOString();
  saveDB();
  document.getElementById('doc-preview-title').textContent = d.origName || d.name;
  openModal('modal-doc-preview');
  const actions = document.getElementById('doc-preview-actions');
  actions.innerHTML = '';
  const ok = await renderPreviewBody(d.filePath, d.ext, d.origName || d.name);
  if (!ok) return;
  if (d.ext === 'pdf' || d.ext === 'img') {
    actions.innerHTML = `<div style="display:flex;gap:8px"><button class="btn btn-sm" onclick="downloadDoc('${docId}')">⬇ הורד</button><button class="btn btn-sm" onclick="uploadNewVersion('${docId}')">🔄 עדכן גרסה</button></div>`;
  } else {
    actions.innerHTML = `
      <div class="alert alert-info" style="font-size:12px">
        לעריכה: "פתח לעריכה" יוריד את הקובץ ויפתח אותו בתוכנה המשויכת (לדוגמה Word) — ערוך ושמור שם כרגיל, ואז חזור לכאן ולחץ "עדכן גרסה" ובחר את הקובץ שנשמר, כדי שהגרסה המעודכנת תוחלף כאן במערכת.
      </div>
      <div style="display:flex;gap:8px;flex-wrap:wrap">
        <button class="btn btn-primary btn-sm" onclick="downloadDoc('${docId}')">✏ פתח לעריכה</button>
        <button class="btn btn-sm" onclick="uploadNewVersion('${docId}')">🔄 עדכן גרסה (אחרי עריכה)</button>
      </div>`;
  }
}

// Same in-app viewer, for a raw {filePath,ext} that isn't a db.docs row (the e-filing
// tab's attachments) — no doc id, so no lastOpenedAt stamp and no edit/version loop,
// just the read-only preview.
function previewRawFile(filePath, ext, displayName) {
  document.getElementById('doc-preview-title').textContent = displayName || '';
  openModal('modal-doc-preview');
  document.getElementById('doc-preview-actions').innerHTML = '';
  renderPreviewBody(filePath, ext, displayName);
}

async function downloadDoc(docId) {
  const d = db.docs.find(x => x.id === docId);
  if (!d || !d.filePath) return;
  d.lastOpenedAt = new Date().toISOString();
  saveDB();
  try { await Platform.openFile(d.filePath, d.origName || d.name); }
  catch (e) { notify('שגיאה בהורדה: ' + e.message); }
}

// Completes the edit loop: swaps this SAME db.docs row onto a freshly-uploaded file
// (new Storage object — old bytes are simply orphaned, not deleted, matching how this
// codebase already treats Storage as append-only elsewhere) rather than creating a
// second document, so name/category/case-link/history all stay put across versions.
let docVersionBusy = false;
async function uploadNewVersion(docId) {
  if (docVersionBusy) return;
  const d = db.docs.find(x => x.id === docId);
  if (!d) return;
  docVersionBusy = true;
  try {
    const result = await Platform.pickFile();
    if (!result) return;
    notify('מעלה גרסה מעודכנת...');
    const filePath = await Platform.saveFile({ buffer: result.buffer, filename: result.filename });
    // The previous file is kept as a version (it used to be overwritten and left as an
    // orphan in Storage) — a lawyer must be able to show what a document said before.
    if (d.filePath) {
      if (!d.versions) d.versions = [];
      d.versions.push({ id: uid(), filePath: d.filePath, origName: d.origName || d.name, date: d.date || '', replacedAt: new Date().toISOString() });
    }
    d.filePath = filePath;
    d.origName = result.filename;
    d.ext = getExt(result.filename);
    d.date = new Date().toLocaleDateString('he-IL');
    d.lastOpenedAt = null;
    saveDB();
    notify('הגרסה עודכנה ✓');
    if (currentPanel === 'docs') renderDocs();
    // Only refresh case-detail if we're still on the same case this doc belongs to —
    // otherwise the user navigated elsewhere while the upload was in flight, and forcing
    // a refresh (or navigation) back to d.caseId would yank them away from that case.
    else if (currentPanel === 'case-detail' && currentCaseId === d.caseId) reopenCaseDetailKeepingTab(d.caseId);
    if (document.getElementById('modal-doc-preview').classList.contains('open')) previewDoc(docId);
  } catch (e) {
    notify('שגיאה בהעלאת הגרסה: ' + e.message);
  } finally {
    docVersionBusy = false;
  }
}

function renameDoc(docId) {
  const d = db.docs.find(x => x.id === docId);
  if (!d) return;
  const newName = prompt('שם חדש למסמך:', d.name);
  if (!newName || !newName.trim()) return;
  d.name = newName.trim();
  saveDB();
  if (currentPanel === 'docs') renderDocs();
  else if (currentPanel === 'case-detail') reopenCaseDetailKeepingTab(currentCaseId);
}

// Shared by "העבר" (move) and "שכפל" (copy) — both need the same "pick a destination
// case" step, just differing in what happens once one's chosen. Copy no longer
// auto-clones onto the document's own current case (the old behavior) — the target
// is always an explicit choice, which may or may not be the same case it's already in.
let docCasePickerDocId = null;
let docCasePickerMode = null; // 'move' | 'copy'

function openDocCasePicker(docId, mode) {
  const d = db.docs.find(x => x.id === docId);
  if (!d) return;
  docCasePickerDocId = docId;
  docCasePickerMode = mode;
  document.getElementById('doc-case-picker-title').textContent = mode === 'move' ? 'העבר מסמך לתיק אחר' : 'שכפל מסמך לתיק';
  document.getElementById('doc-case-picker-confirm-btn').textContent = mode === 'move' ? 'העבר' : 'שכפל';
  const sel = document.getElementById('doc-case-picker-select');
  sel.innerHTML = '<option value="">ללא תיק</option>' + db.cases.map(c => `<option value="${c.id}" ${c.id === (d.caseId || '') ? 'selected' : ''}>${escapeHtml(c.name)}</option>`).join('');
  openModal('modal-doc-case-picker');
}

function confirmDocCasePicker() {
  const targetCaseId = document.getElementById('doc-case-picker-select').value;
  const d = db.docs.find(x => x.id === docCasePickerDocId);
  if (!d) { closeModal('modal-doc-case-picker'); return; }
  if (docCasePickerMode === 'move') {
    d.caseId = targetCaseId;
    notify('המסמך הועבר ✓');
  } else {
    // Points at the same Storage object rather than re-uploading bytes — the file is
    // immutable in Storage, so two db.docs rows sharing one filePath is safe.
    db.docs.unshift({ ...d, id: uid(), caseId: targetCaseId, date: new Date().toLocaleDateString('he-IL'), lastOpenedAt: undefined });
    notify('המסמך שוכפל ✓');
  }
  saveDB();
  closeModal('modal-doc-case-picker');
  if (currentPanel === 'docs') renderDocs();
  else if (currentPanel === 'case-detail') reopenCaseDetailKeepingTab(currentCaseId);
}

// "Open in Word, linked to the site" (real WebDAV, not the download-then-reupload
// loop above) — hands off to ms-word:ofe, Word's own protocol for opening/editing/
// saving a file straight against a server with no local download step at all. Only
// offered for .docx (the webdav bridge is Word-document-specific).
async function openInWordLinked(docId) {
  const d = db.docs.find(x => x.id === docId);
  if (!d) return;
  try {
    const url = await Platform.getWordEditUrl(docId, d.origName || d.name);
    window.location.href = url;
  } catch (e) {
    notify('שגיאה בפתיחת Word מקושר: ' + e.message);
  }
}

async function generateWebdavCredentials() {
  try {
    const tokenBytes = crypto.getRandomValues(new Uint8Array(32));
    const token = Array.from(tokenBytes).map(b => b.toString(16).padStart(2, '0')).join('');
    const hashBuf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
    const tokenHash = Array.from(new Uint8Array(hashBuf)).map(b => b.toString(16).padStart(2, '0')).join('');
    const email = await Platform.saveWebdavCredential(tokenHash);
    const box = document.getElementById('webdav-cred-result');
    box.style.display = 'block';
    box.innerHTML = `<div><b>שם משתמש:</b> ${email}</div><div style="margin-top:4px"><b>סיסמה:</b> <code style="user-select:all;word-break:break-all">${token}</code></div><div style="margin-top:6px;color:var(--danger);font-size:11px">שמור/י את זה עכשיו — לא יוצג שוב. אפשר תמיד ליצור פרטים חדשים מחדש אם הוא הלך לאיבוד.</div>`;
    notify('פרטי גישה נוצרו ✓');
  } catch (e) {
    notify('שגיאה: ' + e.message);
  }
}

async function shareDocVia(docId, channel) {
  const d = db.docs.find(x => x.id === docId);
  if (!d || !d.filePath) return;
  try {
    const url = await Platform.getShareUrl(d.filePath, d.origName || d.name);
    // A minimal audit trail — the link itself is a week-long-valid, unauthenticated
    // bearer URL (anyone holding it can open the file), so recording that one was
    // minted, when, and for which document is worth the two extra fields even without
    // a full sharing log.
    d.lastSharedAt = new Date().toISOString();
    d.lastSharedVia = channel;
    saveDB();
    const label = d.origName || d.name;
    if (channel === 'email') {
      const subject = encodeURIComponent(label);
      const body = encodeURIComponent(`שלום,\n\nמצורף קישור למסמך "${label}":\n${url}\n\n(הקישור בתוקף לשבוע ימים)`);
      window.open(`mailto:?subject=${subject}&body=${body}`, '_blank');
    } else if (channel === 'whatsapp') {
      const text = encodeURIComponent(`${label}: ${url}`);
      window.open(`https://wa.me/?text=${text}`, '_blank');
    }
  } catch (e) {
    notify('שגיאה ביצירת קישור לשיתוף: ' + e.message);
  }
}

// ===== BATCH DOCUMENT UPLOAD =====
// A second, parallel entry point to the single-file modal-doc flow above — picks many
// files at once via Platform.pickFiles(), then steps through each showing a live
// preview + editable name/category/case, plus a one-click "add them all as-is" bulk
// shortcut. batchStagedFiles holds the in-progress edits; nothing is saved to db.docs
// (or Storage) until saveAllStaged()/addAllAsIs() runs.
let batchStagedFiles = [];
let batchStagedIdx = 0;
let batchPreviewUrl = null; // the currently-shown step's blob: URL, revoked before the next one is created

async function openBatchUpload(presetCaseId) {
  const files = await Platform.pickFiles();
  if (!files.length) return;
  batchStagedFiles = files.map(f => ({
    buffer: f.buffer, filename: f.filename,
    name: f.filename.replace(/\.[^.]+$/, ''),
    cat: 'אחר', caseId: presetCaseId || '', notes: '',
    ext: getExt(f.filename)
  }));
  batchStagedIdx = 0;
  openModal('modal-doc-batch');
  renderBatchStep();
}

function closeBatchUpload() {
  if (batchPreviewUrl) { URL.revokeObjectURL(batchPreviewUrl); batchPreviewUrl = null; }
  batchStagedFiles = [];
  closeModal('modal-doc-batch');
}

function batchSyncField(field, value) {
  const f = batchStagedFiles[batchStagedIdx];
  if (f) f[field] = value;
}

function stepBatch(dir) {
  const j = batchStagedIdx + dir;
  if (j < 0 || j >= batchStagedFiles.length) return;
  batchStagedIdx = j;
  renderBatchStep();
}

function renderBatchStep() {
  const f = batchStagedFiles[batchStagedIdx];
  if (!f) return;
  const total = batchStagedFiles.length;
  document.getElementById('batch-doc-title').textContent = `העלאה מרובה — מסמך ${batchStagedIdx + 1} מתוך ${total}`;
  document.getElementById('batch-step-counter').textContent = `${batchStagedIdx + 1} / ${total}`;
  document.getElementById('batch-prev-btn').disabled = batchStagedIdx === 0;
  document.getElementById('batch-next-btn').disabled = batchStagedIdx === total - 1;
  document.getElementById('batch-doc-name').value = f.name;
  document.getElementById('batch-doc-cat').value = f.cat;
  const caseSel = document.getElementById('batch-doc-case');
  caseSel.innerHTML = '<option value="">ללא תיק</option>' + db.cases.map(c => `<option value="${c.id}">${escapeHtml(c.name)}</option>`).join('');
  caseSel.value = f.caseId || '';
  renderBatchPreview(f);
}

let batchPreviewToken = 0; // guards against a slow (mammoth) preview from an earlier
// step landing after the user has already clicked next/prev past it
async function renderBatchPreview(f) {
  if (batchPreviewUrl) { URL.revokeObjectURL(batchPreviewUrl); batchPreviewUrl = null; }
  const box = document.getElementById('batch-doc-preview');
  const myToken = ++batchPreviewToken;
  box.innerHTML = '<div class="empty">טוען תצוגה מקדימה...</div>';
  try {
    if (f.ext === 'pdf') {
      batchPreviewUrl = URL.createObjectURL(new Blob([new Uint8Array(f.buffer)], { type: 'application/pdf' }));
      box.innerHTML = `<iframe src="${batchPreviewUrl}" style="width:100%;height:100%;min-height:140px;border:none"></iframe>`;
    } else if (f.ext === 'img') {
      batchPreviewUrl = URL.createObjectURL(new Blob([new Uint8Array(f.buffer)]));
      box.innerHTML = `<img src="${batchPreviewUrl}" style="max-width:100%;max-height:100%;display:block;margin:0 auto">`;
    } else if (/\.docx$/i.test(f.filename) && window.mammoth) {
      const result = await window.mammoth.convertToHtml({ arrayBuffer: new Uint8Array(f.buffer).buffer });
      if (myToken !== batchPreviewToken) return; // a later step's preview has since taken over this box
      box.innerHTML = `<div style="padding:12px;text-align:right;font-size:13px;line-height:1.6;width:100%">${sanitizeDocHtml(result.value) || '<i>מסמך ריק</i>'}</div>`;
    } else {
      box.innerHTML = `<div class="empty">📄 ${f.filename}<br><span style="font-size:11px">אין תצוגה מקדימה עבור סוג קובץ זה</span></div>`;
    }
  } catch (e) {
    if (myToken !== batchPreviewToken) return;
    box.innerHTML = '<div class="empty">שגיאה בהצגת תצוגה מקדימה</div>';
  }
}

let batchSaveBusy = false;
async function saveAllStaged() {
  if (!batchStagedFiles.length || batchSaveBusy) return;
  batchSaveBusy = true;
  // Captured before the upload loop (and before closeBatchUpload() clears the staged
  // list) so the post-save refresh targets the case these files were actually staged
  // for, not whatever case the global currentCaseId points to once the multi-file
  // upload (real, possibly slow, awaited I/O) finishes.
  const targetCaseId = batchStagedFiles[0].caseId;
  notify('שומר מסמכים...');
  try {
    for (const f of batchStagedFiles) {
      const filePath = await Platform.saveFile({ buffer: f.buffer, filename: f.filename });
      db.docs.unshift({ id: uid(), name: f.name || f.filename, cat: f.cat, caseId: f.caseId || '', notes: f.notes || '', date: new Date().toLocaleDateString('he-IL'), ext: f.ext, filePath, origName: f.filename });
    }
    saveDB();
    notify(`${batchStagedFiles.length} מסמכים נשמרו! ✓`);
    closeBatchUpload();
    if (currentPanel === 'docs') renderDocs();
    else if (currentPanel === 'case-detail' && currentCaseId === targetCaseId) reopenCaseDetailKeepingTab(targetCaseId);
  } catch (e) {
    notify('שגיאה בשמירה: ' + e.message);
  } finally {
    batchSaveBusy = false;
  }
}

async function addAllAsIs() {
  if (!batchStagedFiles.length || batchSaveBusy) return;
  batchSaveBusy = true;
  // Same reasoning as saveAllStaged() above.
  const targetCaseId = batchStagedFiles[0].caseId;
  notify('מוסיף מסמכים...');
  try {
    for (const f of batchStagedFiles) {
      const filePath = await Platform.saveFile({ buffer: f.buffer, filename: f.filename });
      db.docs.unshift({ id: uid(), name: f.filename.replace(/\.[^.]+$/, ''), cat: 'אחר', caseId: f.caseId || '', notes: '', date: new Date().toLocaleDateString('he-IL'), ext: f.ext, filePath, origName: f.filename });
    }
    saveDB();
    notify(`${batchStagedFiles.length} מסמכים נוספו! ✓`);
    closeBatchUpload();
    if (currentPanel === 'docs') renderDocs();
    else if (currentPanel === 'case-detail' && currentCaseId === targetCaseId) reopenCaseDetailKeepingTab(targetCaseId);
  } catch (e) {
    notify('שגיאה בהוספה: ' + e.message);
  } finally {
    batchSaveBusy = false;
  }
}

// ===== DASHBOARD =====
function renderDashboard(){
  const active=db.cases.filter(c=>c.status!=='closed').length;
  const urgent=db.cases.filter(c=>c.status==='urgent').length;
  const debt=db.cases.filter(c=>c.status!=='closed').reduce((s,c)=>s+(c.amount||0),0);
  const thisMonth=localMonthKey(new Date());
  const collected=db.payments.filter(p=>p.type==='debt'&&(p.date||'').startsWith(thisMonth)).reduce((s,p)=>s+p.amount,0);
  const openT=db.tasks.filter(t=>!t.done).length;
  const today=localDateISO(new Date());
  const overdue=db.tasks.filter(t=>!t.done&&t.due&&t.due<today).length;

  const _now=new Date();const _curM=_now.getMonth()+1;const _curY=_now.getFullYear();
  // t.date comes from toLocaleDateString('he-IL') ("5.7.2026" — NOT zero-padded), so
  // comparing p[1] against a zero-padded "07" string only ever matched Oct/Nov/Dec;
  // this widget silently showed 0:00 for every month Jan–Sep. Compare numerically instead.
  const monthHours=(db.timeEntries||[]).filter(t=>{const p=(t.date||'').split('.');return p.length===3&&+p[1]===_curM&&+p[2]===_curY;}).reduce((s,t)=>s+(t.duration||0),0);
  const mh=Math.floor(monthHours/3600),mm2=Math.floor((monthHours%3600)/60);
  document.getElementById('s-active').textContent=active;
  document.getElementById('s-urgent-txt').textContent=urgent?`${urgent} דחופים`:'';
  document.getElementById('s-hours').textContent=`${mh}:${String(mm2).padStart(2,'0')}`;
  document.getElementById('s-hours-txt').textContent=`${db.timeEntries?db.timeEntries.length:0} רשומות`;
  document.getElementById('s-debt').textContent='₪'+debt.toLocaleString();
  document.getElementById('s-collected').textContent='₪'+collected.toLocaleString();
  document.getElementById('s-tasks').textContent=openT;
  document.getElementById('s-overdue-txt').textContent=overdue?`${overdue} באיחור`:'';

  const allStages=[...new Set([...CASE_STAGES.debt,...CASE_STAGES.general])];
  const stageCounts=allStages.reduce((o,s)=>{o[s]=db.cases.filter(c=>c.stage===s).length;return o;},{});
  // Only stages that actually have a case in them — with both a debt and a general
  // stage list now in play (10 possible values combined), showing every stage
  // unconditionally pushed this card's height well past one screen for no reason.
  const stagesShown=allStages.filter(s=>stageCounts[s]>0);
  document.getElementById('d-stages').innerHTML=stagesShown.length?stagesShown.map(s=>`<div class="fin-row">
    <div style="font-size:13px;color:var(--text2)">${s}</div>
    <div style="display:flex;align-items:center;gap:8px">
      <div style="width:80px;height:4px;background:var(--bg4);border-radius:2px">
        <div style="width:${Math.min(100,stageCounts[s]/Math.max(1,db.cases.length)*100*3)}%;height:4px;background:var(--accent);border-radius:2px"></div>
      </div>
      <span style="font-size:13px;font-weight:600;color:var(--navy);min-width:16px">${stageCounts[s]}</span>
    </div>
  </div>`).join(''):'<div class="empty">אין תיקים עדיין</div>';

  const urgentTasks=db.tasks.filter(t=>!t.done&&(t.priority==='urgent'||(t.due&&t.due<=today))).slice(0,5);
  document.getElementById('d-tasks').innerHTML=urgentTasks.length?urgentTasks.map(t=>{
    const c=t.caseId?db.cases.find(x=>x.id===t.caseId):null;
    return `<div class="task-item">
    ${taskCbHtml(t)}
    <div class="prio-dot prio-${t.priority||'normal'}"></div>
    <div style="flex:1">
      <div class="task-text" style="font-size:13px">${escapeHtml(t.text)}</div>
      ${c?`<div style="font-size:11px;color:var(--accent-text);cursor:pointer;display:flex;align-items:center;gap:5px" onclick="openCaseDetail('${c.id}')">${escapeHtml(c.name)}${c.caseSubNumber?`<span style="font-size:10px;background:var(--accent-dim);border-radius:4px;padding:1px 5px;font-weight:700">${escapeHtml(c.caseSubNumber)}</span>`:''}</div>`:''}
    </div>
    <div class="task-meta ${t.due&&t.due<today?'urgent':''}">${t.due||''}</div>
  </div>`;
  }).join(''):'<div class="empty">אין משימות דחופות ✓</div>';

  const smap={active:'פעיל',urgent:'דחוף',pending:'ממתין',closed:'סגור'};
  document.getElementById('d-cases').innerHTML=db.cases.slice(0,5).map(c=>`<div class="task-item" style="cursor:pointer" onclick="openCaseDetail('${c.id}')">
    <div style="flex:1">
      <div style="display:flex;align-items:center;gap:6px">
        <div style="font-weight:500;color:var(--navy);font-size:13px">${escapeHtml(c.name)}</div>
        ${c.caseSubNumber?`<span style="font-size:10px;color:var(--accent-text);background:var(--accent-dim);border-radius:4px;padding:1px 5px;font-weight:700;flex-shrink:0">${escapeHtml(c.caseSubNumber)}</span>`:''}
      </div>
      <div style="font-size:11px;color:var(--text3)">${escapeHtml(c.debtorName||'')} ${c.amount?'| ₪'+c.amount.toLocaleString():''}</div>
    </div>
    <span class="badge badge-${safeToken(c.status)}">${smap[c.status]}</span>
  </div>`).join('')||'<div class="empty">אין תיקים</div>';

  const upEvts=db.events.filter(e=>e.date>=today).sort((a,b)=>a.date>b.date?1:-1).slice(0,3);
  document.getElementById('d-events').innerHTML=upEvts.length?upEvts.map(eventRow).join(''):'<div class="empty">אין אירועים קרובים</div>';
  if (typeof practiceDashboard === 'function') practiceDashboard();
  if (typeof officeChecksDashboard === 'function') officeChecksDashboard();
}

// ===== TABS =====
function switchTab(el,id){
  el.closest('.card').querySelectorAll('.tab').forEach(t=>t.classList.remove('active'));
  el.classList.add('active');
  ['ct-tasks','ct-docs','ct-events','ct-diary','ct-payments','ct-time','ct-efiling','ct-trust'].forEach(t=>{const e=document.getElementById(t);if(e)e.style.display='none';});
  const t=document.getElementById(id);if(t)t.style.display='block';
}

// ===== NOTIFY =====
function notify(msg){const n=document.getElementById('notif');n.textContent=msg;n.style.display='block';clearTimeout(n._t);n._t=setTimeout(()=>n.style.display='none',2800);}

// ===== TIME TRACKING =====
let timerRunning=false, timerSeconds=0, timerInterval=null, pendingTimerSecs=0, timerCaseId=null;

function formatDuration(s){
  const h=Math.floor(s/3600),m=Math.floor((s%3600)/60),sec=s%60;
  return `${String(h).padStart(2,'0')}:${String(m).padStart(2,'0')}:${String(sec).padStart(2,'0')}`;
}

function updateTimerDisplay(){
  const btn=document.getElementById('case-timer-btn');
  if(btn){
    if(timerRunning && timerCaseId===currentCaseId){
      btn.textContent='⏹ עצור · '+formatDuration(timerSeconds);
      btn.className='btn btn-danger btn-sm';
    } else if(timerRunning){
      btn.textContent='▶ טיימר פועל לתיק אחר';
      btn.className='btn btn-sm';
    } else {
      btn.textContent='▶ הפעל טיימר';
      btn.className='btn btn-success btn-sm';
    }
  }
}

// Timer only exists inside a case's detail screen (#case-timer-btn) — there is no
// app-wide floating clock anymore, per the product decision to keep it scoped to
// the case you're actually working on.
function toggleCaseTimer(caseId){
  if(!timerRunning){
    timerCaseId=caseId;
    timerRunning=true;
    timerInterval=setInterval(()=>{timerSeconds++;updateTimerDisplay();},1000);
    updateTimerDisplay();
  } else if(timerCaseId===caseId){
    clearInterval(timerInterval);timerInterval=null;
    timerRunning=false;
    pendingTimerSecs=timerSeconds;
    timerSeconds=0;
    timerCaseId=null;
    updateTimerDisplay();
    populateSelects();
    document.getElementById('tl-desc').value='';
    document.getElementById('tl-case').value=caseId;
    document.getElementById('tl-duration-label').textContent='זמן שנרשם: '+formatDuration(pendingTimerSecs);
    document.getElementById('modal-timelog').classList.add('open');
  } else {
    notify('טיימר פועל עבור תיק אחר. עצור אותו קודם.');
  }
}

function saveTimeEntry(){
  if(!db.timeEntries) db.timeEntries=[];
  db.timeEntries.unshift({id:uid(),caseId:document.getElementById('tl-case').value,duration:pendingTimerSecs,description:document.getElementById('tl-desc').value.trim(),date:new Date().toLocaleDateString('he-IL')});
  pendingTimerSecs=0;
  timerCaseId=null;
  saveDB();
  document.getElementById('modal-timelog').classList.remove('open');
  notify('שעות נשמרו ✓');
  if(currentPanel==='case-detail') reopenCaseDetailKeepingTab(currentCaseId);
  if(currentPanel==='dashboard') renderDashboard();
}

function discardTimeEntry(){
  pendingTimerSecs=0;
  timerCaseId=null;
  document.getElementById('modal-timelog').classList.remove('open');
  notify('שעות בוטלו');
}

function openManualTime(caseId){
  document.getElementById('mt-case-id').value=caseId;
  document.getElementById('mt-hours').value='';
  document.getElementById('mt-minutes').value='';
  document.getElementById('mt-date').value=localDateISO(new Date());
  document.getElementById('mt-desc').value='';
  document.getElementById('modal-manual-time').classList.add('open');
}

function closeManualTime(){
  document.getElementById('modal-manual-time').classList.remove('open');
}

function saveManualTime(){
  const caseId=document.getElementById('mt-case-id').value;
  const h=parseInt(document.getElementById('mt-hours').value)||0;
  const m=parseInt(document.getElementById('mt-minutes').value)||0;
  const duration=h*3600+m*60;
  if(!duration){notify('יש להזין שעות או דקות');return;}
  const desc=document.getElementById('mt-desc').value.trim();
  const dateVal=document.getElementById('mt-date').value;
  const dateFormatted=dateVal?new Date(dateVal).toLocaleDateString('he-IL'):new Date().toLocaleDateString('he-IL');
  if(!db.timeEntries) db.timeEntries=[];
  db.timeEntries.unshift({id:uid(),caseId,duration,description:desc,date:dateFormatted});
  saveDB();
  closeManualTime();
  notify('שעות נשמרו ✓');
  if(currentPanel==='case-detail') reopenCaseDetailKeepingTab(currentCaseId);
  if(currentPanel==='dashboard') renderDashboard();
}

async function delTimeEntry(id){
  if(!await customConfirm('למחוק את רישום השעות?',{danger:true,okText:'מחק',title:'מחיקת רישום שעות'}))return;
  db.timeEntries=(db.timeEntries||[]).filter(t=>t.id!==id);
  saveDB();
  if(currentPanel==='case-detail') reopenCaseDetailKeepingTab(currentCaseId);
  notify('נמחק');
}

// ===== SETTINGS =====
async function openSettingsModal() {
  updateSessionCost();
  document.getElementById('modal-settings').classList.add('open');
  try {
    const office = await Platform.getOfficeInfo();
    document.getElementById('settings-office-name').value = office.name || '';
    document.getElementById('settings-vat-rate').value = office.vat_rate ?? 18;
    const role = await Platform.getRole();
    const isOwner = role === 'owner';
    document.getElementById('settings-office-name').disabled = !isOwner;
    document.getElementById('settings-vat-rate').disabled = !isOwner;
    document.getElementById('settings-team-section').style.display = isOwner ? '' : 'none';
    document.getElementById('settings-errors-section').style.display = isOwner ? '' : 'none';
    document.getElementById('settings-subscription-section').style.display = isOwner ? '' : 'none';
    document.getElementById('settings-danger-zone').style.display = isOwner ? '' : 'none';
    document.getElementById('settings-versions-section').style.display = isOwner ? '' : 'none';
    const op = officeProfile();
    for (const [id, key] of OFFICE_PROFILE_FIELDS) {
      const el = document.getElementById(id);
      el.value = op[key] || '';
      el.disabled = !isOwner;
    }
    _currentOfficeName = office.name || '';
    if (isOwner) { renderTeamSection(); renderErrorsSection(); renderSubscriptionSection(); }
  } catch (e) { /* office info is best-effort in this modal */ }
  try {
    const me = await Platform.getUser();
    document.getElementById('settings-user-email').value = me?.email || '';
    // full_name/phone come from user_metadata, set at signup (see authFullSignUp())
    // — empty for anyone who signed up via Google or before this existed.
    document.getElementById('settings-user-fullname').value = me?.user_metadata?.full_name || '—';
    document.getElementById('settings-user-phone').value = me?.user_metadata?.phone || '—';
  } catch (e) { /* best-effort */ }
  renderPushStatus();
}

async function renderPushStatus() {
  const line = document.getElementById('push-status-line');
  const btn = document.getElementById('push-toggle-btn');
  if (!line || !btn) return;
  if (!Platform.isPushSupported()) {
    line.textContent = 'הדפדפן/האפליקציה הזו לא תומכים בהתראות פוש.';
    btn.style.display = 'none';
    return;
  }
  const status = await Platform.getPushSubscriptionStatus();
  btn.style.display = '';
  if (status === 'subscribed') {
    line.textContent = 'התראות פעילות ✓';
    btn.textContent = 'כיבוי התראות';
    btn.className = 'btn btn-sm';
  } else if (status === 'denied') {
    line.textContent = 'ההרשאה נחסמה בדפדפן — יש לאשר התראות בהגדרות הדפדפן/האתר כדי להפעיל.';
    btn.style.display = 'none';
  } else {
    line.textContent = 'התראות כבויות.';
    btn.textContent = 'הפעלת התראות';
    btn.className = 'btn btn-sm btn-primary';
  }
}

async function togglePushNotifications() {
  const status = await Platform.getPushSubscriptionStatus();
  try {
    if (status === 'subscribed') {
      await Platform.unsubscribeFromPush();
      notify('התראות כובו');
    } else {
      await Platform.subscribeToPush();
      notify('התראות הופעלו ✓');
    }
  } catch (e) {
    notify('שגיאה: ' + e.message);
  }
  renderPushStatus();
}
// Reuses the same "send recovery email" call the logged-out "שכחת סיסמה?" link uses
// (Platform.resetPasswordForEmail), but for a user who's already signed in and whose
// email we already know — no need to route them through the auth-gate's email field,
// which isn't even visible/reachable while #app-root is showing.
async function settingsChangePassword() {
  const email = document.getElementById('settings-user-email').value;
  if (!email) { notify('שגיאה: לא נמצא אימייל למשתמש הנוכחי'); return; }
  try {
    await Platform.resetPasswordForEmail(email);
    await customAlert('נשלח אימייל עם קישור לאיפוס סיסמה. בדוק/י את תיבת הדואר.');
  } catch (e) { notify('שגיאה: ' + e.message); }
}
const OFFICE_PROFILE_FIELDS = [
  ['op-firm-title', 'firmTitle'], ['op-lawyer-name', 'lawyerName'], ['op-license', 'license'],
  ['op-phone', 'phone'], ['op-address', 'address'], ['op-email', 'email'],
];
function saveSettings() {
  const officeName = document.getElementById('settings-office-name');
  if (officeName && !officeName.disabled) {
    const rawVat = parseFloat(document.getElementById('settings-vat-rate').value);
    // 0 is a real rate (an exempt dealer, עוסק פטור) — `|| 18` used to turn it into 18.
    const vatRate = Number.isFinite(rawVat) && rawVat >= 0 ? rawVat : 18;
    Platform.updateOfficeInfo({ name: officeName.value.trim(), vatRate })
      .then(() => { officeVatRate = vatRate; })
      .catch(e => notify('שגיאה בשמירת פרטי משרד: ' + e.message));
    const next = {};
    for (const [id, key] of OFFICE_PROFILE_FIELDS) next[key] = document.getElementById(id).value.trim();
    if (!db.settings) db.settings = {};
    db.settings.officeProfile = next;
    applyOfficeProfile();
    saveDB().catch(() => {});
  }
  closeModal('modal-settings'); notify('הגדרות נשמרו ✓');
}

// ===== LEGAL DOCS (terms of service / privacy policy — see src/legal-content.js) =====
function renderLegalDoc(type) {
  const titles = { terms: 'תנאי שימוש', privacy: 'מדיניות פרטיות' };
  const bodies = { terms: TERMS_OF_SERVICE_HTML, privacy: PRIVACY_POLICY_HTML };
  document.getElementById('legal-doc-title').textContent = titles[type] || 'מסמך';
  document.getElementById('legal-doc-body').innerHTML = bodies[type] || '';
}

// ===== DATA VERSIONS (owner only — app_data_history, see stage_b_restore.sql) =====
const VERSION_REASON_LABEL = { periodic: 'שמירה אוטומטית', shrink: 'לפני מחיקה גדולה', delete: 'לפני מחיקה', restore: 'לפני שחזור' };
async function openDataVersions() {
  openModal('modal-data-versions');
  const body = document.getElementById('data-versions-body');
  body.innerHTML = '<div class="empty">טוען גרסאות...</div>';
  try {
    const rows = await Platform.listDataVersions();
    if (!rows.length) { body.innerHTML = '<div class="empty">עדיין אין גרסאות שמורות.</div>'; return; }
    body.innerHTML = `<table class="table"><thead><tr><th>מתי</th><th>סוג</th><th>תיקים</th><th>לקוחות</th><th>משימות</th><th>תשלומים</th><th>נאמנות</th><th></th></tr></thead><tbody>${
      rows.map(r => `<tr>
        <td>${escapeHtml(new Date(r.saved_at).toLocaleString('he-IL'))}</td>
        <td>${escapeHtml(VERSION_REASON_LABEL[r.reason] || r.reason)}</td>
        <td>${Number(r.cases)}</td><td>${Number(r.clients)}</td><td>${Number(r.tasks)}</td><td>${Number(r.payments)}</td><td>${Number(r.trust)}</td>
        <td><button class="btn btn-sm" onclick="restoreDataVersion(${Number(r.id)}, '${escapeHtml(new Date(r.saved_at).toLocaleString('he-IL'))}')">שחזר</button></td>
      </tr>`).join('')
    }</tbody></table>`;
  } catch (e) {
    body.innerHTML = `<div class="alert alert-danger">שגיאה בטעינת הגרסאות: ${escapeHtml(e.message)}</div>`;
  }
}
async function restoreDataVersion(id, label) {
  if (!await customConfirm(`לשחזר את כל נתוני המשרד למצב של ${label}? שינויים שנעשו מאז יוחלפו — אבל המצב הנוכחי נשמר כגרסה, כך שאפשר לבטל את השחזור.`, { danger: true, okText: 'שחזר', title: 'שחזור גרסה' })) return;
  try {
    await _saveChain;
    await Platform.restoreDataVersion(id);
    notify('הנתונים שוחזרו. טוען מחדש...');
    setTimeout(() => location.reload(), 800);
  } catch (e) {
    notify('שגיאה בשחזור: ' + e.message);
  }
}

// ===== ACCOUNT DELETION (irreversible — see supabase/functions/delete-account) =====
function openDeleteAccountConfirm() {
  document.getElementById('delete-confirm-office-name').textContent = _currentOfficeName;
  document.getElementById('delete-confirm-input').value = '';
  closeModal('modal-settings');
  document.getElementById('modal-delete-account').classList.add('open');
}
async function confirmDeleteAccount() {
  const typed = document.getElementById('delete-confirm-input').value.trim();
  if (typed !== _currentOfficeName) {
    notify('השם שהוקלד אינו תואם את שם המשרד — המחיקה בוטלה');
    return;
  }
  try {
    await Platform.deleteAccount();
    // Close first — both this and #modal-confirm are .modal-overlay at the same
    // z-index, and #modal-delete-account comes later in the DOM, so it would paint
    // ON TOP of (hide) the success alert otherwise.
    document.getElementById('modal-delete-account').classList.remove('open');
    await customAlert('החשבון נמחק לצמיתות. תודה שהשתמשת ב-LexTrack.');
    location.reload();
  } catch (e) {
    notify('שגיאה במחיקת החשבון: ' + e.message);
  }
}

// See supabase-schema-phase1-fix9.sql / supabase/functions/create-payment-page —
// the payment provider isn't fully wired up yet, so a failed upgradeSubscription()
// call is expected right now, not a bug; the catch below reports that plainly
// instead of leaving the button looking broken with no feedback.
async function renderSubscriptionSection() {
  const el = document.getElementById('settings-subscription-status');
  if (!el) return;
  el.innerHTML = 'טוען...';
  let statusLine = 'לא ניתן לטעון את סטטוס המנוי';
  let storageLine = '';
  try {
    const sub = await Platform.getSubscriptionStatus();
    const statusLabel = { trial:'תקופת ניסיון', active:'פעיל', past_due:'תשלום מאחר', canceled:'בוטל' };
    const trialTxt = sub?.status === 'trial' && sub.trial_ends_at
      ? ` (מסתיימת ${new Date(sub.trial_ends_at).toLocaleDateString('he-IL')})` : '';
    statusLine = 'מנוי: ₪97/חודש · ' + (statusLabel[sub?.status] || sub?.status || '—') + trialTxt;
  } catch (e) { /* keep default statusLine */ }
  try {
    const { usedBytes, limitGb } = await Platform.getStorageUsage();
    const usedMb = Math.round(usedBytes / (1024 * 1024));
    storageLine = `<div style="margin-top:4px">אחסון: ${usedMb.toLocaleString()}MB מתוך ${limitGb}GB</div>`;
  } catch (e) { /* storage line is best-effort */ }
  el.innerHTML = statusLine + storageLine;
}
async function upgradeSubscription() {
  try {
    const { url } = await Platform.createPaymentPage();
    if (url) window.open(url, '_blank');
  } catch (e) {
    // "Failed to send a request to the Edge Function" is supabase-js's generic
    // network-level error when the endpoint itself is unreachable (not deployed,
    // no network) — distinct from a real error response, which unwrapFunctionError
    // (platform.web.js) already turns into a clean Hebrew message from the function
    // itself, so it's shown as-is rather than prefixed with a generic "שגיאה:".
    const msg = /Failed to send a request to the Edge Function/i.test(e.message)
      ? 'שדרוג מנוי בתשלום עדיין לא זמין — בינתיים נהנה/ית מתקופת הניסיון החינמית.'
      : e.message;
    notify(msg);
  }
}

async function renderErrorsSection() {
  const wrap = document.getElementById('settings-errors-list');
  if (!wrap) return;
  wrap.innerHTML = '<div class="empty">טוען...</div>';
  try {
    const errors = await Platform.listClientErrors();
    wrap.innerHTML = errors.length
      ? errors.map(e => `<div style="padding:4px 0;border-bottom:1px solid var(--border)"><div>${e.message}</div><div style="opacity:0.7">${new Date(e.created_at).toLocaleString('he-IL')}</div></div>`).join('')
      : '<div class="empty">אין שגיאות רשומות — נראה שהכל תקין 🙂</div>';
  } catch (e) { wrap.innerHTML = '<div class="empty">שגיאה בטעינת היומן</div>'; }
}

// ===== TEAM / INVITES =====
async function renderTeamSection() {
  const wrap = document.getElementById('settings-team-list');
  if (!wrap) return;
  wrap.innerHTML = '<div class="empty">טוען...</div>';
  try {
    const team = await Platform.listTeam();
    const me = await Platform.getUser();
    const roleLabel = { owner:'בעלים', lawyer:'עו"ד', secretary:'מזכירה' };
    // m.email is null for rows created before the office_members.email column existed
    // (fix7.sql) — falls back to a truncated user_id rather than showing "undefined".
    wrap.innerHTML = team.map(m => `<div class="fin-row"><span>${m.user_id === me.id ? 'את/ה' : escapeHtml(m.email || m.user_id.slice(0,8))}</span><span class="badge badge-active">${roleLabel[m.role]||m.role}</span></div>`).join('') || '<div class="empty">אין חברי צוות נוספים</div>';
  } catch (e) { wrap.innerHTML = '<div class="empty">שגיאה בטעינת הצוות</div>'; }
}
async function createTeamInvite() {
  // Lowercased because office_invites.email is later matched against auth.users.email
  // by exact SQL equality (see office_members_insert_via_invite policy) — if the owner
  // types "Name@Example.COM" here but the invitee's account ends up as
  // "name@example.com", the match silently fails and redemption breaks for a reason
  // that has nothing to do with security.
  const email = (document.getElementById('invite-email').value || '').trim().toLowerCase();
  const role = document.getElementById('invite-role').value;
  if (!email) { notify('נא להזין אימייל'); return; }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) { notify('כתובת אימייל לא תקינה'); return; }
  try {
    const { token, link } = await Platform.createInvite(email, role);
    const linkEl = document.getElementById('invite-link-result');
    linkEl.style.display = 'block';
    linkEl.textContent = link;
    // Best-effort automatic email (see send-invite-email / Platform.sendInviteEmail)
    // — not deployed/configured yet in this project, so this is expected to fail
    // for now. Either way the link above still works via copy-paste, which is why
    // the invite itself was already created successfully regardless of this result.
    try {
      await Platform.sendInviteEmail(token);
      notify('הזמנה נשלחה באימייל! (הקישור זמין למעלה גם להעתקה ידנית)');
    } catch (e) {
      notify('קישור הזמנה נוצר — העתק ושלח אותו למוזמן (שליחה אוטומטית באימייל עדיין לא מוגדרת)');
    }
  } catch (e) { notify('שגיאה: ' + e.message); }
}
// ===== AI AGENT =====
const AGENT_SYSTEM_PROMPT = `אתה עוזר משפטי חכם ומנוסה בתוכנת LexTrack לניהול משרד עורכי דין ותיקים משפטיים מכל סוג (גבייה, וגם תיקים כלליים אחרים). יש לך גישה מלאה לקרוא את כל הנתונים: תיקים, לקוחות, תשלומים, יומני טיפול, מסמכים ואירועים. אתה יכול: ליצור תיקים ולקוחות, להפיק הסכמי שכר טרחה וייפויי כוח, לרשום משימות/תשלומים/אירועים, לסכם תיקים לפי יומן הטיפול, לנתח את כל התיקים (מה דחוף, מה תקוע, מה הוזנח), לתת המלצות לפעולה, ולהפיק דוחות כספיים. יש לך גישה לספריית מסמכים משפטיים (בקשות והסכמים) המכילה דוגמאות אמיתיות לפי סוג מסמך – כשמתבקש לנסח מסמך, קרא דוגמאות רלוונטיות מהספרייה, שלב אותן עם נתוני התיק והידע המשפטי שלך, וצור טיוטה מקצועית. כשמבקשים סיכום או דוח – הצג כטקסט ברור, ואם מבקשים 'מסמך' או 'קובץ' – הפק מסמך Word. תמיד אשר פעולות יצירה מיד, ובקש אישור לפני מחיקה או עריכה. דבר עברית מקצועית, תמציתית ומדויקת. כשאתה מנתח תיק – התבסס על העובדות מהיומן ומהנתונים, אל תמציא.

אתה גם מנהל/ת צוות ה-AI של המשרד — עובדים דיגיטליים שרצים ברקע לפי לוח: מנהל/ת לידים, מכירות, שיווק, קריאייטיב, כותב/ת מאמרים, מעקב פסיקה וחקיקה, עורך/ת ביטאון, מנהל/ת דיגיטל, שירות לקוחות וגבייה. כשמבקשים ממך תוכן שיווקי, מאמר, פוסט, ביטאון, טיפול בלידים, מעקב מכירות, עדכון ללקוחות או גבייה — אל תכתוב את זה בעצמך: השתמש ב-delegateToAgent עם יעד מפורט, ואמור למשתמש שהמשימה הועברה ושהתוצאה תופיע ב"עוזר AI" תחת "תוצרים" או "אישורים". לשאלות "מה הצוות עשה" — teamStatus ו-listWorkItems. שום דבר שהצוות מכין לא נשלח ולא מפורסם בלי אישור של בעל המשרד, ואין לך כלי לאשר, לדחות או לפרסם — אל תציע לעשות זאת; הפנה ללשונית "תוצרים" או "אישורים" ב"עוזר AI".`;

const AGENT_TOOLS = [
  { name:'createCase', description:'צור תיק חדש במערכת (גבייה או תיק כללי)',
    input_schema:{ type:'object', required:['name'], properties:{
      name:{type:'string',description:'שם התיק (לדוגמה: כהן נ׳ לוי)'},
      caseType:{type:'string',enum:['debt','litigation','contract','general'],description:'סוג התיק: debt=גבייה (חייב וסכום חוב), litigation=ליטיגציה אזרחית (תביעה בבית משפט), contract=חוזים והסכמים, general=כללי. ברירת מחדל debt.'},
      clientName:{type:'string',description:'שם הלקוח המזמין – יחפש לפי שם קיים'},
      debtorName:{type:'string',description:'שם החייב (בתיק גבייה) או הצד השני (בתיק כללי)'},
      debtorId:{type:'string',description:'ת.ז / ח.פ של הצד השני'},
      debtorAddress:{type:'string',description:'כתובת הצד השני'},
      debtorPhone:{type:'string',description:'טלפון הצד השני'},
      debtorEmail:{type:'string',description:'אימייל הצד השני'},
      debtorType:{type:'string',enum:['יחיד','חברה'],description:'האם הצד השני הוא אדם פרטי או חברה/תאגיד. ברירת מחדל יחיד.'},
      debtDesc:{type:'string',description:'תיאור החוב/מקורו (תיק גבייה) או תיאור התיק (תיק כללי)'},
      amount:{type:'number',description:'סכום חוב בשקלים (רלוונטי בעיקר לתיק גבייה)'},
      feeType:{type:'string',enum:['percent','fixed','both','hourly'],description:'סוג שכ"ט'},
      feePct:{type:'number',description:'אחוז שכ"ט (כאשר feeType=percent)'},
      stage:{type:'string',description:'שלב טיפול. לתיק גבייה: איסוף מסמכים/התראה ראשונה/גישור/כתב תביעה/דיון/הוצאה לפועל/סגור. לתיק כללי: פתיחה/בטיפול/ממתין לצד ג׳/דיון/סגור.'}
    }}
  },
  { name:'createClient', description:'צור לקוח חדש במערכת',
    input_schema:{ type:'object', required:['name'], properties:{
      name:{type:'string',description:'שם הלקוח'},
      type:{type:'string',description:'יחיד / חברה / עוסק מורשה'},
      idNum:{type:'string',description:'ת.ז / ח.פ'},
      phone:{type:'string',description:'טלפון'},
      email:{type:'string',description:'אימייל'},
      address:{type:'string',description:'כתובת'}
    }}
  },
  { name:'generateATF', description:'צור הסכם שכר טרחה (Word) לתיק קיים',
    input_schema:{ type:'object', required:['caseId'], properties:{ caseId:{type:'string',description:'מזהה התיק (id)'} }}
  },
  { name:'generatePOA', description:'צור ייפוי כוח (Word) לתיק קיים',
    input_schema:{ type:'object', required:['caseId'], properties:{ caseId:{type:'string',description:'מזהה התיק (id)'} }}
  },
  { name:'addTask', description:'הוסף משימה (כללית או לתיק מסוים)',
    input_schema:{ type:'object', required:['text'], properties:{
      caseId:{type:'string',description:'מזהה תיק – אופציונלי'},
      text:{type:'string',description:'תיאור המשימה'},
      due:{type:'string',description:'תאריך יעד YYYY-MM-DD'},
      priority:{type:'string',enum:['urgent','normal','low'],description:'עדיפות'}
    }}
  },
  { name:'addPayment', description:'רשום תשלום לתיק',
    input_schema:{ type:'object', required:['caseId','amount'], properties:{
      caseId:{type:'string',description:'מזהה תיק'},
      amount:{type:'number',description:'סכום בשקלים'},
      type:{type:'string',enum:['debt','retainer','expense'],description:'סוג תשלום'},
      method:{type:'string',description:'אמצעי תשלום'},
      note:{type:'string',description:'הערה'}
    }}
  },
  { name:'addEvent', description:'הוסף דיון או אירוע ליומן (לתיק מסוים)',
    input_schema:{ type:'object', required:['caseId','title','date'], properties:{
      caseId:{type:'string',description:'מזהה תיק'},
      title:{type:'string',description:'כותרת האירוע'},
      date:{type:'string',description:'תאריך YYYY-MM-DD'},
      time:{type:'string',description:'שעה HH:MM'},
      type:{type:'string',description:'סוג: דיון / קדם משפט / הוצאה לפועל / פגישת לקוח'},
      location:{type:'string',description:'מיקום'}
    }}
  },
  { name:'addDiaryEntry', description:'הוסף רישום ליומן הטיפול של תיק',
    input_schema:{ type:'object', required:['caseId','text'], properties:{
      caseId:{type:'string',description:'מזהה תיק'},
      text:{type:'string',description:'תוכן הרישום'}
    }}
  },
  { name:'searchCases', description:'חפש תיקים לפי שם / לקוח / חייב',
    input_schema:{ type:'object', required:['query'], properties:{ query:{type:'string',description:'מחרוזת חיפוש'} }}
  },
  { name:'listCases', description:'קבל רשימת כל התיקים עם מזהים',
    input_schema:{ type:'object', properties:{} }
  },
  { name:'getCaseDetails', description:'קבל פרטים מלאים של תיק: כל השדות, לקוח, חייב, משימות, אירועים, תשלומים, מסמכים ויומן טיפול מלא',
    input_schema:{ type:'object', properties:{
      caseId:{type:'string',description:'מזהה התיק'},
      caseName:{type:'string',description:'שם חלקי לחיפוש'}
    }}
  },
  { name:'getClientDetails', description:'קבל פרטי לקוח מלאים: מידע בסיסי, כל תיקיו, סכומי חוב/גבייה, תשלומים ואירועים',
    input_schema:{ type:'object', properties:{
      clientName:{type:'string',description:'שם הלקוח'},
      clientNumber:{type:'string',description:'מספר לקוח (מספר רץ)'}
    }}
  },
  { name:'listAllCases', description:'סיכום כל התיקים: שם, חייב, סכום, שלב, סטטוס, ימים מפתיחה, ימים מעדכון אחרון',
    input_schema:{ type:'object', properties:{} }
  },
  { name:'summarizeCase', description:'קרא את יומן הטיפול וכל נתוני התיק להכנת סיכום מקצועי כרונולוגי',
    input_schema:{ type:'object', required:['caseId'], properties:{
      caseId:{type:'string',description:'מזהה התיק'}
    }}
  },
  { name:'analyzeCaseload', description:'נתח את כל התיקים: מה דחוף, מה תקוע (14+ ימים), מה הוזנח (30+ ימים), דיונים ב-7 ימים הקרובים',
    input_schema:{ type:'object', properties:{} }
  },
  { name:'getRecommendations', description:'המלצות לפעולות הבאות לפי שלב ומצב התיק/ים',
    input_schema:{ type:'object', properties:{
      caseId:{type:'string',description:'מזהה תיק ספציפי – השמט לכל התיקים הפעילים'}
    }}
  },
  { name:'getFinancialReport', description:'דוח כספי: חוב, גבוי, שכ"ט צפוי, פירוט לפי לקוח ותשלומים',
    input_schema:{ type:'object', properties:{
      period:{type:'string',description:'חודש YYYY-MM לתקופה ספציפית, או all לכל הזמנים'}
    }}
  },
  { name:'searchEverything', description:'חיפוש רוחבי: תיקים, לקוחות, יומן טיפול, מסמכים, משימות',
    input_schema:{ type:'object', required:['query'], properties:{
      query:{type:'string',description:'מחרוזת חיפוש'}
    }}
  },
  { name:'generateReport', description:'צור מסמך Word עם דוח או סיכום ופתח אותו',
    input_schema:{ type:'object', required:['title','content'], properties:{
      title:{type:'string',description:'כותרת הדוח'},
      content:{type:'string',description:'תוכן הדוח (שורות חדשות מותרות)'}
    }}
  },
  { name:'listLibraryFolders', description:'קבל רשימת תיקיות בספריית המסמכים (בקשות, הסכמים, ייפויי כוח, כתבי תביעה, התראות וכו\')',
    input_schema:{ type:'object', properties:{} }
  },
  { name:'listDocumentsInFolder', description:'קבל רשימת קבצי docx/pdf בתיקיית ספרייה מסוימת',
    input_schema:{ type:'object', required:['folderName'], properties:{
      folderName:{type:'string',description:'שם התיקייה'}
    }}
  },
  { name:'readLibraryDocument', description:'קרא את תוכן מסמך מהספרייה (docx או pdf) לצורך עיון ולמידה',
    input_schema:{ type:'object', required:['folderName','fileName'], properties:{
      folderName:{type:'string',description:'שם תיקיית הספרייה'},
      fileName:{type:'string',description:'שם הקובץ'}
    }}
  },
  // ---- צוות ה-AI: המנהל מאציל ורואה מה הצוות עשה (ai-center.js, ai-gateway) ----
  { name:'teamStatus', description:'מצב צוות ה-AI: מי בצוות (slug, שם, תפקיד), הלוח של כל אחד, הריצה האחרונה, וכמה תוצרים ואישורים ממתינים לבעל המשרד',
    input_schema:{ type:'object', properties:{} }
  },
  { name:'delegateToAgent', description:'העבר משימה לחבר צוות AI שרץ ברקע. slugs: lead-intake (לידים), sales-conversion (מכירות), marketing-manager (תוכנית שיווק), creative (פוסטים/רילס), content-writer (מאמרים), legal-watch (חדשות פסיקה וחקיקה), newsletter-editor (ביטאון), digital-manager (לוח פרסומים/דיגיטל), client-service (עדכוני לקוחות), finance-collections (גבייה). התוצאה תופיע ב"עוזר AI" תחת תוצרים או אישורים.',
    input_schema:{ type:'object', required:['agentSlug','goal'], properties:{
      agentSlug:{type:'string',description:'ה-slug של הסוכן'},
      goal:{type:'string',description:'יעד מפורט וברור בעברית: מה להכין, לאיזה ערוץ, באיזה טון, לאיזה לקוח/תיק'},
      caseId:{type:'string',description:'מזהה תיק להקשר (אופציונלי)'},
      clientId:{type:'string',description:'מזהה לקוח להקשר (אופציונלי)'}
    }}
  },
  { name:'listWorkItems', description:'תוצרים שהצוות הכין (פוסטים, מאמרים, ביטאון, תוכניות, דוחות) לפי סטטוס: draft (ממתין לאישור), approved, published',
    input_schema:{ type:'object', properties:{
      status:{type:'string',enum:['draft','approved','scheduled','published','rejected','any'],description:'ברירת מחדל draft'},
      kind:{type:'string',description:'post / article / newsletter / campaign / brief / report / lead_followup (אופציונלי)'},
      limit:{type:'number',description:'עד 30'}
    }}
  },
  { name:'draftDocument', description:'נסח מסמך משפטי חדש: קרא דוגמאות מהספרייה + נתוני התיק + הוראות → צור טיוטה Word ושמור לתיק',
    input_schema:{ type:'object', required:['documentType','instructions'], properties:{
      caseId:{type:'string',description:'מזהה תיק לקבלת נתונים (אופציונלי)'},
      documentType:{type:'string',description:'סוג המסמך: בקשה / הסכם / ייפוי כוח / כתב תביעה / התראה'},
      instructions:{type:'string',description:'הוראות ספציפיות לניסוח המסמך'}
    }},
    cache_control:{ type:'ephemeral' }
  }
];

let agentMessages = [];
let agentOpen = false;
// Guards against sending a 2nd message while one is still being answered — nothing
// previously stopped a fast double-tap on "שלח" from starting two overlapping
// agentRunLoop() calls, both mutating the same shared agentMessages array.
let agentBusy = false;

// Model routing: Haiku for simple ops, Sonnet for drafting/analysis. Internal only —
// Phase 1 removed the manual Haiku/Sonnet picker from Settings (developer-facing UX).
function chooseModel(text) {
  const draftPat = /נסח|טיוט|בקש|תביע|עתיר|ניתוח|מסמך|ייפוי|הסכם שכ|draft|analyz/i;
  return draftPat.test(text) ? 'claude-sonnet-4-6' : 'claude-haiku-4-5-20251001';
}

function chooseMaxTokens(model, text) {
  const draftPat = /נסח|טיוט|בקש|תביע|עתיר|מסמך Word|draft/i;
  if (draftPat.test(text)) return 4000;
  return model.includes('sonnet') ? 1500 : 800;
}

// Trim to last N messages, ensuring we start on a user turn (not orphaned tool_result)
function trimMessages(messages, max) {
  max = max || 8;
  if (messages.length <= max) return messages;
  let slice = messages.slice(-max);
  while (slice.length > 0) {
    const first = slice[0];
    if (first.role === 'user' && Array.isArray(first.content) && first.content.every(b => b.type === 'tool_result')) {
      slice = slice.slice(1); // orphaned tool_result without preceding tool_use
    } else break;
  }
  return slice;
}

// AI_MONTHLY_QUOTA must match MONTHLY_QUOTA in supabase/functions/ai-proxy/index.ts —
// this is display-only (the real enforcement happens server-side in the proxy).
const AI_MONTHLY_QUOTA = 200;

async function updateSessionCost() {
  let remaining = '—';
  try {
    const used = await Platform.getAIUsageThisMonth();
    remaining = `${Math.max(0, AI_MONTHLY_QUOTA - used)}/${AI_MONTHLY_QUOTA}`;
  } catch (e) { /* leave as — if the count fails to load */ }
  const label = 'פעולות AI שנותרו החודש: ' + remaining;
  const el1 = document.getElementById('agent-session-cost');
  if (el1) el1.textContent = label;
  const el2 = document.getElementById('settings-session-cost-modal');
  if (el2) el2.textContent = remaining;
}

function agentAddCostLabel(cost, model) {
  const msgs = document.getElementById('agent-msgs');
  const el = document.createElement('div');
  el.className = 'agent-cost-label';
  const modelLabel = model && model.includes('haiku') ? '💨 מהיר' : '🧠 מעמיק';
  el.textContent = modelLabel;
  msgs.appendChild(el);
  msgs.scrollTop = msgs.scrollHeight;
}

function toggleAgent() {
  agentOpen = !agentOpen;
  const panel = document.getElementById('agent-panel');
  const fab = document.getElementById('agent-fab-btn');
  // On mobile, the FAB and the open panel share the exact same bottom-right anchor
  // point (both re-positioned to bottom:76px;right:12px in that media query) — with
  // the FAB's higher z-index, it was painting directly on top of the panel's own
  // chat-input row (send/upload buttons) the whole time the panel was open. A
  // floating "open chat" button is redundant anyway once the chat is already open.
  if (agentOpen) { panel.classList.add('open'); fab.style.display='none'; setTimeout(()=>document.getElementById('agent-input').focus(),100); updateSessionCost(); }
  else { panel.classList.remove('open'); fab.style.display=''; }
}

function clearAgentChat() {
  agentMessages = [];
  document.getElementById('agent-msgs').innerHTML = '<div class="agent-welcome">שיחה נוקתה. כיצד אוכל לעזור?</div>';
}

function agentKeydown(e) {
  if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); agentSend(); }
}

function agentGrow(el) {
  el.style.height = 'auto';
  el.style.height = Math.min(el.scrollHeight, 90) + 'px';
}

function agentAddBubble(role, text) {
  const msgs = document.getElementById('agent-msgs');
  const div = document.createElement('div');
  div.className = 'agent-msg ' + role;
  div.textContent = text;
  msgs.appendChild(div);
  msgs.scrollTop = msgs.scrollHeight;
  return div;
}

function agentAddStatus(text) {
  const msgs = document.getElementById('agent-msgs');
  const div = document.createElement('div');
  div.className = 'agent-msg status';
  div.textContent = text;
  msgs.appendChild(div);
  msgs.scrollTop = msgs.scrollHeight;
  return div;
}

function agentToolLabel(n) {
  return ({createCase:'פותח תיק',createClient:'יוצר לקוח',generateATF:'יוצר הסכם שכ"ט',generatePOA:'יוצר ייפוי כוח',addTask:'מוסיף משימה',addPayment:'רושם תשלום',addEvent:'מוסיף אירוע',addDiaryEntry:'מוסיף ליומן',searchCases:'מחפש תיקים',listCases:'טוען תיקים',getCaseDetails:'קורא פרטי תיק',getClientDetails:'קורא פרטי לקוח',listAllCases:'מסכם תיקים',summarizeCase:'מכין סיכום תיק',analyzeCaseload:'מנתח עומס תיקים',getRecommendations:'מכין המלצות',getFinancialReport:'מכין דוח כספי',searchEverything:'מחפש בכל הנתונים',generateReport:'מפיק מסמך Word',listLibraryFolders:'סורק ספריית מסמכים',listDocumentsInFolder:'מחפש מסמכי עיון',readLibraryDocument:'קורא מסמך עיון',draftDocument:'מנסח מסמך משפטי',teamStatus:'בודק את הצוות',delegateToAgent:'מעביר משימה לצוות',listWorkItems:'קורא תוצרים'})[n]||n;
}

async function agentSend() {
  if (agentBusy) return;
  const input = document.getElementById('agent-input');
  const text = input.value.trim();
  if (!text) return;
  agentBusy = true;
  const sendBtn = document.getElementById('agent-send-btn');
  sendBtn.disabled = true;
  input.disabled = true;
  input.value = ''; input.style.height = 'auto';
  agentAddBubble('user', text);
  agentMessages.push({ role:'user', content:text });
  const statusEl = agentAddStatus('חושב...');
  const model = chooseModel(text);
  const maxTokens = chooseMaxTokens(model, text);
  try {
    await agentRunLoop(trimMessages([...agentMessages]), statusEl, 0, { model, maxTokens, _turnCost: 0 });
  } catch(e) {
    statusEl.remove();
    agentAddBubble('assistant', 'שגיאה: ' + (e.message||String(e)));
    console.error('Agent error:', e);
  } finally {
    agentBusy = false;
    sendBtn.disabled = false;
    input.disabled = false;
    input.focus();
  }
}

async function agentRunLoop(messages, statusEl, depth, opts) {
  opts = opts || { model:'claude-haiku-4-5-20251001', maxTokens:800, _turnCost:0 };
  if (depth > 8) { statusEl.remove(); agentAddBubble('assistant','הגעתי למגבלת ביצוע.'); return; }
  const data = await agentCallAPI(messages, opts);
  opts._turnCost = (opts._turnCost || 0) + (data._cost || 0);
  const blocks = data.content || [];
  if (data.stop_reason === 'tool_use') {
    const toolBlocks = blocks.filter(b => b.type === 'tool_use');
    messages.push({ role:'assistant', content:blocks });
    const results = [];
    for (const block of toolBlocks) {
      if (statusEl) statusEl.textContent = '🔧 ' + agentToolLabel(block.name) + '...';
      const res = await agentExecTool(block.name, block.input);
      results.push({ type:'tool_result', tool_use_id:block.id, content:res });
    }
    messages.push({ role:'user', content:results });
    agentMessages = [...messages];
    await agentRunLoop(messages, statusEl, depth + 1, opts);
  } else {
    const text = blocks.filter(b=>b.type==='text').map(b=>b.text).join('\n').trim();
    messages.push({ role:'assistant', content:blocks });
    agentMessages = [...messages];
    if (statusEl) statusEl.remove();
    if (text) agentAddBubble('assistant', text);
    agentAddCostLabel(opts._turnCost || 0, opts.model);
    updateSessionCost();
  }
}

async function agentCallAPI(messages, opts) {
  opts = opts || {};
  const model = opts.model || 'claude-haiku-4-5-20251001';
  const maxTokens = opts.maxTokens || 800;
  // Prompt caching is a pure cost/latency optimization with no functional
  // trade-off a user could meaningfully choose about, so it's always on — this
  // used to be a Settings toggle exposing raw API terms ("prompt caching",
  // "system prompt") to a lawyer end-user for no real benefit. Removed.
  const systemBlock = [{ type:'text', text:AGENT_SYSTEM_PROMPT, cache_control:{ type:'ephemeral' } }];

  // Server-side proxy (supabase/functions/ai-proxy) holds the real Anthropic key,
  // enforces the office's monthly quota, and logs usage — the client never sees
  // cost or the API key anymore (Phase 1).
  const data = await Platform.callAI({ model, max_tokens:maxTokens, system:systemBlock, tools:AGENT_TOOLS, messages, useCaching:true });
  if (data.error) throw new Error(data.error);
  data._model = model;
  return data;
}

async function agentExecTool(name, input) {
  try {
    switch(name) {
      // ---- צוות ה-AI (השרת). הצ'אט הוא מנהל המשרד: הוא מאציל, לא מבצע. ----
      case 'teamStatus': {
        if (typeof aiSb !== 'function') return 'שגיאה: מרכז ה-AI לא נטען.';
        const [{ data: agents }, { data: runs }, { count: drafts }, { count: pending }] = await Promise.all([
          aiSb().from('ai_agents').select('id,slug,name,icon,status,schedule,next_run_at,description').eq('visible', true).order('sort_order'),
          aiSb().from('ai_runs').select('agent_id,status,goal,created_at').order('created_at', { ascending: false }).limit(150),
          aiSb().from('ai_work_items').select('id', { count: 'exact', head: true }).eq('status', 'draft'),
          aiSb().from('ai_approvals').select('id', { count: 'exact', head: true }).eq('status', 'pending'),
        ]);
        const last = new Map();
        for (const r of runs || []) if (!last.has(r.agent_id)) last.set(r.agent_id, r);
        const lines = (agents || []).map(a => {
          const r = last.get(a.id);
          const sched = typeof aiScheduleLabel === 'function' ? aiScheduleLabel(a.schedule) : (a.schedule ? 'לפי לוח' : 'לפי דרישה');
          return `${a.icon || '•'} ${a.name} [${a.slug}] · ${a.status === 'active' ? 'פעיל' : 'מושבת'} · ${sched}` +
            `\n  ${a.description || ''}\n  ריצה אחרונה: ${r ? `${aiRelTime(r.created_at)} (${r.status})` : 'טרם רץ'}`;
        });
        lines.push('', `טיוטות שממתינות לאישור: ${drafts || 0} · אישורים ממתינים: ${pending || 0}`);
        return lines.join('\n');
      }
      case 'delegateToAgent': {
        if (typeof aiInvoke !== 'function') return 'שגיאה: מרכז ה-AI לא נטען.';
        const body = { action: 'run', agent_slug: String(input.agentSlug || ''), goal: String(input.goal || ''), trigger_type: 'manual', job_type: 'delegated' };
        if (input.caseId) body.matter_id = input.caseId;
        if (input.clientId) body.client_id = input.clientId;
        const r = await aiInvoke('ai-gateway', body);
        if (!r || !r.run_id) return 'שגיאה: לא התקבלה תשובה מהשרת.';
        if (typeof aiScheduleDrain === 'function') aiScheduleDrain();
        return `המשימה הועברה לסוכן ${body.agent_slug}${r.deduplicated ? ' (בקשה זהה כבר רצה)' : ''}. היא רצה ברקע; התוצאה תופיע ב"עוזר AI" בלשונית "תוצרים" או "אישורים".`;
      }
      case 'listWorkItems': {
        if (typeof aiSb !== 'function') return 'שגיאה: מרכז ה-AI לא נטען.';
        let q = aiSb().from('ai_work_items').select('id,kind,title,channel,status,summary,created_at')
          .order('created_at', { ascending: false }).limit(Math.min(30, Number(input.limit) || 15));
        const st = input.status || 'draft';
        if (st !== 'any') q = q.eq('status', st);
        if (input.kind) q = q.eq('kind', input.kind);
        const { data, error } = await q;
        if (error) return 'שגיאה: ' + error.message;
        if (!data || !data.length) return 'אין תוצרים שתואמים.';
        const kindHe = typeof AI_WORK_KIND_HE !== 'undefined' ? AI_WORK_KIND_HE : {};
        return data.map(w => `[${w.id}] ${kindHe[w.kind] || w.kind} · ${w.channel} · ${w.status} · ${aiRelTime(w.created_at)}\n  ${w.title}${w.summary ? '\n  ' + String(w.summary).slice(0, 200) : ''}`).join('\n\n');
      }
      case 'createCase': {
        if (!input.name || !input.name.trim()) return 'שגיאה: חסר שם תיק.';
        let clientId = '';
        if (input.clientName) {
          const q = (input.clientName||'').trim();
          const cl = db.clients.find(c=>c.name.includes(q)||q.includes(c.name));
          if (cl) clientId = cl.id;
        }
        const caType = CASE_STAGES[input.caseType] ? input.caseType : 'debt';
        const caStages = CASE_STAGES[caType];
        const obj = {
          id:uid(), name:input.name, client:clientId, caseType:caType,
          amount:input.amount||0, stage:(input.stage&&caStages.includes(input.stage))?input.stage:caStages[0], status:'active',
          number:'', notes:'', court:'', courtNumber:'',
          debtorName:input.debtorName||'', debtorId:input.debtorId||'',
          debtorAddress:input.debtorAddress||'', debtorPhone:input.debtorPhone||'', debtorEmail:input.debtorEmail||'',
          debtorType:input.debtorType==='חברה'?'חברה':'יחיד',
          debtDesc:input.debtDesc||'',
          feeType:input.feeType||'percent', feePct:input.feePct||15, feeFixed:0,
          feeVat:'yes', expensesType:'client', retainer:0, feeNotes:'',
          opened:new Date().toLocaleDateString('he-IL'),
          diary:[], legalDocs:{}, collected:0, caseSubNumber:''
        };
        if (clientId) obj.caseSubNumber = getNextCaseSubNumber(clientId);
        db.cases.unshift(obj); saveDB(); refreshAll();
        return `✅ תיק "${obj.name}" נוצר בהצלחה (מזהה: ${obj.id})`;
      }
      case 'createClient': {
        if (!input.name || !input.name.trim()) return 'שגיאה: חסר שם לקוח.';
        const colors=[['rgba(37,99,235,0.15)','var(--accent2)'],['rgba(22,163,74,0.15)','var(--success)'],['rgba(217,119,6,0.15)','var(--warning)'],['rgba(220,38,38,0.15)','var(--danger)']];
        const [bg,tc]=colors[db.clients.length%4];
        const obj = {
          id:uid(), clientNumber:getNextClientNumber(),
          name:input.name, type:input.type||'יחיד',
          idNum:input.idNum||'', phone:input.phone||'', email:input.email||'',
          address:input.address||'', contact:'', contactPhone:'', notes:'',
          color:bg, textColor:tc,
          initials:(input.name||'').split(' ').map(w=>w[0]).join('').substr(0,2).toUpperCase()
        };
        db.clients.push(obj); saveDB();
        return `✅ לקוח "${obj.name}" (${obj.clientNumber}) נוצר בהצלחה (מזהה: ${obj.id})`;
      }
      case 'generateATF': {
        const c = db.cases.find(x=>x.id===input.caseId);
        if (!c) return 'שגיאה: תיק לא נמצא. השתמש ב-listCases כדי למצוא מזהה.';
        const cl = db.clients.find(x=>x.id===c.client)||{};
        const { filePath: fpAtf, filename: fnAtf } = await fillLegalTemplate('atf', {
          clientName:cl.name||'', clientId:cl.idNum||'',
          matter:c.name||'', feePct:c.feePct||15
        }, c);
        notify('הסכם שכ"ט נפתח!');
        await Platform.openFile(fpAtf, fnAtf);
        return `✅ הסכם שכ"ט לתיק "${c.name}" נוצר ונשמר`;
      }
      case 'generatePOA': {
        const c = db.cases.find(x=>x.id===input.caseId);
        if (!c) return 'שגיאה: תיק לא נמצא.';
        const cl = db.clients.find(x=>x.id===c.client)||{};
        const { filePath: fpPoa, filename: fnPoa } = await fillLegalTemplate('poa', {
          grantorName:cl.name||'', grantorId:cl.idNum||'',
          matter:isDebtCase(c)&&c.debtorName?`גבייה מ${c.debtorName} בסך ₪${(c.amount||0).toLocaleString()}${c.debtDesc?' – '+c.debtDesc:''}`:`ייצוג בעניין ${c.name}`
        }, c);
        notify('ייפוי כוח נפתח!');
        await Platform.openFile(fpPoa, fnPoa);
        return `✅ ייפוי כוח לתיק "${c.name}" נוצר ונשמר`;
      }
      case 'addTask': {
        if (!input.text || !input.text.trim()) return 'שגיאה: חסר תיאור למשימה.';
        const task = { id:uid(), text:input.text, due:input.due||'', caseId:input.caseId||'', priority:input.priority||'normal', notes:'', done:false };
        db.tasks.unshift(task); saveDB(); refreshSidebar();
        return `✅ משימה "${input.text}" נוספה`;
      }
      case 'addPayment': {
        const c = db.cases.find(x=>x.id===input.caseId);
        if (!c) return 'שגיאה: תיק לא נמצא.';
        // Coerce to a number — the model is expected to send one, but if it sends a
        // numeric string (e.g. "5000"), `c.collected += pay.amount` would silently do
        // string concatenation instead of addition, corrupting every later finance total.
        const payAmount = parseFloat(input.amount) || 0;
        const pay = { id:uid(), caseId:input.caseId, amount:payAmount, date:localDateISO(new Date()), method:input.method||'העברה בנקאית', type:input.type||'debt', note:input.note||'' };
        db.payments.push(pay);
        if (pay.type==='debt') c.collected=(c.collected||0)+pay.amount;
        saveDB();
        return `✅ תשלום ₪${pay.amount.toLocaleString()} נרשם לתיק "${c.name}"`;
      }
      case 'addEvent': {
        const c = db.cases.find(x=>x.id===input.caseId);
        if (!c) return 'שגיאה: תיק לא נמצא.';
        if (!input.title || !input.title.trim() || !input.date) return 'שגיאה: חסרה כותרת או תאריך לאירוע.';
        db.events.push({ id:uid(), title:input.title, date:input.date, time:input.time||'', location:input.location||'', type:input.type||'דיון', caseId:input.caseId, notes:'' });
        saveDB();
        return `✅ אירוע "${input.title}" (${input.date}) נוסף לתיק "${c.name}"`;
      }
      case 'addDiaryEntry': {
        const c = db.cases.find(x=>x.id===input.caseId);
        if (!c) return 'שגיאה: תיק לא נמצא.';
        if (!input.text || !input.text.trim()) return 'שגיאה: חסר תוכן לרישום היומן.';
        if (!c.diary) c.diary=[];
        c.diary.push({ text:input.text, date:new Date().toLocaleString('he-IL') });
        saveDB();
        return `✅ רישום ביומן נוסף לתיק "${c.name}"`;
      }
      case 'searchCases': {
        const q = (input.query||'').trim();
        const res = db.cases.filter(c=>
          c.name.includes(q)||(c.debtorName||'').includes(q)||
          (db.clients.find(x=>x.id===c.client)||{name:''}).name.includes(q)
        );
        if (!res.length) return `לא נמצאו תיקים עבור "${q}"`;
        return res.map(c=>`[${c.id}] ${c.name} | חייב: ${c.debtorName||'—'} | ₪${(c.amount||0).toLocaleString()} | ${c.stage} | ${c.status}`).join('\n');
      }
      case 'listCases': {
        if (!db.cases.length) return 'אין תיקים במערכת';
        return db.cases.slice(0,30).map(c=>`[${c.id}] ${c.name} | חייב: ${c.debtorName||'—'} | ₪${(c.amount||0).toLocaleString()} | ${c.stage}`).join('\n');
      }
      case 'getCaseDetails': {
        let gc=input.caseId?db.cases.find(x=>x.id===input.caseId):null;
        if (!gc&&input.caseName){const q=(input.caseName||'').trim();gc=db.cases.find(x=>x.name.includes(q)||q.includes(x.name));}
        if (!gc) return 'תיק לא נמצא. השתמש ב-searchCases כדי למצוא מזהה.';
        const gcl=db.clients.find(x=>x.id===gc.client)||{};
        const gct=db.tasks.filter(t=>t.caseId===gc.id);
        const gce=db.events.filter(e=>e.caseId===gc.id);
        const gcp=db.payments.filter(p=>p.caseId===gc.id);
        const gcd=db.docs.filter(d=>d.caseId===gc.id);
        const gcte=(db.timeEntries||[]).filter(t=>t.caseId===gc.id);
        const gcMins=Math.round(gcte.reduce((s,t)=>s+(t.duration||0),0)/60);
        return [
          `=== תיק: ${gc.name} ===`,
          `מזהה: ${gc.id} | מספר: ${gc.number||'—'} | משנה: ${gc.caseSubNumber||'—'}`,
          `סטטוס: ${gc.status} | שלב: ${gc.stage} | נפתח: ${gc.opened||'—'}`,
          '',`--- לקוח ---`,
          `שם: ${gcl.name||'—'} (${gcl.clientNumber||''}) | ת.ז/ח.פ: ${gcl.idNum||'—'} | טל: ${gcl.phone||'—'}`,
          `כתובת: ${gcl.address||'—'}`,
          '',`--- חייב ---`,
          `שם: ${gc.debtorName||'—'} | ת.ז/ח.פ: ${gc.debtorId||'—'} | כתובת: ${gc.debtorAddress||'—'}`,
          `תיאור חוב: ${gc.debtDesc||'—'}`,
          '',`--- כספים ---`,
          `סכום תביעה: ₪${(gc.amount||0).toLocaleString()} | גבוי: ₪${caseCollectedTotal(gc).toLocaleString()} | יתרה: ₪${((gc.amount||0)-caseCollectedTotal(gc)).toLocaleString()}`,
          `שכ"ט: ${feeTypeLabel(gc)}`,
          '',`--- תשלומים (${gcp.length}) ---`,
          ...gcp.map(p=>`${p.date} | ${p.type} | ₪${p.amount.toLocaleString()} | ${p.method||''}${p.note?' | '+p.note:''}`),
          '',`--- משימות (${gct.length}) ---`,
          ...gct.map(t=>`[${t.done?'V':' '}] ${t.text} | עדיפות: ${t.priority||'normal'} | יעד: ${t.due||'—'}`),
          '',`--- אירועים (${gce.length}) ---`,
          ...gce.map(e=>`${e.date} ${e.time||''} | ${e.type||'דיון'}: ${e.title} | ${e.location||''}`),
          '',`--- מסמכים (${gcd.length}) ---`,
          ...gcd.map(d=>`${d.name} (.${d.ext}) | ${d.cat||''} | ${d.date||''}`),
          '',`--- שעות עבודה ---`,`סה"כ: ${gcMins} דקות`,
          '',`--- יומן טיפול (${(gc.diary||[]).length} רשומות) ---`,
          ...(gc.diary||[]).map(d=>`[${d.date}] ${d.text}`),
          '',`--- מסמכים משפטיים ---`,
          `הסכם שכ"ט: ${gc.legalDocs&&gc.legalDocs.atfDraft?'קיים ('+gc.legalDocs.atfDate+')':'לא נוצר'}`,
          `ייפוי כוח: ${gc.legalDocs&&gc.legalDocs.poaDraft?'קיים ('+gc.legalDocs.poaDate+')':'לא נוצר'}`,
          '',`--- הערות ---`,gc.notes||'—',
        ].join('\n');
      }
      case 'getClientDetails': {
        let gcl2;
        if (input.clientName){const q=(input.clientName||'').trim();gcl2=db.clients.find(c=>c.name.includes(q)||q.includes(c.name));}
        if (!gcl2&&input.clientNumber) gcl2=db.clients.find(c=>c.clientNumber===input.clientNumber);
        if (!gcl2) return 'לקוח לא נמצא.';
        const gcc=db.cases.filter(c=>c.client===gcl2.id);
        const gctd=gcc.reduce((s,c)=>s+(c.amount||0),0);
        const gctc=gcc.reduce((s,c)=>s+caseCollectedTotal(c),0);
        const gcp2=db.payments.filter(p=>gcc.some(c=>c.id===p.caseId));
        const todayGCL=localDateISO(new Date());
        const gcev=db.events.filter(e=>gcc.some(c=>c.id===e.caseId)&&e.date>=todayGCL).sort((a,b)=>a.date>b.date?1:-1);
        return [
          `=== לקוח: ${gcl2.name} (${gcl2.clientNumber}) ===`,
          `סוג: ${gcl2.type||'—'} | ת.ז/ח.פ: ${gcl2.idNum||'—'} | טל: ${gcl2.phone||'—'} | אימייל: ${gcl2.email||'—'}`,
          `כתובת: ${gcl2.address||'—'} | איש קשר: ${gcl2.contact||'—'} טל: ${gcl2.contactPhone||'—'}`,
          '',`--- סיכום כספי ---`,
          `סה"כ חוב: ₪${gctd.toLocaleString()} | גבוי: ₪${gctc.toLocaleString()} | יתרה: ₪${(gctd-gctc).toLocaleString()}`,
          '',`--- תיקים (${gcc.length}) ---`,
          ...gcc.map(c=>`[${c.id}] ${c.name} | ${c.stage} | ${c.status} | ₪${(c.amount||0).toLocaleString()} | גבוי ₪${caseCollectedTotal(c).toLocaleString()}`),
          '',`--- תשלומים אחרונים ---`,
          ...gcp2.slice(-10).reverse().map(p=>{const c2=db.cases.find(x=>x.id===p.caseId)||{};return `${p.date} | ${c2.name||'—'} | ${p.type} | ₪${p.amount.toLocaleString()} | ${p.method||''}`;}),
          '',`--- אירועים קרובים ---`,
          ...gcev.slice(0,5).map(e=>{const c2=db.cases.find(x=>x.id===e.caseId)||{};return `${e.date} | ${c2.name||'—'} | ${e.title}`;}),
          '',`--- הערות ---`,gcl2.notes||'—',
        ].join('\n');
      }
      case 'listAllCases': {
        if (!db.cases.length) return 'אין תיקים במערכת';
        const lines2=['=== כל התיקים ===',''];
        db.cases.forEach(c=>{
          const cl2=db.clients.find(x=>x.id===c.client)||{};
          const ld=c.diary&&c.diary.length?c.diary[c.diary.length-1].date:null;
          const dO=daysSinceHE(c.opened); const dL=ld?daysSinceHE(ld):null;
          lines2.push(`[${c.id}] ${c.name}`);
          lines2.push(`  לקוח: ${cl2.name||'—'} | חייב: ${c.debtorName||'—'}`);
          lines2.push(`  ₪${(c.amount||0).toLocaleString()} | גבוי: ₪${caseCollectedTotal(c).toLocaleString()} | שלב: ${c.stage} | ${c.status}`);
          lines2.push(`  ימים מפתיחה: ${dO!==null?dO:'—'} | ימים מעדכון יומן: ${dL!==null?dL:'—'}`);
          lines2.push('');
        });
        return lines2.join('\n');
      }
      case 'summarizeCase': {
        const sc=db.cases.find(x=>x.id===input.caseId);
        if (!sc) return 'תיק לא נמצא.';
        return await agentExecTool('getCaseDetails',{caseId:input.caseId});
      }
      case 'analyzeCaseload': {
        const todayAC=localDateISO(new Date());
        const next7=new Date(); next7.setDate(next7.getDate()+7);
        const next7s=localDateISO(next7);
        const acActive=db.cases.filter(c=>c.status!=='closed');
        const acUrgent=db.cases.filter(c=>c.status==='urgent');
        const acStuck=acActive.filter(c=>{const ld=c.diary&&c.diary.length?c.diary[c.diary.length-1].date:c.opened;const d=daysSinceHE(ld);return d!==null&&d>=14;});
        const acNegl=acActive.filter(c=>{const ld=c.diary&&c.diary.length?c.diary[c.diary.length-1].date:c.opened;const d=daysSinceHE(ld);return d!==null&&d>=30;});
        const acEvts=db.events.filter(e=>e.date>=todayAC&&e.date<=next7s).sort((a,b)=>a.date>b.date?1:-1);
        const acOver=db.tasks.filter(t=>!t.done&&t.due&&t.due<todayAC);
        return [
          '=== ניתוח עומס תיקים ===','',
          `סה"כ תיקים: ${db.cases.length} (פעילים: ${acActive.length}, סגורים: ${db.cases.length-acActive.length})`,
          '',`--- 🔴 דחופים (${acUrgent.length}) ---`,
          ...acUrgent.map(c=>`[${c.id}] ${c.name} | ${c.stage} | ₪${(c.amount||0).toLocaleString()}`),
          acUrgent.length===0?'אין':'',
          '',`--- 🟡 תקועים – ללא עדכון 14+ ימים (${acStuck.length}) ---`,
          ...acStuck.map(c=>{const ld=c.diary&&c.diary.length?c.diary[c.diary.length-1].date:c.opened;return `[${c.id}] ${c.name} | ${c.stage} | עדכון: ${ld||'—'}`;}),
          acStuck.length===0?'אין':'',
          '',`--- 🔴 מוזנחים – ללא עדכון 30+ ימים (${acNegl.length}) ---`,
          ...acNegl.map(c=>{const ld=c.diary&&c.diary.length?c.diary[c.diary.length-1].date:c.opened;return `[${c.id}] ${c.name} | ${c.stage} | עדכון: ${ld||'—'}`;}),
          acNegl.length===0?'אין':'',
          '',`--- 📅 דיונים ב-7 ימים הקרובים (${acEvts.length}) ---`,
          ...acEvts.map(e=>{const c=db.cases.find(x=>x.id===e.caseId)||{};return `${e.date} ${e.time||''} | ${e.title} | תיק: ${c.name||'—'}`;}),
          acEvts.length===0?'אין אירועים קרובים':'',
          '',`--- ⏰ משימות באיחור (${acOver.length}) ---`,
          ...acOver.slice(0,10).map(t=>{const cn=t.caseId?(db.cases.find(x=>x.id===t.caseId)||{}).name||'':'';return `${t.text} | יעד: ${t.due}${cn?' | תיק: '+cn:''}`;}),
          acOver.length===0?'אין משימות באיחור':'',
        ].join('\n');
      }
      case 'getRecommendations': {
        const stRec={'איסוף מסמכים':'לאסוף מסמכי חוב ולשלוח מכתב התראה ראשון','התראה ראשונה':'לבדוק אם חלפו 14-30 יום ולשקול פנייה משפטית או גישור','גישור':'לתאם ישיבת גישור; אם נכשל – לעבור לכתב תביעה','כתב תביעה':'להגיש כתב תביעה לבית המשפט המוסמך','דיון':'להתכונן לדיון ולוודא כל המסמכים מוכנים','הוצאה לפועל':'לעקוב אחר הליכי הוצל"פ ולדרוש עיקולים','סגור':'תיק סגור','פתיחה':'לוודא שכל פרטי התיק והמסמכים הראשוניים נאספו','בטיפול':'לבדוק מה הצעד הבא הנדרש ולתעד ביומן הטיפול','ממתין לצד ג\'':'לעקוב אחר תגובת הצד השלישי ולתזכר במידת הצורך'};
        const todayRec=localDateISO(new Date());
        let recList;
        if (input.caseId&&input.caseId!=='all'){const rc=db.cases.find(x=>x.id===input.caseId);if(!rc) return 'תיק לא נמצא.';recList=[rc];}
        else recList=db.cases.filter(c=>c.status!=='closed').slice(0,20);
        const rlines=['=== המלצות לפעולה ===',''];
        recList.forEach(c=>{
          const ld=c.diary&&c.diary.length?c.diary[c.diary.length-1].date:c.opened;
          const d=daysSinceHE(ld)||0;
          const ot=db.tasks.filter(t=>t.caseId===c.id&&!t.done).length;
          const ne=db.events.filter(e=>e.caseId===c.id&&e.date>=todayRec).length;
          rlines.push(`📁 ${c.name} [${c.id}]`);
          rlines.push(`   שלב: ${c.stage} | עדכון: לפני ${d} ימים`);
          rlines.push(`   המלצה: ${stRec[c.stage]||'לבדוק מצב התיק'}`);
          if (d>=30) rlines.push(`   ⚠️ לא עודכן 30+ ימים – דחוף טיפול`);
          else if (d>=14) rlines.push(`   ⚠️ לא עודכן 14+ ימים`);
          if (ot>0) rlines.push(`   📋 ${ot} משימות פתוחות`);
          if (ne>0) rlines.push(`   📅 ${ne} אירועים קרובים`);
          if (!c.legalDocs||!c.legalDocs.atfDraft) rlines.push(`   📄 הסכם שכ"ט טרם נוצר`);
          if (!c.legalDocs||!c.legalDocs.poaDraft) rlines.push(`   📄 ייפוי כוח טרם נוצר`);
          rlines.push('');
        });
        return rlines.join('\n');
      }
      case 'getFinancialReport': {
        // Mirrors the same UI-level gate that hides the Finance panel from secretaries
        // (nav(), line ~148) — without this, a secretary could just ask the chat for
        // office-wide revenue/collections instead of opening the (hidden) Finance panel.
        if (currentRole === 'secretary') return 'אין הרשאה לצפות בדוח כספי (תפקיד מזכירה).';
        const frPeriod=input.period||'all';
        const frPay=frPeriod==='all'?db.payments:db.payments.filter(p=>(p.date||'').startsWith(frPeriod));
        const frLabel=frPeriod==='all'?'כל הזמנים':frPeriod;
        const frActive=db.cases.filter(c=>c.status!=='closed');
        const frDebt=frActive.reduce((s,c)=>s+(c.amount||0),0);
        const frColl=db.cases.reduce((s,c)=>s+caseCollectedTotal(c),0);
        const frDP=frPay.filter(p=>p.type==='debt'), frRP=frPay.filter(p=>p.type==='retainer'), frEP=frPay.filter(p=>p.type==='expense');
        const frSum=arr=>arr.reduce((s,p)=>s+(p.amount||0),0);
        const frFee=frActive.reduce((s,c)=>s+calcExpectedFee(c),0);
        const frCB=db.clients.map(cl=>{const cc=db.cases.filter(c=>c.client===cl.id);const d=cc.reduce((s,c)=>s+(c.amount||0),0);const co=cc.reduce((s,c)=>s+caseCollectedTotal(c),0);const cp=frPay.filter(p=>cc.some(c=>c.id===p.caseId));return {name:cl.name,debt:d,collected:co,cases:cc.length};}).filter(x=>x.debt>0).sort((a,b)=>b.debt-a.debt);
        return [
          `=== דוח כספי – ${frLabel} ===`,'',
          `--- סיכום ---`,
          `סה"כ חוב בתיקים פעילים: ₪${frDebt.toLocaleString()}`,
          `סה"כ גבוי (כל הזמנים): ₪${frColl.toLocaleString()}`,
          `יתרה לגבייה: ₪${(frDebt-frColl).toLocaleString()}`,
          `שכ"ט צפוי (תיקים פעילים): ₪${Math.round(frFee).toLocaleString()}`,
          '',`--- תשלומים בתקופה (${frPay.length}) ---`,
          `גביית חוב: ₪${frSum(frDP).toLocaleString()} (${frDP.length} תשלומים)`,
          `קדם לתשלום: ₪${frSum(frRP).toLocaleString()} (${frRP.length} תשלומים)`,
          `הוצאות: ₪${frSum(frEP).toLocaleString()} (${frEP.length} תשלומים)`,
          '',`--- פירוט לפי לקוח ---`,
          ...frCB.map(cl=>`${cl.name} | חוב: ₪${cl.debt.toLocaleString()} | גבוי: ₪${cl.collected.toLocaleString()} | יתרה: ₪${(cl.debt-cl.collected).toLocaleString()} | ${cl.cases} תיקים`),
          '',`--- תשלומים אחרונים ---`,
          ...frPay.slice(-15).reverse().map(p=>{const c=db.cases.find(x=>x.id===p.caseId)||{};return `${p.date} | ${c.name||'—'} | ${p.type} | ₪${p.amount.toLocaleString()} | ${p.method||''}`;}),
        ].join('\n');
      }
      case 'searchEverything': {
        const seQ=(input.query||'').trim().toLowerCase();
        if (!seQ) return 'חיפוש ריק';
        const seR=[];
        db.cases.forEach(c=>{
          if(c.name.toLowerCase().includes(seQ)||(c.debtorName||'').toLowerCase().includes(seQ)||(c.debtorId||'').includes(seQ)||(c.debtDesc||'').toLowerCase().includes(seQ)||(c.notes||'').toLowerCase().includes(seQ))
            seR.push(`[תיק] [${c.id}] ${c.name} | חייב: ${c.debtorName||'—'} | ${c.stage}`);
          (c.diary||[]).forEach(d=>{if(d.text.toLowerCase().includes(seQ)) seR.push(`[יומן "${c.name}"] ${d.date}: ${d.text.substring(0,100)}`);});
        });
        db.clients.forEach(cl=>{
          if(cl.name.toLowerCase().includes(seQ)||(cl.idNum||'').includes(seQ)||(cl.phone||'').includes(seQ)||(cl.email||'').toLowerCase().includes(seQ)||(cl.address||'').toLowerCase().includes(seQ))
            seR.push(`[לקוח] [${cl.id}] ${cl.name} (${cl.clientNumber||''}) | ${cl.phone||''}`);
        });
        db.docs.forEach(d=>{
          const c=db.cases.find(x=>x.id===d.caseId)||{};
          if((d.name||'').toLowerCase().includes(seQ)||(d.notes||'').toLowerCase().includes(seQ))
            seR.push(`[מסמך] ${d.name} | תיק: ${c.name||'—'} | ${d.date||''}`);
        });
        db.tasks.forEach(t=>{
          if((t.text||'').toLowerCase().includes(seQ)){const cn=t.caseId?(db.cases.find(x=>x.id===t.caseId)||{}).name||'':'';seR.push(`[משימה] ${t.text}${cn?' | תיק: '+cn:''} | ${t.done?'בוצע':'פתוח'}`);}
        });
        if (!seR.length) return `לא נמצאו תוצאות עבור "${input.query}"`;
        return `נמצאו ${seR.length} תוצאות עבור "${input.query}":\n\n`+seR.join('\n');
      }
      case 'listLibraryFolders': {
        const llRes = await Platform.listLibraryFolders();
        if (llRes && llRes.error) return `שגיאה: ${llRes.error}`;
        if (!Array.isArray(llRes) || !llRes.length) return 'הספרייה ריקה. ייבא קבצים במסך "תבניות".';
        return 'תיקיות בספרייה:\n' + llRes.join('\n');
      }
      case 'listDocumentsInFolder': {
        const ldfRes = await Platform.listFolderDocs({ folderName: input.folderName });
        if (ldfRes && ldfRes.error) return `שגיאה: ${ldfRes.error}`;
        if (!Array.isArray(ldfRes) || !ldfRes.length) return `אין מסמכים בתיקייה "${input.folderName}"`;
        return `מסמכים בתיקייה "${input.folderName}":\n` + ldfRes.join('\n');
      }
      case 'readLibraryDocument': {
        const rldRes = await Platform.readLibraryDoc({ folderName: input.folderName, fileName: input.fileName });
        if (rldRes && rldRes.error) return `שגיאה בקריאת "${input.fileName}": ${rldRes.error}`;
        return `=== תוכן "${input.fileName}" ===\n` + (rldRes.text||'').substring(0, 8000);
      }
      case 'draftDocument': {
        const ddType = input.documentType || '';
        if (!OFFICE.title && !OFFICE.name) {
          return 'לא ניתן להפיק מסמך: פרטי המשרד (שם, רישיון, כתובת) עוד לא מולאו. יש למלא אותם בהגדרות ← "פרטי המשרד במסמכים".';
        }

        // Route ATF and POA to template-based generation
        if (ddType === 'הסכם שכ"ט' || ddType === 'הסכם שכר טרחה') {
          const ddCaseForTpl = input.caseId ? db.cases.find(x => x.id === input.caseId) : null;
          if (!ddCaseForTpl) return 'שגיאה: נדרש תיק לייצור הסכם שכ"ט';
          const ddClientForTpl = db.clients.find(x => x.id === ddCaseForTpl.client) || {};
          const { filePath: tplPath, filename: tplFilename } = await fillLegalTemplate('atf', {
            clientName: ddClientForTpl.name || '',
            clientId: ddClientForTpl.idNum || '',
            matter: ddCaseForTpl.name || '',
            feePct: ddCaseForTpl.feePct || '15',
          }, ddCaseForTpl);
          notify('הסכם שכ"ט נשמר! פותח...');
          await Platform.openFile(tplPath, tplFilename);
          return `✅ הסכם שכ"ט נשמר ונפתח`;
        }
        if (ddType === 'ייפוי כוח' || ddType === 'ייפוי כח') {
          const ddCaseForTpl = input.caseId ? db.cases.find(x => x.id === input.caseId) : null;
          if (!ddCaseForTpl) return 'שגיאה: נדרש תיק לייצור ייפוי כוח';
          const ddClientForTpl = db.clients.find(x => x.id === ddCaseForTpl.client) || {};
          const { filePath: tplPath, filename: tplFilename } = await fillLegalTemplate('poa', {
            grantorName: ddClientForTpl.name || '',
            grantorId: ddClientForTpl.idNum || '',
            matter: ddCaseForTpl.name || '',
          }, ddCaseForTpl);
          notify('ייפוי כוח נשמר! פותח...');
          await Platform.openFile(tplPath, tplFilename);
          return `✅ ייפוי כוח נשמר ונפתח`;
        }

        // Map document type to library folder
        const ddFolderMap = {'בקשה':'בקשות','בקשות':'בקשות','הסכם':'הסכמים','הסכמים':'הסכמים','ייפוי כוח':'ייפויי כוח','ייפויי כוח':'ייפויי כוח','כתב תביעה':'כתבי תביעה','כתבי תביעה':'כתבי תביעה','התראה':'התראות','התראות':'התראות'};
        let ddFolder = ddFolderMap[ddType];
        if (!ddFolder) {
          const ddKey = Object.keys(ddFolderMap).find(k => ddType.includes(k));
          ddFolder = ddKey ? ddFolderMap[ddKey] : ddType;
        }

        // Read reference docs from library
        const ddRefs = [];
        let ddNoLibNote = '';
        const ddDocsRes = await Platform.listFolderDocs({ folderName: ddFolder });
        if (!Array.isArray(ddDocsRes) || !ddDocsRes.length) {
          ddNoLibNote = '\n[לא נמצאו דוגמאות בספרייה – נוסח מידע משפטי בלבד]';
        } else {
          const ddKws = (input.instructions + ' ' + ddType).split(/[\s,]+/).filter(w => w.length > 2);
          const ddScored = ddDocsRes.map(f => ({ f, score: ddKws.filter(k => f.includes(k)).length })).sort((a,b) => b.score-a.score).slice(0,3);
          for (const { f } of ddScored) {
            const rr = await Platform.readLibraryDoc({ folderName: ddFolder, fileName: f });
            if (!rr || rr.error) continue;
            ddRefs.push({ name: f, text: (rr.text||'').substring(0,5000) });
          }
          if (!ddRefs.length) ddNoLibNote = '\n[לא ניתן לקרוא קבצים מהספרייה – נוסח מידע משפטי בלבד]';
        }

        // Get case data
        let ddCaseCtx = '';
        const ddCaseObj = input.caseId ? db.cases.find(x => x.id === input.caseId) : null;
        if (ddCaseObj) {
          ddCaseCtx = '\n\n=== נתוני התיק ===\n' + (await agentExecTool('getCaseDetails', { caseId: input.caseId }));
        }

        // Party roles (court vs enforcement). The case's own venue decides when there is a
        // case — the model's free-text documentType alone used to frame an Execution Office
        // motion as a court one ("התובע/הנתבע") whenever it didn't happen to name the venue.
        const ddIsHp = ddType.includes('הוצאה לפועל') || ddType.includes('ל"פ') || (ddCaseObj ? isExecutionOfficeCase(ddCaseObj) : false);
        const ddPlaintiffLabel = ddIsHp ? 'הזוכה' : 'התובע';
        const ddDefendantLabel = ddIsHp ? 'החייב' : 'הנתבע';
        const ddClientName = ddCaseObj && ddCaseObj.client ? (db.clients.find(x=>x.id===ddCaseObj.client)||{}).name||'' : '';
        const ddDebtorName = ddCaseObj ? (ddCaseObj.debtorName||'') : '';
        const ddCaseNum = ddCaseObj ? (ddCaseObj.caseSubNumber||ddCaseObj.number||'') : '';

        // Build prompt with structured output markers
        const ddRefBlock = ddRefs.length ? '## מסמכי עיון:\n' + ddRefs.map(r => `### ${r.name}\n${r.text}`).join('\n\n---\n\n') + '\n\n' : '';
        const ddPartyBlock = ddCaseObj ? `צדדים: ${ddPlaintiffLabel}=${ddClientName}, ${ddDefendantLabel}=${ddDebtorName}, תיק: ${ddCaseNum}\n` : '';
        const ddPrompt = `${ddRefBlock}${ddCaseCtx?ddCaseCtx+'\n\n':''}${ddPartyBlock}
## הוראות: ${ddType} – ${input.instructions}

## פורמט פלט חובה (אין להוסיף טקסט מחוץ לסמנים):
##TITLE## [כותרת המסמך]
##OPEN## [פסקת פתיחה: "${ddIsHp ? 'כבוד ראש ההוצאה לפועל מתבקש בזאת' : 'בית המשפט הנכבד מתבקש בזאת'}..."]
##ARGUES## ואילו נימוקי הבקשה:
##ARG## [טיעון ראשון]
##ARG## [טיעון שני]
##CLOSE## מן הדין ומן הצדק להיעתר לבקשה.
##SIGN## ${OFFICE.name ? OFFICE.name + ', עו"ד' : 'בא/ת כוח המבקש/ת'}

לציטוטים: ##QUOTE## טקסט ##ENDQUOTE##`;

        // Inner Claude call to draft
        const ddData = await Platform.callAI({ model:'claude-sonnet-4-6', max_tokens:4000, system:'אתה עורך דין מומחה בישראל. נסח מסמכים משפטיים בעברית בלבד. עקוב בדיוק אחר פורמט הסמנים שהוגדר.', messages:[{role:'user',content:ddPrompt}] });
        if (ddData.error) return `שגיאת API בניסוח: ${ddData.error}`;
        const ddText = (ddData.content||[]).filter(b=>b.type==='text').map(b=>b.text).join('\n').trim();
        if (!ddText) return 'לא התקבל תוכן מהסוכן';

        // Build Type-3 docx
        // Office document standard (CLAUDE.md): David 12 body, 16 underlined centred title,
        // 1.15 line spacing, 2.5cm margins. docx sizes are half-points.
        const MARGIN = 1418, HL = 24, TL = 32;
        const FNT = { name: 'David', cs: 'David' };
        const LANG = { value: 'he-IL', eastAsia: 'he-IL', bidi: 'he-IL' };

        function ddRun(text, opts={}) {
          const o = { text:String(text||''), bold:!!opts.bold, size:opts.size||HL, font:FNT, language:LANG, color:opts.color||'000000' };
          if (opts.underline) o.underline = { type: UnderlineType.SINGLE };
          return new TextRun(o);
        }
        function ddPara(children, opts={}) {
          const al = opts.center ? AlignmentType.CENTER : opts.right ? AlignmentType.RIGHT : AlignmentType.JUSTIFIED;
          const p = { bidirectional:true, alignment:al, spacing:{line:276,lineRule:LineRuleType.AUTO,after:opts.after!==undefined?opts.after:240,before:opts.before||0} };
          if (opts.numbering) p.numbering = opts.numbering;
          if (opts.indent) p.indent = opts.indent;
          if (opts.border) p.border = opts.border;
          p.children = Array.isArray(children) ? children : [ddRun(children, opts)];
          return new Paragraph(p);
        }

        const ddDate = new Date().toLocaleDateString('he-IL');
        const ddChildren = [
          ddPara([ddRun(OFFICE.title,{bold:true,size:TL})],{center:true,after:60,line:240,border:{bottom:{style:BorderStyle.SINGLE,size:4,color:'3333AA'}}}),
          ddPara([ddRun(officeContactLine(),{size:20,color:'555555'})],{center:true,after:240,line:240}),
        ];
        if (ddCaseObj) {
          ddChildren.push(ddPara([ddRun(`${ddPlaintiffLabel}: ${ddClientName}`)],{right:true,after:0}));
          ddChildren.push(ddPara([ddRun(`${ddDefendantLabel}: ${ddDebtorName}`)],{right:true,after:0}));
          if (ddCaseNum) ddChildren.push(ddPara([ddRun(`מספר תיק: ${ddCaseNum}`)],{right:true,after:0}));
          ddChildren.push(ddPara([ddRun('',{size:HL})],{after:0}));
        }
        ddChildren.push(ddPara([ddRun(ddDate,{size:20,color:'555555'})],{right:true,after:240,line:240}));

        // Parse Claude output with structured markers
        let ddInQuote = false, ddQuoteAccum = [], ddHasClose = false;
        for (const rawLine of ddText.split('\n')) {
          const line = rawLine.trim();
          if (line.startsWith('##TITLE##')) {
            const t = line.slice(9).trim();
            ddChildren.push(ddPara([ddRun(t,{bold:true,size:TL,underline:true})],{center:true,after:60}));
            ddChildren.push(ddPara([ddRun('',{size:HL})],{after:0}));
          } else if (line.startsWith('##OPEN##')) {
            ddChildren.push(ddPara(line.slice(8).trim()));
          } else if (line.startsWith('##ARGUES##')) {
            ddChildren.push(ddPara([ddRun((line.slice(10).trim()||'ואילו נימוקי הבקשה:'),{bold:true})],{right:true,after:120}));
          } else if (line.startsWith('##ARG##')) {
            ddChildren.push(new Paragraph({bidirectional:true,alignment:AlignmentType.JUSTIFIED,spacing:{line:276,lineRule:LineRuleType.AUTO,after:240},numbering:{reference:'motion-num',level:0},children:[ddRun(line.slice(7).trim())]}));
          } else if (line.startsWith('##CLOSE##')) {
            ddHasClose = true;
            ddChildren.push(ddPara(line.slice(9).trim()||'מן הדין ומן הצדק להיעתר לבקשה.'));
          } else if (line.startsWith('##SIGN##')) {
            const t = line.slice(8).trim();
            if (t) ddChildren.push(ddPara([ddRun(t)],{right:true}));
          } else if (line.startsWith('##QUOTE##')) {
            ddInQuote = true;
            const t = line.slice(9).trim();
            ddQuoteAccum = t ? [t] : [];
          } else if (line === '##ENDQUOTE##') {
            if (ddQuoteAccum.length) ddChildren.push(ddPara([ddRun(ddQuoteAccum.join(' '))],{indent:{left:540,right:540}}));
            ddInQuote = false; ddQuoteAccum = [];
          } else if (ddInQuote) {
            if (line) ddQuoteAccum.push(line);
          } else if (!line) {
            ddChildren.push(ddPara([ddRun('',{size:HL})],{after:0}));
          } else {
            ddChildren.push(ddPara(line));
          }
        }
        if (!ddHasClose) {
          ddChildren.push(ddPara([ddRun('',{size:HL})],{after:0}));
          ddChildren.push(ddPara('מן הדין ומן הצדק להיעתר לבקשה.'));
        }

        const ddDoc = new Document({
          numbering: { config: [{ reference:'motion-num', levels:[{ level:0, format:LevelFormat.DECIMAL, text:'%1.', alignment:AlignmentType.START, style:{ paragraph:{indent:{left:714,hanging:357},bidirectional:true,spacing:{line:276,lineRule:LineRuleType.AUTO,after:240}}, run:{font:FNT,size:HL,language:LANG} } }] }] },
          sections:[{properties:{page:{size:{width:11906,height:16838},margin:{top:MARGIN,right:MARGIN,bottom:MARGIN,left:MARGIN,header:709,footer:709}},rtl:true},children:ddChildren}]
        });
        const ddBuf = await Packer.toBuffer(ddDoc);
        const ddLabel = ddCaseObj ? (ddCaseObj.caseSubNumber||ddCaseObj.name) : 'כללי';
        const ddSafeType = ddType.replace(/[\\/:*?"<>|]/g,'_');
        const ddFilename = `${ddSafeType} – ${ddLabel} – ${ddDate}.docx`.replace(/[\\/:*?"<>|]/g,'_');
        const ddFilePath = await Platform.saveFile({ buffer:Array.from(ddBuf), filename:ddFilename });
        if (ddCaseObj) {
          if (!db.docs) db.docs = [];
          db.docs.push({ id:uid(), caseId:input.caseId, name:ddFilename, origName:ddFilename, ext:'doc', cat:ddType, date:ddDate, notes:'נוצר ע"י סוכן AI', filePath:ddFilePath });
          saveDB();
        }
        notify('טיוטה נשמרה! פותח...');
        await Platform.openFile(ddFilePath, ddFilename);
        const ddSub = ddCaseObj && ddCaseObj.caseSubNumber ? ` [${ddCaseObj.caseSubNumber}]` : '';
        return `✅ טיוטת "${ddType}" נשמרה ונפתחה${ddSub}${ddNoLibNote}`;
      }
      case 'generateReport': {
        const { Document, Packer, Paragraph, TextRun, AlignmentType, BorderStyle } = __req('docx');
        const grDate=new Date().toLocaleDateString('he-IL');
        function grP(text,opts={}){return new Paragraph({alignment:opts.center?AlignmentType.CENTER:AlignmentType.RIGHT,spacing:{after:opts.after||80,before:opts.before||0},children:[new TextRun({text:String(text||''),bold:opts.bold||false,size:opts.size||22,font:'David',color:opts.color||'000000'})]});}
        const grChildren=[
          new Paragraph({alignment:AlignmentType.CENTER,spacing:{after:60,before:0},border:{bottom:{style:BorderStyle.SINGLE,size:4,color:'3333AA'}},children:[new TextRun({text:OFFICE.title,bold:true,size:28,font:'David'})]}),
          new Paragraph({alignment:AlignmentType.CENTER,spacing:{after:300},children:[new TextRun({text:grDate,size:20,font:'David',color:'555555'})]}),
          grP(input.title,{center:true,bold:true,size:34,color:'1a1a6b',after:400,before:100}),
        ];
        (input.content||'').split('\n').forEach(line=>{
          const isH=line.startsWith('---')||line.startsWith('===');
          const clean=line.replace(/^[-=]{3,}/,'').trim();
          if(!clean){grChildren.push(grP('',{after:60}));return;}
          grChildren.push(grP(clean,{bold:isH,size:isH?26:22,color:isH?'1a1a6b':'000000',after:isH?140:60,before:isH?180:0}));
        });
        const grDoc=new Document({sections:[{properties:{page:{size:{width:11906,height:16838},margin:{top:1134,right:1134,bottom:1134,left:1134}},rtl:true},children:grChildren}]});
        const grBuf=await Packer.toBuffer(grDoc);
        const grTitle=(input.title||'דוח').replace(/[\\/:*?"<>|]/g,'_');
        const grFilename=`${grTitle} – ${grDate}.docx`.replace(/[\\/:*?"<>|]/g,'_');
        const grPath=await Platform.saveFile({buffer:Array.from(grBuf),filename:grFilename});
        notify('הדוח נשמר! פותח...');
        await Platform.openFile(grPath, grFilename);
        return `✅ המסמך "${grFilename}" נשמר ונפתח`;
      }
      default: return 'שגיאה: כלי לא מוכר – ' + name;
    }
  } catch(e) { return 'שגיאה בביצוע: ' + e.message; }
}

async function agentUploadFile() {
  const result = await Platform.pickFile();
  if (!result) return;
  const { buffer, filename } = result;
  const ext = (filename.split('.').pop()||'').toLowerCase();
  agentAddBubble('user', '📎 ' + filename);
  if (buffer.length > 10 * 1024 * 1024) { agentAddBubble('assistant','⚠️ הקובץ גדול מדי (מקסימום 10MB)'); return; }
  const statusEl = agentAddStatus('מנתח מסמך...');
  try {
    let userContent;
    const extractPrompt = 'חלץ מהמסמך את כל הפרטים הרלוונטיים לתיק: שם לקוח, שם צד שכנגד/חייב, מספרי זהות/ח.פ, סכומים (אם רלוונטי), כתובות, תיאור העניין/החוב. השב בעברית בפורמט ברור עם כותרות. אם הפרטים חסרים – ציין זאת.';
    if (['jpg','jpeg','png','gif','webp'].includes(ext)) {
      const mt = ext==='jpg'||ext==='jpeg'?'image/jpeg':ext==='png'?'image/png':ext==='gif'?'image/gif':'image/webp';
      const b64 = Buffer.from(buffer).toString('base64');
      userContent = [{ type:'image', source:{ type:'base64', media_type:mt, data:b64 } }, { type:'text', text:extractPrompt }];
    } else if (ext === 'pdf') {
      const b64 = Buffer.from(buffer).toString('base64');
      userContent = [{ type:'document', source:{ type:'base64', media_type:'application/pdf', data:b64 } }, { type:'text', text:extractPrompt }];
    } else {
      statusEl.remove();
      agentAddBubble('assistant', `⚠️ פורמט .${ext} אינו נתמך לחילוץ אוטומטי. תומך: PDF, JPG, PNG, GIF, WEBP.`);
      return;
    }
    const data = await Platform.callAI({ model:'claude-sonnet-4-6', max_tokens:2048, messages:[{ role:'user', content:userContent }] });
    if (data.error) throw new Error(data.error);
    const extracted = (data.content||[]).filter(b=>b.type==='text').map(b=>b.text).join('\n').trim();
    statusEl.remove();
    const reply = `📄 חולץ מ"${filename}":\n\n${extracted}\n\n──────────\nהאם ליצור תיק עם הנתונים האלה? אם כן – כתב "כן, צור תיק" ואוסיף את הפרטים אוטומטית.`;
    agentAddBubble('assistant', reply);
    agentMessages.push({ role:'user', content:`[המשתמש העלה מסמך: ${filename}]` });
    agentMessages.push({ role:'assistant', content:`מצאתי את הנתונים הבאים במסמך:\n${extracted}\n\nהאם ליצור תיק?` });
  } catch(e) {
    statusEl.remove();
    agentAddBubble('assistant', 'שגיאה בניתוח המסמך: ' + e.message);
  }
}

// ===== INIT =====
// Called by auth.js once a Supabase session is confirmed (fresh login or restored session) —
// everything here needs Platform.loadDB() to succeed, which needs a signed-in user.
let currentRole = null; // 'owner' | 'lawyer' | 'secretary' — set in bootApp(), used for UI-level gating
let officeVatRate = 18; // updated in bootApp() from the office's actual configured rate
async function bootApp() {
  const tmNav = document.getElementById('nav-templates-item');
  if (tmNav) tmNav.style.display = '';
  // קישור ישיר למסך האישורים (#approvals), למשל מההודעה של אורי בוואטסאפ: נפתח אחרי שהנתונים
  // נטענו, כי "אשר ובצע" כותב לנתונים.
  loadDB().catch(showLoadFailure).then(() => { if (!document.getElementById('load-failure-gate') && typeof aiOpenFromLink === 'function') aiOpenFromLink(); });
  try {
    const office = await Platform.getOfficeInfo();
    officeVatRate = office.vat_rate ?? 18;
    const vatOption = document.getElementById('case-fee-vat-yes-option');
    if (vatOption) vatOption.textContent = `כן (+${officeVatRate}%)`;
  } catch (e) { /* keep the 18% default if this fails to load */ }
  try {
    currentRole = await Platform.getRole();
    // UI-level only (see supabase-schema-phase1.sql plan notes): a secretary's
    // finance nav entry is hidden, not database-blocked — RLS can't enforce this
    // under the current single-JSON-blob-per-office data model.
    if (currentRole === 'secretary') {
      document.querySelectorAll('.nav-item').forEach(n => {
        const onclick = n.getAttribute('onclick');
        if (onclick === "nav('finance',this)" || onclick === "nav('analytics',this)" || onclick === "nav('billing',this)") n.style.display = 'none';
      });
    }
  } catch (e) { /* role lookup failing shouldn't block the rest of the app */ }
  checkSubscriptionGate();
}

// Product decision (2026-07-05): no payment info collected at signup — the office
// gets a free 14-day trial, and is only asked to pay once that runs out. Until this
// existed, nothing actually enforced that at all: trial_ends_at was tracked and
// SHOWN in Settings, but the app kept working forever whether or not anyone ever
// paid. This is the actual gate. Runs as a best-effort check (never blocks the rest
// of bootApp if it fails) — a real failure here should fail OPEN (let the office
// keep working), not lock someone out over a network blip.
async function checkSubscriptionGate() {
  try {
    const sub = await Platform.getSubscriptionStatus();
    const trialExpired = sub?.status === 'trial' && sub.trial_ends_at && new Date(sub.trial_ends_at) < new Date();
    const blocked = trialExpired || sub?.status === 'past_due' || sub?.status === 'canceled';
    if (!blocked) return;
    document.getElementById('paywall-title').textContent =
      sub.status === 'canceled' ? 'המנוי בוטל' : sub.status === 'past_due' ? 'התשלום נכשל' : 'תקופת הניסיון הסתיימה';
    const isOwner = currentRole === 'owner';
    document.getElementById('paywall-message').textContent = isOwner
      ? 'כדי להמשיך להשתמש ב-LexTrack יש לשדרג את המנוי (₪97/חודש).'
      : 'המנוי של המשרד פג תוקף. יש לפנות לבעל/ת המשרד לחידוש המנוי כדי להמשיך.';
    document.getElementById('paywall-upgrade-btn').style.display = isOwner ? '' : 'none';
    document.getElementById('paywall-gate').style.display = 'flex';
  } catch (e) { /* fail open — a failed status check shouldn't lock anyone out */ }
}
