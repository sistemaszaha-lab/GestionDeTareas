import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { createServer } from "node:http"
import { spawn, type ChildProcess } from "node:child_process"
import fs from "node:fs/promises"
import path from "node:path"
import bcrypt from "bcryptjs"
import { PrismaClient } from "@prisma/client"

if (!(process.env.DATABASE_URL ?? "").includes("zahalab_trash_test") || !(process.env.DATABASE_URL ?? "").includes("55432")) {
  throw new Error("Base aislada zahalab_trash_test:55432 requerida")
}
const db = new PrismaClient()
const run = randomUUID().slice(0, 8)
const base = "http://127.0.0.1:3006"
const objects = new Map<string, { body: Buffer; contentType: string }>()
let storageFailure = false
let app: ChildProcess | undefined

const s3 = createServer(async (req, res) => {
  const key = decodeURIComponent(new URL(req.url ?? "/", "http://localhost").pathname)
  if (!key.startsWith("/test-bucket/uploads/")) { res.writeHead(404).end(); return }
  if (storageFailure) { res.writeHead(503).end(); return }
  if (req.method === "PUT") {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(Buffer.from(chunk))
    objects.set(key, { body: Buffer.concat(chunks), contentType: String(req.headers["content-type"] ?? "application/octet-stream") })
    res.writeHead(200, { ETag: '"test-etag"' }).end()
    return
  }
  const object = objects.get(key)
  if (!object) { res.writeHead(404, { "Content-Type": "application/xml" }).end("<Error><Code>NoSuchKey</Code></Error>"); return }
  if (req.method === "HEAD") { res.writeHead(200, { "Content-Length": object.body.length, "Content-Type": object.contentType }).end(); return }
  if (req.method === "GET") { res.writeHead(200, { "Content-Length": object.body.length, "Content-Type": object.contentType }).end(object.body); return }
  res.writeHead(405).end()
})

const storageEnv = {
  ATTACHMENT_S3_BUCKET: "test-bucket",
  ATTACHMENT_S3_REGION: "auto",
  ATTACHMENT_S3_ENDPOINT: "http://127.0.0.1:4007",
  ATTACHMENT_S3_ACCESS_KEY_ID: "test-access",
  ATTACHMENT_S3_SECRET_ACCESS_KEY: "test-secret",
  ATTACHMENT_S3_FORCE_PATH_STYLE: "true"
}

async function startApp(storage = true, maintenance = false) {
  app = spawn(process.execPath, ["node_modules/next/dist/bin/next", "dev", "-p", "3006"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      JWT_SECRET: "isolated-test-jwt-secret-123456789",
      AUTH_SECRET: "isolated-test-nextauth-secret-123456789",
      NEXTAUTH_SECRET: "isolated-test-nextauth-secret-123456789",
      NEXTAUTH_URL: base,
      ATTACHMENT_UPLOADS_DISABLED: maintenance ? "true" : "false",
      ...(storage ? storageEnv : Object.fromEntries(Object.keys(storageEnv).map((key) => [key, ""])))
    },
    stdio: "ignore"
  })
  for (let attempt = 0; attempt < 100; attempt++) {
    if (app.exitCode !== null) throw new Error("Next.js terminó antes de iniciar")
    try { if ((await fetch(`${base}/login`)).ok) return } catch { /* waiting */ }
    await new Promise((resolve) => setTimeout(resolve, 200))
  }
  throw new Error("Next.js no inició")
}

async function stopApp() {
  if (!app) return
  const processToStop = app
  app = undefined
  if (processToStop.exitCode === null) {
    processToStop.kill("SIGTERM")
    await new Promise<void>((resolve) => processToStop.once("exit", () => resolve()))
  }
  for (let attempt = 0; attempt < 50; attempt++) {
    try { await fetch(`${base}/login`) } catch { return }
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  throw new Error("El servidor anterior siguió respondiendo tras detenerse")
}

function cookies(response: Response) {
  return response.headers.getSetCookie().map((line) => line.split(";", 1)[0]).join("; ")
}

async function request(path: string, cookie = "", init: RequestInit = {}) {
  return fetch(`${base}${path}`, { ...init, headers: { ...(init.headers ?? {}), ...(cookie ? { cookie } : {}) } })
}

function uploadBody() {
  const form = new FormData()
  form.append("file", new File(["persistent-fixture"], "fixture.txt", { type: "text/plain" }))
  return form
}

async function main() {
  await new Promise<void>((resolve) => s3.listen(4007, "127.0.0.1", resolve))
  const username = `bucket-${run}`
  const password = `test-${run}`
  const user = await db.user.create({ data: { username, email: `${username}@example.test`, name: "Bucket User", firstName: "Bucket", lastName: "User", phone: "0", password: await bcrypt.hash(password, 10) } })
  const outsider = await db.user.create({ data: { username: `outsider-${run}`, email: `outsider-${run}@example.test`, name: "Outsider", firstName: "Out", lastName: "Sider", phone: "0", password: await bcrypt.hash(password, 10) } })
  const task = await db.task.create({ data: { title: `bucket-${run}`, assignedUsers: { connect: { id: user.id } } } })
  const sharedTask = await db.task.create({ data: { title: `shared-${run}`, assignedUsers: { connect: { id: user.id } } } })
  const missingName = `missing-${run}.txt`
  await db.task.create({ data: { title: `missing-${run}`, assignedUsers: { connect: { id: user.id } }, attachments: [{ id: randomUUID(), type: "file", name: "missing", url: `/uploads/${missingName}` }] } })

  await startApp()
  const login = await request("/api/auth/login", "", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username, password }) })
  assert.equal(login.status, 200)
  const memberCookie = cookies(login)
  const outsiderLogin = await request("/api/auth/login", "", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username: outsider.username, password }) })
  assert.equal(outsiderLogin.status, 200)
  const outsiderCookie = cookies(outsiderLogin)
  assert.equal((await request(`/api/tasks/${task.id}/attachments`, outsiderCookie, { method: "POST", body: uploadBody() })).status, 404)
  assert.equal(objects.size, 0)

  const uploaded = await request(`/api/tasks/${task.id}/attachments`, memberCookie, { method: "POST", body: uploadBody() })
  if (uploaded.status !== 200) throw new Error(`upload status ${uploaded.status}: ${await uploaded.text()}`)
  const metadata = await uploaded.json()
  const fileUrl = metadata.attachment.url as string
  assert.ok(fileUrl.startsWith("/uploads/"))
  assert.equal(objects.size, 1)
  await assert.rejects(fs.access(path.join(process.cwd(), "public", fileUrl.replace(/^\//, ""))))
  assert.equal((await request(fileUrl)).status, 401)
  assert.equal((await request(fileUrl, outsiderCookie)).status, 404)
  const downloaded = await request(fileUrl, memberCookie)
  assert.equal(downloaded.status, 200)
  assert.equal(await downloaded.text(), "persistent-fixture")
  assert.equal(downloaded.headers.get("cache-control"), "private, no-store")
  assert.equal((await request(`/uploads/${missingName}`, memberCookie)).status, 404)
  console.log("upload/download/permissions/missing-reference", "passed")

  await stopApp()
  await startApp()
  assert.equal(await (await request(fileUrl, memberCookie)).text(), "persistent-fixture")
  console.log("survives-app-restart", "passed")

  await db.task.update({ where: { id: sharedTask.id }, data: { attachments: [metadata.attachment] } })
  const removed = await request(`/api/tasks/${task.id}/attachments/${metadata.attachment.id}`, memberCookie, { method: "DELETE" })
  if (removed.status !== 200) throw new Error(`remove status ${removed.status}: ${await removed.text()}; attachmentId=${metadata.attachment.id}`)
  assert.equal(objects.size, 1)
  assert.equal(await (await request(fileUrl, memberCookie)).text(), "persistent-fixture")
  console.log("shared-file-survives-reference-removal", "passed")

  storageFailure = true
  assert.equal((await request(fileUrl, memberCookie)).status, 503)
  const failed = await request(`/api/tasks/${task.id}/attachments`, memberCookie, { method: "POST", body: uploadBody() })
  assert.equal(failed.status, 503)
  assert.equal((await db.task.findUniqueOrThrow({ where: { id: task.id } })).attachments instanceof Array, true)
  assert.equal(((await db.task.findUniqueOrThrow({ where: { id: task.id } })).attachments as unknown[]).length, 0)
  storageFailure = false
  console.log("s3-failure-no-reference", "passed")

  await stopApp()
  await startApp(false)
  assert.equal((await request(`/api/tasks/${task.id}/attachments`, memberCookie, { method: "POST", body: uploadBody() })).status, 503)
  assert.equal((await request(fileUrl, memberCookie)).status, 503)
  console.log("missing-configuration-fails-closed", "passed")

  await stopApp()
  await startApp(true, true)
  assert.equal((await request(`/api/tasks/${task.id}/attachments`, memberCookie, { method: "POST", body: uploadBody() })).status, 503)
  assert.equal(objects.size, 1)
  console.log("maintenance-upload-block", "passed")

  const rescueDirectory = await fs.mkdtemp("/tmp/zahalab-rescue-")
  const rescueName = `rescued-${run}.txt`
  try {
    await fs.writeFile(path.join(rescueDirectory, rescueName), "rescued-fixture")
    const importer = spawn("npx", ["tsx", "--tsconfig", "tsconfig.json", "scripts/import-upload-files.ts"], {
      cwd: process.cwd(),
      env: { ...process.env, ...storageEnv, IMPORT_UPLOADS_DIR: rescueDirectory, IMPORT_UPLOADS_APPLY: "true" },
      stdio: "ignore"
    })
    const exitCode = await new Promise<number | null>((resolve) => importer.once("exit", resolve))
    assert.equal(exitCode, 0)
    assert.equal(objects.get(`/test-bucket/uploads/${rescueName}`)?.body.toString(), "rescued-fixture")
    console.log("rescued-file-import-and-verify", "passed")
  } finally {
    await fs.rm(rescueDirectory, { recursive: true, force: true })
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1 }).finally(async () => {
  await stopApp()
  await new Promise<void>((resolve) => s3.close(() => resolve()))
  await db.$disconnect()
})
