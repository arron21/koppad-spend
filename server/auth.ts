import crypto from 'node:crypto';
import type { Request, Response, NextFunction } from 'express';
import { claimLegacyDataForFirstUser, db, getPostgresUrl } from './db.ts';

const COOKIE_NAME = 'koppad_session';
const SESSION_MAX_AGE_SECONDS = 60 * 60 * 24 * 30; // 30 days

export interface PublicUser {
  id: string;
  email: string;
  displayName: string;
  createdAt?: string;
}

declare global {
  namespace Express {
    interface Request {
      user?: PublicUser;
    }
  }
}

// In-memory brute-force rate limiter per IP
const failedAttempts = new Map<string, { count: number; resetAt: number }>();

function getLegacyConfiguredPassword(): string {
  return (
    process.env.APP_PASSWORD ||
    process.env.KOPPAD_PASSWORD ||
    process.env.PASSWORD ||
    ''
  ).trim();
}

export function isAuthEnabled(): boolean {
  return true;
}

function getSigningSecret(): string {
  const explicit = (process.env.AUTH_SECRET || process.env.SESSION_SECRET || '').trim();
  if (explicit) return explicit;
  // Deterministic signing secret across serverless cold starts even when AUTH_SECRET isn't set
  return crypto
    .createHash('sha256')
    .update(
      `koppad-user-session-v2:${getLegacyConfiguredPassword()}:${process.env.PLAID_SECRET || ''}:${
        getPostgresUrl() || 'local-sqlite'
      }`
    )
    .digest('hex');
}

function getCandidateEncryptionKeys(): Buffer[] {
  const candidates = [
    process.env.TOKEN_ENCRYPTION_KEY,
    process.env.AUTH_SECRET,
    getLegacyConfiguredPassword(),
    process.env.PLAID_SECRET,
    getPostgresUrl(),
    'koppad-local-dev-vault',
  ];
  const keys: Buffer[] = [];
  const seen = new Set<string>();
  for (const raw of candidates) {
    const trimmed = (raw || '').trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    keys.push(crypto.createHash('sha256').update(`koppad-vault-v1:${trimmed}`).digest());
  }
  return keys;
}

export function encryptSensitiveToken(plainText: string | null | undefined): string | null {
  if (!plainText) return null;
  if (plainText.startsWith('enc:v1:')) return plainText;
  const [primaryKey] = getCandidateEncryptionKeys();
  if (!primaryKey) return plainText;
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', primaryKey, iv);
  const encrypted = Buffer.concat([cipher.update(plainText, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `enc:v1:${iv.toString('base64url')}.${tag.toString('base64url')}.${encrypted.toString('base64url')}`;
}

export function decryptSensitiveToken(stored: string | null | undefined): string | null {
  if (!stored) return null;
  if (!stored.startsWith('enc:v1:')) return stored;
  const parts = stored.slice('enc:v1:'.length).split('.');
  if (parts.length !== 3) {
    throw new Error('Malformed encrypted Plaid token.');
  }
  const iv = Buffer.from(parts[0], 'base64url');
  const tag = Buffer.from(parts[1], 'base64url');
  const ciphertext = Buffer.from(parts[2], 'base64url');

  for (const key of getCandidateEncryptionKeys()) {
    try {
      const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
      decipher.setAuthTag(tag);
      const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
      return decrypted.toString('utf8');
    } catch {
      // Try next candidate key
    }
  }
  throw new Error('Unable to decrypt stored Plaid access token.');
}

// ======================================================
// PASSWORD HASHING (Node built-in crypto.scrypt)
// ======================================================
function scryptAsync(password: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    crypto.scrypt(password, salt, 64, { N: 16384, r: 8, p: 1 }, (err, derivedKey) => {
      if (err) reject(err);
      else resolve(derivedKey);
    });
  });
}

export async function hashUserPassword(password: string): Promise<string> {
  const salt = crypto.randomBytes(16);
  const derived = await scryptAsync(password, salt);
  return `scrypt$${salt.toString('base64url')}$${derived.toString('base64url')}`;
}

export async function verifyUserPassword(
  password: string,
  storedHash: string
): Promise<boolean> {
  const parts = storedHash.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const salt = Buffer.from(parts[1], 'base64url');
  const expected = Buffer.from(parts[2], 'base64url');
  const actual = await scryptAsync(password, salt);
  if (actual.length !== expected.length) return false;
  return crypto.timingSafeEqual(actual, expected);
}

// ======================================================
// USER REGISTRATION & LOGIN
// ======================================================
export function normalizeEmail(raw: unknown): string {
  return typeof raw === 'string' ? raw.trim().toLowerCase() : '';
}

export async function hasAnyRegisteredUsers(): Promise<boolean> {
  const row = await db.get<{ c: number | string }>('SELECT COUNT(*) as c FROM users');
  return Number(row?.c ?? 0) > 0;
}

export async function registerUser(input: {
  email: string;
  password: string;
  displayName?: string;
}): Promise<PublicUser> {
  const email = normalizeEmail(input.email);
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 160) {
    throw new Error('Please enter a valid email address.');
  }
  if (typeof input.password !== 'string' || input.password.length < 8) {
    throw new Error('Password must be at least 8 characters long.');
  }

  const existing = await db.get<{ id: string }>('SELECT id FROM users WHERE email = ?', [email]);
  if (existing) {
    throw new Error('An account with this email already exists. Please sign in instead.');
  }

  const hadUsersBefore = await hasAnyRegisteredUsers();
  const userId = `usr_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
  const fallbackName = email.split('@')[0].slice(0, 40);
  const displayName =
    typeof input.displayName === 'string' && input.displayName.trim()
      ? input.displayName.trim().slice(0, 50)
      : fallbackName;
  const passwordHash = await hashUserPassword(input.password);
  const now = new Date().toISOString();

  await db.run(
    `INSERT INTO users (id, email, display_name, password_hash, created_at)
     VALUES (?, ?, ?, ?, ?)`,
    [userId, email, displayName, passwordHash, now]
  );

  // If this is the very first user on the database, seamlessly migrate pre-existing
  // single-user transactions, linked Plaid cards, notes, and budget settings to them!
  if (!hadUsersBefore) {
    await claimLegacyDataForFirstUser(userId);
  }

  return {
    id: userId,
    email,
    displayName,
    createdAt: now,
  };
}

export async function authenticateUser(input: {
  email: string;
  password: string;
}): Promise<PublicUser | null> {
  const email = normalizeEmail(input.email);
  if (!email || typeof input.password !== 'string' || !input.password) {
    return null;
  }

  const row = await db.get<{
    id: string;
    email: string;
    display_name: string;
    password_hash: string;
    created_at: string;
  }>('SELECT * FROM users WHERE email = ?', [email]);

  if (!row) return null;
  const valid = await verifyUserPassword(input.password, row.password_hash);
  if (!valid) return null;

  return {
    id: row.id,
    email: row.email,
    displayName: row.display_name || row.email.split('@')[0],
    createdAt: row.created_at,
  };
}

// ======================================================
// SIGNED HTTPONLY SESSION COOKIES
// ======================================================
export function createUserSessionToken(user: PublicUser): string {
  const exp = Math.floor(Date.now() / 1000) + SESSION_MAX_AGE_SECONDS;
  const payload = Buffer.from(
    JSON.stringify({
      uid: user.id,
      email: user.email,
      exp,
    }),
    'utf8'
  ).toString('base64url');
  const sig = crypto
    .createHmac('sha256', getSigningSecret())
    .update(payload)
    .digest('base64url');
  return `${payload}.${sig}`;
}

function decodeSessionUserId(token: string | undefined): string | null {
  if (!token || !token.includes('.')) return null;
  const [payload, sig] = token.split('.');
  if (!payload || !sig) return null;

  const expectedSig = crypto
    .createHmac('sha256', getSigningSecret())
    .update(payload)
    .digest('base64url');

  const bufA = Buffer.from(sig);
  const bufB = Buffer.from(expectedSig);
  if (bufA.length !== bufB.length || !crypto.timingSafeEqual(bufA, bufB)) {
    return null;
  }

  try {
    const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as {
      uid?: string;
      exp?: number;
    };
    if (!parsed.uid || !parsed.exp || parsed.exp < Math.floor(Date.now() / 1000)) {
      return null;
    }
    return parsed.uid;
  } catch {
    return null;
  }
}

export function parseCookies(cookieHeader?: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) out[k] = decodeURIComponent(v);
  }
  return out;
}

export async function getAuthenticatedUser(req: Request): Promise<PublicUser | null> {
  const cookies = parseCookies(req.headers.cookie);
  const uid = decodeSessionUserId(cookies[COOKIE_NAME]);
  if (!uid) return null;

  const row = await db.get<{
    id: string;
    email: string;
    display_name: string;
    created_at: string;
  }>('SELECT id, email, display_name, created_at FROM users WHERE id = ?', [uid]);

  if (!row) return null;
  return {
    id: row.id,
    email: row.email,
    displayName: row.display_name || row.email.split('@')[0],
    createdAt: row.created_at,
  };
}

export function setSessionCookie(res: Response, token: string): void {
  const secure = Boolean(process.env.VERCEL || process.env.NODE_ENV === 'production');
  const parts = [
    `${COOKIE_NAME}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${SESSION_MAX_AGE_SECONDS}`,
  ];
  if (secure) parts.push('Secure');
  res.setHeader('Set-Cookie', parts.join('; '));
}

export function clearSessionCookie(res: Response): void {
  const secure = Boolean(process.env.VERCEL || process.env.NODE_ENV === 'production');
  const parts = [`${COOKIE_NAME}=`, 'Path=/', 'HttpOnly', 'SameSite=Lax', 'Max-Age=0'];
  if (secure) parts.push('Secure');
  res.setHeader('Set-Cookie', parts.join('; '));
}

export function checkLoginRateLimit(ip: string): { allowed: boolean; retryAfterSec: number } {
  const now = Date.now();
  const entry = failedAttempts.get(ip);
  if (!entry || entry.resetAt <= now) {
    return { allowed: true, retryAfterSec: 0 };
  }
  if (entry.count >= 10) {
    return { allowed: false, retryAfterSec: Math.ceil((entry.resetAt - now) / 1000) };
  }
  return { allowed: true, retryAfterSec: 0 };
}

export function recordFailedLogin(ip: string): void {
  const now = Date.now();
  const windowMs = 5 * 60 * 1000;
  const entry = failedAttempts.get(ip);
  if (!entry || entry.resetAt <= now) {
    failedAttempts.set(ip, { count: 1, resetAt: now + windowMs });
  } else {
    entry.count += 1;
  }
}

export function clearFailedLogin(ip: string): void {
  failedAttempts.delete(ip);
}

export async function requireAuthMiddleware(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const user = await getAuthenticatedUser(req);
    if (user) {
      req.user = user;
      next();
      return;
    }
    res.status(401).json({
      error: 'Please sign in to access your KopPad Ledger.',
      locked: true,
    });
  } catch (err) {
    res.status(500).json({
      error: err instanceof Error ? err.message : 'Authentication check failed',
    });
  }
}
