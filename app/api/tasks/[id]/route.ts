import { prisma } from "@/lib/prisma"
import { jsonError, jsonException, jsonOk } from "@/lib/http"
import { requireSession } from "@/lib/server-auth"
import { isAdmin, taskByIdWhere } from "@/lib/task-permissions"
import { softDeleteSingleTask } from "@/lib/task-trash"
import { updateTaskSchema } from "@/lib/validators"
import { sameAssignees, normalizeAssignees } from "@/lib/task-assignees"
import type { NextRequest } from "next/server"

export const runtime = "nodejs"

function parseDueDate(input: string | null): Date | null {
  if (!input) return null
  const d = new Date(`${input}T23:59:59.999Z`)
  if (Number.isNaN(d.getTime())) return null
  return d
}

export async function PATCH(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireSession(req)
    if (!user) return jsonError("Unauthorized", 401)

    const { id } = await Promise.resolve(ctx.params)
    return prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${id}))`
    const existing = await tx.task.findFirst({
      where: taskByIdWhere(user, id),
      include: { assignedUsers: { select: { id: true } } }
    })
    if (!existing) return jsonError("No encontrada", 404)

    const body = await req.json().catch(() => null)
    const parsed = updateTaskSchema.safeParse(body)
    if (!parsed.success) return jsonError("Datos inválidos", 400)

    const canEditAll = isAdmin(user)
    const isAssignee = existing.assignedUsers.some((u: any) => u.id === user.id)
    // NOTE: `existing` is already scoped for USER, but keep this guard for safety.
    if (!canEditAll && !isAssignee) return jsonError("Forbidden", 403)

    const currentIds = existing.assignedUsers.map((u) => u.id)
    const requestedIds = parsed.data.assignedUserIds
    if (requestedIds !== undefined) {
      if (requestedIds.length === 0) return jsonError("Debes conservar al menos un responsable.", 400)
      if (!parsed.data.expectedAssignedUserIds || !sameAssignees(parsed.data.expectedAssignedUserIds, currentIds)) {
        return jsonError("Las asignaciones cambiaron. Actualiza la tarea antes de reasignar.", 409)
      }
      const uniqueIds = normalizeAssignees(requestedIds)
      if (uniqueIds.length !== requestedIds.length) return jsonError("Responsables duplicados.", 400)
      const found = await tx.user.count({ where: { id: { in: uniqueIds } } })
      if (found !== uniqueIds.length) return jsonError("Uno o más responsables no existen.", 400)
    }
    const attemptedAssigneeChange = requestedIds !== undefined && !sameAssignees(requestedIds, currentIds)
    const attemptedPriorityChange = parsed.data.priority && parsed.data.priority !== (existing as any).priority
    const attemptedTextChange =
      (typeof parsed.data.title === "string" && parsed.data.title !== existing.title) ||
      (typeof parsed.data.description !== "undefined" && parsed.data.description !== existing.description)
    const attemptedDueDateChange = typeof parsed.data.dueDate !== "undefined"
    const attemptedTagsChange =
      typeof parsed.data.tags !== "undefined" && JSON.stringify(parsed.data.tags ?? []) !== JSON.stringify((existing as any).tags ?? [])
    if (!canEditAll && (attemptedAssigneeChange || attemptedPriorityChange || attemptedTextChange || attemptedDueDateChange || attemptedTagsChange)) {
      return jsonError("Solo admin puede editar título/descr., prioridad, vencimiento o reasignar", 403)
    }

    const dueDatePatch =
      typeof parsed.data.dueDate === "undefined" ? {} : { dueDate: parseDueDate(parsed.data.dueDate ?? null) }

    const task = await tx.task.update({
      where: { id },
      data: {
        ...(parsed.data.title ? { title: parsed.data.title } : {}),
        ...(typeof parsed.data.description !== "undefined" ? { description: parsed.data.description ?? null } : {}),
        ...(parsed.data.status ? { status: parsed.data.status as any } : {}),
        ...(parsed.data.priority ? { priority: parsed.data.priority as any } : {}),
        ...(attemptedAssigneeChange ? { assignedUsers: { set: requestedIds!.map(id => ({ id })) } } : {}),
        ...dueDatePatch,
        ...(typeof parsed.data.tags !== "undefined" ? { tags: parsed.data.tags ?? [] } : {})
      },
      include: {
        assignedUsers: { select: { id: true, name: true, username: true, role: true } },
        comments: {
          include: { user: { select: { id: true, name: true, username: true } } },
          orderBy: { createdAt: "asc" }
        }
      }
    })

    return jsonOk({ task })
    })
  } catch (err) {
    return jsonException(err, { route: "PATCH /api/tasks/:id" })
  }
}

export async function DELETE(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireSession(req)
    if (!user) return jsonError("Unauthorized", 401)

    const { id } = await Promise.resolve(ctx.params)
    await softDeleteSingleTask({ user, taskId: id })
    return jsonOk({ ok: true })
  } catch (err) {
    return jsonException(err, { route: "DELETE /api/tasks/:id" })
  }
}
