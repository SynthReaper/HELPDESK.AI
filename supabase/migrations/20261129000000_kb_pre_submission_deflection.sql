-- Migration: Enable pre-submission KB deflection tracking (Issue #4189)
-- Allows logging self-service deflections without creating a ticket row,
-- supports both UUID and string KB article identifiers, and hardens RLS/RPCs.

-- ============================================================================
-- 1. Alter kb_suggestion_interactions for ticketless deflection logging
-- ============================================================================

ALTER TABLE public.kb_suggestion_interactions
    ALTER COLUMN ticket_id DROP NOT NULL;

ALTER TABLE public.kb_suggestion_interactions
    ALTER COLUMN article_id TYPE TEXT USING article_id::TEXT;

ALTER TABLE public.kb_suggestion_interactions
    ADD COLUMN IF NOT EXISTS query_text TEXT,
    ADD COLUMN IF NOT EXISTS is_pre_submission BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE public.kb_suggestion_interactions
    DROP CONSTRAINT IF EXISTS kb_suggestion_interactions_interaction_type_check;

ALTER TABLE public.kb_suggestion_interactions
    ADD CONSTRAINT kb_suggestion_interactions_interaction_type_check
    CHECK (interaction_type IN ('viewed', 'helpful', 'not_helpful', 'deflected'));

-- Partial index for fast deflection rate analytics
CREATE INDEX IF NOT EXISTS idx_kb_interactions_deflected
    ON public.kb_suggestion_interactions (company_id, created_at DESC)
    WHERE interaction_type = 'deflected';

-- ============================================================================
-- 2. Harden RLS policies with scalar (SELECT auth.uid())
-- ============================================================================

DROP POLICY IF EXISTS "Company members can view KB interactions" ON public.kb_suggestion_interactions;
CREATE POLICY "Company members can view KB interactions" ON public.kb_suggestion_interactions
    FOR SELECT
    USING (
        company_id IN (
            SELECT company_id FROM public.profiles WHERE id = (SELECT auth.uid())
        )
    );

DROP POLICY IF EXISTS "Users can record KB interactions" ON public.kb_suggestion_interactions;
CREATE POLICY "Users can record KB interactions" ON public.kb_suggestion_interactions
    FOR INSERT
    WITH CHECK (
        company_id IN (
            SELECT company_id FROM public.profiles WHERE id = (SELECT auth.uid())
        )
        OR current_setting('role', true) = 'service_role'
    );

DROP POLICY IF EXISTS "Admins can manage KB interactions" ON public.kb_suggestion_interactions;
CREATE POLICY "Admins can manage KB interactions" ON public.kb_suggestion_interactions
    FOR UPDATE
    USING (
        company_id IN (
            SELECT company_id FROM public.profiles
            WHERE id = (SELECT auth.uid()) AND role IN ('admin', 'master_admin')
        )
    );

-- ============================================================================
-- 3. Security-hardened RPCs (SET search_path = '', schema-qualified)
-- ============================================================================

CREATE OR REPLACE FUNCTION public.increment_kb_article_views(article_uuid UUID)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
    UPDATE public.knowledge_base_articles
    SET views = COALESCE(views, 0) + 1
    WHERE id = article_uuid
      AND status = 'published'
      AND (
          current_setting('role', true) = 'service_role'
          OR company_id IS NULL
          OR company_id IN (
              SELECT p.company_id
              FROM public.profiles p
              WHERE p.id = (SELECT auth.uid())
          )
      );
END;
$$;

REVOKE ALL ON FUNCTION public.increment_kb_article_views(UUID) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.increment_kb_article_views(UUID) TO authenticated, service_role;

DROP FUNCTION IF EXISTS public.get_kb_analytics(UUID, INTEGER);
CREATE OR REPLACE FUNCTION public.get_kb_analytics(
    company_id_param UUID,
    days_back INTEGER DEFAULT 30
)
RETURNS TABLE (
    article_id TEXT,
    total_views INTEGER,
    helpful_count INTEGER,
    not_helpful_count INTEGER,
    deflected_count INTEGER,
    helpful_ratio NUMERIC,
    interaction_trend TEXT
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
    IF current_setting('role', true) IS DISTINCT FROM 'service_role'
       AND NOT EXISTS (
           SELECT 1
           FROM public.profiles p
           WHERE p.id = (SELECT auth.uid())
             AND p.company_id = company_id_param
       ) THEN
        RAISE EXCEPTION 'Access denied for requested company analytics'
            USING ERRCODE = '42501';
    END IF;

    RETURN QUERY
    SELECT
        ki.article_id,
        COUNT(*)::INTEGER AS total_views,
        COUNT(*) FILTER (WHERE ki.interaction_type = 'helpful')::INTEGER AS helpful_count,
        COUNT(*) FILTER (WHERE ki.interaction_type = 'not_helpful')::INTEGER AS not_helpful_count,
        COUNT(*) FILTER (WHERE ki.interaction_type = 'deflected')::INTEGER AS deflected_count,
        ROUND(
            COUNT(*) FILTER (WHERE ki.interaction_type IN ('helpful', 'deflected'))::NUMERIC /
            NULLIF(COUNT(*)::NUMERIC, 0) * 100, 2
        ) AS helpful_ratio,
        CASE
            WHEN COUNT(*) > 100 THEN 'trending'
            WHEN COUNT(*) > 50 THEN 'popular'
            ELSE 'baseline'
        END AS interaction_trend
    FROM public.kb_suggestion_interactions ki
    WHERE ki.company_id = company_id_param
        AND ki.created_at >= NOW() - (GREATEST(days_back, 1) || ' days')::INTERVAL
    GROUP BY ki.article_id
    ORDER BY total_views DESC;
END;
$$;

REVOKE ALL ON FUNCTION public.get_kb_analytics(UUID, INTEGER) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_kb_analytics(UUID, INTEGER) TO authenticated, service_role;
