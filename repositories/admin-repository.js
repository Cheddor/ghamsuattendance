function createAdminRepository(pool) {
    return {
        async listAuditLogs({ limit = 50, offset = 0, action } = {}) {
            const values = [Math.min(Number(limit) || 50, 200), Math.max(Number(offset) || 0, 0)];
            const filter = action ? 'WHERE action_type = $3' : '';
            if (action) values.push(action);
            const result = await pool.query(
                `SELECT id, action_type, details, created_at
                 FROM audit_logs ${filter}
                 ORDER BY created_at DESC, id DESC LIMIT $1 OFFSET $2`,
                values
            );
            return result.rows;
        },

        async listAccounts() {
            const result = await pool.query(
                `SELECT id, email, is_active, created_at, updated_at
                 FROM admins ORDER BY email`
            );
            return result.rows;
        },

        async setAccountStatus(id, isActive) {
            const result = await pool.query(
                `UPDATE admins SET is_active = $1, updated_at = CURRENT_TIMESTAMP
                 WHERE id = $2 RETURNING id, email, is_active, created_at, updated_at`,
                [isActive, id]
            );
            return result.rows[0] || null;
        }
    };
}

module.exports = { createAdminRepository };
