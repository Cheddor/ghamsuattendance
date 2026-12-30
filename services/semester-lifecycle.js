async function insertAudit(client, action, actorAdminId, details, targetAdminId = null) {
    await client.query(
        'INSERT INTO audit_logs (action_type, details, actor_admin_id, target_admin_id) VALUES ($1, $2, $3, $4)',
        [action, details, actorAdminId, targetAdminId]
    );
}

async function notifySemesterExport(client, semester, actorAdminId = null) {
    const notice = await client.query(`
        INSERT INTO admin_notifications (semester_id, title, body, created_by_admin_id)
        VALUES ($1, $2, $3, $4)
        ON CONFLICT (semester_id) DO NOTHING
        RETURNING id
    `, [
        semester.id,
        'Semester attendance Excel is available',
        `The attendance workbook for ${semester.label} (${semester.start_date} to ${semester.end_date}) is available for download.`,
        actorAdminId
    ]);
    if (!notice.rowCount) return;

    const admins = await client.query(
        'SELECT id FROM admins WHERE is_active = TRUE AND is_approved = TRUE ORDER BY id'
    );
    for (const admin of admins.rows) {
        await client.query(
            'INSERT INTO admin_notification_recipients (notification_id, admin_id) VALUES ($1, $2)',
            [notice.rows[0].id, admin.id]
        );
    }
}

async function archivePreviousActive(client, actorAdminId, newSemesterId) {
    const previous = await client.query(`
        SELECT id, label, start_date, end_date
        FROM semesters
        WHERE status = 'active' AND id <> $1
        FOR UPDATE
    `, [newSemesterId]);
    for (const semester of previous.rows) {
        await client.query(`
            UPDATE semesters
            SET status = 'archived', ended_by_admin_id = $1,
                ended_at = CURRENT_TIMESTAMP, auto_ended = FALSE,
                updated_at = CURRENT_TIMESTAMP
            WHERE id = $2
        `, [actorAdminId, semester.id]);
        await insertAudit(
            client,
            'SEMESTER_ARCHIVED',
            actorAdminId,
            `Archived ${semester.label} while activating a replacement semester.`,
        );
        await notifySemesterExport(client, semester, actorAdminId);
    }
}

async function approveSemester(client, semesterId, actorAdminId) {
    await client.query("SELECT pg_advisory_xact_lock(hashtext('ghamsu-attendance:active-semester'))");
    const target = await client.query(
        'SELECT id, label, status FROM semesters WHERE id = $1 FOR UPDATE',
        [semesterId]
    );
    if (!target.rowCount) return null;
    if (target.rows[0].status === 'active') return target.rows[0];
    if (target.rows[0].status !== 'pending') {
        const error = new Error('Only a pending semester can be approved.');
        error.status = 409;
        throw error;
    }

    await archivePreviousActive(client, actorAdminId, semesterId);
    const activated = await client.query(`
        UPDATE semesters
        SET status = 'active', approved_by_admin_id = $1,
            approved_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
        WHERE id = $2
        RETURNING *
    `, [actorAdminId, semesterId]);
    await insertAudit(
        client,
        'SEMESTER_APPROVED',
        actorAdminId,
        `Approved and activated ${activated.rows[0].label}.`
    );
    return activated.rows[0];
}

async function endSemester(client, semesterId, actorAdminId, { automatic = false, reason = '' } = {}) {
    const ended = await client.query(`
        UPDATE semesters
        SET status = 'ended',
            ended_by_admin_id = $2,
            ended_at = CURRENT_TIMESTAMP,
            auto_ended = $3,
            updated_at = CURRENT_TIMESTAMP
        WHERE id = $1 AND status = 'active'
        RETURNING id, label, start_date, end_date, status, auto_ended, ended_at
    `, [semesterId, actorAdminId, automatic]);
    if (!ended.rowCount) return null;

    const semester = ended.rows[0];
    await insertAudit(
        client,
        automatic ? 'SEMESTER_AUTO_ENDED' : 'SEMESTER_ENDED',
        actorAdminId,
        `${semester.label} ended; auto_ended=${automatic}; export available.${reason ? ` Reason: ${reason}` : ''}`
    );
    await notifySemesterExport(client, semester, actorAdminId);
    return semester;
}

async function endExpiredSemesters(client, { date, time }) {
    const expired = await client.query(`
        SELECT id
        FROM semesters
        WHERE status = 'active'
          AND (end_date < $1::date OR (end_date = $1::date AND $2::time >= TIME '23:59'))
        ORDER BY end_date, id
        FOR UPDATE
    `, [date, time]);
    const ended = [];
    for (const row of expired.rows) {
        const semester = await endSemester(client, row.id, null, { automatic: true });
        if (semester) ended.push(semester);
    }
    return ended;
}

module.exports = {
    approveSemester,
    endExpiredSemesters,
    endSemester,
    notifySemesterExport
};
