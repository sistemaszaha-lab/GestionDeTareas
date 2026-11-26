import assert from "node:assert/strict"
import test from "node:test"
import { updateTaskSchema } from "../lib/validators"
import { normalizeAssignees, sameAssignees } from "../lib/task-assignees"

test("a field-only patch omits assignment changes", () => {
  const parsed = updateTaskSchema.parse({ status: "DONE" })
  assert.equal(parsed.assignedUserIds, undefined)
  assert.equal(parsed.expectedAssignedUserIds, undefined)
})

test("empty assignment updates are rejected", () => {
  assert.equal(updateTaskSchema.safeParse({ assignedUserIds: [] }).success, false)
})

test("assignment sets compare without mutating the request", () => {
  const requested = ["u2", "u1"]
  assert.equal(sameAssignees(requested, ["u1", "u2"]), true)
  assert.deepEqual(requested, ["u2", "u1"])
  assert.deepEqual(normalizeAssignees(["u2", "u1", "u2"]), ["u1", "u2"])
  assert.equal(sameAssignees(["u1"], ["u2"]), false)
})

test("malformed assignment IDs are rejected", () => {
  assert.equal(updateTaskSchema.safeParse({ assignedUserIds: [""] }).success, false)
})
