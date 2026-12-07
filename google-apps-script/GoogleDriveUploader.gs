/**
 * ============================================================================
 * OAV MANTRA - ULTRA-HIGH-SECURITY GOOGLE DRIVE CLOUD CONNECTOR (v3.0)
 * ============================================================================
 *
 * Target Account: oavmantra@gmail.com
 *
 * SECURITY ARCHITECTURE:
 * 1. Zero Hardcoded Secrets: Reads OAV_SECURITY_SECRET strictly from Apps Script
 *    Script Properties (Project Settings -> Script Properties) and FAILS CLOSED
 *    if unset.
 * 2. Constant-Time Secret Verification: Prevents timing attacks.
 * 3. Strict MIME & Magic-Byte Verification: Validates both MIME header and actual
 *    decoded binary header bytes (JPEG FF D8 FF, PNG 89 50 4E 47, WebP RIFF/WEBP).
 * 4. Payload Size Cap: Enforces 5 MB maximum image upload limit.
 * 5. Private Folder Isolation: Root vault and subfolders are strictly PRIVATE
 *    (never open directory listing to Anyone with Link).
 *
 * ONE-TIME SETUP:
 * 1. Open script.google.com -> Project Settings -> Script Properties.
 * 2. Add Property: OAV_SECURITY_SECRET = <your strong random secret matching Vercel OAV_DRIVE_SECRET_KEY>
 *    (Optional: OAV_PUBLIC_IMAGE_LINKS = "true" if dashboards render direct Drive CDN images)
 * 3. Deploy -> New deployment -> Web app -> Execute as: Me -> Access: Anyone.
 * ============================================================================
 */

var ALLOWED_MIME_TYPES = [
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/jpg"
];

function constantTimeEquals(a, b) {
  var sa = String(a || "");
  var sb = String(b || "");
  var maxLen = Math.max(sa.length, sb.length, 1);
  var diff = sa.length ^ sb.length;
  for (var i = 0; i < maxLen; i++) {
    var ca = i < sa.length ? sa.charCodeAt(i) : 0;
    var cb = i < sb.length ? sb.charCodeAt(i) : 0;
    diff |= ca ^ cb;
  }
  return diff === 0;
}

function hasValidImageMagicBytes(decoded, mimeType) {
  if (!decoded || decoded.length < 12) return false;
  var b0 = decoded[0] & 0xff;
  var b1 = decoded[1] & 0xff;
  var b2 = decoded[2] & 0xff;
  var b3 = decoded[3] & 0xff;

  if (mimeType === "image/jpeg" || mimeType === "image/jpg") {
    return b0 === 0xff && b1 === 0xd8 && b2 === 0xff;
  }
  if (mimeType === "image/png") {
    return b0 === 0x89 && b1 === 0x50 && b2 === 0x4e && b3 === 0x47;
  }
  if (mimeType === "image/webp") {
    var r = decoded[0] & 0xff, i = decoded[1] & 0xff, f1 = decoded[2] & 0xff, f2 = decoded[3] & 0xff;
    var w = decoded[8] & 0xff, e = decoded[9] & 0xff, b = decoded[10] & 0xff, p = decoded[11] & 0xff;
    return r === 0x52 && i === 0x49 && f1 === 0x46 && f2 === 0x46 && w === 0x57 && e === 0x45 && b === 0x42 && p === 0x50;
  }
  return false;
}

function doPost(e) {
  try {
    if (!e || !e.postData || !e.postData.contents) {
      return createJsonResponse({
        success: false,
        error: "400 Bad Request: Missing request payload."
      }, 400);
    }

    var configuredSecret = PropertiesService.getScriptProperties().getProperty("OAV_SECURITY_SECRET");
    if (!configuredSecret || String(configuredSecret).trim().length < 12) {
      return createJsonResponse({
        success: false,
        error: "503 Service Unavailable: OAV_SECURITY_SECRET Script Property is not configured in Apps Script."
      }, 503);
    }
    configuredSecret = String(configuredSecret).trim();

    var data;
    try {
      data = JSON.parse(e.postData.contents);
    } catch (parseErr) {
      return createJsonResponse({
        success: false,
        error: "400 Bad Request: Malformed JSON payload."
      }, 400);
    }

    // 1. SECURITY GATE: Fail-Closed Constant-Time Secret Key Check
    var clientSecret = String(data.secretKey || data.securityKey || data.token || "").trim();
    if (!clientSecret || !constantTimeEquals(clientSecret, configuredSecret)) {
      return createJsonResponse({
        success: false,
        error: "403 Forbidden: Invalid or missing security secret key."
      }, 403);
    }

    // 2. Extract and Validate File Data
    var rawFolderType = data.folderType !== undefined ? String(data.folderType).trim() : "";
    if (rawFolderType && rawFolderType !== "payments" && rawFolderType !== "photos") {
      return createJsonResponse({
        success: false,
        error: "400 Bad Request: Invalid folderType. Only 'photos' or 'payments' permitted."
      }, 400);
    }
    var folderType = (rawFolderType === "payments" || data.action === "upload_payment" || data.action === "upload_payment_screenshot")
      ? "payments"
      : "photos";
    var base64Data = data.base64Data || data.fileData || data.screenshotData || data.photoData;
    var mimeType = String(data.mimeType || "image/jpeg").toLowerCase().trim();
    var studentName = String(data.studentName || "Student").trim();
    var enrollmentId = String(data.enrollmentId || "UNKNOWN").trim();
    var transactionId = String(data.transactionId || "").trim();
    var studentClass = String(data.studentClass || "").trim();

    if (!base64Data || typeof base64Data !== "string") {
      return createJsonResponse({
        success: false,
        error: "400 Bad Request: Missing base64 image data."
      }, 400);
    }

    if (base64Data.indexOf(",") > -1) {
      var parts = base64Data.split(",");
      var headerPart = parts[0];
      base64Data = parts[1];
      var mimeMatch = headerPart.match(/data:([^;]+);/i);
      if (mimeMatch) {
        mimeType = mimeMatch[1].toLowerCase().trim();
      }
    }

    // 3. SECURITY GATE: Strict MIME-Type Whitelisting
    if (ALLOWED_MIME_TYPES.indexOf(mimeType) === -1) {
      return createJsonResponse({
        success: false,
        error: "415 Unsupported Media Type: Only JPEG, PNG, and WebP images are permitted."
      }, 415);
    }

    // 4. SECURITY GATE: Payload Size Validation (Max 5 MB ~= 7 MB base64)
    if (base64Data.length > 7000000) {
      return createJsonResponse({
        success: false,
        error: "413 Payload Too Large: Upload exceeds maximum 5 MB limit."
      }, 413);
    }

    // 5. Decode & Verify Real Image Magic Bytes
    var decoded = Utilities.base64Decode(base64Data);
    if (!hasValidImageMagicBytes(decoded, mimeType)) {
      return createJsonResponse({
        success: false,
        error: "400 Bad Request: Image binary header does not match declared JPEG/PNG/WebP format."
      }, 400);
    }

    // 6. Sanitize Filenames & Metadata
    var ext = "jpg";
    if (mimeType.indexOf("png") > -1) ext = "png";
    else if (mimeType.indexOf("webp") > -1) ext = "webp";

    var safeStudent = studentName.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 30) || "Student";
    var safeEnrollment = enrollmentId.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 24) || "UNKNOWN";
    var safeClass = studentClass.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 10);
    var safeTx = transactionId.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 30);
    var timestamp = new Date().getTime();

    var fileName;
    var description;
    if (folderType === "payments") {
      fileName = "PAYMENT_" + safeEnrollment + "_" + safeStudent + (safeTx ? "_UTR_" + safeTx : "") + "_" + timestamp + "." + ext;
      description = "OAV Mantra Payment Proof\n" +
                    "Student: " + studentName.slice(0, 80) + "\n" +
                    "Enrollment ID: " + safeEnrollment + "\n" +
                    "Transaction/UTR: " + (safeTx || "N/A") + "\n" +
                    "Date: " + String(data.paymentDate || new Date().toISOString()).slice(0, 40);
    } else {
      fileName = "PHOTO_" + safeEnrollment + "_" + safeStudent + (safeClass ? "_Class_" + safeClass : "") + "_" + timestamp + "." + ext;
      description = "OAV Mantra Student Identity Photo\n" +
                    "Student: " + studentName.slice(0, 80) + "\n" +
                    "Enrollment ID: " + safeEnrollment + "\n" +
                    "Class: " + (safeClass || "N/A") + "\n" +
                    "Uploaded: " + new Date().toISOString();
    }

    // 7. Navigate Private Vault Folder Structure
    var vaultFolder = getOrCreatePrivateFolder("OAV Mantra Cloud Vault");
    var targetFolderName = folderType === "payments" ? "Payment Proofs" : "Student Photos";
    var targetFolder = getOrCreatePrivateSubFolder(vaultFolder, targetFolderName);

    var blob = Utilities.newBlob(decoded, mimeType, fileName);
    var file = targetFolder.createFile(blob);
    if (description) file.setDescription(description);

    // 8. Sharing policy: Private by default; public link only when OAV_PUBLIC_IMAGE_LINKS === "true"
    var allowLinkView = PropertiesService.getScriptProperties().getProperty("OAV_PUBLIC_IMAGE_LINKS") === "true";
    try {
      if (allowLinkView) {
        file.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);
      } else {
        file.setSharing(DriveApp.Access.PRIVATE, DriveApp.Permission.NONE);
      }
    } catch (shareErr) {}

    var fileId = file.getId();
    return createJsonResponse({
      success: true,
      fileId: fileId,
      fileName: file.getName(),
      fileUrl: file.getUrl(),
      webViewLink: file.getUrl(),
      downloadUrl: file.getDownloadUrl(),
      embedUrl: "https://drive.google.com/thumbnail?id=" + fileId + "&sz=w1000",
      directUrl: "https://lh3.googleusercontent.com/d/" + fileId,
      folderName: targetFolderName
    }, 200);
  } catch (err) {
    return createJsonResponse({
      success: false,
      error: "Internal Server Error: " + err.toString()
    }, 500);
  }
}

function doGet() {
  var hasSecret = Boolean(PropertiesService.getScriptProperties().getProperty("OAV_SECURITY_SECRET"));
  return createJsonResponse({
    status: hasSecret ? "online" : "unconfigured",
    security: "Enforced (Script Property Secret + Magic Bytes + Private Vault Folders + 5MB Limit)",
    timestamp: new Date().toISOString()
  }, 200);
}

function getOrCreatePrivateFolder(folderName) {
  var folders = DriveApp.getFoldersByName(folderName);
  var folder = null;
  while (folders.hasNext()) {
    var cand = folders.next();
    if (!cand.isTrashed()) { folder = cand; break; }
  }
  if (!folder) folder = DriveApp.createFolder(folderName);
  try {
    folder.setSharing(DriveApp.Access.PRIVATE, DriveApp.Permission.NONE);
  } catch (e) {}
  return folder;
}

function getOrCreatePrivateSubFolder(parentFolder, subFolderName) {
  var folders = parentFolder.getFoldersByName(subFolderName);
  var folder = null;
  while (folders.hasNext()) {
    var cand = folders.next();
    if (!cand.isTrashed()) { folder = cand; break; }
  }
  if (!folder) folder = parentFolder.createFolder(subFolderName);
  try {
    folder.setSharing(DriveApp.Access.PRIVATE, DriveApp.Permission.NONE);
  } catch (e) {}
  return folder;
}

function createJsonResponse(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}
