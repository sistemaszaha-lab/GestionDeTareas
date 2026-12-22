import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import fs from "node:fs/promises"
import path from "node:path"
import { PrismaClient } from "@prisma/client"
import { moveTasksToTrash, restoreTasks, permanentlyDeleteTasks, purgeExpiredTrash, getTrashPurgeCutoff } from "../lib/task-trash"
import { prisma as appDb } from "../lib/prisma"

const url = process.env.DATABASE_URL ?? ""
if (!url.includes("zahalab_trash_test") || !url.includes("55432")) {
  throw new Error("Las pruebas requieren la base PostgreSQL aislada zahalab_trash_test:55432")
}

const db = new PrismaClient()
const run = randomUUID().slice(0, 8)
const fileName = `trash-test-${run}.txt`
const filePath = path.join(process.cwd(), "public", "uploads", fileName)
const attachment = { id: randomUUID(), name: fileName, url: `/uploads/${fileName}`, type: "file" }
const old = new Date(Date.now() - 31 * 86400000)
const recent = new Date(Date.now() - 29 * 86400000)

async function main() {
  await fs.mkdir(path.dirname(filePath), { recursive: true })
  await fs.writeFile(filePath, "shared fixture")
  const admin = await db.user.create({ data: { username: `trash-admin-${run}`, email: `trash-admin-${run}@example.test`, name: "Admin", firstName: "Admin", lastName: "Test", phone: "0", role: "ADMIN" } })
  const member = await db.user.create({ data: { username: `trash-member-${run}`, email: `trash-member-${run}@example.test`, name: "Member", firstName: "Member", lastName: "Test", phone: "0" } })
  const outsider = await db.user.create({ data: { username: `trash-other-${run}`, email: `trash-other-${run}@example.test`, name: "Other", firstName: "Other", lastName: "Test", phone: "0" } })
  const active = await db.task.create({ data: { title: `active-${run}`, attachments: [attachment], assignedUsers: { connect: { id: member.id } }, comments: { create: { content: "retain", userId: member.id } } } })
  const expired = await db.task.create({ data: { title: `expired-${run}`, deletedAt: old, attachments: [attachment], assignedUsers: { connect: { id: member.id } }, comments: { create: { content: "remove with task", userId: member.id } } } })
  const fresh = await db.task.create({ data: { title: `fresh-${run}`, deletedAt: recent, assignedUsers: { connect: { id: member.id } } } })
  const noteActive = await db.note.create({ data: { title: `active-${run}`, userId: member.id } })
  const noteExpired = await db.note.create({ data: { title: `expired-${run}`, userId: member.id, deletedAt: old } })
  const noteFresh = await db.note.create({ data: { title: `fresh-${run}`, userId: member.id, deletedAt: recent } })
  console.log("fixture", { run, users: 3, tasks: 3, comments: 2, notes: 3, files: 1 })

  await assert.rejects(moveTasksToTrash({ user: { id: outsider.id, role: "USER" }, taskIds: [active.id], columnId: "PENDING" }))
  await assert.rejects(permanentlyDeleteTasks({ user: { id: outsider.id, role: "USER" }, taskIds: [expired.id] }))
  assert.equal((await db.task.findUniqueOrThrow({ where: { id: active.id } })).deletedAt, null)
  await moveTasksToTrash({ user: { id: member.id, role: "USER" }, taskIds: [active.id], columnId: "PENDING" })
  const restored = await restoreTasks({ user: { id: member.id, role: "USER" }, taskIds: [active.id] })
  assert.equal(restored.tasks.length, 1)
  const before = await db.task.findUniqueOrThrow({ where: { id: active.id }, include: { assignedUsers: true, comments: true } })
  assert.equal(before.deletedAt, null)
  assert.equal(before.assignedUsers.length, 1)
  assert.equal(before.comments.length, 1)
  assert.deepEqual(before.attachments, [attachment])
  console.log("permissions/restoration", "passed")

  const preview = await purgeExpiredTrash(2, true)
  assert.ok(preview.deletedCount >= 1)
  assert.ok(preview.deletedNotesCount >= 1)
  assert.equal(await db.task.count({ where: { id: expired.id } }), 1)
  assert.equal(await db.note.count({ where: { id: noteExpired.id } }), 1)
  assert.ok(getTrashPurgeCutoff() < recent)
  console.log("30-day/dry-run", preview)

  let release!: () => void
  let locked!: () => void
  const holding = db.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(728104, 30)`
    locked()
    await new Promise<void>((resolve) => { release = resolve })
  }, { timeout: 10000 })
  await new Promise<void>((resolve) => { locked = resolve })
  const concurrent = await purgeExpiredTrash(2, false)
  assert.equal(concurrent.locked, true)
  release()
  await holding
  console.log("concurrent-purge-lock", concurrent)

  const racing = await db.task.create({ data: { title: `racing-${run}`, deletedAt: old, assignedUsers: { connect: { id: member.id } }, comments: { create: { content: "race retained", userId: member.id } } } })
  let unlockRow!: () => void
  let rowLocked!: () => void
  const blocker = db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "Task" WHERE id = ${racing.id} FOR UPDATE`
    rowLocked()
    await new Promise<void>((resolve) => { unlockRow = resolve })
  }, { timeout: 10000 })
  await new Promise<void>((resolve) => { rowLocked = resolve })
  const restoring = restoreTasks({ user: { id: member.id, role: "USER" }, taskIds: [racing.id] })
  const racingPurge = await purgeExpiredTrash(2, false)
  unlockRow()
  await blocker
  assert.equal((await restoring).tasks.length, 1)
  assert.equal((await db.task.findUniqueOrThrow({ where: { id: racing.id }, include: { assignedUsers: true, comments: true } })).deletedAt, null)
  console.log("restore-vs-purge", { purgedOtherExpired: racingPurge.deletedCount, restoredTaskRetained: true })

  const twice = await db.task.create({ data: { title: `double-restore-${run}`, deletedAt: recent, assignedUsers: { connect: { id: member.id } }, comments: { create: { content: "keep twice", userId: member.id } } } })
  const simultaneous = await Promise.allSettled([
    restoreTasks({ user: { id: member.id, role: "USER" }, taskIds: [twice.id] }),
    restoreTasks({ user: { id: member.id, role: "USER" }, taskIds: [twice.id] })
  ])
  assert.equal(simultaneous.filter((item) => item.status === "fulfilled").length, 1)
  const twiceAfter = await db.task.findUniqueOrThrow({ where: { id: twice.id }, include: { assignedUsers: true, comments: true } })
  assert.equal(twiceAfter.deletedAt, null)
  assert.equal(twiceAfter.assignedUsers.length, 1)
  assert.equal(twiceAfter.comments.length, 1)
  console.log("simultaneous-restores", { succeeded: 1, rejectedAsAlreadyRestored: 1, relationsRetained: true })

  const result = await purgeExpiredTrash(2, false)
  assert.equal(result.deletedCount, 0)
  assert.equal(result.deletedNotesCount, 0)
  const after = await db.task.findUniqueOrThrow({ where: { id: active.id }, include: { assignedUsers: true, comments: true } })
  assert.equal(after.deletedAt, null)
  assert.equal(after.assignedUsers.length, 1)
  assert.equal(after.comments.length, 1)
  assert.deepEqual(after.attachments, [attachment])
  assert.equal(await db.task.count({ where: { id: fresh.id } }), 1)
  assert.equal(await db.note.count({ where: { id: noteActive.id } }), 1)
  assert.equal(await db.note.count({ where: { id: noteFresh.id } }), 1)
  assert.equal(await db.user.count({ where: { id: { in: [admin.id, member.id, outsider.id] } } }), 3)
  assert.equal(await fs.readFile(filePath, "utf8"), "shared fixture")
  console.log("post-purge-integrity", { activeTask: true, assignees: 1, comments: 1, activeNotes: 1, freshNotes: 1, users: 3, sharedFile: true })
}

main().then(() => process.exitCode = 0).catch((error) => { console.error(error); process.exitCode = 1 }).finally(async () => { await db.$disconnect(); await appDb.$disconnect(); await fs.rm(filePath, { force: true }) })
