import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { PrismaClient } from "@prisma/client"
import { purgeExpiredTrash, getTrashPurgeCutoff } from "../lib/task-trash"
import { prisma as appDb } from "../lib/prisma"

const databaseUrl = process.env.DATABASE_URL ?? ""
if (!databaseUrl.includes("zahalab_restored") || !databaseUrl.includes("55433") || !databaseUrl.includes("host=/tmp")) {
  throw new Error("El ensayo requiere exclusivamente zahalab_restored por /tmp:55433")
}
const db = new PrismaClient()

async function checksum(table: string, where = "") {
  const allowed = new Set(["User", "Task", "Note", "Comment", "_TaskAssignedUsers", "Account", "Session", "VerificationToken"])
  if (!allowed.has(table)) throw new Error("Tabla no permitida")
  const rows = await db.$queryRawUnsafe<Array<Record<string, unknown>>>(`SELECT * FROM "${table}" ${where} ORDER BY 1`)
  return { count: rows.length, sha256: createHash("sha256").update(JSON.stringify(rows)).digest("hex") }
}

async function protectedSnapshot() {
  const [users, activeTasks, activeNotes, activeComments, activeAssignments, accounts, sessions, verificationTokens] = await Promise.all([
    checksum("User"),
    checksum("Task", 'WHERE "deletedAt" IS NULL'),
    checksum("Note", 'WHERE "deletedAt" IS NULL'),
    checksum("Comment", 'WHERE "taskId" IN (SELECT id FROM "Task" WHERE "deletedAt" IS NULL)'),
    checksum("_TaskAssignedUsers", 'WHERE "A" IN (SELECT id FROM "Task" WHERE "deletedAt" IS NULL)'),
    checksum("Account"), checksum("Session"), checksum("VerificationToken")
  ])
  return { users, activeTasks, activeNotes, activeComments, activeAssignments, accounts, sessions, verificationTokens }
}

async function main() {
  const before = await protectedSnapshot()
  const cutoff = getTrashPurgeCutoff()
  const expiredTasks = await db.task.count({ where: { deletedAt: { not: null, lte: cutoff } } })
  const expiredNotes = await db.note.count({ where: { deletedAt: { not: null, lte: cutoff } } })
  const [taskCount, noteCount, commentCount, assignmentCount] = await Promise.all([
    db.task.count(), db.note.count(), db.comment.count(), db.$queryRaw<Array<{ count: bigint }>>`SELECT count(*) FROM "_TaskAssignedUsers"`
  ])
  const allTasks = await db.task.findMany({ select: { attachments: true } })
  const attachmentUrls = allTasks.flatMap(({ attachments }) => Array.isArray(attachments) ? attachments : [])
    .filter((item): item is { type: string; url: string } => !!item && typeof item === "object" && "type" in item && "url" in item)
    .filter((item) => item.type === "file" && item.url.startsWith("/uploads/"))
    .map((item) => item.url)
  const fileRefs = { total: attachmentUrls.length, unique: new Set(attachmentUrls).size }
  console.log("restored-before", JSON.stringify({ taskCount, noteCount, commentCount, assignmentCount: Number(assignmentCount[0].count), expiredTasks, expiredNotes, fileRefs, protected: before }))

  const preview = await purgeExpiredTrash(25, true)
  assert.equal(preview.locked, false)
  assert.equal(preview.deletedCount, expiredTasks)
  assert.equal(preview.deletedNotesCount, expiredNotes)
  assert.deepEqual(await protectedSnapshot(), before)
  assert.equal(await db.task.count(), taskCount)
  assert.equal(await db.note.count(), noteCount)
  console.log("restored-dry-run", JSON.stringify({ expectedTasks: expiredTasks, expectedNotes: expiredNotes, unchanged: true }))

  const purge = await purgeExpiredTrash(25, false)
  assert.equal(purge.locked, false)
  assert.equal(purge.deletedCount, expiredTasks)
  assert.equal(purge.deletedNotesCount, expiredNotes)
  const after = await protectedSnapshot()
  assert.deepEqual(after, before)
  assert.equal(await db.task.count(), taskCount - expiredTasks)
  assert.equal(await db.note.count(), noteCount - expiredNotes)
  assert.equal(await db.task.count({ where: { deletedAt: { not: null, lte: cutoff } } }), 0)
  assert.equal(await db.note.count({ where: { deletedAt: { not: null, lte: cutoff } } }), 0)
  console.log("restored-purge", JSON.stringify({ deletedTasks: purge.deletedCount, deletedNotes: purge.deletedNotesCount, batches: purge.batches, protectedChecksumsUnchanged: true }))

  const again = await purgeExpiredTrash(25, false)
  assert.equal(again.deletedCount, 0)
  assert.equal(again.deletedNotesCount, 0)
  assert.deepEqual(await protectedSnapshot(), before)
  console.log("restored-idempotence", JSON.stringify({ deletedTasks: again.deletedCount, deletedNotes: again.deletedNotesCount, protectedChecksumsUnchanged: true }))
}

main().catch((error) => { console.error(error); process.exitCode = 1 }).finally(async () => { await db.$disconnect(); await appDb.$disconnect() })
