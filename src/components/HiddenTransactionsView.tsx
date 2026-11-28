import { useCallback, useEffect, useMemo, useState } from 'react';
import { api } from '../api';
import { PIKMIN_CATEGORIES, formatMoney } from '../types';
import type { Transaction } from '../types';
import { PikminSproutIcon } from './PikminIcons';

interface HiddenTransactionsViewProps {
  activeMonth: string;
  onSelectDate: (date: string) => void;
  onEditTx: (tx: Transaction) => void;
  onRestoreTx: (tx: Transaction) => Promise<void>;
  onDeleteTx: (tx: Transaction) => Promise<void>;
}

type ReasonFilter = 'all' | 'manual' | 'card_payment' | 'transfer' | 'income' | 'refund';

const REASON_LABELS: Record<ReasonFilter, string> = {
  all: 'All Hidden',
  manual: 'Manually Hidden',
  card_payment: 'Card Payments',
  transfer: 'Transfers',
  income: 'Income / Payroll',
  refund: 'Refunds / Credits',
};

function formatReasonBadge(reason: string | null): { label: string; color: string; bg: string } {
  switch (reason) {
    case 'manual':
      return {
        label: 'Manually Hidden',
        color: '#ffd479',
        bg: 'rgba(247, 179, 77, 0.18)',
      };
    case 'card_payment':
      return {
        label: 'Card Payment',
        color: '#53d8e2',
        bg: 'rgba(83, 216, 226, 0.16)',
      };
    case 'transfer':
      return {
        label: 'Transfer',
        color: '#a8cad4',
        bg: 'rgba(168, 202, 212, 0.16)',
      };
    case 'income':
      return {
        label: 'Income / Deposit',
        color: '#7ce063',
        bg: 'rgba(124, 224, 99, 0.16)',
      };
    case 'refund':
      return {
        label: 'Refund / Credit',
        color: '#f472b6',
        bg: 'rgba(244, 114, 182, 0.16)',
      };
    default:
      return {
        label: 'Hidden',
        color: '#ffd479',
        bg: 'rgba(247, 179, 77, 0.16)',
      };
  }
}

export function HiddenTransactionsView({
  activeMonth,
  onSelectDate,
  onEditTx,
  onRestoreTx,
  onDeleteTx,
}: HiddenTransactionsViewProps) {
  const [items, setItems] = useState<Transaction[]>([]);
  const [loading, setLoading] = useState(true);
  const [scope, setScope] = useState<'all_dates' | 'this_month'>('all_dates');
  const [reasonFilter, setReasonFilter] = useState<ReasonFilter>('all');
  const [search, setSearch] = useState('');
  const [busyId, setBusyId] = useState<string | null>(null);

  const loadHidden = useCallback(async () => {
    setLoading(true);
    try {
      const res = await api.getHiddenTransactions(
        scope === 'this_month' ? activeMonth : undefined
      );
      setItems(res.items);
    } finally {
      setLoading(false);
    }
  }, [scope, activeMonth]);

  useEffect(() => {
    loadHidden();
  }, [loadHidden]);

  const reasonCounts = useMemo(() => {
    const counts: Record<ReasonFilter, number> = {
      all: items.length,
      manual: 0,
      card_payment: 0,
      transfer: 0,
      income: 0,
      refund: 0,
    };
    for (const tx of items) {
      const r = (tx.exclude_reason || 'manual') as ReasonFilter;
      if (r in counts) counts[r] += 1;
      else counts.manual += 1;
    }
    return counts;
  }, [items]);

  const visibleItems = useMemo(() => {
    const q = search.trim().toLowerCase();
    return items.filter((tx) => {
      const normalizedReason = tx.exclude_reason || 'manual';
      if (reasonFilter !== 'all' && normalizedReason !== reasonFilter) {
        return false;
      }
      if (q) {
        const hay = `${tx.merchant} ${tx.raw_description} ${tx.account_label} ${tx.date} ${tx.notes}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [items, reasonFilter, search]);

  const handleRestore = async (tx: Transaction) => {
    setBusyId(tx.id);
    try {
      await onRestoreTx(tx);
      setItems((prev) => prev.filter((item) => item.id !== tx.id));
    } finally {
      setBusyId(null);
    }
  };

  const handleDelete = async (tx: Transaction) => {
    setBusyId(tx.id);
    try {
      await onDeleteTx(tx);
      setItems((prev) => prev.filter((item) => item.id !== tx.id));
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      <section className="k-panel" aria-label="Hidden and Filtered Transactions">
        <div className="k-panel-header">
          <div>
            <h2 className="k-panel-title">Hidden & Filtered Transactions</h2>
            <div className="k-panel-meta">
              Every transaction excluded from your Day-End spending totals (manually hidden purchases, credit card payments, transfers, income, and refunds). Click <strong>Restore to Day</strong> to count any item again.
            </div>
          </div>

          <div className="chart-mode-toggle" role="tablist" aria-label="Date range scope">
            <button
              type="button"
              className={`chart-mode-btn${scope === 'all_dates' ? ' active' : ''}`}
              onClick={() => setScope('all_dates')}
            >
              All Dates
            </button>
            <button
              type="button"
              className={`chart-mode-btn${scope === 'this_month' ? ' active' : ''}`}
              onClick={() => setScope('this_month')}
            >
              Selected Month ({activeMonth})
            </button>
          </div>
        </div>

        {/* Reason Filter Pills + Search */}
        <div
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            gap: 12,
            flexWrap: 'wrap',
            marginBottom: 14,
          }}
        >
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
            {(Object.keys(REASON_LABELS) as ReasonFilter[]).map((key) => {
              const active = reasonFilter === key;
              return (
                <button
                  key={key}
                  type="button"
                  className={`k-btn ${active ? 'k-btn-cyan' : 'k-btn-ghost'}`}
                  style={{ padding: '6px 12px', fontSize: '0.78rem' }}
                  onClick={() => setReasonFilter(key)}
                >
                  <span>{REASON_LABELS[key]}</span>
                  <span style={{ opacity: 0.8, fontFamily: 'var(--font-mono)' }}>
                    ({reasonCounts[key]})
                  </span>
                </button>
              );
            })}
          </div>

          <div style={{ minWidth: 230, flex: '0 1 280px' }}>
            <input
              type="search"
              className="k-input"
              placeholder="Search merchant, card, or date..."
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              style={{ padding: '7px 12px', fontSize: '0.82rem' }}
            />
          </div>
        </div>

        {/* Mobile Native Card List (<= 680px) */}
        <div className="mobile-tx-list">
          {loading ? (
            <div className="specimen-pending-slot">Scanning hidden KopPad hold...</div>
          ) : visibleItems.length === 0 ? (
            <div className="specimen-pending-slot">
              {items.length === 0
                ? 'No hidden transactions yet!'
                : 'No hidden transactions match your current filter.'}
            </div>
          ) : (
            visibleItems.map((tx) => {
              const cat = PIKMIN_CATEGORIES[tx.category];
              const badge = formatReasonBadge(tx.exclude_reason);
              const isBusy = busyId === tx.id;

              return (
                <div key={tx.id} className="mobile-tx-card">
                  <div className="mobile-tx-top">
                    <div className="mobile-tx-title-group">
                      <PikminSproutIcon category={tx.category} size={24} />
                      <div style={{ minWidth: 0 }}>
                        <div className="mobile-tx-merchant">{tx.merchant}</div>
                        <div className="mobile-tx-sub">
                          <button
                            type="button"
                            className="mini-action-btn"
                            onClick={() => onSelectDate(tx.date)}
                            style={{ fontFamily: 'var(--font-mono)', padding: '1px 6px' }}
                          >
                            {tx.date} ↗
                          </button>{' '}
                          <span style={{ color: cat.color, fontWeight: 700 }}>{cat.label}</span>
                        </div>
                      </div>
                    </div>
                    <div className="mobile-tx-price">{formatMoney(tx.amount)}</div>
                  </div>

                  <div className="mobile-tx-bottom">
                    <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
                      <span
                        style={{
                          display: 'inline-block',
                          padding: '3px 9px',
                          borderRadius: 999,
                          fontSize: '0.72rem',
                          fontWeight: 700,
                          color: badge.color,
                          background: badge.bg,
                        }}
                      >
                        {badge.label}
                      </span>
                      <span className={`card-chip ${tx.card_type}`}>
                        {tx.card_type} · {tx.account_label}
                      </span>
                    </div>

                    <div className="mobile-tx-actions">
                      <button
                        type="button"
                        className="k-btn k-btn-cyan"
                        disabled={isBusy}
                        style={{ padding: '5px 11px', fontSize: '0.76rem' }}
                        onClick={() => handleRestore(tx)}
                      >
                        Restore
                      </button>
                      <button
                        type="button"
                        className="mini-action-btn"
                        disabled={isBusy}
                        onClick={() => onEditTx(tx)}
                      >
                        Edit
                      </button>
                      <button
                        type="button"
                        className="mini-action-btn"
                        disabled={isBusy}
                        style={{ color: '#fca5a5' }}
                        onClick={() => handleDelete(tx)}
                      >
                        Del
                      </button>
                    </div>
                  </div>
                </div>
              );
            })
          )}
        </div>

        {/* Hidden Items Desktop Table */}
        <div className="k-table-wrap desktop-only-table">
          <table className="k-table">
            <thead>
              <tr>
                <th>Date</th>
                <th>Merchant</th>
                <th>Reason Hidden</th>
                <th>Card / Source</th>
                <th>Pikmin Squad</th>
                <th>Amount</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody>
              {loading ? (
                <tr>
                  <td colSpan={7} style={{ textAlign: 'center', padding: 28, color: 'var(--text-secondary)' }}>
                    Scanning hidden KopPad hold...
                  </td>
                </tr>
              ) : visibleItems.length === 0 ? (
                <tr>
                  <td colSpan={7} style={{ textAlign: 'center', padding: 30, color: 'var(--text-muted)' }}>
                    {items.length === 0
                      ? 'No hidden transactions yet. Any purchase you hide (or any auto-filtered transfer/payment) will show up right here!'
                      : 'No hidden transactions match your current filter.'}
                  </td>
                </tr>
              ) : (
                visibleItems.map((tx) => {
                  const cat = PIKMIN_CATEGORIES[tx.category];
                  const badge = formatReasonBadge(tx.exclude_reason);
                  const isBusy = busyId === tx.id;

                  return (
                    <tr key={tx.id}>
                      <td style={{ fontFamily: 'var(--font-mono)', fontSize: '0.8rem', whiteSpace: 'nowrap' }}>
                        <button
                          type="button"
                          className="mini-action-btn"
                          title={`Jump to ${tx.date}`}
                          onClick={() => onSelectDate(tx.date)}
                          style={{ fontFamily: 'var(--font-mono)' }}
                        >
                          {tx.date} ↗
                        </button>
                      </td>
                      <td>
                        <div style={{ fontWeight: 700, color: 'var(--text-primary)' }}>
                          {tx.merchant}
                        </div>
                        <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)' }}>
                          {tx.raw_description !== tx.merchant ? tx.raw_description : tx.fruit_alias}
                          {tx.notes ? ` · “${tx.notes}”` : ''}
                        </div>
                      </td>
                      <td>
                        <span
                          style={{
                            display: 'inline-block',
                            padding: '3px 9px',
                            borderRadius: 999,
                            fontSize: '0.74rem',
                            fontWeight: 700,
                            color: badge.color,
                            background: badge.bg,
                          }}
                        >
                          {badge.label}
                        </span>
                      </td>
                      <td>
                        <span className={`card-chip ${tx.card_type}`}>
                          {tx.card_type} · {tx.account_label}
                        </span>
                      </td>
                      <td>
                        <span
                          style={{
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: 6,
                            color: cat.color,
                            fontWeight: 700,
                            fontSize: '0.8rem',
                          }}
                        >
                          <PikminSproutIcon category={tx.category} size={18} />
                          {cat.label}
                        </span>
                      </td>
                      <td style={{ fontFamily: 'var(--font-mono)', fontWeight: 700 }}>
                        {formatMoney(tx.amount)}
                      </td>
                      <td>
                        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                          <button
                            type="button"
                            className="k-btn k-btn-cyan"
                            disabled={isBusy}
                            style={{ padding: '4px 10px', fontSize: '0.74rem' }}
                            onClick={() => handleRestore(tx)}
                          >
                            Restore to Day
                          </button>
                          <button
                            type="button"
                            className="mini-action-btn"
                            disabled={isBusy}
                            onClick={() => onEditTx(tx)}
                          >
                            Edit
                          </button>
                          <button
                            type="button"
                            className="mini-action-btn"
                            disabled={isBusy}
                            style={{ color: '#fca5a5' }}
                            onClick={() => handleDelete(tx)}
                          >
                            Del
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
