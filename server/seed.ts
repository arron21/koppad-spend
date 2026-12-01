import crypto from 'node:crypto';
import { db, logSync } from './db.ts';
import { encryptSensitiveToken } from './auth.ts';
import { classifyTransaction, makeDedupeHash } from './categorizer.ts';

function getDateOffset(daysAgo: number): string {
  const d = new Date();
  d.setDate(d.getDate() - daysAgo);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

interface SeedTx {
  daysAgo: number;
  card: 'credit' | 'debit';
  raw: string;
  amount: number;
  plaidCat?: string;
}

const DEMO_TRANSACTIONS: SeedTx[] = [
  { daysAgo: 0, card: 'credit', raw: 'BLUE BOTTLE COFFEE #14', amount: 6.75, plaidCat: 'FOOD_AND_DRINK' },
  { daysAgo: 0, card: 'debit', raw: 'TRADER JOES #204', amount: 24.4, plaidCat: 'GROCERIES' },
  { daysAgo: 0, card: 'credit', raw: 'TST* MARUFUKU RAMEN', amount: 21.85, plaidCat: 'FOOD_AND_DRINK' },
  { daysAgo: 0, card: 'debit', raw: 'BART TRANSIT CLIPPER', amount: 4.65, plaidCat: 'TRANSPORTATION' },
  { daysAgo: 0, card: 'credit', raw: 'MUJI STATIONERY STORE', amount: 11.2, plaidCat: 'GENERAL_MERCHANDISE' },
  { daysAgo: 0, card: 'debit', raw: 'CHASE CARD SERV AUTOPAY', amount: 420.0, plaidCat: 'LOAN_PAYMENTS_CREDIT_CARD_PAYMENT' },

  { daysAgo: 1, card: 'credit', raw: 'NINTENDO ESHOP US', amount: 59.99, plaidCat: 'ENTERTAINMENT' },
  { daysAgo: 1, card: 'credit', raw: 'UNIQLO USA ONLINE', amount: 49.9, plaidCat: 'GENERAL_MERCHANDISE' },
  { daysAgo: 1, card: 'credit', raw: 'IZAKAYA RINTARO DINNER', amount: 36.4, plaidCat: 'FOOD_AND_DRINK' },
  { daysAgo: 1, card: 'debit', raw: 'BOBA GUYS SAN FRANCISCO', amount: 7.25, plaidCat: 'FOOD_AND_DRINK' },

  { daysAgo: 2, card: 'credit', raw: 'PEETS COFFEE & TEA', amount: 5.45, plaidCat: 'FOOD_AND_DRINK' },
  { daysAgo: 2, card: 'debit', raw: 'BART TRANSIT CLIPPER', amount: 9.3, plaidCat: 'TRANSPORTATION' },

  { daysAgo: 3, card: 'debit', raw: 'WHOLE FOODS MARKET', amount: 44.18, plaidCat: 'GROCERIES' },
  { daysAgo: 3, card: 'credit', raw: 'SHELL OIL 57442', amount: 38.5, plaidCat: 'TRANSPORTATION' },
  { daysAgo: 3, card: 'credit', raw: 'SPOTIFY USA MONTHLY', amount: 11.99, plaidCat: 'ENTERTAINMENT' },

  { daysAgo: 4, card: 'credit', raw: 'SWEETGREEN SALAD BAR', amount: 17.65, plaidCat: 'FOOD_AND_DRINK' },
  { daysAgo: 4, card: 'credit', raw: 'AMAZON.COM*MK84P2', amount: 32.8, plaidCat: 'GENERAL_MERCHANDISE' },
  { daysAgo: 4, card: 'debit', raw: 'DIRECT DEP KOPPAI CORP PAYROLL', amount: -2450.0, plaidCat: 'INCOME_WAGES' },

  { daysAgo: 5, card: 'credit', raw: 'AMC THEATRES ONLINE', amount: 28.5, plaidCat: 'ENTERTAINMENT' },
  { daysAgo: 5, card: 'credit', raw: 'TARTINE BAKERY MORNING', amount: 13.4, plaidCat: 'FOOD_AND_DRINK' },
  { daysAgo: 5, card: 'debit', raw: 'H MART GROCERY', amount: 31.2, plaidCat: 'GROCERIES' },

  { daysAgo: 6, card: 'debit', raw: 'XFINITY COMCAST INTERNET', amount: 65.0, plaidCat: 'RENT_AND_UTILITIES' },
  { daysAgo: 6, card: 'credit', raw: 'STARBUCKS STORE 04219', amount: 6.15, plaidCat: 'FOOD_AND_DRINK' },

  { daysAgo: 7, card: 'credit', raw: 'TARGET 00018244', amount: 41.72, plaidCat: 'GENERAL_MERCHANDISE' },
  { daysAgo: 7, card: 'credit', raw: 'CHIPOTLE MEXICAN GRILL', amount: 14.95, plaidCat: 'FOOD_AND_DRINK' },
  { daysAgo: 7, card: 'debit', raw: 'ZELLE TRANSFER TO SAVINGS', amount: 250.0, plaidCat: 'TRANSFER_OUT' },

  { daysAgo: 8, card: 'debit', raw: 'TRADER JOES #204', amount: 39.6, plaidCat: 'GROCERIES' },
  { daysAgo: 8, card: 'credit', raw: 'BARNES & NOBLE BOOKSHOP', amount: 22.99, plaidCat: 'ENTERTAINMENT' },

  { daysAgo: 9, card: 'credit', raw: 'BLUE BOTTLE COFFEE #14', amount: 6.5, plaidCat: 'FOOD_AND_DRINK' },
  { daysAgo: 9, card: 'credit', raw: 'UBER *TRIP HELP.UBER.COM', amount: 18.4, plaidCat: 'TRANSPORTATION' },
  { daysAgo: 9, card: 'credit', raw: 'PIZZERIA DELFINA', amount: 29.75, plaidCat: 'FOOD_AND_DRINK' },
];

export async function clearUserTransactionsAndAccounts(userId: string): Promise<void> {
  await db.run('DELETE FROM transactions WHERE user_id = ?', [userId]);
  await db.run('DELETE FROM accounts WHERE user_id = ?', [userId]);
  await db.run('DELETE FROM user_daily_notes WHERE user_id = ?', [userId]);
  await db.run('DELETE FROM sync_logs WHERE user_id = ?', [userId]);
}

export async function seedDemoDataForUser(userId: string): Promise<{ seeded: boolean; count: number }> {
  await clearUserTransactionsAndAccounts(userId);

  const now = new Date().toISOString();
  const shortUid = userId.slice(-8);
  const creditId = `acc_demo_${shortUid}_chase`;
  const debitId = `acc_demo_${shortUid}_bofa`;

  await db.run(
    `INSERT INTO accounts (
      id, user_id, name, institution, mask, type, source, plaid_item_id, plaid_access_token,
      plaid_account_id, sync_cursor, last_synced_at, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, 'mock_plaid', ?, ?, ?, 'mock_cursor_seed', ?, ?)
    ON CONFLICT (id) DO NOTHING`,
    [
      creditId,
      userId,
      'Sapphire Reserve',
      'Chase',
      '4821',
      'credit',
      'mock_item_chase_sapphire',
      encryptSensitiveToken('mock-access-chase_sapphire'),
      'mock_acct_chase_sapphire',
      now,
      now,
    ]
  );

  await db.run(
    `INSERT INTO accounts (
      id, user_id, name, institution, mask, type, source, plaid_item_id, plaid_access_token,
      plaid_account_id, sync_cursor, last_synced_at, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, 'mock_plaid', ?, ?, ?, 'mock_cursor_seed', ?, ?)
    ON CONFLICT (id) DO NOTHING`,
    [
      debitId,
      userId,
      'Advantage Checking Debit',
      'Bank of America',
      '9042',
      'debit',
      'mock_item_bofa_debit',
      encryptSensitiveToken('mock-access-bofa_debit'),
      'mock_acct_bofa_debit',
      now,
      now,
    ]
  );

  const insertSql = `
    INSERT INTO transactions (
      id, user_id, account_id, account_label, card_type, date, merchant, raw_description,
      amount, category, fruit_alias, source, external_id, dedupe_hash,
      is_excluded, exclude_reason, notes, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'mock_plaid', ?, ?, ?, ?, '', ?)
    ON CONFLICT (dedupe_hash) DO NOTHING
  `;

  let count = 0;
  for (let i = 0; i < DEMO_TRANSACTIONS.length; i++) {
    const item = DEMO_TRANSACTIONS[i];
    const date = getDateOffset(item.daysAgo);
    const accountId = item.card === 'credit' ? creditId : debitId;
    const accountLabel =
      item.card === 'credit' ? 'Sapphire Reserve ••4821' : 'Advantage Checking ••9042';
    const extId = `seed_${shortUid}_${i + 1}`;
    const hash = makeDedupeHash(`${userId}:mock_plaid`, date, item.amount, item.raw, extId);
    const classified = classifyTransaction(item.raw, item.amount, item.plaidCat);

    const res = await db.run(insertSql, [
      `tx_${crypto.randomUUID().slice(0, 12)}`,
      userId,
      accountId,
      accountLabel,
      item.card,
      date,
      classified.merchant,
      item.raw,
      item.amount,
      classified.category,
      classified.fruitAlias,
      extId,
      hash,
      classified.isExcluded ? 1 : 0,
      classified.excludeReason,
      now,
    ]);
    if (res.changes > 0) count++;
  }

  const noteSql =
    'INSERT INTO user_daily_notes (user_id, date, note, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT (user_id, date) DO NOTHING';
  await db.run(noteSql, [
    userId,
    getDateOffset(0),
    'Stuck close to the daily budget target! Ramen lunch was worth every Poko.',
    now,
  ]);
  await db.run(noteSql, [
    userId,
    getDateOffset(1),
    'Treated myself to a new game and Uniqlo jacket — need a couple lighter days to replenish rations.',
    now,
  ]);

  await logSync(
    userId,
    'mock_plaid',
    'success',
    count,
    0,
    `Initialized KopPad Expedition with 2 sandbox cards and ${count} sample transactions across 10 days.`
  );

  return { seeded: true, count };
}
