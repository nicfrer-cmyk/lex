-- נתונים סינתטיים בלבד, לסביבת הבדיקה המקומית (test-env). אף שם, טלפון או מספר כאן אינו אמיתי.
-- משרד בדיקה אחד, ומשרד שני שהגשר לעולם לא אמור לראות (בדיקת בידוד).

insert into public.offices (id, name, vat_rate) values
  ('00000000-0000-4000-a000-000000000001', 'משרד בדיקה', 18),
  ('00000000-0000-4000-a000-000000000002', 'משרד אחר (בידוד)', 18);

insert into public.app_data (office_id, data) values (
  '00000000-0000-4000-a000-000000000001',
  $json${
    "clients": [
      {"id":"cl-leon","name":"לאון בדיקה","type":"individual","phone":"050-0000001","email":"leon@example.test","address":"רחוב הבדיקה 1, עיר לדוגמה","idNum":"000000018","contact":"","contactPhone":"","notes":"לקוח סינתטי לבדיקת הגשר","initials":"לב"},
      {"id":"cl-dana","name":"דנה דוגמה","type":"individual","phone":"050-0000002","email":"dana@example.test","address":"","idNum":"","contact":"","contactPhone":"","notes":"","initials":"דד"}
    ],
    "cases": [
      {"id":"cs-egged","name":"אגד","title":"לאון בדיקה נ' חברת דוגמה","caseType":"debt","client":"cl-leon","amount":12500,"stage":"execution","status":"active","court":"לשכת הוצאה לפועל תל אביב","courtNumber":"","number":"500000-01-26","debtorName":"חברת דוגמה בע\"מ","debtorId":"","notes":"תיק סינתטי"},
      {"id":"cs-other","name":"דוגמה נ' דוגמה","title":"","caseType":"litigation","client":"cl-dana","amount":0,"stage":"filing","status":"active","court":"בית משפט השלום לדוגמה","courtNumber":"","number":"","debtorName":"","debtorId":"","notes":""},
      {"id":"cs-closed","name":"תיק סגור","title":"","caseType":"debt","client":"cl-leon","amount":3000,"stage":"closed","status":"closed","closedAt":"2026-06-01T10:00:00Z","court":"","courtNumber":"","number":"","debtorName":"","debtorId":"","notes":""}
    ],
    "events": [
      {"id":"ev-1","title":"מועד להגשת בקשה","date":"2026-12-10","time":"","location":"","type":"deadline","caseId":"cs-egged","notes":""},
      {"id":"ev-2","title":"דיון","date":"2026-12-20","time":"09:30","location":"בית משפט השלום לדוגמה","type":"hearing","caseId":"cs-other","notes":""},
      {"id":"ev-old","title":"מועד שעבר","date":"2026-01-05","time":"","location":"","type":"deadline","caseId":"cs-egged","notes":""}
    ],
    "tasks": [
      {"id":"tk-1","text":"לבקש ייפוי כוח חתום מלאון","due":"2026-12-05","priority":"urgent","caseId":"cs-egged","done":false},
      {"id":"tk-2","text":"משימה שבוצעה","due":"2026-11-01","priority":"normal","caseId":"cs-egged","done":true}
    ],
    "docs": [
      {"id":"dc-1","name":"בקשת ביצוע – אגד","cat":"בקשות","caseId":"cs-egged","notes":"","date":"1.12.2026","ext":"doc","filePath":"00000000-0000-4000-a000-000000000001/docs/sample.docx","origName":"בקשת ביצוע.docx"}
    ],
    "payments": [], "leads": [], "timeEntries": [], "trustTransactions": [],
    "settings": {"officeProfile": {"name": "משרד בדיקה"}},
    "efilingBundles": {}, "counters": {"nextClientNumber": 3, "caseCounters": {}}
  }$json$::jsonb
), (
  '00000000-0000-4000-a000-000000000002',
  $json${"clients":[{"id":"cl-secret","name":"לקוח של משרד אחר"}],"cases":[{"id":"cs-secret","name":"תיק של משרד אחר","client":"cl-secret","status":"active"}],"events":[],"tasks":[],"docs":[]}$json$::jsonb
);
