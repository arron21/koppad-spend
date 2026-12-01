import crypto from 'node:crypto';
import {
  Configuration,
  CountryCode,
  PlaidApi,
  PlaidEnvironments,
  Products,
} from 'plaid';
import { db, logSync } from './db.ts';
import { decryptSensitiveToken, encryptSensitiveToken } from './auth.ts';
import { classifyTransaction, makeDedupeHash } from './categorizer.ts';

export interface MockBankPreset {
  id: string;
  institution: string;
  name: string;
  mask: string;
  type: 'credit' | 'debit';
  accent: string;
  description: string;
}

export const MOCK_BANK_PRESETS: MockBankPreset[] = [
  {
    id: 'chase_sapphire',
    institution: 'Chase',
    name: 'Sapphire Reserve',
    mask: '4821',
    type: 'credit',
    accent: '#38bdf8',
    description: 'Travel & dining credit card (Plaid Sandbox simulator)',
  },
  {
    id: 'bofa_debit',
    institution: 'Bank of America',
    name: 'Advantage Checking Debit',
    mask: '9042',
    type: 'debit',
    accent: '#ef4444',
    description: 'Primary debit checking card (Plaid Sandbox simulator)',
  },
  {
    id: 'amex_blue',
    institution: 'American Express',
    name: 'Blue Cash Everyday',
    mask: '1008',
    type: 'credit',
    accent: '#facc15',
    description: 'Groceries & online shopping card (Plaid Sandbox simulator)',
  },
  {
    id: 'capone_venture',
    institution: 'Capital One',
    name: 'Venture X Rewards',
    mask: '7319',
    type: 'credit',
    accent: '#f472b6',
    description: 'Everyday flat-rate rewards credit card (Plaid Sandbox simulator)',
  },
  {
    id: 'schwab_debit',
    institution: 'Charles Schwab',
    name: 'High Yield Investor Debit',
    mask: '5510',
    type: 'debit',
    accent: '#94a3b8',
    description: 'Fee-free ATM & everyday debit card (Plaid Sandbox simulator)',
  },
];

const SIMULATED_MERCHANTS: Array<{
  raw: string;
  min: number;
  max: number;
  plaidCat: string;
}> = [
  { raw: 'BLUE BOTTLE COFFEE #14', min: 5.5, max: 11.25, plaidCat: 'FOOD_AND_DRINK' },
  { raw: 'TRADER JOES #204', min: 18.4, max: 54.9, plaidCat: 'GROCERIES' },
  { raw: 'TST* MARUFUKU RAMEN', min: 19.5, max: 36.8, plaidCat: 'FOOD_AND_DRINK' },
  { raw: 'AMAZON.COM*MK84P2', min: 14.99, max: 62.5, plaidCat: 'GENERAL_MERCHANDISE' },
  { raw: 'SWEETGREEN SALAD BAR', min: 14.25, max: 21.5, plaidCat: 'FOOD_AND_DRINK' },
  { raw: 'NINTENDO ESHOP US', min: 9.99, max: 59.99, plaidCat: 'ENTERTAINMENT' },
  { raw: 'SHELL OIL 57442', min: 28.0, max: 52.0, plaidCat: 'TRANSPORTATION' },
  { raw: 'TARGET 00018244', min: 12.75, max: 48.2, plaidCat: 'GENERAL_MERCHANDISE' },
  { raw: 'UNIQLO USA ONLINE', min: 24.9, max: 59.9, plaidCat: 'GENERAL_MERCHANDISE' },
  { raw: 'AMC THEATRES ONLINE', min: 16.5, max: 32.0, plaidCat: 'ENTERTAINMENT' },
  { raw: 'WHOLE FOODS MARKET', min: 15.2, max: 46.8, plaidCat: 'GROCERIES' },
  { raw: 'UBER *TRIP HELP.UBER.COM', min: 11.4, max: 29.8, plaidCat: 'TRANSPORTATION' },
  { raw: 'BOBA GUYS SAN FRANCISCO', min: 6.75, max: 13.5, plaidCat: 'FOOD_AND_DRINK' },
  { raw: 'MUJI STATIONERY STORE', min: 8.5, max: 27.4, plaidCat: 'GENERAL_MERCHANDISE' },
];

export function isRealPlaidConfigured(): boolean {
  return Boolean(process.env.PLAID_CLIENT_ID?.trim() && process.env.PLAID_SECRET?.trim());
}

function extractPlaidErrorMessage(err: unknown): {
  code?: string;
  message: string;
} {
  const axiosData = (
    err as {
      response?: {
        data?: {
          error_code?: string;
          error_message?: string;
          display_message?: string;
        };
      };
    }
  )?.response?.data;

  if (axiosData?.error_message || axiosData?.display_message) {
    return {
      code: axiosData.error_code,
      message: `${axiosData.error_code ? `[${axiosData.error_code}] ` : ''}${
        axiosData.display_message || axiosData.error_message
      }`,
    };
  }
  return {
    message: err instanceof Error ? err.message : 'Plaid API request failed',
  };
}

function buildPlaidClientForEnv(
  envName: 'sandbox' | 'development' | 'production'
): PlaidApi | null {
  if (!isRealPlaidConfigured()) return null;
  const basePath =
    envName === 'production'
      ? PlaidEnvironments.production
      : envName === 'development'
        ? PlaidEnvironments.development
        : PlaidEnvironments.sandbox;

  const config = new Configuration({
    basePath,
    baseOptions: {
      headers: {
        'PLAID-CLIENT-ID': process.env.PLAID_CLIENT_ID!.trim(),
        'PLAID-SECRET': process.env.PLAID_SECRET!.trim(),
      },
    },
  });
  return new PlaidApi(config);
}

let detectedWorkingEnv: 'sandbox' | 'development' | 'production' | null = null;

function getEffectivePlaidEnv(): 'sandbox' | 'development' | 'production' {
  if (detectedWorkingEnv) return detectedWorkingEnv;
  const raw = (process.env.PLAID_ENV || 'sandbox').trim().toLowerCase();
  if (raw === 'production' || raw === 'development') return raw;
  return 'sandbox';
}

function getPlaidClient(): PlaidApi | null {
  if (!isRealPlaidConfigured()) return null;
  return buildPlaidClientForEnv(getEffectivePlaidEnv());
}

let cachedDiag: {
  ok: boolean;
  env: string;
  errorCode?: string;
  hint?: string;
  checkedAt: number;
} | null = null;

export async function diagnosePlaidSetup(): Promise<{
  ok: boolean;
  env: string;
  errorCode?: string;
  hint?: string;
}> {
  if (!isRealPlaidConfigured()) {
    return { ok: true, env: 'local_sandbox' };
  }
  if (cachedDiag && Date.now() - cachedDiag.checkedAt < 60_000) {
    const { checkedAt: _c, ...rest } = cachedDiag;
    return rest;
  }
  try {
    const res = await createPlaidLinkToken('koppad-healthcheck', 'https://koppad-spend.vercel.app');
    cachedDiag = { ok: true, env: res.plaidEnv, checkedAt: Date.now() };
    return { ok: true, env: res.plaidEnv };
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Plaid check failed';
    const codeMatch = msg.match(/\[([A-Z0-9_]+)\]/);
    cachedDiag = {
      ok: false,
      env: getEffectivePlaidEnv(),
      errorCode: codeMatch?.[1],
      hint: msg,
      checkedAt: Date.now(),
    };
    return {
      ok: false,
      env: getEffectivePlaidEnv(),
      errorCode: codeMatch?.[1],
      hint: msg,
    };
  }
}

export async function getPlaidStatus(userId: string) {
  const realConfigured = isRealPlaidConfigured();
  const recentLogs = await db.all(
    'SELECT id, source, status, added_count, skipped_count, message, created_at FROM sync_logs WHERE user_id = ? ORDER BY id DESC LIMIT 12',
    [userId]
  );

  return {
    mode: realConfigured ? 'plaid_live' : 'local_sandbox',
    plaidEnv: getEffectivePlaidEnv(),
    realConfigured,
    dbBackend: db.backend,
    mockPresets: MOCK_BANK_PRESETS,
    recentLogs,
  };
}

export async function createPlaidLinkToken(
  userId: string,
  originUrl?: string
): Promise<{
  linkToken: string;
  mode: 'plaid_live' | 'local_sandbox';
  plaidEnv: string;
}> {
  const primaryEnv = getEffectivePlaidEnv();
  if (!isRealPlaidConfigured()) {
    return {
      linkToken: `mock-link-sandbox-${crypto.randomUUID()}`,
      mode: 'local_sandbox',
      plaidEnv: primaryEnv,
    };
  }

  const webhookUrl =
    process.env.PLAID_WEBHOOK_URL?.trim() ||
    (originUrl && originUrl.startsWith('https://') ? `${originUrl}/api/plaid/webhook` : undefined);
  const redirectUri = process.env.PLAID_REDIRECT_URI?.trim() || undefined;

  const tryCreate = async (
    envToTry: 'sandbox' | 'development' | 'production',
    withRedirect: boolean
  ) => {
    const client = buildPlaidClientForEnv(envToTry)!;
    const response = await client.linkTokenCreate({
      user: { client_user_id: userId },
      client_name: 'KopPad Ledger',
      products: [Products.Transactions],
      country_codes: [CountryCode.Us],
      language: 'en',
      ...(webhookUrl ? { webhook: webhookUrl } : {}),
      ...(withRedirect && redirectUri ? { redirect_uri: redirectUri } : {}),
    });
    detectedWorkingEnv = envToTry;
    return {
      linkToken: response.data.link_token,
      mode: 'plaid_live' as const,
      plaidEnv: envToTry,
    };
  };

  try {
    return await tryCreate(primaryEnv, Boolean(redirectUri));
  } catch (firstErr) {
    const parsed = extractPlaidErrorMessage(firstErr);

    // 1. If redirect_uri isn't registered in Plaid Dashboard yet, retry cleanly without redirect_uri
    if (
      redirectUri &&
      (parsed.code === 'INVALID_FIELD' || parsed.message.toLowerCase().includes('redirect_uri'))
    ) {
      try {
        return await tryCreate(primaryEnv, false);
      } catch (retryErr) {
        const retryParsed = extractPlaidErrorMessage(retryErr);
        parsed.code = retryParsed.code;
        parsed.message = retryParsed.message;
      }
    }

    // 2. Auto-detect Sandbox vs Production PLAID_SECRET if PLAID_ENV mismatched
    if (parsed.code === 'INVALID_API_KEYS') {
      const fallbackEnv = primaryEnv === 'production' ? 'sandbox' : 'production';
      try {
        return await tryCreate(fallbackEnv, Boolean(redirectUri));
      } catch {
        try {
          return await tryCreate(fallbackEnv, false);
        } catch {
          // Fall through to report detailed Plaid error
        }
      }
    }

    await logSync(userId, 'plaid', 'error', 0, 0, `Plaid Link token error: ${parsed.message}`);
    throw new Error(`Plaid API Error: ${parsed.message}`);
  }
}

function formatLocalDate(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function randomAmount(min: number, max: number): number {
  return Math.round((min + Math.random() * (max - min)) * 100) / 100;
}

export async function linkMockAccount(
  userId: string,
  presetId: string
): Promise<{
  account: Record<string, unknown>;
  addedTransactions: number;
}> {
  const preset = MOCK_BANK_PRESETS.find((p) => p.id === presetId);
  if (!preset) {
    throw new Error(`Unknown mock card preset: ${presetId}`);
  }

  const existing = await db.get<Record<string, unknown>>(
    "SELECT * FROM accounts WHERE user_id = ? AND source = 'mock_plaid' AND plaid_item_id = ?",
    [userId, `mock_item_${preset.id}`]
  );

  if (existing) {
    return {
      account: sanitizeAccount(existing),
      addedTransactions: 0,
    };
  }

  const now = new Date().toISOString();
  const accountId = `acc_${crypto.randomUUID().slice(0, 10)}`;
  await db.run(
    `INSERT INTO accounts (
      id, user_id, name, institution, mask, type, source, plaid_item_id, plaid_access_token,
      plaid_account_id, sync_cursor, last_synced_at, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, 'mock_plaid', ?, ?, ?, 'mock_cursor_1', ?, ?)`,
    [
      accountId,
      userId,
      preset.name,
      preset.institution,
      preset.mask,
      preset.type,
      `mock_item_${preset.id}`,
      encryptSensitiveToken(`mock-access-${preset.id}`),
      `mock_acct_${preset.id}`,
      now,
      now,
    ]
  );

  const addedTransactions = await generateMockTransactionsForAccount(
    userId,
    accountId,
    `${preset.name} ••${preset.mask}`,
    preset.type,
    4,
    3
  );

  await logSync(
    userId,
    'mock_plaid',
    'success',
    addedTransactions,
    0,
    `Linked ${preset.institution} ${preset.name} (••${preset.mask}) via Local Sandbox and synced ${addedTransactions} purchases.`
  );

  const created = (await db.get<Record<string, unknown>>(
    'SELECT * FROM accounts WHERE id = ? AND user_id = ?',
    [accountId, userId]
  ))!;
  return { account: sanitizeAccount(created), addedTransactions };
}

export async function exchangeRealPlaidPublicToken(
  userId: string,
  publicToken: string,
  institutionName?: string
): Promise<{
  accounts: Record<string, unknown>[];
  addedTransactions: number;
}> {
  const client = getPlaidClient();
  if (!client) {
    throw new Error('Plaid credentials are not configured in environment variables.');
  }

  const exchangeRes = await client.itemPublicTokenExchange({ public_token: publicToken });
  const encryptedAccessToken = encryptSensitiveToken(exchangeRes.data.access_token);
  const itemId = exchangeRes.data.item_id;

  const accountsRes = await client.accountsGet({ access_token: exchangeRes.data.access_token });
  const now = new Date().toISOString();
  const createdAccounts: Record<string, unknown>[] = [];

  for (const acct of accountsRes.data.accounts) {
    const isCredit = acct.type === 'credit';
    const isDebit =
      acct.type === 'depository' && (acct.subtype === 'checking' || acct.subtype === 'savings');
    if (!isCredit && !isDebit) continue;

    const id = `plaid_${crypto.randomUUID().slice(0, 10)}`;
    await db.run(
      `INSERT INTO accounts (
        id, user_id, name, institution, mask, type, source, plaid_item_id, plaid_access_token,
        plaid_account_id, sync_cursor, last_synced_at, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, 'plaid', ?, ?, ?, NULL, ?, ?)`,
      [
        id,
        userId,
        acct.name || acct.official_name || 'Connected Card',
        institutionName || 'Plaid Institution',
        acct.mask || '',
        isCredit ? 'credit' : 'debit',
        itemId,
        encryptedAccessToken,
        acct.account_id,
        now,
        now,
      ]
    );

    const row = (await db.get<Record<string, unknown>>(
      'SELECT * FROM accounts WHERE id = ? AND user_id = ?',
      [id, userId]
    ))!;
    createdAccounts.push(sanitizeAccount(row));
  }

  const syncResult = await syncAllAccounts({
    userId,
    simulateMockPurchase: false,
    triggerSource: 'plaid',
  });
  return {
    accounts: createdAccounts,
    addedTransactions: syncResult.addedCount,
  };
}

async function generateMockTransactionsForAccount(
  userId: string,
  accountId: string,
  accountLabel: string,
  cardType: 'credit' | 'debit',
  count: number,
  spreadDays: number
): Promise<number> {
  const insertSql = `
    INSERT INTO transactions (
      id, user_id, account_id, account_label, card_type, date, merchant, raw_description,
      amount, category, fruit_alias, source, external_id, dedupe_hash,
      is_excluded, exclude_reason, notes, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'mock_plaid', ?, ?, ?, ?, '', ?)
    ON CONFLICT (dedupe_hash) DO NOTHING
  `;

  const now = new Date();
  let added = 0;

  for (let i = 0; i < count; i++) {
    const pick = SIMULATED_MERCHANTS[Math.floor(Math.random() * SIMULATED_MERCHANTS.length)];
    const dayOffset = spreadDays === 0 ? 0 : Math.floor(Math.random() * (spreadDays + 1));
    const txDate = new Date(now);
    txDate.setDate(now.getDate() - dayOffset);
    const dateStr = formatLocalDate(txDate);
    const amount = randomAmount(pick.min, pick.max);
    const extId = `mock_tx_${crypto.randomUUID().slice(0, 12)}`;
    const hash = makeDedupeHash(`${userId}:mock_plaid`, dateStr, amount, pick.raw, extId);
    const classified = classifyTransaction(pick.raw, amount, pick.plaidCat);

    const res = await db.run(insertSql, [
      `tx_${crypto.randomUUID().slice(0, 12)}`,
      userId,
      accountId,
      accountLabel,
      cardType,
      dateStr,
      classified.merchant,
      pick.raw,
      amount,
      classified.category,
      classified.fruitAlias,
      extId,
      hash,
      classified.isExcluded ? 1 : 0,
      classified.excludeReason,
      now.toISOString(),
    ]);
    if (res.changes > 0) added++;
  }

  return added;
}

export async function syncAllAccounts(options?: {
  userId?: string;
  itemId?: string;
  simulateMockPurchase?: boolean;
  triggerSource?: string;
}): Promise<{
  addedCount: number;
  skippedCount: number;
  syncedAccounts: number;
  message: string;
}> {
  type SyncAccountRow = {
    id: string;
    user_id: string;
    name: string;
    institution: string;
    mask: string;
    type: 'credit' | 'debit';
    source: 'plaid' | 'mock_plaid';
    plaid_item_id: string | null;
    plaid_access_token: string | null;
    plaid_account_id: string | null;
    sync_cursor: string | null;
  };

  let accounts: SyncAccountRow[];
  if (options?.userId) {
    accounts = await db.all<SyncAccountRow>(
      "SELECT * FROM accounts WHERE user_id = ? AND source IN ('plaid', 'mock_plaid')",
      [options.userId]
    );
  } else if (options?.itemId) {
    accounts = await db.all<SyncAccountRow>(
      "SELECT * FROM accounts WHERE plaid_item_id = ? AND source = 'plaid'",
      [options.itemId]
    );
  } else {
    accounts = await db.all<SyncAccountRow>(
      "SELECT * FROM accounts WHERE source IN ('plaid', 'mock_plaid')"
    );
  }

  if (accounts.length === 0) {
    return {
      addedCount: 0,
      skippedCount: 0,
      syncedAccounts: 0,
      message: 'No linked credit or debit cards yet. Connect a card or upload a CSV first.',
    };
  }

  let totalAdded = 0;
  let totalSkipped = 0;
  const now = new Date().toISOString();
  const perUserAdded = new Map<string, { added: number; skipped: number; count: number }>();
  for (const a of accounts) {
    const cur = perUserAdded.get(a.user_id) ?? { added: 0, skipped: 0, count: 0 };
    cur.count += 1;
    perUserAdded.set(a.user_id, cur);
  }

  const plaidClient = getPlaidClient();
  const realAccounts = accounts.filter((a) => a.source === 'plaid' && a.plaid_access_token);
  const byItem = new Map<string, SyncAccountRow[]>();
  for (const a of realAccounts) {
    const key = `${a.user_id}:${a.plaid_item_id || a.id}`;
    const list = byItem.get(key) ?? [];
    list.push(a);
    byItem.set(key, list);
  }

  if (plaidClient) {
    const insertSql = `
      INSERT INTO transactions (
        id, user_id, account_id, account_label, card_type, date, merchant, raw_description,
        amount, category, fruit_alias, source, external_id, dedupe_hash,
        is_excluded, exclude_reason, notes, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'plaid', ?, ?, ?, ?, '', ?)
      ON CONFLICT (dedupe_hash) DO NOTHING
    `;

    for (const [, itemAccounts] of byItem) {
      const primary = itemAccounts[0];
      let cursor = primary.sync_cursor ?? undefined;
      let hasMore = true;

      try {
        const plainToken = decryptSensitiveToken(primary.plaid_access_token);
        if (!plainToken) continue;

        while (hasMore) {
          const res = await plaidClient.transactionsSync({
            access_token: plainToken,
            cursor,
          });
          const data = res.data;

          for (const tx of data.added) {
            const matchedAcct =
              itemAccounts.find((a) => a.plaid_account_id === tx.account_id) ?? primary;
            const ownerId = matchedAcct.user_id;
            const label = matchedAcct.mask
              ? `${matchedAcct.name} ••${matchedAcct.mask}`
              : matchedAcct.name;
            const rawDesc = tx.merchant_name || tx.name;
            const roundedAmount = Math.round(tx.amount * 100) / 100;
            const hash = makeDedupeHash(
              `${ownerId}:plaid`,
              tx.date,
              roundedAmount,
              rawDesc,
              tx.transaction_id
            );
            const classified = classifyTransaction(
              rawDesc,
              roundedAmount,
              tx.personal_finance_category?.primary ?? tx.category?.[0] ?? null
            );

            const inserted = await db.run(insertSql, [
              `tx_${crypto.randomUUID().slice(0, 12)}`,
              ownerId,
              matchedAcct.id,
              label,
              matchedAcct.type,
              tx.date,
              classified.merchant,
              rawDesc,
              roundedAmount,
              classified.category,
              classified.fruitAlias,
              tx.transaction_id,
              hash,
              classified.isExcluded ? 1 : 0,
              classified.excludeReason,
              now,
            ]);

            const uStats = perUserAdded.get(ownerId);
            if (inserted.changes > 0) {
              totalAdded++;
              if (uStats) uStats.added++;
            } else {
              totalSkipped++;
              if (uStats) uStats.skipped++;
            }
          }

          cursor = data.next_cursor;
          hasMore = data.has_more;
        }

        for (const a of itemAccounts) {
          await db.run('UPDATE accounts SET sync_cursor = ?, last_synced_at = ? WHERE id = ?', [
            cursor ?? null,
            now,
            a.id,
          ]);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Plaid sync failed';
        await logSync(
          primary.user_id,
          'plaid',
          'error',
          0,
          0,
          `Plaid sync error for ${primary.institution}: ${msg}`
        );
      }
    }
  }

  const mockAccounts = accounts.filter((a) => a.source === 'mock_plaid');
  for (const acct of mockAccounts) {
    await db.run('UPDATE accounts SET last_synced_at = ? WHERE id = ?', [now, acct.id]);
  }
  if (mockAccounts.length > 0 && options?.simulateMockPurchase) {
    const chosen = mockAccounts[Math.floor(Math.random() * mockAccounts.length)];
    const label = chosen.mask ? `${chosen.name} ••${chosen.mask}` : chosen.name;
    const added = await generateMockTransactionsForAccount(
      chosen.user_id,
      chosen.id,
      label,
      chosen.type,
      1,
      0
    );
    totalAdded += added;
    const uStats = perUserAdded.get(chosen.user_id);
    if (uStats) uStats.added += added;
  }

  const trigger = options?.triggerSource || (plaidClient ? 'plaid' : 'mock_plaid');
  for (const [uid, stats] of perUserAdded.entries()) {
    const uMsg =
      stats.added > 0
        ? `Synced ${stats.count} card(s): +${stats.added} new transaction${stats.added === 1 ? '' : 's'} discovered.`
        : `Synced ${stats.count} card(s): all transactions are up to date.`;
    await logSync(uid, trigger, 'success', stats.added, stats.skipped, uMsg);
  }

  const message =
    totalAdded > 0
      ? `Synced ${accounts.length} card(s): +${totalAdded} new transaction${totalAdded === 1 ? '' : 's'} discovered.`
      : `Synced ${accounts.length} card(s): all transactions are up to date.`;

  return {
    addedCount: totalAdded,
    skippedCount: totalSkipped,
    syncedAccounts: accounts.length,
    message,
  };
}

export function sanitizeAccount(row: Record<string, unknown>): Record<string, unknown> {
  const { plaid_access_token: _secret, ...safe } = row;
  return safe;
}
