import * as webpush from 'web-push';
import { db, getSettings, logSync } from './db.ts';

interface VapidKeys {
  publicKey: string;
  privateKey: string;
}

let cachedVapidKeys: VapidKeys | null = null;

export async function getOrCreateVapidKeys(): Promise<VapidKeys> {
  if (cachedVapidKeys) return cachedVapidKeys;

  const envPub = process.env.VAPID_PUBLIC_KEY?.trim();
  const envPriv = process.env.VAPID_PRIVATE_KEY?.trim();
  if (envPub && envPriv) {
    cachedVapidKeys = { publicKey: envPub, privateKey: envPriv };
    return cachedVapidKeys;
  }

  const rows = await db.all<{ key: string; value: string }>('SELECT key, value FROM settings');
  const map = new Map(rows.map((r) => [r.key, r.value]));
  const storedPub = map.get('vapid_public_key');
  const storedPriv = map.get('vapid_private_key');

  if (storedPub && storedPriv) {
    cachedVapidKeys = { publicKey: storedPub, privateKey: storedPriv };
    return cachedVapidKeys;
  }

  const generated = webpush.generateVAPIDKeys();
  const upsertSql =
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value';
  await db.run(upsertSql, ['vapid_public_key', generated.publicKey]);
  await db.run(upsertSql, ['vapid_private_key', generated.privateKey]);

  cachedVapidKeys = generated;
  return generated;
}

async function configureWebPush(): Promise<string> {
  const keys = await getOrCreateVapidKeys();
  const subject = process.env.VAPID_SUBJECT?.trim() || 'mailto:alerts@koppad-spend.vercel.app';
  webpush.setVapidDetails(subject, keys.publicKey, keys.privateKey);
  return keys.publicKey;
}

export interface PushSubscriptionInput {
  endpoint: string;
  keys: {
    p256dh: string;
    auth: string;
  };
}

export async function savePushSubscription(
  userId: string,
  sub: PushSubscriptionInput,
  timezone?: string,
  userAgent?: string
): Promise<{ subscriptionCount: number }> {
  if (!sub?.endpoint || !sub?.keys?.p256dh || !sub?.keys?.auth) {
    throw new Error('Invalid Web Push subscription payload.');
  }
  const safeTz = timezone?.trim() || 'America/Los_Angeles';
  const safeUa = (userAgent || '').slice(0, 180);
  const now = new Date().toISOString();

  await db.run(
    `INSERT INTO push_subscriptions (endpoint, user_id, p256dh, auth, timezone, user_agent, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (endpoint) DO UPDATE SET
       user_id = EXCLUDED.user_id,
       p256dh = EXCLUDED.p256dh,
       auth = EXCLUDED.auth,
       timezone = EXCLUDED.timezone,
       user_agent = EXCLUDED.user_agent,
       created_at = EXCLUDED.created_at`,
    [sub.endpoint, userId, sub.keys.p256dh, sub.keys.auth, safeTz, safeUa, now]
  );

  const countRow = await db.get<{ c: number | string }>(
    'SELECT COUNT(*) as c FROM push_subscriptions WHERE user_id = ?',
    [userId]
  );
  return { subscriptionCount: Number(countRow?.c ?? 1) };
}

export async function removePushSubscription(endpoint: string, userId?: string): Promise<void> {
  if (!endpoint) return;
  if (userId) {
    await db.run('DELETE FROM push_subscriptions WHERE endpoint = ? AND user_id = ?', [
      endpoint,
      userId,
    ]);
  } else {
    await db.run('DELETE FROM push_subscriptions WHERE endpoint = ?', [endpoint]);
  }
}

export async function getPushStatus(userId: string): Promise<{
  publicKey: string;
  subscriptionCount: number;
}> {
  const publicKey = await configureWebPush();
  const countRow = await db.get<{ c: number | string }>(
    'SELECT COUNT(*) as c FROM push_subscriptions WHERE user_id = ?',
    [userId]
  );
  return {
    publicKey,
    subscriptionCount: Number(countRow?.c ?? 0),
  };
}

function getDateInTimezone(tz: string): string {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(new Date());
    const y = parts.find((p) => p.type === 'year')?.value;
    const m = parts.find((p) => p.type === 'month')?.value;
    const d = parts.find((p) => p.type === 'day')?.value;
    if (y && m && d) return `${y}-${m}-${d}`;
  } catch {
    // Fallback to UTC/server local date
  }
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
}

export async function sendSunsetSpendingNotification(options?: {
  userId?: string;
  isTest?: boolean;
}): Promise<{
  sentCount: number;
  removedExpired: number;
  title: string;
  body: string;
}> {
  await configureWebPush();

  type SubRow = {
    endpoint: string;
    user_id: string;
    p256dh: string;
    auth: string;
    timezone: string;
  };

  const subs = options?.userId
    ? await db.all<SubRow>('SELECT * FROM push_subscriptions WHERE user_id = ?', [options.userId])
    : await db.all<SubRow>('SELECT * FROM push_subscriptions');

  if (subs.length === 0) {
    return {
      sentCount: 0,
      removedExpired: 0,
      title: 'No subscribed devices',
      body: 'Enable Daily Sunset Alerts on your phone or desktop first.',
    };
  }

  const byUser = new Map<string, SubRow[]>();
  for (const s of subs) {
    const uid = s.user_id || 'legacy';
    const list = byUser.get(uid) ?? [];
    list.push(s);
    byUser.set(uid, list);
  }

  let sentCount = 0;
  let removedExpired = 0;
  let lastTitle = 'Sundown Reached!';
  let lastBody = 'Tap to open your Day-End Report.';

  for (const [uid, userSubs] of byUser.entries()) {
    const primaryTz = userSubs[0]?.timezone || 'America/Los_Angeles';
    const targetDate = getDateInTimezone(primaryTz);
    const [year, month] = targetDate.split('-').map(Number);
    const daysInMonth = new Date(year, month, 0).getDate();
    const monthStart = `${targetDate.slice(0, 7)}-01`;

    const dayTxs = await db.all<{ amount: number | string; is_excluded: number | string }>(
      'SELECT amount, is_excluded FROM transactions WHERE user_id = ? AND date = ?',
      [uid, targetDate]
    );
    const counted = dayTxs.filter((t) => Number(t.is_excluded) === 0);
    const dayTotal =
      Math.round(counted.reduce((sum, t) => sum + Number(t.amount), 0) * 100) / 100;

    const monthSumRow = await db.get<{ total: number | string }>(
      `SELECT COALESCE(SUM(amount), 0) as total
       FROM transactions
       WHERE user_id = ? AND date >= ? AND date <= ? AND is_excluded = 0`,
      [uid, monthStart, targetDate]
    );
    const monthSpent = Number(monthSumRow?.total ?? 0);
    const settings = await getSettings(uid);
    const dailyTarget = settings.dailyTargetOverride ?? settings.monthlyBudget / daysInMonth;
    const remainingJuiceDays =
      dailyTarget > 0
        ? Math.max(0, (settings.monthlyBudget - monthSpent) / dailyTarget).toFixed(1)
        : '0.0';

    const dayNum = Number(targetDate.slice(8, 10));
    const title = options?.isTest
      ? `S.S. Drake — Day ${dayNum} KopPad Check-In!`
      : `Sundown Reached — Day ${dayNum} Results Ready!`;

    const body =
      counted.length === 0
        ? `Zero purchases logged today ($0.00)! ${remainingJuiceDays} days of budget juice remaining. Tap to open your Day-End Report.`
        : `You made ${counted.length} purchase${counted.length === 1 ? '' : 's'} totaling $${dayTotal.toFixed(2)} today (${remainingJuiceDays}d of juice left). Tap to watch your Day-End tally!`;

    lastTitle = title;
    lastBody = body;

    const payload = JSON.stringify({
      title,
      body,
      url: `/?date=${targetDate}`,
      tag: `koppad-sunset-${targetDate}`,
    });

    let userSent = 0;
    for (const sub of userSubs) {
      try {
        await webpush.sendNotification(
          {
            endpoint: sub.endpoint,
            keys: {
              p256dh: sub.p256dh,
              auth: sub.auth,
            },
          },
          payload
        );
        sentCount++;
        userSent++;
      } catch (err) {
        const statusCode = (err as { statusCode?: number })?.statusCode;
        if (statusCode === 404 || statusCode === 410) {
          await removePushSubscription(sub.endpoint);
          removedExpired++;
        }
      }
    }

    await logSync(
      uid,
      options?.isTest ? 'push_test' : 'sunset_push',
      'success',
      userSent,
      0,
      `Sent Day ${dayNum} Sunset Push notification to ${userSent} device(s).`
    );
  }

  return { sentCount, removedExpired, title: lastTitle, body: lastBody };
}
