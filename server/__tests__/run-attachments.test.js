/**
 * @file run-attachments.test.js
 * @description Tests for files attached to a command-centre task: the upload route saves each
 * file under the data dir's attachments folder with a safe, unique name and reports its path,
 * rejects empty, oversized and too-many uploads, the spawner hands the folder to `claude` via
 * `--add-dir`, and stale uploads are pruned.
 * @author Son Nguyen <hoangson091104@gmail.com>
 */

const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs");
const os = require("node:os");

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "run-attachments-test-"));
process.env.DASHBOARD_DB_PATH = path.join(TMP, "dashboard.db");
process.env.DASHBOARD_DATA_DIR = TMP;

const { createApp } = require("../index");
const runs = require("../lib/run-spawner");
const attachments = require("../lib/run-attachments");

let server;
let BASE;

before(async () => {
  const app = createApp();
  await new Promise((resolve) => {
    server = app.listen(0, "127.0.0.1", resolve);
  });
  BASE = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(TMP, { recursive: true, force: true });
});

function upload(files) {
  const form = new FormData();
  for (const f of files) form.append("files", new Blob([f.body], { type: f.type }), f.name);
  return fetch(`${BASE}/api/run/attachments`, { method: "POST", body: form }).then(async (res) => ({
    status: res.status,
    body: await res.json(),
  }));
}

describe("POST /api/run/attachments", () => {
  it("saves files under the attachments root and returns their paths", async () => {
    const res = await upload([
      { name: "ảnh chụp.png", type: "image/png", body: "png-bytes" },
      { name: "notes.txt", type: "text/plain", body: "hello" },
      { name: "notes.txt", type: "text/plain", body: "again" },
    ]);
    assert.equal(res.status, 201);
    assert.equal(res.body.items.length, 3);
    const [img, first, second] = res.body.items;
    assert.equal(img.name, "ảnh chụp.png");
    assert.equal(img.mime, "image/png");
    assert.equal(img.size, 9);
    assert.ok(img.path.startsWith(attachments.attachmentsRoot() + path.sep));
    assert.equal(path.basename(img.path), "ảnh chụp.png");
    assert.equal(fs.readFileSync(first.path, "utf8"), "hello");
    assert.equal(fs.readFileSync(second.path, "utf8"), "again");
    assert.equal(path.basename(second.path), "notes-2.txt");
    assert.equal(path.dirname(first.path), path.dirname(img.path));
  });

  it("keeps a hostile file name inside its upload folder", async () => {
    const res = await upload([{ name: "../../evil.sh", type: "text/plain", body: "x" }]);
    assert.equal(res.status, 201);
    const saved = res.body.items[0].path;
    assert.ok(saved.startsWith(attachments.attachmentsRoot() + path.sep));
    assert.equal(path.basename(saved), "evil.sh");
  });

  it("rejects a request without files", async () => {
    const res = await upload([]);
    assert.equal(res.status, 400);
    assert.equal(res.body.error.code, "ENOFILES");
  });

  it("rejects more files than the limit", async () => {
    const files = Array.from({ length: attachments.MAX_FILES + 1 }, (_, i) => ({
      name: `f${i}.txt`,
      type: "text/plain",
      body: "x",
    }));
    const res = await upload(files);
    assert.equal(res.status, 400);
    assert.equal(res.body.error.code, "ETOOMANY");
  });

  it("rejects a file over the size limit and leaves nothing behind", async () => {
    const before = fs.readdirSync(attachments.attachmentsRoot()).length;
    const res = await upload([
      {
        name: "big.bin",
        type: "application/octet-stream",
        body: Buffer.alloc(attachments.MAX_FILE_BYTES + 1),
      },
    ]);
    assert.equal(res.status, 413);
    assert.equal(res.body.error.code, "ETOOLARGE");
    assert.equal(fs.readdirSync(attachments.attachmentsRoot()).length, before);
  });
});

describe("attachment helpers", () => {
  it("passes each extra directory to claude with --add-dir", () => {
    const argv = runs.buildArgv({ mode: "conversation", addDirs: ["/a", "/b"] });
    assert.deepEqual(argv.slice(-4), ["--add-dir", "/a", "--add-dir", "/b"]);
  });

  it("prunes upload folders older than the retention window", () => {
    const root = attachments.ensureAttachmentsRoot();
    const stale = path.join(root, "stale-upload");
    const fresh = path.join(root, "fresh-upload");
    fs.mkdirSync(stale, { recursive: true });
    fs.mkdirSync(fresh, { recursive: true });
    const old = new Date(Date.now() - attachments.RETENTION_MS - 60_000);
    fs.utimesSync(stale, old, old);
    attachments.pruneAttachments();
    assert.equal(fs.existsSync(stale), false);
    assert.equal(fs.existsSync(fresh), true);
  });

  it("makes file names safe", () => {
    assert.equal(attachments.safeFileName("a/b\\c:d.txt"), "c_d.txt");
    assert.equal(attachments.safeFileName("..."), "file");
    assert.equal(attachments.safeFileName(".env"), "env");
  });
});
