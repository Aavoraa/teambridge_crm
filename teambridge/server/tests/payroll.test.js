import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { useTempDatabase, seedPlan, startServer, signUpTenant } from './helpers.js';

/** Payroll: salaries, a monthly pay run driven by the attendance register, payslips. */
useTempDatabase();
const db = await import('../src/db/index.js');
await db.migrate();
await seedPlan(db);
const api = await startServer();
after(() => api.close());

const owner = await signUpTenant(api, { agency_name: 'Pay Co', email: 'owner@pay.test', owner_name: 'Priti Owner' });
const ownerAuth = { token: owner.access_token };

async function join(name, role) {
  const email = `${name.split(' ')[0].toLowerCase()}@pay.test`;
  const invite = await api.post('/users', { name, email, role }, ownerAuth);
  assert.equal(invite.status, 201, JSON.stringify(invite.body));
  const inviteToken = new URL(invite.body.data.invite_url).searchParams.get('token');
  const accepted = await api.post('/auth/accept-invite', {
    token: inviteToken, password: 'Password@123',
    security_question: 'What was the name of the first street you lived on as a child?', security_answer: 'Main Road',
  });
  assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
  return { id: invite.body.data.id, auth: { token: accepted.body.data.access_token } };
}

const hr = await join('Hari HR', 'hr');
const fin = await join('Fatima Finance', 'finance');
const emp = await join('Esha Employee', 'employee');
const other = await join('Om Other', 'employee');
const tenantId = (await db.get('SELECT tenant_id FROM users WHERE id = ?', [emp.id])).tenant_id;
await db.run("UPDATE users SET date_of_joining = '2025-01-01' WHERE tenant_id = ?", [tenantId]);

// September 2026: 30 days, Sundays 6/13/20/27 off -> 26 working days.
// Esha: present every working day except absent on the 9th, a half day on the 10th,
// and one day of approved Loss of Pay leave on the 15th. Loss of pay = 1 + 0.5 + 1 = 2.5.
const ts = new Date().toISOString();
for (let d = 1; d <= 30; d++) {
  const date = `2026-09-${String(d).padStart(2, '0')}`;
  if (new Date(`${date}T12:00:00Z`).getUTCDay() === 0 || [9, 15].includes(d)) continue;
  await db.run(
    `INSERT INTO attendance (id, tenant_id, user_id, work_date, check_in_at, check_out_at, source, status, work_minutes, created_at, updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
    [crypto.randomUUID(), tenantId, emp.id, date, `${date}T04:00:00Z`, `${date}T13:00:00Z`, 'web', d === 10 ? 'half_day' : 'present', d === 10 ? 200 : 540, ts, ts],
  );
}
const lop = await db.get("SELECT id FROM leave_types WHERE tenant_id = ? AND code = 'LOP'", [tenantId]);
await db.run(
  `INSERT INTO leave_requests (id, tenant_id, user_id, leave_type_id, kind, from_date, to_date, days, reason, status, created_at, updated_at)
   VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
  [crypto.randomUUID(), tenantId, emp.id, lop.id, 'leave', '2026-09-15', '2026-09-15', 1, 'Personal', 'approved', ts, ts],
);

const salary = {
  basic_minor: 3_000_000,
  allowances: [{ name: 'HRA', amount_minor: 1_200_000 }, { name: 'Special allowance', amount_minor: 800_000 }],
  deductions: [{ name: 'PF', kind: 'percent_of_basic', value: 12 }, { name: 'Professional tax', kind: 'fixed', value: 20_000 }],
  employee_code: 'E001', pan: 'abcde1234f', bank_name: 'HDFC Bank', bank_account: '50100123456789', bank_ifsc: 'hdfc0001234',
};
const pro = (amount) => Math.round((amount * 23.5) / 26);
let runId;
let eshaSlip;

test('only payroll people see and set salaries', async () => {
  assert.equal((await api.get('/payroll/salaries', emp.auth)).status, 403);
  assert.equal((await api.put(`/payroll/salaries/${emp.id}`, salary, fin.auth)).status, 403, 'finance sees, HR sets');
  assert.equal((await api.put(`/payroll/salaries/${emp.id}`, { ...salary, pan: 'BAD' }, hr.auth)).status, 422);
  const set = await api.put(`/payroll/salaries/${emp.id}`, salary, hr.auth);
  assert.equal(set.status, 200, JSON.stringify(set.body));
  assert.equal(set.body.data.monthly_gross_minor, 5_000_000);
  assert.equal((await api.put(`/payroll/salaries/${hr.id}`, { basic_minor: 4_000_000 }, hr.auth)).status, 200);
  const list = (await api.get('/payroll/salaries', fin.auth)).body.data;
  assert.equal(list.find((r) => r.id === emp.id).pan, 'ABCDE1234F');
  assert.equal(list.find((r) => r.id === other.id).has_salary, false);
});

test('a pay run follows the attendance register', async () => {
  assert.equal((await api.post('/payroll/runs', { month: '2099-01' }, hr.auth)).status, 400, 'not a future month');
  const r = await api.post('/payroll/runs', { month: '2026-09' }, hr.auth);
  assert.equal(r.status, 201, JSON.stringify(r.body));
  runId = r.body.data.id;
  assert.equal(r.body.data.working_days, 26);
  assert.equal((await api.post('/payroll/runs', { month: '2026-09' }, hr.auth)).status, 400, 'one run a month');

  const detail = (await api.get(`/payroll/runs/${runId}`, fin.auth)).body.data;
  assert.equal(detail.payslips.length, 2, 'only people with a salary');
  eshaSlip = detail.payslips.find((s) => s.user_id === emp.id);
  assert.deepEqual([eshaSlip.days.working_days, eshaSlip.days.lop_days, eshaSlip.days.paid_days], [26, 2.5, 23.5]);
  assert.deepEqual(eshaSlip.earnings.map((e) => e.amount_minor), [pro(3_000_000), pro(1_200_000), pro(800_000)]);
  const basic = pro(3_000_000);
  assert.deepEqual(eshaSlip.deductions.map((d) => d.amount_minor), [Math.round(basic * 0.12), 20_000]);
  const gross = pro(3_000_000) + pro(1_200_000) + pro(800_000);
  assert.equal(eshaSlip.gross_minor, gross);
  assert.equal(eshaSlip.net_minor, gross - Math.round(basic * 0.12) - 20_000);
  assert.equal(eshaSlip.employee.bank_account, 'XXXX6789', 'payslips show only the last four digits');

  const hrSlip = detail.payslips.find((s) => s.user_id === hr.id);
  assert.deepEqual([hrSlip.days.paid_days, hrSlip.net_minor], [26, 4_000_000], 'no attendance kept: paid in full');
});

test('HR adds one-offs to a draft payslip; employees cannot see drafts', async () => {
  const p = await api.patch(`/payroll/payslips/${eshaSlip.id}`, {
    adjustments: [{ name: 'Festival bonus', kind: 'earning', amount_minor: 500_000 }, { name: 'Advance recovery', kind: 'deduction', amount_minor: 100_000 }],
    note: 'Diwali bonus',
  }, hr.auth);
  assert.equal(p.status, 200, JSON.stringify(p.body));
  assert.equal(p.body.data.net_minor, eshaSlip.net_minor + 400_000);

  const again = await api.post(`/payroll/runs/${runId}/recalculate`, {}, hr.auth);
  assert.equal(again.status, 200);
  const kept = (await api.get(`/payroll/payslips/${eshaSlip.id}`, hr.auth)).body.data;
  assert.equal(kept.adjustments.length, 2, 'recalculating keeps one-offs');
  assert.equal(kept.net_minor, eshaSlip.net_minor + 400_000);

  assert.deepEqual((await api.get('/payroll/my-payslips', emp.auth)).body.data, []);
  assert.equal((await api.get(`/payroll/payslips/${eshaSlip.id}`, emp.auth)).status, 404);
});

test('finalizing locks the run and publishes payslips', async () => {
  assert.equal((await api.post(`/payroll/runs/${runId}/finalize`, {}, fin.auth)).status, 403, 'HR finalizes');
  assert.equal((await api.post(`/payroll/runs/${runId}/paid`, { paid_on: '2026-10-01' }, hr.auth)).status, 400, 'finalize first');
  const f = await api.post(`/payroll/runs/${runId}/finalize`, {}, hr.auth);
  assert.equal(f.status, 200, JSON.stringify(f.body));
  assert.equal(f.body.data.status, 'finalized');
  assert.equal((await api.patch(`/payroll/payslips/${eshaSlip.id}`, { note: 'x' }, hr.auth)).status, 400, 'locked');

  const mine = (await api.get('/payroll/my-payslips', emp.auth)).body.data;
  assert.deepEqual(mine.map((s) => s.month), ['2026-09']);
  const pdf = await api.get(`/payroll/payslips/${eshaSlip.id}/pdf`, emp.auth);
  assert.equal(pdf.status, 200);
  assert.match(pdf.headers.get('content-type'), /pdf/);
  assert.equal((await api.get(`/payroll/payslips/${eshaSlip.id}`, other.auth)).status, 404, 'nobody else\'s');
  const told = await db.get("SELECT id FROM notifications WHERE user_id = ? AND event_key = 'payslip.published'", [emp.id]);
  assert.ok(told, 'the employee is told');
});

test('the bank sheet, marking paid, and what can no longer change', async () => {
  assert.equal((await api.get(`/payroll/runs/${runId}/export`, emp.auth)).status, 403);
  const csv = await api.get(`/payroll/runs/${runId}/export`, fin.auth);
  assert.equal(csv.status, 200);
  const text = csv.body.raw;
  assert.match(text, /50100123456789/, 'the full account number, for the bank');
  assert.match(text, /HDFC0001234/);

  const paid = await api.post(`/payroll/runs/${runId}/paid`, { paid_on: '2026-10-01' }, fin.auth);
  assert.equal(paid.status, 200, JSON.stringify(paid.body));
  assert.equal(paid.body.data.status, 'paid');
  assert.equal((await api.post(`/payroll/runs/${runId}/reopen`, {}, hr.auth)).status, 400, 'a paid run stays closed');
  assert.equal((await api.del(`/payroll/runs/${runId}`, hr.auth)).status, 400);
});

test('a draft can be reopened, edited and deleted', async () => {
  const r = await api.post('/payroll/runs', { month: '2026-08' }, hr.auth);
  assert.equal(r.status, 201);
  // No attendance at all in August: nothing earned, so the fixed deductions have nothing to come out of.
  const aug = (await api.get(`/payroll/runs/${r.body.data.id}`, hr.auth)).body.data.payslips.find((s) => s.user_id === emp.id);
  assert.deepEqual([aug.days.paid_days, aug.gross_minor, aug.net_minor], [0, 0, 0]);
  assert.ok(aug.warnings.some((w) => /reduced/.test(w)));
  await api.post(`/payroll/runs/${r.body.data.id}/finalize`, {}, hr.auth);
  assert.equal((await api.post(`/payroll/runs/${r.body.data.id}/reopen`, {}, hr.auth)).body.data.status, 'draft');
  assert.equal((await api.del(`/payroll/runs/${r.body.data.id}`, hr.auth)).status, 200);
  assert.equal((await api.get(`/payroll/runs/${r.body.data.id}`, hr.auth)).status, 404);
});
