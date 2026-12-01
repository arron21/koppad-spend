import { useEffect, useState } from 'react';
import { api } from '../api';
import { soundEngine } from '../audio/soundEngine';
import type { AuthUser } from '../types';
import { DrakeEmblemIcon } from './PikminIcons';

interface LockScreenProps {
  hasAnyUsers?: boolean;
  onUnlocked: (user: AuthUser) => Promise<void>;
}

export function LockScreen({ hasAnyUsers = true, onUnlocked }: LockScreenProps) {
  const [mode, setMode] = useState<'login' | 'register'>(hasAnyUsers ? 'login' : 'register');
  const [displayName, setDisplayName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!hasAnyUsers) {
      setMode('register');
    }
  }, [hasAnyUsers]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!email.trim() || !password) return;
    setSubmitting(true);
    setError(null);
    try {
      const res =
        mode === 'register'
          ? await api.register({
              email: email.trim(),
              password,
              displayName: displayName.trim() || undefined,
            })
          : await api.login(email.trim(), password);
      soundEngine.playSunsetChime();
      await onUnlocked(res.user);
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : mode === 'register'
            ? 'Unable to create account'
            : 'Invalid email or password'
      );
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <main
      style={{
        minHeight: '100vh',
        display: 'grid',
        placeItems: 'center',
        padding: 20,
      }}
    >
      <section
        className="k-panel"
        style={{
          width: '100%',
          maxWidth: 440,
          padding: '28px 26px',
          display: 'flex',
          flexDirection: 'column',
          gap: 18,
          textAlign: 'center',
        }}
        aria-label="KopPad Account Sign In"
      >
        <div style={{ display: 'grid', placeItems: 'center', gap: 10 }}>
          <div
            className="koppad-brand-badge"
            style={{ width: 62, height: 62, borderRadius: 20 }}
          >
            <DrakeEmblemIcon size={38} />
          </div>
          <div>
            <div
              style={{
                fontFamily: 'var(--font-display)',
                fontSize: '0.76rem',
                letterSpacing: '0.12em',
                textTransform: 'uppercase',
                color: 'var(--sunset-gold)',
              }}
            >
              S.S. DRAKE CREW TELEMETRY
            </div>
            <h1
              style={{
                margin: '4px 0 0',
                fontFamily: 'var(--font-display)',
                fontSize: '1.5rem',
              }}
            >
              {mode === 'register' ? 'Create Captain Account' : 'Sign In to KopPad'}
            </h1>
            <p
              style={{
                margin: '6px 0 0',
                fontSize: '0.84rem',
                color: 'var(--text-secondary)',
                lineHeight: 1.45,
              }}
            >
              {mode === 'register'
                ? 'Each Captain gets their own private Plaid bank connections, budget juice rations, and daily spending reports.'
                : 'Sign in to view your private Plaid cards, budget juice reserves, and Day-End spending tally.'}
            </p>
          </div>
        </div>

        {/* Mode Switcher */}
        <div
          className="chart-mode-toggle"
          style={{ width: '100%', display: 'grid', gridTemplateColumns: '1fr 1fr' }}
          role="tablist"
          aria-label="Authentication mode"
        >
          <button
            type="button"
            className={`chart-mode-btn${mode === 'login' ? ' active' : ''}`}
            style={{ padding: '8px 12px', fontSize: '0.84rem' }}
            onClick={() => {
              soundEngine.playTap();
              setMode('login');
              setError(null);
            }}
          >
            Sign In
          </button>
          <button
            type="button"
            className={`chart-mode-btn${mode === 'register' ? ' active' : ''}`}
            style={{ padding: '8px 12px', fontSize: '0.84rem' }}
            onClick={() => {
              soundEngine.playTap();
              setMode('register');
              setError(null);
            }}
          >
            Create Account
          </button>
        </div>

        {!hasAnyUsers && mode === 'register' && (
          <div
            style={{
              padding: '10px 13px',
              borderRadius: 12,
              background: 'rgba(247, 179, 77, 0.14)',
              border: '1px solid rgba(247, 179, 77, 0.32)',
              color: '#ffe29e',
              fontSize: '0.79rem',
              textAlign: 'left',
              lineHeight: 1.45,
            }}
          >
            <strong>First Captain Setup:</strong> Any cards, transactions, or settings already in your database will automatically be linked to this first account!
          </div>
        )}

        <form onSubmit={handleSubmit} style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          {mode === 'register' && (
            <div className="form-field" style={{ textAlign: 'left' }}>
              <label htmlFor="koppad-display-name">Captain Name (optional)</label>
              <input
                id="koppad-display-name"
                name="name"
                type="text"
                className="k-input"
                placeholder="e.g. Arron"
                value={displayName}
                onChange={(e) => setDisplayName(e.target.value)}
                autoComplete="name"
                maxLength={50}
              />
            </div>
          )}

          <div className="form-field" style={{ textAlign: 'left' }}>
            <label htmlFor="koppad-email">Email Address</label>
            <input
              id="koppad-email"
              name="email"
              type="email"
              className="k-input"
              placeholder="captain@koppai.space"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              autoComplete="email"
              autoFocus
              required
            />
          </div>

          <div className="form-field" style={{ textAlign: 'left' }}>
            <label htmlFor="koppad-password">
              {mode === 'register' ? 'Password (min 8 characters)' : 'Password'}
            </label>
            <input
              id="koppad-password"
              name="password"
              type="password"
              className="k-input"
              placeholder={mode === 'register' ? 'Create a strong password...' : 'Enter your password...'}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              autoComplete={mode === 'register' ? 'new-password' : 'current-password'}
              minLength={mode === 'register' ? 8 : 1}
              required
            />
          </div>

          {error && (
            <div
              role="alert"
              style={{
                padding: '9px 12px',
                borderRadius: 11,
                background: 'rgba(248, 113, 113, 0.16)',
                border: '1px solid rgba(248, 113, 113, 0.35)',
                color: '#fecaca',
                fontSize: '0.82rem',
                fontWeight: 700,
              }}
            >
              {error}
            </div>
          )}

          <button
            type="submit"
            id="btn-unlock-koppad"
            className="k-btn k-btn-primary"
            disabled={submitting || !email.trim() || !password}
            style={{ width: '100%', padding: '11px 16px', fontSize: '0.94rem', marginTop: 2 }}
          >
            {submitting
              ? mode === 'register'
                ? 'Creating Account...'
                : 'Signing In...'
              : mode === 'register'
                ? 'Create Account & Launch KopPad'
                : 'Sign In to KopPad'}
          </button>
        </form>
      </section>
    </main>
  );
}
