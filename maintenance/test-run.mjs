import assert from "node:assert/strict"
import { createServer } from "node:http"
import { spawn } from "node:child_process"
import { createHash } from "node:crypto"

if (!(process.env.DATABASE_URL ?? "").includes("zahalab_trash_test") || !(process.env.DATABASE_URL ?? "").includes("55432")) {
  throw new Error("Only isolated PostgreSQL zahalab_trash_test:55432 is allowed")
}

const objects = new Map([["/source/uploads/test.txt", Buffer.from("isolated attachment")]])
const modifiedAt = new Map()
const alerts = []
let failPurge = false
let failReal = false
let failPost = false
let purged = false
const purgeRequests = []
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex")

// The AWS list operation uses a bucket-level GET with a query string.
const s3 = createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://localhost")
  const key = decodeURIComponent(url.pathname)
  if (req.method === "GET" && url.searchParams.has("list-type")) {
    const prefix = url.searchParams.get("prefix") ?? ""
    const listed = [...objects.keys()].filter((item) => item.startsWith(`${key}${prefix}`))
    const xml = `<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Name>${key}</Name><KeyCount>${listed.length}</KeyCount><MaxKeys>1000</MaxKeys><IsTruncated>false</IsTruncated>${listed.map((item) => `<Contents><Key>${item.slice(key.length)}</Key><Size>${objects.get(item).length}</Size></Contents>`).join("")}</ListBucketResult>`
    res.writeHead(200, { "content-type": "application/xml", "content-length": Buffer.byteLength(xml) }).end(xml)
    return
  }
  if (req.method === "PUT") {
    const parts = []
    for await (const chunk of req) parts.push(Buffer.from(chunk))
    objects.set(key, Buffer.concat(parts))
    modifiedAt.set(key, new Date())
    res.writeHead(200, { ETag: '"test"' }).end()
    return
  }
  if (req.method === "DELETE") { objects.delete(key); modifiedAt.delete(key); res.writeHead(204).end(); return }
  const bytes = objects.get(key)
  if (!bytes) { res.writeHead(404, { "content-type": "application/xml" }).end("<Error><Code>NoSuchKey</Code></Error>"); return }
  res.writeHead(200, { "content-length": bytes.length, "content-type": "application/octet-stream", "last-modified": (modifiedAt.get(key) ?? new Date()).toUTCString() }).end(req.method === "GET" ? bytes : undefined)
})

const alert = createServer(async (req, res) => {
  if (req.headers.authorization !== "Bearer isolated-alert-secret") { res.writeHead(401).end(); return }
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  alerts.push(JSON.parse(Buffer.concat(chunks).toString()))
  res.writeHead(204).end()
})

const purge = createServer((req, res) => {
  if (req.headers.authorization !== "Bearer isolated-secret") {
    res.writeHead(401).end(); return
  }
  const dryRun = new URL(req.url, "http://localhost").searchParams.get("dry-run") !== "false"
  purgeRequests.push(dryRun ? "dry-run" : "real")
  if ((dryRun && (failPurge || (purged && failPost))) || (!dryRun && failReal)) {
    res.writeHead(500, { "content-type": "application/json" }).end(JSON.stringify({ error: "test failure" })); return
  }
  const deletedCount = purged ? 0 : 2
  const deletedNotesCount = purged ? 0 : 1
  if (!dryRun) purged = true
  res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, dryRun, deletedCount, deletedNotesCount, warningsCount: 0 }))
})

async function listen(server, port) {
  await new Promise((resolve, reject) => server.listen(port, "127.0.0.1", (error) => error ? reject(error) : resolve()))
}

async function run(overrides = {}) {
  const env = { ...process.env, MAINTENANCE_ISOLATED_TEST: "true", MAINTENANCE_MODE: "dry-run", CRON_SECRET: "isolated-secret",
    MAINTENANCE_ALERT_WEBHOOK_URL: "http://127.0.0.1:4012/alert", MAINTENANCE_ALERT_WEBHOOK_TOKEN: "isolated-alert-secret",
    SOURCE_S3_BUCKET: "source", SOURCE_S3_REGION: "auto", SOURCE_S3_ENDPOINT: "http://127.0.0.1:4011", SOURCE_S3_ACCESS_KEY_ID: "source-test", SOURCE_S3_SECRET_ACCESS_KEY: "source-test-secret",
    BACKUP_S3_BUCKET: "backup", BACKUP_S3_REGION: "auto", BACKUP_S3_ENDPOINT: "http://127.0.0.1:4011", BACKUP_S3_ACCESS_KEY_ID: "backup-test", BACKUP_S3_SECRET_ACCESS_KEY: "backup-test-secret",
    PATH: `/tmp/zahalab-pg-bin/usr/lib/postgresql/18/bin:${process.env.PATH}`, ...overrides }
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["run.mjs"], { cwd: import.meta.dirname, env, stdio: ["ignore", "pipe", "pipe"] })
    let output = ""
    child.stdout.on("data", (chunk) => { output += chunk.toString() })
    child.stderr.on("data", (chunk) => { output += chunk.toString() })
    child.on("error", reject)
    child.on("close", (code) => resolve({ code, output }))
  })
}

await listen(s3, 4011)
await listen(purge, 4010)
await listen(alert, 4012)
try {
  const first = await run()
  assert.equal(first.code, 0, first.output)
  const record = JSON.parse(first.output.trim().split("\n").at(-1))
  assert.equal(record.status, "success")
  assert.equal(record.dryRun, true)
  assert.equal(record.attachmentCount, 1)
  const manifests = [...objects.entries()].filter(([key]) => key.startsWith("/backup/runs/"))
  assert.equal(manifests.length, 1)
  const manifest = JSON.parse(manifests[0][1].toString())
  assert.equal(manifest.attachments[0].sha256, hash(objects.get("/source/uploads/test.txt")))
  assert.ok(objects.has(`/backup/${manifest.database.key}`))
  assert.ok(objects.has(`/backup/${manifest.attachments[0].backupKey}`))
  assert.equal(alerts.length, 0, "successful backup and dry-run must not notify")
  console.log("backup-restore-hashes-and-dry-run passed", { restoredCounts: manifest.database.restoredCounts, attachmentCount: record.attachmentCount })

  const oldKey = "/backup/runs/old.json"
  const orphanKey = "/backup/objects/old-orphan"
  objects.set(oldKey, Buffer.from(JSON.stringify({ ...manifest, createdAt: "2026-01-01T00:00:00.000Z", attachments: [] })))
  objects.set(orphanKey, Buffer.from("old orphan"))
  modifiedAt.set(orphanKey, new Date("2026-01-01T00:00:00.000Z"))
  const second = await run()
  assert.equal(second.code, 0, second.output)
  assert.ok(!objects.has(oldKey))
  assert.ok(!objects.has(orphanKey))
  assert.ok(objects.has(`/backup/${manifest.database.key}`), "shared database object must remain")
  assert.match(second.output, /"expiredManifests":1/)
  assert.equal(alerts.length, 0, "successful retention must not notify")
  console.log("thirty-day-retention-and-shared-objects passed")

  failPurge = true
  const failed = await run()
  assert.equal(failed.code, 1)
  assert.match(failed.output, /Purge dry-run HTTP 500/)
  assert.equal(alerts.at(-1)?.stage, "purge-dry-run")
  console.log("purge-failure-immediate-alert passed")

  failPurge = false
  const limitFailure = await run({ MAINTENANCE_MAX_DUMP_BYTES: "1" })
  assert.equal(limitFailure.code, 1)
  assert.match(limitFailure.output, /Database dump exceeds configured cost limit/)
  assert.equal(alerts.at(-1)?.stage, "database-dump")
  console.log("cost-limit-immediate-alert passed")

  const attachmentLimitFailure = await run({ MAINTENANCE_MAX_SOURCE_BYTES: "1" })
  assert.equal(attachmentLimitFailure.code, 1)
  assert.match(attachmentLimitFailure.output, /Attachment backup exceeds configured cost limit/)
  assert.equal(alerts.at(-1)?.stage, "attachment-backup")
  console.log("attachment-limit-immediate-alert passed")

  failPurge = true
  const requestsBeforeBlocked = purgeRequests.length
  const blockedReal = await run({ MAINTENANCE_MODE: "real" })
  assert.equal(blockedReal.code, 1)
  assert.deepEqual(purgeRequests.slice(requestsBeforeBlocked), ["dry-run"], "failed preview must block real purge")
  assert.equal(alerts.at(-1)?.stage, "purge-dry-run")
  failPurge = false
  console.log("failed-precheck-blocks-real-purge passed")

  const requestsBeforeBackupFailure = purgeRequests.length
  const blockedByBackup = await run({ MAINTENANCE_MODE: "real", MAINTENANCE_MAX_DUMP_BYTES: "1" })
  assert.equal(blockedByBackup.code, 1)
  assert.deepEqual(purgeRequests.slice(requestsBeforeBackupFailure), [], "failed backup must block all purge requests")
  assert.equal(alerts.at(-1)?.stage, "database-dump")
  console.log("failed-backup-blocks-real-purge passed")

  purged = false
  const requestsBeforeReal = purgeRequests.length
  const alertsBeforeReal = alerts.length
  const real = await run({ MAINTENANCE_MODE: "real" })
  assert.equal(real.code, 0, real.output)
  assert.deepEqual(purgeRequests.slice(requestsBeforeReal), ["dry-run", "real", "dry-run"])
  const realRecord = JSON.parse(real.output.trim().split("\n").at(-1))
  assert.equal(realRecord.dryRun, false)
  assert.equal(realRecord.purgedTasks, 2)
  assert.equal(realRecord.purgedNotes, 1)
  assert.equal(realRecord.remainingExpiredTasks, 0)
  assert.equal(alerts.length, alertsBeforeReal)
  assert.equal(objects.get("/source/uploads/test.txt").toString(), "isolated attachment")
  console.log("real-mode-backup-then-purge-and-postcheck passed")

  purged = false
  failReal = true
  const failedReal = await run({ MAINTENANCE_MODE: "real" })
  assert.equal(failedReal.code, 1)
  assert.equal(alerts.at(-1)?.stage, "purge-real")
  assert.equal(purged, false)
  failReal = false
  console.log("real-purge-failure-alert passed")

  purged = false
  failPost = true
  const failedPost = await run({ MAINTENANCE_MODE: "real" })
  assert.equal(failedPost.code, 1)
  assert.equal(alerts.at(-1)?.stage, "post-purge-verification")
  failPost = false
  console.log("post-purge-verification-alert passed")
} finally {
  s3.close()
  purge.close()
  alert.close()
}
