// ============================================================================
// OAV MANTRA - SUPABASE EDGE FUNCTION BACKEND API
// Framework: Deno / TypeScript (Supabase Edge Runtime)
// Project: bnlymzocydhmpuzmiwlz (https://bnlymzocydhmpuzmiwlz.supabase.co)
// Frontend: https://oavmantra.vercel.app
// ============================================================================

import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.39.8";

const corsHeaders: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
};

const supabaseUrl = Deno.env.get("SUPABASE_URL") || "https://bnlymzocydhmpuzmiwlz.supabase.co";
const supabaseKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || Deno.env.get("SUPABASE_ANON_KEY") || "sb_publishable_K9N6nBr03U4ZgtX1cFdERQ_1uppv6uO";
const DEFAULT_DRIVE_WEBHOOK = "https://script.google.com/macros/s/AKfycbyi9sbhUiJSupYRo-KfXC5XDOwbO3Jt9rEQ2baq53K6c5wtYoDwCPs8OpXmJ88gwTuVKQ/exec";
const ADMIN_COOKIE_NAME = "oav_admin_session";
const SESSION_TTL_SEC = 12 * 60 * 60;

const supabase = createClient(supabaseUrl, supabaseKey);

function jsonResponse(data: unknown, status = 200, extraHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json",
      ...corsHeaders,
      ...extraHeaders,
    },
  });
}

function normalizeIndianMobile(raw: unknown): string {
  const digits = String(raw || "").replace(/\D/g, "").slice(-10);
  return /^[6-9]\d{9}$/.test(digits) ? digits : "";
}

function generateEnrollmentId(): string {
  const num = Math.floor(100000 + Math.random() * 900000);
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let suffix = "";
  for (let i = 0; i < 4; i++) {
    suffix += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return `OAV-${num}-${suffix}`;
}

function assignRollNumbers(students: any[]): any[] {
  const asc = [...students].sort((a, b) => Number(a.id || 0) - Number(b.id || 0));
  const used = new Set<number>();
  const idToRoll: Record<string, number> = {};
  for (const s of asc) {
    const rawId = Number(s.id || 0);
    let candidate = rawId > 0 && rawId <= 32 ? rawId + 32 : (rawId || 1);
    while (used.has(candidate)) candidate++;
    used.add(candidate);
    idToRoll[String(s.enrollment_id)] = candidate;
  }
  return students.map((s) => ({
    ...s,
    roll_no: idToRoll[String(s.enrollment_id)] ?? null,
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

async function signAdminSession(secret: string, exp: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`admin:${exp}`));
  return Array.from(new Uint8Array(sig)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

function parseCookies(req: Request): Record<string, string> {
  const out: Record<string, string> = {};
  const raw = req.headers.get("cookie") || "";
  for (const part of raw.split(";")) {
    const idx = part.indexOf("=");
    if (idx > 0) out[part.slice(0, idx).trim()] = part.slice(idx + 1).trim();
  }
  return out;
}

async function isAdminAuthorized(req: Request, validToken: string): Promise<boolean> {
  const authHeader = req.headers.get("Authorization") || "";
  const bearer = authHeader.replace(/^Bearer\s+/i, "").trim();
  if (bearer && timingSafeEqualStr(bearer, validToken)) return true;

  const cookies = parseCookies(req);
  const cookieVal = cookies[ADMIN_COOKIE_NAME];
  if (!cookieVal || !cookieVal.includes(".")) return false;
  const [expStr, sig] = cookieVal.split(".");
  const exp = Number(expStr);
  if (!Number.isFinite(exp) || exp < Math.floor(Date.now() / 1000)) return false;
  const expectedSig = await signAdminSession(validToken, expStr);
  return timingSafeEqualStr(sig, expectedSig);
}

async function insertWithSchemaFallback(table: string, payload: Record<string, unknown>) {
  const copy = { ...payload };
  for (let attempt = 0; attempt < 4; attempt++) {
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
  return await supabase.from(table).insert([copy]).select();
}

async function updateWithSchemaFallback(table: string, patch: Record<string, unknown>, colName: string, colVal: string) {
  const copy = { ...patch };
  for (let attempt = 0; attempt < 4; attempt++) {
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
  return await supabase.from(table).update(copy).eq(colName, colVal).select();
}

serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  const url = new URL(req.url);
  let pathname = url.pathname.replace(/^\/functions\/v1\/api/, "").replace(/^\/api/, "");
  if (!pathname || pathname === "") pathname = "/";
  const method = req.method;

  try {
    // Health check
    if (pathname === "/" || pathname === "/health") {
      return jsonResponse({
        status: "online",
        engine: "Supabase Edge Function (Deno Runtime)",
        project: "bnlymzocydhmpuzmiwlz",
        timestamp: new Date().toISOString(),
      });
    }

    // POST /enroll
    if (pathname === "/enroll" && method === "POST") {
      const body = await req.json();
      const enrollment_id = String(body.enrollmentId || body.enrollment_id || generateEnrollmentId()).trim();
      const mobile = String(body.mobile || "").replace(/\D/g, "").slice(-10);
      const email = String(body.email || "").trim().toLowerCase();
      const full_name = String(body.name || body.fullName || body.full_name || "").trim();
      const student_class = String(body.class || body.studentClass || body.student_class || "VI").trim().toUpperCase();

      if (full_name.length < 2) {
        return jsonResponse({ error: "Please enter a valid student full name." }, 400);
      }
      if (!/^\d{10}$/.test(mobile)) {
        return jsonResponse({ error: "Please enter a valid 10-digit mobile number." }, 400);
      }
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return jsonResponse({ error: "Please enter a valid email address." }, 400);
      }
      if (!["VI", "VII", "VIII", "IX", "X"].includes(student_class)) {
        return jsonResponse({ error: "Please select a valid class (VI to X)." }, 400);
      }

      const { data: existingByMobile } = await supabase
        .from("students")
        .select("*")
        .eq("mobile", mobile)
        .limit(5);

      const { data: existingByEmail } = await supabase
        .from("students")
        .select("*")
        .eq("email", email)
        .limit(5);

      const matches = [...(existingByMobile || []), ...(existingByEmail || [])];
      const activeMatch = matches.find((s) => s.status === "active" || s.status === "verified");
      if (activeMatch) {
        return jsonResponse({
          error: "An active student account is already registered with this mobile number or email. Please log in directly.",
        }, 409);
      }

      const pendingMatch = matches.find((s) => s.status === "pending_payment" || s.status === "payment_review");
      if (pendingMatch) {
        return jsonResponse({
          success: true,
          reused: true,
          enrollmentId: pendingMatch.enrollment_id,
          student: pendingMatch,
        }, 200);
      }

      const payload = {
        enrollment_id,
        full_name,
        mobile,
        email,
        student_class,
        school_type: String(body.schoolType || body.school_type || "OAV").trim(),
        city: String(body.city || "").trim(),
        school: String(body.school || "").trim(),
        status: "pending_payment",
      };
      const { data, error } = await insertWithSchemaFallback("students", payload);
      if (error) return jsonResponse({ error: error.message }, 400);
      return jsonResponse({ success: true, enrollmentId: enrollment_id, student: Array.isArray(data) ? data[0] : data }, 201);
    }

    // POST /payments
    if ((pathname === "/payments" || pathname === "/payment") && method === "POST") {
      const body = await req.json();
      const rawTx = String(body.transactionId || body.transaction_id || "").trim();
      const rawScreenshot = typeof body.paymentScreenshot === "string"
        ? body.paymentScreenshot
        : (typeof body.payment_screenshot === "string" ? body.payment_screenshot : "");
      const preUploadedDriveUrl = typeof body.driveFileUrl === "string" && body.driveFileUrl.startsWith("https://")
        ? body.driveFileUrl.trim()
        : "";
      const hasTx = rawTx.length >= 5;
      const hasScreenshot = rawScreenshot.startsWith("data:image/") || rawScreenshot.length > 50 || Boolean(preUploadedDriveUrl);

      if (!hasTx && !hasScreenshot) {
        return jsonResponse({ error: "Payment proof required: Please enter a Transaction ID OR upload a screenshot." }, 400);
      }

      const enrollment_id = String(body.enrollmentId || body.enrollment_id || "").trim();
      if (!enrollment_id) {
        return jsonResponse({ error: "Enrollment ID is required." }, 400);
      }
      const txnToSave = hasTx ? rawTx : `PROOF-${Date.now().toString(36).toUpperCase()}-${Math.floor(1000 + Math.random() * 9000)}`;

      let driveFileUrl = preUploadedDriveUrl;
      const driveWebhookUrl = Deno.env.get("GOOGLE_DRIVE_WEBHOOK_URL") || DEFAULT_DRIVE_WEBHOOK;
      const driveSecretKey = Deno.env.get("OAV_DRIVE_SECRET_KEY") || "oav_mantra_vault_secure_2026_9971";
      if (!driveFileUrl && driveWebhookUrl && rawScreenshot.startsWith("data:image/")) {
        try {
          const driveRes = await fetch(driveWebhookUrl, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              secretKey: driveSecretKey,
              action: "upload_payment",
              folderType: "payments",
              base64Data: rawScreenshot,
              studentName: body.studentName || body.full_name || enrollment_id,
              enrollmentId: enrollment_id,
              transactionId: txnToSave,
              amount: 500,
              paymentDate: String(body.paymentDate || body.payment_date || new Date().toISOString().slice(0, 10)),
            }),
          });
          const driveJson = await driveRes.json().catch(() => ({}));
          if (driveJson && (driveJson.webViewLink || driveJson.fileUrl)) {
            driveFileUrl = driveJson.webViewLink || driveJson.fileUrl;
          }
        } catch (driveErr: any) {
          console.warn("[Drive Webhook] Payment upload error:", driveErr.message);
        }
      }

      const payload: Record<string, unknown> = {
        enrollment_id,
        amount: Number(body.amount) || 500,
        transaction_id: txnToSave,
        payment_date: String(body.paymentDate || body.payment_date || new Date().toISOString().slice(0, 10)),
        payment_method: String(body.paymentMethod || body.payment_method || "quickupi").trim(),
        status: "pending_verification",
      };

      if (driveFileUrl) {
        payload.drive_file_url = driveFileUrl;
        payload.payment_screenshot = driveFileUrl;
      } else if (hasScreenshot) {
        payload.payment_screenshot = rawScreenshot;
      }

      const { error: payErr } = await insertWithSchemaFallback("payments", payload);
      if (payErr) return jsonResponse({ error: payErr.message }, 400);
      await supabase.from("students").update({ status: "payment_review" }).eq("enrollment_id", enrollment_id);
      return jsonResponse({
        success: true,
        message: "Payment recorded successfully.",
        driveUploaded: Boolean(driveFileUrl),
        driveFileUrl: driveFileUrl || null,
      }, 200);
    }

    // POST /student/photo
    if ((pathname === "/student/photo" || pathname === "/photo") && method === "POST") {
      const body = await req.json();
      const enrollment_id = String(body.enrollmentId || body.enrollment_id || "").trim();
      const photo = body.photo || body.highResPhoto || "";
      const preUploadedDriveUrl = typeof body.driveFileUrl === "string" && body.driveFileUrl.startsWith("https://")
        ? body.driveFileUrl.trim()
        : "";

      if (!enrollment_id || (!photo && !preUploadedDriveUrl)) {
        return jsonResponse({ error: "Enrollment ID and Photo are required." }, 400);
      }

      let drivePhotoUrl = preUploadedDriveUrl;
      const driveWebhookUrl = Deno.env.get("GOOGLE_DRIVE_WEBHOOK_URL") || DEFAULT_DRIVE_WEBHOOK;
      const driveSecretKey = Deno.env.get("OAV_DRIVE_SECRET_KEY") || "oav_mantra_vault_secure_2026_9971";
      if (!drivePhotoUrl && driveWebhookUrl && typeof photo === "string" && photo.startsWith("data:image/")) {
        try {
          const driveRes = await fetch(driveWebhookUrl, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              secretKey: driveSecretKey,
              action: "upload_photo",
              folderType: "photos",
              base64Data: photo,
              studentName: body.studentName || enrollment_id,
              enrollmentId: enrollment_id,
              studentClass: body.studentClass || body.class || "VI",
            }),
          });
          const driveJson = await driveRes.json().catch(() => ({}));
          if (driveJson && (driveJson.webViewLink || driveJson.fileUrl)) {
            drivePhotoUrl = driveJson.webViewLink || driveJson.fileUrl;
          }
        } catch (driveErr: any) {
          console.warn("[Drive Webhook] Photo upload error:", driveErr.message);
        }
      }

      const updatePayload: Record<string, unknown> = {};
      if (drivePhotoUrl) {
        updatePayload.drive_photo_url = drivePhotoUrl;
        updatePayload.photo = drivePhotoUrl;
      } else {
        updatePayload.photo = photo;
      }

      const { data, error } = await updateWithSchemaFallback("students", updatePayload, "enrollment_id", enrollment_id);
      if (error) return jsonResponse({ error: error.message }, 400);
      const updated = Array.isArray(data) ? data[0] : data;
      return jsonResponse({
        success: true,
        photo: updatePayload.photo,
        driveUploaded: Boolean(drivePhotoUrl),
        drivePhotoUrl: drivePhotoUrl || null,
        student: updated,
      }, 200);
    }

    // POST /student/login with security gates
    if ((pathname === "/student/login" || pathname === "/login") && method === "POST") {
      const body = await req.json();
      const rawId = String(body.enrollmentId || body.enrollment_id || "").trim().toUpperCase();
      const strippedId = rawId.replace(/^OAV-/i, "");
      const prefixedId = `OAV-${strippedId}`;
      const cleanMobile = String(body.mobile || "").replace(/\D/g, "").slice(-10);

      if (!rawId || !/^\d{10}$/.test(cleanMobile)) {
        return jsonResponse({ error: "Please enter a valid Enrollment ID and 10-digit Mobile number." }, 400);
      }

      const { data, error } = await supabase
        .from("students")
        .select("*")
        .in("enrollment_id", [rawId, prefixedId, strippedId])
        .eq("mobile", cleanMobile);

      if (error) return jsonResponse({ error: error.message }, 400);
      if (!data || data.length === 0) {
        return jsonResponse({ error: "Invalid Enrollment ID or Registered Mobile number." }, 401);
      }
      const student = data[0];

      if (student.status === "payment_review" || student.status === "pending_verification") {
        return jsonResponse({
          code: "PAYMENT_UNDER_REVIEW",
          status: student.status,
          error: "⏳ Verification Pending: Your payment has been received and is currently under review by our admin team.",
        }, 403);
      }
      if (student.status === "pending_payment") {
        return jsonResponse({
          code: "PAYMENT_REQUIRED",
          status: "pending_payment",
          error: "💳 Payment Required: Please complete your ₹500 enrollment fee payment and submit your transaction ID on the homepage.",
        }, 403);
      }
      if (student.status === "rejected") {
        return jsonResponse({
          code: "PAYMENT_REJECTED",
          status: "rejected",
          error: "❌ Payment Rejected: Your payment claim could not be verified by the admin team. Please contact helpline at +91 89175 31123.",
        }, 403);
      }
      if (student.status === "suspended") {
        return jsonResponse({
          code: "ACCOUNT_SUSPENDED",
          status: "suspended",
          error: "⛔ Account Suspended: Your access has been paused by the administrator. Please contact helpline at +91 89175 31123.",
        }, 403);
      }

      return jsonResponse({ success: true, student, redirect: "dashboard.html" }, 200);
    }

    // GET /dashboard or GET /student/me
    if ((pathname === "/dashboard" || pathname === "/student/me") && method === "GET") {
      const enrollmentId = url.searchParams.get("enrollment_id") || url.searchParams.get("enrollmentId");
      if (!enrollmentId) return jsonResponse({ authenticated: false, error: "Enrollment ID required" }, 400);
      const { data: student, error } = await supabase.from("students").select("*").eq("enrollment_id", enrollmentId).single();
      if (error || !student) return jsonResponse({ authenticated: false, error: "Student not found" }, 404);

      const { data: allStudents } = await supabase.from("students").select("id, enrollment_id").order("id", { ascending: true });
      const withRoll = assignRollNumbers(allStudents || [student]).find((s) => s.enrollment_id === student.enrollment_id);
      const enrichedStudent = { ...student, roll_no: withRoll?.roll_no ?? null };

      const isActive = student.status === "active" || student.status === "verified";
      if (pathname === "/student/me") {
        return jsonResponse({ authenticated: isActive, student: enrichedStudent }, isActive ? 200 : 403);
      }

      const [pRes, cRes] = await Promise.all([
        supabase.from("payments").select("*").eq("enrollment_id", enrollmentId).order("id", { ascending: false }),
        isActive
          ? supabase.from("courses").select("*").eq("published", true).eq("student_class", student.student_class)
          : Promise.resolve({ data: [] }),
      ]);

      return jsonResponse({
        authenticated: isActive,
        student: enrichedStudent,
        courses: cRes.data || [],
        payments: pRes.data || [],
      }, 200);
    }

    // POST /student/parent-contact
    if (pathname === "/student/parent-contact" && method === "POST") {
      const body = await req.json();
      const rawId = String(body.enrollmentId || body.enrollment_id || "").trim().toUpperCase();
      const stuMob = normalizeIndianMobile(body.studentMobile || body.mobile || body.registeredMobile);
      const parMob = normalizeIndianMobile(body.parentMobile || body.parent_mobile);
      const parentName = String(body.parentName || body.parent_name || "").trim().slice(0, 120);

      if (!rawId) return jsonResponse({ error: "Enrollment ID is required." }, 400);
      if (!parMob) return jsonResponse({ error: "Please enter a valid 10-digit Indian Parent/Guardian mobile number." }, 400);

      const stripped = rawId.replace(/^OAV-/i, "");
      const { data: sList } = await supabase
        .from("students")
        .select("*")
        .in("enrollment_id", [rawId, `OAV-${stripped}`, stripped]);

      const student = sList && sList[0];
      if (!student) return jsonResponse({ error: "Student profile not found." }, 404);
      const regMob = normalizeIndianMobile(student.mobile);
      if (!stuMob || (regMob && stuMob !== regMob)) {
        return jsonResponse({ error: "Student mobile verification failed." }, 403);
      }
      if (parMob === regMob) {
        return jsonResponse({ error: "Parent/Guardian mobile number must be different from your own registered mobile number." }, 400);
      }

      const patch: Record<string, unknown> = { parent_mobile: parMob };
      if (parentName) patch.parent_name = parentName;
      const { data, error } = await updateWithSchemaFallback("students", patch, "enrollment_id", student.enrollment_id);
      if (error) return jsonResponse({ error: error.message }, 400);
      const updated = Array.isArray(data) ? data[0] : data;
      return jsonResponse({ success: true, parent_mobile: parMob, parent_name: parentName || updated?.parent_name || "", student: { ...updated, parent_mobile: parMob } }, 200);
    }

    // GET /lessons
    if (pathname === "/lessons" && method === "GET") {
      const studentClass = url.searchParams.get("class") || "VI";
      const { data, error } = await supabase
        .from("lessons")
        .select("*")
        .eq("student_class", studentClass.toUpperCase())
        .order("position", { ascending: true })
        .order("id", { ascending: true });
      if (error) return jsonResponse({ error: error.message }, 400);
      return jsonResponse(data || [], 200);
    }

    // GET /notes
    if (pathname === "/notes" && method === "GET") {
      const studentClass = url.searchParams.get("class") || "VI";
      const { data, error } = await supabase
        .from("study_notes")
        .select("*")
        .eq("student_class", studentClass.toUpperCase())
        .order("id", { ascending: false });
      if (error) return jsonResponse({ error: error.message }, 400);
      return jsonResponse(data || [], 200);
    }

    // GET /announcements
    if (pathname === "/announcements" && method === "GET") {
      const { data, error } = await supabase
        .from("announcements")
        .select("*")
        .eq("is_active", true)
        .order("created_at", { ascending: false });
      if (error) return jsonResponse({ error: error.message }, 400);
      return jsonResponse({ announcements: data || [] }, 200);
    }

    // GET /progress & POST /progress
    if (pathname === "/progress") {
      if (method === "GET") {
        const enrollmentId = url.searchParams.get("enrollment_id") || url.searchParams.get("enrollmentId");
        if (!enrollmentId) return jsonResponse({ completed_lesson_ids: [], viewed_lesson_ids: [], quiz_results: [] }, 200);
        const [lpRes, qrRes] = await Promise.all([
          supabase.from("lesson_progress").select("lesson_id, status, completed_at").eq("enrollment_id", enrollmentId),
          supabase.from("quiz_results").select("id, subject, score, total, created_at").eq("enrollment_id", enrollmentId).order("id", { ascending: false }),
        ]);
        const rows = lpRes.data || [];
        return jsonResponse({
          completed_lesson_ids: rows.filter((r: any) => r.status === "completed" || (r.status !== "viewed" && r.completed_at) || !("status" in r)).map((r: any) => r.lesson_id),
          viewed_lesson_ids: rows.map((r: any) => r.lesson_id),
          quiz_results: qrRes.data || [],
        }, 200);
      }

      if (method === "POST") {
        const body = await req.json();
        const enrollment_id = body.enrollmentId || body.enrollment_id;
        const lesson_id = Number(body.lessonId || body.lesson_id);
        if (enrollment_id && lesson_id) {
          if (body.status === "viewed") {
            const { data: existing } = await supabase
              .from("lesson_progress")
              .select("lesson_id, status, completed_at")
              .eq("enrollment_id", enrollment_id)
              .eq("lesson_id", lesson_id)
              .maybeSingle();
            if (!existing || (existing.status !== "completed" && !existing.completed_at)) {
              await supabase.from("lesson_progress").upsert({
                enrollment_id,
                lesson_id,
                status: "viewed",
                viewed_at: new Date().toISOString(),
                completed_at: null,
              });
            }
          } else if (body.completed === false) {
            await supabase
              .from("lesson_progress")
              .delete()
              .eq("enrollment_id", enrollment_id)
              .eq("lesson_id", lesson_id);
          } else {
            const nowIso = new Date().toISOString();
            await supabase.from("lesson_progress").upsert({
              enrollment_id,
              lesson_id,
              status: "completed",
              viewed_at: nowIso,
              completed_at: nowIso,
            });
          }
        }
        return jsonResponse({ success: true }, 200);
      }
    }

    // POST /quiz
    if (pathname === "/quiz" && method === "POST") {
      const body = await req.json();
      const enrollment_id = body.enrollmentId || body.enrollment_id;
      const student_class = String(body.class || body.studentClass || "VI").trim().toUpperCase();
      const subject = String(body.subject || "Comprehensive").trim();
      const score = Number(body.score) || 0;
      const total = Math.max(1, Number(body.total) || 5);
      if (enrollment_id) {
        await supabase.from("quiz_results").insert([{ enrollment_id, student_class, subject, score, total }]);
      }
      return jsonResponse({ success: true, score, total, percentage: Math.round((score / total) * 100) }, 200);
    }

    const validAdminToken = Deno.env.get("ADMIN_TOKEN") || "oav-mantra.2026";

    // Public admin session endpoints
    if (pathname === "/admin/session" && method === "GET") {
      const ok = await isAdminAuthorized(req, validAdminToken);
      return jsonResponse({ authenticated: ok }, 200);
    }

    if (pathname === "/admin/login" && method === "POST") {
      const body = await req.json();
      const supplied = String(body.token || body.password || "").trim();
      if (!supplied || !timingSafeEqualStr(supplied, validAdminToken)) {
        return jsonResponse({ error: "Invalid administrator password." }, 401);
      }
      const exp = String(Math.floor(Date.now() / 1000) + SESSION_TTL_SEC);
      const sig = await signAdminSession(validAdminToken, exp);
      return jsonResponse(
        { success: true, authenticated: true },
        200,
        { "Set-Cookie": `${ADMIN_COOKIE_NAME}=${exp}.${sig}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${SESSION_TTL_SEC}; Secure` },
      );
    }

    if (pathname === "/admin/logout" && method === "POST") {
      return jsonResponse(
        { success: true },
        200,
        { "Set-Cookie": `${ADMIN_COOKIE_NAME}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0; Secure` },
      );
    }

    // Validate Admin auth on all other /admin/* routes
    if (pathname.startsWith("/admin")) {
      const ok = await isAdminAuthorized(req, validAdminToken);
      if (!ok) {
        return jsonResponse({ error: "Unauthorized admin access. Invalid password." }, 401);
      }
    }

    // GET /admin/overview
    if (pathname === "/admin/overview" && method === "GET") {
      const [sRes, pRes, lRes, nRes] = await Promise.all([
        supabase.from("students").select("status"),
        supabase.from("payments").select("amount, status"),
        supabase.from("lessons").select("id"),
        supabase.from("study_notes").select("id"),
      ]);
      const students = sRes.data || [];
      const payments = pRes.data || [];
      const lessons = lRes.data || [];
      const notes = nRes.data || [];
      return jsonResponse({
        totalStudents: students.length,
        activeStudents: students.filter((s: any) => s.status === "active").length,
        pendingPayments: payments.filter((p: any) => p.status === "pending_verification").length,
        paymentReview: students.filter((s: any) => s.status === "payment_review" || s.status === "pending_payment").length,
        totalRevenue: payments.filter((p: any) => p.status === "verified").reduce((sum: number, p: any) => sum + (Number(p.amount) || 0), 0),
        verifiedRevenue: payments.filter((p: any) => p.status === "verified").reduce((sum: number, p: any) => sum + (Number(p.amount) || 0), 0),
        totalLessons: lessons.length,
        totalNotes: notes.length,
      }, 200);
    }

    // GET /admin/payments
    if (pathname === "/admin/payments" && method === "GET") {
      const [pRes, sRes] = await Promise.all([
        supabase.from("payments").select("*").order("id", { ascending: false }),
        supabase.from("students").select("enrollment_id, full_name, mobile, student_class, school, city, photo, drive_photo_url"),
      ]);
      const payments = pRes.data || [];
      const students = sRes.data || [];
      const map: Record<string, any> = {};
      students.forEach((s: any) => { map[s.enrollment_id] = s; });
      const formatted = payments.map((p: any) => {
        const s = map[p.enrollment_id] || {};
        return {
          ...p,
          full_name: s.full_name || "Enrolled Student",
          mobile: s.mobile || "-",
          student_class: s.student_class || "-",
          school: s.school || "-",
          city: s.city || "-",
          photo: s.photo || null,
          drive_photo_url: s.drive_photo_url || null,
        };
      });
      return jsonResponse({ payments: formatted }, 200);
    }

    // GET /admin/students
    if (pathname === "/admin/students" && method === "GET") {
      const [sRes, pRes] = await Promise.all([
        supabase.from("students").select("*").order("id", { ascending: false }),
        supabase.from("payments").select("*").order("id", { ascending: false }),
      ]);
      const students = assignRollNumbers(sRes.data || []);
      const payments = pRes.data || [];
      const formatted = students.map((s: any) => {
        const p = payments.find((pay: any) => pay.enrollment_id === s.enrollment_id);
        return {
          ...s,
          payment_status: p ? p.status : (s.status === "active" ? "verified" : "unpaid"),
          transaction_id: p ? p.transaction_id : null,
          amount: p ? p.amount : null,
          payment_id: p ? p.id : null,
        };
      });
      return jsonResponse({ students: formatted }, 200);
    }

    // POST /admin/payments/:id/verify
    if (pathname.match(/\/admin\/payments\/[^\/]+\/verify/) && method === "POST") {
      const match = pathname.match(/\/admin\/payments\/([^\/]+)\/verify/);
      const paymentId = match ? match[1] : "";
      const { data: pData } = await supabase.from("payments").select("*").eq("id", paymentId).single();
      if (!pData) return jsonResponse({ error: "Payment record not found" }, 404);
      await Promise.all([
        supabase.from("payments").update({ status: "verified", verified_at: new Date().toISOString() }).eq("id", paymentId),
        supabase.from("students").update({ status: "active" }).eq("enrollment_id", pData.enrollment_id),
      ]);
      return jsonResponse({ success: true, emailSent: false, emailError: "Use Vercel /api/admin for SMTP student status emails." }, 200);
    }

    // POST /admin/payments/:id/reject
    if (pathname.match(/\/admin\/payments\/[^\/]+\/reject/) && method === "POST") {
      const match = pathname.match(/\/admin\/payments\/([^\/]+)\/reject/);
      const paymentId = match ? match[1] : "";
      const { data: pData } = await supabase.from("payments").select("*").eq("id", paymentId).single();
      if (!pData) return jsonResponse({ error: "Payment record not found" }, 404);
      await supabase.from("payments").update({ status: "rejected" }).eq("id", paymentId);
      const stRes = await supabase.from("students").update({ status: "rejected" }).eq("enrollment_id", pData.enrollment_id);
      if (stRes.error) {
        await supabase.from("students").update({ status: "suspended" }).eq("enrollment_id", pData.enrollment_id);
      }
      return jsonResponse({ success: true, emailSent: false, emailError: "Use Vercel /api/admin for SMTP student status emails." }, 200);
    }

    // POST /admin/students/:id/status
    if (pathname.match(/\/admin\/students\/[^\/]+\/status/) && method === "POST") {
      const match = pathname.match(/\/admin\/students\/([^\/]+)\/status/);
      const enrollmentId = match ? decodeURIComponent(match[1]) : "";
      const body = await req.json();
      const status = String(body.status || "").trim();
      if (!["active", "pending_payment", "payment_review", "suspended", "rejected"].includes(status)) {
        return jsonResponse({ error: "Invalid status value." }, 400);
      }
      let { error } = await supabase.from("students").update({ status }).eq("enrollment_id", enrollmentId);
      if (error && status === "rejected") {
        const retry = await supabase.from("students").update({ status: "suspended" }).eq("enrollment_id", enrollmentId);
        error = retry.error;
      }
      if (error) return jsonResponse({ error: error.message }, 400);
      return jsonResponse({ success: true }, 200);
    }

    // DELETE /admin/students/:id
    if (pathname.startsWith("/admin/students/") && method === "DELETE") {
      const parts = pathname.split("/");
      const idOrEnrollment = decodeURIComponent(parts[parts.length - 1]);
      let enrollmentId = idOrEnrollment;
      if (!isNaN(Number(idOrEnrollment))) {
        const { data: s } = await supabase.from("students").select("enrollment_id").eq("id", idOrEnrollment).single();
        if (s) enrollmentId = s.enrollment_id;
      }
      await Promise.all([
        supabase.from("payments").delete().eq("enrollment_id", enrollmentId),
        supabase.from("lesson_progress").delete().eq("enrollment_id", enrollmentId),
        supabase.from("quiz_results").delete().eq("enrollment_id", enrollmentId),
        supabase.from("students").delete().eq("enrollment_id", enrollmentId),
      ]);
      return jsonResponse({ success: true }, 200);
    }

    // GET & POST /admin/lessons
    if (pathname === "/admin/lessons") {
      if (method === "GET") {
        const { data, error } = await supabase.from("lessons").select("*").order("id", { ascending: false });
        if (error) return jsonResponse({ error: error.message }, 400);
        return jsonResponse({ lessons: data || [] }, 200);
      }
      if (method === "POST") {
        const body = await req.json();
        const payload = {
          student_class: body.student_class || body.studentClass || "VI",
          subject: body.subject || "General",
          title: body.title,
          video_url: body.video_url || body.videoUrl,
          lesson_type: body.lesson_type || body.lessonType || "video",
          description: body.description || "",
        };
        const { error } = await supabase.from("lessons").insert([payload]);
        if (error) return jsonResponse({ error: error.message }, 400);
        return jsonResponse({ success: true }, 201);
      }
    }

    // DELETE /admin/lessons/:id
    if (pathname.startsWith("/admin/lessons/") && method === "DELETE") {
      const parts = pathname.split("/");
      const id = parts[parts.length - 1];
      await supabase.from("lesson_progress").delete().eq("lesson_id", id);
      const { error } = await supabase.from("lessons").delete().eq("id", id);
      if (error) return jsonResponse({ error: error.message }, 400);
      return jsonResponse({ success: true }, 200);
    }

    // GET & POST /admin/notes
    if (pathname === "/admin/notes") {
      if (method === "GET") {
        const { data, error } = await supabase.from("study_notes").select("*").order("id", { ascending: false });
        if (error) return jsonResponse({ error: error.message }, 400);
        return jsonResponse({ notes: data || [] }, 200);
      }
      if (method === "POST") {
        const body = await req.json();
        const payload = {
          student_class: body.student_class || body.studentClass || "VI",
          subject: body.subject || "General",
          title: body.title,
          file_url: body.file_url || body.fileUrl || "",
          content: body.content || "",
        };
        const { error } = await supabase.from("study_notes").insert([payload]);
        if (error) return jsonResponse({ error: error.message }, 400);
        return jsonResponse({ success: true }, 201);
      }
    }

    // DELETE /admin/notes/:id
    if (pathname.startsWith("/admin/notes/") && method === "DELETE") {
      const parts = pathname.split("/");
      const id = parts[parts.length - 1];
      const { error } = await supabase.from("study_notes").delete().eq("id", id);
      if (error) return jsonResponse({ error: error.message }, 400);
      return jsonResponse({ success: true }, 200);
    }

    // POST /admin/announcements
    if (pathname === "/admin/announcements" && method === "POST") {
      const body = await req.json();
      const payload = {
        title: body.title,
        message: body.message,
        type: body.type || "general",
        is_active: true,
      };
      const { error } = await supabase.from("announcements").insert([payload]);
      if (error) return jsonResponse({ error: error.message }, 400);
      return jsonResponse({ success: true }, 201);
    }

    // GET /admin/drive-config
    if (pathname === "/admin/drive-config" && method === "GET") {
      const webhookUrl = Deno.env.get("GOOGLE_DRIVE_WEBHOOK_URL") || DEFAULT_DRIVE_WEBHOOK;
      return jsonResponse({
        configured: Boolean(webhookUrl),
        webhookUrl: `${webhookUrl.slice(0, 35)}...${webhookUrl.slice(-10)}`,
        fullWebhookUrl: webhookUrl,
        secretKey: "Set in Edge Function Secret (OAV_DRIVE_SECRET_KEY)",
        method: "Google Apps Script Webhook",
      }, 200);
    }

    // Fallback 404
    return jsonResponse({ error: `Endpoint not found: ${method} ${pathname}` }, 404);
  } catch (err: any) {
    return jsonResponse({ error: err.message || "Internal edge function error" }, 500);
  }
});
