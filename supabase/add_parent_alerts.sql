-- ============================================================================
-- OAV MANTRA - SUPABASE MIGRATION: PARENT CONTACT GATE & INCOMPLETE-CLASS ALERTS
-- Project: bnlymzocydhmpuzmiwlz
-- Run this in Supabase Dashboard -> SQL Editor -> Click 'Run'
-- ============================================================================

-- 1. Add Parent / Guardian contact columns to students table
ALTER TABLE public.students
ADD COLUMN IF NOT EXISTS parent_mobile VARCHAR(20);

ALTER TABLE public.students
ADD COLUMN IF NOT EXISTS parent_name VARCHAR(120);

-- 2. Track whether a lesson was only opened/viewed vs completed
ALTER TABLE public.lesson_progress
ADD COLUMN IF NOT EXISTS status VARCHAR(20) NOT NULL DEFAULT 'completed';

ALTER TABLE public.lesson_progress
ADD COLUMN IF NOT EXISTS viewed_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP;

-- Allow NULL completed_at (and no implicit timestamp default) when lesson has only been viewed so far
DO $$
BEGIN
    ALTER TABLE public.lesson_progress ALTER COLUMN completed_at DROP NOT NULL;
    ALTER TABLE public.lesson_progress ALTER COLUMN completed_at DROP DEFAULT;
EXCEPTION
    WHEN OTHERS THEN NULL;
END $$;

-- 3. Class Alert Logs table (tracks notifications sent to student & parent numbers + prevents duplicates)
CREATE TABLE IF NOT EXISTS public.class_alert_logs (
    id BIGSERIAL PRIMARY KEY,
    enrollment_id VARCHAR(50) NOT NULL REFERENCES public.students(enrollment_id) ON DELETE CASCADE,
    lesson_id BIGINT NOT NULL REFERENCES public.lessons(id) ON DELETE CASCADE,
    student_mobile VARCHAR(20),
    parent_mobile VARCHAR(20),
    alert_type VARCHAR(30) NOT NULL CHECK (alert_type IN ('not_viewed', 'incomplete')),
    channel VARCHAR(30) NOT NULL DEFAULT 'multi',
    delivery_status VARCHAR(30) NOT NULL DEFAULT 'sent',
    provider_summary TEXT,
    sent_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE (enrollment_id, lesson_id, alert_type)
);

CREATE INDEX IF NOT EXISTS idx_class_alert_logs_enrollment ON public.class_alert_logs(enrollment_id);
CREATE INDEX IF NOT EXISTS idx_class_alert_logs_lesson_id ON public.class_alert_logs(lesson_id);
CREATE INDEX IF NOT EXISTS idx_class_alert_logs_sent_at ON public.class_alert_logs(sent_at DESC);
CREATE INDEX IF NOT EXISTS idx_lesson_progress_lesson_id ON public.lesson_progress(lesson_id);

-- Enable strict RLS on class_alert_logs (deny anon/authenticated direct access; server uses service_role)
ALTER TABLE public.class_alert_logs ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Public class alert logs policy" ON public.class_alert_logs;
REVOKE ALL ON public.class_alert_logs FROM anon, authenticated;
GRANT ALL ON public.class_alert_logs TO service_role;

-- 4. Confirm migration columns
SELECT table_name, column_name, data_type
FROM information_schema.columns
WHERE (table_name = 'students' AND column_name IN ('parent_mobile', 'parent_name'))
   OR (table_name = 'lesson_progress' AND column_name IN ('status', 'viewed_at'))
ORDER BY table_name, column_name;
