import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { useTempDatabase, seedPlan, startServer, signUpTenant } from './helpers.js';

/** Onboarding and exit checklists. */
useTempDatabase();
const db = await import('../src/db/index.js');
await db.migrate();
await seedPlan(db);
const api = await startServer();
after(() => api.close());

const owner = await signUpTenant(api, { agency_name: 'Joiners Co', email: 'owner@join.test', owner_name: 'Olu Owner' });
const ownerAuth = { token: owner.access_token };

async function join(name, role) {
  const email = `${name.split(' ')[0].toLowerCase()}@join.test`;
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

const hr = await join('Hina HR', 'hr');
const mgr = await join('Manoj Manager', 'manager');
const fin = await join('Farah Finance', 'finance');
const newbie = await join('Nila Newbie', 'employee');
const other = await join('Oscar Other', 'employee');
await db.run('UPDATE users SET manager_id = ? WHERE id = ?', [mgr.id, newbie.id]);

const today = new Date().toISOString().slice(0, 10);
const inDays = (n) => { const d = new Date(`${today}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
let onboarding;

test('only HR and the owner start a checklist', async () => {
  assert.equal((await api.post('/checklists', { user_id: newbie.id, kind: 'onboarding', start_date: inDays(10) }, mgr.auth)).status, 403);
  const r = await api.post('/checklists', { user_id: newbie.id, kind: 'onboarding', start_date: inDays(10) }, hr.auth);
  assert.equal(r.status, 201, JSON.stringify(r.body));
  onboarding = r.body.data;
  assert.equal(onboarding.tasks.length, 10);
  assert.equal((await api.post('/checklists', { user_id: newbie.id, kind: 'onboarding', start_date: inDays(10) }, hr.auth)).status, 400, 'one open at a time');
});

test('each task goes to the right person with a date counted from joining', async () => {
  const by = (owner) => onboarding.tasks.filter((t) => t.owner === owner);
  assert.ok(by('hr').every((t) => t.assignee_id === hr.id));
  assert.ok(by('manager').every((t) => t.assignee_id === mgr.id), 'the joiner\'s own manager');
  assert.ok(by('employee').every((t) => t.assignee_id === newbie.id));
  const offer = onboarding.tasks.find((t) => /offer letter/.test(t.title));
  assert.equal(offer.due_date, inDays(3), 'seven days before joining');
  assert.equal(onboarding.tasks.find((t) => /30-day/.test(t.title)).due_date, inDays(40));

  const deadlines = await db.all("SELECT * FROM deadlines WHERE source_type = 'checklist_task' AND status = 'pending'");
  assert.equal(deadlines.length, 10, 'every task is on the deadline engine');
  const told = await db.get("SELECT body FROM notifications WHERE user_id = ? AND event_key = 'checklist.tasks_assigned'", [mgr.id]);
  assert.match(told.body, /3 task/);
});

test('who sees it', async () => {
  assert.equal((await api.get(`/checklists/${onboarding.id}`, newbie.auth)).status, 200, 'the joiner');
  assert.equal((await api.get(`/checklists/${onboarding.id}`, mgr.auth)).status, 200, 'their manager');
  assert.equal((await api.get(`/checklists/${onboarding.id}`, other.auth)).status, 404, 'not anyone else');
  assert.equal((await api.get('/checklists', other.auth)).body.data.length, 0);
  const mine = (await api.get('/checklists/my-tasks', newbie.auth)).body.data;
  assert.equal(mine.length, 2);
});

test('people tick off their own tasks; HR moves and reassigns', async () => {
  const hrTask = onboarding.tasks.find((t) => t.owner === 'hr');
  const myTask = onboarding.tasks.find((t) => t.owner === 'employee');
  const path = (t) => `/checklists/${onboarding.id}/tasks/${t.id}`;
  assert.equal((await api.patch(path(hrTask), { done: true }, newbie.auth)).status, 403);
  assert.equal((await api.patch(path(myTask), { due_date: inDays(20) }, newbie.auth)).status, 403, 'only HR moves dates');
  const done = await api.patch(path(myTask), { done: true, note: 'Read them all' }, newbie.auth);
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.ok(done.body.data.task.done_at);
  const dl = await db.get("SELECT status FROM deadlines WHERE source_type = 'checklist_task' AND source_id = ?", [myTask.id]);
  assert.equal(dl.status, 'met');

  const moved = await api.patch(path(hrTask), { assignee_id: owner.user.id, due_date: inDays(5) }, hr.auth);
  assert.equal(moved.status, 200);
  assert.deepEqual([moved.body.data.task.assignee_id, moved.body.data.task.due_date], [owner.user.id, inDays(5)]);
});

test('the last task done completes the checklist', async () => {
  const c = (await api.get(`/checklists/${onboarding.id}`, hr.auth)).body.data;
  let last;
  for (const t of c.tasks.filter((x) => !x.done_at)) {
    last = await api.patch(`/checklists/${onboarding.id}/tasks/${t.id}`, { done: true }, hr.auth);
    assert.equal(last.status, 200);
  }
  assert.equal(last.body.data.checklist_status, 'completed');
  assert.equal((await api.get(`/checklists/${onboarding.id}`, hr.auth)).body.data.status, 'completed');
  assert.equal((await db.get("SELECT COUNT(*) AS n FROM deadlines WHERE source_type = 'checklist_task' AND status = 'pending'")).n, 0);
  assert.ok(await db.get("SELECT id FROM notifications WHERE user_id = ? AND event_key = 'checklist.completed'", [hr.id]));
});

test('exit: Finance gets its task; cancelling closes the deadlines; finishing offers to disable the login', async () => {
  const r = await api.post('/checklists', { user_id: other.id, kind: 'exit', start_date: inDays(14), reason: 'Resigned' }, hr.auth);
  assert.equal(r.status, 201);
  assert.ok(r.body.data.tasks.filter((t) => t.owner === 'finance').every((t) => t.assignee_id === fin.id));
  const first = r.body.data.tasks.find((t) => /resignation/.test(t.title));
  assert.equal(first.due_date, today, 'a date already gone by is due today');
  assert.equal((await api.post(`/checklists/${r.body.data.id}/cancel`, {}, mgr.auth)).status, 403);
  assert.equal((await api.post(`/checklists/${r.body.data.id}/cancel`, {}, hr.auth)).status, 200);
  assert.equal((await db.get("SELECT COUNT(*) AS n FROM deadlines WHERE source_type = 'checklist_task' AND status = 'pending'")).n, 0);

  const again = (await api.post('/checklists', { user_id: other.id, kind: 'exit', start_date: inDays(1) }, hr.auth)).body.data;
  for (const t of again.tasks) await api.patch(`/checklists/${again.id}/tasks/${t.id}`, { done: true }, hr.auth);
  assert.equal((await api.get(`/checklists/${again.id}`, hr.auth)).body.data.can_disable_login, true);
});

test('HR edits the templates; new checklists use them', async () => {
  assert.equal((await api.put('/checklists/templates/onboarding', { items: [{ title: 'Hello', owner: 'hr', offset_days: 0 }] }, newbie.auth)).status, 403);
  assert.equal((await api.put('/checklists/templates/onboarding', { items: [] }, hr.auth)).status, 422);
  const put = await api.put('/checklists/templates/onboarding', { items: [
    { title: 'Sign the NDA', owner: 'employee', offset_days: 0 },
    { title: 'Buddy lunch', owner: 'manager', offset_days: 2 },
  ] }, hr.auth);
  assert.equal(put.status, 200);
  const r = await api.post('/checklists', { user_id: other.id, kind: 'onboarding', start_date: today }, ownerAuth);
  assert.equal(r.status, 201);
  assert.deepEqual(r.body.data.tasks.map((t) => t.title), ['Sign the NDA', 'Buddy lunch']);
  assert.equal((await api.get('/checklists/templates', newbie.auth)).body.data.can_edit, false);
});
