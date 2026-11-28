import { useEffect, useState } from 'react';
import { api } from '../api';
import { CATEGORY_LIST, PIKMIN_CATEGORIES, formatMoney } from '../types';
import type { MonthlyInsightsResponse, SavingsSuggestion } from '../types';
import { CaptainPortrait, PikminSproutIcon } from './PikminIcons';

interface TrendsAdvisorViewProps {
  activeMonth: string;
  onChangeMonth: (month: string) => void;
}

function formatMonthLong(monthStr: string): string {
  const [y, m] = monthStr.split('-').map(Number);
  return new Date(y, m - 1, 1).toLocaleDateString('en-US', {
    month: 'long',
    year: 'numeric',
  });
}

function priorityStyle(priority: SavingsSuggestion['priority']) {
  if (priority === 'high') {
    return {
      badge: 'High-Impact Save',
      color: '#ffd479',
      bg: 'rgba(247, 179, 77, 0.18)',
      border: 'rgba(247, 179, 77, 0.36)',
    };
  }
  if (priority === 'good') {
    return {
      badge: 'Ration Bonus',
      color: '#7ce063',
      bg: 'rgba(124, 224, 99, 0.16)',
      border: 'rgba(124, 224, 99, 0.34)',
    };
  }
  return {
    badge: 'Smart Trim',
    color: '#53d8e2',
    bg: 'rgba(83, 216, 226, 0.16)',
    border: 'rgba(83, 216, 226, 0.3)',
  };
}

export function TrendsAdvisorView({ activeMonth, onChangeMonth }: TrendsAdvisorViewProps) {
  const [data, setData] = useState<MonthlyInsightsResponse | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let mounted = true;
    setLoading(true);
    api
      .getMonthlyInsights(activeMonth)
      .then((res) => {
        if (mounted) setData(res);
      })
      .finally(() => {
        if (mounted) setLoading(false);
      });
    return () => {
      mounted = false;
    };
  }, [activeMonth]);

  if (loading || !data) {
    return (
      <section className="k-panel" style={{ textAlign: 'center', padding: 42 }}>
        <p style={{ color: 'var(--text-secondary)', margin: 0 }}>
          Analyzing {formatMonthLong(activeMonth)} telemetry & computing ration-saving strategies...
        </p>
      </section>
    );
  }

  const { overview } = data;
  const totalPotentialSavings = Math.round(
    data.suggestions
      .filter((s) => s.priority !== 'good')
      .reduce((sum, s) => sum + s.estimatedMonthlySavings, 0)
  );

  const maxHistoryVal = Math.max(
    overview.monthlyBudget,
    ...data.sixMonthHistory.map((h) => h.total),
    50
  );

  const maxDowVal = Math.max(
    overview.dailyTarget,
    ...data.weekdayAverages.map((w) => w.averageSpend),
    15
  );

  const isUnderBudgetProjection = overview.projectedVariance >= 0;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      {/* 1. Monthly Pace & Forecast Hero */}
      <section className="day-end-hero" aria-label="Monthly Spending Forecast">
        <div className="day-end-stamp">
          <div className="day-end-kicker">
            <span>S.S. DRAKE · MONTHLY TELEMETRY</span>
            <span>·</span>
            <span>
              DAY {data.elapsedDays} OF {data.daysInMonth}
            </span>
          </div>
          <h2 className="day-end-heading">{formatMonthLong(data.month).toUpperCase()}</h2>
          <div className="day-end-date-sub">
            {overview.purchaseCount} purchases · Avg {formatMoney(overview.averageDailySpend)}/day vs{' '}
            {formatMoney(overview.dailyTarget)}/day target
            {overview.paceDeltaPercent !== null && (
              <>
                {' · '}
                <span
                  style={{
                    color:
                      overview.paceDeltaPercent > 5 ? 'var(--ration-coral)' : 'var(--leaf-lime)',
                    fontWeight: 700,
                  }}
                >
                  {overview.paceDeltaPercent > 0 ? '+' : ''}
                  {overview.paceDeltaPercent}% vs last month’s pace
                </span>
              </>
            )}
          </div>
        </div>

        <div className="day-end-total-cluster">
          <div className="odometer-box">
            <div>
              <div className="odometer-label">
                {data.isCurrentOrFutureMonth ? 'Projected Month-End' : 'Final Month Spend'}
              </div>
              <div className="odometer-sub">
                {isUnderBudgetProjection
                  ? `${formatMoney(overview.projectedVariance)} under $${overview.monthlyBudget.toFixed(0)} budget`
                  : `${formatMoney(Math.abs(overview.projectedVariance))} over $${overview.monthlyBudget.toFixed(0)} budget`}
              </div>
            </div>
            <div className={`odometer-value ${isUnderBudgetProjection ? 'under' : 'over'}`}>
              {formatMoney(overview.projectedMonthEnd)}
            </div>
          </div>
        </div>
      </section>

      {/* Quick KPI Strip */}
      <div className="insights-kpi-grid">
        <div className="ration-tile">
          <div className="ration-tile-label">Spent So Far</div>
          <div className="ration-tile-val">{formatMoney(overview.monthSpent)}</div>
          <div className="ration-tile-sub">
            Last month total: {formatMoney(overview.previousMonthSpent)}
          </div>
        </div>

        <div className="ration-tile">
          <div className="ration-tile-label">Zero-Spend Days</div>
          <div className="ration-tile-val" style={{ color: 'var(--leaf-lime)' }}>
            {overview.zeroSpendDays} Day{overview.zeroSpendDays === 1 ? '' : 's'}
          </div>
          <div className="ration-tile-sub">
            {overview.overTargetDays} day{overview.overTargetDays === 1 ? '' : 's'} above daily target
          </div>
        </div>

        <div className="ration-tile">
          <div className="ration-tile-label">Weekend vs Weekday</div>
          <div
            className="ration-tile-val"
            style={{
              color:
                data.weekendVsWeekday.weekendMultiplier > 1.3
                  ? 'var(--sunset-gold)'
                  : 'var(--koppad-cyan)',
            }}
          >
            {data.weekendVsWeekday.weekendMultiplier.toFixed(1)}x
          </div>
          <div className="ration-tile-sub">
            Fri–Sun {formatMoney(data.weekendVsWeekday.weekendAvg)} vs Mon–Thu{' '}
            {formatMoney(data.weekendVsWeekday.weekdayAvg)}
          </div>
        </div>

        <div className="ration-tile">
          <div className="ration-tile-label">Unlockable Savings</div>
          <div className="ration-tile-val" style={{ color: 'var(--sunset-gold)' }}>
            ~${totalPotentialSavings}/mo
          </div>
          <div className="ration-tile-sub">
            From {data.suggestions.length} tailored action{data.suggestions.length === 1 ? '' : 's'} below
          </div>
        </div>
      </div>

      {/* 2. Personalized Captain's Money-Saving Playbook */}
      <section className="k-panel" aria-label="Ways to Save Money">
        <div className="k-panel-header">
          <div>
            <h2 className="k-panel-title">Captain’s Money-Saving Playbook</h2>
            <div className="k-panel-meta">
              Actionable ways to save money tailored directly from your card & CSV patterns
            </div>
          </div>
          {totalPotentialSavings > 0 && (
            <span className="status-badge abundant">
              Save up to ~${totalPotentialSavings}/mo
            </span>
          )}
        </div>

        <div className="savings-cards-grid">
          {data.suggestions.map((tip) => {
            const pStyle = priorityStyle(tip.priority);
            return (
              <article
                key={tip.id}
                className="savings-tip-card"
                style={{ borderColor: pStyle.border }}
              >
                <div className="savings-tip-header">
                  <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                    <div
                      className="captain-avatar-frame"
                      style={{ width: 42, height: 42, borderRadius: 13 }}
                    >
                      <CaptainPortrait captain={tip.captain} />
                    </div>
                    <div>
                      <span
                        style={{
                          display: 'inline-block',
                          fontSize: '0.68rem',
                          fontWeight: 800,
                          padding: '2px 8px',
                          borderRadius: 999,
                          color: pStyle.color,
                          background: pStyle.bg,
                        }}
                      >
                        {pStyle.badge}
                      </span>
                      <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)', marginTop: 2 }}>
                        {tip.captainName}
                      </div>
                    </div>
                  </div>

                  <div style={{ textAlign: 'right' }}>
                    <div
                      style={{
                        fontFamily: 'var(--font-mono)',
                        fontWeight: 800,
                        fontSize: '0.96rem',
                        color: 'var(--leaf-lime)',
                      }}
                    >
                      +${Math.round(tip.estimatedMonthlySavings)}/mo
                    </div>
                    <div style={{ fontSize: '0.66rem', color: 'var(--text-muted)' }}>
                      est. impact
                    </div>
                  </div>
                </div>

                <h3
                  style={{
                    margin: '8px 0 4px',
                    fontFamily: 'var(--font-display)',
                    fontSize: '0.98rem',
                    color: 'var(--text-primary)',
                  }}
                >
                  {tip.title}
                </h3>
                <p
                  style={{
                    margin: 0,
                    fontSize: '0.83rem',
                    lineHeight: 1.5,
                    color: 'var(--text-secondary)',
                  }}
                >
                  {tip.detail}
                </p>
              </article>
            );
          })}
        </div>
      </section>

      {/* 3. Two-Column Charts: 6-Month Stacked Pikmin History + Day-of-Week Burn Pattern */}
      <div className="day-end-secondary-grid">
        <section className="k-panel" aria-label="6-Month Spending Trend">
          <div className="k-panel-header">
            <div>
              <h2 className="k-panel-title">6-Month Spending Trajectory</h2>
              <div className="k-panel-meta">
                Tap any month column to inspect its breakdown vs your ${overview.monthlyBudget.toFixed(0)} budget
              </div>
            </div>
          </div>

          <div className="six-month-bars">
            {data.sixMonthHistory.map((m) => {
              const isSelected = m.month === data.month;
              const heightPct = Math.max(4, Math.min(100, (m.total / maxHistoryVal) * 100));
              return (
                <button
                  key={m.month}
                  type="button"
                  className={`month-col-btn${isSelected ? ' active' : ''}`}
                  onClick={() => onChangeMonth(m.month)}
                  title={`${m.month}: ${formatMoney(m.total)}`}
                >
                  <span className="month-col-amt">
                    {m.total > 0 ? `$${Math.round(m.total)}` : '—'}
                  </span>
                  <div className="month-col-track">
                    <div className="month-col-stack" style={{ height: `${heightPct}%` }}>
                      {CATEGORY_LIST.map((cat) => {
                        const segVal = m[cat.id];
                        const segPct = m.total > 0 ? (segVal / m.total) * 100 : 0;
                        if (segPct <= 0) return null;
                        return (
                          <div
                            key={cat.id}
                            style={{
                              height: `${segPct}%`,
                              width: '100%',
                              background: cat.color,
                            }}
                          />
                        );
                      })}
                    </div>
                  </div>
                  <span className="month-col-label">{m.label}</span>
                </button>
              );
            })}
          </div>
        </section>

        <section className="k-panel" aria-label="Day of Week Spending Rhythm">
          <div className="k-panel-header">
            <div>
              <h2 className="k-panel-title">Day-of-Week Spending Rhythm</h2>
              <div className="k-panel-meta">
                Average spend by day of the week in {formatMonthLong(data.month)}
              </div>
            </div>
          </div>

          <div className="six-month-bars">
            {data.weekdayAverages.map((w) => {
              const pct = Math.max(4, Math.min(100, (w.averageSpend / maxDowVal) * 100));
              const isHot = w.averageSpend > overview.dailyTarget;
              return (
                <div key={w.label} className="month-col-btn" style={{ cursor: 'default' }}>
                  <span className="month-col-amt">
                    {w.averageSpend > 0 ? `$${Math.round(w.averageSpend)}` : '$0'}
                  </span>
                  <div className="month-col-track">
                    <div
                      style={{
                        width: '100%',
                        height: `${pct}%`,
                        borderRadius: '8px 8px 3px 3px',
                        background: isHot
                          ? 'linear-gradient(180deg, #f87171, #f7b34d)'
                          : 'linear-gradient(180deg, #53d8e2, #249cad)',
                        transition: 'height 420ms var(--ease-smooth)',
                      }}
                    />
                  </div>
                  <span className="month-col-label">{w.label}</span>
                </div>
              );
            })}
          </div>
        </section>
      </div>

      {/* 4. Category Month-over-Month Shifts & Top Merchants / Recurring Drains */}
      <div className="day-end-secondary-grid">
        <section className="k-panel" aria-label="Category Shifts vs Last Month">
          <div className="k-panel-header">
            <div>
              <h2 className="k-panel-title">Pikmin Category Shifts (MoM)</h2>
              <div className="k-panel-meta">
                Comparing {data.month} against {data.previousMonth}
              </div>
            </div>
          </div>

          <div className="squad-bars" style={{ marginBottom: 0 }}>
            {data.categories.map((c) => {
              const meta = PIKMIN_CATEGORIES[c.category];
              return (
                <div key={c.category} className="squad-row">
                  <PikminSproutIcon category={c.category} size={26} />
                  <div className="squad-name">
                    <strong>{meta.label}</strong>
                    <span>
                      {c.sharePercent}% share ·{' '}
                      {c.deltaPercent === null ? (
                        `Prev ${formatMoney(c.prevTotal)}`
                      ) : (
                        <strong
                          style={{
                            color: c.deltaPercent > 0 ? 'var(--ration-coral)' : 'var(--leaf-lime)',
                          }}
                        >
                          {c.deltaPercent > 0 ? '+' : ''}
                          {c.deltaPercent}% vs last mo
                        </strong>
                      )}
                    </span>
                  </div>
                  <div className="squad-track">
                    <div
                      className="squad-fill"
                      style={{ width: `${c.sharePercent}%`, background: meta.color }}
                    />
                  </div>
                  <div className="squad-amount" style={{ color: meta.color }}>
                    {formatMoney(c.total)}
                  </div>
                </div>
              );
            })}
          </div>
        </section>

        <section className="k-panel" aria-label="Top Merchants and Recurring Subscriptions">
          <div className="k-panel-header">
            <div>
              <h2 className="k-panel-title">Top Merchants & Recurring Drains</h2>
              <div className="k-panel-meta">Biggest merchants this month & detected subscriptions</div>
            </div>
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            {data.topMerchants.length === 0 ? (
              <div className="specimen-pending-slot">
                No purchases recorded yet in {formatMonthLong(data.month)}.
              </div>
            ) : (
              data.topMerchants.map((m) => {
                const cat = PIKMIN_CATEGORIES[m.category];
                return (
                  <div key={m.merchant} className="excluded-row">
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
                      <PikminSproutIcon category={m.category} size={20} />
                      <div style={{ minWidth: 0 }}>
                        <div style={{ fontWeight: 700, color: 'var(--text-primary)' }}>
                          {m.merchant}
                        </div>
                        <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)' }}>
                          {m.count} visit{m.count === 1 ? '' : 's'} · avg {formatMoney(m.avgTicket)}{' '}
                          · <span style={{ color: cat.color }}>{cat.label}</span>
                        </div>
                      </div>
                    </div>
                    <span
                      style={{
                        fontFamily: 'var(--font-mono)',
                        fontWeight: 700,
                        color: 'var(--text-primary)',
                      }}
                    >
                      {formatMoney(m.total)}
                    </span>
                  </div>
                );
              })
            )}
          </div>

          {data.recurringCharges.length > 0 && (
            <div style={{ marginTop: 14 }}>
              <div
                style={{
                  fontSize: '0.74rem',
                  fontWeight: 800,
                  textTransform: 'uppercase',
                  letterSpacing: '0.06em',
                  color: 'var(--sunset-gold)',
                  marginBottom: 8,
                }}
              >
                Detected Recurring Bills & Subscriptions
              </div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                {data.recurringCharges.map((rec) => (
                  <div key={rec.merchant} className="excluded-row">
                    <div>
                      <strong style={{ color: 'var(--text-primary)' }}>{rec.merchant}</strong>{' '}
                      <span style={{ fontSize: '0.72rem', color: 'var(--text-muted)' }}>
                        (last billed {rec.lastDate})
                      </span>
                    </div>
                    <span
                      style={{
                        fontFamily: 'var(--font-mono)',
                        fontWeight: 700,
                        color: 'var(--koppad-cyan)',
                      }}
                    >
                      ~{formatMoney(rec.averageAmount)}/mo
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
