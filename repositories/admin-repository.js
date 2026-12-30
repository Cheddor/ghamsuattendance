function createAdminRepository(pool) {
    return {
        async listAuditLogs({ limit = 50, offset = 0, action } = {}) {
            const values = [Math.min(Number(limit) || 50, 200), Math.max(Number(offset) || 0, 0)];
            const filter = action ? 'WHERE action_type = $3' : '';
            if (action) values.push(action);
            const result = await pool.query(
                `SELECT l.id, l.action_type, l.details, l.actor_admin_id, l.target_admin_id, l.created_at,
                        actor.email AS actor_email, target.email AS target_email
                 FROM audit_logs l
                 LEFT JOIN admins actor ON actor.id = l.actor_admin_id
                 LEFT JOIN admins target ON target.id = l.target_admin_id
                 ${filter ? filter.replace('action_type', 'l.action_type') : ''}
                 ORDER BY l.created_at DESC, l.id DESC LIMIT $1 OFFSET $2`,
                values
            );
            return result.rows;
        },

        async listAccounts() {
            const result = await pool.query(
                `SELECT id, email, is_active, is_approved, is_owner, created_at, updated_at
                 FROM admins ORDER BY email`
            );
            return result.rows;
        },

    };
}

module.exports = { createAdminRepository };
