CREATE TABLE IF NOT EXISTS semesters (
    id BIGSERIAL PRIMARY KEY,
    label VARCHAR(160) NOT NULL,
    start_date DATE NOT NULL,
    end_date DATE NOT NULL,
    status VARCHAR(20) NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'active', 'ended', 'archived')),
    created_by_admin_id BIGINT REFERENCES admins(id) ON DELETE SET NULL,
    approved_by_admin_id BIGINT REFERENCES admins(id) ON DELETE SET NULL,
    approved_at TIMESTAMPTZ,
    ended_by_admin_id BIGINT REFERENCES admins(id) ON DELETE SET NULL,
    ended_at TIMESTAMPTZ,
    auto_ended BOOLEAN NOT NULL DEFAULT FALSE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT semesters_date_range_check CHECK (start_date <= end_date)
);

CREATE UNIQUE INDEX IF NOT EXISTS semesters_one_active_idx
    ON semesters ((status))
    WHERE status = 'active';
CREATE INDEX IF NOT EXISTS semesters_status_dates_idx
    ON semesters (status, start_date DESC, end_date DESC);

ALTER TABLE events
    ADD COLUMN IF NOT EXISTS semester_id BIGINT REFERENCES semesters(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS record_type VARCHAR(20) NOT NULL DEFAULT 'trial';

UPDATE events
SET record_type = 'trial', semester_id = NULL
WHERE semester_id IS NULL;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'events_record_type_semester_check'
    ) THEN
        ALTER TABLE events
            ADD CONSTRAINT events_record_type_semester_check
            CHECK (
                (record_type = 'trial' AND semester_id IS NULL)
                OR (record_type = 'semester' AND semester_id IS NOT NULL)
            );
    END IF;
END;
$$;

CREATE INDEX IF NOT EXISTS events_semester_date_idx
    ON events (semester_id, event_date DESC, id DESC)
    WHERE semester_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS events_trial_date_idx
    ON events (event_date DESC, id DESC)
    WHERE record_type = 'trial';

ALTER TABLE notifications
    DROP CONSTRAINT IF EXISTS notifications_audience_check;
ALTER TABLE notifications
    ADD CONSTRAINT notifications_audience_check
    CHECK (audience IN ('all', 'active_absent', 'event_absent', 'selected'));

ALTER TABLE admin_notifications
    ALTER COLUMN event_id DROP NOT NULL,
    ADD COLUMN IF NOT EXISTS semester_id BIGINT REFERENCES semesters(id) ON DELETE CASCADE,
    ADD COLUMN IF NOT EXISTS created_by_admin_id BIGINT REFERENCES admins(id) ON DELETE SET NULL;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'admin_notifications_semester_id_key'
    ) THEN
        ALTER TABLE admin_notifications
            ADD CONSTRAINT admin_notifications_semester_id_key UNIQUE (semester_id);
    END IF;
END;
$$;

CREATE TABLE IF NOT EXISTS follow_up_templates (
    id BIGSERIAL PRIMARY KEY,
    name VARCHAR(120) NOT NULL,
    body TEXT NOT NULL,
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    created_by_admin_id BIGINT REFERENCES admins(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

INSERT INTO follow_up_templates (name, body)
SELECT 'Attendance check-in',
       'Hi {{name}}, we noticed you missed {{missed}} of the last {{total}} services. We hope you are doing well and would be glad to see you at the next service.'
WHERE NOT EXISTS (
    SELECT 1 FROM follow_up_templates WHERE name = 'Attendance check-in'
);

CREATE TABLE IF NOT EXISTS follow_up_contacts (
    id BIGSERIAL PRIMARY KEY,
    member_id BIGINT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
    record_type VARCHAR(20) NOT NULL CHECK (record_type IN ('semester', 'trial')),
    semester_id BIGINT REFERENCES semesters(id) ON DELETE CASCADE,
    event_id BIGINT REFERENCES events(id) ON DELETE SET NULL,
    status VARCHAR(40) NOT NULL CHECK (status IN (
        'not_contacted',
        'contacted',
        'no_response',
        'promised_to_attend',
        'excuse_travelling',
        'escalated_to_owner'
    )),
    channel VARCHAR(30) NOT NULL DEFAULT 'other'
        CHECK (channel IN ('in_app', 'email', 'phone', 'in_person', 'other')),
    note TEXT NOT NULL DEFAULT '',
    contacted_by_admin_id BIGINT REFERENCES admins(id) ON DELETE SET NULL,
    contacted_at TIMESTAMPTZ,
    next_follow_up_date DATE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT follow_up_scope_check CHECK (
        (record_type = 'trial' AND semester_id IS NULL)
        OR (record_type = 'semester' AND semester_id IS NOT NULL)
    )
);

CREATE INDEX IF NOT EXISTS follow_up_contacts_member_created_idx
    ON follow_up_contacts (member_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS follow_up_contacts_scope_status_idx
    ON follow_up_contacts (record_type, semester_id, status, next_follow_up_date);
CREATE INDEX IF NOT EXISTS follow_up_contacts_admin_created_idx
    ON follow_up_contacts (contacted_by_admin_id, contacted_at DESC)
    WHERE contacted_at IS NOT NULL;
