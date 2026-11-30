import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { useTempDatabase, seedPlan, startServer, signUpTenant } from './helpers.js';

/** WhatsApp and Teams alerts were removed: no channel, no templates, no sends. */
useTempDatabase();

const db = await import('../src/db/index.js');
await db.migrate();
await seedPlan(db);
const N = await import('../src/services/notifications.js');

const api = await startServer();
after(() => api.close());

const owner = await signUpTenant(api, { agency_name: 'No WA Agency', email: 'owner@nowa.test' });
const token = owner.access_token;

test('WhatsApp and Teams are not notification channels', async () => {
  assert.ok(!N.CHANNELS.includes('whatsapp'));
  assert.ok(!N.CHANNELS.includes('teams'));
  const prefs = await api.get('/notifications/preferences', { token });
  assert.equal(prefs.status, 200);
  assert.ok(!prefs.body.data.channels.includes('whatsapp'));
  assert.ok(!prefs.body.data.channels.includes('teams'));
});

test('WhatsApp templates and test sends are refused', async () => {
  const put = await api.put('/notifications/templates', { event_key: 'action_item.assigned', channel: 'whatsapp', body: 'Hi' }, { token });
  assert.equal(put.status, 422);
  const send = await api.post('/notifications/test', { event_key: 'action_item.assigned', channel: 'whatsapp' }, { token });
  assert.equal(send.status, 422);
  const teams = await api.post('/notifications/test', { event_key: 'action_item.assigned', channel: 'teams' }, { token });
  assert.equal(teams.status, 422);
});

test('old saved "whatsapp" and "teams" channels are skipped, not sent', async () => {
  const user = await db.get("SELECT * FROM users WHERE email = 'owner@nowa.test'");
  await N.notify({ tenantId: user.tenant_id, user, eventKey: 'action_item.assigned', vars: { title: 'X' }, channels: ['whatsapp', 'teams', 'in_app'] });
  const rows = await db.all('SELECT channel FROM notifications WHERE user_id = ?', [user.id]);
  assert.deepEqual(rows.map((r) => r.channel), ['in_app']);
});
