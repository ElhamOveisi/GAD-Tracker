// Glass Works Tracker server (no dependencies).
//
// Persistent data lives on the Railway volume (RAILWAY_VOLUME_MOUNT_PATH, set
// automatically when a volume is attached) or DATA_DIR, so tracker uploads
// survive redeploys. Layout inside the storage folder:
//   tracker.json          current tracker { rows, info }
//   history/<id>.json     every previous version, never deleted
//   seed.json             hashes of the bundled tracker/model last applied
//   models/<id>/          every model version (model.bin, meta.json, info.json)
//   models/current.json   which model version is shown
//   models/job.json       state of the latest IFC conversion
//   uploads/              IFC files while they are being converted
//
// The model that ships with the code (public/data/model.bin, meta.json) is copied
// in as the first model version.

const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { spawn } = require("child_process");

const PUBLIC = path.join(__dirname, "public");
const BUNDLED_TRACKER = path.join(PUBLIC, "data", "tracker.json");
const BUNDLED_CONFIG = path.join(PUBLIC, "data", "config.json");
const STORE =
  process.env.RAILWAY_VOLUME_MOUNT_PATH ||
  process.env.DATA_DIR ||
  path.join(__dirname, "storage");
const HISTORY = path.join(STORE, "history");
const CURRENT = path.join(STORE, "tracker.json");
const NOTES = path.join(STORE, "notes.json");
const ACRYLIC = path.join(STORE, "acrylic.json");
const SEED = path.join(STORE, "seed.json");
const MODELS = path.join(STORE, "models");
const UPLOADS = path.join(STORE, "uploads");
const NOTE_ATTACHMENTS = path.join(STORE, "note-attachments");
const MODEL_CURRENT = path.join(MODELS, "current.json");
const JOB = path.join(MODELS, "job.json");
const BUNDLED_MODEL = path.join(PUBLIC, "data", "model.bin");
const BUNDLED_META = path.join(PUBLIC, "data", "meta.json");
const PYTHON = process.env.PYTHON || "python3";
const MAX_IFC = 2 * 1024 * 1024 * 1024; // 2 GB
const PORT = process.env.PORT || 3000;
const UPLOAD_KEY = process.env.UPLOAD_KEY || "";
const MAX_BODY = 20 * 1024 * 1024;
const ON_VOLUME = Boolean(process.env.RAILWAY_VOLUME_MOUNT_PATH || process.env.DATA_DIR);
// NOTES_USERS: JSON array of {name, password} — set in Railway environment variables
let NOTES_USERS = [];
try { NOTES_USERS = JSON.parse(process.env.NOTES_USERS || "[]"); } catch {}
// Fallback hardcoded users (overridden by NOTES_USERS env var if set)
if (!NOTES_USERS.length) NOTES_USERS = [
  {name:"Elham",password:""},{name:"David",password:"PD@1"},{name:"Chris",password:"PD@2"},
  {name:"Ammar",password:"CM1"},{name:"Mahmoud",password:""},{name:"Raziq",password:"QS1"},
  {name:"Shakeeb",password:"QC11"},{name:"Badr",password:"PM1"},{name:"Maxime",password:"PM11"},
  {name:"Khaled",password:"CM22"},{name:"Islam",password:""}
];

const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".bin": "application/octet-stream",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
};

// ---------- storage helpers ----------
function writeAtomic(file, data) {
  const tmp = file + "." + process.pid + "." + Date.now() + ".tmp";
  const fd = fs.openSync(tmp, "w");
  fs.writeSync(fd, data);
  fs.fsyncSync(fd);
  fs.closeSync(fd);
  fs.renameSync(tmp, file);
}
const readJSON = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
const sha = (s) => crypto.createHash("sha256").update(s).digest("hex");
const newId = () => new Date().toISOString().replace(/[:.]/g, "-");

function archiveCurrent() {
  if (!fs.existsSync(CURRENT)) return;
  const cur = readJSON(CURRENT);
  const id = (cur.info && cur.info.id) || newId();
  const file = path.join(HISTORY, id + ".json");
  if (!fs.existsSync(file)) writeAtomic(file, JSON.stringify(cur));
}

function saveTracker(rows, info) {
  archiveCurrent();
  const doc = { rows, info: { ...info, id: newId(), savedAt: new Date().toISOString(), rows: rows.length } };
  writeAtomic(CURRENT, JSON.stringify(doc));
  // keep a copy of the new version in history too, so history is complete
  writeAtomic(path.join(HISTORY, doc.info.id + ".json"), JSON.stringify(doc));
  return doc.info;
}

function initStore() {
  fs.mkdirSync(HISTORY, { recursive: true });
  fs.mkdirSync(NOTE_ATTACHMENTS, { recursive: true });
  // Clean up temp files left by an interrupted write
  for (const dir of [STORE, HISTORY, NOTE_ATTACHMENTS])
    for (const f of fs.readdirSync(dir)) if (f.endsWith(".tmp")) fs.rmSync(path.join(dir, f), { force: true });

  const bundledText = fs.readFileSync(BUNDLED_TRACKER, "utf8");
  const bundledHash = sha(bundledText);
  const seed = fs.existsSync(SEED) ? readJSON(SEED) : null;
  let source = "Bundled tracker";
  try { source = readJSON(BUNDLED_CONFIG).source || source; } catch {}

  if (!fs.existsSync(CURRENT)) {
    // First boot on this volume: start from the tracker that ships with the code
    saveTracker(JSON.parse(bundledText), { source: source.replace(/^Tracker:\s*/, ""), by: "deploy", method: "bundled" });
    console.log("Storage: created tracker from bundled data");
  } else if (seed && seed.hash !== bundledHash) {
    // A newer tracker was pushed through GitHub: apply it, keeping the old one in history
    saveTracker(JSON.parse(bundledText), { source: source.replace(/^Tracker:\s*/, ""), by: "deploy", method: "bundled" });
    console.log("Storage: bundled tracker changed in the code, applied it (previous version kept in history)");
  } else {
    console.log("Storage: kept existing tracker on the volume");
  }
  // ----- model -----
  fs.mkdirSync(MODELS, { recursive: true });
  fs.mkdirSync(UPLOADS, { recursive: true });
  for (const d of fs.readdirSync(MODELS)) if (d.endsWith(".tmp")) fs.rmSync(path.join(MODELS, d), { recursive: true, force: true });
  for (const f of fs.readdirSync(UPLOADS)) fs.rmSync(path.join(UPLOADS, f), { force: true });
  const modelHash = sha(fs.readFileSync(BUNDLED_META, "utf8")) + sha(fs.readFileSync(BUNDLED_MODEL).toString("base64"));
  let cfgStamp = "";
  try { cfgStamp = readJSON(BUNDLED_CONFIG).stamp || ""; } catch {}
  const modelName = (cfgStamp.match(/Model:\s*([^·(]+)/) || [, "Model in code"])[1].trim();
  if (!fs.existsSync(MODEL_CURRENT) || (seed && seed.modelHash && seed.modelHash !== modelHash) || (seed && !seed.modelHash && !fs.existsSync(MODEL_CURRENT))) {
    const id = "m-" + newId();
    const dir = path.join(MODELS, id);
    fs.mkdirSync(dir, { recursive: true });
    fs.copyFileSync(BUNDLED_MODEL, path.join(dir, "model.bin"));
    fs.copyFileSync(BUNDLED_META, path.join(dir, "meta.json"));
    const panels = readJSON(BUNDLED_META).length;
    writeAtomic(path.join(dir, "info.json"), JSON.stringify({ id, source: modelName, savedAt: new Date().toISOString(), panels, method: "bundled" }));
    writeAtomic(MODEL_CURRENT, JSON.stringify({ id }));
    console.log("Storage: model from the code set as current (" + id + ")");
  } else {
    console.log("Storage: kept current model " + readJSON(MODEL_CURRENT).id);
  }
  if (fs.existsSync(JOB)) {
    const job = readJSON(JOB);
    if (job.state === "running") writeAtomic(JOB, JSON.stringify({ ...job, state: "failed", error: "The server restarted during the conversion. Please upload the IFC again.", finishedAt: new Date().toISOString() }));
  }
  writeAtomic(SEED, JSON.stringify({ hash: bundledHash, modelHash, at: new Date().toISOString() }));
}

// ---------- model conversion ----------
const modelInfo = (id) => readJSON(path.join(MODELS, id, "info.json"));
const currentModel = () => modelInfo(readJSON(MODEL_CURRENT).id);
const readJob = () => (fs.existsSync(JOB) ? readJSON(JOB) : { state: "idle" });
const setJob = (j) => writeAtomic(JOB, JSON.stringify(j));

function startConversion(id, ifcPath, filename, sizeBytes) {
  const tmp = path.join(MODELS, id + ".tmp");
  fs.mkdirSync(tmp, { recursive: true });
  const job = { id, state: "running", file: filename, sizeMB: Math.round(sizeBytes / 1e5) / 10, step: "Starting", startedAt: new Date().toISOString() };
  setJob(job);
  const child = spawn(PYTHON, [path.join(__dirname, "tools", "build_model.py"), ifcPath, tmp], { stdio: ["ignore", "pipe", "pipe"] });
  let errTail = "", panels = 0;
  child.stdout.on("data", (d) => {
    for (const line of d.toString().split("\n")) {
      if (line.startsWith("STEP ")) { job.step = line.slice(5).trim(); setJob(job); }
      if (line.startsWith("PANELS ")) panels = parseInt(line.slice(7), 10) || 0;
    }
  });
  child.stderr.on("data", (d) => { errTail = (errTail + d.toString()).slice(-2000); });
  const finish = (ok, error) => {
    fs.rmSync(ifcPath, { force: true });
    if (ok) {
      fs.renameSync(tmp, path.join(MODELS, id));
      writeAtomic(path.join(MODELS, id, "info.json"), JSON.stringify({ id, source: filename, savedAt: new Date().toISOString(), panels, method: "upload", sizeMB: job.sizeMB }));
      writeAtomic(MODEL_CURRENT, JSON.stringify({ id }));
      setJob({ ...job, state: "done", step: "Done", panels, finishedAt: new Date().toISOString() });
      console.log(`Model converted: ${filename}, ${panels} panels (${id})`);
    } else {
      fs.rmSync(tmp, { recursive: true, force: true });
      setJob({ ...job, state: "failed", error, finishedAt: new Date().toISOString() });
      console.error(`Model conversion failed for ${filename}: ${error}`);
    }
  };
  child.on("error", (e) => finish(false, "The converter couldn't start (" + e.message + "). Is Python installed on the server?"));
  child.on("close", (code) => {
    if (code === 0) return finish(true);
    const lines = errTail.trim().split("\n").filter(Boolean);
    const last = lines[lines.length - 1] || "unknown error";
    finish(false, /MemoryError|Killed/.test(errTail) || code === 137 || code === null
      ? "The server ran out of memory converting this IFC. Give the service more memory in Railway, or export only the glass elements."
      : last);
  });
}

function receiveIFC(req, res) {
  const filename = String(req.headers["x-filename"] || "model.ifc").replace(/[^\w.\- ()]/g, "_").slice(0, 200);
  if (!/\.ifc$/i.test(filename)) return send(res, 400, { error: "Please choose an .ifc file." });
  if (readJob().state === "running") return send(res, 409, { error: "Another IFC is being converted. Try again when it has finished." });
  const declared = Number(req.headers["content-length"] || 0);
  if (declared > MAX_IFC) return send(res, 413, { error: "That file is over 2 GB." });
  const id = "m-" + newId();
  const ifcPath = path.join(UPLOADS, id + ".ifc");
  const out = fs.createWriteStream(ifcPath);
  let size = 0, aborted = false, head = "";
  req.on("data", (c) => {
    size += c.length;
    if (head.length < 64) head += c.toString("latin1", 0, Math.min(c.length, 64));
    if (size > MAX_IFC && !aborted) { aborted = true; out.destroy(); fs.rmSync(ifcPath, { force: true }); send(res, 413, { error: "That file is over 2 GB." }); req.destroy(); }
  });
  req.pipe(out);
  req.on("aborted", () => { aborted = true; out.destroy(); fs.rmSync(ifcPath, { force: true }); });
  out.on("finish", () => {
    if (aborted) return;
    if (!head.startsWith("ISO-10303-21")) { fs.rmSync(ifcPath, { force: true }); return send(res, 400, { error: "That file isn't an IFC (STEP) file." }); }
    startConversion(id, ifcPath, filename, size);
    send(res, 202, { ok: true, id });
  });
  out.on("error", (e) => { if (!aborted) { aborted = true; fs.rmSync(ifcPath, { force: true }); send(res, 500, { error: "Couldn't store the upload: " + e.message }); } });
}

// ---------- validation ----------
function validRows(rows) {
  if (!Array.isArray(rows) || !rows.length || rows.length > 200000) return false;
  return rows.every(
    (r) => Array.isArray(r) && (r.length === 7 || r.length === 9) && typeof r[4] === "string" && r[4].trim() && typeof r[5] === "number" &&
      r.every((v, i) => (i === 5 ? Number.isFinite(v) : typeof v === "string" && v.length < 500))
  );
}
function keyOK(req) {
  if (!UPLOAD_KEY) return false;
  const got = Buffer.from(String(req.headers["x-upload-key"] || ""));
  const want = Buffer.from(UPLOAD_KEY);
  return got.length === want.length && crypto.timingSafeEqual(got, want);
}

// ---------- http ----------
function send(res, code, body, type = "application/json; charset=utf-8") {
  const data = typeof body === "string" ? body : JSON.stringify(body);
  res.writeHead(code, { "Content-Type": type, "Cache-Control": "no-store" });
  res.end(data);
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > MAX_BODY) { reject(new Error("too large")); req.destroy(); return; }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

async function api(req, res, p) {
  if (p === "/api/tracker" && req.method === "GET") {
    return send(res, 200, fs.readFileSync(CURRENT, "utf8"));
  }
  if (p === "/api/status" && req.method === "GET") {
    return send(res, 200, { uploadsEnabled: Boolean(UPLOAD_KEY), persistent: ON_VOLUME });
  }
  if (p === "/api/tracker" && req.method === "POST") {
    if (!UPLOAD_KEY) return send(res, 403, { error: "Saving is switched off. Set the UPLOAD_KEY variable in Railway to turn it on." });
    if (!keyOK(req)) return send(res, 401, { error: "Wrong upload password." });
    let body;
    try { body = JSON.parse(await readBody(req)); } catch { return send(res, 400, { error: "Couldn't read the upload." }); }
    if (!validRows(body.rows)) return send(res, 400, { error: "The tracker rows aren't in the expected format." });
    const info = saveTracker(body.rows, {
      source: String(body.filename || "upload").slice(0, 200),
      by: String(body.by || "").slice(0, 100),
      method: "upload",
    });
    console.log(`Tracker saved: ${info.rows} rows from ${info.source}`);
    return send(res, 200, { ok: true, info });
  }
  if (p === "/api/model" && req.method === "GET") return send(res, 200, currentModel());
  if (p === "/api/model/job" && req.method === "GET") return send(res, 200, readJob());
  if (p === "/api/model" && req.method === "POST") {
    if (!UPLOAD_KEY) { req.resume(); return send(res, 403, { error: "Saving is switched off. Set the UPLOAD_KEY variable in Railway to turn it on." }); }
    if (!keyOK(req)) { req.resume(); return send(res, 401, { error: "Wrong upload password." }); }
    return receiveIFC(req, res);
  }
  if (p === "/api/model/history" && req.method === "GET") {
    const list = fs.readdirSync(MODELS, { withFileTypes: true })
      .filter((d) => d.isDirectory() && !d.name.endsWith(".tmp"))
      .map((d) => { try { return modelInfo(d.name); } catch { return null; } })
      .filter(Boolean).sort((a, b) => (a.savedAt < b.savedAt ? 1 : -1));
    return send(res, 200, list);
  }
  const mf = p.match(/^\/api\/model\/files\/(m-[\w-]+)\/(model\.bin|meta\.json)$/);
  if (mf && req.method === "GET") {
    const file = path.join(MODELS, mf[1], mf[2]);
    if (!fs.existsSync(file)) return send(res, 404, { error: "Not found" });
    res.writeHead(200, { "Content-Type": mf[2].endsWith(".json") ? TYPES[".json"] : TYPES[".bin"], "Content-Length": fs.statSync(file).size, "Cache-Control": "public, max-age=31536000, immutable" });
    return fs.createReadStream(file).pipe(res);
  }
  const mr = p.match(/^\/api\/model\/(m-[\w-]+)\/restore$/);
  if (mr && req.method === "POST") {
    if (!UPLOAD_KEY) return send(res, 403, { error: "Saving is switched off. Set the UPLOAD_KEY variable in Railway to turn it on." });
    if (!keyOK(req)) return send(res, 401, { error: "Wrong upload password." });
    if (!fs.existsSync(path.join(MODELS, mr[1], "info.json"))) return send(res, 404, { error: "That model version doesn't exist." });
    writeAtomic(MODEL_CURRENT, JSON.stringify({ id: mr[1] }));
    return send(res, 200, { ok: true, info: modelInfo(mr[1]) });
  }
  if (p === "/api/history" && req.method === "GET") {
    const list = fs.readdirSync(HISTORY).filter((f) => f.endsWith(".json")).sort().reverse().map((f) => {
      try { return readJSON(path.join(HISTORY, f)).info; } catch { return null; }
    }).filter(Boolean);
    return send(res, 200, list);
  }
  const dl = p.match(/^\/api\/history\/([\w-]+)\/download$/);
  if (dl && req.method === "POST") {
    if (!UPLOAD_KEY) return send(res, 403, { error: "Downloads are switched off. Set the UPLOAD_KEY variable in Railway to turn them on." });
    if (!keyOK(req)) return send(res, 401, { error: "Wrong upload password." });
    const file = path.join(HISTORY, dl[1] + ".json");
    if (!fs.existsSync(file)) return send(res, 404, { error: "That version doesn't exist." });
    const doc = readJSON(file);
    const cell = (v) => { const s = String(v ?? ""); return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
    const lines = [["Full name", "Sub group", "Description", "TYPE", "STJV_4D_Activity ID", "Sqm", "STJV_4D_Status"].join(",")];
    for (const r of doc.rows) lines.push(r.map(cell).join(","));
    const base = String((doc.info && doc.info.source) || "tracker").replace(/\.(xlsx|csv)$/i, "").replace(/[^\w.\- ()]/g, "_");
    const stamp = String((doc.info && doc.info.savedAt) || "").slice(0, 16).replace(/[:T]/g, "-");
    res.writeHead(200, {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="${base}_${stamp}.csv"`,
      "Cache-Control": "no-store",
    });
    return res.end("\uFEFF" + lines.join("\r\n") + "\r\n"); // BOM so Excel reads UTF-8
  }
  const m = p.match(/^\/api\/history\/([\w-]+)\/restore$/);
  if (m && req.method === "POST") {
    if (!UPLOAD_KEY) return send(res, 403, { error: "Saving is switched off. Set the UPLOAD_KEY variable in Railway to turn it on." });
    if (!keyOK(req)) return send(res, 401, { error: "Wrong upload password." });
    const file = path.join(HISTORY, m[1] + ".json");
    if (!fs.existsSync(file)) return send(res, 404, { error: "That version doesn't exist." });
    const old = readJSON(file);
    const info = saveTracker(old.rows, { source: old.info.source, by: "restore", method: "restore", restoredFrom: m[1] });
    return send(res, 200, { ok: true, info });
  }
  // Generate and download the status report as PPTX
  if (p === "/api/report/pptx" && req.method === "GET") {
    const trackerSrc = fs.existsSync(CURRENT) ? CURRENT : BUNDLED_TRACKER;
    const tmpOut = path.join(require("os").tmpdir(), `gad_report_${Date.now()}.pptx`);
    const imgDir = path.join(PUBLIC, "img");
    const script = path.join(__dirname, "tools", "gen_pptx.js");
    const child = require("child_process").spawn(
      process.execPath, [script, trackerSrc, tmpOut, imgDir],
      { stdio: ["ignore", "pipe", "pipe"] }
    );
    let stderr = "";
    child.stderr.on("data", d => { stderr += d; });
    child.on("close", code => {
      if (code !== 0 || !fs.existsSync(tmpOut)) {
        console.error("gen_pptx error:", stderr);
        return send(res, 500, { error: "Could not generate report." });
      }
      const buf = fs.readFileSync(tmpOut);
      fs.rmSync(tmpOut, { force: true });
      const today = new Date().toISOString().slice(0, 10);
      res.writeHead(200, {
        "Content-Type": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        "Content-Disposition": `attachment; filename="GAD_Glass_Status_${today}.pptx"`,
        "Content-Length": buf.length,
        "Cache-Control": "no-store",
      });
      res.end(buf);
    });
    return; // response sent inside callback
  }

  // Notes user list (names only, no passwords)
  if (p === "/api/notes-users" && req.method === "GET") {
    return send(res, 200, NOTES_USERS.map(u => u.name));
  }
  // Download all notes as CSV (Excel-compatible) or JSON for in-page list
  if (p === "/api/notes/export" && req.method === "GET") {
    const all = fs.existsSync(NOTES) ? readJSON(NOTES) : {};
    const wantsJson = (new URL(req.url, "http://x")).searchParams.get("json") === "1";
    if (wantsJson) return send(res, 200, all);
    const cell = v => { const s = String(v ?? ""); return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
    const lines = [["Activity ID","Note","Author","Date/Time"].join(",")];
    for (const [id, notes] of Object.entries(all)) {
      for (const n of notes) {
        lines.push([id, n.text, n.name, new Date(n.at).toLocaleString("en-GB")].map(cell).join(","));
      }
    }
    res.writeHead(200, { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": 'attachment; filename="panel-notes.csv"', "Cache-Control": "no-store" });
    return res.end("﻿" + lines.join("\r\n") + "\r\n");
  }
  // Admin: edit a note (requires upload key)
  if (p === "/api/notes/admin/edit" && req.method === "POST") {
    if (!keyOK(req)) return send(res, 401, { error: "Wrong upload password." });
    const body = await readBody(req);
    let data; try { data = JSON.parse(body); } catch { return send(res, 400, { error: "Bad JSON" }); }
    const { panelId, idx, text } = data;
    const newText = String(text || "").trim().slice(0, 2000);
    if (!newText) return send(res, 400, { error: "Note text is required." });
    const all = fs.existsSync(NOTES) ? readJSON(NOTES) : {};
    if (!all[panelId] || !all[panelId][idx]) return send(res, 404, { error: "Note not found." });
    all[panelId][idx].text = newText;
    all[panelId][idx].editedAt = new Date().toISOString();
    fs.writeFileSync(NOTES, JSON.stringify(all));
    return send(res, 200, { ok: true });
  }
  // Admin: delete a note (requires upload key)
  if (p === "/api/notes/admin/delete" && req.method === "POST") {
    if (!keyOK(req)) return send(res, 401, { error: "Wrong upload password." });
    const body = await readBody(req);
    let data; try { data = JSON.parse(body); } catch { return send(res, 400, { error: "Bad JSON" }); }
    const { panelId, idx } = data;
    const all = fs.existsSync(NOTES) ? readJSON(NOTES) : {};
    if (!all[panelId] || !all[panelId][idx]) return send(res, 404, { error: "Note not found." });
    all[panelId].splice(idx, 1);
    if (!all[panelId].length) delete all[panelId];
    fs.writeFileSync(NOTES, JSON.stringify(all));
    return send(res, 200, { ok: true });
  }
  // Reply to a note (no password required — just a name)
  // Close a note (mark as responded with clear action) — no auth required
  const closeNote = p.match(/^\/api\/notes\/(.+)\/close\/(\d+)$/);
  if (closeNote && req.method === "POST") {
    const all = fs.existsSync(NOTES) ? readJSON(NOTES) : {};
    const id = closeNote[1];
    const idx = parseInt(closeNote[2], 10);
    if (!all[id] || !all[id][idx]) return send(res, 404, { error: "Note not found." });
    all[id][idx].closed = true;
    all[id][idx].closedAt = new Date().toISOString();
    fs.writeFileSync(NOTES, JSON.stringify(all));
    return send(res, 200, { ok: true });
  }
  // Acrylic flag — GET all flags, POST toggle for a panel (no auth required)
  if (p === "/api/acrylic" && req.method === "GET") {
    const flags = fs.existsSync(ACRYLIC) ? readJSON(ACRYLIC) : {};
    return send(res, 200, flags);
  }
  if (p === "/api/acrylic" && req.method === "DELETE") {
    fs.writeFileSync(ACRYLIC, "{}");
    return send(res, 200, { ok: true });
  }
  if (p === "/api/acrylic/export" && req.method === "GET") {
    const flags = fs.existsSync(ACRYLIC) ? readJSON(ACRYLIC) : {};
    const flagIds = new Set(Object.keys(flags).map(x => x.trim().toUpperCase()));
    const doc = readJSON(CURRENT);
    const rawRows = Array.isArray(doc) ? doc : (doc && Array.isArray(doc.rows) ? doc.rows : []);
    const esc = v => `"${String(v ?? "").replace(/"/g, '""')}"`;
    const lines = [["Panel ID","Group","Sub Group","Description","Type","Area (m²)","Status"].map(esc).join(",")];
    for (const r of rawRows) {
      const id = String(r[4] || "").trim();
      if (!id || !flagIds.has(id.toUpperCase())) continue;
      lines.push([id, r[0]||"", r[1]||"", r[2]||"", r[3]||"", r[5]||"", r[6]||""].map(esc).join(","));
    }
    res.writeHead(200, {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="plexi-panels.csv"`,
    });
    return res.end("﻿" + lines.join("\r\n") + "\r\n");
  }
  const acrylicToggle = p.match(/^\/api\/acrylic\/(.+)$/);
  if (acrylicToggle && req.method === "POST") {
    const id = decodeURIComponent(acrylicToggle[1]);
    const flags = fs.existsSync(ACRYLIC) ? readJSON(ACRYLIC) : {};
    if (flags[id]) {
      delete flags[id];
    } else {
      flags[id] = { at: new Date().toISOString() };
    }
    fs.writeFileSync(ACRYLIC, JSON.stringify(flags));
    return send(res, 200, { acrylic: !!flags[id] });
  }

  const replyPost = p.match(/^\/api\/notes\/(.+)\/reply\/(\d+)$/);
  if (replyPost && req.method === "POST") {
    const body = await readBody(req);
    let data; try { data = JSON.parse(body); } catch { return send(res, 400, { error: "Bad JSON" }); }
    const name = String(data.name || "").trim().slice(0, 80);
    const text = String(data.text || "").trim().slice(0, 2000);
    if (!name) return send(res, 400, { error: "Name is required." });
    if (!text) return send(res, 400, { error: "Reply text is required." });
    const all = fs.existsSync(NOTES) ? readJSON(NOTES) : {};
    const id = replyPost[1];
    const idx = parseInt(replyPost[2], 10);
    if (!all[id] || !all[id][idx]) return send(res, 404, { error: "Note not found." });
    if (!all[id][idx].replies) all[id][idx].replies = [];
    all[id][idx].replies.push({ name, text, at: new Date().toISOString() });
    fs.writeFileSync(NOTES, JSON.stringify(all));
    return send(res, 200, { ok: true });
  }
  // Panel notes — read open to all, write requires name+password
  const noteGet = p.match(/^\/api\/notes\/(.+)$/);
  if (noteGet && req.method === "GET") {
    const all = fs.existsSync(NOTES) ? readJSON(NOTES) : {};
    return send(res, 200, all[noteGet[1]] || []);
  }
  // Upload attachment for a note panel (multipart/form-data, no auth — same as note writing)
  const attachUpload = p.match(/^\/api\/notes\/(.+)\/attachment$/);
  if (attachUpload && req.method === "POST") {
    const ct = req.headers["content-type"] || "";
    const boundaryMatch = ct.match(/boundary=("?)([^";]+)\1/);
    if (!boundaryMatch) return send(res, 400, { error: "Missing multipart boundary." });
    const boundary = boundaryMatch[2];
    // Read raw body (up to 20 MB)
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > 20 * 1024 * 1024) return send(res, 413, { error: "File too large (max 20 MB)." });
      chunks.push(chunk);
    }
    const buf = Buffer.concat(chunks);
    // Parse multipart — find the file part
    const sep = Buffer.from("\r\n--" + boundary);
    const parts = [];
    let pos = buf.indexOf("--" + boundary);
    while (pos !== -1) {
      const headerEnd = buf.indexOf("\r\n\r\n", pos);
      if (headerEnd === -1) break;
      const headerStr = buf.slice(pos, headerEnd).toString("latin1");
      const nextBound = buf.indexOf(sep, headerEnd + 4);
      const dataEnd = nextBound === -1 ? buf.length - 2 : nextBound;
      const data = buf.slice(headerEnd + 4, dataEnd);
      parts.push({ headers: headerStr, data });
      pos = nextBound === -1 ? -1 : nextBound + sep.length;
    }
    let fileData = null, origName = "file", mimeType = "application/octet-stream";
    for (const part of parts) {
      const cdMatch = part.headers.match(/Content-Disposition:[^\r\n]*filename="([^"]+)"/i);
      const ctMatch = part.headers.match(/Content-Type:\s*([^\r\n]+)/i);
      if (cdMatch) {
        origName = cdMatch[1];
        if (ctMatch) mimeType = ctMatch[1].trim();
        fileData = part.data;
      }
    }
    if (!fileData) return send(res, 400, { error: "No file found in upload." });
    // Allow images and PDFs only
    const allowedTypes = ["image/jpeg","image/png","image/gif","image/webp","application/pdf"];
    const extMap = { "image/jpeg": ".jpg", "image/png": ".png", "image/gif": ".gif", "image/webp": ".webp", "application/pdf": ".pdf" };
    if (!allowedTypes.includes(mimeType)) return send(res, 400, { error: "Only images (JPEG, PNG, GIF, WebP) and PDF are allowed." });
    const ext = extMap[mimeType] || path.extname(origName).toLowerCase();
    const fileName = crypto.randomUUID() + ext;
    fs.writeFileSync(path.join(NOTE_ATTACHMENTS, fileName), fileData);
    return send(res, 200, { url: "/api/note-attachments/" + fileName, name: origName, type: mimeType });
  }
  // Serve note attachments
  const attachServe = p.match(/^\/api\/note-attachments\/([a-zA-Z0-9_.-]+)$/);
  if (attachServe && req.method === "GET") {
    const fileName = attachServe[1];
    const filePath = path.join(NOTE_ATTACHMENTS, fileName);
    if (!filePath.startsWith(NOTE_ATTACHMENTS + path.sep) || !fs.existsSync(filePath)) return send(res, 404, { error: "Not found." });
    const ext = path.extname(fileName).toLowerCase();
    const mime = { ".jpg": "image/jpeg", ".png": "image/png", ".gif": "image/gif", ".webp": "image/webp", ".pdf": "application/pdf" }[ext] || "application/octet-stream";
    const st = fs.statSync(filePath);
    res.writeHead(200, { "Content-Type": mime, "Content-Length": st.size, "Cache-Control": "public, max-age=86400" });
    return fs.createReadStream(filePath).pipe(res);
  }
  const notePost = p.match(/^\/api\/notes\/(.+)$/);
  if (notePost && req.method === "POST") {
    const body = await readBody(req);
    let data; try { data = JSON.parse(body); } catch { return send(res, 400, { error: "Bad JSON" }); }
    const name = String(data.name || "").trim();
    const password = String(data.password || "").trim();
    const text = String(data.text || "").trim().slice(0, 2000);
    if (!text && !(data.attachments && data.attachments.length)) return send(res, 400, { error: "Note text or attachment is required." });
    const user = NOTES_USERS.find(u => u.name === name && (u.password === "" || u.password === password));
    if (!user) return send(res, 401, { error: "Wrong name or password." });
    const all = fs.existsSync(NOTES) ? readJSON(NOTES) : {};
    const id = notePost[1];
    if (!all[id]) all[id] = [];
    const attachments = Array.isArray(data.attachments) ? data.attachments.slice(0, 5).map(a => ({ url: String(a.url || ""), name: String(a.name || ""), type: String(a.type || "") })) : [];
    all[id].push({ name, text: text || "", at: new Date().toISOString(), ...(attachments.length ? { attachments } : {}) });
    fs.writeFileSync(NOTES, JSON.stringify(all));
    return send(res, 200, { ok: true });
  }
  return send(res, 404, { error: "Not found" });
}

function serveStatic(req, res, urlPath) {
  if (urlPath.endsWith("/")) urlPath += "index.html";
  const file = path.normalize(path.join(PUBLIC, urlPath));
  if (!file.startsWith(PUBLIC + path.sep)) return send(res, 403, "Forbidden", "text/plain");
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) return send(res, 404, "Not found", "text/plain");
    const ext = path.extname(file).toLowerCase();
    res.writeHead(200, {
      "Content-Type": TYPES[ext] || "application/octet-stream",
      "Content-Length": st.size,
      "Cache-Control": ext === ".html" ? "no-cache" : "public, max-age=300",
    });
    if (req.method === "HEAD") return res.end();
    fs.createReadStream(file).pipe(res);
  });
}

initStore();
http
  .createServer(async (req, res) => {
    let p;
    try { p = decodeURIComponent(new URL(req.url, "http://x").pathname); } catch { return send(res, 400, "Bad request", "text/plain"); }
    try {
      if (p === "/health") return send(res, 200, "ok", "text/plain");
      if (p.startsWith("/api/")) return await api(req, res, p);
      if (req.method !== "GET" && req.method !== "HEAD") return send(res, 405, "Method not allowed", "text/plain");
      return serveStatic(req, res, p);
    } catch (e) {
      console.error(e);
      if (!res.headersSent) send(res, 500, { error: "Server error" });
    }
  })
  .listen(PORT, () => {
    console.log(`Glass Works Tracker on port ${PORT}`);
    console.log(`Storage folder: ${STORE}${ON_VOLUME ? "" : "  (WARNING: not a volume, uploads will be lost on redeploy)"}`);
    if (!UPLOAD_KEY) console.log("UPLOAD_KEY not set: saving trackers from the page is switched off");
  });
