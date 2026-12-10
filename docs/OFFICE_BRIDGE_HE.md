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

### הצעות (שלב 2)
לכל הצעה יש `ref` (8–80 תווים) שהמשרד קובע. אותו `ref` פעמיים מחזיר את ההצעה הקיימת (`duplicate: true`), בזכות האינדקס הייחודי `ai_approvals_office_ref_uq`.

| פעולה | פרמטרים | נכנס לאישור כ־ |
| --- | --- | --- |
| `propose_task` | `ref`, `text`, `due`, `caseId`, `priority` (urgent/normal/low), `notes`, `reason` | `create_task` |
| `propose_deadline` | `ref`, `title`, `date` (היום והלאה), `time`, `caseId`, `notes`, `reason` | `create_deadline` |
| `propose_diary` | `ref`, `caseId`, `text`, `reason` | `add_diary_entry` |
| `propose_file` | `ref`, `caseId`, `name`, `category`, `notes`, `mime`, `contentBase64` (עד 10MB: PDF, Word, JPG, PNG), `reason` | `file_document` |
| `proposal_status` | `refs` (עד 50) | מחזיר סטטוס, סיבת דחייה ושגיאת החלה |

- **תיוק:** הקובץ עולה ל־Storage של המשרד כבר בהצעה (`<office>/documents/…`), ושורת המסמך ב־`docs` נרשמת רק באישור. דחייה מוחקת את הקובץ. בכרטיס יש "פתח את הקובץ" לבדיקה לפני אישור.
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
