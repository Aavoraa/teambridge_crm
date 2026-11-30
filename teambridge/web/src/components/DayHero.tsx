import type { ReactNode } from 'react';
import { cx } from './ui';

/**
 * The top of the dashboard: today's date, the greeting and what is waiting.
 * Kept plain on purpose.
 */

export function DayHero({ greeting, name, summary, actions }: {
  greeting: string; name: string; summary: ReactNode; actions?: ReactNode;
}) {
  const now = new Date();

  return (
    <section className="day-hero relative overflow-hidden rounded-2xl border border-line bg-raised mb-6">
      <div className="flex flex-col gap-5 px-5 py-5 sm:px-7 sm:py-6 md:flex-row md:items-center">
        <div className="day-cal shrink-0 w-[78px] overflow-hidden rounded-xl border border-line text-center" aria-hidden>
          <div className="day-cal-top py-1 text-[10.5px] font-semibold uppercase tracking-[0.14em]">
            {now.toLocaleDateString([], { month: 'short' })}
          </div>
          <div className="pt-1.5 text-[30px] font-semibold leading-none tabular text-ink">{now.getDate()}</div>
          <div className="pb-2 pt-1 text-[11px] text-subtle">{now.toLocaleDateString([], { weekday: 'short' })}</div>
        </div>

        <div className="min-w-0 flex-1">
          <h1 className="text-[12px] font-semibold uppercase tracking-[0.12em] text-subtle">Dashboard</h1>
          <p className="mt-1 text-[24px] sm:text-[26px] font-semibold leading-tight tracking-[-0.02em] text-ink">
            {greeting}, {name}
          </p>
          <p className="mt-1.5 text-[14px] text-muted leading-relaxed max-w-[640px]">{summary}</p>
        </div>

        {actions && <div className="flex flex-wrap items-center gap-2.5 md:self-start">{actions}</div>}
      </div>
    </section>
  );
}

/**
 * One figure of the day. The icon carries a quiet tint of its own; the card
 * turns to its alert colour only when the figure needs attention.
 */
export function DayTile({ label, value, sub, icon, hue, alert, onClick }: {
  label: string; value: number; sub?: string; icon: ReactNode;
  hue: 'rose' | 'amber' | 'sky' | 'violet' | 'orange' | 'teal'; alert?: boolean; onClick?: () => void;
}) {
  return (
    <button type="button" onClick={onClick}
      className={cx('day-tile group relative flex items-start gap-3.5 rounded-xl border border-line bg-raised p-4 text-left',
        'transition-colors duration-150 cursor-pointer', `hue-${hue}`, alert && value > 0 && 'is-alert')}>
      <span className="day-tile-icon grid h-10 w-10 shrink-0 place-items-center rounded-lg">{icon}</span>
      <span className="min-w-0">
        <span className="block text-[13px] text-muted">{label}</span>
        <span className="day-tile-value block text-[24px] font-semibold tabular leading-tight text-ink">{value}</span>
        {sub && <span className="block truncate text-[12px] text-subtle">{sub}</span>}
      </span>
    </button>
  );
}
