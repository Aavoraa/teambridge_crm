import { Router } from 'express';
import { z } from 'zod';
import { get, all, run, tx } from '../db/index.js';
import { uuid, nowIso, todayIso, addDays, parseJson } from '../lib/util.js';
import { ok, created, validate, notFound, badRequest, forbidden, audit } from '../lib/http.js';
import { notifyMany } from '../services/notifications.js';
import { upsertDeadline, resolveDeadline } from '../services/deadlines.js';
import { canEditPolicy } from '../services/hrPolicy.js';

/**
 * Onboarding and exit checklists (People > Onboarding & exit).
 *
 * HR keeps one template per kind. Starting a checklist for someone copies the
 * template, hands each task to a real person (HR, the person's manager, the
 * person themselves, Finance or the owner) with a due date counted from the
 * joining date or the last working day, and puts every task on the deadline
 * engine - so overdue tasks get the same reminders and escalation as any other
 * deadline. Ticking a task off closes its deadline; the last one closes the
 * checklist.
 *
 * HR and the owner see and run everything. A manager sees their reports'
 * checklists. Everyone sees their own, and the tasks given to them.
 */
const router = Router();
const KINDS = ['onboarding', 'exit'];
const OWNERS = ['hr', 'manager', 'employee', 'finance', 'owner'];
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const SOURCE = 'checklist_task';

export const DEFAULT_TEMPLATES = {
  onboarding: [
    { title: 'Send the offer letter and get it signed', owner: 'hr', offset_days: -7 },
    { title: 'Collect ID, address proof, PAN, bank details and a photo', owner: 'hr', offset_days: -3 },
    { title: 'Create their email and TeamBridge login', owner: 'hr', offset_days: -1 },
    { title: 'Get the laptop, ID card and access card ready', owner: 'hr', offset_days: 0 },
    { title: 'Set their salary in Payroll', owner: 'hr', offset_days: 0 },
    { title: 'Welcome them and introduce them to the team', owner: 'manager', offset_days: 0 },
    { title: 'Plan their first week of work', owner: 'manager', offset_days: 0 },
    { title: 'Read the leave, attendance and work policies', owner: 'employee', offset_days: 3 },
    { title: 'Complete your profile and add a photo', owner: 'employee', offset_days: 3 },
    { title: '30-day check-in', owner: 'manager', offset_days: 30 },
  ],
  exit: [
    { title: 'Accept the resignation and confirm the last working day', owner: 'hr', offset_days: -30 },
    { title: 'Hand over work, documents and passwords', owner: 'employee', offset_days: -3 },
    { title: 'Reassign their open tasks, clients and projects', owner: 'manager', offset_days: -1 },
    { title: 'Exit interview', owner: 'hr', offset_days: -1 },
    { title: 'Return the laptop, ID card and access card', owner: 'employee', offset_days: 0 },
    { title: 'Settle pending reimbursements and salary advances', owner: 'finance', offset_days: 0 },
    { title: 'Remove access to email and other tools', owner: 'hr', offset_days: 0 },
    { title: 'Final settlement in the last month\'s payroll', owner: 'hr', offset_days: 7 },
    { title: 'Issue the relieving and experience letter', owner: 'hr', offset_days: 7 },
  ],
};

const isHr = (auth) => canEditPolicy(auth);
function hrOnly(req) {
  if (!isHr(req.auth)) throw forbidden('Only HR and the owner run onboarding and exit');
}
router.use((req, _res, next) => (req.auth.role === 'client' ? next(forbidden('Checklists are for the team')) : next()));

async function templateFor(tenantId, kind) {
  const row = await get('SELECT items FROM checklist_templates WHERE tenant_id = ? AND kind = ?', [tenantId, kind]);
  return row ? parseJson(row.items, []) : DEFAULT_TEMPLATES[kind];
}

/** The person each kind of task goes to, for this employee. */
async function assigneeFor(tenantId, owner, employee, starterId) {
  const firstOf = async (role) => (await get(
    `SELECT id FROM users WHERE tenant_id = ? AND role = ? AND deleted_at IS NULL AND status = 'active' ORDER BY created_at LIMIT 1`,
    [tenantId, role],
  ))?.id;
  if (owner === 'employee') return employee.id;
  if (owner === 'manager') {
    const m = employee.manager_id && await get("SELECT id FROM users WHERE id = ? AND deleted_at IS NULL AND status != 'disabled'", [employee.manager_id]);
    return m?.id || starterId;
  }
  if (owner === 'finance') return (await firstOf('finance')) || starterId;
  if (owner === 'owner') return (await firstOf('owner')) || starterId;
  // HR: whoever started it, if they are HR; else the first HR person; else the starter.
  const starter = await get('SELECT role FROM users WHERE id = ?', [starterId]);
  if (starter?.role === 'hr') return starterId;
  return (await firstOf('hr')) || starterId;
}

const checklistSelect = `
  SELECT c.*, u.name AS user_name, u.avatar_url, u.designation, u.manager_id, u.status AS user_status, u.date_of_joining,
         (SELECT COUNT(*) FROM checklist_tasks t WHERE t.checklist_id = c.id) AS task_count,
         (SELECT COUNT(*) FROM checklist_tasks t WHERE t.checklist_id = c.id AND t.done_at IS NOT NULL) AS done_count,
         (SELECT COUNT(*) FROM checklist_tasks t WHERE t.checklist_id = c.id AND t.done_at IS NULL AND t.due_date < ?) AS overdue_count
    FROM checklists c JOIN users u ON u.id = c.user_id`;
const shape = (c) => c && ({
  ...c, task_count: Number(c.task_count), done_count: Number(c.done_count), overdue_count: Number(c.overdue_count),
});

/** Who may look at a checklist: HR, the person, their manager, or anyone with a task on it. */
async function canSee(auth, c) {
  if (isHr(auth) || c.user_id === auth.userId || c.manager_id === auth.userId) return true;
  return !!await get('SELECT 1 AS y FROM checklist_tasks WHERE checklist_id = ? AND assignee_id = ?', [c.id, auth.userId]);
}

async function checklistFor(req, id) {
  const c = shape(await get(`${checklistSelect} WHERE c.id = ? AND c.tenant_id = ?`, [todayIso(), id, req.auth.tenantId]));
  if (!c || !await canSee(req.auth, c)) throw notFound('Checklist');
  return c;
}

async function tasksOf(checklistId) {
  return all(
    `SELECT t.*, a.name AS assignee_name, a.avatar_url AS assignee_avatar, d.name AS done_by_name
       FROM checklist_tasks t LEFT JOIN users a ON a.id = t.assignee_id LEFT JOIN users d ON d.id = t.done_by
      WHERE t.checklist_id = ? ORDER BY t.idx`, [checklistId],
  );
}

// ---------------------------------------------------------------- templates
router.get('/templates', async (req, res) => ok(res, {
  onboarding: await templateFor(req.auth.tenantId, 'onboarding'),
  exit: await templateFor(req.auth.tenantId, 'exit'),
  can_edit: isHr(req.auth),
}));

const itemSchema = z.object({
  title: z.string().trim().min(2).max(160),
  description: z.string().trim().max(1000).optional().nullable(),
  owner: z.enum(OWNERS),
  offset_days: z.number().int().min(-180).max(365),
});

router.put('/templates/:kind', async (req, res) => {
  hrOnly(req);
  if (!KINDS.includes(req.params.kind)) throw notFound('Template');
  const { items } = validate(z.object({ items: z.array(itemSchema).min(1, 'Keep at least one task').max(60) }), req.body);
  const ts = nowIso();
  const existing = await get('SELECT id FROM checklist_templates WHERE tenant_id = ? AND kind = ?', [req.auth.tenantId, req.params.kind]);
  if (existing) {
    await run('UPDATE checklist_templates SET items = ?, updated_by = ?, updated_at = ? WHERE id = ?', [JSON.stringify(items), req.auth.userId, ts, existing.id]);
  } else {
    await run('INSERT INTO checklist_templates (id, tenant_id, kind, items, updated_by, updated_at) VALUES (?,?,?,?,?,?)',
      [uuid(), req.auth.tenantId, req.params.kind, JSON.stringify(items), req.auth.userId, ts]);
  }
  await audit(req, { entity: 'checklist_template', entityId: req.params.kind, action: 'update', after: { items: items.length } });
  return ok(res, { kind: req.params.kind, items });
});

// --------------------------------------------------------------- checklists
router.get('/', async (req, res) => {
  const { tenantId, userId } = req.auth;
  const filters = ['c.tenant_id = ?'];
  const params = [todayIso(), tenantId];
  if (!isHr(req.auth)) {
    filters.push(`(c.user_id = ? OR u.manager_id = ? OR EXISTS (SELECT 1 FROM checklist_tasks t WHERE t.checklist_id = c.id AND t.assignee_id = ?))`);
    params.push(userId, userId, userId);
  }
  if (KINDS.includes(String(req.query.kind))) { filters.push('c.kind = ?'); params.push(String(req.query.kind)); }
  if (['open', 'completed', 'cancelled'].includes(String(req.query.status))) { filters.push('c.status = ?'); params.push(String(req.query.status)); }
  const rows = await all(`${checklistSelect} WHERE ${filters.join(' AND ')} ORDER BY (c.status = 'open') DESC, c.start_date DESC LIMIT 200`, params);
  return ok(res, rows.map(shape));
});

/** Every open task given to the signed-in person, across all checklists. */
router.get('/my-tasks', async (req, res) => ok(res, await all(
  `SELECT t.*, c.kind, c.start_date, c.user_id AS for_user_id, u.name AS for_user_name
     FROM checklist_tasks t JOIN checklists c ON c.id = t.checklist_id JOIN users u ON u.id = c.user_id
    WHERE t.tenant_id = ? AND t.assignee_id = ? AND t.done_at IS NULL AND c.status = 'open'
    ORDER BY t.due_date, t.idx`,
  [req.auth.tenantId, req.auth.userId],
)));

router.post('/', async (req, res) => {
  hrOnly(req);
  const body = validate(z.object({
    user_id: z.string(),
    kind: z.enum(KINDS),
    start_date: z.string().regex(DATE, 'Pick a date'),
    reason: z.string().trim().max(200).optional().nullable(),
  }), req.body);
  const { tenantId, userId } = req.auth;
  const employee = await get(
    "SELECT * FROM users WHERE id = ? AND tenant_id = ? AND deleted_at IS NULL AND role NOT IN ('client', 'super_admin')",
    [body.user_id, tenantId],
  );
  if (!employee) throw notFound('Employee');
  if (await get("SELECT id FROM checklists WHERE tenant_id = ? AND user_id = ? AND kind = ? AND status = 'open'", [tenantId, employee.id, body.kind])) {
    throw badRequest(`${employee.name} already has an open ${body.kind} checklist`);
  }
  const items = await templateFor(tenantId, body.kind);
  if (!items.length) throw badRequest('The template is empty. Add tasks to it first.');

  const id = uuid();
  const ts = nowIso();
  const today = todayIso();
  const tasks = [];
  for (const [i, item] of items.entries()) {
    // A task whose date has already gone by is due today, not overdue from the start.
    const due = addDays(body.start_date, item.offset_days).toISOString().slice(0, 10);
    tasks.push({
      id: uuid(), idx: i, title: item.title, description: item.description || null, owner: item.owner,
      assignee_id: await assigneeFor(tenantId, item.owner, employee, userId), due_date: due < today ? today : due,
    });
  }
  await tx(async () => {
    await run(
      `INSERT INTO checklists (id, tenant_id, user_id, kind, start_date, status, reason, created_by, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?)`,
      [id, tenantId, employee.id, body.kind, body.start_date, 'open', body.reason || null, userId, ts, ts],
    );
    for (const t of tasks) {
      await run(
        `INSERT INTO checklist_tasks (id, tenant_id, checklist_id, idx, title, description, owner, assignee_id, due_date, created_at, updated_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
        [t.id, tenantId, id, t.idx, t.title, t.description, t.owner, t.assignee_id, t.due_date, ts, ts],
      );
    }
  });
  for (const t of tasks) {
    await upsertDeadline({
      tenantId, sourceType: SOURCE, sourceId: t.id, title: `${t.title} (${employee.name})`,
      dueAt: t.due_date, ownerId: t.assignee_id, escalationDays: 2,
    });
  }
  // One message per person, saying how many tasks they have.
  const per = new Map();
  for (const t of tasks) per.set(t.assignee_id, (per.get(t.assignee_id) || 0) + 1);
  for (const [assignee, count] of per) {
    await notifyMany({
      tenantId, userIds: [assignee], eventKey: 'checklist.tasks_assigned',
      vars: { count, kind: body.kind === 'exit' ? 'exit' : 'onboarding', person: assignee === employee.id ? 'your' : `${employee.name}'s` },
      link: '/hr?tab=checklists',
    }).catch(() => {});
  }
  await audit(req, { entity: 'checklist', entityId: id, action: 'create', after: { user: employee.name, kind: body.kind, start_date: body.start_date } });
  const c = await checklistFor(req, id);
  return created(res, { ...c, tasks: await tasksOf(id) });
});

router.get('/:id', async (req, res) => {
  const c = await checklistFor(req, req.params.id);
  return ok(res, {
    ...c, tasks: await tasksOf(c.id), can_manage: isHr(req.auth),
    // Exit done: HR may switch the login off (Team > the person, or here).
    can_disable_login: c.kind === 'exit' && c.status === 'completed' && c.user_status !== 'disabled' && isHr(req.auth),
  });
});

/** Ticks a task off (or back on), adds a note, or - for HR - moves its date or gives it to someone else. */
router.patch('/:id/tasks/:taskId', async (req, res) => {
  const body = validate(z.object({
    done: z.boolean().optional(),
    note: z.string().trim().max(1000).optional().nullable(),
    assignee_id: z.string().optional(),
    due_date: z.string().regex(DATE).optional(),
  }), req.body);
  const c = await checklistFor(req, req.params.id);
  if (c.status !== 'open') throw badRequest(`This checklist is ${c.status}`);
  const task = await get('SELECT * FROM checklist_tasks WHERE id = ? AND checklist_id = ?', [req.params.taskId, c.id]);
  if (!task) throw notFound('Task');
  const hr = isHr(req.auth);
  if (!hr && task.assignee_id !== req.auth.userId) throw forbidden('Only the person this task is given to, or HR, can update it');
  if (!hr && (body.assignee_id !== undefined || body.due_date !== undefined)) throw forbidden('Only HR reassigns or moves a task');

  const patch = {};
  const ts = nowIso();
  if (body.done !== undefined) Object.assign(patch, body.done ? { done_at: ts, done_by: req.auth.userId } : { done_at: null, done_by: null });
  if (body.note !== undefined) patch.note = body.note || null;
  if (body.due_date !== undefined) patch.due_date = body.due_date;
  if (body.assignee_id !== undefined) {
    const who = await get("SELECT id FROM users WHERE id = ? AND tenant_id = ? AND deleted_at IS NULL AND status != 'disabled' AND role != 'client'",
      [body.assignee_id, req.auth.tenantId]);
    if (!who) throw badRequest('Pick someone on the team');
    patch.assignee_id = who.id;
  }
  if (Object.keys(patch).length) {
    const cols = Object.keys(patch);
    await run(`UPDATE checklist_tasks SET ${cols.map((k) => `${k} = ?`).join(', ')}, updated_at = ? WHERE id = ?`, [...cols.map((k) => patch[k]), ts, task.id]);
  }
  const after = await get('SELECT * FROM checklist_tasks WHERE id = ?', [task.id]);
  if (after.done_at) await resolveDeadline(req.auth.tenantId, SOURCE, task.id, 'met');
  else {
    await upsertDeadline({
      tenantId: req.auth.tenantId, sourceType: SOURCE, sourceId: task.id, title: `${after.title} (${c.user_name})`,
      dueAt: after.due_date, ownerId: after.assignee_id, escalationDays: 2,
    });
  }
  if (patch.assignee_id && patch.assignee_id !== task.assignee_id) {
    await notifyMany({
      tenantId: req.auth.tenantId, userIds: [patch.assignee_id], eventKey: 'checklist.tasks_assigned',
      vars: { count: 1, kind: c.kind, person: patch.assignee_id === c.user_id ? 'your' : `${c.user_name}'s` }, link: '/hr?tab=checklists',
    }).catch(() => {});
  }

  // The last task done closes the checklist; undoing one reopens it.
  const left = Number((await get('SELECT COUNT(*) AS n FROM checklist_tasks WHERE checklist_id = ? AND done_at IS NULL', [c.id])).n);
  if (!left) {
    await run("UPDATE checklists SET status = 'completed', completed_at = ?, updated_at = ? WHERE id = ?", [ts, ts, c.id]);
    await notifyMany({
      tenantId: req.auth.tenantId, userIds: [c.created_by].filter(Boolean), eventKey: 'checklist.completed',
      vars: { kind: c.kind, person: c.user_name }, link: '/hr?tab=checklists',
    }).catch(() => {});
  }
  await audit(req, { entity: 'checklist_task', entityId: task.id, action: 'update', after: body });
  return ok(res, { task: after, checklist_status: left ? 'open' : 'completed' });
});

router.post('/:id/cancel', async (req, res) => {
  hrOnly(req);
  const c = await checklistFor(req, req.params.id);
  if (c.status !== 'open') throw badRequest(`This checklist is already ${c.status}`);
  const ts = nowIso();
  await run("UPDATE checklists SET status = 'cancelled', cancelled_at = ?, updated_at = ? WHERE id = ?", [ts, ts, c.id]);
  for (const t of await all('SELECT id FROM checklist_tasks WHERE checklist_id = ? AND done_at IS NULL', [c.id])) {
    await resolveDeadline(req.auth.tenantId, SOURCE, t.id, 'cancelled');
  }
  await audit(req, { entity: 'checklist', entityId: c.id, action: 'update', after: { cancelled: true } });
  return ok(res, { cancelled: true });
});

export { router as checklistsRouter };
