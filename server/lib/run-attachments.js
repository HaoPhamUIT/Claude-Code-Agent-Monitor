/**
 * @file run-attachments.js
 * @description Files people attach to a task in the command centre (picked, pasted or dragged
 * into the task box). Each upload lands in its own folder under `<data dir>/attachments`, the
 * agent gets read access to that root through `--add-dir`, and the prompt names each saved path
 * so the agent opens the file itself. Uploads older than the retention window are pruned on the
 * next upload.
 *
 * @author Son Nguyen <hoangson091104@gmail.com>
 */

const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { getDataDir } = require("./claude-home");

const MAX_FILES = 10;
const MAX_FILE_BYTES = 20 * 1024 * 1024;
const RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

function attachmentsRoot() {
  return path.join(getDataDir(), "attachments");
}

function ensureAttachmentsRoot() {
  const root = attachmentsRoot();
  fs.mkdirSync(root, { recursive: true });
  return root;
}

function safeFileName(name) {
  const base = path.basename(String(name || "").replace(/\\/g, "/"));
  const cleaned = base
    .replace(/[\u0000-\u001f<>:"/\\|?*]/g, "_")
    .replace(/^\.+/, "")
    .trim()
    .slice(0, 120);
  return cleaned || "file";
}

function decodeOriginalName(name) {
  const raw = String(name || "");
  if (/[^\u0000-ÿ]/.test(raw) || !/[\u0080-ÿ]/.test(raw)) return raw;
  try {
    const decoded = Buffer.from(raw, "latin1").toString("utf8");
    return decoded.includes("�") ? raw : decoded;
  } catch {
    return raw;
  }
}

function pruneAttachments(now = Date.now(), maxAgeMs = RETENTION_MS) {
  const root = attachmentsRoot();
  let entries;
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return 0;
  }
  let removed = 0;
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(root, entry.name);
    try {
      if (now - fs.statSync(dir).mtimeMs > maxAgeMs) {
        fs.rmSync(dir, { recursive: true, force: true });
        removed += 1;
      }
    } catch {
      continue;
    }
  }
  return removed;
}

function getAttachmentUploader() {
  let multer;
  try {
    multer = require("multer");
  } catch {
    return null;
  }
  const storage = multer.diskStorage({
    destination: (req, _file, cb) => {
      try {
        if (!req._ccamAttachmentDir) {
          const dir = path.join(ensureAttachmentsRoot(), randomUUID());
          fs.mkdirSync(dir, { recursive: true });
          req._ccamAttachmentDir = dir;
          req._ccamAttachmentNames = new Set();
        }
        cb(null, req._ccamAttachmentDir);
      } catch (err) {
        cb(err);
      }
    },
    filename: (req, file, cb) => {
      const original = safeFileName(decodeOriginalName(file.originalname));
      const ext = path.extname(original);
      const stem = original.slice(0, original.length - ext.length) || "file";
      let name = original;
      let n = 2;
      while (req._ccamAttachmentNames.has(name.toLowerCase())) {
        name = `${stem}-${n}${ext}`;
        n += 1;
      }
      req._ccamAttachmentNames.add(name.toLowerCase());
      cb(null, name);
    },
  });
  return multer({
    storage,
    limits: { files: MAX_FILES, fileSize: MAX_FILE_BYTES, fields: 4 },
  });
}

function describeUploaded(files) {
  return (files || []).map((file) => ({
    name: decodeOriginalName(file.originalname),
    path: file.path,
    size: file.size,
    mime: file.mimetype || "application/octet-stream",
  }));
}

module.exports = {
  MAX_FILES,
  MAX_FILE_BYTES,
  RETENTION_MS,
  attachmentsRoot,
  ensureAttachmentsRoot,
  safeFileName,
  decodeOriginalName,
  pruneAttachments,
  getAttachmentUploader,
  describeUploaded,
};
