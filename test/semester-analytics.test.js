const assert = require('node:assert/strict');
const { describe, test } = require('node:test');
const { isSemesterExpired, summarizeSemester } = require('../services/semester-analytics');

describe('semester analytics helpers', () => {
    test('ends at 23:59 Africa/Accra and catches an already-past cutoff', () => {
        assert.equal(isSemesterExpired('2026-12-30', new Date('2026-12-30T23:58:59Z')), false);
        assert.equal(isSemesterExpired('2026-12-30', new Date('2026-12-30T23:59:00Z')), true);
        assert.equal(isSemesterExpired('2026-12-30', new Date('2026-12-31T00:00:00Z')), true);
    });

    test('derives attendance, service and streak observations from supplied records', () => {
        const analysis = summarizeSemester(
            { id: 7, label: 'Test Semester', start_date: '2026-01-01', end_date: '2026-01-31', status: 'ended' },
            [
                { id: 1, event_type: 'Sunday Service', event_date: '2026-01-04', status: 'Closed', attendance: 2, possible: 4, attendance_rate: 0.5 },
                { id: 2, event_type: 'Sunday Service', event_date: '2026-01-11', status: 'Closed', attendance: 1, possible: 4, attendance_rate: 0.25 }
            ],
            [
                { id: 1, full_name: 'Ada Member', email: 'ada@example.test', attended: 2, possible: 2, attendance_by_service: [true, true] },
                { id: 2, full_name: 'Bo Member', email: 'bo@example.test', attended: 1, possible: 2, attendance_by_service: [false, true] },
                { id: 3, full_name: 'Cy Member', email: 'cy@example.test', attended: 0, possible: 2, attendance_by_service: [false, false] }
            ],
            [{ status: 'promised_to_attend' }, { status: 'no_response' }]
        );

        assert.equal(analysis.totals.attendance, 3);
        assert.equal(analysis.totals.possible, 8);
        assert.equal(analysis.totals.attendance_rate, 3 / 8);
        assert.equal(analysis.totals.under_50_percent, 1);
        assert.equal(analysis.totals.repeat_absentees, 0);
        assert.equal(analysis.services[1].attendance_rate, 0.25);
        assert.equal(analysis.weekly.length, 2);
        assert.equal(analysis.top_members[0].full_name, 'Ada Member');
        assert.equal(analysis.top_members[0].longest_streak, 2);
        assert.match(analysis.narrative, /37\.5%/);
        assert.match(analysis.narrative, /Ada Member/);
    });
});
