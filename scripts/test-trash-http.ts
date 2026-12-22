import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import bcrypt from "bcryptjs"
import fs from "node:fs/promises"
import path from "node:path"
import { PrismaClient } from "@prisma/client"

const databaseUrl = process.env.DATABASE_URL ?? ""
if (!databaseUrl.includes("zahalab_trash_test") || !databaseUrl.includes("55432")) throw new Error("Base aislada requerida")
const base = "http://127.0.0.1:3005"
const db = new PrismaClient()
const run = randomUUID().slice(0, 8)
const username = `http-${run}`
const password = `test-${randomUUID()}`
const sharedFile = path.join(process.cwd(), "public", "uploads", `trash-http-${run}.txt`)
const sharedAttachment = { id: randomUUID(), name: "shared", url: `/uploads/trash-http-${run}.txt`, type: "file" }

function cookieHeader(response: Response) {
  return response.headers.getSetCookie().map((line) => line.split(";", 1)[0]).join("; ")
}

async function request(path: string, cookie = "", init: RequestInit = {}) {
  return fetch(`${base}${path}`, { ...init, headers: { ...(init.headers ?? {}), ...(cookie ? { cookie } : {}) }, redirect: "manual" })
}

async function main() {
  const user = await db.user.create({ data: { username, email: `${username}@example.test`, name: "HTTP Test", firstName: "HTTP", lastName: "Test", phone: "0", password: await bcrypt.hash(password, 10) } })
  const activeNote = await db.note.create({ data: { title: `active-${run}`, userId: user.id } })
  const deletedNote = await db.note.create({ data: { title: `deleted-${run}`, userId: user.id, deletedAt: new Date() } })
  await fs.mkdir(path.dirname(sharedFile), { recursive: true })
  await fs.writeFile(sharedFile, "shared HTTP fixture")
  const noCookie = await request("/api/tasks/trash")
  assert.equal(noCookie.status, 401)
  assert.equal(noCookie.headers.get("x-auth-stage"), "middleware")
  const badLegacy = await request("/api/tasks/trash", "auth_token=invalid")
  assert.equal(badLegacy.status, 401)
  const badNextAuth = await request("/api/tasks/trash", "next-auth.session-token=invalid")
  assert.equal(badNextAuth.status, 401)
  console.log("unauthorized-reproduction", { noCookie: noCookie.status, invalidLegacy: badLegacy.status, invalidNextAuth: badNextAuth.status, stage: noCookie.headers.get("x-auth-stage") })

  const legacyLogin = await request("/api/auth/login", "", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username, password }) })
  assert.equal(legacyLogin.status, 200)
  const legacyCookie = cookieHeader(legacyLogin)
  assert.ok(legacyCookie.includes("auth_token="))
  assert.equal((await request("/api/tasks/trash", legacyCookie)).status, 200)
  console.log("custom-JWT", { login: legacyLogin.status, trash: 200 })

  const csrfResponse = await request("/api/auth/csrf")
  assert.equal(csrfResponse.status, 200)
  const csrf = (await csrfResponse.json()).csrfToken as string
  const csrfCookie = cookieHeader(csrfResponse)
  const form = new URLSearchParams({ csrfToken: csrf, username, password, callbackUrl: `${base}/dashboard`, json: "true" })
  const nextLogin = await request("/api/auth/callback/credentials", csrfCookie, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: form })
  const nextCookie = cookieHeader(nextLogin)
  assert.ok(nextCookie.includes("next-auth.session-token=") || nextCookie.includes("__Secure-next-auth.session-token="), `NextAuth cookie absent: ${nextLogin.status}`)
  assert.equal((await request("/api/tasks/trash", nextCookie)).status, 200)
  console.log("next-auth-JWT", { callback: nextLogin.status, trash: 200 })

  const task1 = await db.task.create({ data: { title: `single-${run}`, attachments: [sharedAttachment], assignedUsers: { connect: { id: user.id } }, comments: { create: { userId: user.id, content: "keep" } } } })
  const task2 = await db.task.create({ data: { title: `bulk-${run}`, attachments: [sharedAttachment], assignedUsers: { connect: { id: user.id } } } })
  const task4 = await db.task.create({ data: { title: `bulk-second-${run}`, assignedUsers: { connect: { id: user.id } } } })
  const task3 = await db.task.create({ data: { title: `shared-active-${run}`, attachments: [sharedAttachment], assignedUsers: { connect: { id: user.id } } } })
  const singleTrash = await request(`/api/tasks/${task1.id}`, legacyCookie, { method: "DELETE" })
  assert.equal(singleTrash.status, 200)
  const bulkTrash = await request("/api/tasks/trash", nextCookie, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ taskIds: [task2.id, task4.id], columnId: "PENDING" }) })
  assert.equal(bulkTrash.status, 200)
  assert.ok((await db.task.findUniqueOrThrow({ where: { id: task1.id } })).deletedAt)
  assert.ok((await db.task.findUniqueOrThrow({ where: { id: task2.id } })).deletedAt)
  assert.ok((await db.task.findUniqueOrThrow({ where: { id: task4.id } })).deletedAt)
  console.log("task-trash-http", { individual: singleTrash.status, bulk: bulkTrash.status })
  const restore = await request("/api/tasks/trash/restore", legacyCookie, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ taskIds: [task1.id] }) })
  assert.equal(restore.status, 200)
  const restoredTask = await db.task.findUniqueOrThrow({ where: { id: task1.id }, include: { assignedUsers: true, comments: true } })
  assert.equal(restoredTask.deletedAt, null)
  assert.equal(restoredTask.assignedUsers.length, 1)
  assert.equal(restoredTask.comments.length, 1)
  assert.deepEqual(restoredTask.attachments, [sharedAttachment])
  const permanent = await request("/api/tasks/trash/permanent", nextCookie, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ taskIds: [task2.id, task4.id] }) })
  assert.equal(permanent.status, 200)
  assert.equal(await db.task.count({ where: { id: task2.id } }), 0)
  assert.equal(await db.task.count({ where: { id: task4.id } }), 0)
  const removeReference = await request(`/api/tasks/${task3.id}/attachments/${sharedAttachment.id}`, legacyCookie, { method: "DELETE" })
  assert.equal(removeReference.status, 200)
  assert.equal((await db.task.findUniqueOrThrow({ where: { id: task3.id } })).attachments instanceof Array, true)
  assert.equal(await fs.readFile(sharedFile, "utf8"), "shared HTTP fixture")
  console.log("shared-attachment", { permanent: permanent.status, removeReference: removeReference.status, fileRetained: true })

  for (const [label, cookie] of [["custom", legacyCookie], ["next-auth", nextCookie]]) {
    const response = await request("/api/notes/trash/permanent", cookie, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ noteIds: [activeNote.id] }) })
    assert.equal(response.status, 403, `${label}: ${await response.text()}`)
    assert.equal(await db.note.count({ where: { id: activeNote.id, deletedAt: null } }), 1)
    console.log("active-note-protected", { auth: label, status: response.status })
  }
  const deleteResponse = await request("/api/notes/trash/permanent", legacyCookie, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ noteIds: [deletedNote.id] }) })
  assert.equal(deleteResponse.status, 200)
  assert.equal(await db.note.count({ where: { id: deletedNote.id } }), 0)
  console.log("trashed-note-delete", { status: deleteResponse.status })
}

main().catch((error) => { console.error(error); process.exitCode = 1 }).finally(async () => { await db.$disconnect(); await fs.rm(sharedFile, { force: true }) })
