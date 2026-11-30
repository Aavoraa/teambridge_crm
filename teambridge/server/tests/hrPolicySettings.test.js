import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { useTempDatabase, seedPlan, startServer, signUpTenant } from './helpers.js';

/** HR sets the leave and attendance policy on People > Policies. */
useTempDatabase();
const db = await import('../src/db/index.js');
await db.migrate();
await seedPlan(db);
const { statusAtCheckout } = await import('../src/services/attendance.js');
const { halfDayMinutes, casualLedger, DEFAULT_HR_POLICY } = await import('../src/services/hrPolicy.js');
const api = await startServer();
after(() => api.close());

const owner = await signUpTenant(api, { agency_name: 'Rules Co', email: 'owner@rules.test', owner_name: 'Ria Owner' });
const ownerAuth = { token: owner.access_token };

async function join(name, role) {
  const email = `${name.split(' ')[0].toLowerCase()}@rules.test`;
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

const hr = await join('Hema HR', 'hr');
const manager = await join('Mani Manager', 'manager');
const emp = await join('Esha Employee', 'employee');
const tenantId = (await db.get('SELECT tenant_id FROM users WHERE id = ?', [emp.id])).tenant_id;
const typeId = async (code) => (await db.get('SELECT id FROM leave_types WHERE tenant_id = ? AND code = ?', [tenantId, code])).id;

const ts = new Date().toISOString();
const approve = async (code, from, to, days, extra = {}) => db.run(
  `INSERT INTO leave_requests (id, tenant_id, user_id, leave_type_id, kind, from_date, to_date, from_time, to_time,
     days, reason, status, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  [crypto.randomUUID(), tenantId, emp.id, await typeId(code), extra.kind || 'leave', from, to,
    extra.from_time ?? null, extra.to_time ?? null, days, 'Away', 'approved', ts, ts],
);
const balances = async (month) => {
  const r = await api.get(`/hr/leave/balances?month=${month}&user_id=${emp.id}`, hr.auth);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return Object.fromEntries(r.body.data.map((b) => [b.code, b]));
};

// 2031: two casual days in March; none in January or February.
await approve('CL', '2031-03-04', '2031-03-05', 2);
await approve('PERM', '2031-03-10', '2031-03-10', 0.25, { kind: 'permission', from_time: '10:00', to_time: '13:00' });

test('the policy starts as the old fixed rules, and everyone can read it', async () => {
  const r = await api.get('/hr/policy', emp.auth);
  assert.equal(r.status, 200);
  assert.deepEqual(
    [r.body.data.casual_per_month, r.body.data.casual_carry_over, r.body.data.permission_hours_per_month, r.body.data.half_day_hours],
    [1, false, 2, 4],
  );
  assert.equal(r.body.data.can_edit, false);
  assert.equal((await api.get('/hr/policy', hr.auth)).body.data.can_edit, true);
});

test('only HR and the owner can change it', async () => {
  assert.equal((await api.put('/hr/policy', { casual_per_month: 3 }, manager.auth)).status, 403);
  assert.equal((await api.put('/hr/policy', { casual_per_month: 3 }, emp.auth)).status, 403);
  assert.equal((await api.put('/hr/policy', { casual_per_month: -1 }, hr.auth)).status, 422);
  assert.equal((await api.put('/hr/policy', { half_day_hours: 0 }, hr.auth)).status, 422);
});

test('casual leave per month follows HR', async () => {
  let b = await balances('2031-03');
  assert.deepEqual([b.CL.entitled, b.CL.used, b.LOP.used], [1, 1, 1], 'default: one a month, the second day is loss of pay');

  assert.equal((await api.put('/hr/policy', { casual_per_month: 2 }, hr.auth)).status, 200);
  b = await balances('2031-03');
  assert.deepEqual([b.CL.entitled, b.CL.used, b.CL.available, b.LOP.used], [2, 2, 0, 0]);

  const reg = await api.get(`/hr/attendance/register?month=2031-03&user_id=${emp.id}`, hr.auth);
  const cells = reg.body.data.rows[0].cells;
  assert.deepEqual(['2031-03-04', '2031-03-05'].map((d) => cells.find((c) => c.date === d).paid), [true, true]);
});

test('with carry-over, unused casual days roll forward within the year', async () => {
  assert.equal((await api.put('/hr/policy', { casual_per_month: 1, casual_carry_over: true }, ownerAuth)).status, 200);
  const b = await balances('2031-03');
  // January and February unused: March allows 3, so both March days are paid.
  assert.deepEqual([b.CL.entitled, b.CL.carried, b.CL.used, b.CL.available, b.LOP.used], [3, 2, 2, 1, 0]);
  const april = await balances('2031-04');
  assert.equal(april.CL.entitled, 2, 'one left over from March, plus April');
  assert.equal((await balances('2032-01')).CL.entitled, 1, 'a new year starts again');

  const ledger = casualLedger({ ...DEFAULT_HR_POLICY, casual_carry_over: true }, '2031', { '2031-01': 3 });
  assert.deepEqual([ledger['2031-01'].paid, ledger['2031-01'].unpaid, ledger['2031-02'].allowance], [1, 2, 1]);
  await api.put('/hr/policy', { casual_carry_over: false }, hr.auth);
});

test('hourly permission per month follows HR', async () => {
  await api.put('/hr/policy', { permission_hours_per_month: 4 }, hr.auth);
  const b = await balances('2031-03');
  assert.deepEqual([b.PERM.entitled, b.PERM.used, b.PERM.available], [4, 3, 1]);
});

test('the half-day threshold follows HR', async () => {
  const row = { status: 'present' };
  assert.equal(statusAtCheckout(row, 230, halfDayMinutes(DEFAULT_HR_POLICY)), 'half_day');
  assert.equal(statusAtCheckout(row, 250, halfDayMinutes(DEFAULT_HR_POLICY)), 'present');
  await api.put('/hr/policy', { half_day_hours: 5 }, hr.auth);
  const policy = (await api.get('/hr/policy', hr.auth)).body.data;
  assert.equal(statusAtCheckout(row, 250, halfDayMinutes(policy)), 'half_day');
  assert.equal(statusAtCheckout({ status: 'pending_approval' }, 10, halfDayMinutes(policy)), 'pending_approval');
});

test('sick and earned leave start switched off; HR can switch them on', async () => {
  const offered = async () => (await api.get('/hr/leave/types', emp.auth)).body.data.map((t) => t.code).sort();
  assert.deepEqual(await offered(), ['CL', 'LOP', 'PERM']);
  const all = (await api.get('/hr/leave/types?all=1', hr.auth)).body.data;
  const sl = all.find((t) => t.code === 'SL');
  assert.equal(sl.active, 0);

  assert.equal((await api.patch(`/hr/leave/types/${sl.id}`, { active: true, annual_quota: 6 }, manager.auth)).status, 403);
  const on = await api.patch(`/hr/leave/types/${sl.id}`, { active: true, annual_quota: 6 }, hr.auth);
  assert.equal(on.status, 200, JSON.stringify(on.body));
  assert.deepEqual(await offered(), ['CL', 'LOP', 'PERM', 'SL']);
  assert.equal((await balances('2031-03')).SL.entitled, 6);
});

test('HR adds a leave type; one that is off cannot be applied for', async () => {
  const add = await api.post('/hr/leave/types', { name: 'Bereavement Leave', code: 'bl', annual_quota: 3 }, hr.auth);
  assert.equal(add.status, 201, JSON.stringify(add.body));
  assert.equal(add.body.data.code, 'BL');
  assert.equal((await api.post('/hr/leave/types', { name: 'Again', code: 'BL' }, hr.auth)).status, 400, 'codes are unique');
  assert.equal((await api.post('/hr/leave/types', { name: 'Nope', code: 'NO' }, emp.auth)).status, 403);

  await api.patch(`/hr/leave/types/${add.body.data.id}`, { active: false }, hr.auth);
  const apply = await api.post('/hr/leave/requests', {
    leave_type_id: add.body.data.id, from_date: '2031-05-06', to_date: '2031-05-06', reason: 'Family',
  }, emp.auth);
  assert.equal(apply.status, 404);
});
