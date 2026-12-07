-- ============================================================================
-- OAV MANTRA - OPTIONAL PARENT CONTACT, MULTI-STUDENT PHONE/EMAIL & SINGLE-SESSION LOCK
-- 1. Ensures optional parent_mobile / parent_name and session-lock columns exist.
-- 2. Drops any legacy single-column UNIQUE constraints or UNIQUE indexes on
--    students(mobile) or students(email) so multiple students (e.g. siblings)
--    can register and log in using one shared mobile number or email ID.
-- 3. Adds single-active-session nonce + expiry index per Enrollment ID.
-- Run this in Supabase SQL Editor.
-- ============================================================================

ALTER TABLE public.students
    ADD COLUMN IF NOT EXISTS parent_mobile VARCHAR(20),
    ADD COLUMN IF NOT EXISTS parent_name VARCHAR(120),
    ADD COLUMN IF NOT EXISTS active_session_nonce VARCHAR(64),
    ADD COLUMN IF NOT EXISTS active_session_expires_at TIMESTAMP WITH TIME ZONE;

CREATE INDEX IF NOT EXISTS idx_students_active_session
    ON public.students(enrollment_id, active_session_nonce);

-- Drop any legacy UNIQUE constraints or UNIQUE indexes solely on mobile or email
DO $$
DECLARE
    rec RECORD;
BEGIN
    FOR rec IN
        SELECT conname
        FROM pg_constraint c
        JOIN pg_class t ON c.conrelid = t.oid
        JOIN pg_namespace n ON n.oid = t.relnamespace
        WHERE n.nspname = 'public'
          AND t.relname = 'students'
          AND c.contype = 'u'
          AND array_length(c.conkey, 1) = 1
          AND EXISTS (
              SELECT 1
              FROM pg_attribute a
              WHERE a.attrelid = t.oid
                AND a.attnum = c.conkey[1]
                AND a.attname IN ('mobile', 'email')
          )
    LOOP
        EXECUTE format('ALTER TABLE public.students DROP CONSTRAINT IF EXISTS %I', rec.conname);
    END LOOP;

    FOR rec IN
        SELECT i.relname AS index_name
        FROM pg_index ix
        JOIN pg_class t ON ix.indrelid = t.oid
        JOIN pg_class i ON ix.indexrelid = i.oid
        JOIN pg_namespace n ON n.oid = t.relnamespace
        LEFT JOIN pg_constraint c ON c.conindid = i.oid
        WHERE n.nspname = 'public'
          AND t.relname = 'students'
          AND ix.indisunique = TRUE
          AND c.oid IS NULL
          AND ix.indnatts = 1
          AND EXISTS (
              SELECT 1
              FROM pg_attribute a
              WHERE a.attrelid = t.oid
                AND a.attnum = (ix.indkey::smallint[])[1]
                AND a.attname IN ('mobile', 'email')
          )
    LOOP
        EXECUTE format('DROP INDEX IF EXISTS public.%I', rec.index_name);
    END LOOP;
END $$;
