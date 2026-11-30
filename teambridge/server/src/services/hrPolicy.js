import { get, run } from '../db/index.js';
import { parseJson, nowIso } from '../lib/util.js';

/**
 * The workspace's leave and attendance rules, set by HR (or the owner) on the
 * People > Policies screen. Stored in tenants.settings.hr_policy; anything not
 * saved yet falls back to these defaults, which are the rules the product
 * shipped with.
 */
export const DEFAULT_HR_POLICY = Object.freeze({
  /** Paid casual leave days per month. */
  casual_per_month: 1,
  /** Unused casual days roll into the next month, within the same calendar year. */
  casual_carry_over: false,
  /** Hourly permission allowed per month. */
  permission_hours_per_month: 2,
  /** A day with fewer hours worked than this is a half day. */
  half_day_hours: 4,
});

/** Who may change the policy: HR and the owner, never managers. */
export const POLICY_EDITORS = ['owner', 'hr', 'super_admin'];
export const canEditPolicy = (auth) => POLICY_EDITORS.includes(auth?.role);

export async function hrPolicy(tenantId) {
  const t = await get('SELECT settings FROM tenants WHERE id = ?', [tenantId]);
  const saved = parseJson(t?.settings, {})?.hr_policy || {};
  return { ...DEFAULT_HR_POLICY, ...saved };
}

export async function saveHrPolicy(tenantId, patch) {
  const t = await get('SELECT settings FROM tenants WHERE id = ?', [tenantId]);
  const settings = parseJson(t?.settings, {}) || {};
  const next = { ...DEFAULT_HR_POLICY, ...(settings.hr_policy || {}), ...patch };
  settings.hr_policy = next;
  await run('UPDATE tenants SET settings = ?, updated_at = ? WHERE id = ?', [JSON.stringify(settings), nowIso(), tenantId]);
  return next;
}

export const halfDayMinutes = (policy) => Math.round(Number(policy.half_day_hours ?? DEFAULT_HR_POLICY.half_day_hours) * 60);

/**
 * How many casual days are paid in each month of a year, given the days taken
 * per month (`usedByMonth`, 'YYYY-MM' -> days). Without carry-over every month
 * allows `casual_per_month`. With it, each month's unused days roll forward
 * until the year ends. Returns 'YYYY-MM' -> { allowance, paid, unpaid }.
 */
export function casualLedger(policy, year, usedByMonth) {
  const per = Number(policy.casual_per_month) || 0;
  const out = {};
  let rolled = 0;
  for (let m = 1; m <= 12; m++) {
    const key = `${year}-${String(m).padStart(2, '0')}`;
    const allowance = per + (policy.casual_carry_over ? rolled : 0);
    const used = Number(usedByMonth[key] || 0);
    const paid = Math.min(used, allowance);
    out[key] = { allowance, paid, unpaid: Math.max(0, used - allowance) };
    rolled = Math.max(0, allowance - paid);
  }
  return out;
}
