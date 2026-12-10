// OAV Mantra Signed Server-to-Server PostgREST Bridge Edge Function
// Accepts ONLY short-lived ECDSA P-256 (ES256) signed assertions from Vercel Serverless API
// and enforces strict table & HTTP method allowlists before calling PostgREST with service_role.

const BRIDGE_PUBLIC_SPKI_B64 =
  String(Deno.env.get("OAV_EDGE_BRIDGE_PUBLIC_KEY") || "").trim() ||
  "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE7AbSqw9524x8C+yhGtv28meEMasgKdreqGZ2cuCnAu1iq9asBWUc8Sy1XMjJbsDgUPQbGK2tMn2bvRsGRlMk1g==";

const ALLOWED_TABLES = new Set([
  "students",
  "payments",
  "courses",
  "lessons",
  "study_notes",
  "lesson_progress",
  "quiz_results",
  "announcements",
  "class_alert_logs",
]);

const ALLOWED_METHODS = new Set(["GET", "POST", "PATCH", "DELETE"]);
const seenJti = new Map<string, number>();
let cachedPubKey: CryptoKey | null = null;
let cachedPubKeyB64 = "";

function jsonErr(message: string, status: number, code?: string): Response {
  return new Response(
    JSON.stringify(code ? { error: message, code } : { error: message }),
    {
      status,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
      },
    },
  );
}

function b64UrlToBytes(input: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]+$/.test(input)) return null;
  const padLen = (4 - (input.length % 4)) % 4;
  const b64 = input.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat(padLen);
  try {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

async function getBridgePublicKey(): Promise<CryptoKey> {
  if (cachedPubKey && cachedPubKeyB64 === BRIDGE_PUBLIC_SPKI_B64) {
    return cachedPubKey;
  }
  const cleanB64 = BRIDGE_PUBLIC_SPKI_B64
    .replace(/-----[^-]+-----/g, "")
    .replace(/\s+/g, "");
  const bin = atob(cleanB64);
  const der = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) der[i] = bin.charCodeAt(i);
  const imported = await crypto.subtle.importKey(
    "spki",
    der.buffer,
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["verify"],
  );
  cachedPubKey = imported;
  cachedPubKeyB64 = BRIDGE_PUBLIC_SPKI_B64;
  return imported;
}

async function sha256Hex(input: string): Promise<string> {
  const bytes = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function timingSafeStrEq(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const ab = enc.encode(a);
  const bb = enc.encode(b);
  if (ab.length !== bb.length) return false;
  let diff = 0;
  for (let i = 0; i < ab.length; i++) diff |= ab[i] ^ bb[i];
  return diff === 0;
}

function pruneAndRecordJti(jti: string, expSec: number, nowSec: number): boolean {
  if (seenJti.has(jti)) return false;
  if (seenJti.size >= 400) {
    for (const [k, exp] of seenJti.entries()) {
      if (exp < nowSec) seenJti.delete(k);
    }
    if (seenJti.size >= 800) seenJti.clear();
  }
  seenJti.set(jti, expSec);
  return true;
}

function resolveServiceKeys(): string[] {
  const keys: string[] = [];
  const secretJson = String(Deno.env.get("SUPABASE_SECRET_KEYS") || "").trim();
  if (secretJson) {
    try {
      const parsed = JSON.parse(secretJson);
      if (parsed && typeof parsed.default === "string" && parsed.default.trim()) {
        keys.push(parsed.default.trim());
      }
    } catch {
      // Ignore malformed JSON secret dictionary
    }
  }
  const legacy = String(Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "").trim();
  if (legacy && !keys.includes(legacy)) keys.push(legacy);
  return keys;
}

function validateEndpoint(rawEndpoint: string): { ok: true; cleanEndpoint: string } | { ok: false; error: string } {
  const cleaned = String(rawEndpoint || "").replace(/^\/+/, "");
  if (!cleaned || cleaned.length > 4096) {
    return { ok: false, error: "Invalid database endpoint path length." };
  }
  if (/[\x00-\x1f\x7f\\]/.test(cleaned) || cleaned.includes("..")) {
    return { ok: false, error: "Unsafe database endpoint path." };
  }
  const qIdx = cleaned.indexOf("?");
  const tablePart = qIdx >= 0 ? cleaned.slice(0, qIdx) : cleaned;
  const lowerTablePart = tablePart.toLowerCase();
  if (
    !ALLOWED_TABLES.has(tablePart) ||
    lowerTablePart.includes("%2f") ||
    lowerTablePart.includes("%5c") ||
    lowerTablePart.includes("@")
  ) {
    return { ok: false, error: `Table or path is not allowlisted for bridge access.` };
  }
  return { ok: true, cleanEndpoint: cleaned };
}

Deno.serve(async (req: Request): Promise<Response> => {
  if (req.method !== "POST") {
    return jsonErr("Method not allowed.", 405);
  }

  const claimsB64 = String(req.headers.get("x-oav-bridge-claims") || "").trim();
  const sigB64 = String(req.headers.get("x-oav-bridge-sig") || "").trim();
  if (
    !claimsB64 ||
    claimsB64.length > 4096 ||
    !sigB64 ||
    sigB64.length < 60 ||
    sigB64.length > 160
  ) {
    return jsonErr("Missing or malformed bridge authentication headers.", 401, "BRIDGE_AUTH_REQUIRED");
  }

  const claimsBytes = b64UrlToBytes(claimsB64);
  const sigBytes = b64UrlToBytes(sigB64);
  if (!claimsBytes || !sigBytes || sigBytes.length !== 64) {
    return jsonErr("Invalid bridge assertion encoding.", 401, "BRIDGE_AUTH_INVALID");
  }

  try {
    const pubKey = await getBridgePublicKey();
    const verified = await crypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" },
      pubKey,
      sigBytes.buffer as ArrayBuffer,
      new TextEncoder().encode(claimsB64).buffer as ArrayBuffer,
    );
    if (!verified) {
      return jsonErr("Invalid bridge cryptographic signature.", 401, "BRIDGE_SIG_INVALID");
    }
  } catch {
    return jsonErr("Bridge signature verification error.", 401, "BRIDGE_VERIFY_ERROR");
  }

  let claims: Record<string, unknown>;
  try {
    claims = JSON.parse(new TextDecoder().decode(claimsBytes));
  } catch {
    return jsonErr("Malformed bridge claims payload.", 401, "BRIDGE_CLAIMS_INVALID");
  }

  const nowSec = Math.floor(Date.now() / 1000);
  const iat = Number(claims?.iat);
  const exp = Number(claims?.exp);
  const jti = typeof claims?.jti === "string" ? claims.jti : "";
  const reqHashClaim = typeof claims?.reqHash === "string" ? claims.reqHash : "";

  if (
    claims?.v !== 1 ||
    claims?.iss !== "oav-vercel-api" ||
    claims?.aud !== "oav-supabase-db-bridge" ||
    !Number.isFinite(iat) ||
    !Number.isFinite(exp) ||
    exp <= iat ||
    exp - iat > 60 ||
    nowSec < iat - 10 ||
    nowSec > exp ||
    !/^[A-Za-z0-9_-]{16,64}$/.test(jti) ||
    !/^[a-f0-9]{64}$/.test(reqHashClaim)
  ) {
    return jsonErr("Expired or invalid bridge claims.", 401, "BRIDGE_CLAIMS_REJECTED");
  }

  if (!pruneAndRecordJti(jti, exp, nowSec)) {
    return jsonErr("Bridge assertion replay detected.", 401, "BRIDGE_REPLAY");
  }

  let envelope: Record<string, unknown>;
  try {
    envelope = await req.json();
  } catch {
    return jsonErr("Invalid JSON bridge envelope.", 400);
  }

  const method = String(envelope?.method || "GET").toUpperCase();
  const endpoint = typeof envelope?.endpoint === "string" ? envelope.endpoint : "";
  const prefer = typeof envelope?.prefer === "string" ? envelope.prefer : "";
  const range = typeof envelope?.range === "string" ? envelope.range : "";
  const bodyText = typeof envelope?.bodyText === "string" ? envelope.bodyText : "";

  const computedHash = await sha256Hex(`${method}\n${endpoint}\n${prefer}\n${range}\n${bodyText}`);
  if (!timingSafeStrEq(computedHash, reqHashClaim)) {
    return jsonErr("Bridge request integrity digest mismatch.", 401, "BRIDGE_DIGEST_MISMATCH");
  }

  if (!ALLOWED_METHODS.has(method)) {
    return jsonErr("Disallowed database method.", 403);
  }

  const epCheck = validateEndpoint(endpoint);
  if (!epCheck.ok) {
    return jsonErr(epCheck.error, 403);
  }

  const supabaseUrl = String(Deno.env.get("SUPABASE_URL") || "").replace(/\/+$/, "");
  const serviceKeys = resolveServiceKeys();
  if (!supabaseUrl || serviceKeys.length === 0) {
    return jsonErr("Supabase Edge runtime database credentials unavailable.", 503, "EDGE_DB_UNAVAILABLE");
  }

  const executeAttempt = async (serviceKey: string): Promise<{ status: number; body: ArrayBuffer | null; contentType: string; contentRange: string | null; textPreview: string }> => {
    const upstreamHeaders: Record<string, string> = {
      apikey: serviceKey,
      Accept: "application/json",
    };
    if (!serviceKey.startsWith("sb_secret_")) {
      upstreamHeaders.Authorization = `Bearer ${serviceKey}`;
    }
    if (prefer && !/[\r\n]/.test(prefer)) {
      upstreamHeaders.Prefer = prefer;
    }
    if (range && !/[\r\n]/.test(range)) {
      upstreamHeaders.Range = range;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 12000);
    const fetchInit: RequestInit = {
      method,
      headers: upstreamHeaders,
      signal: controller.signal,
    };
    if (method !== "GET" && bodyText !== "") {
      upstreamHeaders["Content-Type"] = "application/json";
      fetchInit.body = bodyText;
    }

    try {
      const upstreamRes = await fetch(`${supabaseUrl}/rest/v1/${epCheck.cleanEndpoint}`, fetchInit);
      const isNullBodyStatus = upstreamRes.status === 204 || upstreamRes.status === 205 || upstreamRes.status === 304;
      const body = isNullBodyStatus ? null : await upstreamRes.arrayBuffer();
      if (isNullBodyStatus) {
        await upstreamRes.body?.cancel().catch(() => {});
      }
      const contentType = upstreamRes.headers.get("content-type") || "application/json; charset=utf-8";
      const contentRange = upstreamRes.headers.get("content-range");
      let textPreview = "";
      if (body && upstreamRes.status >= 400 && body.byteLength < 1024) {
        try { textPreview = new TextDecoder().decode(body); } catch {}
      }
      return { status: upstreamRes.status, body, contentType, contentRange, textPreview };
    } finally {
      clearTimeout(timer);
    }
  };

  try {
    let result = await executeAttempt(serviceKeys[0]);
    const isTransientJwtSkew =
      result.status >= 400 &&
      /jwt issued at future|jwt expired|invalid jwt/i.test(result.textPreview);
    const canRetryUpstream =
      isTransientJwtSkew ||
      (method === "GET" && (result.status === 502 || result.status === 503 || result.status === 504));

    if (canRetryUpstream) {
      await new Promise((r) => setTimeout(r, 250));
      const fallbackKey = serviceKeys[1] || serviceKeys[0];
      result = await executeAttempt(fallbackKey);
    }

    const outHeaders = new Headers();
    if (result.body !== null) {
      outHeaders.set("Content-Type", result.contentType);
    }
    if (result.contentRange) outHeaders.set("Content-Range", result.contentRange);
    outHeaders.set("Cache-Control", "no-store");

    return new Response(result.body, {
      status: result.status,
      headers: outHeaders,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Upstream database timeout.";
    return jsonErr(message, 502, "BRIDGE_UPSTREAM_ERROR");
  }
});
