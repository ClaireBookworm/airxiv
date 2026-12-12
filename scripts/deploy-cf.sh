#!/usr/bin/env bash
set -euo pipefail

# Fail-closed Cloudflare provisioning & deployment for AI-RXIV
# Required env: CLOUDFLARE_API_TOKEN, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_ENDPOINT, RESEND_API_KEY
# Optional env: CLOUDFLARE_ACCOUNT_ID (auto-resolved during preflight if unset), INGEST_API_KEY, ALLOW_NO_EMAIL=true

cd "$(dirname "$0")/.."
export WRANGLER_HIDE_BANNER=true
export CI=true

WORKER_NAME="ai-rxiv"
D1_NAME="ai-rxiv-db"
R2_BUCKET="ai-rxiv-pdfs"
KV_SESSIONS_TITLE="ai-rxiv-SESSIONS_KV"
KV_CACHE_TITLE="ai-rxiv-CACHE_KV"
QUEUE_NAME="ai-rxiv-ingest-queue"
DLQ_NAME="ai-rxiv-ingest-dlq"

# Preflight checks BEFORE any remote mutation!
node -e '
const [maj, min] = process.versions.node.split(".").map(Number);
if (maj < 22 || (maj === 22 && min < 18)) {
  console.error("ERROR: Node.js >= 22.18 is required for backfill-pdf-etags.mjs (found " + process.versions.node + ")");
  process.exit(1);
}
'
if [[ -z "${CLOUDFLARE_API_TOKEN:-}" ]]; then
  echo "ERROR: CLOUDFLARE_API_TOKEN is not set." >&2
  exit 1
fi
if [[ -z "${R2_ACCESS_KEY_ID:-}" || -z "${R2_SECRET_ACCESS_KEY:-}" || -z "${R2_ENDPOINT:-}" ]]; then
  echo "ERROR: R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, and R2_ENDPOINT are required to verify remote pdf_etag coverage before deploy." >&2
  exit 1
fi
if [[ -z "${RESEND_API_KEY:-}" && "${ALLOW_NO_EMAIL:-false}" != "true" ]]; then
  echo "ERROR: RESEND_API_KEY is required so password recovery & verification email work in production (set ALLOW_NO_EMAIL=true to override)." >&2
  exit 1
fi

echo "==> 1. Verifying Cloudflare authentication, unambiguous account ID, and R2 endpoint/bucket credentials"
WHOAMI_OUT=$(npx wrangler whoami)
echo "$WHOAMI_OUT"
ALL_ACCOUNT_IDS=$(echo "$WHOAMI_OUT" | grep -Eo '[0-9a-f]{32}' | sort -u || true)
ACCOUNT_COUNT=$(echo "$ALL_ACCOUNT_IDS" | grep -cE '^[0-9a-f]{32}$' || true)
if [[ -z "${CLOUDFLARE_ACCOUNT_ID:-}" ]]; then
  if [[ "$ACCOUNT_COUNT" -eq 1 ]]; then
    CLOUDFLARE_ACCOUNT_ID=$(echo "$ALL_ACCOUNT_IDS" | head -n 1)
    export CLOUDFLARE_ACCOUNT_ID
  else
    echo "ERROR: Ambiguous Cloudflare account selection (found ${ACCOUNT_COUNT} accounts). Export CLOUDFLARE_ACCOUNT_ID explicitly!" >&2
    exit 1
  fi
fi
if [[ ! "${CLOUDFLARE_ACCOUNT_ID:-}" =~ ^[0-9a-f]{32}$ ]]; then
  echo "ERROR: Invalid 32-hex CLOUDFLARE_ACCOUNT_ID!" >&2
  exit 1
fi
if ! echo "$ALL_ACCOUNT_IDS" | grep -Fxq "$CLOUDFLARE_ACCOUNT_ID"; then
  echo "ERROR: CLOUDFLARE_ACCOUNT_ID (${CLOUDFLARE_ACCOUNT_ID}) is not authorized by the active CLOUDFLARE_API_TOKEN!" >&2
  exit 1
fi
# Verify R2_ENDPOINT matches the EXACT official default-jurisdiction Cloudflare R2 S3 hostname matching wrangler.jsonc!
CLOUDFLARE_ACCOUNT_ID="$CLOUDFLARE_ACCOUNT_ID" R2_ENDPOINT="$R2_ENDPOINT" node -e '
const u = new URL(process.env.R2_ENDPOINT);
const acct = process.env.CLOUDFLARE_ACCOUNT_ID.toLowerCase();
const expectedHost = `${acct}.r2.cloudflarestorage.com`;
if (u.protocol !== "https:" || u.port !== "" || u.hostname.toLowerCase() !== expectedHost) {
  console.error("ERROR: R2_ENDPOINT must be the exact default-jurisdiction Cloudflare R2 S3 origin matching the Worker binding!", { endpoint: process.env.R2_ENDPOINT, expectedHost });
  process.exit(1);
}
console.log("    Account ID & default-jurisdiction R2 S3 origin verified: " + u.origin);
'

echo "==> 2. Provisioning D1 database (${D1_NAME})"
D1_ID=$(npx wrangler d1 list --json | D1_NAME="$D1_NAME" node -e "
  const d = JSON.parse(require('fs').readFileSync(0, 'utf8'));
  const m = d.find(x => x.name === process.env.D1_NAME);
  if (m && m.uuid) process.stdout.write(m.uuid);
")
if [[ -z "$D1_ID" ]]; then
  npx wrangler d1 create "$D1_NAME"
  D1_ID=$(npx wrangler d1 list --json | D1_NAME="$D1_NAME" node -e "
    const d = JSON.parse(require('fs').readFileSync(0, 'utf8'));
    const m = d.find(x => x.name === process.env.D1_NAME);
    if (m && m.uuid) process.stdout.write(m.uuid);
  ")
fi
if [[ ! "$D1_ID" =~ ^[0-9a-f-]{36}$ ]]; then
  echo "ERROR: Failed to resolve valid UUID for D1 database ${D1_NAME} (got: '$D1_ID')" >&2
  exit 1
fi
echo "    D1 ${D1_NAME} ID: $D1_ID"

echo "==> 3. Provisioning R2 bucket (${R2_BUCKET}) + CORS & staging/ lifecycle"
R2_LIST=$(npx wrangler r2 bucket list)
if ! echo "$R2_LIST" | grep -Fq "name:           ${R2_BUCKET}" && ! echo "$R2_LIST" | grep -Eq "(^|[[:space:]])${R2_BUCKET}([[:space:]]|$)"; then
  npx wrangler r2 bucket create "$R2_BUCKET"
  R2_LIST=$(npx wrangler r2 bucket list)
fi
echo "$R2_LIST" | grep -Eq "(^|[[:space:]])${R2_BUCKET}([[:space:]]|$)" || {
  echo "ERROR: Failed to verify R2 bucket ${R2_BUCKET}" >&2
  exit 1
}
# Best-effort R2 CORS & 1-day staging/ expiry lifecycle (requires Workers/R2 API permission)
CORS_TMP=$(mktemp)
cat >"$CORS_TMP" <<'CORSJSON'
{
  "rules": [
    {
      "allowed": {
        "origins": ["*"],
        "methods": ["PUT", "GET", "HEAD"],
        "headers": ["Content-Type", "Content-Length", "If-None-Match", "If-Range", "Range"]
      },
      "exposeHeaders": ["ETag", "Content-Length", "Content-Range"],
      "maxAgeSeconds": 3600
    }
  ]
}
CORSJSON
npx wrangler r2 bucket cors set "$R2_BUCKET" --file "$CORS_TMP" --force
rm -f "$CORS_TMP"
CLOUDFLARE_ACCOUNT_ID="$CLOUDFLARE_ACCOUNT_ID" CLOUDFLARE_API_TOKEN="$CLOUDFLARE_API_TOKEN" R2_BUCKET="$R2_BUCKET" node -e '
(async () => {
  const url = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(process.env.CLOUDFLARE_ACCOUNT_ID)}/r2/buckets/${encodeURIComponent(process.env.R2_BUCKET)}/cors`;
  const res = await fetch(url, { headers: { Authorization: `Bearer ${process.env.CLOUDFLARE_API_TOKEN}` }, redirect: "error" });
  const data = await res.json();
  const rules = data?.result?.rules ?? [];
  const hasPut = rules.some((r) => Array.isArray(r?.allowed?.methods) && r.allowed.methods.includes("PUT") && Array.isArray(r?.allowed?.origins) && r.allowed.origins.length > 0);
  if (!res.ok || !data?.success || !hasPut) {
    console.error("ERROR: R2 bucket CORS verification failed — presigned browser PUTs would fail!", res.status, JSON.stringify(data?.errors ?? rules).slice(0, 300));
    process.exit(1);
  }
  console.log("    R2 CORS policy verified via API (PUT/GET/HEAD enabled)");
})().catch((e) => { console.error(e); process.exit(1); });
'
LIFECYCLE_CUR=$(npx wrangler r2 bucket lifecycle list "$R2_BUCKET" 2>&1 || true)
if ! echo "$LIFECYCLE_CUR" | grep -q "expire-staging-1d"; then
  npx wrangler r2 bucket lifecycle add "$R2_BUCKET" "expire-staging-1d" "staging/" --expire-days 1 --force
fi
if ! echo "$LIFECYCLE_CUR" | grep -q "abort-incomplete-multipart-1d"; then
  npx wrangler r2 bucket lifecycle add "$R2_BUCKET" "abort-incomplete-multipart-1d" "" --abort-multipart-days 1 --force
fi
# Structured JSON verification via Cloudflare R2 Lifecycle REST API (immune to CLI table wrapping/formatting!)
CLOUDFLARE_ACCOUNT_ID="$CLOUDFLARE_ACCOUNT_ID" CLOUDFLARE_API_TOKEN="$CLOUDFLARE_API_TOKEN" R2_BUCKET="$R2_BUCKET" node -e '
(async () => {
  const url = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(process.env.CLOUDFLARE_ACCOUNT_ID)}/r2/buckets/${encodeURIComponent(process.env.R2_BUCKET)}/lifecycle`;
  const res = await fetch(url, { headers: { Authorization: `Bearer ${process.env.CLOUDFLARE_API_TOKEN}` } });
  const data = await res.json();
  if (!res.ok || !data?.success || !Array.isArray(data?.result?.rules)) {
    console.error("ERROR: Failed to fetch structured R2 lifecycle JSON:", res.status, JSON.stringify(data?.errors ?? data).slice(0, 300));
    process.exit(1);
  }
  const rules = data.result.rules;
  // Guard EVERY enabled deleteObjectsTransition against overlapping permanent manuscript namespaces (empty prefix, pdf/, src/, uploads/)!
  for (const r of rules) {
    if (r?.enabled === true && r?.deleteObjectsTransition) {
      const pfx = String(r.conditions?.prefix ?? "");
      if (!pfx.startsWith("staging/")) {
        console.error("ERROR: Dangerous enabled R2 deleteObjectsTransition covers non-staging prefix!", { id: r.id, prefix: pfx });
        process.exit(1);
      }
    }
  }
  const staging = rules.find((r) => r.id === "expire-staging-1d");
  const abort = rules.find((r) => r.id === "abort-incomplete-multipart-1d");
  const stagingOk = Boolean(
    staging &&
    staging.enabled === true &&
    staging.conditions?.prefix === "staging/" &&
    staging.deleteObjectsTransition?.condition?.type === "Age" &&
    Number(staging.deleteObjectsTransition?.condition?.maxAge) === 86400
  );
  const abortOk = Boolean(
    abort &&
    abort.enabled === true &&
    !abort.deleteObjectsTransition &&
    (!abort.conditions?.prefix || abort.conditions.prefix === "") &&
    abort.abortMultipartUploadsTransition?.condition?.type === "Age" &&
    Number(abort.abortMultipartUploadsTransition?.condition?.maxAge) === 86400
  );
  if (!stagingOk || !abortOk) {
    console.error("ERROR: R2 lifecycle rules failed structured API verification!", { staging, abort });
    process.exit(1);
  }
  console.log("    R2 lifecycle verified via API: expire-staging-1d (staging/, 86400s), abort-incomplete-multipart-1d (86400s, no delete), and 0 rules threatening permanent prefixes");
})().catch((e) => { console.error(e); process.exit(1); });
'
# Verify bucket is NOT publicly exposed (neither managed r2.dev nor custom domain!) AND run signed S3 PUT -> CopyObject -> HEAD -> DELETE round-trip!
CLOUDFLARE_ACCOUNT_ID="$CLOUDFLARE_ACCOUNT_ID" CLOUDFLARE_API_TOKEN="$CLOUDFLARE_API_TOKEN" R2_BUCKET="$R2_BUCKET" \
R2_ENDPOINT="$R2_ENDPOINT" R2_ACCESS_KEY_ID="$R2_ACCESS_KEY_ID" R2_SECRET_ACCESS_KEY="$R2_SECRET_ACCESS_KEY" node -e '
const crypto = require("node:crypto");
(async () => {
  const acct = encodeURIComponent(process.env.CLOUDFLARE_ACCOUNT_ID);
  const bkt = encodeURIComponent(process.env.R2_BUCKET);
  const cfHdrs = { Authorization: `Bearer ${process.env.CLOUDFLARE_API_TOKEN}` };

  // 1. Verify managed r2.dev public access is DISABLED
  const mRes = await fetch(`https://api.cloudflare.com/client/v4/accounts/${acct}/r2/buckets/${bkt}/domains/managed`, { headers: cfHdrs, redirect: "error" });
  const mData = await mRes.json();
  if (!mRes.ok || !mData?.success) {
    console.error("ERROR: Failed to inspect R2 managed public domain state:", mRes.status, JSON.stringify(mData?.errors ?? mData).slice(0, 300));
    process.exit(1);
  }
  if (mData.result?.enabled === true) {
    console.error("ERROR: R2 bucket has public r2.dev access ENABLED! Disable public access before deploying.");
    process.exit(1);
  }

  // 2. Verify NO enabled custom domains expose the manuscript bucket publicly
  const cRes = await fetch(`https://api.cloudflare.com/client/v4/accounts/${acct}/r2/buckets/${bkt}/domains/custom`, { headers: cfHdrs, redirect: "error" });
  const cData = await cRes.json();
  if (!cRes.ok || !cData?.success) {
    console.error("ERROR: Failed to inspect R2 custom domains:", cRes.status, JSON.stringify(cData?.errors ?? cData).slice(0, 300));
    process.exit(1);
  }
  const activeCustom = (cData.result?.domains ?? []).filter((d) => d.enabled !== false);
  if (activeCustom.length > 0) {
    console.error("ERROR: R2 manuscript bucket has active public custom domain(s)! Unauthenticated reads would bypass Worker visibility checks:", activeCustom.map((d) => d.domain));
    process.exit(1);
  }

  // 3. Verify live S3 PUT -> CopyObject -> HEAD -> DELETE write permissions on the exact bucket (redirect: error)
  const u = new URL(process.env.R2_ENDPOINT);
  const sha = (v) => crypto.createHash("sha256").update(v).digest("hex");
  const hmac = (k, d) => crypto.createHmac("sha256", k).update(d).digest();
  const s3Fetch = async (method, key, body = "", extraHdrs = {}) => {
    const now = new Date();
    const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
    const dateStamp = amzDate.slice(0, 8);
    const payloadHash = sha(body);
    const canonicalUri = `/${encodeURIComponent(process.env.R2_BUCKET)}/${key.split("/").map(encodeURIComponent).join("/")}`;
    const hdrMap = new Map([["host", u.host], ["x-amz-content-sha256", payloadHash], ["x-amz-date", amzDate]]);
    for (const [k, v] of Object.entries(extraHdrs)) hdrMap.set(k.toLowerCase(), String(v));
    const sorted = [...hdrMap.keys()].sort();
    const canonicalHeaders = sorted.map((k) => `${k}:${hdrMap.get(k).trim()}\n`).join("");
    const signedHeaders = sorted.join(";");
    const canonicalRequest = [method, canonicalUri, "", canonicalHeaders, signedHeaders, payloadHash].join("\n");
    const scope = `${dateStamp}/auto/s3/aws4_request`;
    const stringToSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha(canonicalRequest)].join("\n");
    const kSigning = hmac(hmac(hmac(hmac("AWS4" + process.env.R2_SECRET_ACCESS_KEY, dateStamp), "auto"), "s3"), "aws4_request");
    const sig = crypto.createHmac("sha256", kSigning).update(stringToSign).digest("hex");
    const headers = {};
    for (const [k, v] of hdrMap) if (k !== "host") headers[k] = v;
    headers.Authorization = `AWS4-HMAC-SHA256 Credential=${process.env.R2_ACCESS_KEY_ID}/${scope}, SignedHeaders=${signedHeaders}, Signature=${sig}`;
    return fetch(`${u.origin}${canonicalUri}`, { method, headers, body: method === "PUT" && body ? body : undefined, redirect: "error" });
  };

  const probeId = crypto.randomBytes(8).toString("hex");
  const kSrc = `staging/_deploy_probe_${probeId}_src.txt`;
  // Probe BOTH real production destination namespaces (`pdf/` AND `src/`) with production precondition header!
  const kDstPdf = `pdf/_deploy_probe_${probeId}_dst.pdf`;
  const kDstSrc = `src/_deploy_probe_${probeId}_dst.tar.gz`;
  let probeErr = null;
  try {
    const putR = await s3Fetch("PUT", kSrc, "ai-rxiv-probe", { "content-type": "text/plain" });
    if (!putR.ok) throw new Error("Probe PUT failed HTTP " + putR.status);
    const copyHeader = `/${encodeURIComponent(process.env.R2_BUCKET)}/${kSrc.split("/").map(encodeURIComponent).join("/")}`;
    for (const kDst of [kDstPdf, kDstSrc]) {
      const copyR = await s3Fetch("PUT", kDst, "", {
        "x-amz-copy-source": copyHeader,
        "cf-copy-destination-if-none-match": "*",
      });
      if (!copyR.ok) throw new Error(`Probe CopyObject (${kDst}) failed HTTP ` + copyR.status);
      const headR = await s3Fetch("HEAD", kDst);
      if (!headR.ok) throw new Error(`Probe HEAD (${kDst}) failed HTTP ` + headR.status);
    }
  } catch (e) {
    probeErr = e;
  }
  // Explicitly verify ALL THREE deletes succeed AND all objects are confirmed absent (catches prefix retention locks!)
  const delSrc = await s3Fetch("DELETE", kSrc);
  const delPdf = await s3Fetch("DELETE", kDstPdf);
  const delArc = await s3Fetch("DELETE", kDstSrc);
  if (probeErr) throw probeErr;
  if (!delSrc.ok || !delPdf.ok || !delArc.ok) {
    throw new Error(`Probe DELETE failed (staging=${delSrc.status}, pdf=${delPdf.status}, src=${delArc.status}) — check R2 bucket lock / permissions!`);
  }
  const [vSrc, vPdf, vArc] = await Promise.all([
    s3Fetch("HEAD", kSrc),
    s3Fetch("HEAD", kDstPdf),
    s3Fetch("HEAD", kDstSrc),
  ]);
  if (vSrc.status !== 404 || vPdf.status !== 404 || vArc.status !== 404) {
    throw new Error(`Probe objects still present after DELETE (staging=${vSrc.status}, pdf=${vPdf.status}, src=${vArc.status})!`);
  }
  console.log("    R2 privacy (0 public domains) & S3 staging->(pdf/,src/) CopyObject+If-None-Match+DELETE+404 verified!");
})().catch((e) => { console.error(e); process.exit(1); });
'

echo "==> 4. Provisioning exact-matched KV namespaces (${KV_SESSIONS_TITLE}, ${KV_CACHE_TITLE})"
resolve_kv_id() {
  local exact_title="$1"
  npx wrangler kv namespace list | EXACT_TITLE="$exact_title" node -e "
    const d = JSON.parse(require('fs').readFileSync(0, 'utf8'));
    const matches = d.filter(x => x.title === process.env.EXACT_TITLE);
    if (matches.length === 1 && matches[0].id) {
      process.stdout.write(matches[0].id);
    } else if (matches.length > 1) {
      console.error('Ambiguous KV namespace title: ' + process.env.EXACT_TITLE);
      process.exit(2);
    }
  "
}

SESSIONS_ID=$(resolve_kv_id "$KV_SESSIONS_TITLE")
if [[ -z "$SESSIONS_ID" ]]; then
  npx wrangler kv namespace create "$KV_SESSIONS_TITLE"
  SESSIONS_ID=$(resolve_kv_id "$KV_SESSIONS_TITLE")
fi

CACHE_ID=$(resolve_kv_id "$KV_CACHE_TITLE")
if [[ -z "$CACHE_ID" ]]; then
  npx wrangler kv namespace create "$KV_CACHE_TITLE"
  CACHE_ID=$(resolve_kv_id "$KV_CACHE_TITLE")
fi

if [[ ! "$SESSIONS_ID" =~ ^[0-9a-f]{32}$ || ! "$CACHE_ID" =~ ^[0-9a-f]{32}$ ]]; then
  echo "ERROR: Failed to resolve valid 32-hex KV namespace IDs (SESSIONS_ID='$SESSIONS_ID', CACHE_ID='$CACHE_ID')" >&2
  exit 1
fi
echo "    SESSIONS_KV ID: $SESSIONS_ID"
echo "    CACHE_KV ID:    $CACHE_ID"

echo "==> 5. Provisioning Cloudflare Queues (${DLQ_NAME} + ${QUEUE_NAME}) [fail-closed]"
QUEUE_LIST=$(npx wrangler queues list 2>/dev/null || true)
if ! echo "$QUEUE_LIST" | grep -Fq "$DLQ_NAME"; then
  npx wrangler queues create "$DLQ_NAME"
fi
if ! echo "$QUEUE_LIST" | grep -Fq "$QUEUE_NAME"; then
  npx wrangler queues create "$QUEUE_NAME"
fi
QUEUE_LIST_VERIFIED=$(npx wrangler queues list)
echo "$QUEUE_LIST_VERIFIED" | grep -Fq "$DLQ_NAME" || { echo "ERROR: DLQ ${DLQ_NAME} missing!" >&2; exit 1; }
echo "$QUEUE_LIST_VERIFIED" | grep -Fq "$QUEUE_NAME" || { echo "ERROR: Queue ${QUEUE_NAME} missing!" >&2; exit 1; }
echo "    Queues verified: ${QUEUE_NAME} (DLQ: ${DLQ_NAME})"

echo "==> 6. Generating verified deployment config in wrangler.jsonc"
D1_ID="$D1_ID" SESSIONS_ID="$SESSIONS_ID" CACHE_ID="$CACHE_ID" \
WORKER_NAME="$WORKER_NAME" D1_NAME="$D1_NAME" R2_BUCKET="$R2_BUCKET" QUEUE_NAME="$QUEUE_NAME" DLQ_NAME="$DLQ_NAME" \
node -e '
const fs = require("fs");
const cfg = JSON.parse(fs.readFileSync("wrangler.jsonc", "utf8"));
cfg.name = process.env.WORKER_NAME;
cfg.preview_urls = false;
cfg.d1_databases[0].database_name = process.env.D1_NAME;
cfg.d1_databases[0].database_id = process.env.D1_ID;
cfg.r2_buckets[0].bucket_name = process.env.R2_BUCKET;
cfg.vars.R2_BUCKET_NAME = process.env.R2_BUCKET;
cfg.kv_namespaces.find(k => k.binding === "SESSIONS_KV").id = process.env.SESSIONS_ID;
cfg.kv_namespaces.find(k => k.binding === "CACHE_KV").id = process.env.CACHE_ID;
cfg.queues = {
  producers: [{ binding: "INGEST_QUEUE", queue: process.env.QUEUE_NAME }],
  consumers: [{
    queue: process.env.QUEUE_NAME,
    max_batch_size: 1,
    max_batch_timeout: 5,
    max_retries: 5,
    dead_letter_queue: process.env.DLQ_NAME
  }]
};
fs.writeFileSync("wrangler.jsonc", JSON.stringify(cfg, null, 2) + "\n");
'

echo "==> 7. Verifying bundle & assets via dry-run before applying remote migrations"
npx wrangler deploy --dry-run

echo "==> 8. Applying remote D1 migrations & asserting required schema columns/tables"
CI=true npx wrangler d1 migrations apply "$D1_NAME" --remote
CLOUDFLARE_ACCOUNT_ID="$CLOUDFLARE_ACCOUNT_ID" CLOUDFLARE_API_TOKEN="$CLOUDFLARE_API_TOKEN" D1_ID="$D1_ID" node -e '
(async () => {
  const url = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(process.env.CLOUDFLARE_ACCOUNT_ID)}/d1/database/${encodeURIComponent(process.env.D1_ID)}/query`;
  const q = async (sql) => {
    const res = await fetch(url, {
      method: "POST",
      headers: { Authorization: `Bearer ${process.env.CLOUDFLARE_API_TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify({ sql }),
    });
    const d = await res.json();
    if (!res.ok || !d?.success || !d.result?.[0]?.success) throw new Error("Schema assert failed: " + JSON.stringify(d));
    return d.result[0].results;
  };
  const cols = (await q("PRAGMA table_info(paper_versions)")).map((r) => r.name);
  if (!cols.includes("ai_models_json") || !cols.includes("val_lease_token") || !cols.includes("pdf_etag")) {
    throw new Error("Missing required paper_versions columns: " + JSON.stringify(cols));
  }
  const cleanup = await q("SELECT pdf_state, count(*) AS n FROM byline_corrections GROUP BY pdf_state");
  console.log("    Byline corrections by PDF state", cleanup);
  const sciscape = await q("SELECT state, count(*) AS n FROM sciscape_pdf_jobs GROUP BY state");
  console.log("    SciScape PDFs by state", sciscape);
  const sync = await q("SELECT state, count(*) AS n FROM sciscape_catalog GROUP BY state");
  console.log("    SciScape catalog by state", sync);
  const jobCols = (await q("PRAGMA table_info(ingest_jobs)")).map((r) => r.name);
  if (!jobCols.includes("broker_managed")) {
    throw new Error("Missing required ingest_jobs.broker_managed column: " + JSON.stringify(jobCols));
  }
  const tbls = (await q("SELECT name FROM sqlite_master WHERE type = '\''table'\'' AND name IN ('\''paper_listings'\'', '\''paper_set_index'\'', '\''category_published_counts'\'', '\''backfill_checkpoints'\'')")).map((r) => r.name);
  if (tbls.length !== 4) {
    throw new Error("Missing required scale tables: " + JSON.stringify(tbls));
  }
  const plCols = (await q("PRAGMA table_info(paper_listings)")).map((r) => r.name);
  if (!plCols.includes("yymm")) {
    throw new Error("Missing required paper_listings column: yymm");
  }
  const idxs = (await q("SELECT name FROM sqlite_master WHERE type = '\''index'\'' AND name IN ('\''idx_pv_unpinned_valid'\'', '\''idx_pl_subj_yymm'\'')")).map((r) => r.name);
  if (!idxs.includes("idx_pv_unpinned_valid") || !idxs.includes("idx_pl_subj_yymm")) {
    throw new Error("Missing required indexes idx_pv_unpinned_valid or idx_pl_subj_yymm");
  }
  console.log("    Remote D1 schema verified: val_lease_token, pdf_etag, broker_managed, paper_listings.yymm, idx_pv_unpinned_valid, idx_pl_subj_yymm, paper_set_index, category_published_counts, backfill_checkpoints");
})().catch((e) => { console.error(e); process.exit(1); });
'

echo "==> 8b. Backfilling & cryptographically verifying pdf_etag pins BEFORE cutover (fail-closed gate, deferring checkpoint until post-cutover drain)"
D1_DB_NAME="$D1_NAME" D1_DB_ID="$D1_ID" R2_BUCKET_NAME="$R2_BUCKET" node scripts/backfill-pdf-etags.mjs --defer-checkpoint

echo "==> 9. Deploying Worker + Static Assets + Secrets ATOMICALLY in a single Worker version"
SECRETS_TMP=$(umask 077 && mktemp)
trap 'rm -f "$SECRETS_TMP"' EXIT
SECRETS_TMP="$SECRETS_TMP" node -e '
const fs = require("node:fs");
const out = {
  R2_ACCESS_KEY_ID: process.env.R2_ACCESS_KEY_ID,
  R2_SECRET_ACCESS_KEY: process.env.R2_SECRET_ACCESS_KEY,
  R2_ENDPOINT: process.env.R2_ENDPOINT,
};
if (process.env.INGEST_API_KEY) out.INGEST_API_KEY = process.env.INGEST_API_KEY;
if (process.env.RESEND_API_KEY) out.RESEND_API_KEY = process.env.RESEND_API_KEY;
fs.writeFileSync(process.env.SECRETS_TMP, JSON.stringify(out), { mode: 0o600 });
'
npx wrangler deploy --secrets-file "$SECRETS_TMP"
rm -f "$SECRETS_TMP"
trap - EXIT

echo "==> 10. Immediate post-cutover ETag catch-up, then 10s outgoing-isolate drain + final metadata/ETag seal"
D1_DB_NAME="$D1_NAME" D1_DB_ID="$D1_ID" R2_BUCKET_NAME="$R2_BUCKET" node scripts/backfill-pdf-etags.mjs --etag-only
sleep 10
D1_DB_NAME="$D1_NAME" D1_DB_ID="$D1_ID" R2_BUCKET_NAME="$R2_BUCKET" node scripts/backfill-pdf-etags.mjs

echo "==> DEPLOYMENT COMPLETE!"
