ALTER TABLE admins
    ADD COLUMN IF NOT EXISTS is_owner BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS is_approved BOOLEAN NOT NULL DEFAULT TRUE;

ALTER TABLE audit_logs
    ADD COLUMN IF NOT EXISTS actor_admin_id BIGINT,
    ADD COLUMN IF NOT EXISTS target_admin_id BIGINT;

ALTER TABLE members
    ADD COLUMN IF NOT EXISTS is_active BOOLEAN NOT NULL DEFAULT TRUE;

ALTER TABLE attendance
    ADD COLUMN IF NOT EXISTS method VARCHAR(30) NOT NULL DEFAULT 'member',
    ADD COLUMN IF NOT EXISTS manual_actor_id BIGINT REFERENCES admins(id) ON DELETE SET NULL;

CREATE TABLE IF NOT EXISTS notifications (
    id BIGSERIAL PRIMARY KEY,
    title VARCHAR(160) NOT NULL,
    body TEXT NOT NULL,
    audience VARCHAR(30) NOT NULL CHECK (audience IN ('all', 'active_absent', 'event_absent')),
    event_id BIGINT REFERENCES events(id) ON DELETE SET NULL,
    created_by_admin_id BIGINT REFERENCES admins(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS notification_recipients (
    notification_id BIGINT NOT NULL REFERENCES notifications(id) ON DELETE CASCADE,
    member_id BIGINT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
    read_at TIMESTAMPTZ,
    delivered_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (notification_id, member_id)
);

CREATE INDEX IF NOT EXISTS notification_recipients_member_unread_idx
    ON notification_recipients (member_id, delivered_at DESC)
    WHERE read_at IS NULL;

DO $$
DECLARE
    owner_email TEXT := LOWER(COALESCE(NULLIF(current_setting('app.owner_email', TRUE), ''), 'kwofieraymond102@gmail.com'));
BEGIN
    IF EXISTS (SELECT 1 FROM admins WHERE LOWER(email) = owner_email) THEN
        UPDATE admins SET is_owner = TRUE, is_approved = TRUE, is_active = TRUE
        WHERE LOWER(email) = owner_email;
    ELSIF EXISTS (SELECT 1 FROM admins) THEN
        UPDATE admins SET is_owner = TRUE, is_approved = TRUE, is_active = TRUE
        WHERE id = (SELECT id FROM admins ORDER BY id LIMIT 1);
    END IF;
END;
$$;
