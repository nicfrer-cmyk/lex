# הגשר ל"המשרד" (office-bridge)

"המשרד" הוא חדר סוכני ה-AI של המשרד (פרויקט נפרד, `ashwal-office-os`). הגשר הוא הדרך היחידה שלו לגשת ל-LexTrack.

## העקרונות
- **שלב 1: קריאה.** לקוחות, תיקים, מועדים ומסמכים, עם צמצום מידע.
- **שלב 2: הצעות בלבד.** פעולות `propose_*` נכנסות לתור האישורים הקיים (`ai_approvals`, `source='office'`, ממתינות). שום דבר לא משתנה ב-LexTrack עד שעורך הדין לוחץ "אשר ובצע" במרכז ה-AI, ואז ההחלה עוברת דרך `saveDB` הבטוח של הדפדפן.
- **לא נוגעים בבלוב.** הגשר לעולם לא כותב ל-`app_data`.
- **המשרד קבוע.** `OFFICE_BRIDGE_OFFICE_ID` ב-Supabase secrets. הבקשה לא יכולה לבחור משרד.
- **סוד משותף** בכותרת `x-bridge-secret` (לפחות 32 תווים). בלי הסודות הגשר סגור (503).
- **service_role נשאר בפונקציה.** "המשרד" מחזיק רק את הסוד המשותף.
- **צמצום מידע:** בלי ת"ז, כתובות, הערות פנימיות, נתיבי קבצים, תשלומים ונאמנות.
- **חריג אחד (11.12.2026, החלטת ירין):** הפעולה `client_details` מחזירה כרטיס לקוח מלא (ת"ז, כתובת, איש קשר, הערות) לפי מזהה בלבד. ב"המשרד" רק אורי מקבל אותה, ורק בריצה שנוצרה מפקודה של ירין מהמספר האישי שלו. הפרטים לא נשמרים ביומן של המשרד. תשלומים, נאמנות ונתיבי קבצים עדיין לא עוברים.
- **חיפוש לפי טלפון:** `find_clients` מוצא גם לפי טלפון בכל צורה (`050-1234567`, `0501234567`, `972501234567`).
- **יומן:** כל קריאה נרשמת ב-`audit_logs` (פעולה ומספר תוצאות, בלי תוכן). סוד שגוי נרשם כאירוע אבטחה.

## הפעולות
`POST /functions/v1/office-bridge` עם `{"op": "...", "params": {...}}`:

| פעולה | פרמטרים | מחזיר |
| --- | --- | --- |
| `find_clients` | `q` (חובה) | לקוחות: שם, סוג, טלפון, מייל |
| `find_cases` | `q` ו/או `clientId`, `includeClosed` | תיקים: שם, סטטוס, שלב, ערכאה, מספר, צד שכנגד, לקוח |
| `get_case` | `id` | תיק, משימות פתוחות, מועדים קרובים, מספר מסמכים |
| `list_deadlines` | `days` (1–365, ברירת מחדל 30), `caseId` | מועדים ומשימות פתוחות בחלון הזמן, ממוינים |
| `list_docs` | `caseId` | שם, קטגוריה, תאריך וסוג של כל מסמך בתיק |
| `list_tasks` | `q` (מילים מהמשימה, מהתיק או מהלקוח), `caseId`, `includeDone` | משימות, כולל באיחור ובלי תאריך (`list_deadlines` מחזיר רק מהיום והלאה) |
| `list_proposals` | `caseId` | ההצעות של "המשרד" שעוד מחכות לאישור: `ref`, מה מוצע, לאיזה תיק ומתי. בלי תוכן ההצעה |

### הצעות (שלב 2)
לכל הצעה יש `ref` (8–80 תווים) שהמשרד קובע. אותו `ref` פעמיים מחזיר את ההצעה הקיימת (`duplicate: true`), בזכות האינדקס הייחודי `ai_approvals_office_ref_uq`.

| פעולה | פרמטרים | נכנס לאישור כ־ |
| --- | --- | --- |
| `propose_task` | `ref`, `text`, `due`, `caseId`, `priority` (urgent/normal/low), `notes`, `reason` | `create_task` |
| `propose_deadline` | `ref`, `title`, `date` (היום והלאה), `time`, `caseId`, `notes`, `reason` | `create_deadline` |
| `propose_diary` | `ref`, `caseId`, `text`, `reason` | `add_diary_entry` |
| `propose_file` | `ref`, `caseId`, `name`, `category`, `notes`, `mime`, `contentBase64` (עד 10MB: PDF, Word, JPG, PNG), `reason` | `file_document` |
| `propose_client` | `ref`, `name` (חובה), `type` (יחיד/חברה/עוסק מורשה), `phone`, `email`, `idNum` (5–9 ספרות), `address`, `notes`, `reason`; ולתיק באותו כרטיס: `caseTitle`, `caseType` (general/debt/litigation/contract), `court`, `caseNumber`, `opponent`, `caseNotes` | `create_client`, או `open_client_case` כשיש `caseTitle` |
| `propose_case` | `ref`, `clientId` (לקוח קיים), `title`, `caseType`, `court`, `caseNumber`, `opponent`, `notes`, `reason` | `create_matter` |
| `propose_case_status` | `ref`, `caseId`, `status` (active/urgent/pending/closed, כמו בטופס התיק), `trustNote`, `reason` | `update_case_status`. סגירה של תיק עם יתרת נאמנות נדחית בלי `trustNote` (מה נעשה ביתרה), כמו במסך התיק. אותו סטטוס פעמיים נדחה |
| `propose_task_update` | `ref`, `taskId`, `done` (true/false), `due` (היום והלאה), `reason` | `update_task`. כמו סימון המשימה במסך (`done` עם `completedAt`) |
| `propose_case_update` | `ref`, `caseId`, `stage` (מהשלבים של סוג התיק), `caseNumber`, `courtNumber`, `court`, `opponent`, `reason` | `update_case_details`, עם רישום ביומן התיק של מה היה ומה עכשיו. "סגור" הוא סטטוס ולא שלב, ונדחה |
| `propose_client_update` | `ref`, `clientId`, `phone`, `email`, `reason` | `update_client_details`. מחזיר `samePhone` אם אותו טלפון רשום אצל לקוח אחר |
| `withdraw_proposal` | `ref`, `reason` | לא הצעה: מבטל הצעה של "המשרד" שעוד מחכה, כמו "דחה" במסך האישורים |
| `proposal_status` | `refs` (עד 50) | מחזיר סטטוס, סיבת דחייה ושגיאת החלה |

- **תיוק:** הקובץ עולה ל־Storage של המשרד כבר בהצעה (`<office>/documents/…`), ושורת המסמך ב־`docs` נרשמת רק באישור. דחייה מוחקת את הקובץ. בכרטיס יש "פתח את הקובץ" לבדיקה לפני אישור.
- **לקוח ותיק (11.12.2026):** ירין כותב לאורי בוואטסאפ "תפתח לקוח... ותיק...", ונוצר כרטיס אחד עם אישור אחד. המזהים של הלקוח והתיק נקבעים כבר בהצעה (נגזרים מה־`ref`) ומוחזרים ב־`clientId` / `caseId`, כך שהמשרד יכול להציע לתייק מסמכים לתיק עוד לפני שאושר. אם קיים לקוח עם אותו טלפון או ת"ז, ההצעה מחזירה `existingClient`, הכרטיס מזהיר, והאישור פותח את התיק אצל הלקוח הקיים (תיבת סימון "צור בכל זאת לקוח חדש" עוקפת). האישור אידמפוטנטי: לחיצה שנייה לא יוצרת כפילות.
- **`approve_proposal` (`ref`), 11.12.2026, החלטת ירין:** ירין כותב לאורי "מאשר" בוואטסאפ, והגשר מבצע את ההצעה בעצמו, בדיוק כמו "אשר ובצע" (`applyOfficeProposal` ב-`office-bridge-core.ts`, אותם שדות ומונים). claim אטומי pending→approved, כתיבה דרך `saveOfficeDb` (בדיקת גרסה, כמו webhook-whatsapp), והדפדפן הפתוח ממזג בשמירה הבאה (`db-merge.js`). רק הצעות של "המשרד" מהסוגים: לקוח ותיק, לקוח, תיק, תיוק מסמך, משימה, מועד, יומן, סטטוס תיק (מ-11.12.2026: סגירה כמו `saveCase`, עם `closedAt`, הסבר על יתרת נאמנות ורישום ביומן התיק; פתיחה מחדש מנקה את `closedAt`). זו הכתיבה היחידה של הגשר ל-`app_data`.
- **עדכונים וביטול, 12.12.2026, החלטת ירין:** `update_task`, `update_case_details` ו-`update_client_details` מתבצעים דרך `approve_proposal` כמו סטטוס תיק. מתעדכנים רק השדות שבטבלה, ורק לערך לא ריק: אי אפשר למחוק ערך. מה שהיה קודם נשמר בהצעה (`from`). מועדים שכבר ביומן, נאמנות, שכר טרחה, סכומים ומחיקות לא עוברים בגשר. `withdraw_proposal` נוגע רק בהצעות של "המשרד" במצב pending (אטומי), ומוחק את הקובץ שהועלה מראש להצעת תיוק. הצעה שבוצעה לא מתבטלת.
- **"אשר ובצע את כולם":** כמה מסמכים מ"המשרד" לאותו תיק מקבלים כפתור אחד מעל הכרטיסים. כל מסמך עובר את אותו אישור בדיוק, אחד אחרי השני.
- **תפוגה:** הצעה שלא טופלה פגה אחרי 30 יום (`ai-cron`, `reap`).
- **לולאת הלמידה** של LexTrack לא לומדת מהצעות של "המשרד" (`learned_at` נקבע כבר בהכנסה).
- **גוף הבקשה:** עד 8KB, חוץ מ־`propose_file` (עד 15MB).

## סביבת הבדיקה (נתונים סינתטיים בלבד)
נבנית מקבצי הסכימה הקיימים (`supabase-schema*.sql` + `supabase/migrations/`), בלי לשנות אותם, ורצה על פורטים 547xx (לא מתנגשים עם פרויקטים אחרים).

```powershell
node scripts/build-test-env.mjs
npx supabase start --workdir test-env
npx supabase db reset --workdir test-env
```

הרצת הגשר מקומית. קובץ הסודות נשמר **מחוץ** למאגר, עם שתי שורות: `OFFICE_BRIDGE_SECRET=<64 תווי hex>` ו-`OFFICE_BRIDGE_OFFICE_ID=00000000-0000-4000-a000-000000000001`:
```powershell
npx supabase functions serve office-bridge --workdir test-env --no-verify-jwt --env-file <קובץ הסודות>
```

בדיקה מקצה לקצה (12 בדיקות: הזדהות, חסימת כתיבה, בידוד בין משרדים, צמצום מידע):
```powershell
$env:OFFICE_BRIDGE_SECRET = "<אותו סוד>"; node scripts/check-office-bridge.mjs
```

בסביבה: "משרד בדיקה" עם הלקוח "לאון בדיקה", התיק "אגד" ועוד תיק, ומשרד שני לבדיקת בידוד.

## בענן (נפרס 10.12.2026)
- **שלב 2 נפרס באותו יום:** הפונקציה, ובמסד רק המיגרציה `20261210000000_office_bridge_proposals.sql` (הוחלה ישירות וסומנה כ־applied). **שים לב:** הענן לא מסונכרן עם המאגר: 4 מיגרציות מאוקטובר (`20261030*`, `20261031*`) לא הוחלו, ו־3 מיגרציות מאוגוסט (`20260822*`, `20260823*`) קיימות רק בענן. לכן לא מריצים `db push` כמו שהוא.
- **מסך האישורים** (`src/ai-center.js`) עולה לאוויר רק כשהענף ממוזג ל־master ונדחף. בלי זה, אישור של תיוק מסמך ייכשל עם "אין מנגנון החלה" (משימה, מועד ויומן עובדים כבר).
- נפרס לפרויקט `yarin-law` עם `--no-verify-jwt`, ומכוון למשרד האמיתי של ירין (לפי החלטתו, בלי שלב משרד בדיקה).
- הסודות `OFFICE_BRIDGE_SECRET` ו־`OFFICE_BRIDGE_OFFICE_ID` ב־Supabase secrets. עותק של הסוד נשמר רק אצל ירין (`~/.ashwal-office/lextrack-bridge-prod.env`) ובכספת של "המשרד".
- הגבלת קצב לכל מופע: עד 120 בקשות בדקה, ועד 10 ניסיונות עם סוד שגוי בדקה (429).
- החלפת סוד: יוצרים סוד חדש, `supabase secrets set`, ומעדכנים אותו בדף החיבורים של "המשרד".
- ניתוק מיידי: `supabase functions delete office-bridge --project-ref syxutnwbpjsvzlwfpvyc`, או החלפת הסוד.
