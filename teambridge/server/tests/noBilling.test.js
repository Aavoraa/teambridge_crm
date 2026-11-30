import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { useTempDatabase, seedPlan, startServer, signUpTenant } from './helpers.js';

/** Billing was removed: no plans, no trial, no per-plan user limit. Platform suspension still works. */
useTempDatabase();
const db = await import('../src/db/index.js');
await db.migrate();
await seedPlan(db);
const api = await startServer();
after(() => api.close());

const owner = await signUpTenant(api, { agency_name: 'Free Co', email: 'owner@free.test' });
const auth = { token: owner.access_token };
const tenantId = (await db.get("SELECT tenant_id FROM users WHERE email = 'owner@free.test'")).tenant_id;

test('sign-up creates no subscription', async () => {
  assert.equal((await db.get('SELECT COUNT(*) AS n FROM subscriptions WHERE tenant_id = ?', [tenantId])).n, 0);
  assert.notEqual((await api.get('/plans')).status, 200, 'no public plan list any more');
  assert.equal((await api.get('/billing/plans', auth)).status, 404);
});

test('there is no user limit', async () => {
  const ts = new Date().toISOString();
  for (let i = 0; i < 60; i++) {
    await db.run(
      `INSERT INTO users (id, tenant_id, email, password_hash, name, role, status, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?)`,
      [crypto.randomUUID(), tenantId, `bulk${i}@free.test`, 'x', `Bulk ${i}`, 'employee', 'active', ts, ts],
    );
  }
  const r = await api.post('/users', { name: 'Person Sixty-one', email: 'p61@free.test', role: 'employee' }, auth);
  assert.equal(r.status, 201, JSON.stringify(r.body));
});

test('a workspace the platform suspends is read-only', async () => {
  await db.run("UPDATE tenants SET status = 'suspended' WHERE id = ?", [tenantId]);
  assert.equal((await api.get('/users/directory', auth)).status, 200, 'reading still works');
  const write = await api.post('/users', { name: 'Blocked', email: 'blocked@free.test', role: 'employee' }, auth);
  assert.equal(write.status, 423);
  await db.run("UPDATE tenants SET status = 'active' WHERE id = ?", [tenantId]);
  assert.equal((await api.post('/users', { name: 'Allowed', email: 'allowed@free.test', role: 'employee' }, auth)).status, 201);
});
