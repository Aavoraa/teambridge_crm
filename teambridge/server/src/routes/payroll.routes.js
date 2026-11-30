import { Router } from 'express';
import { z } from 'zod';
import { get, all, run } from '../db/index.js';
import { uuid, nowIso, monthIso, parseJson, toCsv, toMajor } from '../lib/util.js';
import { ok, created, validate, notFound, badRequest, forbidden, audit } from '../lib/http.js';
import { can, requires } from '../middleware/rbac.js';
import { notifyMany } from '../services/notifications.js';
import { sendStoredFile } from '../services/storage.js';
import { renderPayslipPdf, monthName } from '../services/pdf.js';
import {
  normaliseComponents, monthlyGross, calculateRun, adjustSlip, hydrateSlip, runTotals,
} from '../services/payroll.js';

/**
 * Payroll (services/payroll.js). HR keeps salaries and prepares each month's
 * pay run; Finance sees runs, exports the bank sheet and marks a run paid
 * (module `payroll`). Everyone sees their own published payslips, whatever
 * their role.
 */
const router = Router();
const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;

router.use((req, _res, next) => {
  if (req.auth.role === 'client') return next(forbidden('Payroll is for the team'));
  next();
});

// ------------------------------------------------------------- my payslips
/** The signed-in person's own payslips, once HR has published them. */
router.get('/my-payslips', async (req, res) => ok(res, (await all(
  `SELECT p.id, p.month, p.gross_minor, p.deductions_minor, p.net_minor, r.status AS run_status, r.paid_on
     FROM payslips p JOIN payroll_runs r ON r.id = p.run_id
    WHERE p.tenant_id = ? AND p.user_id = ? AND r.status IN ('finalized', 'paid')
    ORDER BY p.month DESC`,
  [req.auth.tenantId, req.auth.userId],
))));

/** A payslip: your own once published, or any of them for whoever can see payroll. */
async function slipFor(req, id) {
  const s = await get(
    `SELECT p.*, r.status AS run_status, r.paid_on FROM payslips p JOIN payroll_runs r ON r.id = p.run_id
      WHERE p.id = ? AND p.tenant_id = ?`, [id, req.auth.tenantId],
  );
  if (!s) throw notFound('Payslip');
  const mine = s.user_id === req.auth.userId && ['finalized', 'paid'].includes(s.run_status);
  if (!mine && !await can(req.auth, 'payroll', 'view')) throw notFound('Payslip');
  return s;
}

router.get('/payslips/:id', async (req, res) => ok(res, hydrateSlip(await slipFor(req, req.params.id))));

router.get('/payslips/:id/pdf', async (req, res) => {
  const slip = hydrateSlip(await slipFor(req, req.params.id));
  const tenant = await get('SELECT * FROM tenants WHERE id = ?', [req.auth.tenantId]);
  const rel = await renderPayslipPdf({ tenant, slip });
  const filename = `Payslip ${monthName(slip.month)} - ${slip.employee?.name || 'employee'}.pdf`.replace(/[^\w .-]/g, '');
  const disposition = req.query.download === '1' ? 'attachment' : 'inline';
  if (!(await sendStoredFile(res, rel, { filename, disposition }))) throw notFound('PDF');
});

// ------------------------------------------------------------------ salaries
const money = z.number().int().min(0).max(1_000_000_000_00);
const structureSchema = z.object({
  basic_minor: money,
  allowances: z.array(z.object({ name: z.string().trim().min(1).max(60), amount_minor: money })).max(20).optional(),
  deductions: z.array(z.object({
    name: z.string().trim().min(1).max(60),
    kind: z.enum(['fixed', 'percent_of_basic']),
    value: z.number().min(0),
  })).max(20).optional(),
  employee_code: z.string().trim().max(30).optional().nullable(),
  pan: z.string().trim().max(10).regex(/^([A-Za-z]{5}\d{4}[A-Za-z])?$/, 'PAN looks like ABCDE1234F').optional().nullable(),
  uan: z.string().trim().max(12).regex(/^\d*$/, 'UAN is digits only').optional().nullable(),
  bank_name: z.string().trim().max(80).optional().nullable(),
  bank_account: z.string().trim().max(20).regex(/^\d*$/, 'Account number is digits only').optional().nullable(),
  bank_ifsc: z.string().trim().max(11).regex(/^([A-Za-z]{4}0[A-Za-z0-9]{6})?$/, 'IFSC looks like HDFC0001234').optional().nullable(),
  effective_from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().nullable(),
});

/** Everyone on the team, with their salary if HR has set one. */
router.get('/salaries', requires('payroll', 'view'), async (req, res) => {
  const rows = await all(
    `SELECT u.id, u.name, u.avatar_url, u.designation, u.department, u.role, u.status, u.date_of_joining,
            s.components, s.employee_code, s.pan, s.uan, s.bank_name, s.bank_account, s.bank_ifsc, s.effective_from, s.updated_at
       FROM users u LEFT JOIN salary_structures s ON s.user_id = u.id AND s.tenant_id = u.tenant_id
      WHERE u.tenant_id = ? AND u.deleted_at IS NULL AND u.role NOT IN ('client', 'super_admin')
      ORDER BY (s.id IS NULL), u.name`,
    [req.auth.tenantId],
  );
  return ok(res, rows.map((r) => {
    const components = r.components ? normaliseComponents(parseJson(r.components, {})) : null;
    return { ...r, components, monthly_gross_minor: components ? monthlyGross(components) : null, has_salary: !!components };
  }));
});

router.put('/salaries/:userId', requires('payroll', 'edit'), async (req, res) => {
  const body = validate(structureSchema, req.body);
  const { tenantId } = req.auth;
  const user = await get("SELECT id, name FROM users WHERE id = ? AND tenant_id = ? AND deleted_at IS NULL AND role NOT IN ('client', 'super_admin')",
    [req.params.userId, tenantId]);
  if (!user) throw notFound('Employee');
  const components = normaliseComponents(body);
  for (const d of components.deductions) if (d.kind === 'percent_of_basic' && d.value > 100) throw badRequest('A percentage cannot be over 100');
  const before = await get('SELECT * FROM salary_structures WHERE tenant_id = ? AND user_id = ?', [tenantId, user.id]);
  const ts = nowIso();
  const fields = {
    components: JSON.stringify(components),
    employee_code: body.employee_code || null,
    pan: body.pan ? body.pan.toUpperCase() : null,
    uan: body.uan || null,
    bank_name: body.bank_name || null,
    bank_account: body.bank_account || null,
    bank_ifsc: body.bank_ifsc ? body.bank_ifsc.toUpperCase() : null,
    effective_from: body.effective_from || null,
  };
  if (before) {
    const cols = Object.keys(fields);
    await run(`UPDATE salary_structures SET ${cols.map((c) => `${c} = ?`).join(', ')}, updated_by = ?, updated_at = ? WHERE id = ?`,
      [...cols.map((c) => fields[c]), req.auth.userId, ts, before.id]);
  } else {
    await run(
      `INSERT INTO salary_structures (id, tenant_id, user_id, components, employee_code, pan, uan, bank_name, bank_account,
         bank_ifsc, effective_from, updated_by, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [uuid(), tenantId, user.id, ...Object.values(fields), req.auth.userId, ts, ts],
    );
  }
  // The audit keeps what changed, not account numbers.
  await audit(req, {
    entity: 'salary', entityId: user.id, action: before ? 'update' : 'create',
    before: before ? { components: parseJson(before.components, {}) } : null, after: { components },
  });
  return ok(res, { user_id: user.id, components, monthly_gross_minor: monthlyGross(components) });
});

router.delete('/salaries/:userId', requires('payroll', 'edit'), async (req, res) => {
  const r = await run('DELETE FROM salary_structures WHERE tenant_id = ? AND user_id = ?', [req.auth.tenantId, req.params.userId]);
  if (!r.changes) throw notFound('Salary');
  await audit(req, { entity: 'salary', entityId: req.params.userId, action: 'delete' });
  return ok(res, { deleted: true });
});

// ---------------------------------------------------------------- pay runs
async function runFor(req, id) {
  const r = await get('SELECT * FROM payroll_runs WHERE id = ? AND tenant_id = ?', [id, req.auth.tenantId]);
  if (!r) throw notFound('Pay run');
  return r;
}
const withTotals = async (r) => ({ ...r, totals: await runTotals(r.id) });

router.get('/runs', requires('payroll', 'view'), async (req, res) => {
  const runs = await all('SELECT * FROM payroll_runs WHERE tenant_id = ? ORDER BY month DESC', [req.auth.tenantId]);
  return ok(res, await Promise.all(runs.map(withTotals)));
});

router.post('/runs', requires('payroll', 'create'), async (req, res) => {
  const { month } = validate(z.object({ month: z.string().regex(MONTH, 'Pick a month') }), req.body);
  const { tenantId } = req.auth;
  if (month > monthIso()) throw badRequest('Payroll cannot be run for a month that has not started');
  if (await get('SELECT id FROM payroll_runs WHERE tenant_id = ? AND month = ?', [tenantId, month])) {
    throw badRequest(`There is already a pay run for ${monthName(month)}`);
  }
  if (!await get('SELECT id FROM salary_structures WHERE tenant_id = ? LIMIT 1', [tenantId])) {
    throw badRequest('Set at least one salary before running payroll');
  }
  const id = uuid();
  const ts = nowIso();
  await run('INSERT INTO payroll_runs (id, tenant_id, month, status, created_by, created_at, updated_at) VALUES (?,?,?,?,?,?,?)',
    [id, tenantId, month, 'draft', req.auth.userId, ts, ts]);
  const row = await get('SELECT * FROM payroll_runs WHERE id = ?', [id]);
  await calculateRun(tenantId, row);
  await audit(req, { entity: 'payroll_run', entityId: id, action: 'create', after: { month } });
  return created(res, await withTotals(await get('SELECT * FROM payroll_runs WHERE id = ?', [id])));
});

router.get('/runs/:id', requires('payroll', 'view'), async (req, res) => {
  const r = await runFor(req, req.params.id);
  const slips = await all('SELECT * FROM payslips WHERE run_id = ?', [r.id]);
  const hydrated = slips.map(hydrateSlip).sort((a, b) => String(a.employee.name).localeCompare(String(b.employee.name)));
  return ok(res, { ...await withTotals(r), payslips: hydrated });
});

const draftOnly = (r) => { if (r.status !== 'draft') throw badRequest('This pay run is finalized. Reopen it to make changes.'); };

/** Pulls in today's salaries and attendance. One-off adjustments are kept. */
router.post('/runs/:id/recalculate', requires('payroll', 'edit'), async (req, res) => {
  const r = await runFor(req, req.params.id);
  draftOnly(r);
  await calculateRun(req.auth.tenantId, r);
  await audit(req, { entity: 'payroll_run', entityId: r.id, action: 'update', after: { recalculated: true } });
  return ok(res, await withTotals(await runFor(req, r.id)));
});

router.patch('/payslips/:id', requires('payroll', 'edit'), async (req, res) => {
  const body = validate(z.object({
    adjustments: z.array(z.object({
      name: z.string().trim().min(1).max(60), kind: z.enum(['earning', 'deduction']), amount_minor: money,
    })).max(20).optional(),
    note: z.string().max(500).optional().nullable(),
  }), req.body);
  const slip = await get('SELECT * FROM payslips WHERE id = ? AND tenant_id = ?', [req.params.id, req.auth.tenantId]);
  if (!slip) throw notFound('Payslip');
  draftOnly(await runFor(req, slip.run_id));
  await adjustSlip(slip, body.adjustments ?? parseJson(slip.adjustments, []), body.note);
  await audit(req, { entity: 'payslip', entityId: slip.id, action: 'update', after: body });
  return ok(res, hydrateSlip(await get('SELECT * FROM payslips WHERE id = ?', [slip.id])));
});

/** Locks the run and publishes every payslip to its employee. */
router.post('/runs/:id/finalize', requires('payroll', 'approve'), async (req, res) => {
  const r = await runFor(req, req.params.id);
  draftOnly(r);
  if (!await can(req.auth, 'payroll', 'edit')) throw forbidden('HR finalizes the pay run');
  const slips = await all('SELECT user_id, net_minor FROM payslips WHERE run_id = ?', [r.id]);
  if (!slips.length) throw badRequest('There is nobody on this pay run');
  if (slips.some((s) => Number(s.net_minor) < 0)) throw badRequest('A payslip has deductions larger than its pay. Fix it before finalizing.');
  await run("UPDATE payroll_runs SET status = 'finalized', finalized_by = ?, finalized_at = ?, updated_at = ? WHERE id = ?",
    [req.auth.userId, nowIso(), nowIso(), r.id]);
  await notifyMany({
    tenantId: req.auth.tenantId, userIds: slips.map((s) => s.user_id), eventKey: 'payslip.published',
    vars: { month: monthName(r.month) }, link: '/payroll',
  }).catch(() => {});
  await audit(req, { entity: 'payroll_run', entityId: r.id, action: 'approve', after: { finalized: true } });
  return ok(res, await withTotals(await runFor(req, r.id)));
});

/** Back to draft, while nobody has been paid from it yet. */
router.post('/runs/:id/reopen', requires('payroll', 'edit'), async (req, res) => {
  const r = await runFor(req, req.params.id);
  if (r.status !== 'finalized') throw badRequest(r.status === 'paid' ? 'A paid run cannot be reopened' : 'This run is already a draft');
  await run("UPDATE payroll_runs SET status = 'draft', finalized_by = NULL, finalized_at = NULL, updated_at = ? WHERE id = ?", [nowIso(), r.id]);
  await audit(req, { entity: 'payroll_run', entityId: r.id, action: 'update', after: { reopened: true } });
  return ok(res, await withTotals(await runFor(req, r.id)));
});

router.post('/runs/:id/paid', requires('payroll', 'approve'), async (req, res) => {
  const { paid_on: paidOn } = validate(z.object({ paid_on: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) }), req.body);
  const r = await runFor(req, req.params.id);
  if (r.status !== 'finalized') throw badRequest(r.status === 'paid' ? 'Already marked paid' : 'Finalize the run before marking it paid');
  await run("UPDATE payroll_runs SET status = 'paid', paid_by = ?, paid_on = ?, updated_at = ? WHERE id = ?", [req.auth.userId, paidOn, nowIso(), r.id]);
  await audit(req, { entity: 'payroll_run', entityId: r.id, action: 'update', after: { paid_on: paidOn } });
  return ok(res, await withTotals(await runFor(req, r.id)));
});

router.delete('/runs/:id', requires('payroll', 'delete'), async (req, res) => {
  const r = await runFor(req, req.params.id);
  draftOnly(r);
  await run('DELETE FROM payslips WHERE run_id = ?', [r.id]);
  await run('DELETE FROM payroll_runs WHERE id = ?', [r.id]);
  await audit(req, { entity: 'payroll_run', entityId: r.id, action: 'delete', after: { month: r.month } });
  return ok(res, { deleted: true });
});

/** The bank transfer sheet: who, which account, how much. Full account numbers, so export rights only. */
router.get('/runs/:id/export', requires('payroll', 'export'), async (req, res) => {
  const r = await runFor(req, req.params.id);
  const slips = (await all(
    `SELECT p.*, s.bank_account AS full_account FROM payslips p
       LEFT JOIN salary_structures s ON s.user_id = p.user_id AND s.tenant_id = p.tenant_id
      WHERE p.run_id = ?`, [r.id],
  )).map((s) => ({ ...hydrateSlip(s), full_account: s.full_account }));
  const rows = slips.sort((a, b) => String(a.employee.name).localeCompare(String(b.employee.name))).map((s) => ({
    employee_code: s.employee.employee_code || '',
    name: s.employee.name,
    bank_name: s.employee.bank_name || '',
    account_number: s.full_account || '',
    ifsc: s.employee.bank_ifsc || '',
    paid_days: s.days.paid_days,
    working_days: s.days.working_days,
    gross: toMajor(s.gross_minor).toFixed(2),
    deductions: toMajor(s.deductions_minor).toFixed(2),
    net_pay: toMajor(s.net_minor).toFixed(2),
  }));
  await audit(req, { entity: 'payroll_run', entityId: r.id, action: 'export' });
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="payroll-${r.month}.csv"`);
  return res.send(toCsv(rows, ['employee_code', 'name', 'bank_name', 'account_number', 'ifsc', 'paid_days', 'working_days', 'gross', 'deductions', 'net_pay']));
});

export { router as payrollRouter };
