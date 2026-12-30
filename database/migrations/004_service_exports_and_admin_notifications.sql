ALTER TABLE events
    ADD COLUMN IF NOT EXISTS ended_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS end_reason VARCHAR(40);

CREATE TABLE IF NOT EXISTS admin_notifications (
    id BIGSERIAL PRIMARY KEY,
    event_id BIGINT NOT NULL UNIQUE REFERENCES events(id) ON DELETE CASCADE,
    title VARCHAR(160) NOT NULL,
    body TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS admin_notification_recipients (
    notification_id BIGINT NOT NULL REFERENCES admin_notifications(id) ON DELETE CASCADE,
    admin_id BIGINT NOT NULL REFERENCES admins(id) ON DELETE CASCADE,
    read_at TIMESTAMPTZ,
    delivered_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (notification_id, admin_id)
);

CREATE INDEX IF NOT EXISTS admin_notification_recipients_unread_idx
    ON admin_notification_recipients (admin_id, delivered_at DESC)
    WHERE read_at IS NULL;

INSERT INTO events (event_type, event_date, status)
SELECT
    'Trial Test Service',
    DATE '2026-12-30',
    CASE
        WHEN (CURRENT_TIMESTAMP AT TIME ZONE 'Africa/Accra')::date = DATE '2026-12-30'
            THEN 'Active'
        ELSE 'Closed'
    END
WHERE NOT EXISTS (
    SELECT 1
    FROM events
    WHERE event_type = 'Trial Test Service'
      AND event_date = DATE '2026-12-30'
);
