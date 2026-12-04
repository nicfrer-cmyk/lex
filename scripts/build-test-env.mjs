// בונה את סביבת הבדיקה המקומית (test-env/) מתוך קבצי הסכימה הקיימים, בלי לשנות אותם.
//
//   node scripts/build-test-env.mjs
//   npx supabase start --workdir test-env
//   npx supabase db reset --workdir test-env     (בונה מחדש: סכימה + מיגרציות + נתונים סינתטיים)
//
// הסדר: supabase-schema.sql → phase1 → fix, fix2…fix17 (כפי שהורצו בייצור) → supabase/migrations/.
// התוצר נכתב ל-test-env/supabase/migrations ו-test-env/supabase/functions (לא נשמרים ב-git; נבנים מחדש).
// הנתונים בסביבה הזו סינתטיים בלבד (test-env/supabase/seed.sql). לעולם לא לחבר אותה לפרויקט הייצור.

import { readFileSync, writeFileSync, readdirSync, rmSync, mkdirSync, cpSync, existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const out = join(root, "test-env", "supabase");

const fixNum = (f) => {
  const m = f.match(/^supabase-schema-phase1-fix(\d*)\.sql$/);
  return m ? Number(m[1] || 1) : null;
};
const fixes = readdirSync(root)
  .filter((f) => fixNum(f) !== null)
  .sort((a, b) => fixNum(a) - fixNum(b));
const baseline = ["supabase-schema.sql", "supabase-schema-phase1.sql", ...fixes];

const parts = baseline.map((f) => `-- ===== ${f} =====\n${readFileSync(join(root, f), "utf8")}\n`);
rmSync(join(out, "migrations"), { recursive: true, force: true });
mkdirSync(join(out, "migrations"), { recursive: true });
writeFileSync(join(out, "migrations", "20260101000000_baseline_history.sql"), `-- נוצר אוטומטית ע"י scripts/build-test-env.mjs. לא לערוך.\n\n${parts.join("\n")}`);

const migDir = join(root, "supabase", "migrations");
const migs = readdirSync(migDir).filter((f) => f.endsWith(".sql")).sort();
for (const f of migs) cpSync(join(migDir, f), join(out, "migrations", f));

// גרסאות מקומיות חדשות של Supabase יוצרות טבלאות בלי ההרשאות הרגילות (select/insert/update/delete)
// ל-anon/authenticated/service_role, בעוד שפרויקט הענן של LexTrack (שנוצר לפני כן) כן נותן אותן:
// הדפדפן קורא וכותב את app_data ב-RLS, ו-ai-worker קורא עם service_role. כדי שהבדיקה תשקף את
// הייצור, נותנים אותן כאן — רק בסביבת הבדיקה. RLS עדיין חל על anon ו-authenticated.
writeFileSync(
  join(out, "migrations", "99999999999999_test_env_default_grants.sql"),
  `-- נוצר אוטומטית ע"י scripts/build-test-env.mjs, לסביבת הבדיקה בלבד. לא קיים בייצור ולא נדרש בו.
grant select, insert, update, delete on all tables in schema public to anon, authenticated, service_role;
grant usage, select on all sequences in schema public to anon, authenticated, service_role;
`,
);

rmSync(join(out, "functions"), { recursive: true, force: true });
if (existsSync(join(root, "supabase", "functions"))) cpSync(join(root, "supabase", "functions"), join(out, "functions"), { recursive: true });

console.log(`baseline: ${baseline.length} קבצים · migrations: ${migs.length} · functions הועתקו`);
