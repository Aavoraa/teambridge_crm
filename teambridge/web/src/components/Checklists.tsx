import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Check, ClipboardList, LogIn, LogOut, Plus, Settings2, Trash2, UserX } from 'lucide-react';
import { api } from '../lib/api';
import { useAuth } from '../lib/auth';
import { date } from '../lib/format';
import {
  AvatarWithName, Badge, Button, Card, CardHeader, ConfirmDialog, Drawer, EmptyState, ErrorState, Field, Input, Modal,
  Select, Table, TableSkeleton, TD, TH, THead, TR, Tabs, useToast, cx,
} from './ui';

/**
 * People > Onboarding & exit (server: routes/checklists.routes.js).
 * Everyone sees the tasks given to them; HR and the owner start checklists,
 * reassign tasks and keep the templates; a manager follows their team's.
 */
const KIND_LABEL: Record<string, string> = { onboarding: 'Onboarding', exit: 'Exit' };
const OWNER_LABEL: Record<string, string> = { hr: 'HR', manager: 'Their manager', employee: 'The employee', finance: 'Finance', owner: 'Owner' };
const STATUS_TONE: Record<string, any> = { open: 'info', completed: 'positive', cancelled: 'neutral' };
const today = () => new Date().toISOString().slice(0, 10);
const HR_ROLES = ['owner', 'hr', 'super_admin'];

export function ChecklistsTab() {
  const { user } = useAuth();
  const isHr = HR_ROLES.includes(user?.role || '');
  const [kind, setKind] = useState('');
  const [status, setStatus] = useState('open');
  const [openId, setOpenId] = useState<string | null>(null);
  const [starting, setStarting] = useState<'' | 'onboarding' | 'exit'>('');
  const [templates, setTemplates] = useState(false);

  const mine = useQuery({ queryKey: ['checklists', 'my-tasks'], queryFn: () => api.get('/checklists/my-tasks').then((r) => r.data) });
  const list = useQuery({
    queryKey: ['checklists', 'list', kind, status],
    queryFn: () => api.get('/checklists', { kind, status }).then((r) => r.data),
  });

  return (
    <div className="space-y-4">
      {!!mine.data?.length && <MyTasks tasks={mine.data} />}

      <Card>
        <CardHeader title="Onboarding & exit"
          subtitle={isHr ? 'Every joiner and leaver, task by task' : 'Checklists you or your team are part of'}
          action={isHr && (
            <div className="flex flex-wrap gap-2">
              <Button size="sm" variant="ghost" icon={<Settings2 size={14} />} onClick={() => setTemplates(true)}>Templates</Button>
              <Button size="sm" icon={<LogOut size={14} />} onClick={() => setStarting('exit')}>Start exit</Button>
              <Button size="sm" variant="primary" icon={<LogIn size={14} />} onClick={() => setStarting('onboarding')}>Start onboarding</Button>
            </div>
          )} />
        <div className="flex flex-wrap gap-2 px-5 pb-3">
          <Select value={kind} onChange={(e) => setKind(e.target.value)} aria-label="Kind" className="w-40">
            <option value="">Onboarding and exit</option><option value="onboarding">Onboarding</option><option value="exit">Exit</option>
          </Select>
          <Select value={status} onChange={(e) => setStatus(e.target.value)} aria-label="Status" className="w-36">
            <option value="open">Open</option><option value="completed">Completed</option><option value="cancelled">Cancelled</option><option value="">All</option>
          </Select>
        </div>
        {list.isLoading ? <TableSkeleton rows={4} cols={5} /> : list.isError ? <ErrorState error={list.error} retry={list.refetch} /> : !list.data?.length ? (
          <EmptyState icon={<ClipboardList size={20} />} title="No checklists here"
            message={isHr ? 'Start onboarding for someone joining, or an exit for someone leaving.' : 'Nothing for you or your team right now.'} />
        ) : (
          <Table>
            <THead><tr><TH>Person</TH><TH>Checklist</TH><TH>Date</TH><TH>Progress</TH><TH>Status</TH></tr></THead>
            <tbody>
              {list.data.map((c: any) => (
                <TR key={c.id} onClick={() => setOpenId(c.id)}>
                  <TD><AvatarWithName name={c.user_name} url={c.avatar_url} sub={c.designation || undefined} size={28} /></TD>
                  <TD>{KIND_LABEL[c.kind]}</TD>
                  <TD><span className="text-[13px] text-muted">{c.kind === 'exit' ? 'Last day ' : 'Joins '}{date(c.start_date)}</span></TD>
                  <TD>
                    <div className="flex items-center gap-2">
                      <div className="h-1.5 w-24 overflow-hidden rounded-full bg-sunken">
                        <div className="h-full bg-[var(--brand)]" style={{ width: `${c.task_count ? (c.done_count / c.task_count) * 100 : 0}%` }} />
                      </div>
                      <span className="text-[12.5px] text-muted">{c.done_count}/{c.task_count}</span>
                      {c.status === 'open' && c.overdue_count > 0 && <Badge tone="negative">{c.overdue_count} overdue</Badge>}
                    </div>
                  </TD>
                  <TD><Badge tone={STATUS_TONE[c.status]}>{c.status[0].toUpperCase() + c.status.slice(1)}</Badge></TD>
                </TR>
              ))}
            </tbody>
          </Table>
        )}
      </Card>

      {openId && <ChecklistDrawer id={openId} onClose={() => setOpenId(null)} />}
      {starting && <StartModal kind={starting} onClose={() => setStarting('')} onStarted={(id) => { setStarting(''); setOpenId(id); }} />}
      {templates && <TemplatesModal onClose={() => setTemplates(false)} />}
    </div>
  );
}

function useTaskUpdate(checklistId: string) {
  const qc = useQueryClient();
  const toast = useToast();
  return useMutation({
    mutationFn: ({ taskId, patch }: { taskId: string; patch: any }) => api.patch(`/checklists/${checklistId}/tasks/${taskId}`, patch),
    onSuccess: (r: any) => {
      if (r.data?.checklist_status === 'completed') toast.success('All done. The checklist is complete.');
      qc.invalidateQueries({ queryKey: ['checklists'] });
    },
    onError: (e: any) => toast.error(e.message),
  });
}

function MyTasks({ tasks }: { tasks: any[] }) {
  const qc = useQueryClient();
  const toast = useToast();
  const done = useMutation({
    mutationFn: (t: any) => api.patch(`/checklists/${t.checklist_id}/tasks/${t.id}`, { done: true }),
    onSuccess: () => { toast.success('Marked done.'); qc.invalidateQueries({ queryKey: ['checklists'] }); },
    onError: (e: any) => toast.error(e.message),
  });
  const { user } = useAuth();
  return (
    <Card>
      <CardHeader title="Your tasks" subtitle="Onboarding and exit tasks given to you" />
      <ul className="divide-y divide-line">
        {tasks.map((t) => (
          <li key={t.id} className="flex items-center gap-3 px-5 py-3">
            <button type="button" aria-label={`Mark "${t.title}" done`} disabled={done.isPending}
              onClick={() => done.mutate(t)}
              className="grid h-5 w-5 shrink-0 place-items-center rounded border border-line-strong text-transparent hover:border-[var(--brand)] hover:text-[var(--brand)] cursor-pointer">
              <Check size={13} />
            </button>
            <div className="min-w-0 flex-1">
              <p className="text-[13.5px] text-ink">{t.title}</p>
              <p className="text-[12.5px] text-subtle">
                {t.for_user_id === user?.id ? `Your ${t.kind}` : `${KIND_LABEL[t.kind]} of ${t.for_user_name}`}
              </p>
            </div>
            <span className={cx('text-[12.5px] whitespace-nowrap', t.due_date < today() ? 'text-[var(--negative)] font-medium' : 'text-muted')}>
              {t.due_date < today() ? 'Overdue · ' : 'Due '}{date(t.due_date)}
            </span>
          </li>
        ))}
      </ul>
    </Card>
  );
}

function ChecklistDrawer({ id, onClose }: { id: string; onClose: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const { user } = useAuth();
  const [cancelling, setCancelling] = useState(false);
  const [disabling, setDisabling] = useState(false);
  const q = useQuery({ queryKey: ['checklists', 'one', id], queryFn: () => api.get(`/checklists/${id}`).then((r) => r.data) });
  const people = useQuery({ queryKey: ['users', 'directory'], queryFn: () => api.get('/users/directory').then((r) => r.data), enabled: !!q.data?.can_manage });
  const update = useTaskUpdate(id);
  const cancel = useMutation({
    mutationFn: () => api.post(`/checklists/${id}/cancel`, {}),
    onSuccess: () => { toast.success('Checklist cancelled.'); qc.invalidateQueries({ queryKey: ['checklists'] }); onClose(); },
    onError: (e: any) => toast.error(e.message),
  });
  const disable = useMutation({
    mutationFn: () => api.patch(`/users/${q.data.user_id}`, { status: 'disabled' }),
    onSuccess: () => { toast.success(`${q.data.user_name} can no longer sign in.`); setDisabling(false); qc.invalidateQueries({ queryKey: ['checklists'] }); },
    onError: (e: any) => toast.error(e.message),
  });

  const c = q.data;
  return (
    <Drawer open onClose={onClose} width="max-w-2xl"
      title={c ? `${KIND_LABEL[c.kind]}: ${c.user_name}` : 'Checklist'}
      subtitle={c && `${c.kind === 'exit' ? 'Last working day' : 'Joining'} ${date(c.start_date)}${c.reason ? ` · ${c.reason}` : ''}`}
      footer={c?.can_manage && c.status === 'open'
        ? <Button variant="ghost" icon={<Trash2 size={14} />} onClick={() => setCancelling(true)}>Cancel checklist</Button> : undefined}>
      {q.isLoading ? <TableSkeleton rows={6} cols={3} /> : q.isError ? <ErrorState error={q.error} retry={q.refetch} /> : (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center gap-2">
            <Badge tone={STATUS_TONE[c.status]}>{c.status[0].toUpperCase() + c.status.slice(1)}</Badge>
            <span className="text-[13px] text-muted">{c.done_count} of {c.task_count} done</span>
          </div>
          {c.can_disable_login && (
            <div className="flex flex-wrap items-center gap-3 rounded-lg border border-line bg-sunken p-3">
              <p className="flex-1 text-[13px] text-ink">The exit is complete. {c.user_name} can still sign in.</p>
              <Button size="sm" icon={<UserX size={14} />} onClick={() => setDisabling(true)}>Disable their login</Button>
            </div>
          )}
          <ul className="divide-y divide-line rounded-lg border border-line">
            {c.tasks.map((t: any) => {
              const mineToDo = t.assignee_id === user?.id || c.can_manage;
              const overdue = !t.done_at && t.due_date < today();
              return (
                <li key={t.id} className="flex items-start gap-3 px-4 py-3">
                  <button type="button" disabled={!mineToDo || c.status !== 'open' || update.isPending}
                    aria-label={t.done_at ? `Mark "${t.title}" not done` : `Mark "${t.title}" done`}
                    onClick={() => update.mutate({ taskId: t.id, patch: { done: !t.done_at } })}
                    className={cx('mt-0.5 grid h-5 w-5 shrink-0 place-items-center rounded border',
                      t.done_at ? 'border-[var(--brand)] bg-[var(--brand)] text-[var(--brand-contrast)]' : 'border-line-strong text-transparent',
                      mineToDo && c.status === 'open' ? 'cursor-pointer hover:border-[var(--brand)]' : 'cursor-not-allowed opacity-60')}>
                    <Check size={13} />
                  </button>
                  <div className="min-w-0 flex-1">
                    <p className={cx('text-[13.5px]', t.done_at ? 'text-subtle line-through' : 'text-ink')}>{t.title}</p>
                    <p className="text-[12.5px] text-subtle">
                      {t.done_at ? `Done by ${t.done_by_name || 'someone'} on ${date(t.done_at)}` : (
                        <span className={overdue ? 'text-[var(--negative)]' : undefined}>{overdue ? 'Overdue · ' : 'Due '}{date(t.due_date)}</span>
                      )}
                      {t.note ? ` · ${t.note}` : ''}
                    </p>
                  </div>
                  {c.can_manage && c.status === 'open' && !t.done_at ? (
                    <div className="flex shrink-0 gap-1.5">
                      <Select value={t.assignee_id || ''} aria-label={`Who does "${t.title}"`} className="w-40"
                        onChange={(e) => update.mutate({ taskId: t.id, patch: { assignee_id: e.target.value } })}>
                        {(people.data || []).some((p: any) => p.id === t.assignee_id) ? null : <option value={t.assignee_id || ''}>{t.assignee_name || '—'}</option>}
                        {(people.data || []).map((p: any) => <option key={p.id} value={p.id}>{p.name}</option>)}
                      </Select>
                      <Input type="date" defaultValue={t.due_date} aria-label={`Due date for "${t.title}"`} className="w-36"
                        onBlur={(e) => e.target.value && e.target.value !== t.due_date && update.mutate({ taskId: t.id, patch: { due_date: e.target.value } })} />
                    </div>
                  ) : (
                    <span className="shrink-0 text-[12.5px] text-muted">{t.assignee_name}</span>
                  )}
                </li>
              );
            })}
          </ul>
        </div>
      )}
      <ConfirmDialog open={cancelling} onClose={() => setCancelling(false)} danger loading={cancel.isPending} onConfirm={() => cancel.mutate()}
        confirmLabel="Cancel checklist" title="Cancel this checklist?" message="Open tasks are dropped and nobody is reminded about them any more. Done tasks stay on record." />
      <ConfirmDialog open={disabling} onClose={() => setDisabling(false)} danger loading={disable.isPending} onConfirm={() => disable.mutate()}
        confirmLabel="Disable login" title={`Disable ${c?.user_name}'s login?`}
        message="They can no longer sign in. Their history, payslips and records are kept, and HR can turn the login back on from Team." />
    </Drawer>
  );
}

function StartModal({ kind, onClose, onStarted }: { kind: 'onboarding' | 'exit'; onClose: () => void; onStarted: (id: string) => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [userId, setUserId] = useState('');
  const [startDate, setStartDate] = useState(today());
  const [reason, setReason] = useState('');
  const people = useQuery({ queryKey: ['users', 'directory', 'invited'], queryFn: () => api.get('/users/directory', { include_invited: 1 }).then((r) => r.data) });
  const start = useMutation({
    mutationFn: () => api.post('/checklists', { user_id: userId, kind, start_date: startDate, reason: kind === 'exit' ? reason || null : null }),
    onSuccess: (r: any) => { toast.success('Checklist started. Everyone with a task has been told.'); qc.invalidateQueries({ queryKey: ['checklists'] }); onStarted(r.data.id); },
    onError: (e: any) => toast.error(e.message),
  });
  return (
    <Modal open onClose={onClose} title={kind === 'exit' ? 'Start an exit' : 'Start onboarding'}
      subtitle="Tasks from the template go to HR, the manager, the person and Finance, with due dates counted from the date below"
      footer={<><Button onClick={onClose}>Cancel</Button><Button variant="primary" loading={start.isPending} disabled={!userId || !startDate} onClick={() => start.mutate()}>Start</Button></>}>
      <div className="space-y-4">
        <Field label="Person" required>
          <Select value={userId} onChange={(e) => {
            setUserId(e.target.value);
            const p = (people.data || []).find((x: any) => x.id === e.target.value);
            if (kind === 'onboarding' && p?.date_of_joining) setStartDate(String(p.date_of_joining).slice(0, 10));
          }}>
            <option value="">Choose…</option>
            {(people.data || []).map((p: any) => <option key={p.id} value={p.id}>{p.name}{p.status === 'invited' ? ' (invited)' : ''}{p.designation ? ` · ${p.designation}` : ''}</option>)}
          </Select>
        </Field>
        <Field label={kind === 'exit' ? 'Last working day' : 'Joining date'} required>
          <Input type="date" value={startDate} onChange={(e) => setStartDate(e.target.value)} className="w-48" />
        </Field>
        {kind === 'exit' && (
          <Field label="Reason" hint="Optional, e.g. Resigned, Contract ended">
            <Input value={reason} maxLength={200} onChange={(e) => setReason(e.target.value)} />
          </Field>
        )}
      </div>
    </Modal>
  );
}

function TemplatesModal({ onClose }: { onClose: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [kind, setKind] = useState<'onboarding' | 'exit'>('onboarding');
  const q = useQuery({ queryKey: ['checklists', 'templates'], queryFn: () => api.get('/checklists/templates').then((r) => r.data) });
  const [draft, setDraft] = useState<Record<string, any[]>>({});
  const items = draft[kind] || q.data?.[kind] || [];
  const set = (next: any[]) => setDraft({ ...draft, [kind]: next });
  const save = useMutation({
    mutationFn: () => api.put(`/checklists/templates/${kind}`, {
      items: items.filter((i: any) => String(i.title).trim()).map((i: any) => ({
        title: String(i.title).trim(), owner: i.owner, offset_days: Number(i.offset_days) || 0, description: i.description || null,
      })),
    }),
    onSuccess: () => { toast.success(`${KIND_LABEL[kind]} template saved. New checklists use it.`); setDraft({ ...draft, [kind]: undefined as any }); qc.invalidateQueries({ queryKey: ['checklists', 'templates'] }); },
    onError: (e: any) => toast.error(e.message),
  });
  return (
    <Modal open onClose={onClose} size="lg" title="Checklist templates"
      subtitle="What every new onboarding or exit starts with. Checklists already running keep their own tasks."
      footer={<><Button onClick={onClose}>Close</Button><Button variant="primary" loading={save.isPending} disabled={!draft[kind]} onClick={() => save.mutate()}>Save {KIND_LABEL[kind].toLowerCase()} template</Button></>}>
      <Tabs active={kind} onChange={(k) => setKind(k as any)} tabs={[{ id: 'onboarding', label: 'Onboarding' }, { id: 'exit', label: 'Exit' }]} />
      {q.isLoading ? <TableSkeleton rows={6} cols={3} /> : (
        <div className="mt-3 space-y-2">
          <div className="grid grid-cols-[1fr_150px_110px_36px] gap-2 text-[12px] text-subtle">
            <span>Task</span><span>Who</span><span>{kind === 'exit' ? 'Days from last day' : 'Days from joining'}</span><span />
          </div>
          {items.map((i: any, idx: number) => (
            <div key={idx} className="grid grid-cols-[1fr_150px_110px_36px] items-center gap-2">
              <Input value={i.title} maxLength={160} aria-label="Task" onChange={(e) => set(items.map((x: any, j: number) => (j === idx ? { ...x, title: e.target.value } : x)))} />
              <Select value={i.owner} aria-label="Who does it" onChange={(e) => set(items.map((x: any, j: number) => (j === idx ? { ...x, owner: e.target.value } : x)))}>
                {Object.entries(OWNER_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
              </Select>
              <Input type="number" min={-180} max={365} value={i.offset_days} aria-label="Days" onChange={(e) => set(items.map((x: any, j: number) => (j === idx ? { ...x, offset_days: e.target.value } : x)))} />
              <Button variant="ghost" aria-label="Remove" icon={<Trash2 size={14} />} onClick={() => set(items.filter((_: any, j: number) => j !== idx))} />
            </div>
          ))}
          <Button size="sm" icon={<Plus size={14} />} onClick={() => set([...items, { title: '', owner: 'hr', offset_days: 0 }])}>Add task</Button>
          <p className="text-[12px] text-subtle">Negative days are before the date, e.g. -7 is a week before joining.</p>
        </div>
      )}
    </Modal>
  );
}
