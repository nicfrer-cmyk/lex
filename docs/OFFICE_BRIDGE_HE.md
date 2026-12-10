# הגשר ל"המשרד" (office-bridge)

"המשרד" הוא חדר סוכני ה-AI של המשרד (פרויקט נפרד, `ashwal-office-os`). הגשר הוא הדרך היחידה שלו לגשת ל-LexTrack.

## העקרונות
- **שלב 1 (עכשיו): קריאה בלבד.** אין בגשר אף פעולה שכותבת.
- **לא נוגעים בבלוב.** הגשר לעולם לא כותב ל-`app_data`. בשלב 2 טיוטות ייכנסו לטבלה נפרדת, ומה שתאשר ייכנס ל-LexTrack דרך מנגנון השמירה הבטוח של הדפדפן.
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
- נפרס לפרויקט `yarin-law` עם `--no-verify-jwt`, ומכוון למשרד האמיתי של ירין (לפי החלטתו, בלי שלב משרד בדיקה).
- הסודות `OFFICE_BRIDGE_SECRET` ו־`OFFICE_BRIDGE_OFFICE_ID` ב־Supabase secrets. עותק של הסוד נשמר רק אצל ירין (`~/.ashwal-office/lextrack-bridge-prod.env`) ובכספת של "המשרד".
- הגבלת קצב לכל מופע: עד 120 בקשות בדקה, ועד 10 ניסיונות עם סוד שגוי בדקה (429).
- החלפת סוד: יוצרים סוד חדש, `supabase secrets set`, ומעדכנים אותו בדף החיבורים של "המשרד".
- ניתוק מיידי: `supabase functions delete office-bridge --project-ref syxutnwbpjsvzlwfpvyc`, או החלפת הסוד.
