-- ============================================================================
-- OAV MANTRA - SUPABASE SECURITY HARDENING: LOCK DOWN ANONYMOUS TABLE ACCESS
-- RUN THIS ONLY AFTER:
--   1. Setting SUPABASE_SERVICE_ROLE_KEY in Vercel Environment Variables
--      (alongside ADMIN_TOKEN, SMTP_USER, SMTP_PASS, OAV_DRIVE_SECRET_KEY)
--   2. Running add_drive_columns.sql in Supabase SQL Editor
--   3. Redeploying Vercel so /api/admin and serverless endpoints use service_role
--
-- IMPORTANT: Note that frontend browser flows in supabase-client.js use anon key
-- directly ONLY when no server proxy intercepts them. Locking students/payments
-- for anon stops public PII dumps immediately. After running this script, all
-- admin reads/writes go securely through Vercel /api/admin using service_role.
-- ============================================================================

-- Remove permissive USING (TRUE) policies on sensitive student & payment tables
DROP POLICY IF EXISTS "Public students policy" ON public.students;
DROP POLICY IF EXISTS "Public payments policy" ON public.payments;
DROP POLICY IF EXISTS "Public lesson progress policy" ON public.lesson_progress;
DROP POLICY IF EXISTS "Public quiz results policy" ON public.quiz_results;
DROP POLICY IF EXISTS "Public class alert logs policy" ON public.class_alert_logs;
DROP POLICY IF EXISTS "Public announcements policy" ON public.announcements;
DROP POLICY IF EXISTS "Public courses policy" ON public.courses;
DROP POLICY IF EXISTS "Public lessons policy" ON public.lessons;
DROP POLICY IF EXISTS "Public study notes policy" ON public.study_notes;

-- Public catalog / curriculum tables: READ-ONLY for anon (writes require service_role)
CREATE POLICY "Read public announcements" ON public.announcements
    FOR SELECT USING (is_active = TRUE);

CREATE POLICY "Read published courses" ON public.courses
    FOR SELECT USING (published = TRUE);

CREATE POLICY "Read lessons" ON public.lessons
    FOR SELECT USING (TRUE);

CREATE POLICY "Read study notes" ON public.study_notes
    FOR SELECT USING (TRUE);

-- Sensitive tables (students, payments, lesson_progress, quiz_results):
-- No anon SELECT/UPDATE/DELETE policies -> only Supabase service_role (backend/Vercel)
-- can read or modify them once student auth/enroll/payment routes also move behind /api/*.
-- If frontend enrollment/login still uses direct Supabase REST with anon key, either:
--   (A) Proxy /api/enroll, /api/payments, /api/student/* through Vercel /api/*.js using service_role, OR
--   (B) Keep ONLY INSERT on students/payments temporarily until those routes are serverless.
-- Recommended for immediate zero-downtime protection against data scraping:
DROP POLICY IF EXISTS "Allow enrollment insert only" ON public.students;
DROP POLICY IF EXISTS "Allow payment insert only" ON public.payments;
CREATE POLICY "Allow enrollment insert only" ON public.students
    FOR INSERT WITH CHECK (status IN ('pending_payment', 'payment_review'));
CREATE POLICY "Allow payment insert only" ON public.payments
    FOR INSERT WITH CHECK (status = 'pending_verification');
