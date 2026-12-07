-- ============================================================================
-- OAV MANTRA - MAXIMUM SUPABASE ROW-LEVEL SECURITY (RLS) HARDENING SCRIPT
-- Project: bnlymzocydhmpuzmiwlz
--
-- PREREQUISITE:
-- Ensure SUPABASE_SERVICE_ROLE_KEY is configured in Vercel Environment Variables
-- and Edge Function Secrets. All Vercel & Edge API routes use service_role
-- (which bypasses RLS safely on the server), while anon/browser requests are
-- denied from accessing ANY student PII, payments, progress, or paid lessons.
-- ============================================================================

-- 1. Enable RLS across all tables
ALTER TABLE IF EXISTS public.students ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.payments ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.courses ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.lessons ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.lesson_progress ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.study_notes ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.announcements ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.quiz_results ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.class_alert_logs ENABLE ROW LEVEL SECURITY;

-- 2. Drop all legacy permissive policies (singular and plural variants)
DROP POLICY IF EXISTS "Public student policy" ON public.students;
DROP POLICY IF EXISTS "Public students policy" ON public.students;
DROP POLICY IF EXISTS "Public payment policy" ON public.payments;
DROP POLICY IF EXISTS "Public payments policy" ON public.payments;
DROP POLICY IF EXISTS "Public courses policy" ON public.courses;
DROP POLICY IF EXISTS "Public lessons policy" ON public.lessons;
DROP POLICY IF EXISTS "Public progress policy" ON public.lesson_progress;
DROP POLICY IF EXISTS "Public lesson progress policy" ON public.lesson_progress;
DROP POLICY IF EXISTS "Public study notes policy" ON public.study_notes;
DROP POLICY IF EXISTS "Public announcements policy" ON public.announcements;
DROP POLICY IF EXISTS "Public quiz results policy" ON public.quiz_results;
DROP POLICY IF EXISTS "Public read active announcements" ON public.announcements;

DROP POLICY IF EXISTS "Enable public enrollment insert" ON public.students;
DROP POLICY IF EXISTS "Enable public payment submission" ON public.payments;
DROP POLICY IF EXISTS "Public read published courses" ON public.courses;
DROP POLICY IF EXISTS "Public read lessons" ON public.lessons;
DROP POLICY IF EXISTS "Public read notes" ON public.study_notes;
DROP POLICY IF EXISTS "Public read announcements" ON public.announcements;

-- 3. Default-DENY for anon & authenticated direct PostgREST access on PII & Paid Content:
-- (No permissive policies are created on students, payments, lessons, study_notes,
--  lesson_progress, quiz_results, or class_alert_logs. Only backend service_role accesses them.)
REVOKE ALL ON public.students FROM anon, authenticated;
REVOKE ALL ON public.payments FROM anon, authenticated;
REVOKE ALL ON public.lessons FROM anon, authenticated;
REVOKE ALL ON public.study_notes FROM anon, authenticated;
REVOKE ALL ON public.lesson_progress FROM anon, authenticated;
REVOKE ALL ON public.quiz_results FROM anon, authenticated;

DO $$
BEGIN
    IF to_regclass('public.class_alert_logs') IS NOT NULL THEN
        DROP POLICY IF EXISTS "Public class alert logs policy" ON public.class_alert_logs;
        REVOKE ALL ON public.class_alert_logs FROM anon, authenticated;
        GRANT ALL ON public.class_alert_logs TO service_role;
        ALTER TABLE public.class_alert_logs FORCE ROW LEVEL SECURITY;
    END IF;
END $$;

GRANT ALL ON ALL TABLES IN SCHEMA public TO service_role;
GRANT ALL ON ALL SEQUENCES IN SCHEMA public TO service_role;

-- 4. Public read-only access ONLY to non-sensitive catalog courses & active notices
REVOKE ALL ON public.courses FROM anon, authenticated;
REVOKE ALL ON public.announcements FROM anon, authenticated;
GRANT SELECT ON public.courses TO anon, authenticated;
GRANT SELECT ON public.announcements TO anon, authenticated;

CREATE POLICY "Public read published courses"
    ON public.courses FOR SELECT
    TO anon, authenticated
    USING (published = TRUE);

CREATE POLICY "Public read active announcements"
    ON public.announcements FOR SELECT
    TO anon, authenticated
    USING (is_active = TRUE);

-- 5. Force RLS even for table owners where appropriate (service_role retains bypassrls)
ALTER TABLE public.students FORCE ROW LEVEL SECURITY;
ALTER TABLE public.payments FORCE ROW LEVEL SECURITY;
ALTER TABLE public.lesson_progress FORCE ROW LEVEL SECURITY;
ALTER TABLE public.quiz_results FORCE ROW LEVEL SECURITY;
ALTER TABLE public.lessons FORCE ROW LEVEL SECURITY;
ALTER TABLE public.study_notes FORCE ROW LEVEL SECURITY;

-- 6. Verification Check
SELECT schemaname, tablename, policyname, cmd, permissive
FROM pg_policies
WHERE schemaname = 'public'
ORDER BY tablename, policyname;
