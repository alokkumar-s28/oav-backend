// ============================================================================
// OAV MANTRA - HARDENED SUPABASE EDGE FUNCTION BACKEND API
// Framework: Deno / TypeScript (Supabase Edge Runtime)
// ============================================================================

import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.39.8";

const ADMIN_COOKIE_NAME = "oav_admin_session";
const STUDENT_COOKIE_NAME = "oav_student_session";
const ADMIN_SESSION_TTL_SEC = 12 * 60 * 60;
const STUDENT_SESSION_TTL_SEC = 7 * 24 * 60 * 60;

const LEGACY_ROLL_MAP: Record<string, string> = {
  "OAV-615491-TO96": "01",
  "OAV-699191-TSUP": "02",
  "OAV-512545-LJ7A": "03",
  "OAV-218090-U740": "04",
  "OAV-374592-88KA": "05",
  "OAV-104940-GD46": "06",
  "OAV-243298-UH9P": "07",
  "OAV-171129-PS3Q": "08",
  "OAV-421505-OUVS": "09",
  "OAV-727490-S3SJ": "10",
  "OAV-783213-TZTQ": "11",
  "OAV-726311-2C0R": "12",
  "OAV-905222-6JKY": "13",
  "OAV-056313-4OWX": "14",
  "OAV-212980-GDFK": "15",
  "OAV-420919-ZQPI": "16",
  "OAV-234552-HH0C": "17",
  "OAV-090507-K0AM": "18",
  "OAV-934626-MYFU": "19",
  "OAV-702404-ZD73": "20",
  "OAV-820657-4HAP": "21",
  "OAV-397651-KLLU": "22",
  "OAV-404602-4JBQ": "23",
  "OAV-434496-6TBM": "24",
  "OAV-301029-DI5B": "25",
  "OAV-559111-PN6D": "26",
  "OAV-274684-R8T6": "27",
  "OAV-835588-XHML": "28",
  "OAV-416435-FFTX": "29",
  "OAV-413472-U76T": "30",
  "OAV-588563-GPKI": "31",
  "OAV-223455-QT71": "32",
};

function getEnv(key: string): string {
  const denoObj = (globalThis as { Deno?: { env?: { get(k: string): string | undefined } } }).Deno;
  return String(denoObj?.env?.get(key) || "").trim();
}

const supabaseUrl = getEnv("SUPABASE_URL") || getEnv("NEXT_PUBLIC_SUPABASE_URL") || "https://bnlymzocydhmpuzmiwlz.supabase.co";
const supabaseKey =
  getEnv("SUPABASE_SERVICE_ROLE_KEY") ||
  getEnv("SUPABASE_SECRET_KEY") ||
  getEnv("SUPABASE_SERVICE_KEY") ||
  getEnv("SUPABASE_ANON_KEY");
const supabase = createClient(supabaseUrl, supabaseKey || "missing-key");

function getAllowedCorsHeaders(req: Request): Record<string, string> {
  const origin = req.headers.get("origin") || "";
  const extra = getEnv("ALLOWED_ORIGINS").split(",").map((s) => s.trim()).filter(Boolean);
  const allowed = [
    "https://oavmantra.vercel.app",
    "http://localhost:3000",
    "http://127.0.0.1:3000",
    ...extra,
  ];
  const headers: Record<string, string> = {
    "Vary": "Origin",
    "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
    "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "SAMEORIGIN",
    "Referrer-Policy": "strict-origin-when-cross-origin",
    "Cache-Control": "no-store, no-cache, must-revalidate, private",
  };
  if (origin && allowed.includes(origin)) {
    headers["Access-Control-Allow-Origin"] = origin;
    headers["Access-Control-Allow-Credentials"] = "true";
  }
  return headers;
}

function jsonResponse(req: Request, data: unknown, status = 200, extraHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json",
      ...getAllowedCorsHeaders(req),
      ...extraHeaders,
    },
  });
}

const rateBuckets = new Map<string, number[]>();
const MAX_RATE_BUCKETS = 2000;
let rateCleanupTick = 0;

function allowRateLimit(req: Request, bucket: string, maxPerMin = 30): boolean {
  const realIp = String(req.headers.get("x-real-ip") || "").trim();
  const fwd = String(req.headers.get("x-forwarded-for") || "").split(",")[0].trim();
  const ip = realIp || fwd || "unknown";
  const key = `${bucket}:${ip}`;
  const now = Date.now();
  rateCleanupTick = (rateCleanupTick + 1) % 250;
  if (rateCleanupTick === 0 || rateBuckets.size >= MAX_RATE_BUCKETS) {
    for (const [k, stamps] of rateBuckets.entries()) {
      const fresh = stamps.filter((t) => now - t < 60_000);
      if (fresh.length === 0) rateBuckets.delete(k);
      else rateBuckets.set(k, fresh);
    }
    while (rateBuckets.size >= MAX_RATE_BUCKETS) {
      const oldestKey = rateBuckets.keys().next().value;
      if (oldestKey === undefined) break;
      rateBuckets.delete(oldestKey);
    }
  }
  const recent = (rateBuckets.get(key) || []).filter((t) => now - t < 60_000);
  recent.push(now);
  rateBuckets.set(key, recent);
  return recent.length <= maxPerMin;
}

async function readJsonSafe(req: Request): Promise<Record<string, any> | null> {
  try {
    const text = await req.text();
    if (!text.trim()) return {};
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function clean(val: unknown, maxLen = 200): string {
  return String(val ?? "").replace(/[\u0000-\u001F\u007F]/g, " ").replace(/\s+/g, " ").trim().slice(0, maxLen);
}

function isValidEmail(raw: unknown): boolean {
  const email = String(raw || "").replace(/[\r\n\0]+/g, " ").trim().toLowerCase();
  if (!email || email.length > 120) return false;
  if (/[,;<>\"'\s\\]|\.\./.test(email)) return false;
  const parts = email.split("@");
  if (parts.length !== 2) return false;
  const [local, domain] = parts;
  if (!local || local.length > 64 || !domain || domain.length > 100) return false;
  if (local.startsWith(".") || local.endsWith(".")) return false;
  if (/\.(con|cmo|ocm|cim)$/i.test(domain)) return false;
  return /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+$/i.test(local) &&
    /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i.test(domain);
}

function normalizeIndianMobile(raw: unknown): string {
  const digits = String(raw || "").replace(/\D/g, "");
  if (/^[6-9]\d{9}$/.test(digits)) return digits;
  if (/^0([6-9]\d{9})$/.test(digits)) return digits.slice(1);
  if (/^91([6-9]\d{9})$/.test(digits)) return digits.slice(2);
  if (/^0091([6-9]\d{9})$/.test(digits)) return digits.slice(4);
  return "";
}

function normalizeGrade(raw: unknown): string {
  const s = String(raw || "").trim().toUpperCase().replace(/^CLASS\s*/i, "");
  const map: Record<string, string> = { "6": "VI", "7": "VII", "8": "VIII", "9": "IX", "10": "X", "VI": "VI", "VII": "VII", "VIII": "VIII", "IX": "IX", "X": "X" };
  return map[s] || "";
}

function normalizeEnrollmentId(raw: unknown): string {
  const val = String(raw || "").trim().toUpperCase();
  return /^[A-Z0-9-]{3,50}$/.test(val) ? val : "";
}

function generateEnrollmentId(): string {
  const num = crypto.getRandomValues(new Uint32Array(1))[0] % 900000 + 100000;
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const rnd = crypto.getRandomValues(new Uint8Array(4));
  let suffix = "";
  for (let i = 0; i < 4; i++) suffix += chars.charAt(rnd[i] % chars.length);
  return `OAV-${num}-${suffix}`;
}

function assignRollNumbers(students: any[]): any[] {
  const asc = [...students].sort((a, b) => Number(a.id || 0) - Number(b.id || 0));
  const used = new Set<number>(Object.values(LEGACY_ROLL_MAP).map(Number));
  const idToRoll: Record<string, string> = {};
  for (const s of asc) {
    const rawId = String(s.enrollment_id || "").trim().toUpperCase();
    if (LEGACY_ROLL_MAP[rawId]) {
      idToRoll[rawId] = LEGACY_ROLL_MAP[rawId];
      continue;
    }
    const rawNum = Number(s.id || 0);
    let candidate = rawNum > 0 && rawNum <= 32 ? rawNum + 32 : (rawNum || 1);
    while (used.has(candidate)) candidate++;
    used.add(candidate);
    idToRoll[rawId] = String(candidate).padStart(2, "0");
  }
  return students.map((s) => ({
    ...s,
    roll_no: idToRoll[String(s.enrollment_id || "").trim().toUpperCase()] ?? null,
  }));
}

function timingSafeEqualStr(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const ab = enc.encode(a);
  const bb = enc.encode(b);
  const len = Math.max(ab.length, bb.length, 1);
  let diff = ab.length ^ bb.length;
  for (let i = 0; i < len; i++) {
    diff |= (ab[i] ?? 0) ^ (bb[i] ?? 0);
  }
  return diff === 0;
}

async function hmacHex(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message));
  return Array.from(new Uint8Array(sig)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

function parseCookies(req: Request): Record<string, string> {
  const out: Record<string, string> = {};
  const raw = req.headers.get("cookie") || "";
  for (const part of raw.split(";")) {
    const idx = part.indexOf("=");
    if (idx > 0) {
      const k = part.slice(0, idx).trim();
      const v = part.slice(idx + 1).trim();
      if (k) {
        try {
          out[k] = decodeURIComponent(v);
        } catch {
          out[k] = v;
        }
      }
    }
  }
  return out;
}

function getStudentSessionSecret(): string {
  return (
    getEnv("STUDENT_SESSION_SECRET") ||
    getEnv("ADMIN_TOKEN") ||
    getEnv("SUPABASE_SERVICE_ROLE_KEY") ||
    getEnv("SUPABASE_SECRET_KEY") ||
    getEnv("SUPABASE_SERVICE_KEY")
  );
}

async function isAdminAuthorized(req: Request, validToken: string): Promise<boolean> {
  if (!validToken) return false;
  const authHeader = req.headers.get("Authorization") || "";
  const bearer = authHeader.replace(/^Bearer\s+/i, "").trim();
  if (bearer && timingSafeEqualStr(bearer, validToken)) return true;

  const cookies = parseCookies(req);
  const cookieVal = cookies[ADMIN_COOKIE_NAME];
  if (!cookieVal || !cookieVal.includes(".")) return false;
  const [expStr, sig] = cookieVal.split(".");
  const exp = Number(expStr);
  if (!Number.isFinite(exp) || exp < Math.floor(Date.now() / 1000)) return false;
  const expectedSig = await hmacHex(validToken, `admin:${expStr}`);
  return Boolean(sig && timingSafeEqualStr(sig, expectedSig));
}

const SINGLE_SESSION_IDLE_MS = 30 * 60 * 1000;
const fallbackEdgeLocks = new Map<string, { nonce: string; expiresAt: number }>();

async function readStudentSessionTokenRaw(req: Request): Promise<{ enrollmentId: string; exp: number; nonce: string } | null> {
  const secret = getStudentSessionSecret();
  if (!secret) return null;
  const cookies = parseCookies(req);
  const raw = cookies[STUDENT_COOKIE_NAME];
  if (!raw) return null;
  const parts = raw.split(".");
  if (parts.length !== 4) return null;
  const [expStr, rawId, nonce, sig] = parts;
  const exp = Number(expStr);
  const cleanId = normalizeEnrollmentId(rawId);
  if (!Number.isFinite(exp) || exp < Math.floor(Date.now() / 1000) || !cleanId || !nonce || !sig) return null;
  const expected = await hmacHex(secret, `student:${expStr}:${cleanId}:${nonce}`);
  if (!timingSafeEqualStr(sig, expected)) return null;
  return { enrollmentId: cleanId, exp, nonce };
}

async function resolveStudentSession(req: Request): Promise<any | null> {
  const token = await readStudentSessionTokenRaw(req);
  if (!token) return null;

  const { data: student, error: stErr } = await supabase.from("students").select("*").eq("enrollment_id", token.enrollmentId).maybeSingle();
  if (stErr || !student) return null;

  const hasDbLockCols = Object.prototype.hasOwnProperty.call(student, "active_session_nonce");
  if (hasDbLockCols) {
    const dbNonce = String(student.active_session_nonce || "").trim();
    const dbExpMs = student.active_session_expires_at ? Date.parse(student.active_session_expires_at) : 0;
    if (!dbNonce || !timingSafeEqualStr(token.nonce, dbNonce) || !Number.isFinite(dbExpMs) || dbExpMs <= Date.now()) {
      return null;
    }
    if (dbExpMs - Date.now() < 25 * 60 * 1000) {
      const nextIso = new Date(Date.now() + SINGLE_SESSION_IDLE_MS).toISOString();
      await supabase.from("students").update({ active_session_expires_at: nextIso }).eq("enrollment_id", student.enrollment_id).eq("active_session_nonce", dbNonce);
    }
  } else {
    const mem = fallbackEdgeLocks.get(String(student.enrollment_id).toUpperCase());
    if (mem) {
      if (!timingSafeEqualStr(token.nonce, mem.nonce) || mem.expiresAt <= Date.now()) return null;
      mem.expiresAt = Date.now() + SINGLE_SESSION_IDLE_MS;
    }
  }

  const { data: allStudents } = await supabase.from("students").select("id, enrollment_id").order("id", { ascending: true }).limit(10000);
  const withRoll = assignRollNumbers(allStudents || [student]).find((s) => s.enrollment_id === student.enrollment_id);
  const { active_session_nonce, ...safeStudent } = student;
  return { ...safeStudent, roll_no: withRoll?.roll_no ?? null };
}

function validateImageDataUrl(rawUrl: string): { valid: boolean; error?: string; mimeType?: string; ext?: string; dataUrl?: string } {
  const match = String(rawUrl || "").trim().match(/^data:image\/(jpeg|jpg|png|webp);base64,([A-Za-z0-9+/=\r\n]+)$/i);
  if (!match) return { valid: false, error: "Unsupported image format. Only JPEG, PNG, and WebP images are permitted." };
  const decl = match[1].toLowerCase() === "jpg" ? "jpeg" : match[1].toLowerCase();
  const b64 = match[2].replace(/\s+/g, "");
  if (b64.length > 7_000_000) return { valid: false, error: "Image exceeds 5 MB upload limit." };
  try {
    const binStr = atob(b64);
    if (binStr.length < 16 || binStr.length > 5 * 1024 * 1024) {
      return { valid: false, error: "Image is empty or exceeds the 5 MB limit." };
    }
    const b0 = binStr.charCodeAt(0), b1 = binStr.charCodeAt(1), b2 = binStr.charCodeAt(2), b3 = binStr.charCodeAt(3);
    const isJpeg = b0 === 0xff && b1 === 0xd8 && b2 === 0xff;
    const isPng = b0 === 0x89 && b1 === 0x50 && b2 === 0x4e && b3 === 0x47;
    const isWebp = binStr.startsWith("RIFF") && binStr.slice(8, 12) === "WEBP";
    if ((decl === "jpeg" && !isJpeg) || (decl === "png" && !isPng) || (decl === "webp" && !isWebp)) {
      return { valid: false, error: "Image binary signature does not match declared file format." };
    }
  } catch {
    return { valid: false, error: "Invalid base64 image payload." };
  }
  return { valid: true, mimeType: `image/${decl}`, ext: decl === "jpeg" ? "jpg" : decl, dataUrl: `data:image/${decl};base64,${b64}` };
}

function safeExternalHttpUrl(rawUrl: string): string {
  const str = String(rawUrl || "").trim();
  if (!str) return "";
  try {
    const u = new URL(str);
    if (u.protocol !== "https:" && u.protocol !== "http:") return "";
    let h = u.hostname.toLowerCase().replace(/^\[|\]$/g, "").split("%")[0];
    if (h.startsWith("::ffff:")) {
      const mapped = h.slice(7);
      if (/^\d+\.\d+\.\d+\.\d+$/.test(mapped)) {
        h = mapped;
      } else {
        const hexParts = mapped.split(":");
        if (hexParts.length === 2) {
          const hi = parseInt(hexParts[0], 16);
          const lo = parseInt(hexParts[1], 16);
          if (Number.isFinite(hi) && Number.isFinite(lo)) {
            h = `${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`;
          }
        }
      }
    }
    if (
      !h ||
      h === "localhost" ||
      h === "0.0.0.0" ||
      h === "::1" ||
      h === "::" ||
      h.endsWith(".local") ||
      h.endsWith(".internal") ||
      h.endsWith(".localhost") ||
      /^0\./.test(h) ||
      /^127\./.test(h) ||
      /^10\./.test(h) ||
      /^192\.168\./.test(h) ||
      /^169\.254\./.test(h) ||
      /^172\.(1[6-9]|2\d|3[0-1])\./.test(h) ||
      /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(h) ||
      /^(f[cd]|fe[89ab])/i.test(h)
    ) {
      return "";
    }
    return u.href;
  } catch {
    return "";
  }
}

function safeDriveUrl(rawUrl: unknown): string {
  const str = String(rawUrl || "").trim();
  if (!str) return "";
  try {
    const u = new URL(str);
    if (u.protocol !== "https:") return "";
    const h = u.hostname.toLowerCase();
    if (
      h === "drive.google.com" ||
      h === "googleusercontent.com" ||
      h === "docs.google.com" ||
      h.endsWith(".googleusercontent.com")
    ) {
      return u.href;
    }
    return "";
  } catch {
    return "";
  }
}

function safeDecodeUriPart(raw: string): { ok: true; value: string } | { ok: false } {
  try {
    return { ok: true, value: decodeURIComponent(raw) };
  } catch {
    return { ok: false };
  }
}

function cookieSecurityAttr(req: Request): string {
  try {
    const proto = String(req.headers.get("x-forwarded-proto") || "").toLowerCase();
    const isHttps = proto === "https" || new URL(req.url).protocol === "https:";
    return isHttps ? "; Secure" : "";
  } catch {
    return "; Secure";
  }
}

async function insertWithSchemaFallback(table: string, payload: Record<string, unknown>) {
  const copy = { ...payload };
  for (let attempt = 0; attempt < 4; attempt++) {
    if (Object.keys(copy).length === 0) return { data: null, error: { message: "No valid columns remaining for insert." } };
    const res = await supabase.from(table).insert([copy]).select();
    if (!res.error) return res;
    const msg = String(res.error.message || "");
    const m = msg.match(/column ['"]([\w_]+)['"]|['"]([\w_]+)['"] column/i);
    const col = m ? (m[1] || m[2]) : null;
    if (col && col in copy) {
      delete copy[col];
      continue;
    }
    return res;
  }
  return { data: null, error: { message: "Insert failed after schema retries." } };
}

async function updateWithSchemaFallback(table: string, patch: Record<string, unknown>, colName: string, colVal: string) {
  const copy = { ...patch };
  for (let attempt = 0; attempt < 4; attempt++) {
    if (Object.keys(copy).length === 0) return { data: null, error: { message: "No valid columns remaining for update." } };
    const res = await supabase.from(table).update(copy).eq(colName, colVal).select();
    if (!res.error) return res;
    const msg = String(res.error.message || "");
    const m = msg.match(/column ['"]([\w_]+)['"]|['"]([\w_]+)['"] column/i);
    const col = m ? (m[1] || m[2]) : null;
    if (col && col in copy) {
      delete copy[col];
      continue;
    }
    return res;
  }
  return { data: null, error: { message: "Update failed after schema retries." } };
}

serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: getAllowedCorsHeaders(req) });
  }
  if (!supabaseKey) {
    return jsonResponse(req, { error: "Server Supabase key is not configured." }, 503);
  }

  const url = new URL(req.url);
  let pathname = url.pathname.replace(/^\/functions\/v1\/api/, "").replace(/^\/api/, "");
  if (!pathname || pathname === "") pathname = "/";
  const method = req.method;

  try {
    // Health check
    if ((pathname === "/" || pathname === "/health") && method === "GET") {
      return jsonResponse(req, {
        status: "online",
        engine: "OAV Mantra Edge Security Gateway",
        dbConfigured: Boolean(supabaseUrl && supabaseKey),
        adminConfigured: Boolean(getEnv("ADMIN_TOKEN")),
        timestamp: new Date().toISOString(),
      });
    }

    // Public Aggregate Stats (zero PII)
    if (pathname === "/stats" && method === "GET") {
      if (!allowRateLimit(req, "stats", 30)) return jsonResponse(req, { error: "Too many requests. Please wait a minute." }, 429);
      const { data: rows, error } = await supabase.from("students").select("city").limit(10000);
      if (error) return jsonResponse(req, { error: error.message }, 500);
      const districts = new Set<string>();
      for (const r of (rows || [])) {
        const c = clean(r.city, 80);
        if (c) districts.add(c.split(",")[0].trim());
      }
      return jsonResponse(req, {
        totalStudents: (rows || []).length,
        districtCount: districts.size,
        districts: Array.from(districts),
      });
    }

    // GET /announcements
    if (pathname === "/announcements" && method === "GET") {
      if (!allowRateLimit(req, "announcements", 60)) return jsonResponse(req, { error: "Too many requests." }, 429);
      const { data, error } = await supabase
        .from("announcements")
        .select("id, title, message, type, created_at")
        .eq("is_active", true)
        .order("created_at", { ascending: false })
        .limit(10);
      if (error) return jsonResponse(req, { error: error.message }, 400);
      return jsonResponse(req, { announcements: data || [] }, 200);
    }

    // POST /enroll
    if (pathname === "/enroll" && method === "POST") {
      if (!allowRateLimit(req, "enroll", 15)) return jsonResponse(req, { error: "Too many enrollment requests. Please wait a minute." }, 429);
      const body = await readJsonSafe(req);
      if (!body) return jsonResponse(req, { error: "Invalid JSON payload." }, 400);

      const mobile = normalizeIndianMobile(body.mobile);
      const email = clean(body.email, 120).toLowerCase();
      const full_name = clean(body.name || body.fullName || body.full_name, 80);
      const student_class = normalizeGrade(body.class || body.studentClass || body.student_class || "VI");
      const city = clean(body.city, 100);
      const school = clean(body.school, 160);

      if (!/^[A-Za-z .'-]{2,80}$/.test(full_name)) return jsonResponse(req, { error: "Please enter a valid student full name." }, 400);
      if (!mobile) return jsonResponse(req, { error: "Please enter a valid 10-digit Indian mobile number." }, 400);
      if (!isValidEmail(email)) return jsonResponse(req, { error: "Please enter a valid email address." }, 400);
      if (!student_class) return jsonResponse(req, { error: "Please select a valid class (VI to X)." }, 400);
      if (!city) return jsonResponse(req, { error: "Please select a valid district or city." }, 400);

      // Multiple students (siblings, etc.) may register & log in with the same mobile or email.
      // Reuse pending_payment only when exact same mobile, class, and name double-submitted.
      const { data: existingSameMobClass } = await supabase
        .from("students")
        .select("enrollment_id, status, full_name")
        .eq("mobile", mobile)
        .eq("student_class", student_class)
        .eq("status", "pending_payment")
        .limit(10);

      const cleanFullLower = full_name.toLowerCase();
      const pendingMatch = (existingSameMobClass || []).find(
        (s: any) => String(s.full_name || "").trim().toLowerCase() === cleanFullLower
      );
      if (pendingMatch) {
        return jsonResponse(req, { success: true, reused: true, enrollmentId: pendingMatch.enrollment_id }, 200);
      }

      const enrollment_id = generateEnrollmentId();
      const payload = {
        enrollment_id,
        full_name,
        mobile,
        email,
        student_class,
        school_type: clean(body.schoolType || body.school_type || "OAV", 40) || "OAV",
        city,
        school: school || "General School",
        status: "pending_payment",
      };
      const { error } = await insertWithSchemaFallback("students", payload);
      if (error) {
        const msg = String(error.message || "");
        if ((error as any).code === "23505" || /duplicate key|unique constraint/i.test(msg)) {
          return jsonResponse(req, {
            code: "LEGACY_UNIQUE_CONSTRAINT",
            error: "Database has an older unique restriction on mobile or email. Admin: run supabase/add_single_session_lock.sql in Supabase SQL Editor."
          }, 409);
        }
        return jsonResponse(req, { error: msg || "Enrollment failed." }, 400);
      }
      return jsonResponse(req, { success: true, enrollmentId: enrollment_id }, 201);
    }

    // POST /payments
    if ((pathname === "/payments" || pathname === "/payment") && method === "POST") {
      if (!allowRateLimit(req, "payments", 20)) return jsonResponse(req, { error: "Too many payment requests. Please wait a minute." }, 429);
      const body = await readJsonSafe(req);
      if (!body) return jsonResponse(req, { error: "Invalid JSON payload." }, 400);

      const enrollment_id = normalizeEnrollmentId(body.enrollmentId || body.enrollment_id);
      if (!enrollment_id) return jsonResponse(req, { error: "A valid Enrollment ID is required." }, 400);

      const { data: stRow, error: stErr } = await supabase.from("students").select("enrollment_id, full_name, student_class, status").eq("enrollment_id", enrollment_id).maybeSingle();
      if (stErr) return jsonResponse(req, { error: stErr.message }, 400);
      if (!stRow) return jsonResponse(req, { error: "Enrollment ID not found." }, 404);
      const stLower = String(stRow.status || "").toLowerCase();
      if (stLower === "active" || stLower === "verified") {
        return jsonResponse(req, { error: "This account is already verified and active." }, 409);
      }
      if (stLower === "payment_review" || stLower === "pending_verification") {
        return jsonResponse(req, { error: "Your payment proof is already submitted and awaiting verification." }, 409);
      }
      if (stLower === "suspended" || stLower === "rejected") {
        return jsonResponse(req, { error: "Payment cannot be submitted for a suspended or rejected enrollment." }, 403);
      }

      const rawTx = clean(body.transactionId || body.transaction_id, 80);
      const rawScreenshot = typeof body.paymentScreenshot === "string" ? body.paymentScreenshot : (typeof body.payment_screenshot === "string" ? body.payment_screenshot : "");
      const preUploadedDriveUrl = safeDriveUrl(body.driveFileUrl);
      const hasTx = rawTx.length >= 5;
      const hasRawImg = rawScreenshot.startsWith("data:image/");

      if (!hasTx && !hasRawImg && !preUploadedDriveUrl) {
        return jsonResponse(req, { error: "Payment proof required: Transaction ID or valid image screenshot." }, 400);
      }

      let validImg: ReturnType<typeof validateImageDataUrl> | null = null;
      if (hasRawImg) {
        validImg = validateImageDataUrl(rawScreenshot);
        if (!validImg.valid) return jsonResponse(req, { error: validImg.error }, 400);
      }

      const txnToSave = hasTx ? rawTx : `PROOF-${Date.now().toString(36).toUpperCase()}-${Math.floor(1000 + Math.random() * 9000)}`;
      let driveFileUrl = preUploadedDriveUrl;
      const driveWebhookUrl = getEnv("GOOGLE_DRIVE_WEBHOOK_URL");
      const driveSecretKey = getEnv("OAV_DRIVE_SECRET_KEY");

      if (!driveFileUrl && driveWebhookUrl && driveSecretKey && validImg?.dataUrl) {
        try {
          const driveRes = await fetch(driveWebhookUrl, {
            method: "POST",
            headers: { "Content-Type": "text/plain;charset=utf-8" },
            body: JSON.stringify({
              secretKey: driveSecretKey,
              action: "upload_payment",
              folderType: "payments",
              base64Data: validImg.dataUrl,
              studentName: stRow.full_name || enrollment_id,
              enrollmentId: enrollment_id,
              transactionId: txnToSave,
              amount: 500,
              paymentDate: clean(body.paymentDate || body.payment_date, 30) || new Date().toISOString().slice(0, 10),
            }),
          });
          const driveJson = await driveRes.json().catch(() => ({}));
          const candUrl = safeDriveUrl(driveJson.webViewLink || driveJson.fileUrl);
          if (driveRes.ok && driveJson.success !== false && candUrl) driveFileUrl = candUrl;
        } catch (driveErr: any) {
          console.warn("[Drive Webhook] Payment upload error:", driveErr.message);
        }
      }

      const payload: Record<string, unknown> = {
        enrollment_id,
        amount: 500,
        transaction_id: txnToSave,
        payment_date: clean(body.paymentDate || body.payment_date, 30) || new Date().toISOString().slice(0, 10),
        payment_method: ["quickupi", "qr", "netbanking", "card"].includes(String(body.paymentMethod || body.payment_method || "quickupi"))
          ? String(body.paymentMethod || body.payment_method || "quickupi")
          : "quickupi",
        status: "pending_verification",
      };

      if (driveFileUrl) {
        payload.drive_file_url = driveFileUrl;
        payload.payment_screenshot = driveFileUrl;
      } else if (validImg?.dataUrl) {
        if (validImg.dataUrl.length > 450_000) {
          return jsonResponse(req, { error: "Screenshot exceeds inline fallback size limit and Drive relay is unavailable. Please upload a compressed image (<320 KB) or submit UTR." }, 400);
        }
        payload.payment_screenshot = validImg.dataUrl;
      }

      const { error: payErr } = await insertWithSchemaFallback("payments", payload);
      if (payErr) return jsonResponse(req, { error: payErr.message }, 400);
      const { error: stUpdErr } = await supabase.from("students").update({ status: "payment_review" }).eq("enrollment_id", enrollment_id);
      if (stUpdErr) return jsonResponse(req, { error: stUpdErr.message }, 400);
      return jsonResponse(req, { success: true, driveUploaded: Boolean(driveFileUrl), driveFileUrl: driveFileUrl || null }, 200);
    }

    // POST /student/login
    if ((pathname === "/student/login" || pathname === "/login") && method === "POST") {
      if (!allowRateLimit(req, "student_login", 15)) return jsonResponse(req, { error: "Too many login attempts. Please wait a minute." }, 429);
      const secret = getStudentSessionSecret();
      if (!secret) return jsonResponse(req, { error: "Session signing secret not configured." }, 503);

      const body = await readJsonSafe(req);
      if (!body) return jsonResponse(req, { error: "Invalid JSON payload." }, 400);

      const rawId = normalizeEnrollmentId(body.enrollmentId || body.enrollment_id);
      const cleanMobile = normalizeIndianMobile(body.mobile);
      if (!rawId || !cleanMobile) {
        return jsonResponse(req, { error: "Please enter a valid Enrollment ID and 10-digit Indian mobile number." }, 400);
      }

      const strippedId = rawId.replace(/^OAV-/, "");
      const { data, error } = await supabase
        .from("students")
        .select("*")
        .in("enrollment_id", [rawId, `OAV-${strippedId}`, strippedId])
        .in("mobile", [cleanMobile, `+91${cleanMobile}`, `91${cleanMobile}`]);

      if (error) return jsonResponse(req, { error: error.message }, 400);
      if (!data || data.length === 0) return jsonResponse(req, { error: "Invalid Enrollment ID or Registered Mobile number." }, 401);
      const student = data[0];

      if (student.status === "payment_review" || student.status === "pending_verification") {
        return jsonResponse(req, { code: "PAYMENT_UNDER_REVIEW", status: student.status, error: "Verification Pending: Your payment is under review." }, 403);
      }
      if (student.status === "pending_payment") {
        return jsonResponse(req, { code: "PAYMENT_REQUIRED", status: "pending_payment", error: "Payment Required: Please submit payment proof on the homepage." }, 403);
      }
      if (student.status === "rejected") {
        return jsonResponse(req, { code: "PAYMENT_REJECTED", status: "rejected", error: "Payment Rejected. Contact helpline +91 89175 31123." }, 403);
      }
      if (student.status !== "active" && student.status !== "verified") {
        return jsonResponse(req, { code: "ACCOUNT_SUSPENDED", status: student.status, error: "Account Suspended. Contact helpline +91 89175 31123." }, 403);
      }

      // Single-active-session lock per Student Enrollment ID
      const incomingToken = await readStudentSessionTokenRaw(req);
      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();
      const hasDbLockCols = Object.prototype.hasOwnProperty.call(student, "active_session_nonce");
      const memLock = fallbackEdgeLocks.get(String(student.enrollment_id).toUpperCase());
      const curNonce = hasDbLockCols ? String(student.active_session_nonce || "").trim() : (memLock ? memLock.nonce : "");
      const curExpMs = hasDbLockCols ? (student.active_session_expires_at ? Date.parse(student.active_session_expires_at) : 0) : (memLock ? memLock.expiresAt : 0);
      const lockActive = Boolean(curNonce && Number.isFinite(curExpMs) && curExpMs > nowMs);
      const sameHolder = Boolean(incomingToken && incomingToken.enrollmentId === String(student.enrollment_id).toUpperCase() && curNonce && timingSafeEqualStr(incomingToken.nonce, curNonce));
      if (lockActive && !sameHolder) {
        return jsonResponse(req, {
          code: "SESSION_ALREADY_ACTIVE",
          error: `Enrollment ID ${student.enrollment_id} is already logged in on another device or browser. Only one active session is allowed per Student ID at a time.`
        }, 409);
      }

      const exp = String(Math.floor(nowMs / 1000) + STUDENT_SESSION_TTL_SEC);
      const nonceBytes = crypto.getRandomValues(new Uint8Array(8));
      const nonce = Array.from(nonceBytes).map((b) => b.toString(16).padStart(2, "0")).join("");
      const lockExpIso = new Date(nowMs + SINGLE_SESSION_IDLE_MS).toISOString();

      if (hasDbLockCols) {
        const orClauses = ["active_session_nonce.is.null", "active_session_expires_at.is.null", `active_session_expires_at.lte.${nowIso}`];
        if (sameHolder && /^[a-f0-9]{16,64}$/i.test(curNonce)) {
          orClauses.push(`active_session_nonce.eq.${curNonce}`);
        }
        const lockUpd = await supabase
          .from("students")
          .update({ active_session_nonce: nonce, active_session_expires_at: lockExpIso })
          .eq("enrollment_id", student.enrollment_id)
          .or(orClauses.join(","))
          .select("enrollment_id");
        if (lockUpd.error) {
          if (/active_session_nonce|active_session_expires_at/i.test(String(lockUpd.error.message || ""))) {
            fallbackEdgeLocks.set(String(student.enrollment_id).toUpperCase(), { nonce, expiresAt: nowMs + SINGLE_SESSION_IDLE_MS });
          } else {
            return jsonResponse(req, { error: lockUpd.error.message }, 500);
          }
        } else if (!lockUpd.data || lockUpd.data.length === 0) {
          return jsonResponse(req, {
            code: "SESSION_ALREADY_ACTIVE",
            error: `Enrollment ID ${student.enrollment_id} was just logged in on another device. Only one active session is allowed at a time.`
          }, 409);
        }
      } else {
        fallbackEdgeLocks.set(String(student.enrollment_id).toUpperCase(), { nonce, expiresAt: nowMs + SINGLE_SESSION_IDLE_MS });
      }

      const sig = await hmacHex(secret, `student:${exp}:${student.enrollment_id}:${nonce}`);
      const cookieVal = `${STUDENT_COOKIE_NAME}=${encodeURIComponent(`${exp}.${student.enrollment_id}.${nonce}.${sig}`)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${STUDENT_SESSION_TTL_SEC}${cookieSecurityAttr(req)}`;
      const { active_session_nonce, ...safeStudent } = student;

      return jsonResponse(req, { success: true, student: safeStudent, redirect: "dashboard.html" }, 200, { "Set-Cookie": cookieVal });
    }

    // POST /student/logout
    if (pathname === "/student/logout" && method === "POST") {
      const token = await readStudentSessionTokenRaw(req);
      if (token) {
        const mem = fallbackEdgeLocks.get(String(token.enrollmentId).toUpperCase());
        if (mem && timingSafeEqualStr(token.nonce, mem.nonce)) fallbackEdgeLocks.delete(String(token.enrollmentId).toUpperCase());
        await supabase.from("students").update({ active_session_nonce: null, active_session_expires_at: null }).eq("enrollment_id", token.enrollmentId).eq("active_session_nonce", token.nonce);
      }
      return jsonResponse(req, { success: true }, 200, {
        "Set-Cookie": `${STUDENT_COOKIE_NAME}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${cookieSecurityAttr(req)}`,
      });
    }

    // POST /student/heartbeat
    if (pathname === "/student/heartbeat" && method === "POST") {
      const token = await readStudentSessionTokenRaw(req);
      const student = token ? await resolveStudentSession(req) : null;
      if (!student) {
        return jsonResponse(req, { authenticated: false, error: "Session expired or ended." }, 401, {
          "Set-Cookie": `${STUDENT_COOKIE_NAME}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${cookieSecurityAttr(req)}`,
        });
      }
      const nextExpMs = Date.now() + SINGLE_SESSION_IDLE_MS;
      const mem = fallbackEdgeLocks.get(String(student.enrollment_id).toUpperCase());
      if (mem) mem.expiresAt = nextExpMs;
      if (token) {
        await supabase.from("students").update({ active_session_expires_at: new Date(nextExpMs).toISOString() }).eq("enrollment_id", student.enrollment_id).eq("active_session_nonce", token.nonce);
      }
      return jsonResponse(req, { success: true, active: true }, 200);
    }

    // Authenticated Student Routes: /student/me, /dashboard, /student/photo, /student/parent-contact
    if (pathname === "/student/me" || pathname === "/dashboard" || pathname === "/student/photo" || pathname === "/photo" || pathname === "/student/parent-contact") {
      const student = await resolveStudentSession(req);
      if (!student) return jsonResponse(req, { authenticated: false, error: "Please log in to continue." }, 401);
      const isActive = student.status === "active" || student.status === "verified";
      if (!isActive) {
        return jsonResponse(req, { authenticated: false, status: student.status, error: "Account verification required." }, 403, {
          "Set-Cookie": `${STUDENT_COOKIE_NAME}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${cookieSecurityAttr(req)}`,
        });
      }

      if (pathname === "/student/me" && method === "GET") {
        return jsonResponse(req, { authenticated: true, student }, 200);
      }

      if (pathname === "/dashboard" && method === "GET") {
        const [pRes, cRes] = await Promise.all([
          supabase.from("payments").select("id, amount, transaction_id, payment_date, payment_method, status, drive_file_url").eq("enrollment_id", student.enrollment_id).order("id", { ascending: false }),
          supabase.from("courses").select("id, title, subject, student_class, description").eq("published", true).eq("student_class", student.student_class),
        ]);
        if (pRes.error) return jsonResponse(req, { error: pRes.error.message }, 400);
        if (cRes.error) return jsonResponse(req, { error: cRes.error.message }, 400);
        return jsonResponse(req, { authenticated: true, student, courses: cRes.data || [], payments: pRes.data || [] }, 200);
      }

      if ((pathname === "/student/photo" || pathname === "/photo") && method === "POST") {
        if (!allowRateLimit(req, "student_photo", 15)) return jsonResponse(req, { error: "Too many upload attempts. Please wait a minute." }, 429);
        const body = await readJsonSafe(req);
        if (!body) return jsonResponse(req, { error: "Invalid JSON payload." }, 400);
        const photo = body.highResPhoto || body.photo || "";
        const preUploadedDriveUrl = safeDriveUrl(body.driveFileUrl);
        if (!photo && !preUploadedDriveUrl) return jsonResponse(req, { error: "A valid image photo is required." }, 400);

        let validImg: ReturnType<typeof validateImageDataUrl> | null = null;
        if (photo) {
          validImg = validateImageDataUrl(String(photo));
          if (!validImg.valid) return jsonResponse(req, { error: validImg.error }, 400);
        }

        let drivePhotoUrl = preUploadedDriveUrl;
        const driveWebhookUrl = getEnv("GOOGLE_DRIVE_WEBHOOK_URL");
        const driveSecretKey = getEnv("OAV_DRIVE_SECRET_KEY");
        if (!drivePhotoUrl && driveWebhookUrl && driveSecretKey && validImg?.dataUrl) {
          try {
            const driveRes = await fetch(driveWebhookUrl, {
              method: "POST",
              headers: { "Content-Type": "text/plain;charset=utf-8" },
              body: JSON.stringify({
                secretKey: driveSecretKey,
                action: "upload_photo",
                folderType: "photos",
                base64Data: validImg.dataUrl,
                studentName: student.full_name,
                enrollmentId: student.enrollment_id,
                studentClass: student.student_class || "VI",
              }),
            });
            const driveJson = await driveRes.json().catch(() => ({}));
            const cand = safeDriveUrl(driveJson.webViewLink || driveJson.fileUrl);
            if (driveRes.ok && driveJson.success !== false && cand) drivePhotoUrl = cand;
          } catch (driveErr: any) {
            console.warn("[Drive Webhook] Photo upload error:", driveErr.message);
          }
        }

        if (!drivePhotoUrl && validImg?.dataUrl && validImg.dataUrl.length > 350_000) {
          return jsonResponse(req, { error: "Photo exceeds inline fallback size limit and Drive relay is unavailable. Please upload a compressed photo (<250 KB)." }, 400);
        }
        const updatePayload: Record<string, unknown> = drivePhotoUrl
          ? { drive_photo_url: drivePhotoUrl, photo: drivePhotoUrl }
          : { photo: validImg?.dataUrl || "" };

        const { data, error } = await updateWithSchemaFallback("students", updatePayload, "enrollment_id", student.enrollment_id);
        if (error) return jsonResponse(req, { error: error.message }, 400);
        const updated = Array.isArray(data) ? data[0] : data;
        return jsonResponse(req, { success: true, photo: updatePayload.photo, driveUploaded: Boolean(drivePhotoUrl), driveFileUrl: drivePhotoUrl || null, student: updated }, 200);
      }

      if (pathname === "/student/parent-contact" && method === "POST") {
        const body = await readJsonSafe(req);
        if (!body) return jsonResponse(req, { error: "Invalid JSON payload." }, 400);
        const rawPar = String(body.parentMobile ?? body.parent_mobile ?? "").trim();
        const clearRequested = body.clear === true || rawPar === "";
        const parentName = clean(body.parentName || body.parent_name, 120);
        const regMob = normalizeIndianMobile(student.mobile);

        let parMob: string | null = null;
        if (!clearRequested) {
          parMob = normalizeIndianMobile(rawPar);
          if (!parMob) return jsonResponse(req, { error: "Please enter a valid 10-digit Indian Parent/Guardian mobile number, or leave empty to clear." }, 400);
          if (regMob && parMob === regMob) return jsonResponse(req, { error: "Parent/Guardian number must differ from your registered mobile." }, 400);
        }

        const patch: Record<string, unknown> = clearRequested
          ? { parent_mobile: null, parent_name: null }
          : { parent_mobile: parMob, ...(parentName ? { parent_name: parentName } : {}) };
        const { error } = await updateWithSchemaFallback("students", patch, "enrollment_id", student.enrollment_id);
        if (error) return jsonResponse(req, { error: error.message }, 400);
        return jsonResponse(req, { success: true, cleared: clearRequested, parent_mobile: parMob, parent_name: clearRequested ? null : (parentName || null) }, 200);
      }
    }

    const validAdminToken = getEnv("ADMIN_TOKEN");

    // GET /lessons (Active student -> own class only, or Verified Admin)
    if (pathname === "/lessons" && method === "GET") {
      const adminOk = await isAdminAuthorized(req, validAdminToken);
      const student = adminOk ? null : await resolveStudentSession(req);
      if (!adminOk && (!student || (student.status !== "active" && student.status !== "verified"))) {
        return jsonResponse(req, { error: "Please log in with an active account to view lessons." }, 401);
      }
      const rawClass = url.searchParams.get("class");
      if (rawClass !== null && rawClass.trim() !== "" && !normalizeGrade(rawClass)) {
        return jsonResponse(req, { error: "Invalid class parameter (VI to X required)." }, 400);
      }
      const reqClass = normalizeGrade(rawClass);
      const stuClass = student ? normalizeGrade(student.student_class) : "";
      if (student && reqClass && stuClass && reqClass !== stuClass) {
        return jsonResponse(req, { error: `Access Denied: Enrolled only in Class ${stuClass}.` }, 403);
      }
      const targetClass = (adminOk ? reqClass : stuClass) || "VI";
      const { data, error } = await supabase
        .from("lessons")
        .select("*")
        .eq("student_class", targetClass)
        .order("position", { ascending: true })
        .order("id", { ascending: true });
      if (error) return jsonResponse(req, { error: error.message }, 400);
      return jsonResponse(req, { lessons: data || [], studentClass: targetClass }, 200);
    }

    // GET /notes (Active student -> own class only, or Verified Admin)
    if (pathname === "/notes" && method === "GET") {
      const adminOk = await isAdminAuthorized(req, validAdminToken);
      const student = adminOk ? null : await resolveStudentSession(req);
      if (!adminOk && (!student || (student.status !== "active" && student.status !== "verified"))) {
        return jsonResponse(req, { error: "Please log in with an active account to view study notes." }, 401);
      }
      const rawClass = url.searchParams.get("class");
      if (rawClass !== null && rawClass.trim() !== "" && !normalizeGrade(rawClass)) {
        return jsonResponse(req, { error: "Invalid class parameter (VI to X required)." }, 400);
      }
      const reqClass = normalizeGrade(rawClass);
      const stuClass = student ? normalizeGrade(student.student_class) : "";
      if (student && reqClass && stuClass && reqClass !== stuClass) {
        return jsonResponse(req, { error: `Access Denied: Enrolled only in Class ${stuClass}.` }, 403);
      }
      const targetClass = (adminOk ? reqClass : stuClass) || "VI";
      const { data, error } = await supabase
        .from("study_notes")
        .select("*")
        .eq("student_class", targetClass)
        .order("id", { ascending: false });
      if (error) return jsonResponse(req, { error: error.message }, 400);
      return jsonResponse(req, { notes: data || [], studentClass: targetClass }, 200);
    }

    // GET & POST /progress (Authenticated Student Only)
    if (pathname === "/progress") {
      const student = await resolveStudentSession(req);
      if (!student || (student.status !== "active" && student.status !== "verified")) {
        return jsonResponse(req, { error: "Please log in to view or update lesson progress." }, 401);
      }

      if (method === "GET") {
        const [lessonsRes, lpRes, qrRes] = await Promise.all([
          supabase.from("lessons").select("id").eq("student_class", student.student_class),
          supabase.from("lesson_progress").select("lesson_id, status, completed_at").eq("enrollment_id", student.enrollment_id),
          supabase.from("quiz_results").select("id, subject, score, total, created_at").eq("enrollment_id", student.enrollment_id).order("id", { ascending: false }),
        ]);
        if (lessonsRes.error) return jsonResponse(req, { error: lessonsRes.error.message }, 400);
        if (lpRes.error) return jsonResponse(req, { error: lpRes.error.message }, 400);
        if (qrRes.error) return jsonResponse(req, { error: qrRes.error.message }, 400);
        const lessons = lessonsRes.data || [];
        const validIds = new Set(lessons.map((l: any) => Number(l.id)));
        const rows = (lpRes.data || []).filter((r: any) => validIds.has(Number(r.lesson_id)));
        const completedIds = rows.filter((r: any) => r.status === "completed" || (r.status !== "viewed" && Boolean(r.completed_at))).map((r: any) => r.lesson_id);
        return jsonResponse(req, {
          completed_lesson_ids: completedIds,
          viewed_lesson_ids: rows.map((r: any) => r.lesson_id),
          quiz_results: qrRes.data || [],
          totalLessons: lessons.length,
          completedLessons: completedIds.length,
        }, 200);
      }

      if (method === "POST") {
        const body = await readJsonSafe(req);
        if (!body) return jsonResponse(req, { error: "Invalid JSON payload." }, 400);
        const lesson_id = Number(body.lessonId || body.lesson_id);
        if (!Number.isInteger(lesson_id) || lesson_id < 1) return jsonResponse(req, { error: "Invalid lesson ID." }, 400);

        const { data: lessonOk, error: lessonErr } = await supabase.from("lessons").select("id").eq("id", lesson_id).eq("student_class", student.student_class).maybeSingle();
        if (lessonErr) return jsonResponse(req, { error: lessonErr.message }, 400);
        if (!lessonOk) return jsonResponse(req, { error: "Lesson not found in your registered batch." }, 403);

        if (body.status === "viewed") {
          const { data: existing, error: exErr } = await supabase
            .from("lesson_progress")
            .select("lesson_id, status, completed_at")
            .eq("enrollment_id", student.enrollment_id)
            .eq("lesson_id", lesson_id)
            .maybeSingle();
          if (exErr) return jsonResponse(req, { error: exErr.message }, 400);
          if (!existing || (existing.status !== "completed" && !existing.completed_at)) {
            const { error: upErr } = await supabase.from("lesson_progress").upsert({
              enrollment_id: student.enrollment_id,
              lesson_id,
              status: "viewed",
              viewed_at: new Date().toISOString(),
              completed_at: null,
            }, { onConflict: "enrollment_id,lesson_id" });
            if (upErr) return jsonResponse(req, { error: upErr.message }, 400);
          }
        } else if (body.completed === false) {
          const { error: delErr } = await supabase.from("lesson_progress").delete().eq("enrollment_id", student.enrollment_id).eq("lesson_id", lesson_id);
          if (delErr) return jsonResponse(req, { error: delErr.message }, 400);
        } else {
          const nowIso = new Date().toISOString();
          const { error: upErr } = await supabase.from("lesson_progress").upsert({
            enrollment_id: student.enrollment_id,
            lesson_id,
            status: "completed",
            viewed_at: nowIso,
            completed_at: nowIso,
          }, { onConflict: "enrollment_id,lesson_id" });
          if (upErr) return jsonResponse(req, { error: upErr.message }, 400);
        }
        return jsonResponse(req, { success: true }, 200);
      }
    }

    // POST /quiz (Authenticated Student Only)
    if (pathname === "/quiz" && method === "POST") {
      const student = await resolveStudentSession(req);
      if (!student || (student.status !== "active" && student.status !== "verified")) {
        return jsonResponse(req, { error: "Please log in to submit quiz scores." }, 401);
      }
      const body = await readJsonSafe(req);
      if (!body) return jsonResponse(req, { error: "Invalid JSON payload." }, 400);
      const total = Math.min(100, Math.max(1, Math.trunc(Number(body.total) || 5)));
      const score = Math.min(total, Math.max(0, Math.trunc(Number(body.score) || 0)));
      const { error } = await supabase.from("quiz_results").insert([{
        enrollment_id: student.enrollment_id,
        student_class: student.student_class || "VI",
        subject: clean(body.subject || "Comprehensive", 60),
        score,
        total,
      }]);
      if (error) return jsonResponse(req, { error: error.message }, 400);
      return jsonResponse(req, { success: true, score, total, percentage: Math.round((score / total) * 100) }, 200);
    }

    // =========================================================================
    // ADMIN PORTAL ENDPOINTS (Fail-Closed unless ADMIN_TOKEN Secret Set)
    // =========================================================================
    if (pathname === "/admin/session" && method === "GET") {
      const ok = await isAdminAuthorized(req, validAdminToken);
      return jsonResponse(req, { authenticated: ok, configured: Boolean(validAdminToken) }, 200);
    }

    if (pathname === "/admin/login" && method === "POST") {
      if (!allowRateLimit(req, "admin_login", 10)) return jsonResponse(req, { authenticated: false, error: "Too many login attempts. Please wait a minute." }, 429);
      if (!validAdminToken) {
        return jsonResponse(req, { authenticated: false, error: "ADMIN_TOKEN secret is not configured in Edge Function." }, 503);
      }
      const body = await readJsonSafe(req);
      if (!body) return jsonResponse(req, { error: "Invalid JSON payload." }, 400);
      const authHeader = req.headers.get("Authorization") || "";
      const bearer = authHeader.replace(/^Bearer\s+/i, "").trim();
      const supplied = String(body.password || body.token || bearer || "").trim();
      if (!supplied || !timingSafeEqualStr(supplied, validAdminToken)) {
        return jsonResponse(req, { authenticated: false, error: "Incorrect administrator password." }, 401);
      }
      const exp = String(Math.floor(Date.now() / 1000) + ADMIN_SESSION_TTL_SEC);
      const sig = await hmacHex(validAdminToken, `admin:${exp}`);
      return jsonResponse(req, { success: true, authenticated: true }, 200, {
        "Set-Cookie": `${ADMIN_COOKIE_NAME}=${exp}.${sig}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${ADMIN_SESSION_TTL_SEC}${cookieSecurityAttr(req)}`,
      });
    }

    if (pathname === "/admin/logout" && method === "POST") {
      return jsonResponse(req, { success: true }, 200, {
        "Set-Cookie": `${ADMIN_COOKIE_NAME}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${cookieSecurityAttr(req)}`,
      });
    }

    if (pathname.startsWith("/admin")) {
      if (!validAdminToken) return jsonResponse(req, { error: "ADMIN_TOKEN not configured." }, 503);
      const ok = await isAdminAuthorized(req, validAdminToken);
      if (!ok) return jsonResponse(req, { error: "Unauthorized admin access." }, 401);
    }

    if (pathname === "/admin/overview" && method === "GET") {
      const [sRes, pRes, lRes, nRes] = await Promise.all([
        supabase.from("students").select("status").limit(10000),
        supabase.from("payments").select("amount, status").limit(10000),
        supabase.from("lessons").select("id").limit(10000),
        supabase.from("study_notes").select("id").limit(10000),
      ]);
      if (sRes.error) return jsonResponse(req, { error: sRes.error.message }, 500);
      if (pRes.error) return jsonResponse(req, { error: pRes.error.message }, 500);
      const students = sRes.data || [];
      const payments = pRes.data || [];
      const verifiedRevenue = payments.filter((p: any) => p.status === "verified").reduce((sum: number, p: any) => sum + (Number(p.amount) || 0), 0);
      return jsonResponse(req, {
        totalStudents: students.length,
        activeStudents: students.filter((s: any) => s.status === "active" || s.status === "verified").length,
        pendingPayments: payments.filter((p: any) => p.status === "pending_verification").length,
        paymentReview: students.filter((s: any) => s.status === "payment_review" || s.status === "pending_payment").length,
        totalRevenue: verifiedRevenue,
        verifiedRevenue,
        totalLessons: (lRes.data || []).length,
        totalNotes: (nRes.data || []).length,
      }, 200);
    }

    if (pathname === "/admin/payments" && method === "GET") {
      const [pRes, sRes] = await Promise.all([
        supabase.from("payments").select("*").order("id", { ascending: false }).limit(10000),
        supabase.from("students").select("enrollment_id, full_name, mobile, student_class, school, city, photo, drive_photo_url").limit(10000),
      ]);
      if (pRes.error) return jsonResponse(req, { error: pRes.error.message }, 500);
      if (sRes.error) return jsonResponse(req, { error: sRes.error.message }, 500);
      const map: Record<string, any> = {};
      (sRes.data || []).forEach((s: any) => { map[s.enrollment_id] = s; });
      const formatted = (pRes.data || []).map((p: any) => {
        const s = map[p.enrollment_id] || {};
        return { ...p, full_name: s.full_name || "Enrolled Student", mobile: s.mobile || "-", student_class: s.student_class || "-", school: s.school || "-", city: s.city || "-", photo: s.photo || null, drive_photo_url: s.drive_photo_url || null };
      });
      return jsonResponse(req, { payments: formatted }, 200);
    }

    if (pathname === "/admin/students" && method === "GET") {
      const [sRes, pRes] = await Promise.all([
        supabase.from("students").select("*").order("id", { ascending: false }).limit(10000),
        supabase.from("payments").select("*").order("id", { ascending: false }).limit(10000),
      ]);
      if (sRes.error) return jsonResponse(req, { error: sRes.error.message }, 500);
      if (pRes.error) return jsonResponse(req, { error: pRes.error.message }, 500);
      const students = assignRollNumbers(sRes.data || []);
      const payments = pRes.data || [];
      const formatted = students.map((s: any) => {
        const p = payments.find((pay: any) => pay.enrollment_id === s.enrollment_id);
        const expMs = s.active_session_expires_at ? Date.parse(s.active_session_expires_at) : 0;
        const sessionActive = Boolean(s.active_session_nonce && Number.isFinite(expMs) && expMs > Date.now());
        const { active_session_nonce, ...safeStudent } = s;
        return {
          ...safeStudent,
          session_active: sessionActive,
          session_expires_at: s.active_session_expires_at || null,
          payment_status: p ? p.status : (s.status === "active" ? "verified" : "unpaid"),
          transaction_id: p ? p.transaction_id : null,
          amount: p ? p.amount : null,
          payment_id: p ? p.id : null
        };
      });
      return jsonResponse(req, { students: formatted }, 200);
    }

    if (pathname.match(/^\/admin\/payments\/[^/]+\/verify$/) && method === "POST") {
      const paymentId = Number(pathname.split("/")[3]);
      if (!Number.isInteger(paymentId) || paymentId < 1) return jsonResponse(req, { error: "Invalid payment ID." }, 400);
      const { data: pData, error: fetchErr } = await supabase.from("payments").select("*").eq("id", paymentId).maybeSingle();
      if (fetchErr) return jsonResponse(req, { error: fetchErr.message }, 400);
      if (!pData) return jsonResponse(req, { error: "Payment record not found" }, 404);
      if (String(pData.status || "").toLowerCase() !== "pending_verification") {
        return jsonResponse(req, { error: `Payment #${paymentId} is already ${pData.status}.` }, 409);
      }
      const pUpd = await supabase.from("payments").update({ status: "verified", verified_at: new Date().toISOString() }).eq("id", paymentId).eq("status", "pending_verification").select();
      if (pUpd.error) return jsonResponse(req, { error: pUpd.error.message }, 400);
      if (!pUpd.data || pUpd.data.length === 0) return jsonResponse(req, { error: `Payment #${paymentId} was already processed.` }, 409);
      const sUpd = await supabase.from("students").update({ status: "active" }).eq("enrollment_id", pData.enrollment_id);
      if (sUpd.error) {
        await supabase.from("payments").update({ status: "pending_verification", verified_at: null }).eq("id", paymentId);
        return jsonResponse(req, { error: sUpd.error.message }, 400);
      }
      return jsonResponse(req, { success: true, studentNotified: false }, 200);
    }

    if (pathname.match(/^\/admin\/payments\/[^/]+\/reject$/) && method === "POST") {
      const paymentId = Number(pathname.split("/")[3]);
      if (!Number.isInteger(paymentId) || paymentId < 1) return jsonResponse(req, { error: "Invalid payment ID." }, 400);
      const { data: pData, error: fetchErr } = await supabase.from("payments").select("*").eq("id", paymentId).maybeSingle();
      if (fetchErr) return jsonResponse(req, { error: fetchErr.message }, 400);
      if (!pData) return jsonResponse(req, { error: "Payment record not found" }, 404);
      if (String(pData.status || "").toLowerCase() !== "pending_verification") {
        return jsonResponse(req, { error: `Payment #${paymentId} is already ${pData.status}.` }, 409);
      }
      const pUpd = await supabase.from("payments").update({ status: "rejected" }).eq("id", paymentId).eq("status", "pending_verification").select();
      if (pUpd.error) return jsonResponse(req, { error: pUpd.error.message }, 400);
      if (!pUpd.data || pUpd.data.length === 0) return jsonResponse(req, { error: `Payment #${paymentId} was already processed.` }, 409);
      let stRes = await updateWithSchemaFallback("students", {
        status: "rejected",
        active_session_nonce: null,
        active_session_expires_at: null,
      }, "enrollment_id", pData.enrollment_id);
      if (stRes.error) {
        stRes = await updateWithSchemaFallback("students", {
          status: "suspended",
          active_session_nonce: null,
          active_session_expires_at: null,
        }, "enrollment_id", pData.enrollment_id);
        if (stRes.error) return jsonResponse(req, { error: stRes.error.message }, 400);
      }
      return jsonResponse(req, { success: true, studentNotified: false }, 200);
    }

    if (pathname.match(/^\/admin\/students\/[^/]+\/status$/) && method === "POST") {
      const decodedId = safeDecodeUriPart(pathname.split("/")[3] || "");
      if (!decodedId.ok) return jsonResponse(req, { error: "Invalid URL encoding in enrollment ID." }, 400);
      const enrollmentId = normalizeEnrollmentId(decodedId.value);
      if (!enrollmentId) return jsonResponse(req, { error: "Invalid enrollment ID." }, 400);
      const body = await readJsonSafe(req);
      if (!body) return jsonResponse(req, { error: "Invalid JSON payload." }, 400);
      const status = clean(body.status, 30);
      if (!["active", "pending_payment", "payment_review", "suspended", "rejected"].includes(status)) {
        return jsonResponse(req, { error: "Invalid status value." }, 400);
      }
      const statusPatch: Record<string, unknown> = { status };
      if (status !== "active" && status !== "verified") {
        statusPatch.active_session_nonce = null;
        statusPatch.active_session_expires_at = null;
      }
      let res = await updateWithSchemaFallback("students", statusPatch, "enrollment_id", enrollmentId);
      if (res.error && status === "rejected") {
        res = await updateWithSchemaFallback("students", { ...statusPatch, status: "suspended" }, "enrollment_id", enrollmentId);
      }
      if (res.error) return jsonResponse(req, { error: res.error.message }, 400);
      if (!res.data || res.data.length === 0) return jsonResponse(req, { error: "Student not found." }, 404);
      return jsonResponse(req, { success: true }, 200);
    }

    if (pathname.match(/^\/admin\/students\/[^/]+\/reset-session$/) && method === "POST") {
      const decodedId = safeDecodeUriPart(pathname.split("/")[3] || "");
      if (!decodedId.ok) return jsonResponse(req, { error: "Invalid URL encoding in enrollment ID." }, 400);
      const enrollmentId = normalizeEnrollmentId(decodedId.value);
      if (!enrollmentId) return jsonResponse(req, { error: "Invalid enrollment ID." }, 400);
      const { data, error } = await updateWithSchemaFallback("students", { active_session_nonce: null, active_session_expires_at: null }, "enrollment_id", enrollmentId);
      if (error) return jsonResponse(req, { error: error.message }, 400);
      if (!data || data.length === 0) return jsonResponse(req, { error: "Student not found." }, 404);
      return jsonResponse(req, { success: true, message: "Student session lock cleared." }, 200);
    }

    const delStudentMatch = pathname.match(/^\/admin\/students\/([^/]+)$/);
    if (delStudentMatch && method === "DELETE") {
      const decodedId = safeDecodeUriPart(delStudentMatch[1] || "");
      if (!decodedId.ok || !decodedId.value) return jsonResponse(req, { error: "Invalid student identifier." }, 400);
      const idOrEnrollment = decodedId.value;
      let enrollmentId = normalizeEnrollmentId(idOrEnrollment);
      if (/^\d+$/.test(idOrEnrollment)) {
        const { data: s, error: findErr } = await supabase.from("students").select("enrollment_id").eq("id", Number(idOrEnrollment)).maybeSingle();
        if (findErr) return jsonResponse(req, { error: findErr.message }, 400);
        if (!s) return jsonResponse(req, { error: "Student record not found." }, 404);
        enrollmentId = s.enrollment_id;
      }
      if (!enrollmentId) return jsonResponse(req, { error: "Invalid student identifier." }, 400);
      const childResults = await Promise.all([
        supabase.from("class_alert_logs").delete().eq("enrollment_id", enrollmentId),
        supabase.from("payments").delete().eq("enrollment_id", enrollmentId),
        supabase.from("lesson_progress").delete().eq("enrollment_id", enrollmentId),
        supabase.from("quiz_results").delete().eq("enrollment_id", enrollmentId),
      ]);
      const childErr = childResults.find((r) => r?.error)?.error;
      if (childErr) return jsonResponse(req, { error: childErr.message }, 400);
      const { data: deletedRows, error: delErr } = await supabase.from("students").delete().eq("enrollment_id", enrollmentId).select("enrollment_id");
      if (delErr) return jsonResponse(req, { error: delErr.message }, 400);
      if (!deletedRows || deletedRows.length === 0) return jsonResponse(req, { error: "Student record not found." }, 404);
      return jsonResponse(req, { success: true }, 200);
    }

    if (pathname === "/admin/lessons") {
      if (method === "GET") {
        const { data, error } = await supabase.from("lessons").select("*").order("id", { ascending: false });
        if (error) return jsonResponse(req, { error: error.message }, 400);
        return jsonResponse(req, { lessons: data || [] }, 200);
      }
      if (method === "POST") {
        const body = await readJsonSafe(req);
        if (!body) return jsonResponse(req, { error: "Invalid JSON payload." }, 400);
        const student_class = normalizeGrade(body.student_class || body.studentClass || "VI");
        const title = clean(body.title, 200);
        const video_url = safeExternalHttpUrl(String(body.video_url || body.videoUrl || ""));
        if (!student_class || !title || !video_url) return jsonResponse(req, { error: "Valid class, title, and http(s) video link required." }, 400);
        const { error } = await supabase.from("lessons").insert([{
          student_class,
          subject: clean(body.subject || "General", 80),
          title,
          video_url,
          lesson_type: body.lesson_type === "live" || body.lessonType === "live" ? "live" : "video",
          description: clean(body.description, 1500),
        }]);
        if (error) return jsonResponse(req, { error: error.message }, 400);
        return jsonResponse(req, { success: true }, 201);
      }
    }

    const delLessonMatch = pathname.match(/^\/admin\/lessons\/([^/]+)$/);
    if (delLessonMatch && method === "DELETE") {
      const id = Number(delLessonMatch[1]);
      if (!Number.isInteger(id) || id < 1) return jsonResponse(req, { error: "Invalid lesson ID." }, 400);
      const { error: logDelErr } = await supabase.from("class_alert_logs").delete().eq("lesson_id", id);
      if (logDelErr) return jsonResponse(req, { error: logDelErr.message }, 400);
      const { error: progDelErr } = await supabase.from("lesson_progress").delete().eq("lesson_id", id);
      if (progDelErr) return jsonResponse(req, { error: progDelErr.message }, 400);
      const { error } = await supabase.from("lessons").delete().eq("id", id);
      if (error) return jsonResponse(req, { error: error.message }, 400);
      return jsonResponse(req, { success: true }, 200);
    }

    if (pathname === "/admin/notes") {
      if (method === "GET") {
        const { data, error } = await supabase.from("study_notes").select("*").order("id", { ascending: false });
        if (error) return jsonResponse(req, { error: error.message }, 400);
        return jsonResponse(req, { notes: data || [] }, 200);
      }
      if (method === "POST") {
        const body = await readJsonSafe(req);
        if (!body) return jsonResponse(req, { error: "Invalid JSON payload." }, 400);
        const student_class = normalizeGrade(body.student_class || body.studentClass || "VI");
        const title = clean(body.title, 200);
        const rawFile = clean(body.file_url || body.fileUrl, 600);
        const file_url = rawFile ? safeExternalHttpUrl(rawFile) : "";
        if (!student_class || !title) return jsonResponse(req, { error: "Class and note title required." }, 400);
        if (rawFile && !file_url) return jsonResponse(req, { error: "Invalid http(s) file link." }, 400);
        const { error } = await supabase.from("study_notes").insert([{
          student_class,
          subject: clean(body.subject || "General", 80),
          title,
          file_url,
          content: clean(body.content, 5000),
        }]);
        if (error) return jsonResponse(req, { error: error.message }, 400);
        return jsonResponse(req, { success: true }, 201);
      }
    }

    const delNoteMatch = pathname.match(/^\/admin\/notes\/([^/]+)$/);
    if (delNoteMatch && method === "DELETE") {
      const id = Number(delNoteMatch[1]);
      if (!Number.isInteger(id) || id < 1) return jsonResponse(req, { error: "Invalid note ID." }, 400);
      const { error } = await supabase.from("study_notes").delete().eq("id", id);
      if (error) return jsonResponse(req, { error: error.message }, 400);
      return jsonResponse(req, { success: true }, 200);
    }

    if (pathname === "/admin/announcements" && method === "POST") {
      const body = await readJsonSafe(req);
      if (!body) return jsonResponse(req, { error: "Invalid JSON payload." }, 400);
      const title = clean(body.title, 180);
      const message = clean(body.message, 1000);
      if (!title || !message) return jsonResponse(req, { error: "Notice title and message are required." }, 400);
      const rawType = String(body.type || "").trim().toLowerCase();
      const { error } = await supabase.from("announcements").insert([{
        title,
        message,
        type: ["general", "urgent", "exam", "holiday", "live"].includes(rawType) ? rawType : "general",
        is_active: true,
      }]);
      if (error) return jsonResponse(req, { error: error.message }, 400);
      return jsonResponse(req, { success: true }, 201);
    }

    if (pathname === "/admin/drive-config" && method === "GET") {
      const webhookUrl = getEnv("GOOGLE_DRIVE_WEBHOOK_URL");
      const hasSecret = Boolean(getEnv("OAV_DRIVE_SECRET_KEY"));
      return jsonResponse(req, {
        configured: Boolean(webhookUrl && hasSecret),
        webhookConfigured: Boolean(webhookUrl),
        secretConfigured: hasSecret,
        webhookUrl: webhookUrl ? `${webhookUrl.slice(0, 35)}...${webhookUrl.slice(-8)}` : "",
        method: webhookUrl && hasSecret ? "Google Apps Script Env Relay" : "Managed via Edge Secrets",
      }, 200);
    }

    return jsonResponse(req, { error: `Endpoint not found: ${method} ${pathname}` }, 404);
  } catch (err: any) {
    return jsonResponse(req, { error: err.message || "Internal edge function error" }, 500);
  }
});
