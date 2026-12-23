import { createHash, randomUUID } from "node:crypto"
import { spawn } from "node:child_process"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { DeleteObjectCommand, GetObjectCommand, HeadObjectCommand, ListObjectsV2Command, PutObjectCommand, S3Client } from "@aws-sdk/client-s3"

const EXPECTED_PROJECT = "9b0ad9d2-0a8b-4f67-8110-5a36c8d03515"
const PURGE_URL = "https://gestiondetareas-production.up.railway.app/api/cron/purge-trash"
const isolated = process.env.MAINTENANCE_ISOLATED_TEST === "true"
const runId = `${new Date().toISOString().replace(/[:.]/g, "-")}-${randomUUID().slice(0, 8)}`
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex")
const sourceSha256 = sha256(await fs.readFile(new URL(import.meta.url)))
const BACKUP_RETENTION_MS = 30 * 24 * 60 * 60 * 1000
let stage = "configuration"

function required(name) {
  const value = process.env[name]
  if (!value) throw new Error(`Missing ${name}`)
  return value
}

function positiveLimit(name, fallback) {
  const value = Number(process.env[name] ?? fallback)
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`Invalid ${name}`)
  return value
}

function s3(prefix) {
  const endpoint = required(`${prefix}_ENDPOINT`)
  if (!endpoint.startsWith("https://") && !(isolated && endpoint.startsWith("http://127.0.0.1:"))) throw new Error(`Invalid ${prefix}_ENDPOINT`)
  return {
    bucket: required(`${prefix}_BUCKET`),
    client: new S3Client({
      region: required(`${prefix}_REGION`), endpoint,
      credentials: { accessKeyId: required(`${prefix}_ACCESS_KEY_ID`), secretAccessKey: required(`${prefix}_SECRET_ACCESS_KEY`) },
      forcePathStyle: isolated,
      requestChecksumCalculation: "WHEN_REQUIRED"
    })
  }
}

function pgEnvironment() {
  const url = new URL(required("DATABASE_URL"))
  if (!["postgresql:", "postgres:"].includes(url.protocol)) throw new Error("Invalid DATABASE_URL")
  if (!isolated && !url.hostname.endsWith(".railway.internal")) throw new Error("Private PostgreSQL hostname required")
  return {
    ...process.env,
    PGHOST: url.searchParams.get("host") || url.hostname, PGPORT: url.port || "5432", PGUSER: decodeURIComponent(url.username),
    PGPASSWORD: decodeURIComponent(url.password), PGDATABASE: decodeURIComponent(url.pathname.slice(1)),
    PGSSLMODE: url.searchParams.get("sslmode") || "prefer"
  }
}

function command(binary, args, env = process.env) {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, args, { env, stdio: ["ignore", "pipe", "pipe"] })
    let stdout = ""
    let stderr = ""
    child.stdout.on("data", (chunk) => { stdout += chunk.toString() })
    child.stderr.on("data", (chunk) => { stderr += chunk.toString() })
    child.on("error", reject)
    child.on("close", (code) => code === 0 ? resolve(stdout) : reject(new Error(`${binary} exited ${code}: ${stderr.slice(-300)}`)))
  })
}

async function restoreAndCount(dumpPath, temp) {
  const data = path.join(temp, "isolated-postgres")
  const socket = path.join(temp, "socket")
  await fs.mkdir(socket)
  await command("initdb", ["-D", data, "--auth=trust", "--no-instructions"])
  let started = false
  try {
    await command("pg_ctl", ["-D", data, "-o", `-k ${socket} -p 55499 -c listen_addresses=`, "-l", path.join(temp, "postgres.log"), "start"])
    started = true
    const local = { ...process.env, PGHOST: socket, PGPORT: "55499", PGUSER: os.userInfo().username, PGDATABASE: "zahalab_verify", PGPASSWORD: "" }
    await command("createdb", ["zahalab_verify"], local)
    await command("pg_restore", ["--no-owner", "--no-acl", "--dbname=zahalab_verify", dumpPath], local)
    const countSql = `SELECT json_build_object('users',(SELECT count(*) FROM "User"),'tasks',(SELECT count(*) FROM "Task"),'notes',(SELECT count(*) FROM "Note"),'comments',(SELECT count(*) FROM "Comment"),'assignments',(SELECT count(*) FROM "_TaskAssignedUsers"))`
    return JSON.parse((await command("psql", ["-At", "-c", countSql], local)).trim())
  } finally {
    if (started) await command("pg_ctl", ["-D", data, "-m", "immediate", "stop"]).catch(() => {})
  }
}

async function readObject(storage, key) {
  const result = await storage.client.send(new GetObjectCommand({ Bucket: storage.bucket, Key: key }))
  if (!result.Body) throw new Error(`Object body missing: ${key}`)
  return Buffer.from(await result.Body.transformToByteArray())
}

async function storeVerified(storage, key, bytes, contentType) {
  let exists = false
  try {
    const head = await storage.client.send(new HeadObjectCommand({ Bucket: storage.bucket, Key: key }))
    exists = true
    if (head.ContentLength !== bytes.length) throw new Error(`Backup object size mismatch: ${key}`)
  } catch (error) {
    if (!["NotFound", "NoSuchKey"].includes(error?.name)) throw error
  }
  if (!exists) await storage.client.send(new PutObjectCommand({ Bucket: storage.bucket, Key: key, Body: bytes, ContentType: contentType }))
  if (sha256(await readObject(storage, key)) !== sha256(bytes)) throw new Error(`Backup object hash mismatch: ${key}`)
  return !exists
}

async function listKeys(storage, prefix) {
  const objects = []
  let continuationToken
  do {
    const result = await storage.client.send(new ListObjectsV2Command({ Bucket: storage.bucket, Prefix: prefix, ContinuationToken: continuationToken }))
    for (const object of result.Contents ?? []) if (object.Key) objects.push(object.Key)
    continuationToken = result.IsTruncated ? result.NextContinuationToken : undefined
  } while (continuationToken)
  return objects.sort()
}

async function pruneBackups(storage, currentKey) {
  const manifestKeys = await listKeys(storage, "runs/")
  if (!manifestKeys.includes(currentKey)) throw new Error("Current backup manifest is missing")
  const manifests = []
  for (const key of manifestKeys) {
    const manifest = JSON.parse((await readObject(storage, key)).toString("utf8"))
    const createdAt = Date.parse(manifest.createdAt)
    if (manifest.version !== 1 || !Number.isFinite(createdAt) || !manifest.database?.key || !Array.isArray(manifest.attachments)) {
      throw new Error(`Invalid backup manifest: ${key}`)
    }
    manifests.push({ key, createdAt, data: manifest })
  }
  const cutoff = Date.now() - BACKUP_RETENTION_MS
  const retained = manifests.filter((item) => item.createdAt > cutoff || item.key === currentKey)
  const expired = manifests.filter((item) => !retained.includes(item))
  const referenced = new Set(retained.flatMap((item) => [item.data.database.key, ...item.data.attachments.map((entry) => entry.backupKey)]))
  for (const item of expired) await storage.client.send(new DeleteObjectCommand({ Bucket: storage.bucket, Key: item.key }))
  let orphanedObjects = 0
  for (const prefix of ["database/", "objects/"]) {
    for (const key of await listKeys(storage, prefix)) {
      if (referenced.has(key)) continue
      const head = await storage.client.send(new HeadObjectCommand({ Bucket: storage.bucket, Key: key }))
      if (!head.LastModified || head.LastModified.getTime() > cutoff) continue
      await storage.client.send(new DeleteObjectCommand({ Bucket: storage.bucket, Key: key }))
      orphanedObjects++
    }
  }
  return { expiredManifests: expired.length, orphanedObjects, retainedManifests: retained.length }
}

async function notifyFailure(error) {
  const url = process.env.MAINTENANCE_ALERT_WEBHOOK_URL
  const token = process.env.MAINTENANCE_ALERT_WEBHOOK_TOKEN
  if (!url || !token) return
  if (!url.startsWith("https://") && !(isolated && url.startsWith("http://127.0.0.1:"))) return
  const reason = error instanceof Error && error.message.includes("configured cost limit") ? "size_limit" : "execution_failed"
  try {
    const response = await fetch(url, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ project: "Zaha Lab", runId, stage, status: "failed", reason }),
      signal: AbortSignal.timeout(10_000) })
    console.log(JSON.stringify({ event: "zahalab_maintenance_alert", runId, delivered: response.ok, httpStatus: response.status }))
  } catch { console.error(JSON.stringify({ event: "zahalab_maintenance_alert", runId, delivered: false })) }
}

async function main() {
  if (process.env.RAILWAY_PROJECT_ID !== EXPECTED_PROJECT && !isolated) throw new Error("Wrong Railway project")
  if (isolated && !(process.env.DATABASE_URL ?? "").includes("zahalab_trash_test")) throw new Error("Isolated database required")
  const mode = process.env.MAINTENANCE_MODE
  if (mode !== "dry-run" && mode !== "real") throw new Error("Invalid MAINTENANCE_MODE")
  if (process.env.MAINTENANCE_ALERT_WEBHOOK_URL && !process.env.MAINTENANCE_ALERT_WEBHOOK_TOKEN) throw new Error("Missing MAINTENANCE_ALERT_WEBHOOK_TOKEN")
  const source = s3("SOURCE_S3")
  const backup = s3("BACKUP_S3")
  if (source.bucket === backup.bucket) throw new Error("Source and backup buckets must differ")
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), "zahalab-maintenance-"))
  try {
    stage = "database-dump"
    const dumpPath = path.join(temp, "postgres.dump")
    await command("pg_dump", ["--format=custom", "--no-owner", "--no-acl", `--file=${dumpPath}`], pgEnvironment())
    const dump = await fs.readFile(dumpPath)
    if (dump.length > positiveLimit("MAINTENANCE_MAX_DUMP_BYTES", 200 * 1024 * 1024)) throw new Error("Database dump exceeds configured cost limit")
    stage = "restore-verification"
    const counts = await restoreAndCount(dumpPath, temp)
    stage = "database-upload"
    const dumpHash = sha256(dump)
    const databaseKey = `database/${dumpHash}.dump`
    await storeVerified(backup, databaseKey, dump, "application/octet-stream")

    stage = "attachment-backup"
    const attachments = []
    const maxSourceBytes = positiveLimit("MAINTENANCE_MAX_SOURCE_BYTES", 1024 * 1024 * 1024)
    let sourceBytes = 0
    for (const key of await listKeys(source, "uploads/")) {
      const bytes = await readObject(source, key)
      sourceBytes += bytes.length
      if (sourceBytes > maxSourceBytes) throw new Error("Attachment backup exceeds configured cost limit")
      const hash = sha256(bytes)
      const backupKey = `objects/${hash}`
      await storeVerified(backup, backupKey, bytes, "application/octet-stream")
      attachments.push({ sourceKey: key, backupKey, sha256: hash, bytes: bytes.length })
    }
    const manifest = { version: 1, runId, createdAt: new Date().toISOString(), database: { key: databaseKey, sha256: dumpHash, bytes: dump.length, restoredCounts: counts }, attachments }
    const manifestBytes = Buffer.from(JSON.stringify(manifest))
    const manifestKey = `runs/${runId}.json`
    await storeVerified(backup, manifestKey, manifestBytes, "application/json")

    stage = "purge-dry-run"
    const purgeUrl = isolated ? "http://127.0.0.1:4010/api/cron/purge-trash" : PURGE_URL
    const response = await fetch(`${purgeUrl}?dry-run=true`, {
      method: "POST", headers: { authorization: `Bearer ${required("CRON_SECRET")}` }, signal: AbortSignal.timeout(120_000)
    })
    if (!response.ok) throw new Error(`Purge dry-run HTTP ${response.status}`)
    const preview = await response.json()
    if (preview.dryRun !== true || preview.ok !== true || !Number.isSafeInteger(preview.deletedCount) || !Number.isSafeInteger(preview.deletedNotesCount)
      || preview.deletedCount < 0 || preview.deletedNotesCount < 0 || preview.warningsCount !== 0) throw new Error("Invalid purge dry-run response")
    stage = "backup-retention"
    const retention = await pruneBackups(backup, manifestKey)
    let purged = null
    let remaining = null
    if (mode === "real") {
      stage = "purge-real"
      const purgeResponse = await fetch(`${purgeUrl}?dry-run=false`, {
        method: "POST", headers: { authorization: `Bearer ${required("CRON_SECRET")}` }, signal: AbortSignal.timeout(120_000)
      })
      if (!purgeResponse.ok) throw new Error(`Purge real HTTP ${purgeResponse.status}`)
      purged = await purgeResponse.json()
      if (purged.ok !== true || purged.dryRun !== false || !Number.isSafeInteger(purged.deletedCount) || !Number.isSafeInteger(purged.deletedNotesCount)
        || purged.deletedCount < 0 || purged.deletedNotesCount < 0 || purged.warningsCount !== 0) throw new Error("Invalid purge real response")
      stage = "post-purge-verification"
      const verifyResponse = await fetch(`${purgeUrl}?dry-run=true`, {
        method: "POST", headers: { authorization: `Bearer ${required("CRON_SECRET")}` }, signal: AbortSignal.timeout(120_000)
      })
      if (!verifyResponse.ok) throw new Error(`Post-purge dry-run HTTP ${verifyResponse.status}`)
      remaining = await verifyResponse.json()
      if (remaining.ok !== true || remaining.dryRun !== true || remaining.deletedCount !== 0 || remaining.deletedNotesCount !== 0 || remaining.warningsCount !== 0) {
        throw new Error("Expired trash remains after purge")
      }
    }
    stage = "complete"
    console.log(JSON.stringify({ event: "zahalab_maintenance", status: "success", runId, manifestKey, sourceSha256, backupBytes: dump.length,
      attachmentCount: attachments.length, restoredCounts: counts, expiredTasks: preview.deletedCount, expiredNotes: preview.deletedNotesCount,
      dryRun: mode === "dry-run", purgedTasks: purged?.deletedCount ?? 0, purgedNotes: purged?.deletedNotesCount ?? 0,
      remainingExpiredTasks: remaining?.deletedCount ?? null, remainingExpiredNotes: remaining?.deletedNotesCount ?? null, retention }))
  } finally {
    source.client.destroy()
    backup.client.destroy()
    await fs.rm(temp, { recursive: true, force: true })
  }
}

main().catch(async (error) => {
  console.error(JSON.stringify({ event: "zahalab_maintenance", status: "failed", runId, stage,
    errorName: error instanceof Error ? error.name : "Unknown", message: error instanceof Error ? error.message : "Unknown" }))
  await notifyFailure(error)
  process.exitCode = 1
})
