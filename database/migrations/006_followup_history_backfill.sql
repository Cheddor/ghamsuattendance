DO $$
DECLARE
    legacy_record RECORD;
    contact JSONB;
    legacy_member_id BIGINT;
    legacy_event_id BIGINT;
    legacy_status VARCHAR(40);
    service_record RECORD;
BEGIN
    FOR legacy_record IN
        SELECT id, details, actor_admin_id, created_at
        FROM audit_logs
        WHERE action_type = 'FOLLOW_UP_CONTACT_RECORDED'
        ORDER BY id
    LOOP
        BEGIN
            contact := legacy_record.details::jsonb;
            legacy_member_id := NULLIF(contact ->> 'memberId', '')::BIGINT;
            legacy_event_id := NULLIF(contact ->> 'eventId', '')::BIGINT;
            legacy_status := CASE contact ->> 'outcome'
                WHEN 'contacted' THEN 'contacted'
                WHEN 'resolved' THEN 'contacted'
                WHEN 'no_response' THEN 'no_response'
                WHEN 'follow_up_needed' THEN 'no_response'
                ELSE NULL
            END;

            IF legacy_member_id IS NULL OR legacy_event_id IS NULL OR legacy_status IS NULL THEN
                CONTINUE;
            END IF;

            SELECT record_type, semester_id
            INTO service_record
            FROM events
            WHERE id = legacy_event_id;
            IF NOT FOUND OR NOT EXISTS (SELECT 1 FROM members WHERE id = legacy_member_id) THEN
                CONTINUE;
            END IF;

            INSERT INTO follow_up_contacts (
                member_id, record_type, semester_id, event_id, status, channel, note,
                contacted_by_admin_id, contacted_at, created_at, updated_at
            )
            SELECT legacy_member_id,
                   COALESCE(service_record.record_type, 'trial'),
                   service_record.semester_id,
                   legacy_event_id,
                   legacy_status,
                   CASE contact ->> 'contactMethod'
                       WHEN 'email' THEN 'email'
                       WHEN 'phone' THEN 'phone'
                       WHEN 'in_person' THEN 'in_person'
                       ELSE 'other'
                   END,
                   COALESCE(contact ->> 'note', ''),
                   CASE
                       WHEN EXISTS (SELECT 1 FROM admins WHERE id = legacy_record.actor_admin_id)
                           THEN legacy_record.actor_admin_id
                       ELSE NULL
                   END,
                   legacy_record.created_at,
                   legacy_record.created_at,
                   legacy_record.created_at
            WHERE NOT EXISTS (
                SELECT 1
                FROM follow_up_contacts existing
                WHERE existing.member_id = legacy_member_id
                  AND existing.event_id = legacy_event_id
                  AND existing.contacted_at = legacy_record.created_at
            );
        EXCEPTION
            WHEN invalid_text_representation OR invalid_parameter_value THEN
                RAISE NOTICE 'Skipped malformed legacy follow-up audit record %.', legacy_record.id;
        END;
    END LOOP;
END;
$$;
