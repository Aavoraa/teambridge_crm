import { useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AlertTriangle, ArrowLeft, Banknote, CheckCircle2, Download, FileText, Pencil, Plus, RefreshCw, Trash2, Wallet,
} from 'lucide-react';
import { api } from '../lib/api';
import { useAuth } from '../lib/auth';
import { date, money } from '../lib/format';
import {
  AvatarWithName, Badge, Button, Card, CardHeader, ConfirmDialog, EmptyState, ErrorState, Field, Input, Modal,
  PageHeader, Select, Stat, Table, TableSkeleton, TD, TH, THead, TR, Tabs, useToast, cx,
} from '../components/ui';

/**
 * Payroll: salaries, monthly pay runs and payslips (server: routes/payroll.routes.js).
 * Everyone sees their own published payslips. HR prepares pay runs and keeps
 * salaries; Finance sees runs, exports the bank sheet and marks a run paid.
 */
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const monthName = (ym: string) => `${MONTHS[Number(ym.slice(5, 7)) - 1]} ${ym.slice(0, 4)}`;
const STATUS: Record<string, { label: string; tone: any }> = {
  draft: { label: 'Draft', tone: 'warning' },
  finalized: { label: 'Finalized', tone: 'info' },
  paid: { label: 'Paid', tone: 'positive' },
};
/** Rupees typed by a person -> minor units for the API. */
const toMinor = (v: string | number) => Math.round((Number(v) || 0) * 100);
const fromMinor = (m?: number | null) => (m == null ? '' : String((m || 0) / 100));
const thisMonth = () => new Date().toISOString().slice(0, 7);

const openPdf = (id: string, name: string, month: string) =>
  api.download(`/payroll/payslips/${id}/pdf`, `Payslip ${monthName(month)} - ${name}.pdf`, { download: 1 });

export default function Payroll() {
  const { can } = useAuth();
  const canView = can('payroll', 'view');
  const [params, setParams] = useSearchParams();
  const tabs = [
    ...(canView ? [{ id: 'runs', label: 'Pay runs' }, { id: 'salaries', label: 'Salaries' }] : []),
    { id: 'mine', label: 'My payslips' },
  ];
  const tab = tabs.some((t) => t.id === params.get('tab')) ? params.get('tab')! : tabs[0].id;
  const setTab = (id: string) => { const next = new URLSearchParams(params); next.set('tab', id); next.delete('run'); setParams(next, { replace: true }); };

  return (
    <>
      <PageHeader title="Payroll"
        subtitle={canView ? 'Salaries, monthly pay runs and payslips. Pay follows the attendance register.' : 'Your payslips'}
        tabs={tabs.length > 1 ? <Tabs active={tab} onChange={setTab} tabs={tabs} /> : undefined} />
      {tab === 'mine' && <MyPayslips />}
      {tab === 'runs' && canView && <PayRuns />}
      {tab === 'salaries' && canView && <Salaries />}
    </>
  );
}

/* ============================================================ MY PAYSLIPS */
function MyPayslips() {
  const toast = useToast();
  const { user } = useAuth();
  const q = useQuery({ queryKey: ['payroll', 'mine'], queryFn: () => api.get('/payroll/my-payslips').then((r) => r.data) });
  if (q.isLoading) return <TableSkeleton rows={4} cols={4} />;
  if (q.isError) return <ErrorState error={q.error} retry={q.refetch} />;
  if (!q.data?.length) {
    return <Card><EmptyState icon={<FileText size={20} />} title="No payslips yet" message="Your payslip appears here once HR publishes the month's payroll." /></Card>;
  }
  return (
    <Card>
      <Table>
        <THead><tr><TH>Month</TH><TH align="right">Gross</TH><TH align="right">Deductions</TH><TH align="right">Net pay</TH><TH>Status</TH><TH width="130px" /></tr></THead>
        <tbody>
          {q.data.map((s: any) => (
            <TR key={s.id}>
              <TD><span className="font-medium text-ink">{monthName(s.month)}</span></TD>
              <TD align="right">{money(s.gross_minor)}</TD>
              <TD align="right">{money(s.deductions_minor)}</TD>
              <TD align="right"><span className="font-semibold text-ink">{money(s.net_minor)}</span></TD>
              <TD>{s.run_status === 'paid' ? <Badge tone="positive">Paid {s.paid_on ? date(s.paid_on) : ''}</Badge> : <Badge tone="info">Published</Badge>}</TD>
              <TD align="right">
                <Button size="sm" icon={<Download size={14} />}
                  onClick={() => openPdf(s.id, user?.name || 'payslip', s.month).catch((e) => toast.error(e.message))}>Payslip</Button>
              </TD>
            </TR>
          ))}
        </tbody>
      </Table>
    </Card>
  );
}

/* =============================================================== PAY RUNS */
function PayRuns() {
  const qc = useQueryClient();
  const toast = useToast();
  const { can } = useAuth();
  const [params, setParams] = useSearchParams();
  const openRun = params.get('run');
  const [month, setMonth] = useState(() => {
    const d = new Date(); d.setUTCDate(1); d.setUTCMonth(d.getUTCMonth() - 1); return d.toISOString().slice(0, 7);
  });
  const runs = useQuery({ queryKey: ['payroll', 'runs'], queryFn: () => api.get('/payroll/runs').then((r) => r.data) });
  const setRun = (id: string | null) => {
    const next = new URLSearchParams(params); if (id) next.set('run', id); else next.delete('run'); setParams(next, { replace: true });
  };
  const create = useMutation({
    mutationFn: () => api.post('/payroll/runs', { month }),
    onSuccess: (r: any) => { toast.success(`Pay run for ${monthName(month)} calculated.`); qc.invalidateQueries({ queryKey: ['payroll'] }); setRun(r.data.id); },
    onError: (e: any) => toast.error(e.message),
  });

  if (openRun) return <RunDetail id={openRun} onBack={() => setRun(null)} />;
  if (runs.isLoading) return <TableSkeleton rows={4} cols={5} />;
  if (runs.isError) return <ErrorState error={runs.error} retry={runs.refetch} />;

  return (
    <div className="space-y-4">
      {can('payroll', 'create') && (
        <Card className="p-4">
          <div className="flex flex-wrap items-end gap-3">
            <Field label="Month" className="w-48">
              <Input type="month" value={month} max={thisMonth()} onChange={(e) => setMonth(e.target.value)} />
            </Field>
            <Button variant="primary" icon={<Wallet size={15} />} loading={create.isPending} disabled={!month}
              onClick={() => create.mutate()}>Run payroll</Button>
            <p className="text-[12.5px] text-subtle basis-full sm:basis-auto sm:flex-1">
              Calculates everyone with a salary from that month's attendance register. It stays a draft until you finalize it.
            </p>
          </div>
        </Card>
      )}
      <Card>
        {!runs.data?.length ? (
          <EmptyState icon={<Wallet size={20} />} title="No pay runs yet" message="Set salaries first, then run payroll for a month." />
        ) : (
          <Table>
            <THead><tr><TH>Month</TH><TH>Status</TH><TH align="right">Employees</TH><TH align="right">Gross</TH><TH align="right">Net pay</TH><TH width="90px" /></tr></THead>
            <tbody>
              {runs.data.map((r: any) => (
                <TR key={r.id} onClick={() => setRun(r.id)}>
                  <TD><span className="font-medium text-ink">{monthName(r.month)}</span></TD>
                  <TD><Badge tone={STATUS[r.status]?.tone}>{STATUS[r.status]?.label}{r.status === 'paid' && r.paid_on ? ` ${date(r.paid_on)}` : ''}</Badge></TD>
                  <TD align="right">{r.totals.employees}</TD>
                  <TD align="right">{money(r.totals.gross_minor)}</TD>
                  <TD align="right"><span className="font-semibold text-ink">{money(r.totals.net_minor)}</span></TD>
                  <TD align="right"><Button size="sm" variant="ghost">Open</Button></TD>
                </TR>
              ))}
            </tbody>
          </Table>
        )}
      </Card>
    </div>
  );
}

function RunDetail({ id, onBack }: { id: string; onBack: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const { can } = useAuth();
  const [adjusting, setAdjusting] = useState<any>(null);
  const [confirm, setConfirm] = useState<'' | 'finalize' | 'delete' | 'reopen'>('');
  const [paidOpen, setPaidOpen] = useState(false);
  const [paidOn, setPaidOn] = useState(() => new Date().toISOString().slice(0, 10));
  const q = useQuery({ queryKey: ['payroll', 'run', id], queryFn: () => api.get(`/payroll/runs/${id}`).then((r) => r.data) });

  const act = useMutation({
    mutationFn: ({ path, body, method = 'post' }: { path: string; body?: any; method?: 'post' | 'del' }) =>
      (method === 'del' ? api.del(`/payroll/runs/${id}`) : api.post(`/payroll/runs/${id}/${path}`, body || {})),
    onSuccess: (_r, v) => {
      const msg: Record<string, string> = {
        recalculate: 'Recalculated from the latest salaries and attendance.',
        finalize: 'Finalized. Everyone on this run can now see their payslip.',
        reopen: 'Reopened as a draft.',
        paid: 'Marked as paid.',
        delete: 'Draft deleted.',
      };
      toast.success(msg[v.path] || 'Done.');
      setConfirm(''); setPaidOpen(false);
      qc.invalidateQueries({ queryKey: ['payroll'] });
      if (v.method === 'del') onBack();
    },
    onError: (e: any) => { toast.error(e.message); setConfirm(''); },
  });

  if (q.isLoading) return <TableSkeleton rows={6} cols={6} />;
  if (q.isError) return <ErrorState error={q.error} retry={q.refetch} />;
  const r = q.data;
  const draft = r.status === 'draft';
  const warnings = r.payslips.filter((s: any) => s.warnings.length).length;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <Button variant="ghost" icon={<ArrowLeft size={15} />} onClick={onBack}>All pay runs</Button>
        <h2 className="text-[18px] font-semibold text-ink">{monthName(r.month)}</h2>
        <Badge tone={STATUS[r.status]?.tone}>{STATUS[r.status]?.label}{r.status === 'paid' && r.paid_on ? ` ${date(r.paid_on)}` : ''}</Badge>
        <div className="ml-auto flex flex-wrap gap-2">
          {can('payroll', 'export') && (
            <Button icon={<Download size={14} />} onClick={() => api.download(`/payroll/runs/${id}/export`, `payroll-${r.month}.csv`).catch((e) => toast.error(e.message))}>
              Bank sheet
            </Button>
          )}
          {draft && can('payroll', 'edit') && <Button icon={<RefreshCw size={14} />} loading={act.isPending && act.variables?.path === 'recalculate'} onClick={() => act.mutate({ path: 'recalculate' })}>Recalculate</Button>}
          {draft && can('payroll', 'delete') && <Button variant="ghost" icon={<Trash2 size={14} />} onClick={() => setConfirm('delete')}>Delete draft</Button>}
          {draft && can('payroll', 'edit') && can('payroll', 'approve') && (
            <Button variant="primary" icon={<CheckCircle2 size={15} />} onClick={() => setConfirm('finalize')}>Finalize &amp; publish</Button>
          )}
          {r.status === 'finalized' && can('payroll', 'edit') && <Button onClick={() => setConfirm('reopen')}>Reopen</Button>}
          {r.status === 'finalized' && can('payroll', 'approve') && (
            <Button variant="primary" icon={<Banknote size={15} />} onClick={() => setPaidOpen(true)}>Mark paid</Button>
          )}
        </div>
      </div>

      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Stat label="Employees" value={r.totals.employees} sub={`${r.working_days} working days`} />
        <Stat label="Gross" value={money(r.totals.gross_minor)} />
        <Stat label="Deductions" value={money(r.totals.deductions_minor)} />
        <Stat label="Net pay" value={money(r.totals.net_minor)} />
      </div>

      {draft && warnings > 0 && (
        <p className="flex items-start gap-2 rounded-lg bg-[color-mix(in_srgb,var(--warning)_12%,transparent)] px-4 py-3 text-[13px] text-ink">
          <AlertTriangle size={16} className="mt-0.5 shrink-0 text-[var(--warning)]" />
          {warnings} payslip{warnings > 1 ? 's have' : ' has'} something to check (marked below). Settle pending attendance in HR, then Recalculate.
        </p>
      )}

      <Card>
        <Table>
          <THead>
            <tr><TH>Employee</TH><TH align="right">Paid days</TH><TH align="right">Loss of pay</TH><TH align="right">Gross</TH><TH align="right">Deductions</TH><TH align="right">Net pay</TH><TH width="170px" /></tr>
          </THead>
          <tbody>
            {r.payslips.map((s: any) => (
              <TR key={s.id}>
                <TD>
                  <AvatarWithName name={s.employee.name} sub={[s.employee.employee_code, s.employee.designation].filter(Boolean).join(' · ')} size={28} />
                  {s.warnings.map((w: string) => (
                    <p key={w} className="mt-1 flex items-center gap-1 text-[12px] text-[var(--warning)]"><AlertTriangle size={12} />{w}</p>
                  ))}
                  {s.adjustments.length > 0 && (
                    <p className="mt-1 text-[12px] text-subtle">{s.adjustments.map((a: any) => `${a.kind === 'earning' ? '+' : '−'} ${a.name} ${money(a.amount_minor)}`).join(' · ')}</p>
                  )}
                </TD>
                <TD align="right">{s.days.paid_days} / {s.days.working_days}</TD>
                <TD align="right">{s.days.lop_days ? s.days.lop_days : <span className="text-subtle">—</span>}</TD>
                <TD align="right">{money(s.gross_minor)}</TD>
                <TD align="right">{money(s.deductions_minor)}</TD>
                <TD align="right"><span className={cx('font-semibold', s.net_minor < 0 ? 'text-[var(--negative)]' : 'text-ink')}>{money(s.net_minor)}</span></TD>
                <TD align="right">
                  <div className="flex justify-end gap-1">
                    {draft && can('payroll', 'edit') && <Button size="sm" variant="ghost" icon={<Pencil size={13} />} onClick={() => setAdjusting(s)}>Adjust</Button>}
                    <Button size="sm" variant="ghost" icon={<FileText size={13} />}
                      onClick={() => openPdf(s.id, s.employee.name, r.month).catch((e) => toast.error(e.message))}>Payslip</Button>
                  </div>
                </TD>
              </TR>
            ))}
          </tbody>
        </Table>
      </Card>

      {adjusting && <AdjustModal slip={adjusting} onClose={() => setAdjusting(null)} />}
      <ConfirmDialog open={confirm === 'finalize'} onClose={() => setConfirm('')} loading={act.isPending}
        onConfirm={() => act.mutate({ path: 'finalize' })} confirmLabel="Finalize & publish"
        title={`Finalize ${monthName(r.month)}?`}
        message={`The run is locked and ${r.totals.employees} people can see and download their payslips. You can reopen it until it is marked paid.`} />
      <ConfirmDialog open={confirm === 'reopen'} onClose={() => setConfirm('')} loading={act.isPending}
        onConfirm={() => act.mutate({ path: 'reopen' })} confirmLabel="Reopen"
        title="Reopen as a draft?" message="Payslips are hidden from employees again until you finalize." />
      <ConfirmDialog open={confirm === 'delete'} onClose={() => setConfirm('')} loading={act.isPending} danger
        onConfirm={() => act.mutate({ path: 'delete', method: 'del' })} confirmLabel="Delete draft"
        title={`Delete the ${monthName(r.month)} draft?`} message="Its payslips and adjustments are removed. Salaries are not touched." />
      <Modal open={paidOpen} onClose={() => setPaidOpen(false)} title="Mark as paid" size="sm"
        footer={<><Button onClick={() => setPaidOpen(false)}>Cancel</Button>
          <Button variant="primary" loading={act.isPending} onClick={() => act.mutate({ path: 'paid', body: { paid_on: paidOn } })}>Mark paid</Button></>}>
        <Field label="Paid on" hint="The date salaries reached the bank. A paid run cannot be reopened.">
          <Input type="date" value={paidOn} onChange={(e) => setPaidOn(e.target.value)} />
        </Field>
      </Modal>
    </div>
  );
}

function AdjustModal({ slip, onClose }: { slip: any; onClose: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [rows, setRows] = useState<any[]>(slip.adjustments.map((a: any) => ({ ...a, amount: fromMinor(a.amount_minor) })));
  const [note, setNote] = useState(slip.note || '');
  const save = useMutation({
    mutationFn: () => api.patch(`/payroll/payslips/${slip.id}`, {
      adjustments: rows.filter((a) => a.name.trim() && Number(a.amount) > 0)
        .map((a) => ({ name: a.name.trim(), kind: a.kind, amount_minor: toMinor(a.amount) })),
      note: note.trim() || null,
    }),
    onSuccess: () => { toast.success('Payslip updated.'); qc.invalidateQueries({ queryKey: ['payroll'] }); onClose(); },
    onError: (e: any) => toast.error(e.message),
  });
  return (
    <Modal open onClose={onClose} title={`Adjust ${slip.employee.name}'s pay`} subtitle="One-offs for this month only: a bonus, arrears, an advance being recovered"
      footer={<><Button onClick={onClose}>Cancel</Button><Button variant="primary" loading={save.isPending} onClick={() => save.mutate()}>Save</Button></>}>
      <div className="space-y-3">
        {rows.map((a, i) => (
          <div key={i} className="grid grid-cols-[1fr_130px_120px_36px] items-end gap-2">
            <Field label={i === 0 ? 'What' : undefined}><Input value={a.name} maxLength={60} placeholder="Festival bonus" onChange={(e) => setRows(rows.map((x, j) => (j === i ? { ...x, name: e.target.value } : x)))} /></Field>
            <Field label={i === 0 ? 'Type' : undefined}>
              <Select value={a.kind} onChange={(e) => setRows(rows.map((x, j) => (j === i ? { ...x, kind: e.target.value } : x)))}>
                <option value="earning">Add to pay</option><option value="deduction">Deduct</option>
              </Select>
            </Field>
            <Field label={i === 0 ? 'Amount (Rs.)' : undefined}><Input type="number" min={0} step="0.01" value={a.amount} onChange={(e) => setRows(rows.map((x, j) => (j === i ? { ...x, amount: e.target.value } : x)))} /></Field>
            <Button variant="ghost" aria-label="Remove" icon={<Trash2 size={14} />} onClick={() => setRows(rows.filter((_, j) => j !== i))} />
          </div>
        ))}
        <Button size="sm" icon={<Plus size={14} />} onClick={() => setRows([...rows, { name: '', kind: 'earning', amount: '' }])}>Add a line</Button>
        <Field label="Note on the payslip"><Input value={note} maxLength={500} onChange={(e) => setNote(e.target.value)} placeholder="Optional" /></Field>
      </div>
    </Modal>
  );
}

/* =============================================================== SALARIES */
function Salaries() {
  const { can } = useAuth();
  const [editing, setEditing] = useState<any>(null);
  const q = useQuery({ queryKey: ['payroll', 'salaries'], queryFn: () => api.get('/payroll/salaries').then((r) => r.data) });
  if (q.isLoading) return <TableSkeleton rows={6} cols={4} />;
  if (q.isError) return <ErrorState error={q.error} retry={q.refetch} />;
  const missing = q.data.filter((r: any) => !r.has_salary && r.status !== 'disabled').length;
  return (
    <Card>
      <CardHeader title="Salaries" subtitle={missing ? `${missing} ${missing === 1 ? 'person has' : 'people have'} no salary yet and will not be on a pay run.` : 'Monthly salary of everyone on the team'} />
      <Table>
        <THead><tr><TH>Employee</TH><TH align="right">Monthly gross</TH><TH>Deductions</TH><TH>Bank</TH><TH width="100px" /></tr></THead>
        <tbody>
          {q.data.map((u: any) => (
            <TR key={u.id}>
              <TD>
                <AvatarWithName name={u.name} url={u.avatar_url} sub={[u.employee_code, u.designation].filter(Boolean).join(' · ') || undefined} size={28} />
                {u.status === 'disabled' && <Badge tone="neutral">Disabled</Badge>}
              </TD>
              <TD align="right">{u.has_salary ? <span className="font-medium text-ink">{money(u.monthly_gross_minor)}</span> : <Badge tone="warning">Not set</Badge>}</TD>
              <TD><span className="text-[13px] text-muted">{u.components?.deductions?.map((d: any) => d.name).join(', ') || '—'}</span></TD>
              <TD><span className="text-[13px] text-muted">{u.bank_account ? `${u.bank_name || 'Bank'} ·· ${String(u.bank_account).slice(-4)}` : '—'}</span></TD>
              <TD align="right">{can('payroll', 'edit') && <Button size="sm" variant="ghost" icon={<Pencil size={13} />} onClick={() => setEditing(u)}>{u.has_salary ? 'Edit' : 'Set'}</Button>}</TD>
            </TR>
          ))}
        </tbody>
      </Table>
      {editing && <SalaryModal person={editing} onClose={() => setEditing(null)} />}
    </Card>
  );
}

function SalaryModal({ person, onClose }: { person: any; onClose: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const c = person.components || { basic_minor: 0, allowances: [{ name: 'HRA', amount_minor: 0 }], deductions: [{ name: 'Professional tax', kind: 'fixed', value: 20000 }] };
  const [basic, setBasic] = useState(fromMinor(c.basic_minor));
  const [allowances, setAllowances] = useState<any[]>(c.allowances.map((a: any) => ({ name: a.name, amount: fromMinor(a.amount_minor) })));
  const [deductions, setDeductions] = useState<any[]>(c.deductions.map((d: any) => ({ name: d.name, kind: d.kind, value: d.kind === 'fixed' ? fromMinor(d.value) : String(d.value) })));
  const [info, setInfo] = useState({
    employee_code: person.employee_code || '', pan: person.pan || '', uan: person.uan || '',
    bank_name: person.bank_name || '', bank_account: person.bank_account || '', bank_ifsc: person.bank_ifsc || '',
  });
  const [removing, setRemoving] = useState(false);
  const gross = toMinor(basic) + allowances.reduce((s, a) => s + toMinor(a.amount), 0);

  const save = useMutation({
    mutationFn: () => api.put(`/payroll/salaries/${person.id}`, {
      basic_minor: toMinor(basic),
      allowances: allowances.filter((a) => a.name.trim()).map((a) => ({ name: a.name.trim(), amount_minor: toMinor(a.amount) })),
      deductions: deductions.filter((d) => d.name.trim()).map((d) => ({
        name: d.name.trim(), kind: d.kind, value: d.kind === 'fixed' ? toMinor(d.value) : Number(d.value) || 0,
      })),
      ...Object.fromEntries(Object.entries(info).map(([k, v]) => [k, String(v).trim() || null])),
    }),
    onSuccess: () => { toast.success(`${person.name}'s salary saved.`); qc.invalidateQueries({ queryKey: ['payroll'] }); onClose(); },
    onError: (e: any) => toast.error(e.message),
  });
  const remove = useMutation({
    mutationFn: () => api.del(`/payroll/salaries/${person.id}`),
    onSuccess: () => { toast.success('Salary removed.'); qc.invalidateQueries({ queryKey: ['payroll'] }); onClose(); },
    onError: (e: any) => toast.error(e.message),
  });

  return (
    <Modal open onClose={onClose} size="lg" title={`${person.name}'s salary`} subtitle="Monthly amounts. Pay is pro-rated to the days worked each month."
      footer={<>
        {person.has_salary && <Button variant="ghost" className="mr-auto" icon={<Trash2 size={14} />} onClick={() => setRemoving(true)}>Remove salary</Button>}
        <Button onClick={onClose}>Cancel</Button>
        <Button variant="primary" loading={save.isPending} disabled={toMinor(basic) <= 0} onClick={() => save.mutate()}>Save salary</Button>
      </>}>
      <div className="space-y-5">
        <div>
          <p className="label-cap mb-2">Earnings (per month)</p>
          <div className="space-y-2">
            <div className="grid grid-cols-[1fr_160px_36px] items-end gap-2">
              <Field label="Component"><Input value="Basic" disabled /></Field>
              <Field label="Amount (Rs.)"><Input type="number" min={0} step="0.01" value={basic} onChange={(e) => setBasic(e.target.value)} /></Field>
              <span />
            </div>
            {allowances.map((a, i) => (
              <div key={i} className="grid grid-cols-[1fr_160px_36px] items-end gap-2">
                <Input value={a.name} maxLength={60} placeholder="HRA" aria-label="Allowance name" onChange={(e) => setAllowances(allowances.map((x, j) => (j === i ? { ...x, name: e.target.value } : x)))} />
                <Input type="number" min={0} step="0.01" value={a.amount} aria-label={`${a.name || 'Allowance'} amount`} onChange={(e) => setAllowances(allowances.map((x, j) => (j === i ? { ...x, amount: e.target.value } : x)))} />
                <Button variant="ghost" aria-label="Remove" icon={<Trash2 size={14} />} onClick={() => setAllowances(allowances.filter((_, j) => j !== i))} />
              </div>
            ))}
            <div className="flex items-center justify-between">
              <Button size="sm" icon={<Plus size={14} />} onClick={() => setAllowances([...allowances, { name: '', amount: '' }])}>Add allowance</Button>
              <span className="text-[13px] text-muted">Monthly gross <span className="font-semibold text-ink">{money(gross)}</span></span>
            </div>
          </div>
        </div>

        <div>
          <p className="label-cap mb-2">Deductions (per month)</p>
          <div className="space-y-2">
            {deductions.map((d, i) => (
              <div key={i} className="grid grid-cols-[1fr_150px_120px_36px] items-end gap-2">
                <Input value={d.name} maxLength={60} placeholder="PF" aria-label="Deduction name" onChange={(e) => setDeductions(deductions.map((x, j) => (j === i ? { ...x, name: e.target.value } : x)))} />
                <Select value={d.kind} aria-label="How it is worked out" onChange={(e) => setDeductions(deductions.map((x, j) => (j === i ? { ...x, kind: e.target.value } : x)))}>
                  <option value="fixed">Fixed (Rs.)</option><option value="percent_of_basic">% of Basic</option>
                </Select>
                <Input type="number" min={0} step={d.kind === 'fixed' ? '0.01' : '0.1'} max={d.kind === 'fixed' ? undefined : 100} value={d.value}
                  aria-label={`${d.name || 'Deduction'} value`} onChange={(e) => setDeductions(deductions.map((x, j) => (j === i ? { ...x, value: e.target.value } : x)))} />
                <Button variant="ghost" aria-label="Remove" icon={<Trash2 size={14} />} onClick={() => setDeductions(deductions.filter((_, j) => j !== i))} />
              </div>
            ))}
            <Button size="sm" icon={<Plus size={14} />} onClick={() => setDeductions([...deductions, { name: '', kind: 'fixed', value: '' }])}>Add deduction</Button>
            <p className="text-[12px] text-subtle">For example PF at 12% of Basic, professional tax as a fixed amount, TDS as the monthly amount. Tax is not worked out automatically.</p>
          </div>
        </div>

        <div>
          <p className="label-cap mb-2">On the payslip</p>
          <div className="grid gap-3 sm:grid-cols-3">
            <Field label="Employee code"><Input value={info.employee_code} maxLength={30} onChange={(e) => setInfo({ ...info, employee_code: e.target.value })} /></Field>
            <Field label="PAN"><Input value={info.pan} maxLength={10} className="uppercase" onChange={(e) => setInfo({ ...info, pan: e.target.value })} /></Field>
            <Field label="UAN (PF)"><Input value={info.uan} maxLength={12} inputMode="numeric" onChange={(e) => setInfo({ ...info, uan: e.target.value })} /></Field>
            <Field label="Bank"><Input value={info.bank_name} maxLength={80} onChange={(e) => setInfo({ ...info, bank_name: e.target.value })} /></Field>
            <Field label="Account number" hint="Payslips show only the last 4 digits"><Input value={info.bank_account} maxLength={20} inputMode="numeric" onChange={(e) => setInfo({ ...info, bank_account: e.target.value })} /></Field>
            <Field label="IFSC"><Input value={info.bank_ifsc} maxLength={11} className="uppercase" onChange={(e) => setInfo({ ...info, bank_ifsc: e.target.value })} /></Field>
          </div>
        </div>
      </div>
      <ConfirmDialog open={removing} onClose={() => setRemoving(false)} danger loading={remove.isPending} onConfirm={() => remove.mutate()}
        confirmLabel="Remove salary" title={`Remove ${person.name}'s salary?`}
        message="They will not be on future pay runs. Payslips already published are kept." />
    </Modal>
  );
}
