import { get, all, run, tx } from '../db/index.js';
import { uuid, nowIso, parseJson, round1 } from '../lib/util.js';
import { NO_ATTENDANCE_ROLES } from './attendance.js';
import { buildRegister } from '../routes/hr.routes.js';

/**
 * Payroll (People > Payroll).
 *
 * HR keeps each person's salary structure: a monthly Basic, named allowances,
 * and deductions that are either a fixed amount (professional tax, TDS, a loan
 * instalment) or a percentage of the Basic actually earned (PF).
 *
 * A pay run is one month. Pay follows the attendance register for that month,
 * so payroll and the register can never disagree:
 *   loss-of-pay days = absent + unpaid leave + half of each half day
 *   paid days        = working days - loss-of-pay days
 *   each earning     = monthly amount x paid days / working days
 * Days still waiting on HR, and past days nobody marked, are not deducted -
 * they are listed as warnings so HR settles them before finalising.
 * People whose role keeps no attendance (owner, HR, finance) are paid in full.
 *
 * draft -> finalized (locked; employees see their payslips) -> paid.
 * A finalized run can be reopened until it is marked paid.
 */

export const STATUSES = ['draft', 'finalized', 'paid'];

const minor = (n) => Math.max(0, Math.round(Number(n) || 0));
const mask = (acct) => (acct ? `XXXX${String(acct).replace(/\s/g, '').slice(-4)}` : null);

/** A clean structure: anything malformed is dropped, not stored. */
export function normaliseComponents(c = {}) {
  return {
    basic_minor: minor(c.basic_minor),
    allowances: (Array.isArray(c.allowances) ? c.allowances : [])
      .filter((a) => String(a?.name || '').trim())
      .map((a) => ({ name: String(a.name).trim().slice(0, 60), amount_minor: minor(a.amount_minor) })),
    deductions: (Array.isArray(c.deductions) ? c.deductions : [])
      .filter((d) => String(d?.name || '').trim())
      .map((d) => ({
        name: String(d.name).trim().slice(0, 60),
        kind: d.kind === 'percent_of_basic' ? 'percent_of_basic' : 'fixed',
        value: d.kind === 'percent_of_basic' ? Math.min(100, Math.max(0, Number(d.value) || 0)) : minor(d.value),
      })),
  };
}

export const monthlyGross = (c) => c.basic_minor + c.allowances.reduce((s, a) => s + a.amount_minor, 0);

/** The days one person is paid for, from their row on the month's register. */
export function daysFrom(summary, workingDays) {
  if (!summary) {
    return { working_days: workingDays, paid_days: workingDays, lop_days: 0, from_register: false };
  }
  const lop = round1((summary.absent || 0) + (summary.unpaid_leave || 0) + (summary.half_day || 0) * 0.5);
  return {
    working_days: workingDays,
    paid_days: round1(Math.max(0, workingDays - lop)),
    lop_days: lop,
    present_days: summary.present_days,
    half_days: summary.half_day || 0,
    paid_leave: summary.paid_leave || 0,
    unpaid_leave: summary.unpaid_leave || 0,
    absent: summary.absent || 0,
    pending: summary.pending || 0,
    from_register: true,
  };
}

/** Earnings pro-rated to paid days; deductions on top; HR's one-offs last. */
export function calculateSlip(components, days, adjustments = []) {
  const c = normaliseComponents(components);
  const ratio = days.working_days > 0 ? Math.min(1, days.paid_days / days.working_days) : 1;
  const earn = (name, full) => ({ name, full_minor: full, amount_minor: Math.round(full * ratio) });
  const earnings = [earn('Basic', c.basic_minor), ...c.allowances.map((a) => earn(a.name, a.amount_minor))];
  const earnedBasic = earnings[0].amount_minor;
  const deductions = c.deductions.map((d) => ({
    name: d.name,
    amount_minor: d.kind === 'percent_of_basic' ? Math.round((earnedBasic * d.value) / 100) : d.value,
    ...(d.kind === 'percent_of_basic' ? { basis: `${d.value}% of Basic` } : {}),
  }));
  // The regular deductions never take more than the month's earnings (a month
  // with no paid days has nothing to deduct from). The last ones give way first.
  let room = earnings.reduce((s, e) => s + e.amount_minor, 0);
  let capped = false;
  for (const d of deductions) {
    if (d.amount_minor > room) { d.amount_minor = room; capped = true; }
    room -= d.amount_minor;
  }
  const adj = (Array.isArray(adjustments) ? adjustments : [])
    .filter((a) => String(a?.name || '').trim() && minor(a.amount_minor) > 0)
    .map((a) => ({ name: String(a.name).trim().slice(0, 60), kind: a.kind === 'deduction' ? 'deduction' : 'earning', amount_minor: minor(a.amount_minor) }));

  const gross = earnings.reduce((s, e) => s + e.amount_minor, 0)
    + adj.filter((a) => a.kind === 'earning').reduce((s, a) => s + a.amount_minor, 0);
  const deducted = deductions.reduce((s, d) => s + d.amount_minor, 0)
    + adj.filter((a) => a.kind === 'deduction').reduce((s, a) => s + a.amount_minor, 0);
  return { earnings, deductions, adjustments: adj, gross_minor: gross, deductions_minor: deducted, net_minor: gross - deducted, capped };
}

function warningsFor(days, slip) {
  const w = [];
  if (days.pending) w.push(`${days.pending} day(s) still waiting on HR's decision - not deducted`);
  if (days.not_marked) w.push(`${days.not_marked} past day(s) not marked - not deducted`);
  if (slip.capped) w.push('Deductions were reduced to what was earned this month');
  if (slip.net_minor < 0) w.push('Deductions are more than the pay for this month');
  return w;
}

/** Everyone payroll covers this month: has a salary, is not disabled or deleted, has joined by month end. */
async function payees(tenantId, month) {
  return all(
    `SELECT u.id, u.name, u.role, u.designation, u.department, u.date_of_joining, u.status,
            s.components, s.employee_code, s.pan, s.uan, s.bank_name, s.bank_account, s.bank_ifsc
       FROM salary_structures s JOIN users u ON u.id = s.user_id AND u.tenant_id = s.tenant_id
      WHERE s.tenant_id = ? AND u.deleted_at IS NULL AND u.status != 'disabled' AND u.role NOT IN ('client', 'super_admin')
        AND (u.date_of_joining IS NULL OR u.date_of_joining = '' OR u.date_of_joining <= ?)
      ORDER BY u.name`,
    [tenantId, `${month}-31`],
  );
}

/** (Re)calculates every payslip of a draft run. HR's adjustments and notes on existing payslips are kept. */
export async function calculateRun(tenantId, runRow) {
  const people = await payees(tenantId, runRow.month);
  const register = await buildRegister(tenantId, runRow.month, { user_ids: people.map((p) => p.id) });
  const summaries = new Map(register.rows.map((r) => [r.user.id, { ...r.summary }]));
  const existing = new Map((await all('SELECT * FROM payslips WHERE run_id = ?', [runRow.id])).map((s) => [s.user_id, s]));
  const ts = nowIso();

  await tx(async () => {
    const keep = new Set();
    for (const p of people) {
      const onRegister = !NO_ATTENDANCE_ROLES.includes(p.role) && summaries.has(p.id);
      const summary = onRegister ? summaries.get(p.id) : null;
      const days = daysFrom(summary, register.working_days);
      if (summary) days.not_marked = (register.rows.find((r) => r.user.id === p.id)?.cells || [])
        .filter((c) => c.status === null && !c.future && !c.week_off).length;
      const prev = existing.get(p.id);
      const slip = calculateSlip(parseJson(p.components, {}), days, parseJson(prev?.adjustments, []));
      const employee = {
        name: p.name, designation: p.designation || null, department: p.department || null,
        employee_code: p.employee_code || null, pan: p.pan || null, uan: p.uan || null,
        bank_name: p.bank_name || null, bank_account: mask(p.bank_account), bank_ifsc: p.bank_ifsc || null,
        date_of_joining: p.date_of_joining || null,
      };
      const values = [JSON.stringify(employee), JSON.stringify(days), JSON.stringify(slip.earnings),
        JSON.stringify(slip.deductions), JSON.stringify(slip.adjustments), slip.gross_minor, slip.deductions_minor,
        slip.net_minor, JSON.stringify(warningsFor(days, slip)), ts];
      if (prev) {
        await run(
          `UPDATE payslips SET employee = ?, days = ?, earnings = ?, deductions = ?, adjustments = ?, gross_minor = ?,
             deductions_minor = ?, net_minor = ?, warnings = ?, updated_at = ? WHERE id = ?`, [...values, prev.id],
        );
      } else {
        await run(
          `INSERT INTO payslips (id, tenant_id, run_id, user_id, month, employee, days, earnings, deductions, adjustments,
             gross_minor, deductions_minor, net_minor, warnings, updated_at, created_at)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          [uuid(), tenantId, runRow.id, p.id, runRow.month, ...values, ts],
        );
      }
      keep.add(p.id);
    }
    // Someone who no longer qualifies (salary removed, disabled) drops off the draft.
    for (const [userId, s] of existing) if (!keep.has(userId)) await run('DELETE FROM payslips WHERE id = ?', [s.id]);
    await run('UPDATE payroll_runs SET working_days = ?, updated_at = ? WHERE id = ?', [register.working_days, ts, runRow.id]);
  });
}

/** Applies HR's one-offs to one payslip and recalculates its totals from what it already holds. */
export async function adjustSlip(slip, adjustments, note) {
  const earnings = parseJson(slip.earnings, []);
  const deductions = parseJson(slip.deductions, []);
  const adj = calculateSlip({ basic_minor: 0 }, { working_days: 1, paid_days: 1 }, adjustments).adjustments;
  const gross = earnings.reduce((s, e) => s + e.amount_minor, 0)
    + adj.filter((a) => a.kind === 'earning').reduce((s, a) => s + a.amount_minor, 0);
  const deducted = deductions.reduce((s, d) => s + d.amount_minor, 0)
    + adj.filter((a) => a.kind === 'deduction').reduce((s, a) => s + a.amount_minor, 0);
  const days = parseJson(slip.days, {});
  const net = gross - deducted;
  await run(
    `UPDATE payslips SET adjustments = ?, gross_minor = ?, deductions_minor = ?, net_minor = ?, warnings = ?,
       note = ?, updated_at = ? WHERE id = ?`,
    [JSON.stringify(adj), gross, deducted, net, JSON.stringify(warningsFor(days, { net_minor: net })),
      note === undefined ? slip.note : (note || null), nowIso(), slip.id],
  );
}

export function hydrateSlip(s) {
  if (!s) return s;
  return {
    ...s,
    employee: parseJson(s.employee, {}),
    days: parseJson(s.days, {}),
    earnings: parseJson(s.earnings, []),
    deductions: parseJson(s.deductions, []),
    adjustments: parseJson(s.adjustments, []),
    warnings: parseJson(s.warnings, []),
  };
}

export async function runTotals(runId) {
  const t = await get(
    `SELECT COUNT(*) AS n, COALESCE(SUM(gross_minor),0) AS gross, COALESCE(SUM(deductions_minor),0) AS ded,
            COALESCE(SUM(net_minor),0) AS net FROM payslips WHERE run_id = ?`, [runId],
  );
  return { employees: Number(t.n), gross_minor: Number(t.gross), deductions_minor: Number(t.ded), net_minor: Number(t.net) };
}
