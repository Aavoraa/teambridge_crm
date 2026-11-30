import { filterSeq } from '../lib/util.js';
import { Router } from 'express';
import { z } from 'zod';
import { get, all, run } from '../db/index.js';
import { uuid, nowIso, todayIso, monthIso, addDays, addMonths, parseJson, daysBetween, monthsBack } from '../lib/util.js';
import { ok, created, validate, notFound, badRequest, audit } from '../lib/http.js';
import { signAccessToken } from '../middleware/auth.js';
import { JOB_REGISTRY } from '../services/jobs.js';

const router = Router();

/**
 * S9 - Super Admin console. Every route here is already behind
 * `requireSuperAdmin` in routes/index.js, and operates across tenants rather
 * than inside one.
 */

// -------------------------------------------------------------- platform KPIs
router.get('/metrics', async (req, res) => {
  const tenants = await all('SELECT * FROM tenants WHERE deleted_at IS NULL');
  // Activation = a tenant that has created real records, not just signed up.
  const activated = (await filterSeq(tenants, async (t) => Number((await get(
    'SELECT COUNT(*) AS n FROM clients WHERE tenant_id = ? AND deleted_at IS NULL', [t.id],
  ))?.n || 0) >= 3)).length;

  return ok(res, {
    tenants: {
      total: tenants.length,
      active: tenants.filter((t) => t.status === 'active').length,
      suspended: tenants.filter((t) => t.status === 'suspended').length,
      cancelled: tenants.filter((t) => t.status === 'cancelled').length,
      new_this_month: tenants.filter((t) => t.created_at.slice(0, 7) === monthIso()).length,
    },
    activation_pct: tenants.length ? Math.round((activated / tenants.length) * 1000) / 10 : 0,
    signups_trend: monthsBack(6).map((month) => ({
      month,
      signups: tenants.filter((t) => t.created_at.slice(0, 7) === month).length,
    })),
    total_users: Number((await get("SELECT COUNT(*) AS n FROM users WHERE deleted_at IS NULL AND role != 'super_admin'"))?.n || 0),
  });
});

// ------------------------------------------------------------------ tenants
router.get('/tenants', async (req, res) => {
  const rows = await all(
    'SELECT t.* FROM tenants t WHERE t.deleted_at IS NULL ORDER BY t.created_at DESC',
  );

  return ok(res, await Promise.all(rows.map(async (t) => {
    const users = Number((await get("SELECT COUNT(*) AS n FROM users WHERE tenant_id = ? AND deleted_at IS NULL AND role != 'client'", [t.id]))?.n || 0);
    const clients = Number((await get('SELECT COUNT(*) AS n FROM clients WHERE tenant_id = ? AND deleted_at IS NULL', [t.id]))?.n || 0);
    const lastActivity = (await get(
      'SELECT MAX(created_at) AS t FROM audit_logs WHERE tenant_id = ?', [t.id],
    ))?.t;

    // A simple health read: is the workspace actually being used?
    const daysIdle = lastActivity ? daysBetween(lastActivity, new Date()) : 999;
    const health = t.status !== 'active' ? 'inactive'
      : daysIdle <= 3 && clients >= 3 ? 'healthy'
        : daysIdle <= 14 ? 'watch' : 'at_risk';

    return {
      ...t,
      settings: undefined,
      usage: {
        users,
        clients,
        invoices: Number((await get('SELECT COUNT(*) AS n FROM invoices WHERE tenant_id = ? AND deleted_at IS NULL', [t.id]))?.n || 0),
        action_items: Number((await get('SELECT COUNT(*) AS n FROM action_items WHERE tenant_id = ? AND deleted_at IS NULL', [t.id]))?.n || 0),
        storage_mb: Math.round(Number((await get('SELECT COALESCE(SUM(size_bytes),0) AS b FROM attachments WHERE tenant_id = ?', [t.id]))?.b || 0) / 1_048_576),
      },
      last_activity_at: lastActivity,
      days_idle: daysIdle === 999 ? null : daysIdle,
      health,
    };
  })));
});

router.get('/tenants/:id', async (req, res) => {
  const tenant = await get('SELECT * FROM tenants WHERE id = ?', [req.params.id]);
  if (!tenant) throw notFound('Tenant');

  return ok(res, {
    ...tenant,
    settings: parseJson(tenant.settings, {}),
    users: await all(
      "SELECT id, name, email, role, status, last_login_at FROM users WHERE tenant_id = ? AND deleted_at IS NULL ORDER BY role, name",
      [tenant.id],
    ),
    recent_activity: await all('SELECT * FROM audit_logs WHERE tenant_id = ? ORDER BY created_at DESC LIMIT 25', [tenant.id]),
  });
});

router.post('/tenants/:id/status', async (req, res) => {
  const { status, reason } = validate(
    z.object({ status: z.enum(['active', 'suspended', 'cancelled']), reason: z.string().optional() }), req.body,
  );
  const tenant = await get('SELECT * FROM tenants WHERE id = ?', [req.params.id]);
  if (!tenant) throw notFound('Tenant');

  await run('UPDATE tenants SET status = ?, updated_at = ? WHERE id = ?', [status, nowIso(), tenant.id]);

  await audit(req, { entity: 'tenant', entityId: tenant.id, action: 'update', before: { status: tenant.status }, after: { status, reason } });
  return ok(res, await get('SELECT * FROM tenants WHERE id = ?', [tenant.id]));
});

/**
 * S9 - impersonate-with-consent. A short-lived token, only for a tenant that
 * has switched support access on, and always written to the audit log of the
 * tenant being entered.
 */
router.post('/tenants/:id/impersonate', async (req, res) => {
  const { reason } = validate(z.object({ reason: z.string().min(5) }), req.body);
  const tenant = await get('SELECT * FROM tenants WHERE id = ? AND deleted_at IS NULL', [req.params.id]);
  if (!tenant) throw notFound('Tenant');

  const settings = parseJson(tenant.settings, {}) || {};
  if (!settings.support_access_enabled) {
    throw badRequest('This tenant has not granted support access. Ask an owner to enable it in Settings first.');
  }

  const owner = await get("SELECT * FROM users WHERE tenant_id = ? AND role = 'owner' AND deleted_at IS NULL ORDER BY created_at LIMIT 1",
    [tenant.id]);
  if (!owner) throw notFound('Tenant owner');

  await audit({ ...req, auth: { ...req.auth, tenantId: tenant.id } }, {
    entity: 'tenant', entityId: tenant.id, action: 'login',
    after: { impersonated_by: req.auth.email, reason },
  });

  return ok(res, {
    access_token: signAccessToken(owner),
    impersonating: { tenant: tenant.name, user: owner.name, email: owner.email },
    expires_in: '15m',
    notice: 'This session is logged in the tenant audit trail.',
  });
});

// ------------------------------------------------------------ announcements
router.get('/announcements', async (req, res) => ok(res, await all('SELECT * FROM announcements ORDER BY created_at DESC LIMIT 50')));

router.post('/announcements', async (req, res) => {
  const body = validate(z.object({
    title: z.string().min(2).max(160),
    body: z.string().optional().nullable(),
    level: z.enum(['info', 'warning', 'critical']).optional(),
    active_from: z.string().optional(),
    active_to: z.string().optional(),
  }), req.body);

  const id = uuid();
  await run(
    'INSERT INTO announcements (id, title, body, level, active_from, active_to, created_at) VALUES (?,?,?,?,?,?,?)',
    [id, body.title, body.body ?? null, body.level || 'info',
      body.active_from || nowIso(), body.active_to ?? null, nowIso()],
  );
  return created(res, await get('SELECT * FROM announcements WHERE id = ?', [id]));
});

router.delete('/announcements/:id', async (req, res) => {
  await run('DELETE FROM announcements WHERE id = ?', [req.params.id]);
  return ok(res, { ok: true });
});

// ------------------------------------------------------------ platform health
router.get('/health', async (req, res) => ok(res, {
  jobs: await all('SELECT job_key, status, started_at, finished_at, processed, error FROM job_runs ORDER BY started_at DESC LIMIT 40'),
  job_summary: await all(
    `SELECT job_key, COUNT(*) AS runs, COUNT(CASE WHEN status = 'error' THEN 1 END) AS errors,
            MAX(started_at) AS last_run FROM job_runs GROUP BY job_key ORDER BY last_run DESC`,
  ),
  notifications_24h: (await all(
    `SELECT channel, status, COUNT(*) AS n FROM notifications WHERE created_at >= ?
      GROUP BY channel, status`,
    [addDays(new Date(), -1).toISOString()],
  )).map((r) => ({ ...r, n: Number(r.n) })),
  webhook_failures: Number((await get("SELECT COUNT(*) AS n FROM webhook_deliveries WHERE status = 'failed'"))?.n || 0),
  available_jobs: Object.keys(JOB_REGISTRY),
}));

router.post('/jobs/:key/run', async (req, res) => {
  const fn = JOB_REGISTRY[req.params.key];
  if (!fn) throw notFound(`Job "${req.params.key}"`);

  const result = await fn();
  await audit(req, { entity: 'job', entityId: req.params.key, action: 'update', after: { result } });
  return ok(res, { job: req.params.key, result });
});

export { router as adminRouter };
