function createAttendanceService(pool) {
    return {
        async record(eventId, memberId, { method = 'member', actorAdminId = null } = {}) {
            let client;
            try {
                client = await pool.connect();
                await client.query('BEGIN');
                await client.query('SELECT pg_advisory_xact_lock($1, $2)', [eventId, memberId]);
                const event = await client.query("SELECT id FROM events WHERE id = $1 AND status = 'Active' FOR SHARE", [eventId]);
                if (event.rows.length === 0) {
                    const error = new Error('This service is closed. Check-in is no longer available.');
                    error.code = 'EVENT_CLOSED';
                    throw error;
                }
                const existing = await client.query(
                    'SELECT m.full_name FROM attendance a JOIN members m ON m.id = a.member_id WHERE a.event_id = $1 AND a.member_id = $2 LIMIT 1',
                    [eventId, memberId]
                );
                if (existing.rows.length > 0) {
                    const error = new Error(`${existing.rows[0].full_name} is already checked in for this service.`);
                    error.code = 'ALREADY_CHECKED_IN';
                    throw error;
                }
                const result = await client.query(
                    'INSERT INTO attendance (event_id, member_id, check_in_time, method, manual_actor_id) VALUES ($1, $2, CURRENT_TIMESTAMP, $3, $4) RETURNING id, check_in_time',
                    [eventId, memberId, method, actorAdminId]
                );
                await client.query('COMMIT');
                return result.rows[0];
            } catch (error) {
                if (client) await client.query('ROLLBACK').catch(() => {});
                throw error;
            } finally {
                if (client) client.release();
            }
        }
    };
}

module.exports = { createAttendanceService };
