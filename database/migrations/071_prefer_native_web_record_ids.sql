BEGIN;

-- Existing issued IDs belong to their source records. The registry only
-- allocates IDs for sources that do not already have one of their own.
CREATE OR REPLACE FUNCTION resolve_or_issue_web_record_ids(
  p_record_ids uuid[],
  p_tenant_id uuid,
  p_platform boolean
) RETURNS TABLE (record_id uuid, display_id text)
LANGUAGE plpgsql
AS $$
DECLARE
  candidate record;
  next_number integer;
  prefix text;
BEGIN
  FOR candidate IN
    SELECT source.id, source.tenant_id, source.entity_type, t.company_prefix
    FROM web_record_sources source
    LEFT JOIN tenants t ON t.id = source.tenant_id
    WHERE source.id = ANY(p_record_ids)
      AND (p_platform OR source.tenant_id = p_tenant_id)
      AND source.display_id IS NULL
      AND source.entity_type NOT IN ('CMP', 'BRN', 'STF', 'ITM', 'SAL', 'ORD', 'SUP', 'LEV', 'POL', 'OFF', 'RES')
      AND NOT EXISTS (SELECT 1 FROM web_record_identifiers saved WHERE saved.record_id = source.id)
    ORDER BY source.tenant_id, source.entity_type, source.id
  LOOP
    PERFORM pg_advisory_xact_lock(hashtextextended(candidate.id::text, 0));
    CONTINUE WHEN EXISTS (SELECT 1 FROM web_record_identifiers saved WHERE saved.record_id = candidate.id);

    prefix := CASE WHEN candidate.tenant_id IS NULL THEN 'SYS' ELSE candidate.company_prefix END;
    CONTINUE WHEN prefix IS NULL;
    INSERT INTO web_record_id_counters AS counter (company_prefix, entity_type, last_value)
    VALUES (prefix, candidate.entity_type, 1)
    ON CONFLICT (company_prefix, entity_type)
    DO UPDATE SET last_value = counter.last_value + 1 WHERE counter.last_value < 99999
    RETURNING counter.last_value INTO next_number;
    CONTINUE WHEN next_number IS NULL;

    INSERT INTO web_record_identifiers (record_id, tenant_id, display_id)
    VALUES (candidate.id, candidate.tenant_id, prefix || '-' || candidate.entity_type || '-' || lpad(next_number::text, 5, '0'))
    ON CONFLICT ON CONSTRAINT web_record_identifiers_pkey DO NOTHING;
  END LOOP;

  RETURN QUERY
    WITH native_ids AS (
      SELECT source.id, source.display_id FROM web_record_sources source
      WHERE source.id = ANY(p_record_ids) AND source.display_id IS NOT NULL
        AND (p_platform OR source.tenant_id = p_tenant_id)
    )
    SELECT native.id, native.display_id FROM native_ids native
    UNION ALL
    SELECT saved.record_id, saved.display_id FROM web_record_identifiers saved
    WHERE saved.record_id = ANY(p_record_ids) AND (p_platform OR saved.tenant_id = p_tenant_id)
      AND NOT EXISTS (SELECT 1 FROM native_ids native WHERE native.id = saved.record_id)
      -- A retained mapping must never reveal a live record's ID for a different UUID.
      AND NOT EXISTS (
        SELECT 1 FROM web_record_sources live
        WHERE live.display_id = saved.display_id AND live.id <> saved.record_id
          AND (p_platform OR live.tenant_id = p_tenant_id)
      );
END;
$$;

COMMIT;
