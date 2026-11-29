"use strict";

function normalizeIndianMobile(raw) {
  const digits = String(raw || "").replace(/\D/g, "").slice(-10);
  return /^[6-9]\d{9}$/.test(digits) ? digits : "";
}

function getProviderStatus(env = process.env) {
  const fast2sms = Boolean(env.FAST2SMS_API_KEY);
  const twilio = Boolean(env.TWILIO_ACCOUNT_SID && env.TWILIO_AUTH_TOKEN && (env.TWILIO_FROM_NUMBER || env.TWILIO_WHATSAPP_FROM));
  const whatsappCloud = Boolean(env.WHATSAPP_ACCESS_TOKEN && env.WHATSAPP_PHONE_NUMBER_ID);
  const smtpBackup = Boolean(env.SMTP_USER && env.SMTP_PASS);
  const activeChannels = [];
  if (fast2sms) activeChannels.push("Fast2SMS");
  if (twilio) activeChannels.push("Twilio");
  if (whatsappCloud) activeChannels.push("WhatsApp Cloud API");
  if (smtpBackup) activeChannels.push("Email Fallback");
  return { fast2sms, twilio, whatsappCloud, smtpBackup, activeChannels };
}

async function sendViaFast2Sms(phone10, text, env = process.env) {
  const apiKey = env.FAST2SMS_API_KEY;
  if (!apiKey) return { attempted: false };
  try {
    const res = await fetch("https://www.fast2sms.com/dev/bulkV2", {
      method: "POST",
      headers: { authorization: apiKey, "Content-Type": "application/json" },
      body: JSON.stringify({
        route: env.FAST2SMS_ROUTE || "q",
        message: text,
        language: "english",
        flash: 0,
        numbers: phone10
      })
    });
    const data = await res.json().catch(() => ({}));
    return {
      attempted: true,
      channel: "fast2sms",
      ok: Boolean(res.ok && data.return !== false),
      detail: data.message ? String(data.message) : `HTTP ${res.status}`
    };
  } catch (err) {
    return { attempted: true, channel: "fast2sms", ok: false, detail: err.message };
  }
}

async function sendViaTwilio(phone10, text, env = process.env) {
  const sid = env.TWILIO_ACCOUNT_SID;
  const auth = env.TWILIO_AUTH_TOKEN;
  const smsFrom = env.TWILIO_FROM_NUMBER;
  const waFrom = env.TWILIO_WHATSAPP_FROM;
  if (!sid || !auth || (!smsFrom && !waFrom)) return { attempted: false };

  const authHeader = "Basic " + Buffer.from(`${sid}:${auth}`).toString("base64");
  const from = waFrom ? (waFrom.startsWith("whatsapp:") ? waFrom : `whatsapp:${waFrom}`) : smsFrom;
  const to = waFrom ? `whatsapp:+91${phone10}` : `+91${phone10}`;
  try {
    const params = new URLSearchParams({ To: to, From: from, Body: text });
    const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(sid)}/Messages.json`, {
      method: "POST",
      headers: { Authorization: authHeader, "Content-Type": "application/x-www-form-urlencoded" },
      body: params.toString()
    });
    const data = await res.json().catch(() => ({}));
    return {
      attempted: true,
      channel: waFrom ? "twilio_whatsapp" : "twilio_sms",
      ok: res.ok && !data.error_code,
      detail: data.sid || data.message || `HTTP ${res.status}`
    };
  } catch (err) {
    return { attempted: true, channel: "twilio", ok: false, detail: err.message };
  }
}

async function sendViaWhatsAppCloud(phone10, text, student, lesson, env = process.env) {
  const token = env.WHATSAPP_ACCESS_TOKEN;
  const phoneId = env.WHATSAPP_PHONE_NUMBER_ID;
  if (!token || !phoneId) return { attempted: false };

  const templateName = env.WHATSAPP_TEMPLATE_NAME || "";
  const payload = templateName
    ? {
        messaging_product: "whatsapp",
        to: `91${phone10}`,
        type: "template",
        template: {
          name: templateName,
          language: { code: env.WHATSAPP_TEMPLATE_LANG || "en" },
          components: [
            {
              type: "body",
              parameters: [
                { type: "text", text: String(student.full_name || "Student").slice(0, 60) },
                { type: "text", text: `Class ${student.student_class || ""} - ${lesson.title || "Class"}`.slice(0, 80) }
              ]
            }
          ]
        }
      }
    : { messaging_product: "whatsapp", to: `91${phone10}`, type: "text", text: { preview_url: false, body: text } };

  try {
    const res = await fetch(`https://graph.facebook.com/v19.0/${encodeURIComponent(phoneId)}/messages`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    });
    const data = await res.json().catch(() => ({}));
    return {
      attempted: true,
      channel: "whatsapp_cloud",
      ok: Boolean(res.ok && data.messages && data.messages.length),
      detail: data.error ? data.error.message : `HTTP ${res.status}`
    };
  } catch (err) {
    return { attempted: true, channel: "whatsapp_cloud", ok: false, detail: err.message };
  }
}

async function sendPhoneMessage({ phone, text, student, lesson, env = process.env }) {
  const phone10 = normalizeIndianMobile(phone);
  if (!phone10) return { phone: "", attemptedAny: false, ok: false, results: [] };
  const results = [];
  for (const fn of [
    () => sendViaFast2Sms(phone10, text, env),
    () => sendViaTwilio(phone10, text, env),
    () => sendViaWhatsAppCloud(phone10, text, student, lesson, env)
  ]) {
    const r = await fn();
    if (r.attempted) results.push(r);
  }
  return { phone: phone10, attemptedAny: results.length > 0, ok: results.some(r => r.ok), results };
}

async function dispatchStudentAndParentAlert({ student, lesson, alertType, sendEmailBackup, env = process.env }) {
  const studentMobile = normalizeIndianMobile(student.mobile);
  const parentMobile = normalizeIndianMobile(student.parent_mobile);
  const actionWord = alertType === "not_viewed" ? "not opened/watched" : "not completed";
  const text = `OAV Mantra Alert: ${student.full_name} (Class ${student.student_class}, ID: ${student.enrollment_id}) has ${actionWord} the lesson "${lesson.title}" (${lesson.subject || "Class " + student.student_class}). Please open oavmantra.vercel.app and complete it today.`;

  const [studentRes, parentRes, emailRes] = await Promise.all([
    sendPhoneMessage({ phone: studentMobile, text, student, lesson, env }),
    sendPhoneMessage({ phone: parentMobile, text, student, lesson, env }),
    typeof sendEmailBackup === "function" ? sendEmailBackup({ student, lesson, alertType, parentMobile }) : Promise.resolve({ sent: false })
  ]);

  const anyGatewayConfigured = studentRes.attemptedAny || parentRes.attemptedAny;
  let deliveryStatus = "queued_unconfigured";
  if (anyGatewayConfigured) {
    deliveryStatus = studentRes.ok && parentRes.ok ? "sent" : (studentRes.ok || parentRes.ok ? "partial" : "failed");
  } else if (emailRes && emailRes.sent) {
    deliveryStatus = "email_fallback";
  }

  const channelsUsed = [];
  if (studentRes.ok || parentRes.ok) {
    const ch = [...studentRes.results, ...parentRes.results].filter(r => r.ok).map(r => r.channel);
    channelsUsed.push(...new Set(ch));
  }
  if (emailRes && emailRes.sent) channelsUsed.push("email");

  return {
    studentMobile,
    parentMobile,
    channel: channelsUsed.join("+") || "none",
    deliveryStatus,
    summary: JSON.stringify({ student: studentRes, parent: parentRes, emailFallback: emailRes }).slice(0, 800)
  };
}

module.exports = {
  normalizeIndianMobile,
  getProviderStatus,
  dispatchStudentAndParentAlert
};
