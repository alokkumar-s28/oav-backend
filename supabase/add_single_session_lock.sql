-- ============================================================================
-- OAV MANTRA - SINGLE-ACTIVE-SESSION LOCK PER STUDENT ID MIGRATION
-- Ensures each Enrollment ID allows only one concurrent active login, while
-- allowing multiple students to register/login using one mobile or email.
-- Run this in Supabase SQL Editor.
-- ============================================================================

ALTER TABLE public.students
    ADD COLUMN IF NOT EXISTS active_session_nonce VARCHAR(64),
    ADD COLUMN IF NOT EXISTS active_session_expires_at TIMESTAMP WITH TIME ZONE;

CREATE INDEX IF NOT EXISTS idx_students_active_session
    ON public.students(enrollment_id, active_session_nonce);

