import assert from "node:assert/strict"
import { PrismaClient } from "@prisma/client"
import { POST } from "../app/api/cron/purge-trash/route"
import { prisma as appDb } from "../lib/prisma"

if (!(process.env.DATABASE_URL ?? "").includes("zahalab_trash_test") || !(process.env.DATABASE_URL ?? "").includes("55432")) throw new Error("Base aislada requerida")
process.env.CRON_SECRET = "isolated-cron-secret"
const db = new PrismaClient()

async function main() {
  const denied = await POST(new Request("http://localhost/api/cron/purge-trash", { method: "POST" }))
  assert.equal(denied.status, 401)
  const before = await Promise.all([db.task.count(), db.note.count()])
  const response = await POST(new Request("http://localhost/api/cron/purge-trash", { method: "POST", headers: { authorization: "Bearer isolated-cron-secret" } }))
  assert.equal(response.status, 200)
  const body = await response.json()
  assert.equal(body.dryRun, true)
  assert.deepEqual(await Promise.all([db.task.count(), db.note.count()]), before)
  delete process.env.PURGE_TRASH_ENABLED
  const blocked = await POST(new Request("http://localhost/api/cron/purge-trash?dry-run=false", { method: "POST", headers: { authorization: "Bearer isolated-cron-secret" } }))
  assert.equal(blocked.status, 423)
  assert.deepEqual(await Promise.all([db.task.count(), db.note.count()]), before)
  console.log("cron-auth-and-default-dry-run", { denied: denied.status, preview: response.status, dryRun: body.dryRun, purgeDisabled: blocked.status, rowsUnchanged: true })
}

main().catch((error) => { console.error(error); process.exitCode = 1 }).finally(async () => { await db.$disconnect(); await appDb.$disconnect() })
