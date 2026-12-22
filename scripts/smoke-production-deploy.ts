import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import bcrypt from "bcryptjs"
import { PrismaClient } from "@prisma/client"
import { purgeExpiredTrash } from "../lib/task-trash"

const expectedProject = "9b0ad9d2-0a8b-4f67-8110-5a36c8d03515"
const productionBase = "https://gestiondetareas-production.up.railway.app"
const base = process.env.SMOKE_BASE_URL ?? productionBase
const isolated = base === "http://127.0.0.1:3005" && (process.env.DATABASE_URL ?? "").includes("zahalab_trash_test")
if (!isolated && (base !== productionBase || process.env.PRODUCTION_SMOKE_APPROVED !== "true" || process.env.RAILWAY_PROJECT_ID !== expectedProject)) {
  throw new Error("Prueba de producción no autorizada o proyecto Railway incorrecto")
}
if (process.env.PURGE_TRASH_ENABLED === "true") throw new Error("La purga automática debe permanecer desactivada")

const db = new PrismaClient()
const run = randomUUID().slice(0, 8)
const username = `smoke-zahalab-${run}`
const password = `smoke-${randomUUID()}`
const createdTaskIds: string[] = []
const createdUserIds: string[] = []

function cookies(response: Response) {
  return response.headers.getSetCookie().map((line) => line.split(";", 1)[0]).join("; ")
}

async function request(path: string, cookie = "", init: RequestInit = {}) {
  return fetch(`${base}${path}`, { ...init, headers: { ...(init.headers ?? {}), ...(cookie ? { cookie } : {}) }, redirect: "manual" })
}

async function expectStatus(path: string, expected: number, cookie = "", init: RequestInit = {}) {
  const response = await request(path, cookie, init)
  if (response.status !== expected) {
    throw new Error(`${path}: esperado ${expected}, recibido ${response.status} ${await response.text()}`)
  }
  return response
}

const jsonPost = (body: unknown): RequestInit => ({ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })

async function snapshot() {
  const [users, tasks, notes, comments, assignments] = await Promise.all([
    db.user.findMany({ select: { id: true } }),
    db.task.findMany({ select: { id: true } }),
    db.note.findMany({ select: { id: true } }),
    db.comment.findMany({ select: { id: true } }),
    db.$queryRaw<Array<{ taskId: string; userId: string }>>`SELECT "A" AS "taskId", "B" AS "userId" FROM "_TaskAssignedUsers"`
  ])
  return {
    users: new Set(users.map((item) => item.id)), tasks: new Set(tasks.map((item) => item.id)),
    notes: new Set(notes.map((item) => item.id)), comments: new Set(comments.map((item) => item.id)),
    assignments: new Set(assignments.map((item) => `${item.taskId}:${item.userId}`))
  }
}

function preserved(before: Awaited<ReturnType<typeof snapshot>>, after: Awaited<ReturnType<typeof snapshot>>) {
  for (const field of ["users", "tasks", "notes", "comments", "assignments"] as const) {
    for (const id of before[field]) assert.ok(after[field].has(id), `Falta ${field}: ${id}`)
  }
}

async function main() {
  const before = await snapshot()
  let userId: string | undefined
  try {
    const user = await db.user.create({ data: {
      username, email: `${username}@example.test`, name: "Smoke Zaha Lab", firstName: "Smoke", lastName: "Zaha Lab",
      phone: "0", password: await bcrypt.hash(password, 10)
    } })
    userId = user.id
    createdUserIds.push(user.id)
    const second = await db.user.create({ data: {
      username: `${username}-other`, email: `${username}-other@example.test`, name: "Smoke Other", firstName: "Smoke",
      lastName: "Other", phone: "0", password: await bcrypt.hash(password, 10)
    } })
    createdUserIds.push(second.id)
    const task1 = await db.task.create({ data: { title: `${username}-single`, assignedUsers: { connect: { id: user.id } }, comments: { create: { userId: user.id, content: "smoke relation" } } } })
    createdTaskIds.push(task1.id)
    const task2 = await db.task.create({ data: { title: `${username}-bulk-a`, assignedUsers: { connect: { id: user.id } } } })
    createdTaskIds.push(task2.id)
    const task3 = await db.task.create({ data: { title: `${username}-bulk-b`, assignedUsers: { connect: { id: user.id } } } })
    createdTaskIds.push(task3.id)
    const activeNote = await db.note.create({ data: { title: `${username}-note`, userId: user.id } })

    const anonymous = await expectStatus("/api/tasks/trash", 401)
    assert.equal(anonymous.headers.get("x-auth-stage"), "middleware")
    const login = await expectStatus("/api/auth/login", 200, "", jsonPost({ username, password }))
    const legacy = cookies(login)
    assert.ok(legacy.includes("auth_token="))
    await expectStatus("/api/tasks/trash", 200, legacy)

    const csrfResponse = await expectStatus("/api/auth/csrf", 200)
    const csrf = (await csrfResponse.json()).csrfToken as string
    const form = new URLSearchParams({ csrfToken: csrf, username, password, callbackUrl: `${base}/dashboard`, json: "true" })
    const nextLogin = await expectStatus("/api/auth/callback/credentials", 200, cookies(csrfResponse), {
      method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: form
    })
    const nextAuth = cookies(nextLogin)
    assert.match(nextAuth, /(?:__Secure-)?next-auth\.session-token=/)
    await expectStatus("/api/tasks/trash", 200, nextAuth)

    const otherLogin = await expectStatus("/api/auth/login", 200, "", jsonPost({ username: `${username}-other`, password }))
    const otherCookie = cookies(otherLogin)

    const formData = new FormData()
    const fileBody = `zahalab-production-smoke-${run}`
    formData.set("file", new File([fileBody], `smoke-${run}.txt`, { type: "text/plain" }))
    const upload = await expectStatus(`/api/tasks/${task1.id}/attachments`, 200, legacy, { method: "POST", body: formData })
    const attachment = (await upload.json()).attachment as { id: string; url: string }
    assert.match(attachment.url, /^\/uploads\/[a-zA-Z0-9._-]+$/)
    assert.equal(await (await expectStatus(attachment.url, 200, legacy)).text(), fileBody)
    await expectStatus(attachment.url, 401)
    await expectStatus(attachment.url, 404, otherCookie)

    await expectStatus(`/api/tasks/${task1.id}`, 200, legacy, { method: "DELETE" })
    await expectStatus("/api/tasks/trash", 200, nextAuth, jsonPost({ taskIds: [task2.id, task3.id], columnId: "PENDING" }))
    await expectStatus("/api/tasks/trash/restore", 200, legacy, jsonPost({ taskIds: [task1.id] }))
    await expectStatus("/api/tasks/trash/restore", 200, nextAuth, jsonPost({ taskIds: [task2.id, task3.id] }))
    const restored = await db.task.findUniqueOrThrow({ where: { id: task1.id }, include: { assignedUsers: true, comments: true } })
    assert.equal(restored.deletedAt, null)
    assert.equal(restored.assignedUsers.length, 1)
    assert.equal(restored.comments.length, 1)
    assert.equal(await (await expectStatus(attachment.url, 200, nextAuth)).text(), fileBody)
    await expectStatus("/api/notes/trash/permanent", 403, legacy, jsonPost({ noteIds: [activeNote.id] }))
    assert.equal(await db.note.count({ where: { id: activeNote.id, deletedAt: null } }), 1)

    const dryRun = await purgeExpiredTrash(25, true)
    assert.equal(dryRun.dryRun, true)
    assert.equal(dryRun.locked, false)
    console.log(JSON.stringify({ run, anonymous: 401, legacy: 200, nextAuth: 200, singleTrash: 200, bulkTrash: 200,
      restore: 200, upload: 200, download: 200, unauthorizedDownload: 404, activeNoteProtected: 403,
      dryRun: { expiredTasks: dryRun.deletedCount, expiredNotes: dryRun.deletedNotesCount }, attachmentUrl: attachment.url }))
  } finally {
    if (createdTaskIds.length) await db.task.deleteMany({ where: { id: { in: createdTaskIds } } })
    if (userId) await db.note.deleteMany({ where: { userId } })
    if (createdUserIds.length) await db.user.deleteMany({ where: { id: { in: createdUserIds } } })
    const after = await snapshot()
    preserved(before, after)
    console.log(JSON.stringify({ run, testRecordsCleaned: true, preexistingIdsAndAssignmentsPreserved: true,
      before: Object.fromEntries(Object.entries(before).map(([key, value]) => [key, value.size])),
      after: Object.fromEntries(Object.entries(after).map(([key, value]) => [key, value.size])) }))
    await db.$disconnect()
  }
}

main().catch((error) => { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1 })
