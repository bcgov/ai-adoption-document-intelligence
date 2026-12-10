#!/usr/bin/env node
import { randomBytes } from "node:crypto";
// Release smoke test for one integrator's flow: upload -> poll -> OCR, against a deployed instance.
// Leaves nothing behind: every document and the workflow copy it creates are deleted at the end.
// Exit code 0 = pass, 1 = fail. The only output is the report (stdout, --report file, job summary).
//
// Env: DIP_API_URL, DIP_API_KEY (group key; never printed), DIP_GROUP_ID.
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import * as mupdf from "mupdf";
import { PDFDocument, rgb, StandardFonts } from "pdf-lib";
import sharp from "sharp";

const here = new URL(".", import.meta.url);
const contract = JSON.parse(
  readFileSync(new URL("contract.json", here), "utf8"),
);
const workflowConfig = JSON.parse(
  readFileSync(new URL("fixtures/ocr-only-minimal.json", here), "utf8"),
);

const BASE = (process.env.DIP_API_URL ?? "").replace(/\/+$/, "");
const KEY = process.env.DIP_API_KEY ?? "";
const GROUP = process.env.DIP_GROUP_ID ?? "";
if (!BASE || !KEY || !GROUP) {
  console.error("DIP_API_URL, DIP_API_KEY and DIP_GROUP_ID are required");
  process.exit(1);
}
const reportPath = process.argv.includes("--report")
  ? process.argv[process.argv.indexOf("--report") + 1]
  : undefined;

const FINAL = [
  "complete",
  "awaiting_review",
  "failed",
  "conversion_failed",
  "rejected",
];
const RUN_ID = randomBytes(4).toString("hex");
const TOKEN = "RELEASE SMOKE TEST";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const results = [];
const createdDocs = new Set();
let workflow;

const startedAt = Date.now();
/** Writes a progress line to stderr so the stdout report stays clean. */
function say(msg) {
  const s = Math.round((Date.now() - startedAt) / 1000);
  process.stderr.write(`[${String(s).padStart(3)}s] ${msg}\n`);
}

/** Records one named check; never throws. */
async function check(name, fn) {
  say(`running: ${name}`);
  try {
    const detail = await fn();
    results.push({ name, pass: true, detail: detail ?? "" });
    say(`  pass: ${name}`);
  } catch (e) {
    results.push({ name, pass: false, detail: String(e.message ?? e) });
    say(`  FAIL: ${name}`);
  }
}
/** Makes text safe for one markdown table cell; backslashes first so the pipe escape is not undone. */
function tableCell(text) {
  return String(text)
    .replace(/\\/g, "\\\\")
    .replace(/\|/g, "\\|")
    .replace(/\n/g, " ");
}

function must(cond, msg) {
  if (!cond) throw new Error(msg);
}

/** HTTP call with 429 back-off. The key is only ever sent as a header. */
async function api(method, path, { body, key = KEY } = {}) {
  for (let attempt = 0; attempt < 6; attempt++) {
    const res = await fetch(`${BASE}${path}`, {
      method,
      headers: {
        ...(key ? { "x-api-key": key } : {}),
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(120_000),
    });
    if (res.status === 429) {
      await sleep((Number(res.headers.get("retry-after")) || 15) * 1000);
      continue;
    }
    const text = await res.text();
    let json;
    try {
      json = JSON.parse(text);
    } catch {
      json = undefined;
    }
    return { status: res.status, json, text };
  }
  throw new Error(`${method} ${path}: still rate limited after retries`);
}

function matchesType(v, t) {
  return t.split("|").some((x) => {
    if (x === "null") return v === null;
    if (x === "array") return Array.isArray(v);
    if (x === "object")
      return v !== null && typeof v === "object" && !Array.isArray(v);
    return typeof v === x;
  });
}
/** Every contract key must be present with the right type. */
function assertShape(obj, spec, label) {
  must(obj && typeof obj === "object", `${label}: not an object`);
  const bad = [];
  for (const [k, t] of Object.entries(spec)) {
    if (k.startsWith("_")) continue;
    if (!(k in obj)) bad.push(`${k} missing`);
    else if (!matchesType(obj[k], t)) bad.push(`${k} is not ${t}`);
  }
  must(bad.length === 0, `${label}: ${bad.join(", ")}`);
}

// ---- sample files -------------------------------------------------------
async function makePdf(pages, form = false) {
  const d = await PDFDocument.create();
  const font = await d.embedFont(StandardFonts.Helvetica);
  for (let i = 1; i <= pages; i++) {
    const p = d.addPage([612, 792]);
    p.drawText(`${TOKEN} PAGE ${i}`, { x: 50, y: 700, size: 24, font });
    if (form && i === 1) {
      [
        ["Name:", "Jane Test"],
        ["Date:", "2026-01-15"],
        ["Amount:", "$12.50"],
      ].forEach(([l, v], n) => {
        const y = 620 - n * 50;
        p.drawText(l, { x: 50, y, size: 14, font });
        p.drawRectangle({
          x: 140,
          y: y - 6,
          width: 250,
          height: 24,
          borderColor: rgb(0, 0, 0),
          borderWidth: 1,
        });
        p.drawText(v, { x: 148, y, size: 14, font });
      });
    }
  }
  return Buffer.from(await d.save());
}
function renderPng(pdf, scale = 2) {
  const doc = mupdf.Document.openDocument(pdf, "application/pdf");
  const pix = doc
    .loadPage(0)
    .toPixmap(
      mupdf.Matrix.scale(scale, scale),
      mupdf.ColorSpace.DeviceRGB,
      false,
      true,
    );
  return Buffer.from(pix.asPNG());
}
function encrypt(pdf) {
  const doc = mupdf.Document.openDocument(pdf, "application/pdf");
  return Buffer.from(
    doc
      .saveToBuffer(
        "encrypt=aes-256,user-password=secret,owner-password=owner-secret",
      )
      .asUint8Array(),
  );
}

// ---- document helpers ---------------------------------------------------
function uploadBody(file, extra = {}) {
  return {
    title: `smoke-${RUN_ID}-${file.name}`,
    file: file.bytes.toString("base64"),
    file_type: file.type,
    original_filename: file.name,
    workflow_slug: workflow.slug,
    ...extra,
  };
}
async function upload(file, extra) {
  const res = await api("POST", "/api/upload", {
    body: uploadBody(file, extra),
  });
  const id = res.json?.document?.id;
  if (id) createdDocs.add(id);
  return res;
}
async function waitFinal(id, timeoutMs, intervalMs) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const r = await api("GET", `/api/documents/${id}`);
    if (r.status === 200 && FINAL.includes(r.json?.status)) return r.json;
    if (Date.now() > end)
      throw new Error(
        `document ${id} not final after ${timeoutMs / 1000}s (status ${r.json?.status})`,
      );
    await sleep(intervalMs);
  }
}
async function pool(items, size, fn, onDone) {
  const out = new Array(items.length);
  let next = 0;
  let done = 0;
  await Promise.all(
    Array.from({ length: size }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i]).catch((e) => ({
          error: String(e.message ?? e),
        }));
        done++;
        onDone?.(items[i], out[i], done, items.length);
      }
    }),
  );
  return out;
}

// ---- main ---------------------------------------------------------------
async function run() {
  const pdf1 = await makePdf(1);
  const pdf5 = await makePdf(5);
  const png = renderPng(pdf1);
  // Two JPG sizes: the smaller one has failed intermittently on test.
  const smallJpg = await sharp(png).jpeg().toBuffer();
  const largeJpg = await sharp(renderPng(pdf1, 4))
    .jpeg({ quality: 92 })
    .toBuffer();
  const files = [
    { name: "one-page.pdf", type: "pdf", bytes: pdf1, pages: 1 },
    { name: "five-pages.pdf", type: "pdf", bytes: pdf5, pages: 5 },
    { name: "scan.jpg", type: "image", bytes: smallJpg, pages: 1 },
    { name: "scan-large.jpg", type: "image", bytes: largeJpg, pages: 1 },
    { name: "scan.png", type: "image", bytes: png, pages: 1 },
    { name: "form.pdf", type: "pdf", bytes: await makePdf(1, true), pages: 1 },
  ];
  say(
    `samples: ${files.map((f) => `${f.name} ${f.bytes.length} B`).join(", ")}`,
  );

  await check("setup: workflow copy created and valid", async () => {
    const cfg = structuredClone(workflowConfig);
    cfg.metadata.name = `release-smoke-${RUN_ID}`;
    const r = await api("POST", "/api/workflows", {
      body: {
        groupId: GROUP,
        name: cfg.metadata.name,
        description: "release smoke test",
        config: cfg,
      },
    });
    must(r.status === 201, `create workflow returned ${r.status}`);
    workflow = r.json?.workflow ?? r.json;
    must(workflow?.id && workflow?.slug, "response has no workflow id/slug");
    must(
      (r.json?.validation ?? workflow.validation)?.valid !== false,
      "workflow config is invalid",
    );
    return `slug ${workflow.slug}`;
  });
  if (!workflow) return;

  // Matrix: 5 inputs x {plain, markdown, layout, markdown+layout}
  const variants = [
    { label: "plain", extra: {}, markdown: false, layout: false },
    {
      label: "markdown",
      extra: { ctx_overrides: { outputFormat: "markdown" } },
      markdown: true,
      layout: false,
    },
    {
      label: "layout",
      extra: { model_id: "prebuilt-layout" },
      markdown: false,
      layout: true,
    },
    {
      label: "markdown+layout",
      extra: {
        model_id: "prebuilt-layout",
        ctx_overrides: { outputFormat: "markdown" },
      },
      markdown: true,
      layout: true,
    },
  ];
  const cases = files.flatMap((file) =>
    variants.map((v) => ({ file, v, name: `${file.name} [${v.label}]` })),
  );
  const matrixDocs = [];
  say(`running: matrix of ${cases.length} uploads, 5 at a time`);

  const outcomes = await pool(
    cases,
    5,
    async (c) => {
      const up = await upload(c.file, c.v.extra);
      must(
        up.status === 201,
        `upload returned ${up.status}: ${up.text.slice(0, 200)}`,
      );
      assertShape(up.json, contract.uploadResponse, "upload response");
      assertShape(up.json.document, contract.uploadDocument, "upload document");
      const id = up.json.document.id;
      const doc = await waitFinal(id, 6 * 60_000, 8_000);
      must(doc.status === "complete", `final status ${doc.status}`);
      assertShape(doc, contract.document, "document");
      const ocr = await api("GET", `/api/documents/${id}/ocr`);
      must(ocr.status === 200, `ocr returned ${ocr.status}`);
      assertShape(ocr.json, contract.ocrResponse, "ocr response");
      assertShape(ocr.json.ocr_result, contract.ocrResult, "ocr_result");
      const content = ocr.json.ocr_result.content;
      assertShape(content, contract.ocrContent, "ocr content");
      must(
        content.text.toUpperCase().includes("RELEASE SMOKE"),
        "extracted text lacks the expected words",
      );
      must(
        content.pages.length === c.file.pages,
        `expected ${c.file.pages} page(s), got ${content.pages.length}`,
      );
      if (c.v.markdown) {
        must(
          content.format === "markdown" &&
            typeof content.markdown === "string" &&
            content.markdown.length > 0,
          "markdown output missing",
        );
      } else {
        must(
          content.format === "text",
          `format ${content.format}, expected text`,
        );
      }
      if (c.file.name === "form.pdf" && c.v.layout) {
        must(
          content.text.includes("Jane Test") || content.text.includes("12.50"),
          "form field values not extracted",
        );
      }
      matrixDocs.push(id);
      return "";
    },
    (c, o, done, total) =>
      say(`  matrix ${done}/${total} ${o?.error ? "FAIL" : "pass"}: ${c.name}`),
  );
  cases.forEach((c, i) => {
    const o = outcomes[i];
    results.push({
      name: `matrix: ${c.name}`,
      pass: !o?.error,
      detail: o?.error ?? "",
    });
  });

  await check("password-protected PDF is rejected with a reason", async () => {
    const r = await upload({
      name: "locked.pdf",
      type: "pdf",
      bytes: encrypt(pdf1),
    });
    must(r.status === 422, `status ${r.status}, expected 422`);
    assertShape(r.json, contract.conversionFailed, "422 body");
    must(r.json.code === "password_protected", `code ${r.json.code}`);
    must(r.json.message.length > 0, "empty reason");
    must(
      r.json.document.status === "conversion_failed",
      `document status ${r.json.document.status}`,
    );
  });

  // Documented error responses
  const good = uploadBody(files[0]);
  const errs = [
    [
      "bad API key -> 401",
      () =>
        api("POST", "/api/upload", { body: good, key: "invalid-smoke-key" }),
      401,
    ],
    [
      "missing API key -> 401",
      () => api("POST", "/api/upload", { body: good, key: "" }),
      401,
    ],
    [
      "missing file -> 400",
      () => api("POST", "/api/upload", { body: { ...good, file: undefined } }),
      400,
    ],
    [
      "empty file -> 400",
      () => api("POST", "/api/upload", { body: { ...good, file: "" } }),
      400,
    ],
    [
      "unknown field -> 400",
      () => api("POST", "/api/upload", { body: { ...good, bogus: 1 } }),
      400,
    ],
    [
      "bad file_type -> 400",
      () =>
        api("POST", "/api/upload", { body: { ...good, file_type: "docx" } }),
      400,
    ],
    [
      "corrupt PDF -> 400",
      () =>
        api("POST", "/api/upload", {
          body: { ...good, file: Buffer.from("not a pdf").toString("base64") },
        }),
      400,
    ],
    [
      "unknown workflow slug -> 404",
      () =>
        api("POST", "/api/upload", {
          body: { ...good, workflow_slug: `nope-${RUN_ID}` },
        }),
      404,
    ],
    [
      "group_id of another group -> 403",
      () =>
        api("POST", "/api/upload", {
          body: { ...good, group_id: `other-${RUN_ID}` },
        }),
      403,
    ],
    [
      "unknown document -> 404",
      () => api("GET", `/api/documents/does-not-exist-${RUN_ID}`),
      404,
    ],
    [
      "unknown document OCR -> 404",
      () => api("GET", `/api/documents/does-not-exist-${RUN_ID}/ocr`),
      404,
    ],
  ];
  for (const [name, call, want] of errs) {
    await check(`errors: ${name}`, async () => {
      const r = await call();
      for (const id of [r.json?.document?.id]) if (id) createdDocs.add(id);
      must(r.status === want, `status ${r.status}, expected ${want}`);
      must(
        (r.json && "message" in r.json) || r.status === 401,
        "error body has no message",
      );
    });
  }

  // Load: 15 uploads at once
  await check("load: 15 simultaneous uploads all finish", async () => {
    const ups = await Promise.all(
      Array.from({ length: 15 }, () => upload(files[0])),
    );
    const bad = ups.filter((u) => u.status !== 201);
    must(
      bad.length === 0,
      `${bad.length} uploads failed (statuses ${bad.map((u) => u.status).join(",")})`,
    );
    const ids = ups.map((u) => u.json.document.id);
    const docs = await pool(ids, 15, (id) => waitFinal(id, 8 * 60_000, 12_000));
    const notDone = docs.filter((d) => d.error || d.status !== "complete");
    must(
      notDone.length === 0,
      `${notDone.length} of 15 not complete: ${notDone
        .map((d) => d.error ?? d.status)
        .slice(0, 3)
        .join("; ")}`,
    );
  });

  // Clean-up behaviour: files purged, document view 410, OCR still returned
  await check(
    "clean-up: files removed after processing, OCR text still returned",
    async () => {
      const ids = new Set(matrixDocs);
      must(ids.size > 0, "no completed matrix documents to check");
      const end = Date.now() + 6 * 60_000;
      let pending = [...ids];
      while (pending.length && Date.now() < end) {
        const r = await api(
          "GET",
          `/api/documents?group_id=${encodeURIComponent(GROUP)}&limit=200`,
        );
        must(r.status === 200, `list returned ${r.status}`);
        const purged = new Set(
          r.json.documents.filter((d) => d.purged_at).map((d) => d.id),
        );
        pending = pending.filter((id) => !purged.has(id));
        if (pending.length) await sleep(20_000);
      }
      must(
        pending.length === 0,
        `${pending.length} document(s) not purged in time`,
      );
      const sample = [...ids][0];
      for (const p of ["view", "download"]) {
        const r = await api("GET", `/api/documents/${sample}/${p}`);
        must(r.status === 410, `/${p} returned ${r.status}, expected 410`);
      }
      const ocr = await api("GET", `/api/documents/${sample}/ocr`);
      must(
        ocr.status === 200 && ocr.json?.ocr_result?.content?.text,
        "OCR text not returned after purge",
      );
    },
  );
}

/** Removes everything the run created. Failures here fail the run. */
async function cleanup() {
  await check("clean-up of this run: documents deleted", async () => {
    let left = 0;
    for (const id of createdDocs) {
      let done = false;
      for (let i = 0; i < 12 && !done; i++) {
        const r = await api("DELETE", `/api/documents/${id}`);
        if (r.status === 204 || r.status === 404) done = true;
        else if (r.status === 409) await sleep(10_000);
        else break;
      }
      if (!done) left++;
    }
    must(left === 0, `${left} document(s) could not be deleted`);
    return `${createdDocs.size} deleted`;
  });
  if (workflow?.id) {
    await check("clean-up of this run: workflow copy deleted", async () => {
      const r = await api("DELETE", `/api/workflows/${workflow.id}`);
      must(r.status === 204 || r.status === 404, `delete returned ${r.status}`);
    });
  }
}

const started = Date.now();
try {
  await run();
} catch (e) {
  results.push({
    name: "unexpected error",
    pass: false,
    detail: String(e.message ?? e),
  });
} finally {
  await cleanup();
}

const failed = results.filter((r) => !r.pass);
const lines = [
  `# Release smoke test: ${failed.length ? "FAIL" : "PASS"}`,
  "",
  `- Target: ${new URL(BASE).host}`,
  `- Run: ${new Date(started).toISOString()} (${Math.round((Date.now() - started) / 1000)}s)`,
  `- Checks: ${results.length - failed.length} passed, ${failed.length} failed`,
  "",
  "| Result | Check | Detail |",
  "| --- | --- | --- |",
  ...results.map(
    (r) =>
      `| ${r.pass ? "pass" : "FAIL"} | ${tableCell(r.name)} | ${tableCell(r.detail)} |`,
  ),
  "",
];
const report = lines.join("\n");
console.log(report);
if (reportPath) writeFileSync(reportPath, report);
if (process.env.GITHUB_STEP_SUMMARY)
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, report);
process.exit(failed.length ? 1 : 0);
