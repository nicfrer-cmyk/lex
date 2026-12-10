-- הגשר ל"המשרד", שלב 2: הצעות שנכנסות לתור האישורים הקיים (ai_approvals).
-- הגשר מכניס שורה pending עם source='office'. ההחלה על ה-CRM קורית רק בדפדפן,
-- כשעורך הדין לוחץ "אשר ובצע" (aiApplyApproval → saveDB).

alter table public.ai_approvals drop constraint if exists ai_approvals_source_check;
alter table public.ai_approvals
  add constraint ai_approvals_source_check check (source in ('agent', 'automation', 'manual', 'office'));

-- אידמפוטנטיות: אותה הצעה מ"המשרד" (אותו ref) לא נשמרת פעמיים.
create unique index if not exists ai_approvals_office_ref_uq
  on public.ai_approvals (office_id, (proposed_payload ->> '_ref'))
  where source = 'office';
