import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import cors from 'cors';
import express, { Router, type NextFunction, type Request, type Response } from 'express';
import mammoth from 'mammoth';
import multer from 'multer';
import { customAlphabet } from 'nanoid';
import sharp from 'sharp';
import ExcelJS from 'exceljs';
import { z } from 'zod';

sharp.cache(false);
sharp.concurrency(2);

let cachedMupdf: any = null;
async function getMupdfModule(): Promise<any> {
  if (!cachedMupdf) {
    cachedMupdf = await import('mupdf');
  }
  return cachedMupdf;
}

const SERVER_DIR = path.dirname(fileURLToPath(import.meta.url));
const execFileAsync = promisify(execFile);

function loadDotEnvFile(): void {
  const candidates = [
    path.resolve(SERVER_DIR, '../.env'),
    path.resolve(process.cwd(), '.env'),
  ];
  for (const envPath of candidates) {
    try {
      if (!fsSync.existsSync(envPath)) continue;
      const content = fsSync.readFileSync(envPath, 'utf-8');
      for (const rawLine of content.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line || line.startsWith('#')) continue;
        const eqIdx = line.indexOf('=');
        if (eqIdx <= 0) continue;
        const key = line.slice(0, eqIdx).trim();
        let val = line.slice(eqIdx + 1).trim();
        if (
          (val.startsWith('"') && val.endsWith('"')) ||
          (val.startsWith("'") && val.endsWith("'"))
        ) {
          val = val.slice(1, -1);
        }
        if (key && process.env[key] === undefined) {
          process.env[key] = val;
        }
      }
      break;
    } catch {
      // Okunamayan .env dosyası yoksayılır
    }
  }
}

loadDotEnvFile();

const DEFAULT_GOOGLE_CLIENT_ID = '';

export function extractCleanGoogleClientId(raw?: string): string {
  if (!raw || typeof raw !== 'string') return '';
  const m = raw.match(/([0-9]+-[a-zA-Z0-9_]+\.apps\.googleusercontent\.com)/i);
  return m ? m[1] : '';
}

export function getEffectiveGoogleClientId(dbClientId?: string): string {
  return (
    extractCleanGoogleClientId(process.env.GOOGLE_CLIENT_ID) ||
    extractCleanGoogleClientId(dbClientId) ||
    ''
  );
}

export function getEffectiveJwtSecret(dbSecret: string): string {
  const envSecret = process.env.JWT_SECRET?.trim();
  if (envSecret && envSecret.length >= 16) return envSecret;
  return dbSecret;
}

// ============================================================================
// 1. TİPLER VE ŞEMALAR (TYPES & SCHEMAS)
// ============================================================================

export const PaperSizeSchema = z.enum(['A4', 'A3']);
export type PaperSize = z.infer<typeof PaperSizeSchema>;

export const HotspotShapeSchema = z.enum(['rect', 'ellipse', 'pin']);
export type HotspotShape = z.infer<typeof HotspotShapeSchema>;

export const HotspotSchema = z.object({
  id: z.string().min(1),
  shape: HotspotShapeSchema.default('rect'),
  x: z.number().min(0).max(100),
  y: z.number().min(0).max(100),
  width: z.number().min(0).max(100),
  height: z.number().min(0).max(100),
  title: z.string().max(120).optional(),
  message: z.string().min(1, 'Uyarı metni boş bırakılamaz').max(500),
});

export type Hotspot = z.infer<typeof HotspotSchema>;

export interface PageItem {
  id: string;
  orderIndex: number;
  imageUrl: string;
  thumbnailUrl: string;
  naturalWidth: number;
  naturalHeight: number;
  paperSize: PaperSize;
  sourceFileName: string;
  hotspots: Hotspot[];
  createdAt: string;
}

export interface FolderItem {
  id: string;
  ownerId: string;
  title: string;
  description?: string;
  category?: string;
  isPublished: boolean;
  shareToken: string;
  sharePin?: string;
  viewCount: number;
  orderIndex: number;
  createdAt: string;
  updatedAt: string;
  pages: PageItem[];
}

export interface LegalConsentRecord {
  accepted: boolean;
  acceptedAt: string;
  acceptedAtTr: string;
  termsVersion: string;
  kvkkVersion: string;
  termsSha256: string;
  kvkkSha256: string;
  ipAddress: string;
  userAgent: string;
  acceptLanguage?: string;
  authMethod: 'email' | 'google' | 'setup';
  macAddressNote: 'unavailable_over_http_l2';
}

export interface UserItem {
  id: string;
  username: string;
  email?: string;
  displayName: string;
  workspaceTitle: string;
  workspaceSubtitle: string;
  workspaceSlug: string;
  shareToken: string;
  workspacePin?: string;
  passwordHash?: string;
  authProvider: 'local' | 'google';
  googleSub?: string;
  avatarUrl?: string;
  role: 'superadmin' | 'user';
  tokenVersion?: number;
  emailVerified?: boolean;
  emailVerifyTokenHash?: string;
  emailVerifyExpiresAt?: string;
  passwordResetTokenHash?: string;
  passwordResetExpiresAt?: string;
  deleteAccountTokenHash?: string;
  deleteAccountExpiresAt?: string;
  legalConsent?: LegalConsentRecord;
  createdAt: string;
}

export interface SystemSettings {
  jwtSecret: string;
  googleClientId?: string;
  allowPublicRegistration: boolean;
}

export interface DatabaseSchema {
  version: number;
  settings: SystemSettings;
  users: UserItem[];
  folders: FolderItem[];
}

export type SafeUser = Omit<
  UserItem,
  | 'passwordHash'
  | 'emailVerifyTokenHash'
  | 'emailVerifyExpiresAt'
  | 'passwordResetTokenHash'
  | 'passwordResetExpiresAt'
  | 'deleteAccountTokenHash'
  | 'deleteAccountExpiresAt'
  | 'googleSub'
> & {
  hasPassword: boolean;
  emailVerified: boolean;
  needsLegalConsent: boolean;
};

export interface AuthenticatedRequest extends Request {
  authUser?: UserItem;
}

export type ErrorCode =
  | 'UNSUPPORTED_FORMAT'
  | 'FILE_TOO_LARGE'
  | 'LIBREOFFICE_MISSING'
  | 'CONVERSION_FAILED'
  | 'NOT_FOUND'
  | 'VALIDATION_ERROR'
  | 'UNAUTHORIZED'
  | 'FORBIDDEN'
  | 'CONFLICT'
  | 'RATE_LIMITED'
  | 'EMAIL_NOT_VERIFIED'
  | 'CONSENT_REQUIRED'
  | 'SERVICE_UNAVAILABLE';

export class AppError extends Error {
  public readonly statusCode: number;
  public readonly code: ErrorCode;

  constructor(code: ErrorCode, message: string, statusCode = 400) {
    super(message);
    this.code = code;
    this.statusCode = statusCode;
    Object.setPrototypeOf(this, AppError.prototype);
  }
}

// ============================================================================
// 2. KİMLİK VE TOKEN ÜRETİCİLERİ (ID & CRYPTO HELPERS)
// ============================================================================

const nanoid = customAlphabet('0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz', 10);
const shortTokenGen = customAlphabet('0123456789abcdefghijklmnopqrstuvwxyz', 8);
const hashGen = customAlphabet('0123456789abcdef', 6);

export const createFolderId = () => `fld_${nanoid()}`;
export const createPageId = () => `pg_${nanoid()}`;
export const createHotspotId = () => `hs_${nanoid()}`;
export const createUserId = () => `usr_${nanoid()}`;
export const createWorkspaceShareToken = () => `ws_${shortTokenGen()}`;
export const createFolderShareToken = () => `f_${shortTokenGen()}`;
export const createShortHash = () => hashGen();

const TR_CHAR_MAP: Record<string, string> = {
  ç: 'c',
  Ç: 'c',
  ğ: 'g',
  Ğ: 'g',
  ı: 'i',
  İ: 'i',
  ö: 'o',
  Ö: 'o',
  ş: 's',
  Ş: 's',
  ü: 'u',
  Ü: 'u',
};

export function slugifyText(input: string, fallback = 'masa'): string {
  const mapped = input
    .split('')
    .map((ch) => TR_CHAR_MAP[ch] ?? ch)
    .join('')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return mapped || fallback;
}

export function generateUniqueWorkspaceSlug(
  desired: string,
  users: UserItem[],
  excludeUserId?: string
): string {
  const base = slugifyText(desired, 'calisma-alani');
  const taken = new Set(
    users.filter((u) => u.id !== excludeUserId).map((u) => u.workspaceSlug.toLowerCase())
  );
  if (!taken.has(base)) return base;
  let counter = 2;
  while (taken.has(`${base}-${counter}`)) {
    counter++;
  }
  return `${base}-${counter}`;
}

export function generateUniqueUsername(
  desired: string,
  users: UserItem[],
  excludeUserId?: string
): string {
  const mapped = desired
    .split('')
    .map((ch) => TR_CHAR_MAP[ch] ?? ch)
    .join('')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9._-]+/g, '.')
    .replace(/\.{2,}/g, '.')
    .replace(/^[._-]+|[._-]+$/g, '')
    .slice(0, 48);

  const base = mapped.length >= 3 ? mapped : 'kullanici';
  const taken = new Set(
    users.filter((u) => u.id !== excludeUserId).map((u) => u.username.toLowerCase())
  );
  if (!taken.has(base)) return base;
  let counter = 2;
  while (taken.has(`${base}${counter}`)) {
    counter++;
  }
  return `${base}${counter}`;
}

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

export function verifyPassword(password: string, storedHash: string): boolean {
  const parts = storedHash.split(':');
  if (parts.length !== 2) return false;
  const [salt, keyHex] = parts;
  if (!salt || !keyHex) return false;
  try {
    const keyBuf = Buffer.from(keyHex, 'hex');
    const derivedBuf = crypto.scryptSync(password, salt, 64);
    if (keyBuf.length !== derivedBuf.length) return false;
    return crypto.timingSafeEqual(keyBuf, derivedBuf);
  } catch {
    return false;
  }
}

const DUMMY_PASSWORD_HASH = hashPassword(crypto.randomBytes(24).toString('hex'));

interface TokenPayload {
  sub: string;
  role: 'superadmin' | 'user';
  tv?: number;
  iat: number;
  exp: number;
}

function base64UrlEncode(input: string | Buffer): string {
  return Buffer.from(input).toString('base64url');
}

function base64UrlDecode(input: string): string {
  return Buffer.from(input, 'base64url').toString('utf8');
}

export function signToken(user: UserItem, secret: string): string {
  const header = base64UrlEncode(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const nowSec = Math.floor(Date.now() / 1000);
  const payloadObj: TokenPayload = {
    sub: user.id,
    role: user.role,
    tv: user.tokenVersion ?? 1,
    iat: nowSec,
    exp: nowSec + 60 * 60 * 24 * 7, // 7 gün
  };
  const payload = base64UrlEncode(JSON.stringify(payloadObj));
  const data = `${header}.${payload}`;
  const sig = crypto.createHmac('sha256', secret).update(data).digest('base64url');
  return `${data}.${sig}`;
}

export function verifyToken(token: string, secret: string): TokenPayload | null {
  try {
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    const [header, payload, sig] = parts;
    const parsedHeader = JSON.parse(base64UrlDecode(header)) as { alg?: unknown; typ?: unknown } | null;
    if (!parsedHeader || parsedHeader.alg !== 'HS256' || parsedHeader.typ !== 'JWT') {
      return null;
    }
    const data = `${header}.${payload}`;
    const expectedSig = crypto.createHmac('sha256', secret).update(data).digest('base64url');
    const sigBuf = Buffer.from(sig);
    const expectedBuf = Buffer.from(expectedSig);
    if (sigBuf.length !== expectedBuf.length) return null;
    if (!crypto.timingSafeEqual(sigBuf, expectedBuf)) return null;

    const parsed = JSON.parse(base64UrlDecode(payload)) as TokenPayload;
    if (!parsed || !parsed.sub || typeof parsed.exp !== 'number') return null;
    if (parsed.exp < Math.floor(Date.now() / 1000)) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function safeCompareString(a: string, b: string): boolean {
  const digestA = crypto.createHash('sha256').update(String(a), 'utf8').digest();
  const digestB = crypto.createHash('sha256').update(String(b), 'utf8').digest();
  return crypto.timingSafeEqual(digestA, digestB);
}

const SAFE_SEGMENT_RE = /^[a-zA-Z0-9_-]{2,80}$/;

export function assertSafePathSegment(segment: string, label = 'kimlik'): string {
  if (!segment || typeof segment !== 'string' || !SAFE_SEGMENT_RE.test(segment)) {
    throw new AppError('VALIDATION_ERROR', `Geçersiz ${label} formatı.`, 400);
  }
  return segment;
}

export function resolveSafeMediaPath(rootDir: string, ...parts: string[]): string {
  const normalizedRoot = path.resolve(rootDir);
  const resolved = path.resolve(normalizedRoot, ...parts);
  if (resolved !== normalizedRoot && !resolved.startsWith(normalizedRoot + path.sep)) {
    throw new AppError('FORBIDDEN', 'Geçersiz dosya yolu erişimi engellendi.', 403);
  }
  return resolved;
}

const LEGAL_TERMS_VERSION = '2026-12-08-v1';
const LEGAL_KVKK_VERSION = '2026-12-08-v1';

export function hasValidLegalConsent(user: Pick<UserItem, 'legalConsent'>): boolean {
  return Boolean(
    user.legalConsent?.accepted === true &&
      user.legalConsent.termsVersion === LEGAL_TERMS_VERSION &&
      user.legalConsent.kvkkVersion === LEGAL_KVKK_VERSION
  );
}

export function sanitizeUser(user: UserItem): SafeUser {
  const {
    passwordHash,
    emailVerifyTokenHash,
    emailVerifyExpiresAt,
    passwordResetTokenHash,
    passwordResetExpiresAt,
    deleteAccountTokenHash,
    deleteAccountExpiresAt,
    googleSub,
    ...safe
  } = user;
  void emailVerifyTokenHash;
  void emailVerifyExpiresAt;
  void passwordResetTokenHash;
  void passwordResetExpiresAt;
  void deleteAccountTokenHash;
  void deleteAccountExpiresAt;
  void googleSub;
  return {
    ...safe,
    hasPassword: Boolean(passwordHash),
    emailVerified: user.emailVerified !== false,
    needsLegalConsent: !hasValidLegalConsent(user),
  };
}

// ============================================================================
// 3. VERİTABANI VE DEPOLAMA KATMANI (JSON STORE + OTOMATİK GÖÇ)
// ============================================================================

export const STORAGE_ROOT = path.resolve(SERVER_DIR, '../storage');
export const DATA_DIR = path.join(STORAGE_ROOT, 'data');
export const MEDIA_DIR = path.join(STORAGE_ROOT, 'media');
export const FOLDERS_MEDIA_DIR = path.join(MEDIA_DIR, 'folders');
const DB_PATH = path.join(DATA_DIR, 'db.json');
const CONSENT_AUDIT_PATH = path.join(DATA_DIR, 'consent-audit.jsonl');

let writeQueue: Promise<void> = Promise.resolve();

async function ensureDirectories(): Promise<void> {
  await fs.mkdir(DATA_DIR, { recursive: true });
  await fs.mkdir(FOLDERS_MEDIA_DIR, { recursive: true });
}

function normalizeDbStructure(rawParsed: Partial<DatabaseSchema> | null | undefined): {
  db: DatabaseSchema;
  changed: boolean;
} {
  let changed = false;

  const settings: SystemSettings = {
    jwtSecret:
      rawParsed?.settings?.jwtSecret && rawParsed.settings.jwtSecret.length >= 16
        ? rawParsed.settings.jwtSecret
        : (() => {
            changed = true;
            return crypto.randomBytes(32).toString('hex');
          })(),
    googleClientId:
      extractCleanGoogleClientId(rawParsed?.settings?.googleClientId) || DEFAULT_GOOGLE_CLIENT_ID,
    allowPublicRegistration:
      typeof rawParsed?.settings?.allowPublicRegistration === 'boolean'
        ? rawParsed.settings.allowPublicRegistration
        : (() => {
            changed = true;
            return true;
          })(),
  };

  if (!rawParsed?.settings) {
    changed = true;
  }

  const users: UserItem[] = Array.isArray(rawParsed?.users)
    ? rawParsed!.users.map((u) => {
        const shareToken = u.shareToken || (() => {
          changed = true;
          return createWorkspaceShareToken();
        })();
        const workspaceSlug = u.workspaceSlug || (() => {
          changed = true;
          return slugifyText(u.displayName || u.username || 'calisma-alani');
        })();
        return {
          ...u,
          shareToken,
          workspaceSlug,
          workspaceTitle: u.workspaceTitle || 'Resmi Başvuru Dosyası Rehberleri',
          workspaceSubtitle:
            u.workspaceSubtitle || 'Başvuru öncesinde fiziksel dosya dizilimini ve kritik uyarıları inceleyin.',
          authProvider: u.authProvider || 'local',
          role: u.role || 'user',
        };
      })
    : (() => {
        changed = true;
        return [];
      })();

  const defaultOwnerId = users.find((u) => u.role === 'superadmin')?.id || users[0]?.id || '';

  const folders: FolderItem[] = Array.isArray(rawParsed?.folders)
    ? rawParsed!.folders.map((f) => {
        const ownerId =
          f.ownerId !== undefined
            ? f.ownerId
            : (() => {
                changed = true;
                return defaultOwnerId;
              })();
        const isPublished =
          typeof f.isPublished === 'boolean'
            ? f.isPublished
            : (() => {
                changed = true;
                return true;
              })();
        const shareToken =
          f.shareToken ||
          (() => {
            changed = true;
            return createFolderShareToken();
          })();
        const viewCount =
          typeof f.viewCount === 'number'
            ? f.viewCount
            : (() => {
                changed = true;
                return 0;
              })();

        return {
          ...f,
          ownerId: ownerId || defaultOwnerId,
          isPublished,
          shareToken,
          viewCount,
          pages: Array.isArray(f.pages) ? f.pages : [],
        };
      })
    : (() => {
        changed = true;
        return [];
      })();

  const version = rawParsed?.version && rawParsed.version >= 2 ? rawParsed.version : (() => {
    changed = true;
    return 2;
  })();

  return {
    db: {
      version,
      settings,
      users,
      folders,
    },
    changed,
  };
}

async function writeDbAtomic(db: DatabaseSchema): Promise<void> {
  const tmpPath = `${DB_PATH}.tmp.${Date.now()}.${Math.random().toString(16).slice(2, 6)}`;
  await fs.writeFile(tmpPath, JSON.stringify(db, null, 2), { encoding: 'utf-8', mode: 0o600 });
  await fs.rename(tmpPath, DB_PATH);
}

export async function readDb(): Promise<DatabaseSchema> {
  await ensureDirectories();
  try {
    const raw = await fs.readFile(DB_PATH, 'utf-8');
    const parsed = JSON.parse(raw) as Partial<DatabaseSchema>;
    const { db, changed } = normalizeDbStructure(parsed);
    if (changed) {
      await writeDbAtomic(db).catch(() => {});
    }
    return db;
  } catch (err: any) {
    if (err.code === 'ENOENT') {
      const { db } = normalizeDbStructure({
        version: 2,
        users: [],
        folders: [],
      });
      await writeDbAtomic(db);
      return db;
    }
    throw err;
  }
}

export async function mutateDb<T>(mutator: (db: DatabaseSchema) => Promise<T> | T): Promise<T> {
  let result!: T;
  let error: unknown;

  const task = writeQueue.then(async () => {
    try {
      const db = await readDb();
      result = await mutator(db);
      await writeDbAtomic(db);
    } catch (e) {
      error = e;
    }
  });

  writeQueue = task.catch(() => {});
  await task;

  if (error) {
    throw error;
  }
  return result;
}

// ============================================================================
// 4. EVRAK GÖRSEL İŞLEME VE DÖNÜŞTÜRME HATTI (INGEST PIPELINE)
// ============================================================================

export interface ProcessedPageImage {
  imageUrl: string;
  thumbnailUrl: string;
  naturalWidth: number;
  naturalHeight: number;
}

const SHARP_MAX_INPUT_PIXELS = 100_000_000;
const MAX_FILES_PER_UPLOAD_BASE = 40;
const MAX_UPLOAD_FILE_BYTES_BASE = 120 * 1024 * 1024;
const MAX_PDF_PAGES_BASE = 200;
const MAX_FOLDERS_PER_USER_BASE = 30;
const MAX_PAGES_PER_FOLDER_BASE = 300;
const MAX_HOTSPOTS_PER_PAGE_BASE = 20;
const MAX_UPLOAD_FILES_PER_10MIN_BASE = 40;
const MAX_SPREADSHEET_SHEETS_BASE = 30;
const LO_ISOLATED_SCRIPT_PATH = '/usr/local/bin/lo-convert-isolated.sh';

export interface AdaptiveLimits {
  usedRatio: number;
  halved: boolean;
  diskFull: boolean;
  maxFilesPerUpload: number;
  maxFileSizeBytes: number;
  maxPdfPages: number;
  maxFoldersPerUser: number;
  maxPagesPerFolder: number;
  maxHotspotsPerPage: number;
  maxUploadFilesPer10Min: number;
  maxSpreadsheetSheets: number;
}

let cachedAdaptiveLimits: { expiresAt: number; value: AdaptiveLimits } | null = null;

async function getAdaptiveLimits(): Promise<AdaptiveLimits> {
  const now = Date.now();
  if (cachedAdaptiveLimits && cachedAdaptiveLimits.expiresAt > now) {
    return cachedAdaptiveLimits.value;
  }

  let usedRatio = 0;
  try {
    await ensureDirectories();
    const stat = await (fs as any).statfs(STORAGE_ROOT);
    if (stat && typeof stat.blocks === 'number' && stat.blocks > 0) {
      usedRatio = Math.max(0, Math.min(1, 1 - stat.bavail / stat.blocks));
    }
  } catch {
    usedRatio = 0;
  }

  const diskFull = usedRatio >= 0.92;
  const halved = usedRatio >= 0.5;
  const scale = halved ? 0.5 : 1;
  const scaled = (base: number) => Math.max(1, Math.floor(base * scale));

  const value: AdaptiveLimits = {
    usedRatio,
    halved,
    diskFull,
    maxFilesPerUpload: scaled(MAX_FILES_PER_UPLOAD_BASE),
    maxFileSizeBytes: scaled(MAX_UPLOAD_FILE_BYTES_BASE),
    maxPdfPages: scaled(MAX_PDF_PAGES_BASE),
    maxFoldersPerUser: scaled(MAX_FOLDERS_PER_USER_BASE),
    maxPagesPerFolder: scaled(MAX_PAGES_PER_FOLDER_BASE),
    maxHotspotsPerPage: scaled(MAX_HOTSPOTS_PER_PAGE_BASE),
    maxUploadFilesPer10Min: scaled(MAX_UPLOAD_FILES_PER_10MIN_BASE),
    maxSpreadsheetSheets: scaled(MAX_SPREADSHEET_SHEETS_BASE),
  };

  cachedAdaptiveLimits = { expiresAt: now + 30_000, value };
  return value;
}

export async function processAndSavePageImage(
  folderId: string,
  pageId: string,
  inputBuffer: Buffer
): Promise<ProcessedPageImage> {
  const safeFolderId = assertSafePathSegment(folderId, 'klasör kimliği');
  const safePageId = assertSafePathSegment(pageId, 'sayfa kimliği');
  const folderDir = resolveSafeMediaPath(FOLDERS_MEDIA_DIR, safeFolderId);
  await fs.mkdir(folderDir, { recursive: true });

  const hash = createShortHash();
  const mainFileName = `${safePageId}_${hash}.webp`;
  const thumbFileName = `${safePageId}_${hash}_thumb.webp`;

  const mainFilePath = resolveSafeMediaPath(folderDir, mainFileName);
  const thumbFilePath = resolveSafeMediaPath(folderDir, thumbFileName);

  const mainResult = await sharp(inputBuffer, { limitInputPixels: SHARP_MAX_INPUT_PIXELS })
    .rotate()
    .flatten({ background: '#ffffff' })
    .resize({
      width: 3600,
      height: 3600,
      fit: 'inside',
      withoutEnlargement: true,
    })
    .webp({ quality: 84, smartSubsample: true, effort: 4 })
    .toFile(mainFilePath);

  await sharp(mainFilePath, { limitInputPixels: SHARP_MAX_INPUT_PIXELS })
    .resize({
      width: 320,
      height: 450,
      fit: 'inside',
      withoutEnlargement: true,
    })
    .webp({ quality: 80, effort: 3 })
    .toFile(thumbFilePath);

  return {
    imageUrl: `/media/folders/${safeFolderId}/${mainFileName}`,
    thumbnailUrl: `/media/folders/${safeFolderId}/${thumbFileName}`,
    naturalWidth: mainResult.width,
    naturalHeight: mainResult.height,
  };
}

export async function deletePageMediaFiles(imageUrl: string, thumbnailUrl: string): Promise<void> {
  const removeUrl = async (urlStr: string) => {
    if (!urlStr || !urlStr.startsWith('/media/folders/')) return;
    const rel = urlStr.slice('/media/folders/'.length);
    if (!rel) return;
    try {
      const fullPath = resolveSafeMediaPath(FOLDERS_MEDIA_DIR, ...rel.split('/').filter(Boolean));
      await fs.unlink(fullPath).catch(() => {});
    } catch {
      // Geçersiz yol girişimi yoksayılır
    }
  };
  await Promise.all([removeUrl(imageUrl), removeUrl(thumbnailUrl)]);
}

export async function forEachPdfRenderedPage(
  pdfBuffer: Buffer,
  onPagePng: (pngBuffer: Buffer, pageIndex: number) => Promise<void>,
  maxPages = MAX_PDF_PAGES_BASE
): Promise<void> {
  let doc: any = null;
  try {
    const mupdf = await getMupdfModule();
    doc = mupdf.Document.openDocument(pdfBuffer, 'application/pdf');
    if (doc.needsPassword()) {
      throw new AppError(
        'CONVERSION_FAILED',
        'Yüklenen PDF dosyası şifreli olduğu için işlenemedi. Lütfen şifresiz bir PDF yükleyiniz.',
        422
      );
    }

    const pageCount = doc.countPages();
    if (pageCount <= 0) {
      throw new AppError('CONVERSION_FAILED', 'PDF dosyasında geçerli bir sayfa bulunamadı.', 422);
    }
    if (pageCount > maxPages) {
      throw new AppError(
        'FILE_TOO_LARGE',
        `Tek bir PDF dosyasında en fazla ${maxPages} sayfa işlenebilir (Yüklenen: ${pageCount} sayfa).`,
        413
      );
    }

    // 240 DPI (~1984x2807 A4 / ~2807x3968 A3): yüksek metin & teknik çizim netliği + düşük bellek
    const scale = 240 / 72;
    const matrix = mupdf.Matrix.scale(scale, scale);

    for (let i = 0; i < pageCount; i++) {
      const page: any = doc.loadPage(i);
      let pixmap: any = null;
      try {
        pixmap = page.toPixmap(matrix, mupdf.ColorSpace.DeviceRGB, false, true);
        const pngUint8 = pixmap.asPNG();
        await onPagePng(Buffer.from(pngUint8), i);
      } finally {
        pixmap?.destroy?.();
        page?.destroy?.();
      }
    }
  } catch (err) {
    if (err instanceof AppError) throw err;
    console.error('PDF render error:', err);
    throw new AppError(
      'CONVERSION_FAILED',
      'PDF belgesi yüksek çözünürlüklü sayfa görsellerine dönüştürülürken hata oluştu.',
      422
    );
  } finally {
    doc?.destroy?.();
  }
}

export async function cleanupOrphanMediaFiles(): Promise<number> {
  await ensureDirectories();
  const db = await readDb();
  const validFolderMap = new Map<string, Set<string>>();

  for (const folder of db.folders) {
    const fileSet = new Set<string>();
    const prefix = `/media/folders/${folder.id}/`;
    for (const p of folder.pages) {
      if (p.imageUrl?.startsWith(prefix)) fileSet.add(p.imageUrl.slice(prefix.length));
      if (p.thumbnailUrl?.startsWith(prefix)) fileSet.add(p.thumbnailUrl.slice(prefix.length));
    }
    validFolderMap.set(folder.id, fileSet);
  }

  let removedCount = 0;
  const now = Date.now();
  const entries = await fs.readdir(FOLDERS_MEDIA_DIR, { withFileTypes: true }).catch(() => []);

  for (const entry of entries) {
    const fullEntryPath = path.join(FOLDERS_MEDIA_DIR, entry.name);
    if (!entry.isDirectory()) continue;

    const validFiles = validFolderMap.get(entry.name);
    if (!validFiles) {
      const stat = await fs.stat(fullEntryPath).catch(() => null);
      if (stat && now - stat.mtimeMs > 60_000) {
        await fs.rm(fullEntryPath, { recursive: true, force: true }).catch(() => {});
        removedCount++;
      }
      continue;
    }

    const subEntries = await fs.readdir(fullEntryPath, { withFileTypes: true }).catch(() => []);
    for (const sub of subEntries) {
      if (!sub.isFile()) continue;
      if (!validFiles.has(sub.name)) {
        const subPath = path.join(fullEntryPath, sub.name);
        const stat = await fs.stat(subPath).catch(() => null);
        if (stat && now - stat.mtimeMs > 60_000) {
          await fs.unlink(subPath).catch(() => {});
          removedCount++;
        }
      }
    }
  }

  return removedCount;
}

const CANDIDATE_LIBREOFFICE_PATHS = [
  process.env.LIBREOFFICE_PATH,
  'C:\\Program Files\\LibreOffice\\program\\soffice.exe',
  'C:\\Program Files (x86)\\LibreOffice\\program\\soffice.exe',
  '/usr/bin/soffice',
  '/usr/local/bin/soffice',
  'soffice',
].filter(Boolean) as string[];

async function findLibreOfficeExecutable(): Promise<string | null> {
  for (const candidate of CANDIDATE_LIBREOFFICE_PATHS) {
    if (candidate === 'soffice') {
      try {
        const whichCmd = process.platform === 'win32' ? 'where.exe' : 'which';
        await execFileAsync(whichCmd, ['soffice']);
        return 'soffice';
      } catch {
        continue;
      }
    } else {
      try {
        await fs.access(candidate);
        return candidate;
      } catch {
        continue;
      }
    }
  }
  return null;
}

export async function tryConvertOfficeViaLibreOffice(
  inputBuffer: Buffer,
  ext: string
): Promise<Buffer | null> {
  const soffice = await findLibreOfficeExecutable();
  if (!soffice) return null;

  const jobId = `${Date.now()}_${createShortHash()}`;
  const workDir = path.join(os.tmpdir(), `belediye_ingest_${jobId}`);
  const profileDir = path.join(os.tmpdir(), `lo_profile_${jobId}`);

  await fs.mkdir(workDir, { recursive: true });
  await fs.mkdir(profileDir, { recursive: true });

  const inputPath = path.join(workDir, `input${ext}`);
  const outputPath = path.join(workDir, 'input.pdf');

  try {
    await fs.writeFile(inputPath, inputBuffer);
    if (process.platform === 'linux' && fsSync.existsSync(LO_ISOLATED_SCRIPT_PATH)) {
      await fs.chmod(workDir, 0o777).catch(() => {});
      await fs.chmod(profileDir, 0o777).catch(() => {});
      await fs.chmod(inputPath, 0o644).catch(() => {});
      await execFileAsync(
        'sudo',
        ['-n', LO_ISOLATED_SCRIPT_PATH, workDir, profileDir, `input${ext}`],
        { timeout: 60_000 }
      );
    } else {
      const profileUri = `file:///${profileDir.replace(/\\/g, '/')}`;
      await execFileAsync(
        soffice,
        [
          '--headless',
          '--nologo',
          '--nofirststartwizard',
          '--norestore',
          `-env:UserInstallation=${profileUri}`,
          '--convert-to',
          'pdf',
          '--outdir',
          workDir,
          inputPath,
        ],
        { timeout: 60_000 }
      );
    }

    return await fs.readFile(outputPath);
  } catch (err) {
    console.warn('LibreOffice conversion failed, falling back to built-in renderer:', err);
    return null;
  } finally {
    await fs.rm(workDir, { recursive: true, force: true }).catch(() => {});
    await fs.rm(profileDir, { recursive: true, force: true }).catch(() => {});
  }
}

function escapeXml(str: string): string {
  return str
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function wrapTextLines(text: string, maxCharsPerLine: number): string[] {
  const result: string[] = [];
  const paragraphs = text.split(/\r?\n/);
  for (const para of paragraphs) {
    const trimmed = para.trimEnd();
    if (!trimmed) {
      result.push('');
      continue;
    }
    const words = trimmed.split(/\s+/);
    let current = '';
    for (const word of words) {
      if ((current + ' ' + word).trim().length <= maxCharsPerLine) {
        current = (current + ' ' + word).trim();
      } else {
        if (current) result.push(current);
        current = word;
      }
    }
    if (current) result.push(current);
  }
  return result;
}

export async function renderDocxFallbackToBuffers(
  inputBuffer: Buffer,
  fileName: string,
  maxPages = MAX_PDF_PAGES_BASE
): Promise<Buffer[]> {
  try {
    const rawResult = await mammoth.extractRawText({ buffer: inputBuffer });
    const text = rawResult.value?.trim() || `Belge İçeriği: ${fileName}`;
    const allLines = wrapTextLines(text, 78);
    const linesPerPage = 44;
    const totalPages = Math.min(maxPages, Math.max(1, Math.ceil(allLines.length / linesPerPage)));
    const buffers: Buffer[] = [];

    for (let pageIdx = 0; pageIdx < totalPages; pageIdx++) {
      const pageLines = allLines.slice(pageIdx * linesPerPage, (pageIdx + 1) * linesPerPage);
      const width = 1654;
      const height = 2339;

      const textElements = pageLines
        .map((line, i) => {
          const y = 260 + i * 42;
          return `<text x="140" y="${y}" font-family="Arial, sans-serif" font-size="24" fill="#1e293b">${escapeXml(
            line
          )}</text>`;
        })
        .join('\n');

      const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
        <rect width="100%" height="100%" fill="#ffffff"/>
        <rect x="90" y="90" width="${width - 180}" height="${height - 180}" fill="none" stroke="#cbd5e1" stroke-width="2"/>
        <text x="140" y="165" font-family="Arial, sans-serif" font-size="28" font-weight="bold" fill="#0f172a">${escapeXml(
          fileName
        )}</text>
        <line x1="140" y1="195" x2="${width - 140}" y2="195" stroke="#94a3b8" stroke-width="2"/>
        ${textElements}
        <text x="${width - 140}" y="${height - 120}" text-anchor="end" font-family="Arial, sans-serif" font-size="20" fill="#64748b">Sayfa ${
          pageIdx + 1
        } / ${totalPages}</text>
      </svg>`;

      const png = await sharp(Buffer.from(svg)).png().toBuffer();
      buffers.push(png);
    }

    return buffers;
  } catch {
    throw new AppError(
      'CONVERSION_FAILED',
      'Word belgesi yüksek çözünürlüklü görsele dönüştürülemedi.',
      422
    );
  }
}

export async function renderSpreadsheetFallbackToBuffers(
  inputBuffer: Buffer,
  fileName: string,
  maxSheets = MAX_SPREADSHEET_SHEETS_BASE
): Promise<Buffer[]> {
  try {
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(inputBuffer as any);
    const buffers: Buffer[] = [];

    for (const worksheet of workbook.worksheets.slice(0, maxSheets)) {
      const sheetName = worksheet.name || 'Sayfa';
      const rows: string[][] = [];
      for (let rIdx = 1; rIdx <= Math.min(worksheet.rowCount || 0, 38); rIdx++) {
        const row = worksheet.getRow(rIdx);
        const rowVals: string[] = [];
        for (let cIdx = 1; cIdx <= 8; cIdx++) {
          const cellVal = row.getCell(cIdx).text ?? '';
          rowVals.push(String(cellVal));
        }
        rows.push(rowVals);
      }
      const width = 1654;
      const height = 2339;
      const maxRows = Math.min(rows.length || 1, 38);
      const maxCols = Math.min(
        Math.max(1, ...rows.slice(0, maxRows).map((r) => (Array.isArray(r) ? r.length : 1))),
        8
      );

      const tableLeft = 120;
      const tableTop = 230;
      const tableWidth = width - 240;
      const colWidth = Math.floor(tableWidth / maxCols);
      const rowHeight = 46;

      let cellsSvg = '';
      for (let r = 0; r < maxRows; r++) {
        const row = rows[r] || [];
        const y = tableTop + r * rowHeight;
        const isHeader = r === 0;
        for (let c = 0; c < maxCols; c++) {
          const x = tableLeft + c * colWidth;
          const cellVal = String(row[c] ?? '').slice(0, 26);
          cellsSvg += `<rect x="${x}" y="${y}" width="${colWidth}" height="${rowHeight}" fill="${
            isHeader ? '#f1f5f9' : '#ffffff'
          }" stroke="#cbd5e1" stroke-width="1.5"/>`;
          cellsSvg += `<text x="${x + 12}" y="${y + 30}" font-family="Arial, sans-serif" font-size="20" font-weight="${
            isHeader ? 'bold' : 'normal'
          }" fill="#1e293b">${escapeXml(cellVal)}</text>`;
        }
      }

      const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
        <rect width="100%" height="100%" fill="#ffffff"/>
        <text x="120" y="150" font-family="Arial, sans-serif" font-size="28" font-weight="bold" fill="#0f172a">${escapeXml(
          fileName
        )} — ${escapeXml(sheetName)}</text>
        <line x1="120" y1="180" x2="${width - 120}" y2="180" stroke="#94a3b8" stroke-width="2"/>
        ${cellsSvg}
      </svg>`;

      const png = await sharp(Buffer.from(svg)).png().toBuffer();
      buffers.push(png);
    }

    return buffers.length > 0
      ? buffers
      : [
          await sharp({
            create: { width: 1654, height: 2339, channels: 3, background: '#ffffff' },
          })
            .png()
            .toBuffer(),
        ];
  } catch {
    throw new AppError(
      'CONVERSION_FAILED',
      'Excel tablosu yüksek çözünürlüklü görsele dönüştürülemedi.',
      422
    );
  }
}

export type DetectedFileKind = 'pdf' | 'image' | 'word' | 'excel';

export function detectFileKind(buffer: Buffer, originalName: string): DetectedFileKind {
  const ext = path.extname(originalName).toLowerCase();

  if (buffer.length >= 5 && buffer.subarray(0, 5).toString('ascii') === '%PDF-') {
    return 'pdf';
  }
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return 'image';
  }
  if (
    buffer.length >= 4 &&
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47
  ) {
    return 'image';
  }
  if (
    buffer.length >= 12 &&
    buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buffer.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image';
  }

  const isZip =
    buffer.length >= 4 &&
    buffer[0] === 0x50 &&
    buffer[1] === 0x4b &&
    buffer[2] === 0x03 &&
    buffer[3] === 0x04;
  const isOle =
    buffer.length >= 4 &&
    buffer[0] === 0xd0 &&
    buffer[1] === 0xcf &&
    buffer[2] === 0x11 &&
    buffer[3] === 0xe0;

  if ((isZip || isOle) && (ext === '.doc' || ext === '.docx')) {
    return 'word';
  }
  if ((isZip || isOle) && (ext === '.xls' || ext === '.xlsx')) {
    return 'excel';
  }

  throw new AppError(
    'UNSUPPORTED_FORMAT',
    `Desteklenmeyen dosya formatı (${ext || 'bilinmeyen'}). Lütfen yalnızca PDF, Word (.doc/.docx), Excel (.xls/.xlsx), JPG veya PNG yükleyiniz.`,
    415
  );
}

export async function ingestDocumentToPageImages(
  folderId: string,
  fileBuffer: Buffer,
  originalName: string,
  createIdFn: () => string,
  limits?: AdaptiveLimits
): Promise<Array<{ pageId: string; processed: ProcessedPageImage }>> {
  const kind = detectFileKind(fileBuffer, originalName);
  const ext = path.extname(originalName).toLowerCase();
  const maxPdfPages = limits?.maxPdfPages ?? MAX_PDF_PAGES_BASE;
  const maxSheets = limits?.maxSpreadsheetSheets ?? MAX_SPREADSHEET_SHEETS_BASE;
  const results: Array<{ pageId: string; processed: ProcessedPageImage }> = [];

  if (kind === 'image') {
    const pageId = createIdFn();
    const processed = await processAndSavePageImage(folderId, pageId, fileBuffer);
    results.push({ pageId, processed });
    return results;
  }

  if (kind === 'pdf') {
    await forEachPdfRenderedPage(
      fileBuffer,
      async (pngBuf) => {
        const pageId = createIdFn();
        const processed = await processAndSavePageImage(folderId, pageId, pngBuf);
        results.push({ pageId, processed });
      },
      maxPdfPages
    );
    return results;
  }

  if (kind === 'word' || kind === 'excel') {
    const pdfBuf = await tryConvertOfficeViaLibreOffice(fileBuffer, ext);
    if (pdfBuf) {
      await forEachPdfRenderedPage(
        pdfBuf,
        async (pngBuf) => {
          const pageId = createIdFn();
          const processed = await processAndSavePageImage(folderId, pageId, pngBuf);
          results.push({ pageId, processed });
        },
        maxPdfPages
      );
      return results;
    }

    const pageBuffers =
      kind === 'word'
        ? await renderDocxFallbackToBuffers(fileBuffer, originalName, maxPdfPages)
        : await renderSpreadsheetFallbackToBuffers(fileBuffer, originalName, maxSheets);

    for (const buf of pageBuffers) {
      const pageId = createIdFn();
      const processed = await processAndSavePageImage(folderId, pageId, buf);
      results.push({ pageId, processed });
    }
    return results;
  }

  throw new AppError('UNSUPPORTED_FORMAT', 'Desteklenmeyen dosya formatı.', 415);
}

// ============================================================================
// 5. KİMLİK DOĞRULAMA MIDDLEWARE VE YARDIMCILARI (AUTH HELPERS)
// ============================================================================

function getClientIp(req: Request): string {
  return (req.ip || req.socket?.remoteAddress || 'unknown').replace(/^::ffff:/, '');
}

interface RateBucket {
  hits: number[];
}

const MAX_TRACKER_KEYS = 10_000;

function trimTrackerMap<V>(map: Map<string, V>): void {
  while (map.size > MAX_TRACKER_KEYS) {
    const oldestKey = map.keys().next().value;
    if (oldestKey === undefined) break;
    map.delete(oldestKey);
  }
}

function createRateLimiter(options: {
  windowMs: number;
  max: number;
  message: string;
  skip?: (req: Request) => boolean;
}) {
  const buckets = new Map<string, RateBucket>();
  const cleanupTimer = setInterval(() => {
    const cutoff = Date.now() - options.windowMs;
    for (const [key, bucket] of buckets.entries()) {
      bucket.hits = bucket.hits.filter((t) => t > cutoff);
      if (bucket.hits.length === 0) buckets.delete(key);
    }
  }, 60_000);
  cleanupTimer.unref();

  return (req: Request, _res: Response, next: NextFunction) => {
    if (options.skip?.(req)) {
      next();
      return;
    }
    const now = Date.now();
    const cutoff = now - options.windowMs;
    const ip = getClientIp(req);
    const bucket = buckets.get(ip) || { hits: [] };
    bucket.hits = bucket.hits.filter((t) => t > cutoff);
    if (bucket.hits.length >= options.max) {
      next(new AppError('RATE_LIMITED', options.message, 429));
      return;
    }
    bucket.hits.push(now);
    buckets.set(ip, bucket);
    trimTrackerMap(buckets);
    next();
  };
}

function createWeightedQuotaTracker(windowMs = 10 * 60 * 1000) {
  const entries = new Map<string, Array<{ ts: number; weight: number }>>();
  const cleanupTimer = setInterval(() => {
    const cutoff = Date.now() - windowMs;
    for (const [key, list] of entries.entries()) {
      const fresh = list.filter((item) => item.ts > cutoff);
      if (fresh.length === 0) entries.delete(key);
      else entries.set(key, fresh);
    }
  }, 60_000);
  cleanupTimer.unref();

  return {
    consume(key: string, weight: number, maxWeight: number): boolean {
      const now = Date.now();
      const cutoff = now - windowMs;
      const list = (entries.get(key) || []).filter((item) => item.ts > cutoff);
      const currentTotal = list.reduce((sum, item) => sum + item.weight, 0);
      if (currentTotal + weight > maxWeight) {
        if (list.length > 0) entries.set(key, list);
        else entries.delete(key);
        return false;
      }
      list.push({ ts: now, weight });
      entries.set(key, list);
      trimTrackerMap(entries);
      return true;
    },
  };
}

function createPinFailureTracker(maxFailures = 12, windowMs = 10 * 60 * 1000) {
  const failures = new Map<string, number[]>();
  const cleanupTimer = setInterval(() => {
    const cutoff = Date.now() - windowMs;
    for (const [ip, list] of failures.entries()) {
      const fresh = list.filter((t) => t > cutoff);
      if (fresh.length === 0) failures.delete(ip);
      else failures.set(ip, fresh);
    }
  }, 60_000);
  cleanupTimer.unref();

  return {
    isBlocked(key: string, limitOverride?: number): boolean {
      const limit = limitOverride ?? maxFailures;
      const cutoff = Date.now() - windowMs;
      const list = (failures.get(key) || []).filter((t) => t > cutoff);
      if (list.length === 0) {
        failures.delete(key);
        return false;
      }
      failures.set(key, list);
      return list.length >= limit;
    },
    recordFailure(key: string, limitOverride?: number): boolean {
      const limit = limitOverride ?? maxFailures;
      const now = Date.now();
      const cutoff = now - windowMs;
      const list = (failures.get(key) || []).filter((t) => t > cutoff);
      list.push(now);
      failures.set(key, list);
      trimTrackerMap(failures);
      return list.length >= limit;
    },
    reset(key: string): void {
      failures.delete(key);
    },
  };
}

const authRateLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 20,
  message: 'Çok fazla kimlik doğrulama denemesi yapıldı. Lütfen 15 dakika sonra tekrar deneyin.',
});

const emailActionRateLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 5,
  message: 'Çok fazla e-posta gönderim talebi yapıldı. Lütfen 15 dakika sonra tekrar deneyin.',
});

const apiRateLimiter = createRateLimiter({
  windowMs: 60 * 1000,
  max: 360,
  message: 'Çok fazla istek gönderildi. Lütfen kısa bir süre sonra tekrar deneyin.',
  skip: (req) => req.path === '/health',
});

const uploadFileQuotaTracker = createWeightedQuotaTracker(10 * 60 * 1000);
const pinFailureTracker = createPinFailureTracker(12, 10 * 60 * 1000);
const loginFailureTracker = createPinFailureTracker(15, 15 * 60 * 1000);
const emailCooldownMap = new Map<string, number>();

const LEGAL_TERMS_TEXT = `EVRAKA KULLANIM KOŞULLARI VE SORUMLULUK REDDİ SÖZLEŞMESİ
Sürüm: ${LEGAL_TERMS_VERSION}

1. HİZMETİN AMACI VE KAPSAMI
Evraka ("Platform"), kullanıcıların PDF, Word, Excel ve görsel belgelerini 3 boyutlu sanal klasör düzeninde hazırlamasına, kritik imza/kaşe noktalarını işaretlemesine ve bağlantı/QR kod aracılığıyla paylaşmasına imkân tanıyan açık kaynaklı bir web uygulamasıdır.

2. HESAP GÜVENLİĞİ VE DOĞRU BİLGİ YÜKÜMLÜLÜĞÜ
Kullanıcı; kayıt sırasında geçerli bir e-posta adresi ve kullanıcı adı beyan etmeyi, hesabının gizliliğini korumayı ve hesabından gerçekleştirilen tüm işlemlerden bizzat sorumlu olduğunu kabul eder.

3. İÇERİK, TELİF VE KVKK İHLALLERİNDE SORUMLULUK REDDİ
Platform yalnızca teknik barındırma ve 3B görüntüleme altyapısı sunar; kullanıcıların oluşturduğu klasörleri, yüklediği evrakları ve paylaştığı içerikleri önceden hukuki denetime tabi tutmaz.
Kullanıcıların sisteme yüklediği veya üçüncü kişilerle paylaştığı belgelerde yer alan kişisel veriler, özel nitelikli kişisel veriler, T.C. kimlik/tapu/sağlık/finans kayıtları, ticari sırlar ve telif hakları sebebiyle doğabilecek 6698 sayılı Kişisel Verilerin Korunması Kanunu (KVKK) ihlalleri ile her türlü hukuki, idari ve cezai sorumluluk münhasıran ilgili içeriği oluşturan kullanıcıya aittir. Platform işleticisi bu ihlallerden dolayı hiçbir mesuliyet kabul etmez.

4. KÖTÜYE KULLANIM VE İÇERİK KALDIRMA
Yasa dışı belge paylaşımı, üçüncü kişilerin kişisel verilerinin hukuka aykırı ifşası, zararlı dosya yükleme veya sistem güvenliğini ihlal girişimi tespit edildiğinde Platform işleticisi önceden bildirim yapmaksızın ilgili içeriği kaldırma ve hesabı askıya alma veya silme hakkını saklı tutar.

5. LOG KAYITLARININ SAKLANMASI VE RESMİ MAKAMLARLA PAYLAŞIM (5651 SAYILI KANUN & CMK)
Platform güvenliği ve mevzuata uyum amacıyla; kayıt ve kullanım sırasında oluşan gerçek IP adresi, kesin tarih-saat zaman damgası, e-posta adresi, kullanıcı adı, tarayıcı/cihaz bilgisi ve işlem log kayıtları saklanır. Resmî soruşturma, suç ihbarı veya yetkili adli makamlar ile emniyet güçlerinin usulüne uygun talebi halinde bu IP, onam ve işlem log kayıtları ilgili resmî makamlarla ve emniyet güçleriyle paylaşılabilir.`;

const LEGAL_KVKK_TEXT = `6698 SAYILI KVKK KAPSAMINDA AYDINLATMA METNİ VE AÇIK RIZA / ONAM FORMU
Sürüm: ${LEGAL_KVKK_VERSION}

1. SİSTEMİN ÇALIŞMA PRENSİBİ GEREĞİ ZORUNLU VERİ İŞLEME
Evraka platformunun temel teknik çalışma prensibi gereği; size özel bir çalışma alanı açılabilmesi, oturum güvenliğinizin sağlanması, e-posta doğrulama ve şifre sıfırlama bağlantılarının iletilmesi, dosyalarınızın size izole şekilde saklanabilmesi ve güvenlik/kötüye kullanım denetimlerinin yapılabilmesi için aşağıda belirtilen kişisel verilerinizin işlenmesi ve sunucuda muhafaza edilmesi zorunludur. Bu veriler işlenmeden sistemin teknik olarak hizmet vermesi mümkün değildir.

2. İŞLENEN KİŞİSEL VERİ KATEGORİLERİ
• Kimlik ve Hesap Bilgileri: Kullanıcı adı, ad-soyad/unvan, çalışma alanı başlığı.
• İletişim Bilgileri: E-posta adresi (hesap doğrulama ve şifre sıfırlama amacıyla).
• Güvenlik ve İşlem Kayıtları: Tek yönlü kriptografik şifre özeti (scrypt), gerçek istemci IP adresi, UTC/yerel zaman damgası, tarayıcı/cihaz bilgisi (User-Agent), kabul edilen metin sürümleri ve SHA-256 doğrulama özetleri. (Not: TCP/IP protokolü gereği istemci cihazın fiziksel MAC adresi HTTP üzerinden teknik olarak alınamamaktadır.)
• Kullanıcı İçerikleri: Sisteme kendi iradenizle yüklediğiniz klasör ve belge sayfaları.

3. VERİLERİN İŞLENME AMAÇLARI VE AKTARIMI
Verileriniz; üyelik ve kimlik doğrulama süreçlerinin yürütülmesi, e-posta onayı ve şifre sıfırlama gönderimleri, sistem ve sunucu güvenliğinin sağlanması, 5651 sayılı Kanun ve yasal yükümlülüklerin yerine getirilmesi amaçlarıyla işlenir. Verileriniz üçüncü taraflara reklam veya pazarlama amacıyla kesinlikle satılmaz veya aktarılmaz; yalnızca e-posta iletimi için yetkilendirilmiş işlem e-posta altyapısı üzerinden alıcıya iletilir ve yasal zorunluluk halinde yetkili adli makamlar/emniyet güçleri ile paylaşılabilir.

4. İLGİLİ KİŞİNİN HAKLARI (KVKK MADDE 11)
6698 sayılı KVKK'nın 11. maddesi uyarınca; kişisel verilerinizin işlenip işlenmediğini öğrenme, bilgi talep etme, düzeltilmesini veya yasal saklama yükümlülükleri saklı kalmak kaydıyla silinmesini isteme haklarına sahipsiniz.

5. ONAY BEYANI
Kayıt kutucuğunu işaretleyerek yukarıdaki Aydınlatma Metnini ve Kullanım Koşullarını okuduğunuzu, hesap ve log verilerinizin sistemin çalışması için zorunlu olarak işlenmesini, kendi yüklediğiniz dosyalardan kaynaklanabilecek KVKK sorumluluğunun tarafınıza ait olduğunu ve gerekli yasal durumlarda IP/log kayıtlarınızın emniyet güçleri ile paylaşılabileceğini kabul ve beyan etmiş sayılırsınız.`;

const LEGAL_TERMS_SHA256 = crypto.createHash('sha256').update(LEGAL_TERMS_TEXT, 'utf8').digest('hex');
const LEGAL_KVKK_SHA256 = crypto.createHash('sha256').update(LEGAL_KVKK_TEXT, 'utf8').digest('hex');

function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

function createOneTimeToken(): { rawToken: string; tokenHash: string } {
  const rawToken = crypto.randomBytes(32).toString('hex');
  return { rawToken, tokenHash: sha256Hex(rawToken) };
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function buildLegalConsent(req: Request, authMethod: 'email' | 'google' | 'setup'): LegalConsentRecord {
  const now = new Date();
  const acceptedAtTr = new Intl.DateTimeFormat('tr-TR', {
    dateStyle: 'short',
    timeStyle: 'medium',
    timeZone: 'Europe/Istanbul',
  }).format(now);
  return {
    accepted: true,
    acceptedAt: now.toISOString(),
    acceptedAtTr,
    termsVersion: LEGAL_TERMS_VERSION,
    kvkkVersion: LEGAL_KVKK_VERSION,
    termsSha256: LEGAL_TERMS_SHA256,
    kvkkSha256: LEGAL_KVKK_SHA256,
    ipAddress: getClientIp(req),
    userAgent: String(req.headers['user-agent'] || 'unknown').slice(0, 300),
    acceptLanguage: req.headers['accept-language']
      ? String(req.headers['accept-language']).slice(0, 120)
      : undefined,
    authMethod,
    macAddressNote: 'unavailable_over_http_l2',
  };
}

async function appendConsentAuditLog(entry: Record<string, unknown>): Promise<void> {
  try {
    await fs.mkdir(DATA_DIR, { recursive: true });
    const line = JSON.stringify({
      ...entry,
      loggedAt: new Date().toISOString(),
    });
    await fs.appendFile(CONSENT_AUDIT_PATH, `${line}\n`, { encoding: 'utf-8', mode: 0o600 });
    if (process.platform !== 'win32') {
      await fs.chmod(CONSENT_AUDIT_PATH, 0o600).catch(() => {});
    }
  } catch (err) {
    console.warn('[AUDIT] Onam kaydı dosyasına yazılamadı:', err);
  }
}

function isEmailServiceConfigured(): boolean {
  return Boolean(process.env.RESEND_API_KEY?.trim());
}

const configuredCorsOrigins = new Set(
  (process.env.CORS_ORIGIN || '')
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean)
);

const configuredAllowedHosts = new Set<string>(['evraka.app', 'www.evraka.app']);
for (const origin of configuredCorsOrigins) {
  try {
    configuredAllowedHosts.add(new URL(origin).host.toLowerCase());
  } catch {
    // ignore invalid CORS_ORIGIN entry
  }
}

function getPublicBaseUrl(req: Request): string {
  const configured = process.env.PUBLIC_BASE_URL?.trim().replace(/\/+$/, '');
  if (configured) return configured;
  const protoHeader = (req.headers['x-forwarded-proto'] as string | undefined)?.split(',')[0]?.trim().toLowerCase();
  const rawProto = protoHeader || req.protocol || 'https';
  const proto = rawProto === 'http' || rawProto === 'https' ? rawProto : 'https';
  const host = (req.get('host') || '').trim().toLowerCase();
  if (
    host &&
    /^[a-z0-9.-]+(:\d{1,5})?$/i.test(host) &&
    (/^(localhost|127\.0\.0\.1)(:\d{1,5})?$/i.test(host) || configuredAllowedHosts.has(host))
  ) {
    return `${proto}://${host}`;
  }
  return 'https://evraka.app';
}

function checkEmailCooldown(key: string, cooldownMs = 60_000): boolean {
  const now = Date.now();
  const last = emailCooldownMap.get(key);
  if (last && now - last < cooldownMs) {
    return false;
  }
  emailCooldownMap.set(key, now);
  trimTrackerMap(emailCooldownMap);
  return true;
}

async function sendTransactionalEmail(opts: {
  to: string;
  subject: string;
  html: string;
  text: string;
}): Promise<void> {
  const apiKey = process.env.RESEND_API_KEY?.trim();
  if (!apiKey) {
    throw new AppError(
      'SERVICE_UNAVAILABLE',
      'E-posta gönderim servisi henüz yapılandırılmamış. Lütfen sistem yöneticisine başvurun veya Google ile giriş yapın.',
      503
    );
  }
  const from = process.env.MAIL_FROM?.trim() || 'Evraka <noreply@evraka.app>';
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      from,
      to: [opts.to],
      subject: opts.subject,
      html: opts.html,
      text: opts.text,
    }),
    signal: AbortSignal.timeout(12_000),
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    console.error('[MAIL] Resend API hata:', res.status, errText.slice(0, 300));
    throw new AppError(
      'SERVICE_UNAVAILABLE',
      'Doğrulama e-postası gönderilirken bir hata oluştu. Lütfen biraz sonra tekrar deneyin.',
      503
    );
  }
}

function buildVerificationEmailContent(username: string, verifyUrl: string): {
  subject: string;
  html: string;
  text: string;
} {
  const safeUser = escapeHtml(username);
  const safeUrl = escapeHtml(verifyUrl);
  return {
    subject: 'Evraka — E-posta Adresinizi Doğrulayın',
    text: `Merhaba ${username},\n\nEvraka hesabınızı aktifleştirmek için aşağıdaki doğrulama bağlantısına tıklayın (24 saat geçerlidir):\n${verifyUrl}\n\nBu işlemi siz yapmadıysanız bu e-postayı görmezden gelebilirsiniz.`,
    html: `<div style="font-family:Segoe UI,Arial,sans-serif;max-width:560px;margin:0 auto;padding:24px;background:#0f172a;color:#e2e8f0;border-radius:16px;">
      <h2 style="margin:0 0 12px;color:#fbbf24;">Evraka — E-posta Doğrulama</h2>
      <p style="margin:0 0 16px;line-height:1.6;">Merhaba <strong>${safeUser}</strong>,</p>
      <p style="margin:0 0 20px;line-height:1.6;">Evraka hesabınızı onaylamak ve yönetim paneline giriş yapabilmek için aşağıdaki düğmeye tıklayın:</p>
      <p style="margin:24px 0;"><a href="${safeUrl}" style="display:inline-block;padding:12px 24px;background:#f59e0b;color:#0f172a;font-weight:bold;text-decoration:none;border-radius:10px;">E-posta Adresimi Doğrula</a></p>
      <p style="margin:0 0 8px;font-size:12px;color:#94a3b8;">Düğme çalışmazsa bu bağlantıyı tarayıcınıza yapıştırın (24 saat geçerlidir):</p>
      <p style="margin:0 0 16px;font-size:12px;word-break:break-all;color:#cbd5e1;">${safeUrl}</p>
      <p style="margin:0;font-size:12px;color:#64748b;">Bu kaydı siz oluşturmadıysanız bu e-postayı görmezden gelebilirsiniz.</p>
    </div>`,
  };
}

function buildPasswordResetEmailContent(username: string, resetUrl: string): {
  subject: string;
  html: string;
  text: string;
} {
  const safeUser = escapeHtml(username);
  const safeUrl = escapeHtml(resetUrl);
  return {
    subject: 'Evraka — Şifre Sıfırlama Talebi',
    text: `Merhaba ${username},\n\nEvraka hesabınız için şifre sıfırlama talebi alındı. Yeni şifre belirlemek için aşağıdaki bağlantıya tıklayın (1 saat geçerlidir):\n${resetUrl}\n\nBu talebi siz yapmadıysanız güvenle yoksayabilirsiniz; mevcut şifreniz değişmeyecektir.`,
    html: `<div style="font-family:Segoe UI,Arial,sans-serif;max-width:560px;margin:0 auto;padding:24px;background:#0f172a;color:#e2e8f0;border-radius:16px;">
      <h2 style="margin:0 0 12px;color:#fbbf24;">Evraka — Şifre Sıfırlama</h2>
      <p style="margin:0 0 16px;line-height:1.6;">Merhaba <strong>${safeUser}</strong>,</p>
      <p style="margin:0 0 20px;line-height:1.6;">Hesabınız için şifre sıfırlama talebi aldık. Yeni şifrenizi belirlemek için aşağıdaki düğmeye tıklayın:</p>
      <p style="margin:24px 0;"><a href="${safeUrl}" style="display:inline-block;padding:12px 24px;background:#f59e0b;color:#0f172a;font-weight:bold;text-decoration:none;border-radius:10px;">Yeni Şifre Belirle</a></p>
      <p style="margin:0 0 8px;font-size:12px;color:#94a3b8;">Düğme çalışmazsa bu bağlantıyı tarayıcınıza yapıştırın (1 saat geçerlidir):</p>
      <p style="margin:0 0 16px;font-size:12px;word-break:break-all;color:#cbd5e1;">${safeUrl}</p>
      <p style="margin:0;font-size:12px;color:#64748b;">Bu talebi siz yapmadıysanız şifreniz değiştirilmeden güvende kalır.</p>
    </div>`,
  };
}

function buildDeleteAccountEmailContent(username: string, deleteUrl: string): {
  subject: string;
  html: string;
  text: string;
} {
  const safeUser = escapeHtml(username);
  const safeUrl = escapeHtml(deleteUrl);
  return {
    subject: 'Evraka — Hesap ve Veri Silme Onayı',
    text: `Merhaba ${username},\n\nEvraka hesabınızı ve yüklediğiniz tüm verileri kalıcı olarak silmek için bir talep oluşturuldu.\n\nBu bağlantıya tıklayıp işlemi onayladığınızda:\n• Kullanıcı hesabınız, tüm klasörleriniz, yüklediğiniz belgeler, işaretler ve paylaşım bağlantıları kalıcı olarak silinir (geri alınamaz).\n• 5651 sayılı Kanun, KVKK ve güvenlik yükümlülükleri gereğince giriş/onam ve adli denetim log kayıtları silinmez ve muhafaza edilir.\n\nSilme onay bağlantısı (30 dakika geçerlidir):\n${deleteUrl}\n\nBu talebi siz oluşturmadıysanız bu e-postayı yoksayın ve güvenliğiniz için şifrenizi değiştirin.`,
    html: `<div style="font-family:Segoe UI,Arial,sans-serif;max-width:560px;margin:0 auto;padding:24px;background:#0f172a;color:#e2e8f0;border-radius:16px;border:1px solid #334155;">
      <h2 style="margin:0 0 12px;color:#fb7185;">Evraka — Kalıcı Hesap ve Veri Silme Onayı</h2>
      <p style="margin:0 0 14px;line-height:1.6;">Merhaba <strong>${safeUser}</strong>,</p>
      <p style="margin:0 0 14px;line-height:1.6;">Hesabınızı, klasörlerinizi ve yüklediğiniz tüm belgeleri silmek için bir talep aldık.</p>
      <div style="margin:0 0 18px;padding:12px 14px;background:#1e293b;border-left:3px solid #fb7185;border-radius:8px;font-size:13px;line-height:1.55;">
        <div><strong>• Kalıcı olarak silinecekler:</strong> Kullanıcı kaydınız, tüm sanal klasörleriniz, yüklediğiniz evrak sayfaları, işaretler ve paylaşım bağlantıları.</div>
        <div style="margin-top:6px;"><strong>• Yasal olarak korunan kayıtlar:</strong> 5651 sayılı Kanun ve KVKK gereğince erişim/güvenlik ve hukuki onam denetim log kayıtları muhafaza edilmeye devam eder.</div>
      </div>
      <p style="margin:22px 0;"><a href="${safeUrl}" style="display:inline-block;padding:12px 24px;background:#e11d48;color:#ffffff;font-weight:bold;text-decoration:none;border-radius:10px;">Hesap Silme Onay Sayfasına Git</a></p>
      <p style="margin:0 0 8px;font-size:12px;color:#94a3b8;">Düğme çalışmazsa bu bağlantıyı tarayıcınıza yapıştırın (30 dakika geçerlidir):</p>
      <p style="margin:0 0 16px;font-size:12px;word-break:break-all;color:#cbd5e1;">${safeUrl}</p>
      <p style="margin:0;font-size:12px;color:#64748b;">Bu talebi siz oluşturmadıysanız bağlantıya tıklamayın ve şifrenizi hemen değiştirin.</p>
    </div>`,
  };
}

function extractBearerToken(req: Request): string | null {
  const auth = req.headers.authorization;
  if (!auth || typeof auth !== 'string') return null;
  if (!auth.startsWith('Bearer ')) return null;
  const token = auth.slice(7).trim();
  return token || null;
}

function resolveOptionalUser(req: Request, db: DatabaseSchema): UserItem | null {
  const token = extractBearerToken(req);
  if (!token) return null;
  const payload = verifyToken(token, getEffectiveJwtSecret(db.settings.jwtSecret));
  if (!payload) return null;
  const user = db.users.find((u) => u.id === payload.sub);
  if (!user) return null;
  if ((payload.tv ?? 1) !== (user.tokenVersion ?? 1)) return null;
  return user;
}

async function requireAuth(req: AuthenticatedRequest, _res: Response, next: NextFunction) {
  try {
    const db = await readDb();
    const user = resolveOptionalUser(req, db);
    if (!user) {
      throw new AppError(
        'UNAUTHORIZED',
        'Bu işlemi gerçekleştirmek için yönetici/kullanıcı girişi yapmalısınız.',
        401
      );
    }
    req.authUser = user;
    next();
  } catch (err) {
    next(err);
  }
}

function requireLegalConsent(req: AuthenticatedRequest, _res: Response, next: NextFunction) {
  const user = req.authUser;
  if (!user || !hasValidLegalConsent(user)) {
    return next(
      new AppError(
        'CONSENT_REQUIRED',
        'Devam edebilmek için Kullanım Koşulları ve KVKK Onam Formunu onaylamanız gerekir.',
        403
      )
    );
  }
  next();
}

function getProvidedPin(req: Request): string {
  const headerPin = typeof req.headers['x-access-pin'] === 'string' ? req.headers['x-access-pin'] : '';
  return headerPin.trim();
}

const MEDIA_GRANT_COOKIE = 'evrak_media_grant';

interface MediaGrantPayload {
  u?: string;
  tv?: number;
  ws?: Record<string, string>;
  fl?: Record<string, string>;
  exp: number;
}

function hashPinToken(pin: string): string {
  return crypto.createHash('sha256').update(String(pin), 'utf8').digest('hex').slice(0, 12);
}

function parseCookies(req: Request): Record<string, string> {
  const header = req.headers.cookie;
  const out: Record<string, string> = {};
  if (!header || typeof header !== 'string') return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) out[key] = val;
  }
  return out;
}

function readMediaGrantCookie(req: Request, secret: string): MediaGrantPayload | null {
  try {
    const raw = parseCookies(req)[MEDIA_GRANT_COOKIE];
    if (!raw) return null;
    const dot = raw.indexOf('.');
    if (dot <= 0) return null;
    const payloadB64 = raw.slice(0, dot);
    const sig = raw.slice(dot + 1);
    const expectedSig = crypto.createHmac('sha256', secret).update(payloadB64).digest('base64url');
    const sigBuf = Buffer.from(sig);
    const expectedBuf = Buffer.from(expectedSig);
    if (sigBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(sigBuf, expectedBuf)) {
      return null;
    }
    const parsed = JSON.parse(base64UrlDecode(payloadB64)) as MediaGrantPayload;
    if (!parsed || typeof parsed.exp !== 'number' || parsed.exp < Math.floor(Date.now() / 1000)) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function updateMediaGrantCookie(
  req: Request,
  res: Response,
  secret: string,
  updater: (prev: MediaGrantPayload) => MediaGrantPayload
): void {
  const nowSec = Math.floor(Date.now() / 1000);
  const existing = readMediaGrantCookie(req, secret) || { exp: nowSec + 43_200 };
  const updated = updater({ ...existing, exp: nowSec + 43_200 });
  const payloadB64 = base64UrlEncode(JSON.stringify(updated));
  const sig = crypto.createHmac('sha256', secret).update(payloadB64).digest('base64url');
  const isHttps = req.secure || req.headers['x-forwarded-proto'] === 'https';
  const cookieParts = [
    `${MEDIA_GRANT_COOKIE}=${payloadB64}.${sig}`,
    'Path=/media',
    'HttpOnly',
    'SameSite=Lax',
    'Max-Age=43200',
  ];
  if (isHttps) cookieParts.push('Secure');
  res.setHeader('Set-Cookie', cookieParts.join('; '));
}

function grantOwnerMediaCookie(req: Request, res: Response, user: UserItem, secret: string): void {
  updateMediaGrantCookie(req, res, secret, (prev) => ({
    ...prev,
    u: user.id,
    tv: user.tokenVersion ?? 1,
  }));
}

function toPublicFolder(folder: FolderItem): FolderItem {
  const { sharePin: _pin, ...rest } = folder;
  return {
    ...rest,
    pages: [...folder.pages].sort((a, b) => a.orderIndex - b.orderIndex),
  };
}

function toPublicWorkspace(owner: UserItem) {
  return {
    id: owner.id,
    displayName: owner.displayName,
    workspaceTitle: owner.workspaceTitle,
    workspaceSubtitle: owner.workspaceSubtitle,
    workspaceSlug: owner.workspaceSlug,
    shareToken: owner.shareToken,
    hasPin: Boolean(owner.workspacePin),
  };
}

// ============================================================================
// 6. KİMLİK DOĞRULAMA & ÇALIŞMA ALANI ROTALARI (AUTH & WORKSPACE)
// ============================================================================

const authRouter = Router();

authRouter.get('/legal', (_req, res) => {
  res.json({
    termsVersion: LEGAL_TERMS_VERSION,
    kvkkVersion: LEGAL_KVKK_VERSION,
    termsSha256: LEGAL_TERMS_SHA256,
    kvkkSha256: LEGAL_KVKK_SHA256,
    termsText: LEGAL_TERMS_TEXT,
    kvkkText: LEGAL_KVKK_TEXT,
    emailConfigured: isEmailServiceConfigured(),
  });
});

authRouter.get('/status', async (req, res, next) => {
  try {
    const db = await readDb();
    const user = resolveOptionalUser(req, db);
    if (user) {
      grantOwnerMediaCookie(req, res, user, getEffectiveJwtSecret(db.settings.jwtSecret));
    }
    res.json({
      needsInitialSetup: db.users.length === 0,
      allowPublicRegistration: db.settings.allowPublicRegistration,
      googleClientId: getEffectiveGoogleClientId(db.settings.googleClientId),
      user: user ? sanitizeUser(user) : null,
    });
  } catch (err) {
    next(err);
  }
});

authRouter.post('/setup', authRateLimiter, async (req, res, next) => {
  try {
    const schema = z.object({
      username: z
        .string()
        .trim()
        .min(3, 'Kullanıcı adı en az 3 karakter olmalıdır.')
        .max(60, 'Kullanıcı adı en fazla 60 karakter olabilir.'),
      password: z
        .string()
        .min(6, 'Şifre en az 6 karakter olmalıdır.')
        .max(100, 'Şifre en fazla 100 karakter olabilir.'),
      displayName: z
        .string()
        .trim()
        .min(2, 'Kurum veya Ad Soyad en az 2 karakter olmalıdır.')
        .max(100),
      workspaceTitle: z.string().trim().min(2).max(120).optional(),
      workspaceSubtitle: z.string().trim().max(240).optional(),
    });

    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      throw new AppError(
        'VALIDATION_ERROR',
        parsed.error.issues[0]?.message || 'Geçersiz kurulum bilgileri.',
        400
      );
    }

    const result = await mutateDb((db) => {
      if (db.users.length > 0) {
        throw new AppError(
          'FORBIDDEN',
          'İlk kurulum daha önce tamamlanmış. Lütfen giriş yapın.',
          403
        );
      }

      const now = new Date().toISOString();
      const userId = createUserId();
      const normalizedUsername = parsed.data.username.toLowerCase();
      const slug = generateUniqueWorkspaceSlug(parsed.data.displayName, db.users);

      const newUser: UserItem = {
        id: userId,
        username: normalizedUsername,
        displayName: parsed.data.displayName,
        workspaceTitle: parsed.data.workspaceTitle || 'Resmi Başvuru Dosyası Rehberleri',
        workspaceSubtitle:
          parsed.data.workspaceSubtitle ||
          'Başvuru öncesinde fiziksel dosya dizilimini ve kritik uyarıları inceleyin.',
        workspaceSlug: slug,
        shareToken: createWorkspaceShareToken(),
        passwordHash: hashPassword(parsed.data.password),
        authProvider: 'local',
        role: 'superadmin',
        tokenVersion: 1,
        emailVerified: true,
        legalConsent: buildLegalConsent(req, 'setup'),
        createdAt: now,
      };

      db.users.push(newUser);

      // Mevcut sahipsiz tüm dosyaları bu ilk yöneticiye bağla
      for (const folder of db.folders) {
        if (!folder.ownerId) {
          folder.ownerId = userId;
        }
      }

      const secret = getEffectiveJwtSecret(db.settings.jwtSecret);
      const token = signToken(newUser, secret);
      return { token, user: sanitizeUser(newUser), rawUser: newUser, secret };
    });

    grantOwnerMediaCookie(req, res, result.rawUser, result.secret);
    res.status(201).json({ token: result.token, user: result.user });
  } catch (err) {
    next(err);
  }
});

authRouter.post('/login', authRateLimiter, async (req, res, next) => {
  try {
    const schema = z.object({
      username: z.string().trim().min(1, 'Kullanıcı adı veya e-posta giriniz.'),
      password: z.string().min(1, 'Şifrenizi giriniz.'),
    });

    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      throw new AppError(
        'VALIDATION_ERROR',
        parsed.error.issues[0]?.message || 'Kullanıcı adı ve şifre gereklidir.',
        400
      );
    }

    const identifier = parsed.data.username.toLowerCase();
    const acctKey = `acct:${identifier}`;
    if (loginFailureTracker.isBlocked(acctKey)) {
      throw new AppError(
        'RATE_LIMITED',
        'Bu hesap için çok fazla hatalı giriş denemesi yapıldı. Lütfen 15 dakika sonra tekrar deneyin.',
        429
      );
    }

    const db = await readDb();
    const user = db.users.find(
      (u) =>
        u.username.toLowerCase() === identifier ||
        (u.email && u.email.toLowerCase() === identifier)
    );

    const passwordValid =
      user && user.passwordHash
        ? verifyPassword(parsed.data.password, user.passwordHash)
        : (verifyPassword(parsed.data.password, DUMMY_PASSWORD_HASH), false);

    if (!user || !user.passwordHash || !passwordValid) {
      loginFailureTracker.recordFailure(acctKey);
      throw new AppError('UNAUTHORIZED', 'Kullanıcı adı veya şifre hatalı.', 401);
    }

    if (user.emailVerified === false) {
      throw new AppError(
        'EMAIL_NOT_VERIFIED',
        'E-posta adresiniz henüz doğrulanmamış. Lütfen gelen kutunuzdaki (veya gereksiz klasöründeki) doğrulama bağlantısına tıklayın.',
        403
      );
    }

    loginFailureTracker.reset(acctKey);
    const secret = getEffectiveJwtSecret(db.settings.jwtSecret);
    const token = signToken(user, secret);
    grantOwnerMediaCookie(req, res, user, secret);
    res.json({ token, user: sanitizeUser(user) });
  } catch (err) {
    next(err);
  }
});

authRouter.post('/register', authRateLimiter, async (req, res, next) => {
  try {
    const schema = z.object({
      username: z
        .string()
        .trim()
        .min(3, 'Kullanıcı adı en az 3 karakter olmalıdır.')
        .max(40, 'Kullanıcı adı en fazla 40 karakter olabilir.')
        .regex(
          /^[a-zA-Z0-9._-]+$/,
          'Kullanıcı adı yalnızca harf, rakam, nokta, tire ve alt çizgi içerebilir.'
        ),
      email: z
        .string()
        .trim()
        .email('Geçerli bir e-posta adresi giriniz.')
        .max(140, 'E-posta adresi çok uzun.'),
      password: z
        .string()
        .min(6, 'Şifre en az 6 karakter olmalıdır.')
        .max(100, 'Şifre en fazla 100 karakter olabilir.'),
      displayName: z
        .string()
        .trim()
        .min(2, 'Ad Soyad veya Kurum adı en az 2 karakter olmalıdır.')
        .max(100)
        .optional()
        .or(z.literal('')),
      workspaceTitle: z.string().trim().min(2).max(120).optional(),
      acceptedTerms: z.literal(true, {
        errorMap: () => ({
          message: 'Kayıt olmak için Kullanım Koşullarını onaylamanız zorunludur.',
        }),
      }),
      acceptedKvkk: z.literal(true, {
        errorMap: () => ({
          message: 'Kayıt olmak için KVKK Aydınlatma ve Onam Formunu onaylamanız zorunludur.',
        }),
      }),
    });

    const parsed = schema.safeParse(req.body ?? {});
    if (!parsed.success) {
      throw new AppError(
        'VALIDATION_ERROR',
        parsed.error.issues[0]?.message || 'Geçersiz kayıt bilgileri.',
        400
      );
    }

    if (!isEmailServiceConfigured()) {
      throw new AppError(
        'SERVICE_UNAVAILABLE',
        'E-posta doğrulama servisi henüz aktif edilmedi. Lütfen Google ile giriş yapın veya sistem yöneticisine başvurun.',
        503
      );
    }

    const { rawToken, tokenHash } = createOneTimeToken();
    const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
    const consentRecord = buildLegalConsent(req, 'email');

    const created = await mutateDb((db) => {
      if (db.users.length > 0 && !db.settings.allowPublicRegistration) {
        throw new AppError(
          'FORBIDDEN',
          'Yeni kullanıcı kayıtları sistem yöneticisi tarafından kapatılmıştır.',
          403
        );
      }

      const normalizedUsername = parsed.data.username.toLowerCase();
      const normalizedEmail = parsed.data.email.toLowerCase();
      const finalDisplayName = parsed.data.displayName?.trim() || parsed.data.username.trim();

      const exists = db.users.some(
        (u) =>
          u.username.toLowerCase() === normalizedUsername ||
          (u.email && u.email.toLowerCase() === normalizedEmail)
      );
      if (exists) {
        throw new AppError(
          'CONFLICT',
          'Bu kullanıcı adı veya e-posta adresi zaten kayıtlı.',
          409
        );
      }

      const isFirst = db.users.length === 0;
      const userId = createUserId();
      const newUser: UserItem = {
        id: userId,
        username: normalizedUsername,
        email: normalizedEmail,
        displayName: finalDisplayName,
        workspaceTitle:
          parsed.data.workspaceTitle || `${finalDisplayName} — 3D Dosya Rehberleri`,
        workspaceSubtitle:
          'Başvuru öncesinde fiziksel dosya dizilimini ve kritik uyarıları inceleyin.',
        workspaceSlug: generateUniqueWorkspaceSlug(finalDisplayName, db.users),
        shareToken: createWorkspaceShareToken(),
        passwordHash: hashPassword(parsed.data.password),
        authProvider: 'local',
        role: isFirst ? 'superadmin' : 'user',
        tokenVersion: 1,
        emailVerified: false,
        emailVerifyTokenHash: tokenHash,
        emailVerifyExpiresAt: expiresAt,
        legalConsent: consentRecord,
        createdAt: new Date().toISOString(),
      };

      db.users.push(newUser);
      if (isFirst) {
        for (const f of db.folders) {
          if (!f.ownerId) f.ownerId = userId;
        }
      }

      return { user: newUser };
    });

    const verifyUrl = `${getPublicBaseUrl(req)}/verify-email?token=${encodeURIComponent(rawToken)}`;
    const mail = buildVerificationEmailContent(created.user.username, verifyUrl);

    try {
      await sendTransactionalEmail({
        to: created.user.email!,
        subject: mail.subject,
        html: mail.html,
        text: mail.text,
      });
    } catch (mailErr) {
      // E-posta gönderilemezse doğrulanmamış yetim kullanıcı kaydını geri al
      await mutateDb((db) => {
        db.users = db.users.filter((u) => u.id !== created.user.id);
      }).catch(() => {});
      throw mailErr;
    }

    await appendConsentAuditLog({
      event: 'user_registered_email',
      userId: created.user.id,
      username: created.user.username,
      email: created.user.email,
      ...consentRecord,
    });

    res.status(201).json({
      requiresEmailVerification: true,
      email: created.user.email,
      message:
        'Kayıt oluşturuldu! Doğrulama bağlantısı e-posta adresinize gönderildi. Lütfen e-postanızı onaylayın.',
    });
  } catch (err) {
    next(err);
  }
});

authRouter.post('/verify-email', authRateLimiter, async (req, res, next) => {
  try {
    const schema = z.object({
      token: z.string().trim().min(32, 'Geçersiz doğrulama bağlantısı.').max(128),
    });
    const parsed = schema.safeParse(req.body ?? {});
    if (!parsed.success) {
      throw new AppError(
        'VALIDATION_ERROR',
        parsed.error.issues[0]?.message || 'Geçersiz doğrulama bağlantısı.',
        400
      );
    }

    const tokenHash = sha256Hex(parsed.data.token);
    const nowIso = new Date().toISOString();

    const result = await mutateDb((db) => {
      const user = db.users.find(
        (u) =>
          u.emailVerifyTokenHash &&
          safeCompareString(u.emailVerifyTokenHash, tokenHash) &&
          u.emailVerifyExpiresAt &&
          u.emailVerifyExpiresAt > nowIso
      );
      if (!user) {
        throw new AppError(
          'VALIDATION_ERROR',
          'Doğrulama bağlantısı geçersiz veya süresi dolmuş. Lütfen yeni doğrulama e-postası isteyin.',
          400
        );
      }

      user.emailVerified = true;
      delete user.emailVerifyTokenHash;
      delete user.emailVerifyExpiresAt;

      const secret = getEffectiveJwtSecret(db.settings.jwtSecret);
      const token = signToken(user, secret);
      return { token, user: sanitizeUser(user), rawUser: user, secret };
    });

    await appendConsentAuditLog({
      event: 'email_verified',
      userId: result.rawUser.id,
      username: result.rawUser.username,
      email: result.rawUser.email,
      ipAddress: getClientIp(req),
      userAgent: String(req.headers['user-agent'] || 'unknown').slice(0, 300),
    });

    grantOwnerMediaCookie(req, res, result.rawUser, result.secret);
    res.json({
      token: result.token,
      user: result.user,
      message: 'E-posta adresiniz başarıyla doğrulandı!',
    });
  } catch (err) {
    next(err);
  }
});

authRouter.post('/resend-verification', emailActionRateLimiter, async (req, res, next) => {
  try {
    const schema = z.object({
      email: z.string().trim().email('Geçerli bir e-posta adresi giriniz.').max(140),
    });
    const parsed = schema.safeParse(req.body ?? {});
    if (!parsed.success) {
      throw new AppError(
        'VALIDATION_ERROR',
        parsed.error.issues[0]?.message || 'Geçerli bir e-posta adresi giriniz.',
        400
      );
    }

    if (!isEmailServiceConfigured()) {
      throw new AppError(
        'SERVICE_UNAVAILABLE',
        'E-posta doğrulama servisi henüz aktif edilmedi.',
        503
      );
    }

    const normalizedEmail = parsed.data.email.toLowerCase();
    const genericMsg =
      'Bu e-posta adresi doğrulanmamış bir hesaba aitse yeni doğrulama bağlantısı gönderildi.';

    if (!checkEmailCooldown(`verify:${normalizedEmail}`, 60_000)) {
      res.json({ message: genericMsg });
      return;
    }

    const { rawToken, tokenHash } = createOneTimeToken();
    const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();

    const target = await mutateDb((db) => {
      const user = db.users.find(
        (u) => u.email && u.email.toLowerCase() === normalizedEmail && u.emailVerified === false
      );
      if (!user) return null;
      user.emailVerifyTokenHash = tokenHash;
      user.emailVerifyExpiresAt = expiresAt;
      return { username: user.username, email: user.email! };
    });

    if (target) {
      const verifyUrl = `${getPublicBaseUrl(req)}/verify-email?token=${encodeURIComponent(rawToken)}`;
      const mail = buildVerificationEmailContent(target.username, verifyUrl);
      await sendTransactionalEmail({
        to: target.email,
        subject: mail.subject,
        html: mail.html,
        text: mail.text,
      });
    }

    res.json({ message: genericMsg });
  } catch (err) {
    next(err);
  }
});

authRouter.post('/forgot-password', emailActionRateLimiter, async (req, res, next) => {
  try {
    const schema = z.object({
      email: z.string().trim().email('Geçerli bir e-posta adresi giriniz.').max(140),
    });
    const parsed = schema.safeParse(req.body ?? {});
    if (!parsed.success) {
      throw new AppError(
        'VALIDATION_ERROR',
        parsed.error.issues[0]?.message || 'Geçerli bir e-posta adresi giriniz.',
        400
      );
    }

    if (!isEmailServiceConfigured()) {
      throw new AppError(
        'SERVICE_UNAVAILABLE',
        'Şifre sıfırlama e-posta servisi henüz aktif edilmedi.',
        503
      );
    }

    const normalizedEmail = parsed.data.email.toLowerCase();
    const genericMsg =
      'Bu e-posta adresi sistemde kayıtlıysa şifre sıfırlama bağlantısı gönderildi. Lütfen gelen kutunuzu (ve gereksiz klasörünü) kontrol edin.';

    if (!checkEmailCooldown(`reset:${normalizedEmail}`, 60_000)) {
      res.json({ message: genericMsg });
      return;
    }

    const { rawToken, tokenHash } = createOneTimeToken();
    const expiresAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();

    const target = await mutateDb((db) => {
      const user = db.users.find((u) => u.email && u.email.toLowerCase() === normalizedEmail);
      if (!user) return null;
      user.passwordResetTokenHash = tokenHash;
      user.passwordResetExpiresAt = expiresAt;
      return { id: user.id, username: user.username, email: user.email! };
    });

    if (target) {
      const resetUrl = `${getPublicBaseUrl(req)}/reset-password?token=${encodeURIComponent(rawToken)}`;
      const mail = buildPasswordResetEmailContent(target.username, resetUrl);
      await sendTransactionalEmail({
        to: target.email,
        subject: mail.subject,
        html: mail.html,
        text: mail.text,
      });
      await appendConsentAuditLog({
        event: 'password_reset_requested',
        userId: target.id,
        username: target.username,
        email: target.email,
        ipAddress: getClientIp(req),
        userAgent: String(req.headers['user-agent'] || 'unknown').slice(0, 300),
      });
    }

    res.json({ message: genericMsg });
  } catch (err) {
    next(err);
  }
});

authRouter.post('/reset-password', authRateLimiter, async (req, res, next) => {
  try {
    const schema = z.object({
      token: z.string().trim().min(32, 'Geçersiz şifre sıfırlama bağlantısı.').max(128),
      newPassword: z
        .string()
        .min(6, 'Yeni şifre en az 6 karakter olmalıdır.')
        .max(100, 'Şifre en fazla 100 karakter olabilir.'),
    });
    const parsed = schema.safeParse(req.body ?? {});
    if (!parsed.success) {
      throw new AppError(
        'VALIDATION_ERROR',
        parsed.error.issues[0]?.message || 'Geçersiz şifre sıfırlama talebi.',
        400
      );
    }

    const tokenHash = sha256Hex(parsed.data.token);
    const nowIso = new Date().toISOString();

    const updated = await mutateDb((db) => {
      const user = db.users.find(
        (u) =>
          u.passwordResetTokenHash &&
          safeCompareString(u.passwordResetTokenHash, tokenHash) &&
          u.passwordResetExpiresAt &&
          u.passwordResetExpiresAt > nowIso
      );
      if (!user) {
        throw new AppError(
          'VALIDATION_ERROR',
          'Şifre sıfırlama bağlantısı geçersiz veya süresi dolmuş.',
          400
        );
      }

      user.passwordHash = hashPassword(parsed.data.newPassword);
      user.tokenVersion = (user.tokenVersion ?? 1) + 1;
      user.emailVerified = true;
      delete user.passwordResetTokenHash;
      delete user.passwordResetExpiresAt;
      delete user.emailVerifyTokenHash;
      delete user.emailVerifyExpiresAt;

      return { id: user.id, username: user.username, email: user.email };
    });

    await appendConsentAuditLog({
      event: 'password_reset_completed',
      userId: updated.id,
      username: updated.username,
      email: updated.email,
      ipAddress: getClientIp(req),
      userAgent: String(req.headers['user-agent'] || 'unknown').slice(0, 300),
    });

    res.json({
      message: 'Şifreniz başarıyla sıfırlandı. Yeni şifrenizle giriş yapabilirsiniz.',
    });
  } catch (err) {
    next(err);
  }
});

async function resolveGoogleCredentialPayload(
  credential: string,
  expectedClientId?: string
): Promise<{ email: string; name: string; sub: string; picture?: string }> {
  const parts = credential.split('.');
  if (parts.length !== 3) {
    throw new AppError('VALIDATION_ERROR', 'Geçersiz Google kimlik doğrulama jetonu.', 400);
  }

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    const resp = await fetch(
      `https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(credential)}`,
      { signal: controller.signal }
    );
    clearTimeout(timer);

    if (!resp.ok) {
      throw new AppError('UNAUTHORIZED', 'Google kimlik jetonu doğrulanamadı.', 401);
    }

    const info = (await resp.json()) as Record<string, any>;
    if (expectedClientId && info.aud && info.aud !== expectedClientId) {
      throw new AppError('UNAUTHORIZED', 'Google Client ID eşleşmedi.', 401);
    }
    if (!info.email || !info.sub) {
      throw new AppError('VALIDATION_ERROR', 'Google hesabından kimlik bilgisi alınamadı.', 400);
    }
    if (info.email_verified === false || info.email_verified === 'false') {
      throw new AppError('UNAUTHORIZED', 'Doğrulanmamış Google e-posta adresi reddedildi.', 401);
    }

    return {
      email: String(info.email),
      name: String(info.name || String(info.email).split('@')[0]),
      sub: String(info.sub),
      picture:
        typeof info.picture === 'string' && info.picture.startsWith('https://')
          ? info.picture
          : undefined,
    };
  } catch (err) {
    if (err instanceof AppError) throw err;
    throw new AppError('UNAUTHORIZED', 'Google sunucusuna bağlanılamadı.', 401);
  }
}

async function resolveGoogleAccessTokenProfile(
  accessToken: string,
  expectedClientId?: string
): Promise<{ email: string; name: string; sub: string; picture?: string }> {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);

    const [tokenInfoResp, userInfoResp] = await Promise.all([
      fetch(`https://oauth2.googleapis.com/tokeninfo?access_token=${encodeURIComponent(accessToken)}`, {
        signal: controller.signal,
      }),
      fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
        headers: { Authorization: `Bearer ${accessToken}` },
        signal: controller.signal,
      }),
    ]);
    clearTimeout(timer);

    if (!tokenInfoResp.ok || !userInfoResp.ok) {
      throw new AppError('UNAUTHORIZED', 'Google erişim izni doğrulanamadı.', 401);
    }

    const tokenInfo = (await tokenInfoResp.json()) as Record<string, any>;
    if (expectedClientId) {
      const audMatch = tokenInfo?.aud === expectedClientId || tokenInfo?.azp === expectedClientId;
      if (!audMatch) {
        throw new AppError('UNAUTHORIZED', 'Google erişim jetonu bu uygulama için verilmemiş.', 401);
      }
    }

    const info = (await userInfoResp.json()) as Record<string, any>;
    if (!info?.email || !info?.sub) {
      throw new AppError('VALIDATION_ERROR', 'Google hesabından kimlik bilgisi alınamadı.', 400);
    }
    if (info.email_verified === false || info.email_verified === 'false') {
      throw new AppError('UNAUTHORIZED', 'Doğrulanmamış Google e-posta adresi reddedildi.', 401);
    }

    return {
      email: String(info.email),
      name: String(info.name || info.given_name || String(info.email).split('@')[0]),
      sub: String(info.sub),
      picture:
        typeof info.picture === 'string' && info.picture.startsWith('https://')
          ? info.picture
          : undefined,
    };
  } catch (err) {
    if (err instanceof AppError) throw err;
    throw new AppError('UNAUTHORIZED', 'Google sunucusuna bağlanılamadı.', 401);
  }
}

authRouter.post('/google/config', requireAuth, authRateLimiter, async (req: AuthenticatedRequest, res, next) => {
  try {
    if (!req.authUser || req.authUser.role !== 'superadmin') {
      throw new AppError(
        'FORBIDDEN',
        'Google Client ID yalnızca sistem yöneticisi tarafından değiştirilebilir.',
        403
      );
    }

    const schema = z.object({
      googleClientId: z
        .string()
        .trim()
        .min(10, 'Geçerli bir Google OAuth Client ID giriniz.')
        .max(2000),
    });

    const parsed = schema.safeParse(req.body ?? {});
    if (!parsed.success) {
      throw new AppError(
        'VALIDATION_ERROR',
        parsed.error.issues[0]?.message || 'Geçersiz Google Client ID formatı.',
        400
      );
    }

    const cleanId = extractCleanGoogleClientId(parsed.data.googleClientId);
    if (!cleanId) {
      throw new AppError(
        'VALIDATION_ERROR',
        'Geçerli bir Google Client ID (xxxx.apps.googleusercontent.com) bulunamadı.',
        400
      );
    }

    const result = await mutateDb((db) => {
      db.settings.googleClientId = cleanId;
      return { googleClientId: getEffectiveGoogleClientId(db.settings.googleClientId) };
    });

    res.json(result);
  } catch (err) {
    next(err);
  }
});

authRouter.post('/google', authRateLimiter, async (req, res, next) => {
  try {
    const schema = z.object({
      credential: z.string().min(10).optional(),
      accessToken: z.string().min(10).optional(),
      acceptedTerms: z.boolean().optional(),
      acceptedKvkk: z.boolean().optional(),
    });

    const parsed = schema.safeParse(req.body ?? {});
    if (!parsed.success) {
      throw new AppError(
        'VALIDATION_ERROR',
        parsed.error.issues[0]?.message || 'Geçersiz Google kimlik doğrulama verisi.',
        400
      );
    }

    const dbSnap = await readDb();
    const expectedGoogleClientId = getEffectiveGoogleClientId(dbSnap.settings.googleClientId) || undefined;
    let profile: { email: string; name: string; sub: string; picture?: string };

    if (parsed.data.credential) {
      profile = await resolveGoogleCredentialPayload(
        parsed.data.credential,
        expectedGoogleClientId
      );
    } else if (parsed.data.accessToken) {
      profile = await resolveGoogleAccessTokenProfile(
        parsed.data.accessToken,
        expectedGoogleClientId
      );
    } else {
      throw new AppError(
        'VALIDATION_ERROR',
        'Gerçek Google kimlik doğrulama jetonu (accessToken veya credential) gereklidir.',
        400
      );
    }

    const result = await mutateDb((db) => {
      const normalizedEmail = profile.email.toLowerCase();
      let user =
        db.users.find((u) => u.googleSub && u.googleSub === profile.sub) ||
        db.users.find((u) => u.email && u.email.toLowerCase() === normalizedEmail);
      let isNewGoogleUser = false;

      if (!user) {
        if (db.users.length > 0 && !db.settings.allowPublicRegistration) {
          throw new AppError(
            'FORBIDDEN',
            'Yeni kullanıcı kayıtları sistem yöneticisi tarafından kapatılmıştır.',
            403
          );
        }

        if (parsed.data.acceptedTerms !== true || parsed.data.acceptedKvkk !== true) {
          throw new AppError(
            'CONSENT_REQUIRED',
            'Yeni hesap oluşturmak için Kullanım Koşulları ve KVKK Onam Formunu onaylamanız zorunludur.',
            400
          );
        }

        isNewGoogleUser = true;
        const isFirst = db.users.length === 0;
        const userId = createUserId();
        const emailPrefix = normalizedEmail.split('@')[0] || profile.name;
        user = {
          id: userId,
          username: generateUniqueUsername(emailPrefix, db.users),
          email: normalizedEmail,
          displayName: profile.name,
          workspaceTitle: `${profile.name} — 3D Dosya Rehberleri`,
          workspaceSubtitle:
            'Başvuru öncesinde fiziksel dosya dizilimini ve kritik uyarıları inceleyin.',
          workspaceSlug: generateUniqueWorkspaceSlug(profile.name, db.users),
          shareToken: createWorkspaceShareToken(),
          authProvider: 'google',
          googleSub: profile.sub,
          avatarUrl: profile.picture,
          role: isFirst ? 'superadmin' : 'user',
          tokenVersion: 1,
          emailVerified: true,
          legalConsent: buildLegalConsent(req, 'google'),
          createdAt: new Date().toISOString(),
        };
        db.users.push(user);

        if (isFirst) {
          for (const f of db.folders) {
            if (!f.ownerId) f.ownerId = userId;
          }
        }
      } else {
        if (user.googleSub && user.googleSub !== profile.sub) {
          throw new AppError(
            'FORBIDDEN',
            'Bu e-posta adresi başka bir Google hesabına bağlı.',
            403
          );
        }
        // Doğrulanmamış ön-kayıt üzerinden Google hesabı ele geçirme (pre-hijacking) önlemi
        if (user.emailVerified === false && !user.googleSub) {
          delete user.passwordHash;
          delete user.passwordResetTokenHash;
          delete user.passwordResetExpiresAt;
          delete user.deleteAccountTokenHash;
          delete user.deleteAccountExpiresAt;
          user.tokenVersion = (user.tokenVersion ?? 1) + 1;
          user.authProvider = 'google';
        }
        user.googleSub = user.googleSub || profile.sub;
        user.email = user.email || normalizedEmail;
        user.emailVerified = true;
        delete user.emailVerifyTokenHash;
        delete user.emailVerifyExpiresAt;
        if (profile.picture) user.avatarUrl = profile.picture;
      }

      const secret = getEffectiveJwtSecret(db.settings.jwtSecret);
      const token = signToken(user, secret);
      return { token, user: sanitizeUser(user), rawUser: user, secret, isNewGoogleUser };
    });

    if (result.isNewGoogleUser && result.rawUser.legalConsent) {
      await appendConsentAuditLog({
        event: 'user_registered_google',
        userId: result.rawUser.id,
        username: result.rawUser.username,
        email: result.rawUser.email,
        ...result.rawUser.legalConsent,
      });
    }

    grantOwnerMediaCookie(req, res, result.rawUser, result.secret);
    res.json({ token: result.token, user: result.user });
  } catch (err) {
    next(err);
  }
});

authRouter.post('/accept-legal', requireAuth, authRateLimiter, async (req: AuthenticatedRequest, res, next) => {
  try {
    const schema = z.object({
      acceptedTerms: z.literal(true, {
        errorMap: () => ({ message: 'Kullanım Koşullarını onaylamanız zorunludur.' }),
      }),
      acceptedKvkk: z.literal(true, {
        errorMap: () => ({ message: 'KVKK Aydınlatma Metni ve Onam Formunu onaylamanız zorunludur.' }),
      }),
    });
    const parsed = schema.safeParse(req.body ?? {});
    if (!parsed.success) {
      throw new AppError(
        'CONSENT_REQUIRED',
        parsed.error.issues[0]?.message || 'Kullanım Koşulları ve KVKK Onam Formu onaylanmalıdır.',
        400
      );
    }

    const userId = req.authUser!.id;
    const result = await mutateDb((db) => {
      const targetUser = db.users.find((u) => u.id === userId);
      if (!targetUser) {
        throw new AppError('NOT_FOUND', 'Kullanıcı hesabı bulunamadı.', 404);
      }
      const consentMethod: 'google' | 'email' =
        targetUser.authProvider === 'google' ? 'google' : 'email';
      targetUser.legalConsent = buildLegalConsent(req, consentMethod);
      return {
        user: sanitizeUser(targetUser),
        rawUser: targetUser,
      };
    });

    if (result.rawUser.legalConsent) {
      await appendConsentAuditLog({
        event: 'legal_consent_accepted',
        userId: result.rawUser.id,
        username: result.rawUser.username,
        email: result.rawUser.email,
        ...result.rawUser.legalConsent,
      });
    }

    res.json({
      user: result.user,
      message: 'Kullanım Koşulları ve KVKK onamınız kaydedildi.',
    });
  } catch (err) {
    next(err);
  }
});

authRouter.post('/logout', async (req, res, next) => {
  try {
    const dbSnap = await readDb();
    const bearerUser = resolveOptionalUser(req, dbSnap);
    if (bearerUser) {
      await mutateDb((db) => {
        const target = db.users.find((u) => u.id === bearerUser.id);
        if (target) {
          target.tokenVersion = (target.tokenVersion ?? 1) + 1;
        }
      });
    }

    const isHttps = req.secure || req.headers['x-forwarded-proto'] === 'https';
    const clearParts = [
      `${MEDIA_GRANT_COOKIE}=`,
      'Path=/media',
      'Max-Age=0',
      'HttpOnly',
      'SameSite=Lax',
    ];
    if (isHttps) clearParts.push('Secure');
    res.setHeader('Set-Cookie', clearParts.join('; '));
    res.json({ success: true });
  } catch (err) {
    next(err);
  }
});

authRouter.post(
  '/request-delete-account',
  requireAuth,
  authRateLimiter,
  async (req: AuthenticatedRequest, res, next) => {
    try {
      const schema = z.object({
        password: z
          .string()
          .min(1, 'Hesap silme talebi için mevcut şifrenizi girmelisiniz.')
          .max(200),
      });
      const parsed = schema.safeParse(req.body ?? {});
      if (!parsed.success) {
        throw new AppError(
          'VALIDATION_ERROR',
          parsed.error.issues[0]?.message || 'Geçerli şifre girmelisiniz.',
          400
        );
      }

      const authUser = req.authUser!;
      const ip = getClientIp(req);
      const failKey = `del:${authUser.id}:${ip}`;
      if (loginFailureTracker.isBlocked(failKey)) {
        throw new AppError(
          'RATE_LIMITED',
          'Çok fazla hatalı şifre denemesi yapıldı. Lütfen 15 dakika sonra tekrar deneyin.',
          429
        );
      }

      const db = await readDb();
      const user = db.users.find((u) => u.id === authUser.id);
      if (!user) {
        throw new AppError('NOT_FOUND', 'Kullanıcı hesabı bulunamadı.', 404);
      }

      if (
        user.role === 'superadmin' &&
        db.users.filter((u) => u.role === 'superadmin').length <= 1
      ) {
        throw new AppError(
          'FORBIDDEN',
          'Sistemdeki son ana yönetici (superadmin) hesabı silinemez.',
          403
        );
      }

      if (!user.email || !user.email.includes('@')) {
        throw new AppError(
          'VALIDATION_ERROR',
          'Hesabınızda kayıtlı e-posta adresi bulunmadığı için silme onay bağlantısı gönderilemiyor.',
          400
        );
      }

      if (!user.passwordHash) {
        throw new AppError(
          'VALIDATION_ERROR',
          'Google hesabınız için henüz yerel bir şifre belirlenmemiş. Lütfen önce Hesap Ayarları bölümündeki "Şifre Belirle" alanından bir şifre kaydedip ardından hesap silme talebi oluşturun.',
          400
        );
      }

      if (!verifyPassword(parsed.data.password, user.passwordHash)) {
        loginFailureTracker.recordFailure(failKey);
        throw new AppError('UNAUTHORIZED', 'Girdiğiniz şifre hatalı.', 401);
      }
      loginFailureTracker.reset(failKey);

      if (!isEmailServiceConfigured()) {
        throw new AppError(
          'SERVICE_UNAVAILABLE',
          'E-posta gönderim servisi şu anda kullanılamıyor.',
          503
        );
      }

      if (!checkEmailCooldown(`delete:${user.id}`, 60_000)) {
        throw new AppError(
          'RATE_LIMITED',
          'Hesap silme bağlantısı yakın zamanda gönderildi. Yeni istek için lütfen 1 dakika bekleyin.',
          429
        );
      }

      const { rawToken, tokenHash } = createOneTimeToken();
      const expiresAt = new Date(Date.now() + 30 * 60 * 1000).toISOString();

      await mutateDb((mutDb) => {
        const target = mutDb.users.find((u) => u.id === user.id);
        if (!target) {
          throw new AppError('NOT_FOUND', 'Kullanıcı hesabı bulunamadı.', 404);
        }
        target.deleteAccountTokenHash = tokenHash;
        target.deleteAccountExpiresAt = expiresAt;
      });

      const deleteUrl = `${getPublicBaseUrl(req)}/delete-account?token=${encodeURIComponent(rawToken)}`;
      const emailContent = buildDeleteAccountEmailContent(user.username, deleteUrl);

      try {
        await sendTransactionalEmail({
          to: user.email,
          ...emailContent,
        });
      } catch (err) {
        await mutateDb((mutDb) => {
          const target = mutDb.users.find((u) => u.id === user.id);
          if (target && target.deleteAccountTokenHash === tokenHash) {
            delete target.deleteAccountTokenHash;
            delete target.deleteAccountExpiresAt;
          }
        }).catch(() => {});
        throw err;
      }

      await appendConsentAuditLog({
        event: 'account_deletion_requested',
        userId: user.id,
        username: user.username,
        email: user.email,
        ipAddress: ip,
        userAgent: String(req.headers['user-agent'] || 'unknown').slice(0, 300),
        expiresAt,
      });

      res.json({
        message:
          'Hesap ve veri silme onay bağlantısı kayıtlı e-posta adresinize gönderildi. Bağlantı 30 dakika geçerlidir.',
        email: user.email,
      });
    } catch (err) {
      next(err);
    }
  }
);

authRouter.post('/confirm-delete-account', authRateLimiter, async (req, res, next) => {
  try {
    const schema = z.object({
      token: z.string().trim().min(20, 'Geçersiz silme bağlantısı.').max(200),
    });
    const parsed = schema.safeParse(req.body ?? {});
    if (!parsed.success) {
      throw new AppError(
        'VALIDATION_ERROR',
        parsed.error.issues[0]?.message || 'Geçersiz hesap silme bağlantısı.',
        400
      );
    }

    const tokenHash = sha256Hex(parsed.data.token);
    const result = await mutateDb((db) => {
      const targetUser = db.users.find(
        (u) => u.deleteAccountTokenHash && safeCompareString(u.deleteAccountTokenHash, tokenHash)
      );
      if (!targetUser) {
        throw new AppError(
          'VALIDATION_ERROR',
          'Hesap silme bağlantısı geçersiz veya daha önce kullanılmış.',
          400
        );
      }

      if (
        !targetUser.deleteAccountExpiresAt ||
        new Date(targetUser.deleteAccountExpiresAt).getTime() < Date.now()
      ) {
        delete targetUser.deleteAccountTokenHash;
        delete targetUser.deleteAccountExpiresAt;
        return { expired: true as const };
      }

      if (
        targetUser.role === 'superadmin' &&
        db.users.filter((u) => u.role === 'superadmin').length <= 1
      ) {
        throw new AppError(
          'FORBIDDEN',
          'Sistemdeki son ana yönetici (superadmin) hesabı silinemez.',
          403
        );
      }

      const ownedFolders = db.folders.filter((f) => f.ownerId === targetUser.id);
      const ownedFolderIds = ownedFolders.map((f) => f.id);
      const deletedPageCount = ownedFolders.reduce((sum, f) => sum + f.pages.length, 0);

      db.folders = db.folders.filter((f) => f.ownerId !== targetUser.id);
      db.users = db.users.filter((u) => u.id !== targetUser.id);

      return {
        expired: false as const,
        userId: targetUser.id,
        username: targetUser.username,
        email: targetUser.email || null,
        authProvider: targetUser.authProvider,
        legalConsent: targetUser.legalConsent || null,
        ownedFolderIds,
        deletedFolderCount: ownedFolders.length,
        deletedPageCount,
      };
    });

    if (result.expired) {
      throw new AppError(
        'VALIDATION_ERROR',
        'Hesap silme bağlantısının süresi dolmuş (30 dakika). Lütfen hesap ayarlarından yeniden talep oluşturun.',
        400
      );
    }

    for (const folderId of result.ownedFolderIds) {
      const safeFolderId = assertSafePathSegment(folderId, 'klasör kimliği');
      const folderMediaPath = resolveSafeMediaPath(FOLDERS_MEDIA_DIR, safeFolderId);
      await fs.rm(folderMediaPath, { recursive: true, force: true }).catch(() => {});
    }

    await appendConsentAuditLog({
      event: 'account_deleted',
      userId: result.userId,
      username: result.username,
      email: result.email,
      authProvider: result.authProvider,
      ipAddress: getClientIp(req),
      userAgent: String(req.headers['user-agent'] || 'unknown').slice(0, 300),
      deletedFolderCount: result.deletedFolderCount,
      deletedPageCount: result.deletedPageCount,
      originalLegalConsent: result.legalConsent,
      retentionNote: '5651_ve_kvkk_yasal_saklama_log_korundu',
      deletedAt: new Date().toISOString(),
    });

    const isHttps = req.secure || req.headers['x-forwarded-proto'] === 'https';
    const clearParts = [
      `${MEDIA_GRANT_COOKIE}=`,
      'Path=/media',
      'Max-Age=0',
      'HttpOnly',
      'SameSite=Lax',
    ];
    if (isHttps) clearParts.push('Secure');
    res.setHeader('Set-Cookie', clearParts.join('; '));

    res.json({
      success: true,
      deletedFolderCount: result.deletedFolderCount,
      deletedPageCount: result.deletedPageCount,
      message:
        'Hesabınız, tüm klasörleriniz ve yüklediğiniz evraklar kalıcı olarak silindi. Yasal yükümlülük gereği yalnızca güvenlik ve hukuki onam denetim kayıtları muhafaza edilmektedir.',
    });
  } catch (err) {
    next(err);
  }
});

const workspaceRouter = Router();

workspaceRouter.patch('/settings', requireAuth, requireLegalConsent, async (req: AuthenticatedRequest, res, next) => {
  try {
    const schema = z.object({
      username: z
        .string()
        .trim()
        .min(3, 'Kullanıcı adı en az 3 karakter olmalıdır.')
        .max(60, 'Kullanıcı adı en fazla 60 karakter olabilir.')
        .optional(),
      displayName: z.string().trim().min(2, 'Kurum / Kullanıcı adı en az 2 karakter olmalıdır.').max(100).optional(),
      workspaceTitle: z.string().trim().min(2, 'Vitrin başlığı en az 2 karakter olmalıdır.').max(120).optional(),
      workspaceSubtitle: z.string().trim().max(240).optional(),
      workspaceSlug: z.string().trim().min(2).max(60).optional(),
      workspacePin: z.string().trim().max(24).optional(),
      currentPassword: z.string().max(200).optional(),
      newPassword: z.string().min(6, 'Yeni şifre en az 6 karakter olmalıdır.').max(100).optional().or(z.literal('')),
      googleClientId: z.string().trim().max(200).optional(),
      allowPublicRegistration: z.boolean().optional(),
    });

    const parsed = schema.safeParse(req.body ?? {});
    if (!parsed.success) {
      throw new AppError(
        'VALIDATION_ERROR',
        parsed.error.issues[0]?.message || 'Geçersiz ayar verisi.',
        400
      );
    }

    const authUserId = req.authUser!.id;
    const result = await mutateDb((db) => {
      const user = db.users.find((u) => u.id === authUserId);
      if (!user) {
        throw new AppError('NOT_FOUND', 'Kullanıcı bulunamadı.', 404);
      }

      if (parsed.data.username !== undefined) {
        const cleanUsername = parsed.data.username.toLowerCase().replace(/\s+/g, '');
        if (cleanUsername.length < 3) {
          throw new AppError('VALIDATION_ERROR', 'Kullanıcı adı en az 3 karakter olmalıdır.', 400);
        }
        const usernameCollision = db.users.some(
          (u) => u.id !== user.id && u.username.toLowerCase() === cleanUsername
        );
        if (usernameCollision) {
          throw new AppError('CONFLICT', 'Bu kullanıcı adı başka bir hesap tarafından kullanılıyor.', 409);
        }
        user.username = cleanUsername;
      }

      if (parsed.data.displayName !== undefined) {
        user.displayName = parsed.data.displayName;
      }
      if (parsed.data.workspaceTitle !== undefined) {
        user.workspaceTitle = parsed.data.workspaceTitle;
      }
      if (parsed.data.workspaceSubtitle !== undefined) {
        user.workspaceSubtitle = parsed.data.workspaceSubtitle;
      }
      if (parsed.data.workspaceSlug !== undefined) {
        const cleanSlug = slugifyText(parsed.data.workspaceSlug, '');
        if (!cleanSlug || cleanSlug.length < 2) {
          throw new AppError('VALIDATION_ERROR', 'Geçerli bir kısa link adı giriniz.', 400);
        }
        const collision = db.users.some(
          (u) => u.id !== user.id && u.workspaceSlug.toLowerCase() === cleanSlug.toLowerCase()
        );
        if (collision) {
          throw new AppError('CONFLICT', 'Bu kısa link adresi başka bir kullanıcı tarafından kullanılıyor.', 409);
        }
        user.workspaceSlug = cleanSlug;
      }
      if (parsed.data.workspacePin !== undefined) {
        user.workspacePin = parsed.data.workspacePin || undefined;
      }
      let nextToken: string | undefined;
      if (parsed.data.newPassword) {
        if (user.passwordHash) {
          const pwFailKey = `pwchg:${authUserId}:${getClientIp(req)}`;
          if (loginFailureTracker.isBlocked(pwFailKey)) {
            throw new AppError(
              'RATE_LIMITED',
              'Çok fazla hatalı mevcut şifre denemesi yapıldı. Lütfen 15 dakika sonra tekrar deneyin.',
              429
            );
          }
          if (
            !parsed.data.currentPassword ||
            !verifyPassword(parsed.data.currentPassword, user.passwordHash)
          ) {
            loginFailureTracker.recordFailure(pwFailKey);
            throw new AppError('UNAUTHORIZED', 'Mevcut şifreniz doğrulanamadı.', 401);
          }
          loginFailureTracker.reset(pwFailKey);
        }
        user.passwordHash = hashPassword(parsed.data.newPassword);
        user.tokenVersion = (user.tokenVersion ?? 1) + 1;
        nextToken = signToken(user, getEffectiveJwtSecret(db.settings.jwtSecret));
      }

      if (user.role === 'superadmin') {
        if (parsed.data.googleClientId !== undefined) {
          db.settings.googleClientId =
            extractCleanGoogleClientId(parsed.data.googleClientId) || '';
        }
        if (parsed.data.allowPublicRegistration !== undefined) {
          db.settings.allowPublicRegistration = parsed.data.allowPublicRegistration;
        }
      }

      return {
        user: sanitizeUser(user),
        googleClientId: getEffectiveGoogleClientId(db.settings.googleClientId),
        allowPublicRegistration: db.settings.allowPublicRegistration,
        token: nextToken,
        rawUser: user,
        secret: getEffectiveJwtSecret(db.settings.jwtSecret),
      };
    });

    grantOwnerMediaCookie(req, res, result.rawUser, result.secret);
    res.json({
      user: result.user,
      googleClientId: result.googleClientId,
      allowPublicRegistration: result.allowPublicRegistration,
      ...(result.token ? { token: result.token } : {}),
    });
  } catch (err) {
    next(err);
  }
});

// ============================================================================
// 7. HALKA AÇIK PAYLAŞIM ROTALARI (PUBLIC WORKSPACE & FOLDER ROUTES)
// ============================================================================

const publicRouter = Router();

const pendingViewIncrements = new Map<string, number>();
let viewFlushTimer: ReturnType<typeof setTimeout> | null = null;

function flushPendingViewIncrements(): void {
  if (pendingViewIncrements.size === 0) return;
  const snapshot = new Map(pendingViewIncrements);
  pendingViewIncrements.clear();
  void mutateDb((mDb) => {
    for (const [folderId, delta] of snapshot.entries()) {
      const target = mDb.folders.find((f) => f.id === folderId);
      if (target) {
        target.viewCount = (target.viewCount || 0) + delta;
      }
    }
  }).catch(() => {});
}

function schedulePublicViewIncrement(folderId: string): number {
  const nextPending = (pendingViewIncrements.get(folderId) || 0) + 1;
  pendingViewIncrements.set(folderId, nextPending);
  if (!viewFlushTimer) {
    viewFlushTimer = setTimeout(() => {
      viewFlushTimer = null;
      flushPendingViewIncrements();
    }, 10_000);
    viewFlushTimer.unref();
  }
  return nextPending;
}

publicRouter.get('/workspace/:identifier', async (req, res, next) => {
  try {
    const identifier = String(req.params.identifier || '').trim().toLowerCase();
    const db = await readDb();

    // Dahili kullanıcı kimliği (usr_...) üzerinden numaralandırmayı önlemek için yalnızca workspaceSlug veya shareToken eşleştirilir
    const owner = db.users.find(
      (u) =>
        u.workspaceSlug.toLowerCase() === identifier ||
        u.shareToken.toLowerCase() === identifier
    );

    if (!owner) {
      throw new AppError('NOT_FOUND', 'Aranan paylaşım masaüstü bulunamadı.', 404);
    }

    const ip = getClientIp(req);
    const targetKey = `target:${owner.id}`;
    const providedPin = getProvidedPin(req);
    const currentUser = resolveOptionalUser(req, db);
    const isOwner = currentUser?.id === owner.id;

    if (owner.workspacePin && !isOwner) {
      if (pinFailureTracker.isBlocked(ip) || pinFailureTracker.isBlocked(targetKey, 20)) {
        throw new AppError(
          'RATE_LIMITED',
          'Çok fazla hatalı erişim şifresi denemesi yapıldı. Lütfen 10 dakika sonra tekrar deneyin.',
          429
        );
      }
      if (!providedPin || !safeCompareString(providedPin, owner.workspacePin)) {
        if (providedPin) {
          const blockedIp = pinFailureTracker.recordFailure(ip);
          const blockedTarget = pinFailureTracker.recordFailure(targetKey, 20);
          if (blockedIp || blockedTarget) {
            throw new AppError(
              'RATE_LIMITED',
              'Çok fazla hatalı erişim şifresi denemesi yapıldı. Lütfen 10 dakika sonra tekrar deneyin.',
              429
            );
          }
        }
        res.json({
          requiresPin: true,
          workspace: toPublicWorkspace(owner),
          folders: [],
        });
        return;
      }
      pinFailureTracker.reset(ip);
      pinFailureTracker.reset(targetKey);
      updateMediaGrantCookie(req, res, getEffectiveJwtSecret(db.settings.jwtSecret), (prev) => ({
        ...prev,
        ws: { ...(prev.ws || {}), [owner.id]: hashPinToken(owner.workspacePin!) },
      }));
    } else if (isOwner && currentUser) {
      grantOwnerMediaCookie(req, res, currentUser, getEffectiveJwtSecret(db.settings.jwtSecret));
    }

    const folders = db.folders
      .filter((f) => f.ownerId === owner.id && f.isPublished !== false)
      .sort((a, b) => a.orderIndex - b.orderIndex)
      .map(toPublicFolder);

    res.json({
      requiresPin: false,
      workspace: toPublicWorkspace(owner),
      folders,
    });
  } catch (err) {
    next(err);
  }
});

publicRouter.get('/folder/:identifier', async (req, res, next) => {
  try {
    const identifier = String(req.params.identifier || '').trim();
    const workspaceFilter =
      typeof req.query.workspace === 'string' ? req.query.workspace.trim().toLowerCase() : '';
    const db = await readDb();

    // f.id ile doğrudan aramayı engelle; f.id yalnızca ?workspace= parametresi ile eşleşen sahip alanı doğrulandığında kabul edilir
    const folder = db.folders.find((f) => {
      if (f.shareToken === identifier) return true;
      if (workspaceFilter && f.id === identifier) {
        const fOwner = db.users.find((u) => u.id === f.ownerId);
        return Boolean(
          fOwner &&
            (fOwner.workspaceSlug.toLowerCase() === workspaceFilter ||
              fOwner.shareToken.toLowerCase() === workspaceFilter)
        );
      }
      return false;
    });
    if (!folder) {
      throw new AppError('NOT_FOUND', 'Aranan başvuru dosyası bulunamadı.', 404);
    }

    const owner = db.users.find((u) => u.id === folder.ownerId) || null;
    if (workspaceFilter) {
      const ownerMatches =
        owner &&
        (owner.workspaceSlug.toLowerCase() === workspaceFilter ||
          owner.shareToken.toLowerCase() === workspaceFilter);
      if (!ownerMatches) {
        throw new AppError('NOT_FOUND', 'Bu çalışma alanında aranan dosya bulunamadı.', 404);
      }
    }

    const currentUser = resolveOptionalUser(req, db);
    const isOwner = Boolean(currentUser && (currentUser.id === folder.ownerId || !folder.ownerId));

    if (!folder.isPublished && !isOwner) {
      throw new AppError(
        'FORBIDDEN',
        'Bu dosya şu anda Taslak durumundadır ve dış paylaşıma kapalıdır.',
        403
      );
    }

    const ip = getClientIp(req);
    const targetKey = `target:${folder.id}`;
    const requiredPin = folder.sharePin || owner?.workspacePin || '';
    const providedPin = getProvidedPin(req);
    if (requiredPin && !isOwner) {
      if (pinFailureTracker.isBlocked(ip) || pinFailureTracker.isBlocked(targetKey, 20)) {
        throw new AppError(
          'RATE_LIMITED',
          'Çok fazla hatalı erişim şifresi denemesi yapıldı. Lütfen 10 dakika sonra tekrar deneyin.',
          429
        );
      }
      if (!providedPin || !safeCompareString(providedPin, requiredPin)) {
        if (providedPin) {
          const blockedIp = pinFailureTracker.recordFailure(ip);
          const blockedTarget = pinFailureTracker.recordFailure(targetKey, 20);
          if (blockedIp || blockedTarget) {
            throw new AppError(
              'RATE_LIMITED',
              'Çok fazla hatalı erişim şifresi denemesi yapıldı. Lütfen 10 dakika sonra tekrar deneyin.',
              429
            );
          }
        }
        res.json({
          requiresPin: true,
          title: folder.title,
          workspace: owner ? toPublicWorkspace(owner) : null,
        });
        return;
      }
      pinFailureTracker.reset(ip);
      pinFailureTracker.reset(targetKey);
      updateMediaGrantCookie(req, res, getEffectiveJwtSecret(db.settings.jwtSecret), (prev) => ({
        ...prev,
        fl: { ...(prev.fl || {}), [folder.id]: hashPinToken(requiredPin) },
      }));
    } else if (isOwner && currentUser) {
      grantOwnerMediaCookie(req, res, currentUser, getEffectiveJwtSecret(db.settings.jwtSecret));
    }

    // Görüntülenme sayacını disk DoS'unu önlemek için bellekte biriktirip periyodik yaz
    const pendingDelta = !isOwner ? schedulePublicViewIncrement(folder.id) : (pendingViewIncrements.get(folder.id) || 0);
    const folderForResponse: FolderItem = {
      ...folder,
      viewCount: (folder.viewCount || 0) + pendingDelta,
    };

    res.json({
      requiresPin: false,
      folder: toPublicFolder(folderForResponse),
      workspace: owner ? toPublicWorkspace(owner) : null,
    });
  } catch (err) {
    next(err);
  }
});

// ============================================================================
// 8. KLASÖR VE SAYFA YÖNETİM ROTALARI (FOLDERS & PAGES ROUTERS)
// ============================================================================

const foldersRouter = Router();

function generateUniqueDefaultTitle(existingTitles: string[], base = 'Yeni Dosya'): string {
  const normalized = new Set(existingTitles.map((t) => t.trim().toLowerCase()));
  if (!normalized.has(base.toLowerCase())) return base;
  let counter = 2;
  while (normalized.has(`${base.toLowerCase()} (${counter})`)) {
    counter++;
  }
  return `${base} (${counter})`;
}

foldersRouter.get('/', requireAuth, async (req: AuthenticatedRequest, res, next) => {
  try {
    const db = await readDb();
    const authUser = req.authUser!;
    grantOwnerMediaCookie(req, res, authUser, getEffectiveJwtSecret(db.settings.jwtSecret));
    const mine = db.folders
      .filter((f) => f.ownerId === authUser.id)
      .sort((a, b) => a.orderIndex - b.orderIndex)
      .map((f) => ({
        ...f,
        pages: [...f.pages].sort((a, b) => a.orderIndex - b.orderIndex),
      }));
    res.json({
      folders: mine,
      workspace: toPublicWorkspace(authUser),
    });
  } catch (err) {
    next(err);
  }
});

foldersRouter.put('/reorder', requireAuth, requireLegalConsent, async (req: AuthenticatedRequest, res, next) => {
  try {
    const schema = z.object({ folderIds: z.array(z.string().min(1)) });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      throw new AppError('VALIDATION_ERROR', 'Geçersiz klasör sıralama verisi.', 400);
    }

    const ownerId = req.authUser!.id;
    const updatedMine = await mutateDb((db) => {
      const idOrder = parsed.data.folderIds;
      const myFolders = db.folders.filter((f) => f.ownerId === ownerId);
      const otherFolders = db.folders.filter((f) => f.ownerId !== ownerId);

      const folderMap = new Map(myFolders.map((f) => [f.id, f]));
      const reordered: FolderItem[] = [];

      for (const id of idOrder) {
        const item = folderMap.get(id);
        if (item) {
          reordered.push(item);
          folderMap.delete(id);
        }
      }
      for (const remaining of folderMap.values()) {
        reordered.push(remaining);
      }

      reordered.forEach((f, idx) => {
        f.orderIndex = idx;
      });
      db.folders = [...reordered, ...otherFolders];
      return reordered;
    });

    res.json({ folders: updatedMine });
  } catch (err) {
    next(err);
  }
});

foldersRouter.get('/:folderId', requireAuth, async (req: AuthenticatedRequest, res, next) => {
  try {
    const db = await readDb();
    const authUser = req.authUser!;
    const folder = db.folders.find(
      (f) => f.id === req.params.folderId || f.shareToken === req.params.folderId
    );
    if (!folder) {
      throw new AppError('NOT_FOUND', 'Aranan başvuru dosyası bulunamadı.', 404);
    }

    if (folder.ownerId !== authUser.id) {
      throw new AppError('FORBIDDEN', 'Bu dosyayı görüntüleme yetkiniz yok.', 403);
    }

    grantOwnerMediaCookie(req, res, authUser, getEffectiveJwtSecret(db.settings.jwtSecret));
    res.json({
      requiresPin: false,
      folder: {
        ...folder,
        pages: [...folder.pages].sort((a, b) => a.orderIndex - b.orderIndex),
      },
      workspace: toPublicWorkspace(authUser),
    });
  } catch (err) {
    next(err);
  }
});

foldersRouter.post('/', requireAuth, requireLegalConsent, async (req: AuthenticatedRequest, res, next) => {
  try {
    const schema = z.object({
      title: z.string().trim().min(1).max(80).optional(),
      description: z.string().trim().max(300).optional(),
      category: z.string().trim().max(60).optional(),
    });
    const parsed = schema.safeParse(req.body ?? {});
    if (!parsed.success) {
      throw new AppError('VALIDATION_ERROR', 'Geçersiz dosya başlığı.', 400);
    }

    const ownerId = req.authUser!.id;
    const isSuperAdmin = req.authUser!.role === 'superadmin';
    const limits = await getAdaptiveLimits();
    const newFolder = await mutateDb((db) => {
      const now = new Date().toISOString();
      const myFolders = db.folders.filter((f) => f.ownerId === ownerId);
      if (!isSuperAdmin && myFolders.length >= limits.maxFoldersPerUser) {
        throw new AppError('FORBIDDEN', `Maksimum klasör sınırına (${limits.maxFoldersPerUser}) ulaşıldı.`, 403);
      }
      const title =
        parsed.data.title || generateUniqueDefaultTitle(myFolders.map((f) => f.title));

      const folder: FolderItem = {
        id: createFolderId(),
        ownerId,
        title,
        description: parsed.data.description,
        category: parsed.data.category,
        isPublished: true,
        shareToken: createFolderShareToken(),
        viewCount: 0,
        orderIndex: myFolders.length,
        createdAt: now,
        updatedAt: now,
        pages: [],
      };
      db.folders.push(folder);
      return folder;
    });

    res.status(201).json({ folder: newFolder });
  } catch (err) {
    next(err);
  }
});

foldersRouter.patch('/:folderId', requireAuth, requireLegalConsent, async (req: AuthenticatedRequest, res, next) => {
  try {
    const schema = z.object({
      title: z
        .string()
        .trim()
        .min(1, 'Dosya adı boş olamaz')
        .max(80, 'Dosya adı en fazla 80 karakter olabilir')
        .optional(),
      description: z.string().trim().max(300).optional(),
      category: z.string().trim().max(60).optional(),
      isPublished: z.boolean().optional(),
      sharePin: z.string().trim().max(24).optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      throw new AppError(
        'VALIDATION_ERROR',
        parsed.error.issues[0]?.message || 'Geçersiz dosya güncelleme verisi.',
        400
      );
    }

    const ownerId = req.authUser!.id;
    const updatedFolder = await mutateDb((db) => {
      const folder = db.folders.find((f) => f.id === req.params.folderId);
      if (!folder) {
        throw new AppError('NOT_FOUND', 'Güncellenecek dosya bulunamadı.', 404);
      }
      if (folder.ownerId !== ownerId) {
        throw new AppError('FORBIDDEN', 'Bu dosya üzerinde düzenleme yetkiniz yok.', 403);
      }

      if (parsed.data.title !== undefined) folder.title = parsed.data.title;
      if (parsed.data.description !== undefined) folder.description = parsed.data.description;
      if (parsed.data.category !== undefined) folder.category = parsed.data.category;
      if (parsed.data.isPublished !== undefined) folder.isPublished = parsed.data.isPublished;
      if (parsed.data.sharePin !== undefined) {
        folder.sharePin = parsed.data.sharePin || undefined;
      }

      folder.updatedAt = new Date().toISOString();
      return folder;
    });

    res.json({ folder: updatedFolder });
  } catch (err) {
    next(err);
  }
});

foldersRouter.delete('/:folderId', requireAuth, requireLegalConsent, async (req: AuthenticatedRequest, res, next) => {
  try {
    const folderId = assertSafePathSegment(String(req.params.folderId || ''), 'klasör kimliği');
    const ownerId = req.authUser!.id;

    await mutateDb((db) => {
      const idx = db.folders.findIndex((f) => f.id === folderId);
      if (idx === -1) {
        throw new AppError('NOT_FOUND', 'Silinecek dosya bulunamadı.', 404);
      }
      if (db.folders[idx].ownerId !== ownerId) {
        throw new AppError('FORBIDDEN', 'Bu dosyayı silme yetkiniz yok.', 403);
      }
      db.folders.splice(idx, 1);
      db.folders
        .filter((f) => f.ownerId === ownerId)
        .sort((a, b) => a.orderIndex - b.orderIndex)
        .forEach((f, i) => {
          f.orderIndex = i;
        });
    });

    const folderMediaPath = resolveSafeMediaPath(FOLDERS_MEDIA_DIR, folderId);
    await fs.rm(folderMediaPath, { recursive: true, force: true }).catch(() => {});

    res.json({ success: true });
  } catch (err) {
    next(err);
  }
});

const pagesRouter = Router({ mergeParams: true });

const UPLOAD_TMP_DIR = path.join(os.tmpdir(), 'evraka_uploads');
fsSync.mkdirSync(UPLOAD_TMP_DIR, { recursive: true, mode: 0o700 });

const upload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => {
      fsSync.mkdirSync(UPLOAD_TMP_DIR, { recursive: true, mode: 0o700 });
      cb(null, UPLOAD_TMP_DIR);
    },
    filename: (_req, _file, cb) => {
      cb(null, `${Date.now()}_${crypto.randomBytes(16).toString('hex')}`);
    },
  }),
  limits: {
    fileSize: MAX_UPLOAD_FILE_BYTES_BASE,
    files: MAX_FILES_PER_UPLOAD_BASE,
  },
});

function sanitizeFileName(name: string): string {
  const cleaned = String(name || 'belge')
    .replace(/[\x00-\x1F\x7F\u202A-\u202E\u2066-\u2069]/g, '')
    .trim();
  return (cleaned || 'belge').slice(0, 180);
}

function decodeMulterFileName(name: string): string {
  try {
    return sanitizeFileName(Buffer.from(name, 'latin1').toString('utf8'));
  } catch {
    return sanitizeFileName(name);
  }
}

async function cleanupMulterTempFiles(files: Array<Express.Multer.File | undefined>): Promise<void> {
  await Promise.all(
    files.map((f) => (f?.path ? fs.unlink(f.path).catch(() => {}) : Promise.resolve()))
  );
}

pagesRouter.post('/', requireAuth, requireLegalConsent, upload.array('files', MAX_FILES_PER_UPLOAD_BASE), async (req: AuthenticatedRequest, res, next) => {
  const files = (req.files as Express.Multer.File[]) || [];
  try {
    const { folderId: rawFolderId } = req.params as Record<string, string>;
    const folderId = assertSafePathSegment(rawFolderId, 'klasör kimliği');
    const ownerId = req.authUser!.id;
    if (files.length === 0) {
      throw new AppError('VALIDATION_ERROR', 'Lütfen yüklenecek en az bir evrak seçiniz.', 400);
    }

    const limits = await getAdaptiveLimits();
    if (limits.diskFull) {
      throw new AppError(
        'FILE_TOO_LARGE',
        'Sunucu depolama kapasitesi kritik seviyeye ulaştığı için yeni dosya yüklemeleri geçici olarak durduruldu.',
        507 as any
      );
    }
    if (files.length > limits.maxFilesPerUpload) {
      throw new AppError(
        'FILE_TOO_LARGE',
        `Tek seferde en fazla ${limits.maxFilesPerUpload} dosya yüklenebilir.`,
        413
      );
    }
    let totalBytes = 0;
    for (const f of files) {
      totalBytes += f.size;
      if (f.size > limits.maxFileSizeBytes) {
        const maxMb = Math.round(limits.maxFileSizeBytes / (1024 * 1024));
        throw new AppError(
          'FILE_TOO_LARGE',
          `Yüklenen dosya boyutu çok büyük (Maksimum ${maxMb} MB).`,
          413
        );
      }
    }
    if (totalBytes > limits.maxFileSizeBytes) {
      const maxMb = Math.round(limits.maxFileSizeBytes / (1024 * 1024));
      throw new AppError(
        'FILE_TOO_LARGE',
        `Tek seferde yüklenen toplam dosya boyutu en fazla ${maxMb} MB olabilir.`,
        413
      );
    }

    const dbCheck = await readDb();
    const targetFolder = dbCheck.folders.find((f) => f.id === folderId);
    if (!targetFolder) {
      throw new AppError('NOT_FOUND', 'Evrak eklenecek klasör bulunamadı.', 404);
    }
    if (targetFolder.ownerId !== ownerId) {
      throw new AppError('FORBIDDEN', 'Bu klasöre evrak ekleme yetkiniz yok.', 403);
    }
    if (targetFolder.pages.length >= limits.maxPagesPerFolder) {
      throw new AppError(
        'FILE_TOO_LARGE',
        `Bir klasörde en fazla ${limits.maxPagesPerFolder} sayfa bulunabilir.`,
        413
      );
    }

    if (!uploadFileQuotaTracker.consume(getClientIp(req), files.length, limits.maxUploadFilesPer10Min)) {
      throw new AppError(
        'RATE_LIMITED',
        `10 dakika içinde en fazla ${limits.maxUploadFilesPer10Min} dosya yükleyebilirsiniz. Lütfen biraz sonra tekrar deneyin.`,
        429
      );
    }

    const rawInsertAt = req.body?.insertAtIndex;
    const parsedInsertAt =
      rawInsertAt !== undefined && rawInsertAt !== '' ? Number(rawInsertAt) : undefined;

    const createdPageItems: PageItem[] = [];
    const now = new Date().toISOString();

    try {
      for (const file of files) {
        const originalName = decodeMulterFileName(file.originalname);
        const fileBuffer = file.buffer ?? (await fs.readFile(file.path));
        const ingested = await ingestDocumentToPageImages(
          folderId,
          fileBuffer,
          originalName,
          createPageId,
          limits
        );

        for (const item of ingested) {
          createdPageItems.push({
            id: item.pageId,
            orderIndex: 0,
            imageUrl: item.processed.imageUrl,
            thumbnailUrl: item.processed.thumbnailUrl,
            naturalWidth: item.processed.naturalWidth,
            naturalHeight: item.processed.naturalHeight,
            paperSize: 'A4',
            sourceFileName: originalName,
            hotspots: [],
            createdAt: now,
          });
        }
      }
    } catch (err) {
      await Promise.all(
        createdPageItems.map((p) => deletePageMediaFiles(p.imageUrl, p.thumbnailUrl))
      );
      throw err;
    }

    let updatedFolder: FolderItem;
    try {
      updatedFolder = await mutateDb((db) => {
        const folder = db.folders.find((f) => f.id === folderId);
        if (!folder) {
          throw new AppError('NOT_FOUND', 'Evrak eklenecek klasör bulunamadı.', 404);
        }
        if (folder.ownerId !== ownerId) {
          throw new AppError('FORBIDDEN', 'Bu klasöre evrak ekleme yetkiniz yok.', 403);
        }
        if (folder.pages.length + createdPageItems.length > limits.maxPagesPerFolder) {
          throw new AppError(
            'FILE_TOO_LARGE',
            `Bir klasörde en fazla ${limits.maxPagesPerFolder} sayfa bulunabilir.`,
            413
          );
        }

        folder.pages.sort((a, b) => a.orderIndex - b.orderIndex);
        const insertIndex =
          parsedInsertAt !== undefined && !Number.isNaN(parsedInsertAt)
            ? Math.max(0, Math.min(folder.pages.length, parsedInsertAt))
            : folder.pages.length;

        folder.pages.splice(insertIndex, 0, ...createdPageItems);
        folder.pages.forEach((p, idx) => {
          p.orderIndex = idx;
        });
        folder.updatedAt = new Date().toISOString();
        return folder;
      });
    } catch (err) {
      await Promise.all(
        createdPageItems.map((p) => deletePageMediaFiles(p.imageUrl, p.thumbnailUrl))
      );
      throw err;
    }

    res.status(201).json({
      folder: updatedFolder,
      addedPages: createdPageItems,
    });
  } catch (err) {
    next(err);
  } finally {
    await cleanupMulterTempFiles(files);
  }
});

pagesRouter.put('/reorder', requireAuth, requireLegalConsent, async (req: AuthenticatedRequest, res, next) => {
  try {
    const { folderId } = req.params as Record<string, string>;
    const ownerId = req.authUser!.id;
    const schema = z.object({ pageIds: z.array(z.string().min(1)) });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      throw new AppError('VALIDATION_ERROR', 'Geçersiz sayfa sıralama verisi.', 400);
    }

    const updatedFolder = await mutateDb((db) => {
      const folder = db.folders.find((f) => f.id === folderId);
      if (!folder) {
        throw new AppError('NOT_FOUND', 'Klasör bulunamadı.', 404);
      }
      if (folder.ownerId !== ownerId) {
        throw new AppError('FORBIDDEN', 'Bu klasörü düzenleme yetkiniz yok.', 403);
      }

      const pageMap = new Map(folder.pages.map((p) => [p.id, p]));
      const reordered: PageItem[] = [];

      for (const id of parsed.data.pageIds) {
        const p = pageMap.get(id);
        if (p) {
          reordered.push(p);
          pageMap.delete(id);
        }
      }
      for (const rem of pageMap.values()) {
        reordered.push(rem);
      }

      reordered.forEach((p, idx) => {
        p.orderIndex = idx;
      });
      folder.pages = reordered;
      folder.updatedAt = new Date().toISOString();
      return folder;
    });

    res.json({ folder: updatedFolder });
  } catch (err) {
    next(err);
  }
});

pagesRouter.post('/:pageId/replace', requireAuth, requireLegalConsent, upload.single('file'), async (req: AuthenticatedRequest, res, next) => {
  const file = req.file;
  try {
    const { folderId: rawFolderId, pageId: rawPageId } = req.params as Record<string, string>;
    const folderId = assertSafePathSegment(rawFolderId, 'klasör kimliği');
    const pageId = assertSafePathSegment(rawPageId, 'sayfa kimliği');
    const ownerId = req.authUser!.id;
    if (!file) {
      throw new AppError('VALIDATION_ERROR', 'Lütfen değiştirilecek yeni belgeyi seçiniz.', 400);
    }

    const limits = await getAdaptiveLimits();
    if (limits.diskFull) {
      throw new AppError(
        'FILE_TOO_LARGE',
        'Sunucu depolama kapasitesi kritik seviyeye ulaştığı için yeni dosya yüklemeleri geçici olarak durduruldu.',
        507 as any
      );
    }
    if (file.size > limits.maxFileSizeBytes) {
      const maxMb = Math.round(limits.maxFileSizeBytes / (1024 * 1024));
      throw new AppError(
        'FILE_TOO_LARGE',
        `Yüklenen dosya boyutu çok büyük (Maksimum ${maxMb} MB).`,
        413
      );
    }

    const dbCheck = await readDb();
    const checkFolder = dbCheck.folders.find((f) => f.id === folderId);
    if (!checkFolder) {
      throw new AppError('NOT_FOUND', 'Klasör bulunamadı.', 404);
    }
    if (checkFolder.ownerId !== ownerId) {
      throw new AppError('FORBIDDEN', 'Bu klasörü düzenleme yetkiniz yok.', 403);
    }
    const existingPage = checkFolder.pages.find((p) => p.id === pageId);
    if (!existingPage) {
      throw new AppError('NOT_FOUND', 'Değiştirilecek sayfa bulunamadı.', 404);
    }

    if (!uploadFileQuotaTracker.consume(getClientIp(req), 1, limits.maxUploadFilesPer10Min)) {
      throw new AppError(
        'RATE_LIMITED',
        `10 dakika içinde en fazla ${limits.maxUploadFilesPer10Min} dosya yükleyebilirsiniz. Lütfen biraz sonra tekrar deneyin.`,
        429
      );
    }

    const originalName = decodeMulterFileName(file.originalname);
    const fileBuffer = file.buffer ?? (await fs.readFile(file.path));
    let isFirst = true;
    const ingested = await ingestDocumentToPageImages(
      folderId,
      fileBuffer,
      originalName,
      () => {
        if (isFirst) {
          isFirst = false;
          return pageId;
        }
        return createPageId();
      },
      limits
    );

    const oldMedia = {
      imageUrl: existingPage.imageUrl,
      thumbnailUrl: existingPage.thumbnailUrl,
    };

    let updatedFolder: FolderItem;
    try {
      updatedFolder = await mutateDb((db) => {
        const folder = db.folders.find((f) => f.id === folderId);
        if (!folder) {
          throw new AppError('NOT_FOUND', 'Klasör bulunamadı.', 404);
        }
        if (folder.ownerId !== ownerId) {
          throw new AppError('FORBIDDEN', 'Bu klasörü düzenleme yetkiniz yok.', 403);
        }
        if (folder.pages.length + (ingested.length - 1) > limits.maxPagesPerFolder) {
          throw new AppError(
            'FILE_TOO_LARGE',
            `Bir klasörde en fazla ${limits.maxPagesPerFolder} sayfa bulunabilir.`,
            413
          );
        }
        folder.pages.sort((a, b) => a.orderIndex - b.orderIndex);
        const targetIdx = folder.pages.findIndex((p) => p.id === pageId);
        if (targetIdx === -1) {
          throw new AppError('NOT_FOUND', 'Sayfa bulunamadı.', 404);
        }

        const first = ingested[0];
        const current = folder.pages[targetIdx];
        current.imageUrl = first.processed.imageUrl;
        current.thumbnailUrl = first.processed.thumbnailUrl;
        current.naturalWidth = first.processed.naturalWidth;
        current.naturalHeight = first.processed.naturalHeight;
        current.sourceFileName = originalName;

        if (ingested.length > 1) {
          const now = new Date().toISOString();
          const extraPages: PageItem[] = ingested.slice(1).map((extra) => ({
            id: extra.pageId,
            orderIndex: 0,
            imageUrl: extra.processed.imageUrl,
            thumbnailUrl: extra.processed.thumbnailUrl,
            naturalWidth: extra.processed.naturalWidth,
            naturalHeight: extra.processed.naturalHeight,
            paperSize: current.paperSize,
            sourceFileName: originalName,
            hotspots: [],
            createdAt: now,
          }));
          folder.pages.splice(targetIdx + 1, 0, ...extraPages);
        }

        folder.pages.forEach((p, idx) => {
          p.orderIndex = idx;
        });
        folder.updatedAt = new Date().toISOString();
        return folder;
      });
    } catch (err) {
      await Promise.all(
        ingested.map((item) => deletePageMediaFiles(item.processed.imageUrl, item.processed.thumbnailUrl))
      );
      throw err;
    }

    await deletePageMediaFiles(oldMedia.imageUrl, oldMedia.thumbnailUrl);

    res.json({ folder: updatedFolder });
  } catch (err) {
    next(err);
  } finally {
    await cleanupMulterTempFiles([file]);
  }
});

pagesRouter.patch('/:pageId', requireAuth, requireLegalConsent, async (req: AuthenticatedRequest, res, next) => {
  try {
    const { folderId, pageId } = req.params as Record<string, string>;
    const ownerId = req.authUser!.id;
    const limits = await getAdaptiveLimits();
    const schema = z.object({
      paperSize: PaperSizeSchema.optional(),
      hotspots: z.array(HotspotSchema).max(MAX_HOTSPOTS_PER_PAGE_BASE).optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      throw new AppError(
        'VALIDATION_ERROR',
        parsed.error.issues[0]?.message || 'Geçersiz sayfa güncelleme verisi.',
        400
      );
    }
    if (parsed.data.hotspots && parsed.data.hotspots.length > limits.maxHotspotsPerPage) {
      throw new AppError(
        'VALIDATION_ERROR',
        `Bir sayfaya en fazla ${limits.maxHotspotsPerPage} işaret eklenebilir.`,
        400
      );
    }

    const updatedFolder = await mutateDb((db) => {
      const folder = db.folders.find((f) => f.id === folderId);
      if (!folder) {
        throw new AppError('NOT_FOUND', 'Klasör bulunamadı.', 404);
      }
      if (folder.ownerId !== ownerId) {
        throw new AppError('FORBIDDEN', 'Bu klasörü düzenleme yetkiniz yok.', 403);
      }
      const page = folder.pages.find((p) => p.id === pageId);
      if (!page) {
        throw new AppError('NOT_FOUND', 'Sayfa bulunamadı.', 404);
      }

      if (parsed.data.paperSize !== undefined) {
        page.paperSize = parsed.data.paperSize;
      }
      if (parsed.data.hotspots !== undefined) {
        page.hotspots = parsed.data.hotspots;
      }

      folder.updatedAt = new Date().toISOString();
      return folder;
    });

    res.json({ folder: updatedFolder });
  } catch (err) {
    next(err);
  }
});

pagesRouter.delete('/:pageId', requireAuth, requireLegalConsent, async (req: AuthenticatedRequest, res, next) => {
  try {
    const { folderId, pageId } = req.params as Record<string, string>;
    const ownerId = req.authUser!.id;
    let removedPage: PageItem | undefined;

    const updatedFolder = await mutateDb((db) => {
      const folder = db.folders.find((f) => f.id === folderId);
      if (!folder) {
        throw new AppError('NOT_FOUND', 'Klasör bulunamadı.', 404);
      }
      if (folder.ownerId !== ownerId) {
        throw new AppError('FORBIDDEN', 'Bu klasörü düzenleme yetkiniz yok.', 403);
      }
      const idx = folder.pages.findIndex((p) => p.id === pageId);
      if (idx === -1) {
        throw new AppError('NOT_FOUND', 'Silinecek sayfa bulunamadı.', 404);
      }
      [removedPage] = folder.pages.splice(idx, 1);
      folder.pages
        .sort((a, b) => a.orderIndex - b.orderIndex)
        .forEach((p, i) => {
          p.orderIndex = i;
        });
      folder.updatedAt = new Date().toISOString();
      return folder;
    });

    if (removedPage) {
      await deletePageMediaFiles(removedPage.imageUrl, removedPage.thumbnailUrl);
    }

    res.json({ folder: updatedFolder });
  } catch (err) {
    next(err);
  }
});

// ============================================================================
// 9. EXPRESS UYGULAMASI VE PORTABLE SUNUCU BAŞLATICI
// ============================================================================

const CLIENT_DIST_DIR = path.resolve(SERVER_DIR, './public');
const app = express();
const PORT = Number(process.env.PORT) || 3001;

app.disable('x-powered-by');
app.set('trust proxy', 1);

app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('X-Permitted-Cross-Domain-Policies', 'none');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin-allow-popups');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');

  const isPublicEmbedPath = /^\/(demo|d\/[a-zA-Z0-9_-]+|v\/[a-zA-Z0-9_-]+(\/dosya\/[a-zA-Z0-9_-]+)?)$/.test(
    req.path
  );
  const isEmbed = req.query.embed === '1' && isPublicEmbedPath;
  if (!isEmbed) {
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  }

  const frameAncestors = isEmbed
    ? "frame-ancestors 'self' https: http://localhost:* http://127.0.0.1:*;"
    : "frame-ancestors 'self';";
  res.setHeader(
    'Content-Security-Policy',
    [
      "default-src 'self'",
      "script-src 'self' https://accounts.google.com https://apis.google.com",
      "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com https://accounts.google.com",
      "font-src 'self' data: https://fonts.gstatic.com",
      "img-src 'self' data: blob: https://*.googleusercontent.com https://*.ggpht.com https://*.google.com",
      "media-src 'self' data: blob:",
      "connect-src 'self' https://accounts.google.com https://oauth2.googleapis.com https://www.googleapis.com",
      "frame-src 'self' https://accounts.google.com",
      "object-src 'none'",
      "base-uri 'self'",
      "form-action 'self'",
      frameAncestors,
    ].join('; ')
  );
  next();
});

app.use(
  cors((req, callback) => {
    const origin = req.header('Origin');
    if (!origin) {
      callback(null, { origin: true, credentials: false });
      return;
    }
    if (
      configuredCorsOrigins.has(origin) ||
      /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin)
    ) {
      callback(null, { origin: true, credentials: false });
      return;
    }
    try {
      const originHost = new URL(origin).host.toLowerCase();
      const configuredBase = process.env.PUBLIC_BASE_URL?.trim();
      const reqHost = (req.headers.host || '').trim().toLowerCase();
      const publicBaseHost = configuredBase ? new URL(configuredBase).host.toLowerCase() : '';
      const allowedHost =
        originHost &&
        (configuredAllowedHosts.has(originHost) ||
          (publicBaseHost && originHost === publicBaseHost) ||
          (!configuredBase && originHost === reqHost));
      if (allowedHost) {
        callback(null, { origin: true, credentials: false });
        return;
      }
    } catch {
      // ignore malformed origin
    }
    callback(new AppError('FORBIDDEN', 'Yetkisiz CORS kaynağı.', 403));
  })
);

app.use(express.json({ limit: '1mb' }));
app.use('/api', (_req, res, next) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  res.setHeader('Pragma', 'no-cache');
  next();
});
app.use('/api', apiRateLimiter);

app.use('/media', async (req, res, next) => {
  try {
    const m = req.path.match(/^\/folders\/([a-zA-Z0-9_-]{2,80})\/[^/]+$/);
    if (!m) {
      res.status(403).json({ error: { code: 'FORBIDDEN', message: 'Bu medyaya erişim yetkiniz yok.' } });
      return;
    }
    const folderId = m[1];
    const db = await readDb();
    const folder = db.folders.find((f) => f.id === folderId);
    if (!folder) {
      res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Dosya bulunamadı.' } });
      return;
    }
    const owner = db.users.find((u) => u.id === folder.ownerId) || null;
    const requiredPin = folder.sharePin || owner?.workspacePin || '';
    if (folder.isPublished !== false && !requiredPin) {
      next();
      return;
    }

    (res as any)._privateMedia = true;
    const secret = getEffectiveJwtSecret(db.settings.jwtSecret);
    const bearerUser = resolveOptionalUser(req, db);
    const grant = readMediaGrantCookie(req, secret);

    const isOwnerMatch =
      Boolean(bearerUser && bearerUser.id === folder.ownerId) ||
      Boolean(grant?.u && grant.u === folder.ownerId && (grant.tv ?? 1) === (owner?.tokenVersion ?? 1));

    const expectedPinHash = requiredPin ? hashPinToken(requiredPin) : '';
    const isPinMatch =
      folder.isPublished !== false &&
      Boolean(requiredPin) &&
      ((Boolean(grant?.fl?.[folder.id]) && safeCompareString(grant!.fl![folder.id], expectedPinHash)) ||
        (!folder.sharePin &&
          Boolean(owner?.workspacePin) &&
          Boolean(grant?.ws?.[owner!.id]) &&
          safeCompareString(grant!.ws![owner!.id], hashPinToken(owner!.workspacePin!))));

    if (isOwnerMatch || isPinMatch) {
      next();
      return;
    }

    res.status(403).json({ error: { code: 'FORBIDDEN', message: 'Bu medyaya erişim yetkiniz yok.' } });
  } catch (err) {
    next(err);
  }
});

app.use(
  '/media',
  express.static(MEDIA_DIR, {
    maxAge: '365d',
    immutable: true,
    dotfiles: 'deny',
    setHeaders: (res) => {
      if ((res as any)._privateMedia) {
        res.setHeader('Cache-Control', 'private, no-store');
      }
    },
  })
);

app.get('/api/health', (_req, res) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

app.get(
  '/api/admin/legal-consents',
  requireAuth,
  async (req: AuthenticatedRequest, res, next) => {
    try {
      if (!req.authUser || req.authUser.role !== 'superadmin') {
        throw new AppError(
          'FORBIDDEN',
          'Hukuki onam ve kullanıcı kayıtlarına yalnızca sistem yöneticisi erişebilir.',
          403
        );
      }

      const db = await readDb();
      const users = db.users.map((u) => ({
        id: u.id,
        username: u.username,
        email: u.email || null,
        displayName: u.displayName,
        authProvider: u.authProvider,
        role: u.role,
        emailVerified: u.emailVerified !== false,
        createdAt: u.createdAt,
        legalConsent: u.legalConsent || null,
      }));

      let auditEvents: Array<Record<string, unknown>> = [];
      try {
        const raw = await fs.readFile(CONSENT_AUDIT_PATH, 'utf-8');
        auditEvents = raw
          .split(/\r?\n/)
          .filter((l) => l.trim().length > 0)
          .slice(-500)
          .map((l) => {
            try {
              return JSON.parse(l) as Record<string, unknown>;
            } catch {
              return null;
            }
          })
          .filter((item): item is Record<string, unknown> => item !== null)
          .reverse();
      } catch {
        auditEvents = [];
      }

      res.json({
        termsVersion: LEGAL_TERMS_VERSION,
        kvkkVersion: LEGAL_KVKK_VERSION,
        termsSha256: LEGAL_TERMS_SHA256,
        kvkkSha256: LEGAL_KVKK_SHA256,
        users,
        auditEvents,
      });
    } catch (err) {
      next(err);
    }
  }
);

app.use('/api/auth', authRouter);
app.use('/api/workspace', workspaceRouter);
app.use('/api/public', publicRouter);
app.use('/api/folders', foldersRouter);
app.use('/api/folders/:folderId/pages', pagesRouter);

if (fsSync.existsSync(CLIENT_DIST_DIR)) {
  app.use(express.static(CLIENT_DIST_DIR));
  app.get('*', (req, res, next) => {
    if (req.path.startsWith('/api') || req.path.startsWith('/media')) {
      next();
      return;
    }
    res.sendFile(path.join(CLIENT_DIST_DIR, 'index.html'));
  });
}

app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
  if (err instanceof AppError) {
    res.status(err.statusCode).json({
      error: {
        code: err.code,
        message: err.message,
      },
    });
    return;
  }

  if (err instanceof multer.MulterError) {
    if (err.code === 'LIMIT_FILE_SIZE') {
      res.status(413).json({
        error: {
          code: 'FILE_TOO_LARGE',
          message: 'Yüklenen dosya boyutu çok büyük (Maksimum 120 MB).',
        },
      });
      return;
    }
    res.status(400).json({
      error: {
        code: 'VALIDATION_ERROR',
        message: `Dosya yükleme hatası: ${err.message}`,
      },
    });
    return;
  }

  if (err instanceof URIError || (err instanceof SyntaxError && (err as any).status === 400)) {
    res.status(400).json({
      error: {
        code: 'VALIDATION_ERROR',
        message: 'Geçersiz istek formatı.',
      },
    });
    return;
  }

  console.error('Unhandled Server Error:', err);
  res.status(500).json({
    error: {
      code: 'CONVERSION_FAILED',
      message: 'Sunucu tarafında beklenmeyen bir işlem hatası oluştu.',
    },
  });
});

async function cleanupStaleUploadTmpFiles(): Promise<void> {
  try {
    const entries = await fs.readdir(UPLOAD_TMP_DIR, { withFileTypes: true });
    const cutoff = Date.now() - 60 * 60 * 1000;
    await Promise.all(
      entries.map(async (entry) => {
        if (!entry.isFile()) return;
        const full = path.join(UPLOAD_TMP_DIR, entry.name);
        const st = await fs.stat(full).catch(() => null);
        if (st && st.mtimeMs < cutoff) {
          await fs.unlink(full).catch(() => {});
        }
      })
    );
  } catch {
    // ignore tmp cleanup errors
  }
}

async function start() {
  await readDb();
  await cleanupStaleUploadTmpFiles();
  const cleaned = await cleanupOrphanMediaFiles().catch(() => 0);
  if (cleaned > 0) {
    console.log(`[STORAGE] ${cleaned} adet kullanılmayan yetim medya öğesi temizlendi.`);
  }
  const host = (process.env.HOST || '').trim();
  const onListening = () => {
    console.log(
      `[SERVER] 3D Fiziksel Dosya Rehberi Platformu çalışıyor: http://${host || 'localhost'}:${PORT}`
    );
    if (process.env.AUTO_OPEN_BROWSER === '1' && process.platform === 'win32') {
      execFile('cmd.exe', ['/c', 'start', '', `http://localhost:${PORT}`], () => {});
    }
  };
  if (host) {
    app.listen(PORT, host, onListening);
  } else {
    app.listen(PORT, onListening);
  }
}

start().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
