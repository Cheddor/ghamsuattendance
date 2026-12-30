function accraParts(now = new Date()) {
    const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Africa/Accra',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23'
    }).formatToParts(now);
    return Object.fromEntries(parts.map(part => [part.type, part.value]));
}

function isSemesterExpired(endDate, now = new Date()) {
    const parts = accraParts(now);
    const localDate = `${parts.year}-${parts.month}-${parts.day}`;
    if (localDate > String(endDate).slice(0, 10)) return true;
    return localDate === String(endDate).slice(0, 10)
        && Number(parts.hour) === 23
        && Number(parts.minute) >= 59;
}

function summarizeSemester(semester, serviceRows, memberRows, contactRows = []) {
    const services = serviceRows.map(service => ({
        ...service,
        attendance: Number(service.attendance) || 0,
        possible: Number(service.possible) || 0,
        attendance_rate: Number(service.attendance_rate) || 0
    }));
    const members = memberRows.map(member => {
        const attended = Number(member.attended) || 0;
        const possible = Number(member.possible) || 0;
        const flags = Array.isArray(member.attendance_by_service) ? member.attendance_by_service : [];
        let currentStreak = 0;
        let longestStreak = 0;
        let missedConsecutive = 0;
        let stillCountingMisses = true;
        flags.forEach(flag => {
            if (flag) {
                currentStreak += 1;
                longestStreak = Math.max(longestStreak, currentStreak);
                stillCountingMisses = false;
            } else {
                currentStreak = 0;
                if (stillCountingMisses) missedConsecutive += 1;
            }
        });
        return {
            ...member,
            attended,
            possible,
            attendance_rate: possible ? attended / possible : 0,
            current_streak: currentStreak,
            longest_streak: longestStreak,
            missed_consecutive: missedConsecutive
        };
    });

    const totalAttendance = services.reduce((total, service) => total + service.attendance, 0);
    const totalPossible = services.reduce((total, service) => total + service.possible, 0);
    const attendanceRate = totalPossible ? totalAttendance / totalPossible : 0;
    const sortedServices = [...services].sort((a, b) => a.attendance_rate - b.attendance_rate);
    const weeklyMap = new Map();
    services.forEach(service => {
        const weekStart = new Date(`${String(service.event_date).slice(0, 10)}T00:00:00Z`);
        weekStart.setUTCDate(weekStart.getUTCDate() - ((weekStart.getUTCDay() + 6) % 7));
        const key = weekStart.toISOString().slice(0, 10);
        const week = weeklyMap.get(key) || { week_start: key, services: 0, attendance: 0, possible: 0 };
        week.services += 1;
        week.attendance += service.attendance;
        week.possible += service.possible;
        weeklyMap.set(key, week);
    });
    const weekly = [...weeklyMap.values()].sort((a, b) => a.week_start.localeCompare(b.week_start))
        .map(week => ({ ...week, attendance_rate: week.possible ? week.attendance / week.possible : 0 }));
    const topMembers = members.filter(member => member.possible > 0)
        .sort((a, b) => b.attended - a.attended || b.longest_streak - a.longest_streak || a.full_name.localeCompare(b.full_name))
        .slice(0, 5);
    const underHalf = members.filter(member => member.possible > 0 && member.attendance_rate < 0.5);
    const repeatAbsentees = members.filter(member => member.missed_consecutive >= 3);
    const contactsByStatus = contactRows.reduce((summary, contact) => {
        summary[contact.status] = (summary[contact.status] || 0) + 1;
        return summary;
    }, {});

    const highlights = [
        `${services.length} service(s) recorded ${totalAttendance} check-in(s), for a weighted attendance rate of ${(attendanceRate * 100).toFixed(1)}%.`,
        topMembers.length
            ? `The most consistent attendee was ${topMembers[0].full_name} with ${topMembers[0].attended} of ${topMembers[0].possible} possible attendances.`
            : 'No member attendance was recorded in this period.'
    ];
    if (sortedServices.length) {
        const best = sortedServices[sortedServices.length - 1];
        const weakest = sortedServices[0];
        highlights.push(`The strongest service was ${best.event_type} on ${String(best.event_date).slice(0, 10)} (${(best.attendance_rate * 100).toFixed(1)}%); the weakest was ${weakest.event_type} on ${String(weakest.event_date).slice(0, 10)} (${(weakest.attendance_rate * 100).toFixed(1)}%).`);
    }
    if (weekly.length > 1) {
        const first = weekly[0];
        const last = weekly[weekly.length - 1];
        const change = (last.attendance_rate - first.attendance_rate) * 100;
        highlights.push(`Weekly attendance rate changed by ${change >= 0 ? '+' : ''}${change.toFixed(1)} percentage points from ${first.week_start} to ${last.week_start}.`);
        const sortedWeeks = [...weekly].sort((a, b) => a.attendance_rate - b.attendance_rate);
        const strongestWeek = sortedWeeks[sortedWeeks.length - 1];
        const weakestWeek = sortedWeeks[0];
        highlights.push(`The strongest week began ${strongestWeek.week_start} (${(strongestWeek.attendance_rate * 100).toFixed(1)}%); the weakest began ${weakestWeek.week_start} (${(weakestWeek.attendance_rate * 100).toFixed(1)}%).`);
        highlights.push(`Week-by-week rates: ${weekly.map(week => `${week.week_start} ${(week.attendance_rate * 100).toFixed(1)}%`).join('; ')}.`);
    }
    const longestMemberStreak = [...members].sort((a, b) => b.longest_streak - a.longest_streak)[0];
    if (longestMemberStreak?.longest_streak) {
        highlights.push(`The longest recorded attendance streak was ${longestMemberStreak.longest_streak} consecutive service(s) by ${longestMemberStreak.full_name}.`);
    }

    const recommendations = [];
    if (underHalf.length) recommendations.push(`Prioritize one-to-one follow-up for ${underHalf.length} member(s) below 50% attendance.`);
    if (repeatAbsentees.length) recommendations.push(`Review the ${repeatAbsentees.length} member(s) with three or more consecutive missed services.`);
    if (!recommendations.length) recommendations.push('Continue the current engagement approach and monitor the next service attendance trend.');

    return {
        semester,
        totals: {
            services: services.length,
            attendance: totalAttendance,
            possible: totalPossible,
            attendance_rate: attendanceRate,
            active_members: members.length,
            under_50_percent: underHalf.length,
            repeat_absentees: repeatAbsentees.length,
            follow_up_contacts: contactRows.length
        },
        services,
        weekly,
        top_members: topMembers,
        members,
        absentees: underHalf,
        contacts_by_status: contactsByStatus,
        highlights,
        recommendations,
        narrative: `${highlights.join(' ')} ${recommendations.join(' ')}`
    };
}

module.exports = { isSemesterExpired, summarizeSemester };
