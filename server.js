"use strict";

const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { DatabaseSync } = require("node:sqlite");
const {
  isGoogleDriveConfigured,
  uploadStudentPhotoToDrive,
  uploadPaymentScreenshotToDrive,
  getSecretKey
} = require("./google-drive.js");
const {
  normalizeIndianMobile,
  getProviderStatus,
  dispatchStudentAndParentAlert
} = require("./messenger.js");

const PORT = Number(process.env.PORT || 3000);
const BACKEND_ROOT = __dirname;

// --- Robust Database Path Resolution ---
let dbPath = path.join(BACKEND_ROOT, "oav-mantra.db");
if (!fs.existsSync(dbPath)) {
  const altDb1 = path.resolve(BACKEND_ROOT, "..", "..", "database", "oav-mantra.db");
  const altDb2 = path.resolve(BACKEND_ROOT, "..", "database", "oav-mantra.db");
  if (fs.existsSync(altDb1)) dbPath = altDb1;
  else if (fs.existsSync(altDb2)) dbPath = altDb2;
}

// --- Robust Frontend Path Resolution ---
const candidateFrontendDirs = [
  path.resolve(BACKEND_ROOT, "..", "..", "frontend", "oav-frontend"),
  path.resolve(BACKEND_ROOT, "..", "frontend", "oav-frontend"),
  path.resolve(BACKEND_ROOT, "..", "..", "frontend"),
  path.resolve(BACKEND_ROOT, "..", "frontend"),
  path.resolve(BACKEND_ROOT, "frontend")
];

let FRONTEND_ROOT = candidateFrontendDirs.find(dir => fs.existsSync(path.join(dir, "index.html")) || fs.existsSync(path.join(dir, "Index.html"))) || path.resolve(BACKEND_ROOT, "..", "..", "frontend", "oav-frontend");

function loadLocalEnvIntoProcess() {
  const configPath = path.join(BACKEND_ROOT, ".env");
  if (!fs.existsSync(configPath)) return;
  for (const line of fs.readFileSync(configPath, "utf8").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#") || !trimmed.includes("=")) continue;
    const eqIdx = trimmed.indexOf("=");
    const key = trimmed.slice(0, eqIdx).trim();
    const val = trimmed.slice(eqIdx + 1).trim().replace(/^['"]|['"]$/g, "");
    if (key && !process.env[key]) {
      process.env[key] = val;
    }
  }
}
loadLocalEnvIntoProcess();

function localSetting(name) {
  return String(process.env[name] || "").trim();
}

// --- Admin token (Fail-closed: MUST be set in .env or environment, no hardcoded default) ---
const ADMIN_TOKEN = String(process.env.ADMIN_TOKEN || "").trim();
const SESSION_SECRET = String(process.env.SESSION_SECRET || ADMIN_TOKEN || crypto.randomBytes(32).toString("hex")).trim();
if (!ADMIN_TOKEN) {
  console.error("❌ CRITICAL: ADMIN_TOKEN is not set in .env or environment variables. Admin routes are disabled.");
} else if (ADMIN_TOKEN.length < 16) {
  console.warn("⚠️  ADMIN_TOKEN is short (< 16 chars). Use a strong, random token for production.");
}

// --- Automated Email Notification System ---
let nodemailer = null;
try {
  nodemailer = require("nodemailer");
} catch (e) {
  console.warn("⚠️  [Email Service] nodemailer not loaded:", e.message);
}

const ADMIN_NOTIFICATION_EMAIL = process.env.ADMIN_NOTIFICATION_EMAIL || "oavmantra@gmail.com";
const SMTP_HOST = process.env.SMTP_HOST || "smtp.gmail.com";
const SMTP_PORT = Number(process.env.SMTP_PORT || 587);
const SMTP_USER = process.env.SMTP_USER || "";
const SMTP_PASS = process.env.SMTP_PASS || "";

async function sendAdminNotificationEmail({ eventType, student, payment, req, extraInfo }) {
  const isPayment = String(eventType || "").toLowerCase().includes("payment");
  const isLogin = String(eventType || "").toLowerCase().includes("login");
  const eventLabel = isPayment ? "PAYMENT CLAIM SUBMITTED (₹500)" : (isLogin ? "STUDENT DASHBOARD LOGIN" : "NEW STUDENT ENROLLMENT");
  const rawName = String(payment?.studentName || student?.name || student?.full_name || "Student").replace(/[\r\n\0]+/g, " ").trim();
  const rawEnrollmentId = String(payment?.enrollmentId || student?.enrollmentId || student?.enrollment_id || "N/A").replace(/[\r\n\0]+/g, " ").trim();
  const name = escHtmlServer(rawName);
  const enrollmentId = escHtmlServer(rawEnrollmentId);
  const mobile = escHtmlServer(student?.mobile || "N/A");
  const email = escHtmlServer(student?.email || "");
  const studentClass = escHtmlServer(student?.class || student?.student_class || "N/A");
  const schoolType = escHtmlServer(student?.schoolType || student?.school_type || "N/A");
  const city = escHtmlServer(student?.city || "N/A");
  const school = escHtmlServer(student?.school || "N/A");
  const nowIst = escHtmlServer(new Date().toLocaleString("en-IN", { timeZone: "Asia/Kolkata" }) + " (IST)");
  const clientIp = escHtmlServer(req ? (req.headers?.["x-forwarded-for"] || req.socket?.remoteAddress || "Unknown") : "Unknown");

  // Prominent Real-time Server Console Alert
  console.log(`\n======================================================`);
  console.log(`🔔 [ADMIN NOTIFICATION] Event: ${eventLabel}`);
  console.log(`📧 Target Admin Email: ${ADMIN_NOTIFICATION_EMAIL}`);
  console.log(`👤 Student Name: ${name}`);
  console.log(`🆔 Enrollment ID: ${enrollmentId}`);
  if (isPayment) {
    console.log(`💰 UTR / Txn ID: ${payment?.transactionId || "N/A"}`);
    console.log(`💵 Amount: ₹500`);
    console.log(`📅 Payment Date: ${payment?.paymentDate || nowIst}`);
  } else {
    console.log(`📱 Mobile Number: ${mobile}`);
    console.log(`🏫 Class: Class ${studentClass}`);
    console.log(`📍 Location: ${city} ${school && school !== 'N/A' ? `(${school})` : ""}`);
  }
  console.log(`⏰ Time: ${nowIst}`);
  console.log(`🌐 IP Address: ${clientIp}`);
  console.log(`======================================================\n`);

  if (!nodemailer || !SMTP_USER || !SMTP_PASS) {
    return { sent: false, reason: "SMTP credentials not configured in .env" };
  }

  try {
    const transporter = nodemailer.createTransport({
      host: SMTP_HOST,
      port: SMTP_PORT,
      secure: SMTP_PORT === 465,
      auth: {
        user: SMTP_USER,
        pass: SMTP_PASS
      }
    });

    let badgeColor = "#2563eb";
    let title = "A New Student Has Enrolled!";
    let subject = `[OAV Mantra] Enrollment Alert: ${rawName} (${rawEnrollmentId})`.replace(/[\r\n\0]+/g, " ");
    let rowsHtml = "";

    if (isPayment) {
      const hasScreenshot = Boolean(payment?.hasScreenshot || payment?.paymentScreenshot || payment?.driveFileUrl);
      const rawTx = String(payment?.transactionId || "N/A").replace(/[\r\n\0]+/g, " ").trim();
      const safeTx = escHtmlServer(rawTx);
      const safePayDate = escHtmlServer(payment?.paymentDate || nowIst);
      const safePayMethod = escHtmlServer((payment?.paymentMethod || "UPI").toUpperCase());
      const rawDrive = String(payment?.driveFileUrl || "").trim();
      let safeDriveUrl = "";
      try {
        const u = new URL(rawDrive);
        if (u.protocol === "https:" && (u.hostname === "drive.google.com" || u.hostname.endsWith(".googleusercontent.com"))) {
          safeDriveUrl = u.href;
        }
      } catch { }
      const hasTx = rawTx && rawTx !== "N/A" && !rawTx.includes("Not provided");
      const proofSummary = hasScreenshot ? (hasTx ? `UTR: ${rawTx} + Screenshot` : `Screenshot Attached`) : `UTR: ${rawTx || "N/A"}`;

      badgeColor = "#f59e0b";
      title = "Student Submitted ₹500 Payment Claim";
      subject = `[OAV Mantra] Payment Claim: ${rawName} (${rawEnrollmentId}) - ${proofSummary}`.replace(/[\r\n\0]+/g, " ");
      rowsHtml = `
        <tr style="border-bottom: 1px solid #f1f5f9;">
          <td style="padding: 10px 0; color: #64748b; width: 150px;">Student Name:</td>
          <td style="padding: 10px 0; color: #0f172a; font-weight: bold;">${name}</td>
        </tr>
        <tr style="border-bottom: 1px solid #f1f5f9;">
          <td style="padding: 10px 0; color: #64748b;">Enrollment ID:</td>
          <td style="padding: 10px 0; color: #2563eb; font-weight: bold; font-family: monospace; font-size: 15px;">${enrollmentId}</td>
        </tr>
        <tr style="border-bottom: 1px solid #f1f5f9;">
          <td style="padding: 10px 0; color: #64748b;">Transaction / UTR:</td>
          <td style="padding: 10px 0; color: #b45309; font-weight: bold; font-family: monospace; font-size: 16px; background: #fef3c7; padding: 6px 10px; border-radius: 6px;">${safeTx || "N/A"}</td>
        </tr>
        <tr style="border-bottom: 1px solid #f1f5f9;">
          <td style="padding: 10px 0; color: #64748b;">Payment Proof:</td>
          <td style="padding: 10px 0; font-weight: bold; color: ${hasScreenshot ? '#059669' : '#64748b'};">
            ${hasScreenshot ? (safeDriveUrl ? `✅ Screenshot Saved in Google Drive (<a href="${escHtmlServer(safeDriveUrl)}" target="_blank" rel="noopener" style="color:#2563eb; text-decoration:underline;">Open in Google Drive</a>)` : '✅ Payment Screenshot Uploaded (View in Admin Panel)') : 'UTR Reference Only'}
          </td>
        </tr>
        <tr style="border-bottom: 1px solid #f1f5f9;">
          <td style="padding: 10px 0; color: #64748b;">Amount:</td>
          <td style="padding: 10px 0; color: #16a34a; font-weight: bold; font-size: 16px;">₹500.00</td>
        </tr>
        <tr style="border-bottom: 1px solid #f1f5f9;">
          <td style="padding: 10px 0; color: #64748b;">Payment Method:</td>
          <td style="padding: 10px 0; color: #0f172a;">${safePayMethod}</td>
        </tr>
        <tr style="border-bottom: 1px solid #f1f5f9;">
          <td style="padding: 10px 0; color: #64748b;">Payment Date:</td>
          <td style="padding: 10px 0; color: #0f172a;">${safePayDate}</td>
        </tr>
        <tr>
          <td style="padding: 10px 0; color: #64748b;">Status:</td>
          <td style="padding: 10px 0; color: #dc2626; font-weight: bold;">Pending Admin Approval</td>
        </tr>
      `;
    } else if (isLogin) {
      badgeColor = "#10b981";
      title = "Student Logged Into Study Room";
      subject = `[OAV Mantra] Login Alert: ${rawName} (${rawEnrollmentId})`.replace(/[\r\n\0]+/g, " ");
      rowsHtml = `
        <tr style="border-bottom: 1px solid #f1f5f9;">
          <td style="padding: 10px 0; color: #64748b; width: 140px;">Student Name:</td>
          <td style="padding: 10px 0; color: #0f172a; font-weight: bold;">${name}</td>
        </tr>
        <tr style="border-bottom: 1px solid #f1f5f9;">
          <td style="padding: 10px 0; color: #64748b;">Enrollment ID:</td>
          <td style="padding: 10px 0; color: #2563eb; font-weight: bold; font-family: monospace; font-size: 15px;">${enrollmentId}</td>
        </tr>
        <tr style="border-bottom: 1px solid #f1f5f9;">
          <td style="padding: 10px 0; color: #64748b;">Mobile:</td>
          <td style="padding: 10px 0; color: #0f172a;">${mobile}</td>
        </tr>
        <tr style="border-bottom: 1px solid #f1f5f9;">
          <td style="padding: 10px 0; color: #64748b;">Class:</td>
          <td style="padding: 10px 0; color: #0f172a; font-weight: bold;">Class ${studentClass}</td>
        </tr>
        <tr style="border-bottom: 1px solid #f1f5f9;">
          <td style="padding: 10px 0; color: #64748b;">City / District:</td>
          <td style="padding: 10px 0; color: #0f172a;">${city}</td>
        </tr>
        <tr>
          <td style="padding: 10px 0; color: #64748b;">Date & Time:</td>
          <td style="padding: 10px 0; color: #0f172a;">${nowIst}</td>
        </tr>
      `;
    } else {
      rowsHtml = `
        <tr style="border-bottom: 1px solid #f1f5f9;">
          <td style="padding: 10px 0; color: #64748b; width: 140px;">Student Name:</td>
          <td style="padding: 10px 0; color: #0f172a; font-weight: bold;">${name}</td>
        </tr>
        <tr style="border-bottom: 1px solid #f1f5f9;">
          <td style="padding: 10px 0; color: #64748b;">Enrollment ID:</td>
          <td style="padding: 10px 0; color: #2563eb; font-weight: bold; font-family: monospace; font-size: 15px;">${enrollmentId}</td>
        </tr>
        <tr style="border-bottom: 1px solid #f1f5f9;">
          <td style="padding: 10px 0; color: #64748b;">Mobile Number:</td>
          <td style="padding: 10px 0; color: #0f172a;">${mobile}</td>
        </tr>
        ${email ? `
        <tr style="border-bottom: 1px solid #f1f5f9;">
          <td style="padding: 10px 0; color: #64748b;">Email Address:</td>
          <td style="padding: 10px 0; color: #0f172a;">${email}</td>
        </tr>` : ""}
        <tr style="border-bottom: 1px solid #f1f5f9;">
          <td style="padding: 10px 0; color: #64748b;">Class:</td>
          <td style="padding: 10px 0; color: #0f172a; font-weight: bold;">Class ${studentClass}</td>
        </tr>
        <tr style="border-bottom: 1px solid #f1f5f9;">
          <td style="padding: 10px 0; color: #64748b;">School Board:</td>
          <td style="padding: 10px 0; color: #0f172a;">${schoolType}</td>
        </tr>
        <tr style="border-bottom: 1px solid #f1f5f9;">
          <td style="padding: 10px 0; color: #64748b;">City / District:</td>
          <td style="padding: 10px 0; color: #0f172a;">${city}</td>
        </tr>
        <tr style="border-bottom: 1px solid #f1f5f9;">
          <td style="padding: 10px 0; color: #64748b;">School:</td>
          <td style="padding: 10px 0; color: #0f172a;">${school}</td>
        </tr>
        <tr>
          <td style="padding: 10px 0; color: #64748b;">Date & Time:</td>
          <td style="padding: 10px 0; color: #0f172a;">${nowIst}</td>
        </tr>
      `;
    }

    const html = `
      <div style="font-family: Arial, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 600px; margin: 0 auto; border: 1px solid #e2e8f0; border-radius: 12px; overflow: hidden; background: #ffffff;">
        <div style="background: linear-gradient(135deg, #1e293b, #0f172a); padding: 24px; text-align: center; color: #ffffff;">
          <h1 style="margin: 0; font-size: 22px; letter-spacing: 0.5px;">OAV MANTRA</h1>
          <p style="margin: 6px 0 0; color: #94a3b8; font-size: 13px;">Real-time Automated Admin Notification</p>
        </div>
        <div style="padding: 24px;">
          <div style="display: inline-block; padding: 6px 14px; background: ${badgeColor}; color: #ffffff; border-radius: 20px; font-size: 12px; font-weight: bold; margin-bottom: 16px;">
            ${eventLabel}
          </div>
          <h2 style="margin: 0 0 16px; color: #1e293b; font-size: 18px;">${title}</h2>
          <table style="width: 100%; border-collapse: collapse; font-size: 14px; margin-bottom: 20px;">
            ${rowsHtml}
          </table>
          <div style="background: #f8fafc; border-radius: 8px; padding: 14px; font-size: 12px; color: #64748b; text-align: center;">
            Sent automatically to <strong>${ADMIN_NOTIFICATION_EMAIL}</strong>
          </div>
        </div>
      </div>
    `;

    const info = await transporter.sendMail({
      from: `"OAV Mantra Alerts" <${SMTP_USER}>`,
      to: ADMIN_NOTIFICATION_EMAIL,
      subject,
      html
    });

    console.log(`[Email Service] ✅ Email notification sent to ${ADMIN_NOTIFICATION_EMAIL}. Message ID: ${info.messageId}`);
    return { sent: true, messageId: info.messageId };
  } catch (err) {
    console.error(`[Email Service] ❌ Failed to dispatch email notification:`, err.message);
    return { sent: false, error: err.message };
  }
}

function escHtmlServer(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

async function sendStudentStatusEmail({ to, studentName, enrollmentId, studentClass, status }) {
  const email = String(to || "").trim();
  if (!email || !email.includes("@")) {
    return { sent: false, error: "Student email address not available." };
  }
  if (!nodemailer || !SMTP_USER || !SMTP_PASS) {
    return { sent: false, error: "SMTP credentials not configured." };
  }
  try {
    const transporter = nodemailer.createTransport({
      host: SMTP_HOST,
      port: SMTP_PORT,
      secure: SMTP_PORT === 465,
      auth: { user: SMTP_USER, pass: SMTP_PASS }
    });
    const isApproved = status === "active" || status === "verified";
    const subject = isApproved
      ? `[OAV Mantra] ✅ Payment Verified & Account Unlocked (${enrollmentId})`
      : `[OAV Mantra] ❌ Payment Verification Update (${enrollmentId})`;
    const badgeColor = isApproved ? "#16a34a" : "#dc2626";
    const heading = isApproved ? "Welcome to OAV Mantra Classes!" : "Payment Verification Issue";
    const bodyText = isApproved
      ? `Great news! Your ₹500 enrollment fee has been verified. Your Class ${escHtmlServer(studentClass || "")} Study Portal is now unlocked.`
      : `We could not verify your payment proof for Enrollment ID <strong>${escHtmlServer(enrollmentId)}</strong>. Please contact our support team at <strong>+91 89175 31123</strong> or re-submit valid transaction details.`;

    const html = `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; border: 1px solid #e2e8f0; border-radius: 12px; overflow: hidden; background: #ffffff;">
        <div style="background: linear-gradient(135deg, #1e293b, #0f172a); padding: 24px; text-align: center; color: #ffffff;">
          <h1 style="margin: 0; font-size: 22px;">OAV MANTRA</h1>
          <p style="margin: 6px 0 0; color: #94a3b8; font-size: 13px;">Student Admission & Portal Notification</p>
        </div>
        <div style="padding: 24px;">
          <div style="display: inline-block; padding: 6px 14px; background: ${badgeColor}; color: #fff; border-radius: 20px; font-size: 12px; font-weight: bold; margin-bottom: 14px;">
            ${isApproved ? "PAYMENT VERIFIED" : "VERIFICATION REJECTED"}
          </div>
          <h2 style="margin: 0 0 12px; color: #0f172a; font-size: 18px;">Hello ${escHtmlServer(studentName || "Student")},</h2>
          <p style="margin: 0 0 16px; color: #334155; font-size: 14px; line-height: 1.6;">${bodyText}</p>
          <div style="background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 8px; padding: 14px; font-size: 13px; color: #1e293b; margin-bottom: 18px;">
            <div><strong>Enrollment ID:</strong> ${escHtmlServer(enrollmentId)}</div>
            <div><strong>Class:</strong> Class ${escHtmlServer(studentClass || "VI")}</div>
          </div>
          <div style="text-align: center;">
            <a href="https://oavmantra.vercel.app/login" style="display: inline-block; background: #2563eb; color: #ffffff; text-decoration: none; padding: 12px 24px; border-radius: 8px; font-weight: bold; font-size: 14px;">
              Open Student Portal
            </a>
          </div>
        </div>
      </div>
    `;

    const info = await transporter.sendMail({
      from: `"OAV Mantra" <${SMTP_USER}>`,
      to: email,
      subject,
      html
    });
    return { sent: true, messageId: info.messageId };
  } catch (err) {
    console.error(`[Email Service] Student status email error:`, err.message);
    return { sent: false, error: err.message };
  }
}

async function sendStudentEnrollmentEmailServer({ to, studentName, enrollmentId, studentClass, mobile }) {
  const email = String(to || "").trim();
  if (!email || !email.includes("@") || !nodemailer || !SMTP_USER || !SMTP_PASS) {
    return { sent: false };
  }
  try {
    const transporter = nodemailer.createTransport({
      host: SMTP_HOST,
      port: SMTP_PORT,
      secure: SMTP_PORT === 465,
      auth: { user: SMTP_USER, pass: SMTP_PASS }
    });
    const html = `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; border: 1px solid #e2e8f0; border-radius: 12px; overflow: hidden; background: #ffffff;">
        <div style="background: linear-gradient(135deg, #1e293b, #0f172a); padding: 24px; text-align: center; color: #ffffff;">
          <h1 style="margin: 0; font-size: 22px;">OAV MANTRA</h1>
          <p style="margin: 6px 0 0; color: #94a3b8; font-size: 13px;">Student Enrollment Saved</p>
        </div>
        <div style="padding: 24px;">
          <h2 style="margin: 0 0 12px; color: #0f172a; font-size: 18px;">Hello ${escHtmlServer(studentName || "Student")},</h2>
          <p style="margin: 0 0 16px; color: #334155; font-size: 14px; line-height: 1.6;">Your registration details are saved. Complete the Rs. 500 registration payment to unlock your batch.</p>
          <div style="background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 8px; padding: 14px; font-size: 13px; color: #1e293b; margin-bottom: 18px;">
            <div><strong>Enrollment ID:</strong> ${escHtmlServer(enrollmentId)}</div>
            <div><strong>Class:</strong> Class ${escHtmlServer(studentClass || "VI")}</div>
            <div><strong>Mobile:</strong> ${escHtmlServer(mobile || "")}</div>
          </div>
        </div>
      </div>
    `;
    const info = await transporter.sendMail({
      from: `"OAV Mantra" <${SMTP_USER}>`,
      to: email,
      subject: `[OAV Mantra] Enrollment Saved — ID: ${enrollmentId}`,
      html
    });
    return { sent: true, messageId: info.messageId };
  } catch (err) {
    console.error("[Email Service] Student enrollment email error:", err.message);
    return { sent: false, error: err.message };
  }
}

async function sendIncompleteClassEmailBackup({ student, lesson, alertType, parentMobile }) {
  const email = String(student?.email || "").trim();
  if (!email || !email.includes("@") || !nodemailer || !SMTP_USER || !SMTP_PASS) {
    return { sent: false, reason: "Email transport or student email unavailable" };
  }
  const statusLabel = alertType === "not_viewed" ? "Not Opened Yet" : "Started But Not Completed";
  const subject = `[OAV Mantra Alert] Class ${student.student_class} Lesson Pending: ${lesson.title}`;
  const html = `
    <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; border: 1px solid #e2e8f0; border-radius: 12px; overflow: hidden; background: #ffffff;">
      <div style="background: linear-gradient(135deg, #1e293b, #0f172a); padding: 22px; text-align: center; color: #fff;">
        <h1 style="margin: 0; font-size: 20px;">OAV MANTRA</h1>
        <p style="margin: 4px 0 0; color: #94a3b8; font-size: 12px;">Academic Attendance &amp; Parent Alert</p>
      </div>
      <div style="padding: 22px;">
        <p style="color:#334155; font-size:14px; line-height:1.6;">
          Dear <strong>${escHtmlServer(student.full_name)}</strong>${parentMobile ? ` &amp; Guardian (${escHtmlServer(student.parent_name || "Parent")})` : ""},<br>
          The following Class <strong>${escHtmlServer(student.student_class)}</strong> lesson has not been completed within 24 hours of publishing:
        </p>
        <div style="background:#fff7ed; border:1px solid #fed7aa; border-radius:10px; padding:14px; margin:14px 0; font-size:14px;">
          <div><strong>Subject:</strong> ${escHtmlServer(lesson.subject || "General")}</div>
          <div><strong>Lesson:</strong> ${escHtmlServer(lesson.title)}</div>
          <div><strong>Status:</strong> <span style="color:#c2410c; font-weight:700;">${statusLabel}</span></div>
          <div><strong>Student Phone:</strong> ${escHtmlServer(student.mobile)}</div>
          ${parentMobile ? `<div><strong>Parent Phone:</strong> ${escHtmlServer(parentMobile)}</div>` : ""}
        </div>
      </div>
    </div>
  `;
  try {
    const transporter = nodemailer.createTransport({
      host: SMTP_HOST,
      port: SMTP_PORT,
      secure: SMTP_PORT === 465,
      auth: { user: SMTP_USER, pass: SMTP_PASS }
    });
    await transporter.sendMail({ from: `"OAV Mantra Attendance" <${SMTP_USER}>`, to: email, subject, html });
    return { sent: true };
  } catch (err) {
    return { sent: false, error: err.message };
  }
}

// --- Database connection ---
const db = new DatabaseSync(dbPath);
db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
db.exec(`
  CREATE TABLE IF NOT EXISTS students (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    enrollment_id TEXT NOT NULL UNIQUE,
    full_name TEXT NOT NULL,
    mobile TEXT NOT NULL,
    email TEXT NOT NULL,
    student_class TEXT NOT NULL,
    school_type TEXT,
    city TEXT NOT NULL,
    school TEXT,
    status TEXT NOT NULL DEFAULT 'pending_payment' CHECK(status IN ('pending_payment','payment_review','active','verified','suspended','rejected')),
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS payments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    enrollment_id TEXT NOT NULL,
    amount INTEGER NOT NULL CHECK(amount > 0),
    transaction_id TEXT,
    payment_screenshot TEXT,
    payment_date TEXT NOT NULL,
    payment_method TEXT NOT NULL CHECK(payment_method IN ('quickupi','qr')),
    status TEXT NOT NULL DEFAULT 'pending_verification' CHECK(status IN ('pending_verification','verified','rejected')),
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY(enrollment_id) REFERENCES students(enrollment_id)
  );
  CREATE TABLE IF NOT EXISTS courses (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT NOT NULL,
    subject TEXT NOT NULL,
    student_class TEXT NOT NULL,
    description TEXT NOT NULL,
    published INTEGER NOT NULL DEFAULT 1
  );
  CREATE TABLE IF NOT EXISTS lessons (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    course_id INTEGER NOT NULL,
    student_class TEXT NOT NULL DEFAULT 'VI',
    subject TEXT NOT NULL DEFAULT 'General',
    title TEXT NOT NULL,
    video_url TEXT,
    duration_minutes INTEGER NOT NULL DEFAULT 15,
    lesson_type TEXT NOT NULL DEFAULT 'video',
    description TEXT DEFAULT '',
    position INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY(course_id) REFERENCES courses(id)
  );
  CREATE TABLE IF NOT EXISTS lesson_progress (
    enrollment_id TEXT NOT NULL,
    lesson_id INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'completed' CHECK(status IN ('viewed','completed')),
    viewed_at TEXT DEFAULT CURRENT_TIMESTAMP,
    completed_at TEXT,
    PRIMARY KEY(enrollment_id, lesson_id),
    FOREIGN KEY(enrollment_id) REFERENCES students(enrollment_id),
    FOREIGN KEY(lesson_id) REFERENCES lessons(id)
  );
  CREATE TABLE IF NOT EXISTS class_alert_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    enrollment_id TEXT NOT NULL,
    lesson_id INTEGER NOT NULL,
    student_mobile TEXT,
    parent_mobile TEXT,
    alert_type TEXT NOT NULL CHECK(alert_type IN ('not_viewed','incomplete')),
    channel TEXT NOT NULL DEFAULT 'multi',
    delivery_status TEXT NOT NULL DEFAULT 'sent',
    provider_summary TEXT,
    sent_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(enrollment_id, lesson_id, alert_type)
  );
  CREATE TABLE IF NOT EXISTS announcements (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT NOT NULL,
    message TEXT NOT NULL,
    type TEXT NOT NULL DEFAULT 'general' CHECK(type IN ('general','urgent','exam','holiday','live')),
    is_active INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS quiz_results (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    enrollment_id TEXT NOT NULL,
    student_class TEXT NOT NULL,
    subject TEXT NOT NULL,
    score INTEGER NOT NULL,
    total INTEGER NOT NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY(enrollment_id) REFERENCES students(enrollment_id)
  );
  CREATE TABLE IF NOT EXISTS study_notes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    student_class TEXT NOT NULL,
    subject TEXT NOT NULL,
    title TEXT NOT NULL,
    file_url TEXT,
    content TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
`);

// --- Ensure existing database columns and constraints are migrated ---
try {
  const lessonSql = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='lessons'").get()?.sql || "";
  if (lessonSql.includes("CHECK(lesson_type IN ('video','document','quiz'))")) {
    db.exec("PRAGMA foreign_keys = OFF;");
    try {
      db.exec(`
        DROP TABLE IF EXISTS lessons_migrated;
        CREATE TABLE lessons_migrated (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          course_id INTEGER NOT NULL,
          student_class TEXT NOT NULL DEFAULT 'VI',
          subject TEXT NOT NULL DEFAULT 'General',
          title TEXT NOT NULL,
          video_url TEXT,
          duration_minutes INTEGER NOT NULL DEFAULT 15,
          lesson_type TEXT NOT NULL DEFAULT 'video',
          description TEXT DEFAULT '',
          position INTEGER NOT NULL DEFAULT 1,
          FOREIGN KEY(course_id) REFERENCES courses(id)
        );
        INSERT INTO lessons_migrated (id, course_id, student_class, subject, title, video_url, duration_minutes, lesson_type, description, position)
        SELECT id, course_id, student_class, subject, title, video_url, duration_minutes, lesson_type, description, position FROM lessons;
        DROP TABLE lessons;
        ALTER TABLE lessons_migrated RENAME TO lessons;
      `);
    } finally {
      db.exec("PRAGMA foreign_keys = ON;");
    }
  }

  const lessonCols = db.prepare("PRAGMA table_info(lessons)").all().map(c => c.name);
  if (!lessonCols.includes("student_class")) {
    db.exec("ALTER TABLE lessons ADD COLUMN student_class TEXT NOT NULL DEFAULT 'VI'");
  }
  if (!lessonCols.includes("subject")) {
    db.exec("ALTER TABLE lessons ADD COLUMN subject TEXT NOT NULL DEFAULT 'General'");
  }
  if (!lessonCols.includes("video_url")) {
    db.exec("ALTER TABLE lessons ADD COLUMN video_url TEXT");
  }
  if (!lessonCols.includes("description")) {
    db.exec("ALTER TABLE lessons ADD COLUMN description TEXT DEFAULT ''");
  }

  // Ensure photo and drive_photo_url columns exist on students table
  const studentCols = db.prepare("PRAGMA table_info(students)").all().map(c => c.name);
  if (!studentCols.includes("photo")) {
    db.exec("ALTER TABLE students ADD COLUMN photo TEXT");
  }
  if (!studentCols.includes("drive_photo_url")) {
    db.exec("ALTER TABLE students ADD COLUMN drive_photo_url TEXT");
    console.log("[Migration] ✅ Added drive_photo_url column to students table.");
  }

  // Migrate students table CHECK constraint to include 'rejected' and 'verified' safely with FK disabled
  const studentSql = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='students'").get()?.sql || "";
  if (studentSql.includes("CHECK") && (!studentSql.includes("'rejected'") || !studentSql.includes("'verified'"))) {
    console.log("[Migration] Updating students table CHECK constraint to include 'verified' and 'rejected' statuses...");
    db.exec("PRAGMA foreign_keys = OFF;");
    try {
      const hasParMob = studentCols.includes("parent_mobile");
      const hasParName = studentCols.includes("parent_name");
      const hasNonce = studentCols.includes("active_session_nonce");
      const hasExp = studentCols.includes("active_session_expires_at");
      db.exec(`
        DROP TABLE IF EXISTS students_migrated;
        CREATE TABLE students_migrated (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          enrollment_id TEXT NOT NULL UNIQUE,
          full_name TEXT NOT NULL,
          mobile TEXT NOT NULL,
          email TEXT NOT NULL,
          student_class TEXT NOT NULL,
          school_type TEXT,
          city TEXT NOT NULL,
          school TEXT,
          status TEXT NOT NULL DEFAULT 'pending_payment' CHECK(status IN ('pending_payment','payment_review','active','verified','suspended','rejected')),
          created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
          photo TEXT,
          drive_photo_url TEXT,
          parent_mobile TEXT,
          parent_name TEXT,
          active_session_nonce TEXT,
          active_session_expires_at TEXT
        );
        INSERT INTO students_migrated (id, enrollment_id, full_name, mobile, email, student_class, school_type, city, school, status, created_at, photo, drive_photo_url, parent_mobile, parent_name, active_session_nonce, active_session_expires_at)
        SELECT id, enrollment_id, full_name, mobile, email, student_class, school_type, city, school, status, created_at, photo, drive_photo_url,
               ${hasParMob ? "parent_mobile" : "NULL"},
               ${hasParName ? "parent_name" : "NULL"},
               ${hasNonce ? "active_session_nonce" : "NULL"},
               ${hasExp ? "active_session_expires_at" : "NULL"}
        FROM students;
        DROP TABLE students;
        ALTER TABLE students_migrated RENAME TO students;
      `);
      console.log("[Migration] ✅ Students table CHECK constraint updated.");
    } finally {
      db.exec("PRAGMA foreign_keys = ON;");
    }
  } else {
    db.exec("DROP TABLE IF EXISTS students_migrated;");
  }

  // Migrate payments table: add payment_screenshot / drive_file_url columns and relax transaction_id constraint
  const paymentCols = db.prepare("PRAGMA table_info(payments)").all().map(c => c.name);
  const paymentSql = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='payments'").get()?.sql || "";
  if (!paymentCols.includes("payment_screenshot") || paymentSql.includes("NOT NULL UNIQUE")) {
    console.log("[Migration] Updating payments table with screenshot support...");
    db.exec("PRAGMA foreign_keys = OFF;");
    try {
      db.exec(`
        DROP TABLE IF EXISTS payments_migrated;
        CREATE TABLE payments_migrated (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          enrollment_id TEXT NOT NULL,
          amount INTEGER NOT NULL CHECK(amount > 0),
          transaction_id TEXT,
          payment_screenshot TEXT,
          drive_file_url TEXT,
          payment_date TEXT NOT NULL,
          payment_method TEXT NOT NULL CHECK(payment_method IN ('quickupi','qr')),
          status TEXT NOT NULL DEFAULT 'pending_verification' CHECK(status IN ('pending_verification','verified','rejected')),
          created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
          FOREIGN KEY(enrollment_id) REFERENCES students(enrollment_id)
        );
        INSERT INTO payments_migrated (id, enrollment_id, amount, transaction_id, payment_date, payment_method, status, created_at)
        SELECT id, enrollment_id, amount, transaction_id, payment_date, payment_method, status, created_at FROM payments;
        DROP TABLE payments;
        ALTER TABLE payments_migrated RENAME TO payments;
      `);
      console.log("[Migration] ✅ Payments table updated with screenshot support.");
    } finally {
      db.exec("PRAGMA foreign_keys = ON;");
    }
  } else if (!paymentCols.includes("drive_file_url")) {
    db.exec("ALTER TABLE payments ADD COLUMN drive_file_url TEXT");
    console.log("[Migration] ✅ Added drive_file_url column to payments table.");
  }

  // Ensure parent contact & single-session lock columns exist on students table
  const refreshedStudentCols = db.prepare("PRAGMA table_info(students)").all().map(c => c.name);
  if (!refreshedStudentCols.includes("parent_mobile")) {
    db.exec("ALTER TABLE students ADD COLUMN parent_mobile TEXT");
  }
  if (!refreshedStudentCols.includes("parent_name")) {
    db.exec("ALTER TABLE students ADD COLUMN parent_name TEXT");
  }
  if (!refreshedStudentCols.includes("active_session_nonce")) {
    db.exec("ALTER TABLE students ADD COLUMN active_session_nonce TEXT");
  }
  if (!refreshedStudentCols.includes("active_session_expires_at")) {
    db.exec("ALTER TABLE students ADD COLUMN active_session_expires_at TEXT");
  }

  // Ensure lessons.created_at exists for 24h missed-class age calculation
  const refreshedLessonCols = db.prepare("PRAGMA table_info(lessons)").all().map(c => c.name);
  if (!refreshedLessonCols.includes("created_at")) {
    db.exec("ALTER TABLE lessons ADD COLUMN created_at TEXT");
    db.exec("UPDATE lessons SET created_at = CURRENT_TIMESTAMP WHERE created_at IS NULL");
  }

  // Ensure announcements.is_active exists
  const annCols = db.prepare("PRAGMA table_info(announcements)").all().map(c => c.name);
  if (!annCols.includes("is_active")) {
    db.exec("ALTER TABLE announcements ADD COLUMN is_active INTEGER NOT NULL DEFAULT 1");
  }

  // Ensure lesson_progress supports 'viewed' status and nullable completed_at
  const lpCols = db.prepare("PRAGMA table_info(lesson_progress)").all().map(c => c.name);
  const lpSql = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='lesson_progress'").get()?.sql || "";
  if (!lpCols.includes("status") || lpSql.includes("completed_at TEXT NOT NULL")) {
    db.exec("PRAGMA foreign_keys = OFF;");
    try {
      db.exec(`
        DROP TABLE IF EXISTS lesson_progress_migrated;
        CREATE TABLE lesson_progress_migrated (
          enrollment_id TEXT NOT NULL,
          lesson_id INTEGER NOT NULL,
          status TEXT NOT NULL DEFAULT 'completed' CHECK(status IN ('viewed','completed')),
          viewed_at TEXT DEFAULT CURRENT_TIMESTAMP,
          completed_at TEXT,
          PRIMARY KEY(enrollment_id, lesson_id),
          FOREIGN KEY(enrollment_id) REFERENCES students(enrollment_id),
          FOREIGN KEY(lesson_id) REFERENCES lessons(id)
        );
        INSERT INTO lesson_progress_migrated (enrollment_id, lesson_id, status, viewed_at, completed_at)
        SELECT enrollment_id, lesson_id, 'completed', completed_at, completed_at FROM lesson_progress;
        DROP TABLE lesson_progress;
        ALTER TABLE lesson_progress_migrated RENAME TO lesson_progress;
      `);
    } finally {
      db.exec("PRAGMA foreign_keys = ON;");
    }
  }
} catch (err) {
  console.warn("Migration warning:", err.message);
}

// Seed courses
const seedCourses = [
  ["Science foundations", "Science", "VI", "Concepts, experiments and practice questions."],
  ["Mathematics mastery", "Mathematics", "VI", "Whole numbers, basic geometry, fractions and decimals."],
  ["English communication", "English", "VI", "Grammar essentials, comprehension and vocabulary."],
  ["Social Studies explorer", "Social Studies", "VI", "Our earth, early civilizations and community."],

  ["Science mastery", "Science", "VII", "Nutrition, heat, physical & chemical changes, respiration."],
  ["Mathematics mastery", "Mathematics", "VII", "Integers, fractions, algebraic expressions and simple equations."],
  ["English communication", "English", "VII", "Grammar, prose, poetry and writing skills."],
  ["Social Studies explorer", "Social Studies", "VII", "Medieval history, environment and our government."],

  ["Science advanced", "Science", "VIII", "Force, pressure, cell structure, synthetic fibers and reproduction."],
  ["Mathematics mastery", "Mathematics", "VIII", "Rational numbers, linear equations, geometry, and mensuration."],
  ["English communication", "English", "VIII", "Advanced grammar, essays, reading comprehension."],
  ["Social Studies explorer", "Social Studies", "VIII", "Modern Indian history, resources, and Indian constitution."],

  ["Advanced Science & Physics", "Science", "IX", "Matter in our surroundings, motion, force & laws, cell biology."],
  ["Mathematics Board Foundation", "Mathematics", "IX", "Number systems, polynomials, coordinate geometry, triangles."],
  ["English Literature & Language", "English", "IX", "Language and literature for competitive excellence."],
  ["Social Sciences comprehensive", "Social Studies", "IX", "Democratic politics, contemporary India, economics."],

  ["Board Examination Physics & Chem", "Science", "X", "Chemical reactions, electricity, magnetic effects, life processes."],
  ["Board Examination Mathematics", "Mathematics", "X", "Real numbers, quadratic equations, trigonometry, statistics."],
  ["Board Examination English", "English", "X", "First Flight, Footprints without Feet, advanced composition."],
  ["Board Examination Social Sciences", "Social Studies", "X", "Nationalism in India, resources and development, power sharing."]
];

const addCourse = db.prepare("INSERT INTO courses (title, subject, student_class, description) SELECT ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM courses WHERE student_class = ? AND subject = ?)");
seedCourses.forEach(c => addCourse.run(c[0], c[1], c[2], c[3], c[2], c[1]));

// Seed Initial Announcement if none exists
const checkAnnouncements = db.prepare("SELECT COUNT(*) AS count FROM announcements").get();
if (checkAnnouncements.count === 0) {
  const insertAnn = db.prepare("INSERT INTO announcements (title, message, type) VALUES (?, ?, ?)");
  insertAnn.run("Welcome to OAV Mantra Academic Session 2025-26", "Live classes for Classes VI-X are scheduled Monday through Saturday. Make sure your registration fee is verified.", "general");
  insertAnn.run("Online Mock Tests Schedule Announced", "Interactive chapter-wise quizzes and term mock examinations are now live in your respective class study portals.", "exam");
}

// --- Utility functions ---
const mimeTypes = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".json": "application/json"
};

const rateLimit = new Map();
const sessions = new Map();
const SESSION_LIFETIME_MS = 24 * 60 * 60 * 1000; // 24 hours

function send(res, status, data) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store"
  });
  res.end(JSON.stringify(data));
}

function readBody(req, limit = 5_000_000) {
  return new Promise((resolve, reject) => {
    let data = "";
    let rejected = false;
    req.on("data", chunk => {
      if (rejected) return;
      data += chunk;
      if (data.length > limit) {
        rejected = true;
        const err = new Error("Request payload too large");
        err.statusCode = 413;
        reject(err);
        req.destroy();
      }
    });
    req.on("end", () => {
      if (rejected) return;
      try {
        const parsed = JSON.parse(data || "{}");
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          const err = new Error("JSON body must be an object");
          err.statusCode = 400;
          return reject(err);
        }
        resolve(parsed);
      } catch {
        const err = new Error("Invalid JSON request body");
        err.statusCode = 400;
        reject(err);
      }
    });
    req.on("error", reject);
  });
}

function validateImagePayloadServer(dataUrl, maxBytes = 5 * 1024 * 1024) {
  const raw = String(dataUrl || "").trim();
  const match = raw.match(/^data:image\/(jpeg|jpg|png|webp);base64,([A-Za-z0-9+/=\r\n]+)$/i);
  if (!match) return { valid: false, error: "Only JPEG, PNG, and WebP images are permitted." };
  const decl = match[1].toLowerCase() === "jpg" ? "jpeg" : match[1].toLowerCase();
  const b64 = match[2].replace(/\s+/g, "");
  let buf;
  try {
    buf = Buffer.from(b64, "base64");
  } catch {
    return { valid: false, error: "Invalid base64 image payload." };
  }
  if (!buf || buf.length < 16 || buf.length > maxBytes) {
    return { valid: false, error: "Image is empty or exceeds the 5 MB upload limit." };
  }
  const isJpeg = buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
  const isPng = buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
  const isWebp = buf.length >= 12 && buf.toString("ascii", 0, 4) === "RIFF" && buf.toString("ascii", 8, 12) === "WEBP";
  if ((decl === "jpeg" && !isJpeg) || (decl === "png" && !isPng) || (decl === "webp" && !isWebp)) {
    return { valid: false, error: "Uploaded binary file signature does not match declared image type." };
  }
  return { valid: true, mimeType: `image/${decl}`, ext: decl === "jpeg" ? "jpg" : decl, dataUrl: `data:image/${decl};base64,${b64}` };
}

function isPrivateHostServer(hostname) {
  let h = String(hostname || "").trim().toLowerCase().replace(/^\[|\]$/g, "").split("%")[0];
  if (!h) return true;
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
  if (h === "localhost" || h === "::1" || h === "::" || h.endsWith(".local") || h.endsWith(".internal") || h.endsWith(".localhost")) return true;
  if (/^0\./.test(h) || /^127\./.test(h) || /^10\./.test(h) || /^192\.168\./.test(h) || /^169\.254\./.test(h)) return true;
  if (/^172\.(1[6-9]|2\d|3[0-1])\./.test(h)) return true;
  if (/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(h)) return true;
  if (/^(f[cd]|fe[89ab])/i.test(h)) return true;
  return false;
}

function safeExternalUrlServer(rawUrl) {
  const str = String(rawUrl || "").trim();
  if (!str) return "";
  try {
    const u = new URL(str);
    if (u.protocol !== "https:" && u.protocol !== "http:") return "";
    if (isPrivateHostServer(u.hostname)) return "";
    return u.href;
  } catch {
    return "";
  }
}

function safeDriveLinkServer(rawUrl) {
  const str = String(rawUrl || "").trim();
  if (!str) return "";
  try {
    const u = new URL(str);
    if (u.protocol !== "https:") return "";
    if (u.hostname === "drive.google.com" || u.hostname.endsWith(".googleusercontent.com")) return u.href;
    return "";
  } catch {
    return "";
  }
}

function normalizeGradeServer(raw) {
  const s = String(raw || "").trim().toUpperCase().replace(/^CLASS\s*/i, "");
  const map = { "6": "VI", "7": "VII", "8": "VIII", "9": "IX", "10": "X", VI: "VI", VII: "VII", VIII: "VIII", IX: "IX", X: "X" };
  return map[s] || "";
}

function clean(value, max = 150) {
  return typeof value === "string" ? value.trim().replace(/\s+/g, " ").slice(0, max) : "";
}

function validId(value) {
  return /^OAV-[A-Za-z0-9_-]{4,35}$/i.test(value);
}

function extractYouTubeId(url) {
  if (!url) return null;
  let str = String(url).trim();
  const srcMatch = str.match(/src=["']([^"']+)["']/i);
  if (srcMatch) str = srcMatch[1];
  const match = str.match(/(?:youtu\.be\/|youtube\.com\/(?:embed\/|v\/|shorts\/|live\/|watch\?v=|watch\?.+?&v=))([\w-]{11})/i);
  if (match && match[1]) return match[1];
  const simple = str.match(/^[\w-]{11}$/);
  if (simple) return simple[0];
  return null;
}

function formatVideoUrl(url) {
  if (!url) return "";
  let trimmed = String(url).trim();

  const srcMatch = trimmed.match(/src=["']([^"']+)["']/i);
  if (srcMatch && srcMatch[1]) {
    trimmed = srcMatch[1].trim();
  }

  const ytId = extractYouTubeId(trimmed);
  if (ytId) {
    return `https://www.youtube.com/embed/${ytId}`;
  }

  // Vimeo
  const vimeoMatch = trimmed.match(/vimeo\.com\/(?:channels\/(?:\w+\/)?|groups\/([^\/]*)\/videos\/|album\/(\d+)\/video\/|video\/|)(\d+)/i);
  if (vimeoMatch && vimeoMatch[3]) {
    return `https://player.vimeo.com/video/${vimeoMatch[3]}`;
  }

  // Google Drive preview links
  if (trimmed.includes("drive.google.com/file/d/")) {
    return safeExternalUrlServer(trimmed.replace(/\/view.*$/, "/preview"));
  }

  return safeExternalUrlServer(trimmed);
}


function allow(req, bucket = "global", maxPerMinute = 120) {
  const ip = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim() || req.socket.remoteAddress || "unknown";
  const key = `${bucket}:${ip}`;
  const now = Date.now();
  if (rateLimit.size > 2000) {
    for (const [k, stamps] of rateLimit.entries()) {
      const kept = stamps.filter(t => now - t < 60_000);
      if (kept.length === 0) rateLimit.delete(k);
      else rateLimit.set(k, kept);
    }
  }
  const recent = (rateLimit.get(key) || []).filter(time => now - time < 60_000);
  recent.push(now);
  rateLimit.set(key, recent);
  return recent.length <= maxPerMinute;
}

const ADMIN_COOKIE_NAME = "oav_admin_session";
const ADMIN_SESSION_TTL_SEC = 12 * 60 * 60;

function safeCompareToken(a, b) {
  const b1 = Buffer.from(String(a || ""), "utf8");
  const b2 = Buffer.from(String(b || ""), "utf8");
  const len = Math.max(b1.length, b2.length, 1);
  const pad1 = Buffer.alloc(len);
  const pad2 = Buffer.alloc(len);
  b1.copy(pad1);
  b2.copy(pad2);
  return crypto.timingSafeEqual(pad1, pad2) && b1.length === b2.length;
}

function signAdminSession(exp) {
  return crypto.createHmac("sha256", SESSION_SECRET).update(`admin:${exp}`).digest("hex");
}

function makeAdminCookie(req, exp) {
  const value = `${exp}.${signAdminSession(exp)}`;
  const isHttps = process.env.NODE_ENV === "production" || (req && req.socket && req.socket.encrypted) || String((req && req.headers["x-forwarded-proto"]) || "").toLowerCase() === "https";
  const secure = isHttps ? "; Secure" : "";
  return `${ADMIN_COOKIE_NAME}=${value}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${ADMIN_SESSION_TTL_SEC}${secure}`;
}

function clearAdminCookie(req) {
  const isHttps = process.env.NODE_ENV === "production" || (req && req.socket && req.socket.encrypted) || String((req && req.headers["x-forwarded-proto"]) || "").toLowerCase() === "https";
  const secure = isHttps ? "; Secure" : "";
  return `${ADMIN_COOKIE_NAME}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${secure}`;
}

function cookieValue(req, name) {
  return String(req.headers.cookie || "").split(";").map(item => item.trim())
    .find(item => item.startsWith(`${name}=`))?.slice(name.length + 1) || "";
}

function isAdmin(req) {
  if (!ADMIN_TOKEN) return false;
  const supplied = String(req.headers.authorization || "").replace(/^Bearer\s+/i, "").trim();
  if (supplied && safeCompareToken(supplied, ADMIN_TOKEN)) return true;

  const sessionCookie = cookieValue(req, ADMIN_COOKIE_NAME);
  if (!sessionCookie || !sessionCookie.includes(".")) return false;
  const [expStr, sig] = sessionCookie.split(".");
  const exp = Number(expStr);
  if (!Number.isFinite(exp) || exp < Math.floor(Date.now() / 1000)) return false;
  return safeCompareToken(sig, signAdminSession(expStr));
}

const SINGLE_SESSION_IDLE_MS = 30 * 60 * 1000;

function studentSession(req) {
  const token = cookieValue(req, "oav_session");
  if (!token) return null;
  const row = db.prepare("SELECT enrollment_id, active_session_nonce, active_session_expires_at FROM students WHERE active_session_nonce = ?").get(token);
  if (!row || !row.active_session_expires_at) return null;
  const expMs = Date.parse(row.active_session_expires_at);
  if (!Number.isFinite(expMs) || expMs <= Date.now()) {
    db.prepare("UPDATE students SET active_session_nonce = NULL, active_session_expires_at = NULL WHERE enrollment_id = ? AND active_session_nonce = ?")
      .run(row.enrollment_id, token);
    return null;
  }
  if (expMs - Date.now() < 25 * 60 * 1000) {
    const nextIso = new Date(Date.now() + SINGLE_SESSION_IDLE_MS).toISOString();
    db.prepare("UPDATE students SET active_session_expires_at = ? WHERE enrollment_id = ? AND active_session_nonce = ?")
      .run(nextIso, row.enrollment_id, token);
  }
  return getStudent(row.enrollment_id);
}

function createStudentSession(req, res, enrollmentId, nonceToken) {
  const token = nonceToken || crypto.randomBytes(24).toString("hex");
  const isHttps = process.env.NODE_ENV === "production" || (req && req.socket && req.socket.encrypted) || String((req && req.headers["x-forwarded-proto"]) || "").toLowerCase() === "https";
  const secure = isHttps ? "; Secure" : "";
  res.setHeader("Set-Cookie", `oav_session=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${7 * 24 * 60 * 60}${secure}`);
}

function clearStudentSession(req, res) {
  const isHttps = process.env.NODE_ENV === "production" || (req && req.socket && req.socket.encrypted) || String((req && req.headers["x-forwarded-proto"]) || "").toLowerCase() === "https";
  const secure = isHttps ? "; Secure" : "";
  res.setHeader("Set-Cookie", `oav_session=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${secure}`);
}

function computeServerRollNo(id) {
  const num = Number(id);
  if (!Number.isFinite(num) || num <= 0) return null;
  return num <= 32 ? num + 32 : num;
}

function getStudent(enrollmentId) {
  if (!enrollmentId) return null;
  const cleanId = String(enrollmentId).trim().toUpperCase();
  const row = db.prepare(`
    SELECT id, enrollment_id, full_name, mobile, email, student_class, school_type, city, school, photo, parent_mobile, parent_name, status, created_at 
    FROM students 
    WHERE UPPER(TRIM(enrollment_id)) = ? OR UPPER(TRIM(enrollment_id)) = ?
  `).get(cleanId, cleanId.startsWith("OAV-") ? cleanId.replace(/^OAV-/, "") : `OAV-${cleanId}`);
  if (!row) return null;
  return { ...row, roll_no: computeServerRollNo(row.id) };
}

async function runLocalIncompleteClassCheck({ dryRun = false, minAgeHours = 24 } = {}) {
  const students = db.prepare(`
    SELECT id, enrollment_id, full_name, mobile, email, student_class, parent_mobile, parent_name, status
    FROM students WHERE status IN ('active', 'verified')
  `).all();
  const lessons = db.prepare("SELECT id, student_class, subject, title, created_at FROM lessons ORDER BY id DESC").all();
  const progRows = db.prepare("SELECT enrollment_id, lesson_id, status, viewed_at, completed_at FROM lesson_progress").all();
  const dedupLogs = db.prepare("SELECT enrollment_id, lesson_id, alert_type FROM class_alert_logs").all();
  const existingLogs = db.prepare("SELECT * FROM class_alert_logs ORDER BY id DESC LIMIT 100").all();

  const progMap = new Map();
  for (const r of progRows) {
    progMap.set(`${String(r.enrollment_id).trim().toUpperCase()}:${r.lesson_id}`, r);
  }
  const sentSet = new Set(dedupLogs.map(l => `${String(l.enrollment_id).trim().toUpperCase()}:${l.lesson_id}:${l.alert_type}`));

  const cutoffMs = Date.now() - (Math.max(0, Number(minAgeHours) || 0) * 60 * 60 * 1000);
  const overdueLessons = lessons.filter(l => {
    if (!l.created_at) return true;
    const norm = l.created_at.includes("T") ? l.created_at : l.created_at.replace(" ", "T") + "Z";
    const t = new Date(norm).getTime();
    return Number.isFinite(t) ? t <= cutoffMs : true;
  });

  const pendingItems = [];
  const sentRecords = [];
  let skippedAlreadyAlerted = 0;

  for (const student of students) {
    const parentMob = normalizeIndianMobile(student.parent_mobile);
    const studentMob = normalizeIndianMobile(student.mobile);
    const grade = String(student.student_class || "VI").trim().toUpperCase();
    const classLessons = overdueLessons.filter(l => String(l.student_class || "").trim().toUpperCase() === grade);

    for (const lesson of classLessons) {
      const eKey = String(student.enrollment_id || "").trim().toUpperCase();
      const prog = progMap.get(`${eKey}:${lesson.id}`);
      const isCompleted = Boolean(prog && (prog.status === "completed" || (prog.status !== "viewed" && prog.completed_at)));
      if (isCompleted) continue;

      const alertType = prog && (prog.status === "viewed" || prog.viewed_at) ? "incomplete" : "not_viewed";
      const dedupeKey = `${eKey}:${lesson.id}:${alertType}`;
      if (sentSet.has(dedupeKey)) {
        skippedAlreadyAlerted++;
        continue;
      }

      const item = {
        enrollment_id: student.enrollment_id,
        full_name: student.full_name,
        student_class: grade,
        student_mobile: studentMob || student.mobile || "",
        parent_mobile: parentMob || "",
        parent_name: student.parent_name || "",
        lesson_id: lesson.id,
        lesson_title: lesson.title,
        subject: lesson.subject,
        alert_type: alertType,
        can_send: Boolean(parentMob || studentMob)
      };
      pendingItems.push(item);

      if (!dryRun && (parentMob || studentMob)) {
        const dispatch = await dispatchStudentAndParentAlert({
          student,
          lesson,
          alertType,
          sendEmailBackup: sendIncompleteClassEmailBackup
        });
        db.prepare(`
          INSERT OR IGNORE INTO class_alert_logs
          (enrollment_id, lesson_id, student_mobile, parent_mobile, alert_type, channel, delivery_status, provider_summary)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `).run(student.enrollment_id, lesson.id, dispatch.studentMobile, dispatch.parentMobile, alertType, dispatch.channel, dispatch.deliveryStatus, dispatch.summary);
        sentSet.add(dedupeKey);
        sentRecords.push({ ...item, delivery_status: dispatch.deliveryStatus, channel: dispatch.channel });
      }
    }
  }

  return {
    checkedAt: new Date().toISOString(),
    minAgeHours: Number(minAgeHours) || 0,
    activeStudents: students.length,
    studentsWithParentNumber: students.filter(s => Boolean(normalizeIndianMobile(s.parent_mobile))).length,
    studentsMissingParentNumber: students.filter(s => !normalizeIndianMobile(s.parent_mobile)).length,
    overdueLessonsCount: overdueLessons.length,
    pendingCount: pendingItems.length,
    alertsSentCount: sentRecords.length,
    skippedAlreadyAlerted,
    schemaReady: { hasParentColumn: true, logsTableReady: true },
    providerStatus: getProviderStatus({ ...process.env, SMTP_USER, SMTP_PASS }),
    pendingItems: pendingItems.slice(0, 100),
    recentLogs: existingLogs.slice(0, 100),
    sentRecords
  };
}

// --- HTTP server ---
const server = http.createServer(async (req, res) => {
  // --- CORS Whitelist ---
  const extraOrigins = String(process.env.ALLOWED_ORIGINS || "").split(",").map(s => s.trim()).filter(Boolean);
  const ALLOWED_ORIGINS = [
    "http://localhost:3000",
    "http://127.0.0.1:3000",
    "https://oavmantra.vercel.app",
    ...extraOrigins
  ];
  const clientOrigin = req.headers.origin || "";
  res.setHeader("Vary", "Origin");
  if (clientOrigin && ALLOWED_ORIGINS.includes(clientOrigin)) {
    res.setHeader("Access-Control-Allow-Origin", clientOrigin);
    res.setHeader("Access-Control-Allow-Credentials", "true");
  }
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, X-Requested-With, Cookie");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "SAMEORIGIN");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");

  if (req.method === "OPTIONS") {
    res.writeHead(204);
    return res.end();
  }

  if (!allow(req, "global", 120)) return send(res, 429, { error: "Too many requests. Please try again in a minute." });

  try {
    let url;
    try {
      url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
    } catch {
      return send(res, 400, { error: "Malformed request URL or Host header." });
    }
    // --- Public Aggregate Stats (zero PII) ---
    if (req.method === "GET" && url.pathname === "/api/stats") {
      const rows = db.prepare("SELECT city FROM students").all();
      const lessonRow = db.prepare("SELECT COUNT(*) AS cnt FROM lessons").get();
      const districts = new Set();
      for (const r of rows) {
        const c = clean(r.city, 80);
        if (c) districts.add(c.split(",")[0].trim());
      }
      return send(res, 200, {
        totalStudents: rows.length,
        districtCount: districts.size,
        districts: Array.from(districts),
        totalLessons: Number(lessonRow && lessonRow.cnt) || 0
      });
    }

    // --- Authenticated Drive Relay ---
    if (req.method === "POST" && url.pathname === "/api/drive-upload") {
      if (!allow(req, "drive_upload", 20)) return send(res, 429, { error: "Rate limit exceeded." });
      const adminOk = isAdmin(req);
      const stu = adminOk ? null : studentSession(req);
      const stuActive = stu && (stu.status === "active" || stu.status === "verified");
      if (!adminOk && !stuActive) {
        return send(res, 401, { error: "Authentication required to upload files to Google Drive." });
      }
      if (!isGoogleDriveConfigured()) {
        return send(res, 503, { error: "Google Drive integration is not configured on the server." });
      }
      const body = await readBody(req, 6_000_000);
      if (!adminOk && body.folderType === "payments") {
        return send(res, 403, { error: "Payment proof uploads must be submitted via /api/payments." });
      }
      const rawData = typeof body.base64Data === "string" ? body.base64Data : (typeof body.photo === "string" ? body.photo : "");
      const imgCheck = validateImagePayloadServer(rawData, 5 * 1024 * 1024);
      if (!imgCheck.valid) return send(res, 400, { error: imgCheck.error });

      const folderType = body.folderType === "payments" ? "payments" : "photos";
      const enrollmentId = stu ? stu.enrollment_id : (clean(body.enrollmentId, 50) || "ADMIN-UPLOAD");
      const studentName = stu ? stu.full_name : clean(body.studentName || "Admin Upload", 80);
      const driveRes = folderType === "payments"
        ? await uploadPaymentScreenshotToDrive({
          screenshotData: imgCheck.dataUrl,
          studentName,
          enrollmentId,
          transactionId: clean(body.transactionId, 40) || "ADMIN-TEST",
          studentClass: stu ? stu.student_class : (normalizeGradeServer(body.studentClass) || "VI")
        })
        : await uploadStudentPhotoToDrive({
          photoData: imgCheck.dataUrl,
          studentName,
          enrollmentId,
          studentClass: stu ? stu.student_class : (normalizeGradeServer(body.studentClass) || "VI")
        });
      return send(res, 200, {
        success: true,
        fileId: driveRes.fileId,
        fileName: driveRes.fileName,
        fileUrl: driveRes.webViewLink || driveRes.fileUrl,
        webViewLink: driveRes.webViewLink || driveRes.fileUrl,
        directUrl: driveRes.directUrl,
        embedUrl: driveRes.embedUrl
      });
    }

    // --- Student Auth: Check current active session ---
    if (req.method === "GET" && url.pathname === "/api/student/me") {
      const student = studentSession(req);
      if (!student) return send(res, 401, { authenticated: false });
      if (student.status !== "active" && student.status !== "verified") {
        clearStudentSession(req, res);
        return send(res, 403, { authenticated: false, error: "Your account is pending admin approval." });
      }
      return send(res, 200, { authenticated: true, student });
    }

    // --- Student login ---
    if (req.method === "POST" && url.pathname === "/api/student/login") {
      if (!allow(req, "student_login", 15)) return send(res, 429, { error: "Too many login attempts. Please wait a minute." });
      const body = await readBody(req);
      const rawEnrollment = clean(body.enrollmentId, 50);
      const rawMobile = clean(body.mobile, 25);

      // Clean mobile number (extract last 10 digits)
      const mobile = rawMobile.replace(/\D/g, "").slice(-10);

      // Clean enrollment ID
      let enrollmentId = rawEnrollment.trim().toUpperCase();
      if (enrollmentId.startsWith("OAV-")) {
        enrollmentId = enrollmentId.replace(/^OAV-+/i, "OAV-");
      }

      if (!mobile || mobile.length !== 10) {
        return send(res, 400, { error: "Please enter your valid 10-digit registered mobile number." });
      }
      if (!enrollmentId) {
        return send(res, 400, { error: "Please enter your Enrollment ID." });
      }

      // 1. Primary Search: Match Enrollment ID (case-insensitive, with or without OAV- prefix) AND mobile number
      let student = db.prepare(`
        SELECT enrollment_id, full_name, mobile, email, student_class, school_type, city, school, photo, parent_mobile, parent_name, status, active_session_nonce, active_session_expires_at 
        FROM students 
        WHERE (UPPER(TRIM(enrollment_id)) = UPPER(TRIM(?)) OR UPPER(TRIM(enrollment_id)) = UPPER(TRIM(?)))
          AND (mobile = ? OR mobile = ? OR mobile = ? OR mobile = ?)
      `).get(
        enrollmentId,
        enrollmentId.startsWith("OAV-") ? enrollmentId.replace(/^OAV-/, "") : `OAV-${enrollmentId}`,
        mobile,
        `+91${mobile}`,
        `91${mobile}`,
        rawMobile
      );

      // SECURITY: Only match when BOTH enrollment ID AND mobile number match
      // (No fallback searches — both fields are required for authentication)

      if (!student) {
        return send(res, 401, { error: "No student account found with this Enrollment ID or Mobile Number. Please check your details or enroll on the homepage." });
      }

      // SECURITY GATE: Check if administrator has approved this student
      if (student.status === "payment_review" || student.status === "pending_verification") {
        return send(res, 403, {
          code: "PAYMENT_UNDER_REVIEW",
          status: student.status,
          error: "⏳ Verification Pending: Your payment has been received and is currently under review by our admin team. Once approved in the admin control panel, you will be able to log in. Please try again in some time (usually 15-30 minutes)."
        });
      }

      if (student.status === "pending_payment") {
        return send(res, 403, {
          code: "PAYMENT_REQUIRED",
          status: "pending_payment",
          error: "💳 Payment Required: Please complete your ₹500 enrollment fee payment and submit your transaction ID on the homepage."
        });
      }

      if (student.status === "rejected") {
        return send(res, 403, {
          code: "PAYMENT_REJECTED",
          status: "rejected",
          error: "❌ Payment Rejected: Your payment claim could not be verified by the admin team. Please contact helpline at +91 89175 31123."
        });
      }

      if (student.status === "suspended") {
        return send(res, 403, {
          code: "ACCOUNT_SUSPENDED",
          status: "suspended",
          error: "⛔ Account Suspended: Your access has been paused by the administrator. Please contact helpline at +91 89175 31123."
        });
      }

      // Single-active-session lock per Student Enrollment ID
      const incomingCookieToken = cookieValue(req, "oav_session");
      const curNonce = String(student.active_session_nonce || "").trim();
      const curExpMs = student.active_session_expires_at ? Date.parse(student.active_session_expires_at) : 0;
      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();
      const lockActive = Boolean(curNonce && Number.isFinite(curExpMs) && curExpMs > nowMs);
      const sameHolder = Boolean(incomingCookieToken && curNonce && safeCompareToken(incomingCookieToken, curNonce));
      if (lockActive && !sameHolder) {
        return send(res, 409, {
          code: "SESSION_ALREADY_ACTIVE",
          error: `Enrollment ID ${student.enrollment_id} is already logged in on another device or browser. Only one active session is allowed per Student ID at a time. Log out from the other device first or ask Admin to reset login.`
        });
      }

      const newNonce = crypto.randomBytes(24).toString("hex");
      const lockExpIso = new Date(nowMs + SINGLE_SESSION_IDLE_MS).toISOString();
      const upd = db.prepare(`
        UPDATE students SET active_session_nonce = ?, active_session_expires_at = ?
        WHERE enrollment_id = ?
          AND (active_session_nonce IS NULL OR active_session_expires_at IS NULL OR active_session_expires_at <= ? OR active_session_nonce = ?)
      `).run(newNonce, lockExpIso, student.enrollment_id, nowIso, sameHolder ? curNonce : "__NO_MATCH__");
      if (!upd || upd.changes === 0) {
        return send(res, 409, {
          code: "SESSION_ALREADY_ACTIVE",
          error: `Enrollment ID ${student.enrollment_id} was just logged in from another device. Only one active session is allowed at a time.`
        });
      }

      // Allow verified/active students
      createStudentSession(req, res, student.enrollment_id, newNonce);

      // Asynchronously dispatch student login alert to admin
      sendAdminNotificationEmail({
        eventType: "student_login",
        student,
        req
      }).catch(err => console.warn("[Email Notification] Login alert background error:", err.message));

      return send(res, 200, {
        success: true,
        status: student.status,
        student: {
          enrollment_id: student.enrollment_id,
          full_name: student.full_name,
          student_class: student.student_class,
          school_type: student.school_type,
          city: student.city,
          school: student.school,
          mobile: student.mobile,
          email: student.email,
          parent_mobile: student.parent_mobile || "",
          parent_name: student.parent_name || "",
          photo: student.photo || "",
          status: student.status
        },
        redirect: "dashboard.html"
      });
    }

    // --- Student Photo Upload (Compressed Avatar + Google Drive Storage) ---
    if (req.method === "POST" && url.pathname === "/api/student/photo") {
      if (!allow(req, "student_photo", 15)) return send(res, 429, { error: "Too many uploads. Please wait a minute." });
      const body = await readBody(req, 6_000_000);
      const student = studentSession(req);
      if (!student) return send(res, 401, { error: "Please log in to update your photo." });
      if (student.status !== "active" && student.status !== "verified") {
        return send(res, 403, { error: "Active enrollment verification required." });
      }

      const rawPhoto = typeof body.highResPhoto === "string" && body.highResPhoto.startsWith("data:")
        ? body.highResPhoto
        : (typeof body.photo === "string" ? body.photo : "");
      const preUploadedDriveUrl = safeDriveLinkServer(body.driveFileUrl);

      if (!rawPhoto && !preUploadedDriveUrl) {
        return send(res, 400, { error: "A valid JPEG, PNG, or WebP photo is required." });
      }
      let imgCheck = null;
      if (rawPhoto) {
        imgCheck = validateImagePayloadServer(rawPhoto, 5 * 1024 * 1024);
        if (!imgCheck.valid) return send(res, 400, { error: imgCheck.error });
      }

      // Attempt Google Drive upload if configured and not already uploaded
      let driveResult = null;
      let driveError = null;

      if (!preUploadedDriveUrl && isGoogleDriveConfigured() && imgCheck) {
        try {
          driveResult = await uploadStudentPhotoToDrive({
            photoData: imgCheck.dataUrl,
            studentName: student.full_name,
            enrollmentId: student.enrollment_id,
            studentClass: student.student_class
          });
          console.log(`[Google Drive] Photo uploaded for ${student.enrollment_id} (${driveResult.fileName}) -> File ID: ${driveResult.fileId || 'N/A'}`);
        } catch (err) {
          console.error(`[Google Drive] Upload failed for ${student.enrollment_id}:`, err.message);
          driveError = err.message;
        }
      }

      // Save student photo in database (Lean storage: uses Drive URL when available to preserve database quota)
      const drivePhotoUrl = preUploadedDriveUrl || (driveResult ? (driveResult.webViewLink || driveResult.fileUrl) : null);
      if (!drivePhotoUrl && imgCheck && imgCheck.dataUrl.length > 350_000) {
        return send(res, 400, { error: "Photo exceeds inline database fallback size while Google Drive is unavailable. Please upload a smaller cropped photo (<250 KB)." });
      }
      const photoToSave = drivePhotoUrl
        ? drivePhotoUrl
        : (imgCheck ? imgCheck.dataUrl : "");
      const cleanId = String(student.enrollment_id).trim().toUpperCase();
      const altId = cleanId.startsWith("OAV-") ? cleanId.replace(/^OAV-/, "") : `OAV-${cleanId}`;
      db.prepare("UPDATE students SET photo = ?, drive_photo_url = COALESCE(?, drive_photo_url) WHERE UPPER(TRIM(enrollment_id)) = ? OR UPPER(TRIM(enrollment_id)) = ?")
        .run(photoToSave, drivePhotoUrl, cleanId, altId);

      return send(res, 200, {
        success: true,
        photo: photoToSave,
        driveUploaded: Boolean(driveResult || preUploadedDriveUrl),
        driveFileUrl: drivePhotoUrl,
        driveFileName: driveResult ? driveResult.fileName : null,
        driveConfigured: isGoogleDriveConfigured(),
        driveError: driveError
      });
    }

    // --- Student Parent Contact Save ---
    if (req.method === "POST" && url.pathname === "/api/student/parent-contact") {
      if (!allow(req, "parent_contact", 20)) return send(res, 429, { error: "Too many requests. Please wait a minute." });
      const student = studentSession(req);
      if (!student) return send(res, 401, { error: "Please log in to save Parent/Guardian mobile number." });
      if (student.status !== "active" && student.status !== "verified") {
        return send(res, 403, { error: "Account verification is required before updating parent contact." });
      }

      const body = await readBody(req);
      const rawParent = String(body.parentMobile ?? body.parent_mobile ?? "").trim();
      const clearRequested = body.clear === true || rawParent === "";
      const parentName = clean(body.parentName || body.parent_name, 120);
      const registeredMobile = normalizeIndianMobile(student.mobile);

      let parentMobile = null;
      if (!clearRequested) {
        parentMobile = normalizeIndianMobile(rawParent);
        if (!parentMobile) {
          return send(res, 400, { error: "Please enter a valid 10-digit Indian Parent/Guardian mobile number (starting with 6-9), or leave empty to clear." });
        }
        if (registeredMobile && parentMobile === registeredMobile) {
          return send(res, 400, { error: "Parent/Guardian mobile number must be different from your own registered mobile number." });
        }
      }

      if (clearRequested) {
        db.prepare("UPDATE students SET parent_mobile = NULL, parent_name = NULL WHERE enrollment_id = ?")
          .run(student.enrollment_id);
      } else if (parentName) {
        db.prepare("UPDATE students SET parent_mobile = ?, parent_name = ? WHERE enrollment_id = ?")
          .run(parentMobile, parentName, student.enrollment_id);
      } else {
        db.prepare("UPDATE students SET parent_mobile = ? WHERE enrollment_id = ?")
          .run(parentMobile, student.enrollment_id);
      }

      const updatedStudent = getStudent(student.enrollment_id);
      return send(res, 200, {
        success: true,
        cleared: clearRequested,
        parent_mobile: parentMobile,
        parent_name: clearRequested ? null : (updatedStudent ? updatedStudent.parent_name : parentName),
        student: updatedStudent
      });
    }

    // --- Student heartbeat ---
    if (req.method === "POST" && url.pathname === "/api/student/heartbeat") {
      const student = studentSession(req);
      if (!student) {
        clearStudentSession(req, res);
        return send(res, 401, { authenticated: false, error: "Session expired or ended." });
      }
      if (student.status !== "active" && student.status !== "verified") {
        clearStudentSession(req, res);
        return send(res, 403, { authenticated: false, error: "Account is not active." });
      }
      const token = cookieValue(req, "oav_session");
      const nextIso = new Date(Date.now() + SINGLE_SESSION_IDLE_MS).toISOString();
      if (token) {
        db.prepare("UPDATE students SET active_session_expires_at = ? WHERE enrollment_id = ? AND active_session_nonce = ?")
          .run(nextIso, student.enrollment_id, token);
      }
      return send(res, 200, { success: true, active: true });
    }

    // --- Student logout ---
    if (req.method === "POST" && url.pathname === "/api/student/logout") {
      const token = cookieValue(req, "oav_session");
      if (token) {
        db.prepare("UPDATE students SET active_session_nonce = NULL, active_session_expires_at = NULL WHERE active_session_nonce = ?").run(token);
      }
      clearStudentSession(req, res);
      return send(res, 200, { success: true });
    }

    // --- Public Announcements ---
    if (req.method === "GET" && url.pathname === "/api/announcements") {
      const announcements = db.prepare("SELECT id, title, message, type, created_at FROM announcements WHERE is_active = 1 ORDER BY id DESC LIMIT 10").all();
      return send(res, 200, { announcements });
    }

    // --- Admin API endpoints ---
    if (url.pathname.startsWith("/api/admin/")) {
      if (req.method === "GET" && url.pathname === "/api/admin/session") {
        return send(res, 200, { authenticated: isAdmin(req) });
      }
      if (req.method === "POST" && url.pathname === "/api/admin/login") {
        if (!allow(req, "admin_login", 10)) return send(res, 429, { error: "Too many login attempts. Please wait a minute." });
        if (!ADMIN_TOKEN) return send(res, 503, { error: "ADMIN_TOKEN is not configured on this server." });
        const body = await readBody(req);
        const supplied = String(body.token || body.password || "").trim();
        if (!supplied || !safeCompareToken(supplied, ADMIN_TOKEN)) {
          return send(res, 401, { error: "Invalid administrator password." });
        }
        const exp = Math.floor(Date.now() / 1000) + ADMIN_SESSION_TTL_SEC;
        res.setHeader("Set-Cookie", makeAdminCookie(req, exp));
        return send(res, 200, { success: true, authenticated: true });
      }
      if (req.method === "POST" && url.pathname === "/api/admin/logout") {
        res.setHeader("Set-Cookie", clearAdminCookie(req));
        return send(res, 200, { success: true });
      }

      if (!isAdmin(req)) return send(res, 401, { error: "Administrator authentication required." });

      // Admin Overview Stats
      if (req.method === "GET" && url.pathname === "/api/admin/overview") {
        const count = status => db.prepare("SELECT COUNT(*) AS count FROM students WHERE status = ?").get(status).count;
        const totalRevenue = db.prepare("SELECT COALESCE(SUM(amount), 0) AS total FROM payments WHERE status = 'verified'").get().total;

        // Distribution by class
        const classDist = db.prepare("SELECT student_class, COUNT(*) as count FROM students GROUP BY student_class").all();

        return send(res, 200, {
          totalStudents: db.prepare("SELECT COUNT(*) AS count FROM students").get().count,
          activeStudents: count("active"),
          paymentReview: count("payment_review"),
          pendingPayments: db.prepare("SELECT COUNT(*) AS count FROM payments WHERE status = 'pending_verification'").get().count,
          totalRevenue,
          classDistribution: classDist
        });
      }

      // Admin Payments List
      if (req.method === "GET" && url.pathname === "/api/admin/payments") {
        const payments = db.prepare(`
          SELECT p.id, p.amount, p.transaction_id, p.payment_screenshot, p.drive_file_url, p.payment_date, p.payment_method, p.status,
                 s.enrollment_id, s.full_name, s.student_class, s.mobile, s.city, s.photo, s.drive_photo_url
          FROM payments p
          JOIN students s ON s.enrollment_id = p.enrollment_id
          ORDER BY p.id DESC
        `).all();
        return send(res, 200, { payments });
      }

      // Admin Students List
      if (req.method === "GET" && url.pathname === "/api/admin/students") {
        const query = clean(url.searchParams.get("q"), 80);
        const classFilter = clean(url.searchParams.get("class"), 10);
        const statusFilter = clean(url.searchParams.get("status"), 20);

        let sql = `SELECT id, enrollment_id, full_name, mobile, parent_mobile, parent_name, email, student_class, school_type, city, school, photo, drive_photo_url, status, active_session_nonce, active_session_expires_at, created_at FROM students WHERE 1=1`;
        const params = [];

        if (query) {
          sql += ` AND (full_name LIKE ? OR enrollment_id LIKE ? OR mobile LIKE ? OR city LIKE ?)`;
          const p = `%${query}%`;
          params.push(p, p, p, p);
        }
        if (classFilter) {
          sql += ` AND student_class = ?`;
          params.push(classFilter);
        }
        if (statusFilter) {
          sql += ` AND status = ?`;
          params.push(statusFilter);
        }

        sql += ` ORDER BY created_at DESC LIMIT 300`;
        const students = db.prepare(sql).all(...params).map(s => {
          const expMs = s.active_session_expires_at ? Date.parse(s.active_session_expires_at) : 0;
          const sessionActive = Boolean(s.active_session_nonce && Number.isFinite(expMs) && expMs > Date.now());
          const { active_session_nonce, ...safeStudent } = s;
          return {
            ...safeStudent,
            session_active: sessionActive,
            session_expires_at: s.active_session_expires_at || null,
            roll_no: computeServerRollNo(s.id)
          };
        });
        return send(res, 200, { students });
      }

      // Admin Verify Payment
      const matchVerify = url.pathname.match(/^\/api\/admin\/payments\/(\d+)\/verify$/);
      if (req.method === "POST" && matchVerify) {
        const paymentId = Number(matchVerify[1]);
        const payment = db.prepare("SELECT enrollment_id, status FROM payments WHERE id = ?").get(paymentId);
        if (!payment) return send(res, 404, { error: "Payment record not found." });
        if (String(payment.status || "").toLowerCase() !== "pending_verification") {
          return send(res, 409, { error: `Payment #${paymentId} is already ${payment.status}.` });
        }
        db.exec("BEGIN");
        try {
          const pUpd = db.prepare("UPDATE payments SET status = 'verified', verified_at = CURRENT_TIMESTAMP WHERE id = ? AND status = 'pending_verification'").run(paymentId);
          if (!pUpd || pUpd.changes === 0) {
            db.exec("ROLLBACK");
            return send(res, 409, { error: `Payment #${paymentId} was already processed.` });
          }
          db.prepare("UPDATE students SET status = 'active' WHERE enrollment_id = ?").run(payment.enrollment_id);
          db.exec("COMMIT");
        } catch (txErr) {
          db.exec("ROLLBACK");
          throw txErr;
        }
        const st = db.prepare("SELECT full_name, email, student_class FROM students WHERE enrollment_id = ?").get(payment.enrollment_id);
        const mailRes = st
          ? await sendStudentStatusEmail({ to: st.email, studentName: st.full_name, enrollmentId: payment.enrollment_id, studentClass: st.student_class, status: "active" })
          : { sent: false, error: "Student record not found" };
        return send(res, 200, { success: true, studentNotified: mailRes.sent, emailSent: mailRes.sent, emailError: mailRes.error || null });
      }

      // Admin Reject Payment
      const matchReject = url.pathname.match(/^\/api\/admin\/payments\/(\d+)\/reject$/);
      if (req.method === "POST" && matchReject) {
        const paymentId = Number(matchReject[1]);
        const payment = db.prepare("SELECT enrollment_id, status FROM payments WHERE id = ?").get(paymentId);
        if (!payment) return send(res, 404, { error: "Payment record not found." });
        if (String(payment.status || "").toLowerCase() !== "pending_verification") {
          return send(res, 409, { error: `Payment #${paymentId} is already ${payment.status}.` });
        }
        db.exec("BEGIN");
        try {
          db.prepare("UPDATE payments SET status = 'rejected' WHERE id = ?").run(paymentId);
          db.prepare("UPDATE students SET status = 'rejected', active_session_nonce = NULL, active_session_expires_at = NULL WHERE enrollment_id = ?").run(payment.enrollment_id);
          db.exec("COMMIT");
        } catch (txErr) {
          db.exec("ROLLBACK");
          throw txErr;
        }
        const st = db.prepare("SELECT full_name, email, student_class FROM students WHERE enrollment_id = ?").get(payment.enrollment_id);
        const mailRes = st
          ? await sendStudentStatusEmail({ to: st.email, studentName: st.full_name, enrollmentId: payment.enrollment_id, studentClass: st.student_class, status: "rejected" })
          : { sent: false, error: "Student record not found" };
        return send(res, 200, { success: true, studentNotified: mailRes.sent, emailSent: mailRes.sent, emailError: mailRes.error || null });
      }


      // Admin Google Drive Configuration & Status
      if (req.method === "GET" && url.pathname === "/api/admin/drive-config") {
        const webhookUrl = process.env.GOOGLE_DRIVE_WEBHOOK_URL || localSetting("GOOGLE_DRIVE_WEBHOOK_URL") || "";
        const hasSecret = Boolean(getSecretKey());
        const isConfigured = isGoogleDriveConfigured();
        return send(res, 200, {
          configured: isConfigured,
          webhookConfigured: Boolean(webhookUrl),
          secretConfigured: hasSecret,
          webhookUrl: webhookUrl ? `${webhookUrl.slice(0, 35)}...${webhookUrl.slice(-8)}` : "",
          securityMode: "Enforced (Server Env Secret Key + Magic Bytes + 5MB Limit)",
          method: webhookUrl ? "Google Apps Script Webhook" : (isConfigured ? "Service Account API" : "None")
        });
      }

      if (req.method === "POST" && url.pathname === "/api/admin/drive-config") {
        const body = await readBody(req);
        const webhookUrl = clean(body.webhookUrl, 300).replace(/[\r\n\0]/g, "");
        const secretKey = clean(body.secretKey, 100).replace(/[\r\n\0]/g, "");
        if (!webhookUrl || !/^https:\/\/script\.google(usercontent)?\.com\//i.test(webhookUrl)) {
          return send(res, 400, { error: "Please enter a valid Google Apps Script Web App URL (starting with https://script.google.com/)." });
        }

        // Update .env file safely
        const configPath = path.join(BACKEND_ROOT, ".env");
        if (fs.existsSync(configPath)) {
          let envContent = fs.readFileSync(configPath, "utf8");
          if (/^GOOGLE_DRIVE_WEBHOOK_URL=/m.test(envContent)) {
            envContent = envContent.replace(/^GOOGLE_DRIVE_WEBHOOK_URL=.*/m, () => `GOOGLE_DRIVE_WEBHOOK_URL=${webhookUrl}`);
          } else {
            envContent += `\nGOOGLE_DRIVE_WEBHOOK_URL=${webhookUrl}\n`;
          }
          if (secretKey) {
            if (/^OAV_DRIVE_SECRET_KEY=/m.test(envContent)) {
              envContent = envContent.replace(/^OAV_DRIVE_SECRET_KEY=.*/m, () => `OAV_DRIVE_SECRET_KEY=${secretKey}`);
            } else {
              envContent += `\nOAV_DRIVE_SECRET_KEY=${secretKey}\n`;
            }
            process.env.OAV_DRIVE_SECRET_KEY = secretKey;
          }
          fs.writeFileSync(configPath, envContent, "utf8");
        }
        process.env.GOOGLE_DRIVE_WEBHOOK_URL = webhookUrl;

        return send(res, 200, {
          success: true,
          configured: true,
          secretConfigured: Boolean(secretKey || getSecretKey()),
          message: "Google Drive Webhook URL saved successfully in local .env."
        });
      }

      // Admin Update Student Status
      const matchStatus = url.pathname.match(/^\/api\/admin\/students\/([A-Za-z0-9_-]+)\/status$/);
      if (req.method === "POST" && matchStatus) {
        const enrollmentId = matchStatus[1];
        const body = await readBody(req);
        const newStatus = clean(body.status, 20);
        if (!['active', 'pending_payment', 'payment_review', 'suspended', 'rejected'].includes(newStatus)) {
          return send(res, 400, { error: "Invalid status value." });
        }
        const upd = (newStatus !== 'active' && newStatus !== 'verified')
          ? db.prepare("UPDATE students SET status = ?, active_session_nonce = NULL, active_session_expires_at = NULL WHERE UPPER(TRIM(enrollment_id)) = UPPER(TRIM(?))").run(newStatus, enrollmentId)
          : db.prepare("UPDATE students SET status = ? WHERE UPPER(TRIM(enrollment_id)) = UPPER(TRIM(?))").run(newStatus, enrollmentId);
        if (!upd || upd.changes === 0) return send(res, 404, { error: "Student not found." });
        return send(res, 200, { success: true });
      }

      // Admin Force Reset Active Student Login Session Lock
      const matchResetSession = url.pathname.match(/^\/api\/admin\/students\/([A-Za-z0-9_-]+)\/reset-session$/);
      if (req.method === "POST" && matchResetSession) {
        const enrollmentId = matchResetSession[1];
        const upd = db.prepare("UPDATE students SET active_session_nonce = NULL, active_session_expires_at = NULL WHERE UPPER(TRIM(enrollment_id)) = UPPER(TRIM(?))").run(enrollmentId);
        if (!upd || upd.changes === 0) return send(res, 404, { error: "Student not found." });
        return send(res, 200, { success: true, message: "Student session lock cleared." });
      }

      // Admin Delete Student Permanently
      const matchDeleteStudent = url.pathname.match(/^\/api\/admin\/students\/([A-Za-z0-9_-]+)$/);
      if (req.method === "DELETE" && matchDeleteStudent) {
        const target = matchDeleteStudent[1];
        const found = /^\d+$/.test(target)
          ? db.prepare("SELECT enrollment_id FROM students WHERE id = ?").get(Number(target))
          : db.prepare("SELECT enrollment_id FROM students WHERE UPPER(TRIM(enrollment_id)) = UPPER(TRIM(?))").get(target);
        if (!found) return send(res, 404, { error: "Student not found." });
        const canonicalId = found.enrollment_id;
        db.exec("BEGIN");
        try {
          db.prepare("DELETE FROM class_alert_logs WHERE enrollment_id = ?").run(canonicalId);
          db.prepare("DELETE FROM lesson_progress WHERE enrollment_id = ?").run(canonicalId);
          db.prepare("DELETE FROM quiz_results WHERE enrollment_id = ?").run(canonicalId);
          db.prepare("DELETE FROM payments WHERE enrollment_id = ?").run(canonicalId);
          db.prepare("DELETE FROM students WHERE enrollment_id = ?").run(canonicalId);
          db.exec("COMMIT");
        } catch (txErr) {
          db.exec("ROLLBACK");
          throw txErr;
        }
        return send(res, 200, { success: true, message: `Student ${canonicalId} permanently removed.` });
      }

      // Admin Attendance & Class Alerts Endpoints
      if (req.method === "GET" && url.pathname === "/api/admin/alerts") {
        const rawHours = url.searchParams.get("hours");
        const parsedH = rawHours !== null && rawHours !== "" ? Number(rawHours) : 24;
        const hours = Number.isFinite(parsedH) ? Math.max(0, Math.min(720, parsedH)) : 24;
        const summary = await runLocalIncompleteClassCheck({ dryRun: true, minAgeHours: hours });
        return send(res, 200, summary);
      }

      if (req.method === "POST" && url.pathname === "/api/admin/alerts/run") {
        const body = await readBody(req);
        const hasAge = body.minAgeHours !== undefined && body.minAgeHours !== null && String(body.minAgeHours).trim() !== "";
        const parsedAge = hasAge ? Number(body.minAgeHours) : 24;
        const minAgeHours = Number.isFinite(parsedAge) ? Math.max(0, Math.min(720, parsedAge)) : 24;
        const summary = await runLocalIncompleteClassCheck({ dryRun: false, minAgeHours });
        return send(res, 200, { success: true, ...summary });
      }

      if (req.method === "POST" && url.pathname === "/api/admin/alerts/test") {
        const body = await readBody(req);
        const enrollmentId = clean(body.enrollmentId || body.enrollment_id, 50);
        const lessonId = Number(body.lessonId || body.lesson_id);
        const alertType = body.alertType === "incomplete" ? "incomplete" : "not_viewed";
        const student = getStudent(enrollmentId);
        if (!student) return send(res, 404, { error: "Student not found." });
        if (!normalizeIndianMobile(student.parent_mobile)) {
          return send(res, 400, { error: "This student has not added a Parent/Guardian mobile number yet." });
        }
        const lesson = lessonId
          ? (db.prepare("SELECT * FROM lessons WHERE id = ?").get(lessonId) || { id: lessonId, title: body.lessonTitle || "Pending Class Reminder", subject: body.subject || "Academic Class" })
          : { id: 0, title: body.lessonTitle || "Pending Class Reminder", subject: body.subject || "Academic Class" };
        const dispatch = await dispatchStudentAndParentAlert({
          student,
          lesson,
          alertType,
          sendEmailBackup: sendIncompleteClassEmailBackup
        });
        if (lesson.id) {
          db.prepare(`
            INSERT OR REPLACE INTO class_alert_logs
            (enrollment_id, lesson_id, student_mobile, parent_mobile, alert_type, channel, delivery_status, provider_summary)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          `).run(student.enrollment_id, lesson.id, dispatch.studentMobile, dispatch.parentMobile, alertType, dispatch.channel, dispatch.deliveryStatus, dispatch.summary);
        }
        return send(res, 200, { success: true, ...dispatch });
      }

      if (req.method === "GET" && url.pathname === "/api/admin/messaging-config") {
        return send(res, 200, getProviderStatus({ ...process.env, SMTP_USER, SMTP_PASS }));
      }

      // Admin Get All Lessons (with optional class filter)
      if (req.method === "GET" && url.pathname === "/api/admin/lessons") {
        const classFilter = clean(url.searchParams.get("class"), 10);
        let sql = "SELECT id, course_id, student_class, subject, title, video_url, duration_minutes, lesson_type, description, position FROM lessons";
        const params = [];
        if (classFilter) {
          sql += " WHERE student_class = ?";
          params.push(classFilter);
        }
        sql += " ORDER BY student_class ASC, position ASC, id DESC";
        const lessons = db.prepare(sql).all(...params);
        return send(res, 200, { lessons });
      }

      // Admin Add New Lesson / Video Link / Live Stream
      if (req.method === "POST" && url.pathname === "/api/admin/lessons") {
        const body = await readBody(req);
        const studentClass = normalizeGradeServer(body.studentClass || body.student_class);
        const subject = clean(body.subject, 60);
        const title = clean(body.title, 200);
        const rawVideoUrl = clean(body.videoUrl || body.video_url, 500);
        const lessonType = clean(body.lessonType || body.lesson_type, 20) === 'live' ? 'live' : 'video';
        const duration = Math.min(360, Math.max(1, Math.trunc(Number(body.durationMinutes || body.duration_minutes) || 20)));
        const description = clean(body.description, 1000);

        const videoUrl = formatVideoUrl(rawVideoUrl);
        if (!studentClass || !subject || !title || !videoUrl) {
          return send(res, 400, { error: "Valid Class (VI-X), Subject, Title, and http(s) Video/Live URL are required." });
        }

        // Find or fallback course
        const course = db.prepare("SELECT id FROM courses WHERE student_class = ? AND subject = ? LIMIT 1").get(studentClass, subject);
        const courseId = course ? course.id : 1;

        // Position
        const maxPos = db.prepare("SELECT COALESCE(MAX(position), 0) AS maxPos FROM lessons WHERE student_class = ?").get(studentClass).maxPos;

        const result = db.prepare(`
          INSERT INTO lessons (course_id, student_class, subject, title, video_url, duration_minutes, description, position, lesson_type)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(courseId, studentClass, subject, title, videoUrl, duration, description, maxPos + 1, lessonType);

        return send(res, 201, { success: true, lessonId: Number(result.lastInsertRowid), videoUrl, lessonType });
      }

      // Admin Delete Lesson
      const matchDeleteLesson = url.pathname.match(/^\/api\/admin\/lessons\/(\d+)$/);
      if (req.method === "DELETE" && matchDeleteLesson) {
        const lessonId = Number(matchDeleteLesson[1]);
        db.exec("BEGIN");
        try {
          db.prepare("DELETE FROM class_alert_logs WHERE lesson_id = ?").run(lessonId);
          db.prepare("DELETE FROM lesson_progress WHERE lesson_id = ?").run(lessonId);
          const delRes = db.prepare("DELETE FROM lessons WHERE id = ?").run(lessonId);
          db.exec("COMMIT");
          if (!delRes || delRes.changes === 0) return send(res, 404, { error: "Lesson not found." });
        } catch (txErr) {
          db.exec("ROLLBACK");
          throw txErr;
        }
        return send(res, 200, { success: true });
      }

      // Admin Get All Study Notes
      if (req.method === "GET" && url.pathname === "/api/admin/notes") {
        const classFilter = clean(url.searchParams.get("class"), 10);
        let sql = "SELECT id, student_class, subject, title, file_url, content, created_at FROM study_notes";
        const params = [];
        if (classFilter) {
          sql += " WHERE student_class = ?";
          params.push(classFilter);
        }
        sql += " ORDER BY student_class ASC, id DESC";
        const notes = db.prepare(sql).all(...params);
        return send(res, 200, { notes });
      }

      // Admin Add New Study Note
      if (req.method === "POST" && url.pathname === "/api/admin/notes") {
        const body = await readBody(req);
        const studentClass = normalizeGradeServer(body.studentClass || body.student_class);
        const subject = clean(body.subject, 60);
        const title = clean(body.title, 200);
        const rawFileUrl = clean(body.fileUrl || body.file_url, 500);
        const fileUrl = rawFileUrl ? safeExternalUrlServer(rawFileUrl) : "";
        const content = clean(body.content, 5000);

        if (!studentClass || !subject || !title) {
          return send(res, 400, { error: "Valid Class (VI-X), Subject, and Note Title are required." });
        }
        if (rawFileUrl && !fileUrl) {
          return send(res, 400, { error: "Study note file link must be a valid http(s) URL." });
        }

        const result = db.prepare(`
          INSERT INTO study_notes (student_class, subject, title, file_url, content)
          VALUES (?, ?, ?, ?, ?)
        `).run(studentClass, subject, title, fileUrl, content);

        return send(res, 201, { success: true, noteId: Number(result.lastInsertRowid) });
      }

      // Admin Delete Study Note
      const matchDeleteNote = url.pathname.match(/^\/api\/admin\/notes\/(\d+)$/);
      if (req.method === "DELETE" && matchDeleteNote) {
        const noteId = Number(matchDeleteNote[1]);
        db.prepare("DELETE FROM study_notes WHERE id = ?").run(noteId);
        return send(res, 200, { success: true });
      }


      // Admin Announcements Management
      if (req.method === "GET" && url.pathname === "/api/admin/announcements") {
        const announcements = db.prepare("SELECT id, title, message, type, is_active, created_at FROM announcements ORDER BY id DESC").all();
        return send(res, 200, { announcements });
      }

      // Admin Create Announcement
      if (req.method === "POST" && url.pathname === "/api/admin/announcements") {
        const body = await readBody(req);
        const title = clean(body.title, 180);
        const message = clean(body.message, 1000);
        const type = ['general', 'urgent', 'exam', 'holiday', 'live'].includes(body.type) ? body.type : 'general';
        if (!title || !message) return send(res, 400, { error: "Title and message are required." });
        db.prepare("INSERT INTO announcements (title, message, type, is_active) VALUES (?, ?, ?, 1)").run(title, message, type);
        return send(res, 201, { success: true });
      }

      const matchDeleteAnnouncement = url.pathname.match(/^\/api\/admin\/announcements\/(\d+)$/);
      if (req.method === "DELETE" && matchDeleteAnnouncement) {
        const delRes = db.prepare("DELETE FROM announcements WHERE id = ?").run(Number(matchDeleteAnnouncement[1]));
        if (!delRes || delRes.changes === 0) return send(res, 404, { error: "Announcement not found." });
        return send(res, 200, { success: true });
      }

      // Admin CSV Export Endpoint
      if (req.method === "GET" && url.pathname === "/api/admin/export") {
        const rows = db.prepare(`
          SELECT s.enrollment_id, s.full_name, s.mobile, s.parent_mobile, s.email, s.student_class, s.school_type, s.city, s.school, s.status, s.created_at,
                 p.transaction_id, p.amount, p.payment_date, p.payment_method, p.status as payment_status
          FROM students s
          LEFT JOIN payments p ON p.enrollment_id = s.enrollment_id
          ORDER BY s.created_at DESC
        `).all();

        const headers = ["Enrollment ID", "Full Name", "Mobile", "Parent Mobile", "Email", "Class", "School Board", "City/District", "School Name", "Student Status", "Registration Date", "Transaction ID", "Fee Amount", "Payment Date", "Payment Method", "Payment Status"];
        const csvLines = [headers.join(",")];
        for (const r of rows) {
          const esc = val => `"${String(val ?? "").replace(/"/g, '""')}"`;
          csvLines.push([
            esc(r.enrollment_id),
            esc(r.full_name),
            esc(r.mobile),
            esc(r.parent_mobile || ""),
            esc(r.email),
            esc(`Class ${r.student_class || ""}`),
            esc(r.school_type || "Normal"),
            esc(r.city),
            esc(r.school),
            esc(r.status),
            esc(r.created_at),
            esc(r.transaction_id || "None"),
            esc(r.amount || 500),
            esc(r.payment_date || ""),
            esc(r.payment_method || ""),
            esc(r.payment_status || "")
          ].join(","));
        }

        const csvData = "\uFEFF" + csvLines.join("\r\n");
        res.writeHead(200, {
          "Content-Type": "text/csv; charset=utf-8",
          "Content-Disposition": 'attachment; filename="OAV_Mantra_Records.csv"'
        });
        return res.end(csvData);
      }


      return send(res, 404, { error: "Admin API route not found." });
    }

    // --- Student Enrollment ---
    if (req.method === "POST" && url.pathname === "/api/enroll") {
      const body = await readBody(req);
      const record = {
        enrollmentId: clean(body.enrollmentId, 35),
        name: clean(body.name || body.fullName, 80),
        mobile: normalizeIndianMobile(body.mobile),
        email: clean(body.email, 120).toLowerCase(),
        studentClass: clean(body.class || body.studentClass, 4).toUpperCase(),
        city: clean(body.city, 60),
        school: clean(body.school, 120),
        schoolType: clean(body.schoolType, 20) || "Normal"
      };

      if (!validId(record.enrollmentId) ||
        !/^[A-Za-z .'-]{2,80}$/.test(record.name) ||
        !/^[6-9]\d{9}$/.test(record.mobile) ||
        !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(record.email) ||
        /\.(con|cmo|ocm|cim)$/i.test(record.email) ||
        !/^(VI|VII|VIII|IX|X)$/i.test(record.studentClass) ||
        !record.city) {
        return send(res, 400, { error: "Please provide valid student enrollment details." });
      }

      // Multiple students (siblings, etc.) may register with the same mobile or email.
      // Only reuse an unsubmitted pending_payment row if exact same name, class, and mobile match.
      const existing = db.prepare(`
        SELECT enrollment_id, status FROM students
        WHERE mobile = ? AND student_class = ? AND status = 'pending_payment' AND LOWER(TRIM(full_name)) = LOWER(TRIM(?))
      `).get(record.mobile, record.studentClass, record.name);
      if (existing) {
        db.prepare(`
          UPDATE students SET full_name = ?, email = ?, student_class = ?, school_type = ?, city = ?, school = ?
          WHERE enrollment_id = ?
        `).run(record.name, record.email, record.studentClass, record.schoolType, record.city, record.school || null, existing.enrollment_id);

        sendAdminNotificationEmail({
          eventType: "student_enrollment",
          student: { ...record, enrollmentId: existing.enrollment_id },
          req
        }).catch(err => console.warn("[Email Notification] Enrollment alert error:", err.message));
        sendStudentEnrollmentEmailServer({
          to: record.email,
          studentName: record.name,
          enrollmentId: existing.enrollment_id,
          studentClass: record.studentClass,
          mobile: record.mobile
        }).catch(() => {});

        return send(res, 200, { success: true, enrollmentId: existing.enrollment_id, updated: true });
      }

      db.prepare(`
        INSERT INTO students (enrollment_id, full_name, mobile, email, student_class, school_type, city, school)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        record.enrollmentId,
        record.name,
        record.mobile,
        record.email,
        record.studentClass,
        record.schoolType || "Normal",
        record.city,
        record.school || null
      );

      sendAdminNotificationEmail({
        eventType: "student_enrollment",
        student: record,
        req
      }).catch(err => console.warn("[Email Notification] Enrollment alert error:", err.message));
      sendStudentEnrollmentEmailServer({
        to: record.email,
        studentName: record.name,
        enrollmentId: record.enrollmentId,
        studentClass: record.studentClass,
        mobile: record.mobile
      }).catch(() => {});

      return send(res, 201, { success: true, enrollmentId: record.enrollmentId });
    }

    // --- Admin Notification Dispatch Endpoint (Admin Only) ---
    if (req.method === "POST" && url.pathname === "/api/notify-admin") {
      if (!allow(req, "notify_admin", 10)) return send(res, 429, { error: "Rate limit exceeded." });
      if (!isAdmin(req)) {
        return send(res, 403, { error: "Direct admin alerts require administrator authentication. Portal alerts trigger automatically server-side." });
      }
      const body = await readBody(req);
      if (body && (body.student || body.payment)) {
        sendAdminNotificationEmail({
          eventType: body.event || "admin_alert",
          student: body.student,
          payment: body.payment,
          req
        }).catch(err => console.warn("[Email Notification] Notify-admin route error:", err.message));
        return send(res, 200, { success: true, message: "Admin alert queued successfully." });
      }
      return send(res, 400, { error: "Missing student or payment data for notification." });
    }

    // --- Payment Submission ---
    if (req.method === "POST" && url.pathname === "/api/payments") {
      if (!allow(req, "payments", 20)) return send(res, 429, { error: "Too many payment attempts. Please wait a minute." });
      const body = await readBody(req, 6_000_000); // Allow larger payload for screenshot
      const rawEnrollment = clean(body.enrollmentId, 40);
      const tx = clean(body.transactionId, 80);
      const paymentDate = clean(body.paymentDate, 10);
      const method = clean(body.paymentMethod, 15);
      const rawScreenshot = typeof body.paymentScreenshot === "string" && body.paymentScreenshot.startsWith("data:image/")
        ? body.paymentScreenshot
        : "";

      const student = getStudent(rawEnrollment);
      if (!student) return send(res, 404, { error: "Enrollment record not found. Please verify your Enrollment ID or enroll on the homepage." });
      if (student.status === "active" || student.status === "verified") {
        return send(res, 409, { error: "This student account is already active and verified." });
      }
      if (student.status === "payment_review" || student.status === "pending_verification") {
        return send(res, 409, { error: "Your payment proof is already submitted and awaiting verification." });
      }
      if (student.status === "suspended" || student.status === "rejected") {
        return send(res, 403, { error: "Payment cannot be submitted for a suspended or rejected enrollment." });
      }

      // At least one of transaction ID or payment screenshot is required
      const hasTx = tx && tx.length >= 5;
      let validImg = null;
      if (rawScreenshot) {
        validImg = validateImagePayloadServer(rawScreenshot, 5 * 1024 * 1024);
        if (!validImg.valid) return send(res, 400, { error: validImg.error });
      }
      const hasScreenshot = Boolean(validImg && validImg.dataUrl);

      if (!hasTx && !hasScreenshot) {
        return send(res, 400, { error: "Please provide a Transaction / UTR reference number (at least 5 characters) OR upload a payment screenshot. At least one is required." });
      }

      // Upload full validated screenshot to Google Drive first if configured
      let driveProofResult = null;
      let driveProofError = null;
      if (isGoogleDriveConfigured() && hasScreenshot) {
        try {
          driveProofResult = await uploadPaymentScreenshotToDrive({
            screenshotData: validImg.dataUrl,
            studentName: student.full_name,
            enrollmentId: student.enrollment_id,
            transactionId: hasTx ? tx : "SCREENSHOT_PROOF",
            studentClass: student.student_class,
            amount: 500,
            paymentDate: paymentDate || new Date().toISOString().slice(0, 10)
          });
          console.log(`[Google Drive] Payment proof uploaded for ${student.enrollment_id} (${driveProofResult.fileName}) -> ${driveProofResult.webViewLink || driveProofResult.fileUrl}`);
        } catch (err) {
          console.error(`[Google Drive] Payment proof upload failed for ${student.enrollment_id}:`, err.message);
          driveProofError = err.message;
        }
      } else if (hasScreenshot) {
        console.log(`[Google Drive] Skipped payment proof upload for ${student.enrollment_id}: Google Drive is not configured.`);
      }

      const driveProofUrl = driveProofResult ? (driveProofResult.webViewLink || driveProofResult.fileUrl) : null;
      if (!driveProofUrl && hasScreenshot && validImg.dataUrl.length > 450_000) {
        return send(res, 400, {
          error: "Screenshot exceeds inline database fallback size while Google Drive is unavailable. Please upload a smaller image (<320 KB) or enter your UTR / Transaction ID."
        });
      }
      const screenshotToSave = driveProofUrl || (hasScreenshot ? validImg.dataUrl : null);

      db.prepare(`
        INSERT INTO payments (enrollment_id, amount, transaction_id, payment_screenshot, drive_file_url, payment_date, payment_method)
        VALUES (?, 500, ?, ?, ?, ?, ?)
      `).run(student.enrollment_id, hasTx ? tx : null, screenshotToSave, driveProofUrl, paymentDate || new Date().toISOString().slice(0, 10), method || "quickupi");

      db.prepare("UPDATE students SET status = 'payment_review' WHERE enrollment_id = ?").run(student.enrollment_id);

      // Asynchronously trigger payment claim notification to admin
      sendAdminNotificationEmail({
        eventType: "payment_claim",
        student,
        payment: {
          studentName: student.full_name,
          enrollmentId: student.enrollment_id,
          transactionId: hasTx ? tx : "(Not provided — screenshot attached)",
          paymentDate: paymentDate || new Date().toISOString().slice(0, 10),
          paymentMethod: method || "quickupi",
          hasScreenshot: hasScreenshot,
          driveFileUrl: driveProofUrl
        },
        req
      }).catch(err => console.warn("[Email Notification] Payment claim alert error:", err.message));

      return send(res, 201, {
        success: true,
        status: "pending_verification",
        driveUploaded: Boolean(driveProofResult),
        driveFileUrl: driveProofUrl,
        redirect: `login.html?enrollment=${encodeURIComponent(student.enrollment_id)}&mobile=${encodeURIComponent(student.mobile)}&status=review`
      });
    }

    // --- Student Dashboard Data ---
    if (req.method === "GET" && url.pathname === "/api/dashboard") {
      const student = studentSession(req);
      if (!student) return send(res, 401, { error: "Please log in to view your dashboard." });

      const payments = db.prepare("SELECT amount, transaction_id, payment_date, payment_method, status FROM payments WHERE enrollment_id = ? ORDER BY id DESC").all(student.enrollment_id);

      if (student.status !== "active" && student.status !== "verified") {
        clearStudentSession(req, res);
        return send(res, 200, { authenticated: false, student, courses: [], payments });
      }

      const courses = db.prepare("SELECT id, title, subject, description FROM courses WHERE published = 1 AND student_class = ?").all(student.student_class);

      // Lessons and overall progress
      const totalLessons = db.prepare("SELECT COUNT(*) AS count FROM lessons WHERE student_class = ?").get(student.student_class).count;
      const completedLessons = db.prepare(`
        SELECT COUNT(*) AS count FROM lesson_progress lp
        JOIN lessons l ON l.id = lp.lesson_id
        WHERE lp.enrollment_id = ? AND l.student_class = ? AND (lp.status = 'completed' OR lp.completed_at IS NOT NULL)
      `).get(student.enrollment_id, student.student_class).count;

      const progressPercent = totalLessons > 0 ? Math.round((completedLessons / totalLessons) * 100) : 0;

      return send(res, 200, {
        authenticated: true,
        student,
        courses,
        payments,
        progress: {
          totalLessons,
          completedLessons,
          percentage: progressPercent
        }
      });
    }

    // --- Lessons for Class / Student ---
    if (req.method === "GET" && url.pathname === "/api/lessons") {
      const student = studentSession(req);
      const adminOk = isAdmin(req);
      const activeStudent = student && (student.status === "active" || student.status === "verified");
      if (!activeStudent && !adminOk) {
        return send(res, 401, { error: "Please log in with an active student account to access lessons." });
      }
      const rawClass = url.searchParams.get("class");
      if (rawClass !== null && rawClass.trim() !== "" && !normalizeGradeServer(rawClass)) {
        return send(res, 400, { error: "Invalid class selected (VI to X required)." });
      }
      const requestedClass = normalizeGradeServer(rawClass);
      const studentGrade = student ? normalizeGradeServer(student.student_class) : "";
      if (activeStudent && !adminOk && requestedClass && studentGrade && requestedClass !== studentGrade) {
        return send(res, 403, { error: `Access Denied: Your batch registration grants access only to Class ${studentGrade}.` });
      }
      const studentClass = (adminOk ? requestedClass : studentGrade) || "VI";

      let lessons;
      if (student) {
        lessons = db.prepare(`
          SELECT l.id, l.title, l.subject, l.student_class, l.video_url, l.duration_minutes, l.lesson_type, l.description, l.position,
                 CASE WHEN lp.status = 'completed' OR (lp.status IS NULL AND lp.completed_at IS NOT NULL) THEN 1 ELSE 0 END AS is_completed
          FROM lessons l
          LEFT JOIN lesson_progress lp ON lp.lesson_id = l.id AND lp.enrollment_id = ?
          WHERE l.student_class = ?
          ORDER BY l.position ASC, l.id DESC
        `).all(student.enrollment_id, studentClass);
      } else {
        lessons = db.prepare(`
          SELECT id, title, subject, student_class, video_url, duration_minutes, lesson_type, description, position, 0 AS is_completed
          FROM lessons
          WHERE student_class = ?
          ORDER BY position ASC, id DESC
        `).all(studentClass);
      }

      return send(res, 200, { lessons, studentClass });
    }

    // --- Study Notes for Class / Student ---
    if (req.method === "GET" && url.pathname === "/api/notes") {
      const student = studentSession(req);
      const adminOk = isAdmin(req);
      const activeStudent = student && (student.status === "active" || student.status === "verified");
      if (!activeStudent && !adminOk) {
        return send(res, 401, { error: "Please log in with an active student account to access study notes." });
      }
      const rawClass = url.searchParams.get("class");
      if (rawClass !== null && rawClass.trim() !== "" && !normalizeGradeServer(rawClass)) {
        return send(res, 400, { error: "Invalid class selected (VI to X required)." });
      }
      const requestedClass = normalizeGradeServer(rawClass);
      const studentGrade = student ? normalizeGradeServer(student.student_class) : "";
      if (activeStudent && !adminOk && requestedClass && studentGrade && requestedClass !== studentGrade) {
        return send(res, 403, { error: `Access Denied: Your batch registration grants access only to Class ${studentGrade}.` });
      }
      const studentClass = (adminOk ? requestedClass : studentGrade) || "VI";
      const notes = db.prepare(`
        SELECT id, student_class, subject, title, file_url, content, created_at
        FROM study_notes
        WHERE student_class = ?
        ORDER BY id DESC
      `).all(studentClass);

      return send(res, 200, { notes, studentClass });
    }


    // --- Get Student Progress (GET) ---
    if (req.method === "GET" && url.pathname === "/api/progress") {
      const student = studentSession(req);
      if (!student) return send(res, 401, { error: "Please log in to view your progress." });
      if (student.status !== "active" && student.status !== "verified") {
        clearStudentSession(req, res);
        return send(res, 403, { error: "Active enrollment required." });
      }

      const totalLessons = db.prepare("SELECT COUNT(*) AS count FROM lessons WHERE student_class = ?").get(student.student_class).count;
      const viewedRows = db.prepare(`
        SELECT lp.lesson_id, lp.status, lp.completed_at FROM lesson_progress lp
        JOIN lessons l ON l.id = lp.lesson_id
        WHERE lp.enrollment_id = ? AND l.student_class = ?
      `).all(student.enrollment_id, student.student_class);
      const completedRows = viewedRows.filter(r => r.status === "completed" || (r.status !== "viewed" && r.completed_at));
      const quizRows = db.prepare("SELECT id, subject, score, total, created_at FROM quiz_results WHERE enrollment_id = ? ORDER BY id DESC").all(student.enrollment_id);

      return send(res, 200, {
        completed_lesson_ids: completedRows.map(r => r.lesson_id),
        viewed_lesson_ids: viewedRows.map(r => r.lesson_id),
        quiz_results: quizRows,
        totalLessons,
        completedLessons: completedRows.length,
        percentage: totalLessons > 0 ? Math.round((completedRows.length / totalLessons) * 100) : 0
      });
    }

    // --- Mark Lesson Progress (Viewed / Completed / Removed) ---
    if (req.method === "POST" && url.pathname === "/api/progress") {
      const student = studentSession(req);
      if (!student) return send(res, 401, { error: "Please log in to record your progress." });
      if (student.status !== "active" && student.status !== "verified") {
        return send(res, 403, { error: "Active enrollment required." });
      }

      const body = await readBody(req);
      const lessonId = Number(body.lessonId);
      if (!Number.isInteger(lessonId) || lessonId < 1) {
        return send(res, 400, { error: "Invalid lesson ID provided." });
      }
      const ownedLesson = db.prepare("SELECT id FROM lessons WHERE id = ? AND student_class = ?").get(lessonId, student.student_class);
      if (!ownedLesson) {
        return send(res, 403, { error: "Lesson does not belong to your registered class." });
      }

      if (body.status === "viewed") {
        const existing = db.prepare("SELECT status, completed_at FROM lesson_progress WHERE enrollment_id = ? AND lesson_id = ?")
          .get(student.enrollment_id, lessonId);
        if (!existing || (existing.status !== "completed" && !existing.completed_at)) {
          db.prepare(`
            INSERT INTO lesson_progress (enrollment_id, lesson_id, status, viewed_at, completed_at)
            VALUES (?, ?, 'viewed', CURRENT_TIMESTAMP, NULL)
            ON CONFLICT(enrollment_id, lesson_id) DO UPDATE SET viewed_at = CURRENT_TIMESTAMP
          `).run(student.enrollment_id, lessonId);
        }
      } else if (body.completed === false) {
        db.prepare("DELETE FROM lesson_progress WHERE enrollment_id = ? AND lesson_id = ?").run(student.enrollment_id, lessonId);
      } else {
        db.prepare(`
          INSERT INTO lesson_progress (enrollment_id, lesson_id, status, viewed_at, completed_at)
          VALUES (?, ?, 'completed', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
          ON CONFLICT(enrollment_id, lesson_id) DO UPDATE SET status = 'completed', completed_at = CURRENT_TIMESTAMP
        `).run(student.enrollment_id, lessonId);
      }

      const total = db.prepare("SELECT COUNT(*) AS count FROM lessons WHERE student_class = ?").get(student.student_class).count;
      const completed = db.prepare(`
        SELECT COUNT(*) AS count FROM lesson_progress lp
        JOIN lessons l ON l.id = lp.lesson_id
        WHERE lp.enrollment_id = ? AND l.student_class = ? AND (lp.status = 'completed' OR (lp.status IS NULL AND lp.completed_at IS NOT NULL))
      `).get(student.enrollment_id, student.student_class).count;

      return send(res, 200, {
        success: true,
        completedLessons: completed,
        totalLessons: total,
        percentage: total > 0 ? Math.round((completed / total) * 100) : 100
      });
    }

    // --- Automated Missed/Incomplete Class Alert Cron Trigger ---
    if ((req.method === "GET" || req.method === "POST") && url.pathname === "/api/cron/check-class-alerts") {
      const auth = String(req.headers.authorization || "").replace(/^Bearer\s+/i, "").trim();
      const cronSecret = String(process.env.CRON_SECRET || "").trim();
      const cronAuth = Boolean(cronSecret && auth && safeCompareToken(auth, cronSecret));
      if (!cronAuth && !(req.method === "POST" && isAdmin(req))) {
        return send(res, 401, { error: "Unauthorized cron trigger. Use POST with Admin auth or Bearer CRON_SECRET." });
      }
      const dryRun = url.searchParams.get("dryRun") === "1";
      const rawAge = url.searchParams.get("minAgeHours");
      const parsedAge = rawAge !== null && rawAge !== "" ? Number(rawAge) : 24;
      const minAgeHours = Number.isFinite(parsedAge) ? Math.max(0, Math.min(720, parsedAge)) : 24;
      const summary = await runLocalIncompleteClassCheck({ dryRun, minAgeHours });
      return send(res, 200, { success: true, ...summary });
    }

    // --- Submit Quiz Score ---
    if (req.method === "POST" && url.pathname === "/api/quiz") {
      const student = studentSession(req);
      if (!student || (student.status !== "active" && student.status !== "verified")) {
        return send(res, 401, { error: "Please log in with an active account to submit quiz scores." });
      }
      const body = await readBody(req);
      const studentClass = normalizeGradeServer(student.student_class) || "VI";
      const subject = clean(body.subject, 50) || "General";
      const total = Math.min(100, Math.max(1, Math.trunc(Number(body.total) || 5)));
      const score = Math.min(total, Math.max(0, Math.trunc(Number(body.score) || 0)));

      db.prepare("INSERT INTO quiz_results (enrollment_id, student_class, subject, score, total) VALUES (?, ?, ?, ?, ?)")
        .run(student.enrollment_id, studentClass, subject, score, total);

      return send(res, 200, { success: true, score, total, percentage: Math.round((score / total) * 100) });
    }

    // --- Health Check ---
    if (req.method === "GET" && (url.pathname === "/health" || url.pathname === "/api/health")) {
      return send(res, 200, { status: "ok", time: new Date().toISOString() });
    }

    // --- Static File Serving ---
    if (req.method !== "GET" && req.method !== "HEAD") {
      return send(res, 405, { error: "Method not allowed." });
    }

    let decodedPath;
    try {
      decodedPath = decodeURIComponent((url.pathname === "/" || url.pathname === "/index" || url.pathname === "/Index") ? "/index.html" : url.pathname);
    } catch {
      return send(res, 400, { error: "Malformed URL path encoding." });
    }
    let requested = decodedPath.replace(/^[/\\]+|[/\\]+$/g, "");
    const lowerReq = requested.toLowerCase().replace(/\\/g, "/");
    if (
      lowerReq.split("/").some(seg => seg.startsWith(".")) ||
      lowerReq.startsWith("api/") ||
      lowerReq.startsWith("google-apps-script/") ||
      lowerReq.startsWith("supabase/") ||
      /\.(db|db-shm|db-wal|sql|env|log|bat|md|gs|ts)$/i.test(lowerReq) ||
      lowerReq === "package.json" ||
      lowerReq === "package-lock.json"
    ) {
      return send(res, 403, { error: "Access denied." });
    }

    let filePath = path.resolve(FRONTEND_ROOT, requested);

    // If requested file doesn't exist directly, check with .html or case-insensitively
    if (!fs.existsSync(filePath)) {
      if (fs.existsSync(filePath + ".html")) {
        filePath = filePath + ".html";
        requested = requested + ".html";
      } else {
        try {
          const files = fs.readdirSync(FRONTEND_ROOT);
          const lowerReqName = requested.toLowerCase();
          const match = files.find(f => f.toLowerCase() === lowerReqName || f.toLowerCase() === lowerReqName + ".html");
          if (match) {
            filePath = path.join(FRONTEND_ROOT, match);
            requested = match;
          }
        } catch (e) { }
      }
    }

    if (!filePath.startsWith(FRONTEND_ROOT + path.sep) ||
      !fs.existsSync(filePath) ||
      fs.statSync(filePath).isDirectory()) {
      return send(res, 404, { error: "File not found" });
    }

    const stat = fs.statSync(filePath);
    const fileSize = stat.size;
    const range = req.headers.range;
    const ext = path.extname(filePath).toLowerCase();
    const contentType = mimeTypes[ext] || "application/octet-stream";

    if (range) {
      const parts = range.replace(/bytes=/, "").split("-");
      const start = parseInt(parts[0], 10);
      const end = parts[1] ? parseInt(parts[1], 10) : fileSize - 1;
      if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end >= fileSize || start > end) {
        res.writeHead(416, { "Content-Range": `bytes */${fileSize}` });
        return res.end();
      }
      const chunksize = (end - start) + 1;
      const file = fs.createReadStream(filePath, { start, end });
      res.writeHead(206, {
        "Content-Range": `bytes ${start}-${end}/${fileSize}`,
        "Accept-Ranges": "bytes",
        "Content-Length": chunksize,
        "Content-Type": contentType
      });
      if (req.method === "HEAD") return res.end();
      file.pipe(res);
    } else {
      const cacheHeader = [".html", ".js", ".css"].includes(ext)
        ? "public, max-age=0, must-revalidate"
        : "public, max-age=86400, must-revalidate";
      res.writeHead(200, {
        "Content-Length": fileSize,
        "Accept-Ranges": "bytes",
        "Content-Type": contentType,
        "Cache-Control": cacheHeader
      });
      if (req.method === "HEAD") return res.end();
      fs.createReadStream(filePath).pipe(res);
    }

  } catch (error) {
    if (error && (error.statusCode === 413 || error.statusCode === 400)) {
      return send(res, error.statusCode, { error: error.message });
    }
    if (String(error.message).includes("UNIQUE")) {
      return send(res, 409, { error: "This enrollment or transaction ID is already registered." });
    }
    console.error("Server error:", error.message);
    return send(res, 500, { error: "An unexpected server error occurred. Please try again." });
  }
});

server.on("error", (err) => {
  if (err.code === "EADDRINUSE") {
    console.log(`
============================================================
✅ THE SERVER IS ALREADY RUNNING AND READY!
============================================================
Port ${PORT} is currently active and serving the OAV Mantra platform.


🌐 Open Website:    http://localhost:${PORT}/index.html
🔐 Admin Control:   http://localhost:${PORT}/admin.html (use ADMIN_TOKEN from .env)
📚 Student Portal:  http://localhost:${PORT}/dashboard.html

💡 If you want to restart the server, simply close any other open
   server terminal window, or run "start_server.bat".
============================================================
`);
    process.exit(0);
  } else {
    console.error("Server startup error:", err);
    process.exit(1);
  }
});

server.listen(PORT, () => {
  // Periodic background missed-class notification checker (hourly)
  const alertInterval = setInterval(() => {
    runLocalIncompleteClassCheck({ dryRun: false, minAgeHours: 24 }).catch(err => {
      console.warn("[Background Class Alert Check]:", err.message);
    });
  }, 60 * 60 * 1000);
  if (typeof alertInterval.unref === "function") alertInterval.unref();

  console.log(`
============================================================
🚀 OAV MANTRA ACADEMIC SERVER STARTED SUCCESSFULLY!
============================================================
🌐 Website URL:     http://localhost:${PORT}/index.html
🔐 Admin Panel:     http://localhost:${PORT}/admin.html
🔑 Admin Token:     Set via ADMIN_TOKEN in .env
📚 Database:        database/oav-mantra.db (SQLite Secure)
============================================================
`);
});