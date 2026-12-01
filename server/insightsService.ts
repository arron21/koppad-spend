import { db, getSettings } from './db.ts';
import type { PikminCategory } from './categorizer.ts';

interface TxItem {
  id: string;
  date: string;
  merchant: string;
  raw_description: string;
  amount: number;
  category: PikminCategory;
  card_type: 'credit' | 'debit' | 'cash';
  account_label: string;
}

export interface SavingsSuggestion {
  id: string;
  captain: 'alph' | 'brittany' | 'charlie';
  captainName: string;
  priority: 'high' | 'medium' | 'good';
  title: string;
  detail: string;
  estimatedMonthlySavings: number;
  category?: PikminCategory;
}

export interface MonthlyInsightsReport {
  month: string;
  previousMonth: string;
  daysInMonth: number;
  elapsedDays: number;
  isCurrentOrFutureMonth: boolean;
  overview: {
    monthSpent: number;
    monthlyBudget: number;
    dailyTarget: number;
    averageDailySpend: number;
    projectedMonthEnd: number;
    projectedVariance: number; // positive = projected savings under budget, negative = projected overspend
    previousMonthSpent: number;
    prevMonthSamePaceSpent: number;
    paceDeltaPercent: number | null; // vs prior month same day-of-month
    zeroSpendDays: number;
    overTargetDays: number;
    purchaseCount: number;
  };
  categories: Array<{
    category: PikminCategory;
    total: number;
    prevTotal: number;
    deltaDollars: number;
    deltaPercent: number | null;
    sharePercent: number;
    count: number;
  }>;
  weekdayAverages: Array<{
    dayIndex: number;
    label: string;
    averageSpend: number;
    totalSpend: number;
    dayCount: number;
  }>;
  weekendVsWeekday: {
    weekdayAvg: number;
    weekendAvg: number;
    weekendMultiplier: number;
  };
  topMerchants: Array<{
    merchant: string;
    category: PikminCategory;
    count: number;
    total: number;
    avgTicket: number;
  }>;
  smallHabitDrains: Array<{
    merchant: string;
    category: PikminCategory;
    count: number;
    total: number;
    avgTicket: number;
  }>;
  recurringCharges: Array<{
    merchant: string;
    category: PikminCategory;
    averageAmount: number;
    occurrences: number;
    lastDate: string;
  }>;
  sixMonthHistory: Array<{
    month: string;
    label: string;
    total: number;
    dining: number;
    shopping: number;
    groceries: number;
    home: number;
    self_care: number;
    bills: number;
    leisure: number;
  }>;
  suggestions: SavingsSuggestion[];
}

function getDaysInMonth(year: number, month1Based: number): number {
  return new Date(year, month1Based, 0).getDate();
}

function shiftMonth(monthStr: string, deltaMonths: number): string {
  const [y, m] = monthStr.split('-').map(Number);
  const dt = new Date(y, m - 1 + deltaMonths, 1);
  return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}`;
}

function formatShortMonth(monthStr: string): string {
  const [y, m] = monthStr.split('-').map(Number);
  return new Date(y, m - 1, 1).toLocaleDateString('en-US', { month: 'short' });
}

function getTodayIso(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

const SUBSCRIPTION_PATTERNS =
  /spotify|netflix|hulu|disney|youtube|apple\.com\/bill|icloud|google\s*one|amazon\s*prime|patreon|openai|chatgpt|claude|nyt|gym|planet\s*fitness|equinox|comcast|xfinity|verizon|t-mobile|at&t|adobe|playstation|xbox|nintendo\s*online|audible|substack/i;

const ALL_CATEGORIES: PikminCategory[] = [
  'dining',
  'shopping',
  'groceries',
  'home',
  'self_care',
  'bills',
  'leisure',
];

const CATEGORY_LABELS: Record<PikminCategory, string> = {
  dining: 'Dining & Coffee',
  shopping: 'Shopping & Tech',
  groceries: 'Groceries',
  home: 'Home',
  self_care: 'Self Care',
  bills: 'Bills & Transit',
  leisure: 'Fun & Travel',
};

export async function buildMonthlyInsights(
  userId: string,
  targetMonth?: string
): Promise<MonthlyInsightsReport> {
  const today = getTodayIso();
  const month =
    targetMonth && /^\d{4}-\d{2}$/.test(targetMonth) ? targetMonth : today.slice(0, 7);
  const previousMonth = shiftMonth(month, -1);
  const oldestMonth = shiftMonth(month, -5);

  const [year, mNum] = month.split('-').map(Number);
  const daysInMonth = getDaysInMonth(year, mNum);

  const [prevYear, prevMNum] = previousMonth.split('-').map(Number);
  const prevDaysInMonth = getDaysInMonth(prevYear, prevMNum);

  const rangeStart = `${oldestMonth}-01`;
  const rangeEnd = `${month}-${String(daysInMonth).padStart(2, '0')}`;

  const rawRows = await db.all<TxItem>(
    'SELECT * FROM transactions WHERE user_id = ? AND is_excluded = 0 AND date >= ? AND date <= ?',
    [userId, rangeStart, rangeEnd]
  );

  const rows: TxItem[] = rawRows.map((r) => ({
    ...r,
    amount: Number(r.amount),
  }));

  const settings = await getSettings(userId);
  const monthlyBudget = settings.monthlyBudget;
  const dailyTarget = round2(settings.dailyTargetOverride ?? monthlyBudget / daysInMonth);

  const currentMonthRows = rows.filter((r) => r.date.startsWith(month));
  const prevMonthRows = rows.filter((r) => r.date.startsWith(previousMonth));

  const isCurrentMonth = month === today.slice(0, 7);
  const isFutureMonth = month > today.slice(0, 7);
  const todayDayNum = Number(today.slice(8, 10));

  // Elapsed days for fair pacing calculation
  let elapsedDays = daysInMonth;
  if (isFutureMonth) {
    elapsedDays = 1;
  } else if (isCurrentMonth) {
    elapsedDays = Math.max(1, todayDayNum);
  }

  const monthSpent = round2(currentMonthRows.reduce((s, r) => s + r.amount, 0));
  const previousMonthSpent = round2(prevMonthRows.reduce((s, r) => s + r.amount, 0));

  const prevCutoffDay = Math.min(elapsedDays, prevDaysInMonth);
  const prevCutoffDate = `${previousMonth}-${String(prevCutoffDay).padStart(2, '0')}`;
  const prevMonthSamePaceSpent = round2(
    prevMonthRows
      .filter((r) => r.date <= prevCutoffDate)
      .reduce((s, r) => s + r.amount, 0)
  );

  const paceDeltaPercent =
    prevMonthSamePaceSpent > 5
      ? Math.round(((monthSpent - prevMonthSamePaceSpent) / prevMonthSamePaceSpent) * 100)
      : null;

  const averageDailySpend = round2(monthSpent / Math.max(1, elapsedDays));
  const projectedMonthEnd =
    isCurrentMonth && !isFutureMonth
      ? round2(averageDailySpend * daysInMonth)
      : monthSpent;
  const projectedVariance = round2(monthlyBudget - projectedMonthEnd);

  // Daily totals for zero-spend & over-target day counts + day-of-week averages
  const spendByDate = new Map<string, number>();
  for (const r of currentMonthRows) {
    spendByDate.set(r.date, (spendByDate.get(r.date) ?? 0) + r.amount);
  }

  let zeroSpendDays = 0;
  let overTargetDays = 0;
  const dowTotals = Array.from({ length: 7 }, () => ({ total: 0, count: 0 }));

  const daysToInspect = isFutureMonth ? 0 : elapsedDays;
  for (let d = 1; d <= daysToInspect; d++) {
    const iso = `${month}-${String(d).padStart(2, '0')}`;
    const dayAmt = round2(spendByDate.get(iso) ?? 0);
    if (dayAmt === 0) zeroSpendDays++;
    if (dayAmt > dailyTarget) overTargetDays++;

    const dow = new Date(year, mNum - 1, d).getDay(); // 0=Sun .. 6=Sat
    dowTotals[dow].total += dayAmt;
    dowTotals[dow].count += 1;
  }

  const dowNames = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const weekdayAverages = dowNames.map((label, idx) => {
    const bucket = dowTotals[idx];
    return {
      dayIndex: idx,
      label,
      averageSpend: bucket.count > 0 ? round2(bucket.total / bucket.count) : 0,
      totalSpend: round2(bucket.total),
      dayCount: bucket.count,
    };
  });

  // Weekend (Fri/Sat/Sun or Sat/Sun) vs Weekday (Mon-Thu)
  const monThu = [1, 2, 3, 4].reduce(
    (acc, idx) => ({
      total: acc.total + dowTotals[idx].total,
      count: acc.count + dowTotals[idx].count,
    }),
    { total: 0, count: 0 }
  );
  const friSun = [5, 6, 0].reduce(
    (acc, idx) => ({
      total: acc.total + dowTotals[idx].total,
      count: acc.count + dowTotals[idx].count,
    }),
    { total: 0, count: 0 }
  );
  const weekdayAvg = monThu.count > 0 ? round2(monThu.total / monThu.count) : 0;
  const weekendAvg = friSun.count > 0 ? round2(friSun.total / friSun.count) : 0;
  const weekendMultiplier =
    weekdayAvg > 0 ? Math.round((weekendAvg / weekdayAvg) * 100) / 100 : 1;

  // Category Breakdown vs Prior Month
  const categories = ALL_CATEGORIES.map((cat) => {
    const curItems = currentMonthRows.filter((r) => r.category === cat);
    const prevItems = prevMonthRows.filter((r) => r.category === cat);
    const total = round2(curItems.reduce((s, r) => s + r.amount, 0));
    const prevTotal = round2(prevItems.reduce((s, r) => s + r.amount, 0));
    const deltaDollars = round2(total - prevTotal);
    const deltaPercent =
      prevTotal > 5 ? Math.round(((total - prevTotal) / prevTotal) * 100) : null;
    const sharePercent = monthSpent > 0 ? Math.round((total / monthSpent) * 100) : 0;
    return {
      category: cat,
      total,
      prevTotal,
      deltaDollars,
      deltaPercent,
      sharePercent,
      count: curItems.length,
    };
  }).sort((a, b) => b.total - a.total);

  // Merchant aggregation for Top Merchants & Small Frequent Habit Drains (<$20 repeated)
  const merchantMap = new Map<
    string,
    { merchant: string; category: PikminCategory; count: number; total: number }
  >();
  for (const r of currentMonthRows) {
    const key = r.merchant.toLowerCase();
    const cur = merchantMap.get(key) ?? {
      merchant: r.merchant,
      category: r.category,
      count: 0,
      total: 0,
    };
    cur.count += 1;
    cur.total = round2(cur.total + r.amount);
    merchantMap.set(key, cur);
  }

  const allMerchants = Array.from(merchantMap.values()).map((m) => ({
    ...m,
    avgTicket: round2(m.total / Math.max(1, m.count)),
  }));

  const topMerchants = [...allMerchants]
    .sort((a, b) => b.total - a.total)
    .slice(0, 6);

  const smallHabitDrains = allMerchants
    .filter((m) => m.count >= 2 && m.avgTicket <= 22)
    .sort((a, b) => b.total - a.total)
    .slice(0, 5);

  // Recurring / Subscription Detection across 6-month history
  const historyByMerchant = new Map<
    string,
    {
      merchant: string;
      category: PikminCategory;
      amounts: number[];
      months: Set<string>;
      lastDate: string;
    }
  >();
  for (const r of rows) {
    const key = r.merchant.toLowerCase();
    const cur = historyByMerchant.get(key) ?? {
      merchant: r.merchant,
      category: r.category,
      amounts: [],
      months: new Set<string>(),
      lastDate: r.date,
    };
    cur.amounts.push(r.amount);
    cur.months.add(r.date.slice(0, 7));
    if (r.date > cur.lastDate) cur.lastDate = r.date;
    historyByMerchant.set(key, cur);
  }

  const recurringCharges: MonthlyInsightsReport['recurringCharges'] = [];
  for (const item of historyByMerchant.values()) {
    const avg = item.amounts.reduce((a, b) => a + b, 0) / item.amounts.length;
    const maxDiff = Math.max(...item.amounts.map((a) => Math.abs(a - avg)));
    const isConsistentMultiMonth = item.months.size >= 2 && maxDiff <= Math.max(2.5, avg * 0.12);
    const matchesKnownSub = SUBSCRIPTION_PATTERNS.test(item.merchant) && avg <= 220;

    if (isConsistentMultiMonth || matchesKnownSub) {
      recurringCharges.push({
        merchant: item.merchant,
        category: item.category,
        averageAmount: round2(avg),
        occurrences: item.amounts.length,
        lastDate: item.lastDate,
      });
    }
  }
  recurringCharges.sort((a, b) => b.averageAmount - a.averageAmount);

  // 6-Month Historical Bar Series
  const sixMonthHistory: MonthlyInsightsReport['sixMonthHistory'] = [];
  for (let offset = -5; offset <= 0; offset++) {
    const mKey = shiftMonth(month, offset);
    const mRows = rows.filter((r) => r.date.startsWith(mKey));
    const entry = {
      month: mKey,
      label: formatShortMonth(mKey),
      total: 0,
      dining: 0,
      shopping: 0,
      groceries: 0,
      home: 0,
      self_care: 0,
      bills: 0,
      leisure: 0,
    };
    for (const r of mRows) {
      entry[r.category] = round2(entry[r.category] + r.amount);
      entry.total = round2(entry.total + r.amount);
    }
    sixMonthHistory.push(entry);
  }

  // ======================================================
  // SMART MONEY-SAVING RECOMMENDATIONS ENGINE
  // ======================================================
  const suggestions: SavingsSuggestion[] = [];

  // 1. Monthly Pace / Budget Guardrail
  if (isCurrentMonth && projectedVariance < -25) {
    const overBy = Math.abs(projectedVariance);
    const daysLeft = Math.max(1, daysInMonth - elapsedDays);
    const safeDailyAllowance = round2(Math.max(0, (monthlyBudget - monthSpent) / daysLeft));
    suggestions.push({
      id: 'pace-correction',
      captain: 'charlie',
      captainName: 'Captain Charlie',
      priority: 'high',
      title: `Trim Daily Pace to Stay Within Your $${monthlyBudget.toFixed(0)} Hold`,
      detail: `At $${averageDailySpend.toFixed(2)}/day, you’re on pace to hit $${projectedMonthEnd.toFixed(0)} ($${overBy.toFixed(0)} above budget). Holding daily spend near $${safeDailyAllowance.toFixed(2)}/day for the remaining ${daysLeft} day${daysLeft === 1 ? '' : 's'} keeps your monthly rations intact.`,
      estimatedMonthlySavings: round2(overBy),
    });
  }

  // 2. Dining vs. Groceries Ratio Optimization
  const diningStat = categories.find((c) => c.category === 'dining');
  const groceryStat = categories.find((c) => c.category === 'groceries');
  if (diningStat && diningStat.total >= 60) {
    const diningProj = isCurrentMonth
      ? (diningStat.total / Math.max(1, elapsedDays)) * daysInMonth
      : diningStat.total;
    const diningRatio = diningStat.total / Math.max(1, (diningStat.total + (groceryStat?.total ?? 0)));
    if (diningRatio >= 0.45 || diningStat.sharePercent >= 28) {
      const estSave = round2(diningProj * 0.25);
      suggestions.push({
        id: 'dining-swap',
        captain: 'brittany',
        captainName: 'Brittany',
        priority: diningRatio >= 0.6 ? 'high' : 'medium',
        title: 'Swap 2 Dining/Takeout Runs per Week for Blue Pikmin Groceries',
        detail: `${CATEGORY_LABELS.dining} accounts for ${diningStat.sharePercent}% of your spend ($${diningStat.total.toFixed(2)} across ${diningStat.count} orders). Replacing just 1 in 4 restaurant/cafe runs with home-prepped meals cuts ~25% of dining drain.`,
        estimatedMonthlySavings: Math.max(18, estSave),
        category: 'dining',
      });
    }
  }

  // 3. Frequent Small Habit Drain (Coffee / Boba / Convenience runs)
  if (smallHabitDrains.length > 0) {
    const topHabit = smallHabitDrains[0];
    const monthlyHabitRate = isCurrentMonth
      ? (topHabit.total / Math.max(1, elapsedDays)) * daysInMonth
      : topHabit.total;
    const saveHalf = round2(monthlyHabitRate * 0.45);
    if (saveHalf >= 10) {
      suggestions.push({
        id: 'micro-habit',
        captain: 'alph',
        captainName: 'Alph',
        priority: 'medium',
        title: `Watch Repeat Micro-Purchases at ${topHabit.merchant}`,
        detail: `You visited ${topHabit.merchant} ${topHabit.count} times this month averaging $${topHabit.avgTicket.toFixed(2)} ($${topHabit.total.toFixed(2)} total so far). Skipping every other run saves ~$${saveHalf.toFixed(0)}/month without giving it up.`,
        estimatedMonthlySavings: saveHalf,
        category: topHabit.category,
      });
    }
  }

  // 4. Weekend Spend Surge Alert
  if (weekendMultiplier >= 1.35 && weekendAvg - weekdayAvg >= 12) {
    const weekendDaysPerMonth = 12; // ~12 Fri-Sun days
    const excessPerWeekendDay = weekendAvg - weekdayAvg;
    const potentialSave = round2(excessPerWeekendDay * weekendDaysPerMonth * 0.35);
    suggestions.push({
      id: 'weekend-cap',
      captain: 'charlie',
      captainName: 'Captain Charlie',
      priority: 'medium',
      title: `Set a Fri–Sun Weekend Cap (${weekendMultiplier.toFixed(1)}x Weekday Spend)`,
      detail: `Your Fri–Sun daily average ($${weekendAvg.toFixed(2)}) is ${weekendMultiplier.toFixed(1)}x higher than Mon–Thu ($${weekdayAvg.toFixed(2)}). Planning one low-cost or zero-spend weekend activity trims ~35% of that weekend surge.`,
      estimatedMonthlySavings: Math.max(15, potentialSave),
    });
  }

  // 5. Category Spike vs Previous Month
  const spikedCat = categories.find(
    (c) => c.deltaPercent !== null && c.deltaPercent >= 25 && c.deltaDollars >= 35
  );
  if (spikedCat) {
    suggestions.push({
      id: 'category-spike',
      captain: 'alph',
      captainName: 'Alph',
      priority: 'high',
      title: `${CATEGORY_LABELS[spikedCat.category]} Up +${spikedCat.deltaPercent}% vs. Last Month`,
      detail: `You’ve spent $${spikedCat.total.toFixed(2)} in ${CATEGORY_LABELS[spikedCat.category]} compared to $${spikedCat.prevTotal.toFixed(2)} last month (+$${spikedCat.deltaDollars.toFixed(2)}). Adding a 24-hour cooling-off rule before non-essential purchases here prevents impulse creep.`,
      estimatedMonthlySavings: round2(spikedCat.deltaDollars * 0.5),
      category: spikedCat.category,
    });
  }

  // 6. Recurring Bills & Subscriptions Audit
  if (recurringCharges.length > 0) {
    const totalRecurring = round2(
      recurringCharges.reduce((s, r) => s + r.averageAmount, 0)
    );
    const smallestOrMid =
      recurringCharges.find((r) => r.category === 'leisure') ||
      recurringCharges[recurringCharges.length - 1];
    suggestions.push({
      id: 'recurring-audit',
      captain: 'alph',
      captainName: 'Alph',
      priority: 'medium',
      title: `Audit ${recurringCharges.length} Detected Recurring / Utility Charge${recurringCharges.length === 1 ? '' : 's'}`,
      detail: `Detected ~$${totalRecurring.toFixed(2)}/mo in recurring bills/subscriptions (including ${recurringCharges
        .slice(0, 3)
        .map((r) => `${r.merchant} $${r.averageAmount.toFixed(2)}`)
        .join(', ')}). Rotating or canceling just one unused subscription saves every single month automatically.`,
      estimatedMonthlySavings: round2(Math.min(totalRecurring * 0.3, smallestOrMid.averageAmount || 15)),
      category: smallestOrMid.category,
    });
  }

  // 7. Zero-Spend Ration Conservation Streak Challenge
  const targetZeroDays = Math.max(6, Math.round(daysInMonth * 0.25));
  if (zeroSpendDays < targetZeroDays && averageDailySpend > 0) {
    const extraZeroDays = Math.min(4, targetZeroDays - zeroSpendDays);
    const estSave = round2(extraZeroDays * Math.min(averageDailySpend, dailyTarget) * 0.75);
    suggestions.push({
      id: 'zero-spend-challenge',
      captain: 'brittany',
      captainName: 'Brittany',
      priority: suggestions.length === 0 ? 'good' : 'medium',
      title: `Aim for ${extraZeroDays} More “Zero-Spend” Conservation Day${extraZeroDays === 1 ? '' : 's'}`,
      detail: `You’ve logged ${zeroSpendDays} zero-spend day${zeroSpendDays === 1 ? '' : 's'} so far this month. Picking one fixed weekday (like Tuesday or Wednesday) as a Zero-Card-Spend day builds effortless buffer in your Budget Juice bottles!`,
      estimatedMonthlySavings: Math.max(20, estSave),
    });
  }

  // Positive reinforcement if well under budget!
  if (projectedVariance >= 50 && currentMonthRows.length > 0) {
    suggestions.unshift({
      id: 'on-track-surplus',
      captain: 'brittany',
      captainName: 'Brittany',
      priority: 'good',
      title: `On Track to Save $${projectedVariance.toFixed(0)} Under Budget This Month!`,
      detail: `Your current daily burn ($${averageDailySpend.toFixed(2)}/day) is beating your $${dailyTarget.toFixed(2)} daily ration target. Consider auto-transferring $${Math.round(projectedVariance * 0.75)} into high-yield savings at month-end to lock in the win!`,
      estimatedMonthlySavings: projectedVariance,
    });
  }

  return {
    month,
    previousMonth,
    daysInMonth,
    elapsedDays,
    isCurrentOrFutureMonth: isCurrentMonth || isFutureMonth,
    overview: {
      monthSpent,
      monthlyBudget,
      dailyTarget,
      averageDailySpend,
      projectedMonthEnd,
      projectedVariance,
      previousMonthSpent,
      prevMonthSamePaceSpent,
      paceDeltaPercent,
      zeroSpendDays,
      overTargetDays,
      purchaseCount: currentMonthRows.length,
    },
    categories,
    weekdayAverages,
    weekendVsWeekday: {
      weekdayAvg,
      weekendAvg,
      weekendMultiplier,
    },
    topMerchants,
    smallHabitDrains,
    recurringCharges: recurringCharges.slice(0, 8),
    sixMonthHistory,
    suggestions: suggestions.slice(0, 6),
  };
}
