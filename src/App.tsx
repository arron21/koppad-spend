import { useCallback, useEffect, useState } from 'react';
import { UnauthorizedError, api } from './api';
import { soundEngine } from './audio/soundEngine';
import { CardSyncPanel } from './components/CardSyncPanel';
import { DayEndSequence } from './components/DayEndSequence';
import { DayNavigator } from './components/DayNavigator';
import { HiddenTransactionsView } from './components/HiddenTransactionsView';
import { LedgerManager } from './components/LedgerManager';
import { LockScreen } from './components/LockScreen';
import { BudgetSettingsModal, TransactionModal } from './components/Modals';
import { DrakeEmblemIcon } from './components/PikminIcons';
import { TrendsAdvisorView } from './components/TrendsAdvisorView';
import type {
  AccountRecord,
  AppSettings,
  AuthUser,
  DayReportResponse,
  MonthDaysResponse,
  PikminCategory,
  PlaidStatusResponse,
  RefundStatus,
  Transaction,
} from './types';

type ActiveTab = 'day-end' | 'trends' | 'sync' | 'ledger' | 'hidden';

function getLocalToday(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export default function App() {
  const [activeTab, setActiveTab] = useState<ActiveTab>('day-end');
  const [selectedDate, setSelectedDate] = useState<string>(getLocalToday);
  const [activeMonth, setActiveMonth] = useState<string>(() => getLocalToday().slice(0, 7));

  const [authBootstrapping, setAuthBootstrapping] = useState(true);
  const [authEnabled, setAuthEnabled] = useState(true);
  const [hasAnyUsers, setHasAnyUsers] = useState(true);
  const [currentUser, setCurrentUser] = useState<AuthUser | null>(null);
  const [isLocked, setIsLocked] = useState(false);
  const [dbBackend, setDbBackend] = useState<'postgres' | 'sqlite' | 'ephemeral_json'>('sqlite');

  const [monthData, setMonthData] = useState<MonthDaysResponse | null>(null);
  const [dayReport, setDayReport] = useState<DayReportResponse | null>(null);
  const [accounts, setAccounts] = useState<AccountRecord[]>([]);
  const [plaidStatus, setPlaidStatus] = useState<PlaidStatusResponse | null>(null);
  const [settings, setSettings] = useState<AppSettings | null>(null);

  const [loading, setLoading] = useState(true);
  const [syncingTopbar, setSyncingTopbar] = useState(false);
  const [muted, setMuted] = useState<boolean>(() => soundEngine.isMuted());
  const [replayToken, setReplayToken] = useState(0);

  // Modals
  const [txModalMode, setTxModalMode] = useState<'create' | 'edit' | null>(null);
  const [editingTx, setEditingTx] = useState<Transaction | null>(null);
  const [showSettingsModal, setShowSettingsModal] = useState(false);

  // Toast
  const [toast, setToast] = useState<{ text: string; isError?: boolean } | null>(null);

  const notify = useCallback((text: string, isError = false) => {
    setToast({ text, isError });
  }, []);

  useEffect(() => {
    if (!toast) return;
    const id = window.setTimeout(() => setToast(null), 4000);
    return () => window.clearTimeout(id);
  }, [toast]);

  const [hiddenTotalCount, setHiddenTotalCount] = useState(0);

  const loadMonthAndMeta = useCallback(async (monthToLoad: string) => {
    const [mData, accts, pStatus, appSettings, hiddenData] = await Promise.all([
      api.getMonthDays(monthToLoad),
      api.getAccounts(),
      api.getPlaidStatus(),
      api.getSettings(),
      api.getHiddenTransactions(),
    ]);
    setMonthData(mData);
    setAccounts(accts);
    setPlaidStatus(pStatus);
    setSettings(appSettings);
    setHiddenTotalCount(hiddenData.totalCount);
    if (pStatus.dbBackend) setDbBackend(pStatus.dbBackend);
    return accts;
  }, []);

  const loadDay = useCallback(async (dateToLoad: string) => {
    const rep = await api.getDayReport(dateToLoad);
    setDayReport(rep);
  }, []);

  const refreshAll = useCallback(
    async (jumpToDate?: string) => {
      try {
        const targetDate = jumpToDate || selectedDate;
        const targetMonth = targetDate.slice(0, 7);
        if (jumpToDate) {
          setSelectedDate(jumpToDate);
          setActiveMonth(targetMonth);
        }
        await Promise.all([loadMonthAndMeta(targetMonth), loadDay(targetDate)]);
        setIsLocked(false);
        if (jumpToDate) {
          setActiveTab('day-end');
          setReplayToken((n) => n + 1);
        }
      } catch (err) {
        if (err instanceof UnauthorizedError) {
          setCurrentUser(null);
          setIsLocked(true);
          return;
        }
        throw err;
      }
    },
    [selectedDate, loadMonthAndMeta, loadDay]
  );

  // Initial bootstrap with auth check
  useEffect(() => {
    if (window.location.search.includes('oauth_state_id=')) {
      setActiveTab('sync');
    }
    let mounted = true;
    (async () => {
      try {
        const [health, auth] = await Promise.all([api.getHealth(), api.getAuthStatus()]);
        if (!mounted) return;
        const urlParams = new URLSearchParams(window.location.search);
        const paramDate = urlParams.get('date');
        const initialDate =
          paramDate && /^\d{4}-\d{2}-\d{2}$/.test(paramDate)
            ? paramDate
            : health.today || getLocalToday();
        setSelectedDate(initialDate);
        setActiveMonth(initialDate.slice(0, 7));
        setAuthEnabled(auth.authEnabled);
        setHasAnyUsers(auth.hasAnyUsers ?? true);
        setDbBackend(auth.dbBackend);

        if (auth.authEnabled && !auth.authenticated) {
          setCurrentUser(null);
          setIsLocked(true);
          setLoading(false);
          setAuthBootstrapping(false);
          return;
        }

        if (auth.user) {
          setCurrentUser(auth.user);
        }
        setAuthBootstrapping(false);
        await Promise.all([loadMonthAndMeta(initialDate.slice(0, 7)), loadDay(initialDate)]);
      } catch (err) {
        if (!mounted) return;
        if (err instanceof UnauthorizedError) {
          setCurrentUser(null);
          setIsLocked(true);
        } else {
          notify(err instanceof Error ? err.message : 'Unable to reach KopPad API server', true);
        }
      } finally {
        if (mounted) {
          setAuthBootstrapping(false);
          setLoading(false);
        }
      }
    })();
    return () => {
      mounted = false;
    };
  }, [loadMonthAndMeta, loadDay, notify]);

  const handleUnlocked = async (user: AuthUser) => {
    setLoading(true);
    setCurrentUser(user);
    setHasAnyUsers(true);
    setIsLocked(false);
    try {
      const [accts] = await Promise.all([
        loadMonthAndMeta(activeMonth),
        loadDay(selectedDate),
      ]);
      if (accts.length === 0) {
        notify(`Welcome aboard, ${user.displayName}! Connect your Plaid cards in Cards & CSV.`);
      } else {
        notify(`Welcome back, ${user.displayName}!`);
      }
    } finally {
      setLoading(false);
    }
  };

  const handleSignOut = async () => {
    soundEngine.playTap();
    await api.logout();
    setCurrentUser(null);
    setMonthData(null);
    setDayReport(null);
    setAccounts([]);
    setPlaidStatus(null);
    setSettings(null);
    setHiddenTotalCount(0);
    setHasAnyUsers(true);
    setIsLocked(true);
  };

  const handleSelectDate = async (date: string) => {
    soundEngine.playTap();
    setSelectedDate(date);
    const nextMonth = date.slice(0, 7);
    if (nextMonth !== activeMonth) {
      setActiveMonth(nextMonth);
      await loadMonthAndMeta(nextMonth);
    }
    await loadDay(date);
  };

  const handleChangeMonth = async (nextMonth: string) => {
    soundEngine.playTap();
    setActiveMonth(nextMonth);
    await loadMonthAndMeta(nextMonth);
  };

  const handleTopSync = async () => {
    setSyncingTopbar(true);
    try {
      const res = await api.syncCards(false);
      soundEngine.playSyncPulse();
      notify(res.message);
      await refreshAll();
    } catch (err) {
      if (err instanceof UnauthorizedError) {
        setCurrentUser(null);
        setIsLocked(true);
      } else {
        notify(err instanceof Error ? err.message : 'Card sync failed', true);
      }
    } finally {
      setSyncingTopbar(false);
    }
  };

  const handleToggleMute = () => {
    const next = !muted;
    soundEngine.setMuted(next);
    setMuted(next);
    if (!next) soundEngine.playTap();
  };

  const handleSaveNote = async (date: string, note: string) => {
    await api.saveDayNote(date, note);
    soundEngine.playTap();
    await loadDay(date);
  };

  const handleCreateTransaction = async (payload: {
    date: string;
    merchant: string;
    amount: number;
    category: PikminCategory;
    cardType: 'credit' | 'debit' | 'cash';
    accountLabel?: string;
    notes?: string;
    refundStatus?: RefundStatus;
  }) => {
    await api.createTransaction(payload);
    soundEngine.playPurchasePop(dayReport?.purchases.length ?? 0);
    if (payload.refundStatus === 'pending_refund') {
      notify(`Logged ${payload.merchant} ($${payload.amount.toFixed(2)}) as Will Be Refunded`);
    } else if (payload.refundStatus === 'refunded') {
      notify(`Logged ${payload.merchant} ($${payload.amount.toFixed(2)}) as Refunded`);
    } else {
      notify(`Logged ${payload.merchant} ($${payload.amount.toFixed(2)})`);
    }
    await refreshAll(payload.date !== selectedDate ? payload.date : undefined);
  };

  const handleEditTransaction = async (
    id: string,
    patch: {
      merchant: string;
      amount: number;
      category: PikminCategory;
      date: string;
      notes: string;
      refund_status: RefundStatus;
    }
  ) => {
    await api.updateTransaction(id, patch);
    soundEngine.playTap();
    notify('Purchase specimen updated.');
    await refreshAll();
  };

  const handleSetRefundStatus = async (tx: Transaction, status: RefundStatus) => {
    await api.updateTransaction(tx.id, { refund_status: status });
    soundEngine.playTap();
    if (status === 'pending_refund') {
      notify(`⏳ Marked "${tx.merchant}" as Will Be Refunded (excluded from spend).`);
    } else if (status === 'refunded') {
      notify(`↩ Marked "${tx.merchant}" as Refunded (excluded from spend).`);
    } else {
      notify(`Restored "${tx.merchant}" to daily spending total.`);
    }
    await refreshAll();
  };

  const handleToggleExclude = async (tx: Transaction) => {
    const nextExcluded = tx.is_excluded === 0;
    await api.updateTransaction(tx.id, { is_excluded: nextExcluded });
    soundEngine.playTap();
    notify(
      nextExcluded
        ? `Hidden "${tx.merchant}" from daily spending total.`
        : `Restored "${tx.merchant}" to daily spending total.`
    );
    await refreshAll();
  };

  const handleDeleteTransaction = async (tx: Transaction) => {
    await api.deleteTransaction(tx.id);
    soundEngine.playTap();
    notify(`Deleted "${tx.merchant}".`);
    await refreshAll();
  };

  const handleSaveSettings = async (patch: Partial<AppSettings>) => {
    await api.updateSettings(patch);
    soundEngine.playTap();
    notify('KopPad budget & sync settings saved.');
    await refreshAll();
  };

  const handleResetDemo = async (clearOnly = false) => {
    await api.resetDemo(clearOnly);
    soundEngine.playSyncPulse();
    const today = getLocalToday();
    notify(
      clearOnly
        ? 'All demo & historical transactions cleared — ready for your cards!'
        : '10-day demo expedition restored.'
    );
    await refreshAll(today);
  };

  const storageBadge =
    dbBackend === 'postgres'
      ? 'Cloud Postgres'
      : dbBackend === 'sqlite'
        ? 'Local SQLite'
        : 'Temp Storage (Add DATABASE_URL)';

  return (
    <>
      {/* PNF-404 Orbital Sunset Backdrop */}
      <div className="orbital-backdrop" aria-hidden="true">
        <div className="orbital-stars" />
        <div className="orbital-planet-limb" />
      </div>

      {authBootstrapping ? (
        <main style={{ minHeight: '100vh', display: 'grid', placeItems: 'center', padding: 20 }}>
          <section className="k-panel" style={{ textAlign: 'center', padding: '36px 28px', maxWidth: 380 }}>
            <DrakeEmblemIcon size={40} />
            <p style={{ color: 'var(--text-secondary)', marginTop: 12, marginBottom: 0 }}>
              Establishing KopPad crew telemetry...
            </p>
          </section>
        </main>
      ) : isLocked ? (
        <LockScreen hasAnyUsers={hasAnyUsers} onUnlocked={handleUnlocked} />
      ) : (
        <div className="koppad-shell">
          {/* KopPad Top Header */}
          <header className="koppad-topbar">
            <div className="koppad-brand">
              <div className="koppad-brand-badge">
                <DrakeEmblemIcon size={28} />
              </div>
              <div className="koppad-title-group">
                <h1>KopPad Ledger</h1>
                <div className="koppad-subtitle">
                  {currentUser && (
                    <>
                      <span style={{ color: 'var(--koppad-cyan)', fontWeight: 700 }} title={currentUser.email}>
                        👤 {currentUser.displayName}
                      </span>
                      <span>·</span>
                    </>
                  )}
                  <span>{accounts.length} card{accounts.length === 1 ? '' : 's'} linked</span>
                  <span>·</span>
                  <span
                    style={{
                      color:
                        dbBackend === 'postgres' || dbBackend === 'sqlite'
                          ? 'var(--leaf-lime)'
                          : 'var(--sunset-gold)',
                    }}
                  >
                    {storageBadge}
                  </span>
                </div>
              </div>
            </div>

            <nav className="koppad-nav" aria-label="KopPad Views">
              <button
                type="button"
                id="nav-day-end"
                className={`koppad-nav-btn${activeTab === 'day-end' ? ' active' : ''}`}
                onClick={() => {
                  soundEngine.playTap();
                  setActiveTab('day-end');
                }}
              >
                Day-End Report
              </button>
              <button
                type="button"
                id="nav-trends"
                className={`koppad-nav-btn${activeTab === 'trends' ? ' active' : ''}`}
                onClick={() => {
                  soundEngine.playTap();
                  setActiveTab('trends');
                }}
              >
                Trends & Save
              </button>
              <button
                type="button"
                id="nav-sync"
                className={`koppad-nav-btn${activeTab === 'sync' ? ' active' : ''}`}
                onClick={() => {
                  soundEngine.playTap();
                  setActiveTab('sync');
                }}
              >
                Cards & CSV
              </button>
              <button
                type="button"
                id="nav-ledger"
                className={`koppad-nav-btn${activeTab === 'ledger' ? ' active' : ''}`}
                onClick={() => {
                  soundEngine.playTap();
                  setActiveTab('ledger');
                }}
              >
                Ledger
              </button>
              <button
                type="button"
                id="nav-hidden"
                className={`koppad-nav-btn${activeTab === 'hidden' ? ' active' : ''}`}
                onClick={() => {
                  soundEngine.playTap();
                  setActiveTab('hidden');
                }}
              >
                <span>Hidden</span>
                {hiddenTotalCount > 0 && (
                  <span
                    style={{
                      fontSize: '0.72rem',
                      fontFamily: 'var(--font-mono)',
                      padding: '1px 6px',
                      borderRadius: 999,
                      background:
                        activeTab === 'hidden'
                          ? 'rgba(4, 25, 34, 0.22)'
                          : 'rgba(247, 179, 77, 0.2)',
                      color: activeTab === 'hidden' ? '#041922' : 'var(--sunset-gold)',
                    }}
                  >
                    {hiddenTotalCount}
                  </span>
                )}
              </button>
            </nav>

            <div className="koppad-actions">
              <button
                type="button"
                id="btn-topbar-sync"
                className="k-btn k-btn-cyan"
                disabled={syncingTopbar}
                onClick={handleTopSync}
              >
                <span className={syncingTopbar ? 'spin' : ''}>↻</span>
                {syncingTopbar ? 'Syncing' : 'Sync Cards'}
              </button>
              <button
                type="button"
                id="btn-toggle-sound"
                className="k-btn k-btn-icon"
                onClick={handleToggleMute}
                title={muted ? 'Unmute KopPad SFX' : 'Mute KopPad SFX'}
                aria-label={muted ? 'Unmute sound effects' : 'Mute sound effects'}
              >
                {muted ? '🔇' : '🔊'}
              </button>
              <button
                type="button"
                id="btn-open-settings"
                className="k-btn k-btn-icon"
                onClick={() => {
                  soundEngine.playTap();
                  setShowSettingsModal(true);
                }}
                title="Budget & Sunset Sync Settings"
                aria-label="Open settings"
              >
                ⚙
              </button>
              {authEnabled && (
                <button
                  type="button"
                  id="btn-lock-koppad"
                  className="k-btn k-btn-icon"
                  onClick={handleSignOut}
                  title={
                    currentUser
                      ? `Sign out (${currentUser.email})`
                      : 'Sign out of KopPad'
                  }
                  aria-label="Sign out of KopPad"
                >
                  🚪
                </button>
              )}
            </div>
          </header>

          {/* Horizontal Expedition Day Strip */}
          <DayNavigator
            monthData={monthData}
            selectedDate={selectedDate}
            onSelectDate={handleSelectDate}
            onChangeMonth={handleChangeMonth}
          />

          {/* Active View Content */}
          <main>
            {loading || !dayReport ? (
              <section className="k-panel" style={{ textAlign: 'center', padding: 48 }}>
                <DrakeEmblemIcon size={40} />
                <p style={{ color: 'var(--text-secondary)', marginTop: 12 }}>
                  Establishing KopPad telemetry with S.S. Drake...
                </p>
              </section>
            ) : activeTab === 'day-end' ? (
              <DayEndSequence
                report={dayReport}
                replayToken={replayToken}
                hasLinkedCards={accounts.length > 0}
                onSelectDate={handleSelectDate}
                onSaveNote={handleSaveNote}
                onEditTx={(tx) => {
                  setEditingTx(tx);
                  setTxModalMode('edit');
                }}
                onToggleExclude={handleToggleExclude}
                onSetRefundStatus={handleSetRefundStatus}
                onOpenQuickAdd={() => {
                  setEditingTx(null);
                  setTxModalMode('create');
                }}
                onOpenHiddenTab={() => {
                  soundEngine.playTap();
                  setActiveTab('hidden');
                }}
                onOpenCardsTab={() => {
                  soundEngine.playTap();
                  setActiveTab('sync');
                }}
              />
            ) : activeTab === 'trends' ? (
              <TrendsAdvisorView
                activeMonth={activeMonth}
                onChangeMonth={handleChangeMonth}
              />
            ) : activeTab === 'sync' ? (
              <CardSyncPanel
                accounts={accounts}
                plaidStatus={plaidStatus}
                settings={settings}
                selectedDate={selectedDate}
                onRefreshAll={refreshAll}
                onNotify={notify}
              />
            ) : activeTab === 'hidden' ? (
              <HiddenTransactionsView
                activeMonth={activeMonth}
                onSelectDate={(date) => {
                  handleSelectDate(date);
                  setActiveTab('day-end');
                }}
                onEditTx={(tx) => {
                  setEditingTx(tx);
                  setTxModalMode('edit');
                }}
                onRestoreTx={handleToggleExclude}
                onSetRefundStatus={handleSetRefundStatus}
                onDeleteTx={handleDeleteTransaction}
              />
            ) : (
              <LedgerManager
                report={dayReport}
                onQuickAdd={handleCreateTransaction}
                onEditTx={(tx) => {
                  setEditingTx(tx);
                  setTxModalMode('edit');
                }}
                onToggleExclude={handleToggleExclude}
                onSetRefundStatus={handleSetRefundStatus}
                onDeleteTx={handleDeleteTransaction}
              />
            )}
          </main>

          {/* Mobile Thumb-Friendly KopPad Bottom Tab Dock */}
          <nav className="koppad-mobile-dock" aria-label="Mobile KopPad Navigation">
            <button
              type="button"
              className={`mobile-dock-btn${activeTab === 'day-end' ? ' active' : ''}`}
              onClick={() => {
                soundEngine.playTap();
                setActiveTab('day-end');
              }}
            >
              <span className="mobile-dock-icon">🍓</span>
              <span className="mobile-dock-label">Day-End</span>
            </button>

            <button
              type="button"
              className={`mobile-dock-btn${activeTab === 'trends' ? ' active' : ''}`}
              onClick={() => {
                soundEngine.playTap();
                setActiveTab('trends');
              }}
            >
              <span className="mobile-dock-icon">📈</span>
              <span className="mobile-dock-label">Trends</span>
            </button>

            <button
              type="button"
              className={`mobile-dock-btn${activeTab === 'sync' ? ' active' : ''}`}
              onClick={() => {
                soundEngine.playTap();
                setActiveTab('sync');
              }}
            >
              <span className="mobile-dock-icon">💳</span>
              <span className="mobile-dock-label">Cards</span>
            </button>

            <button
              type="button"
              className={`mobile-dock-btn${activeTab === 'ledger' ? ' active' : ''}`}
              onClick={() => {
                soundEngine.playTap();
                setActiveTab('ledger');
              }}
            >
              <span className="mobile-dock-icon">📋</span>
              <span className="mobile-dock-label">Ledger</span>
            </button>

            <button
              type="button"
              className={`mobile-dock-btn${activeTab === 'hidden' ? ' active' : ''}`}
              onClick={() => {
                soundEngine.playTap();
                setActiveTab('hidden');
              }}
            >
              <span className="mobile-dock-icon" style={{ position: 'relative' }}>
                🙈
                {hiddenTotalCount > 0 && (
                  <span className="mobile-dock-badge">{hiddenTotalCount}</span>
                )}
              </span>
              <span className="mobile-dock-label">Hidden</span>
            </button>
          </nav>
        </div>
      )}

      {/* Add / Edit Purchase Modal */}
      {txModalMode && !isLocked && (
        <TransactionModal
          mode={txModalMode}
          initialDate={selectedDate}
          transaction={editingTx}
          onClose={() => {
            setTxModalMode(null);
            setEditingTx(null);
          }}
          onSaveCreate={handleCreateTransaction}
          onSaveEdit={handleEditTransaction}
          onDelete={handleDeleteTransaction}
        />
      )}

      {/* Budget & Sunset Sync Settings Modal */}
      {showSettingsModal && settings && !isLocked && (
        <BudgetSettingsModal
          settings={settings}
          onClose={() => setShowSettingsModal(false)}
          onSave={handleSaveSettings}
          onResetDemo={handleResetDemo}
          onNotify={notify}
        />
      )}

      {/* KopPad Status Toast */}
      {toast && (
        <div className={`koppad-toast${toast.isError ? ' error' : ''}`} role="status">
          {toast.text}
        </div>
      )}
    </>
  );
}
