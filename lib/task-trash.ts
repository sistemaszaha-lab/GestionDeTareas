import { Prisma, type TaskStatus } from "@prisma/client"
import { prisma } from "@/lib/prisma"
import { attachmentExists, AttachmentStorageUnavailable } from "@/lib/attachment-storage"
import { taskScopeWhere, trashedTaskScopeWhere, type TaskSessionUser } from "@/lib/task-permissions"

const allowedStatuses: TaskStatus[] = ["PENDING", "IN_PROGRESS", "DONE"]
const THIRTY_DAYS_IN_MS = 30 * 24 * 60 * 60 * 1000

type AttachmentRecord = {
  id: string
  name: string
  url: string
  type: "file" | "link"
  fileType?: string
  createdAt?: string
}

type RestoredTaskSummary = {
  id: string
  title: string
  status: TaskStatus
  assignedUsers: Array<{ id: string; name: string; username: string }>
  attachments: AttachmentRecord[]
}

function isValidTaskStatus(value: string): value is TaskStatus {
  return (allowedStatuses as string[]).includes(value)
}

function deletedMeta(userId: string) {
  return {
    deletedAt: new Date(),
    deletedById: userId
  }
}

function restoreMeta() {
  return {
    deletedAt: null,
    deletedById: null
  }
}

function normalizeAttachments(value: unknown): AttachmentRecord[] {
  if (!Array.isArray(value)) return []

  return value.filter(
    (attachment): attachment is AttachmentRecord =>
      Boolean(
        attachment &&
          typeof attachment === "object" &&
          "id" in attachment &&
          "name" in attachment &&
          "url" in attachment &&
          "type" in attachment
      )
  )
}

function attachmentFilename(attachment: AttachmentRecord) {
  if (attachment.type !== "file") return null
  if (!/^\/uploads\/[a-zA-Z0-9][a-zA-Z0-9._-]{0,254}$/.test(attachment.url)) return null
  return attachment.url.slice("/uploads/".length)
}

function dedupeWarnings(warnings: string[]) {
  return Array.from(new Set(warnings))
}

async function collectRestoreWarnings(tasks: RestoredTaskSummary[]) {
  const warnings: string[] = []

  for (const task of tasks) {
    if (task.assignedUsers.length === 0) {
      warnings.push(`La tarea "${task.title}" se restauró sin usuarios asignados vigentes.`)
    }

    for (const attachment of task.attachments) {
      const filename = attachmentFilename(attachment)
      if (!filename) continue

      try {
        if (await attachmentExists(filename)) continue
        warnings.push(`No se encontró el archivo adjunto "${attachment.name}" para la tarea "${task.title}".`)
      } catch (error) {
        if (error instanceof AttachmentStorageUnavailable) {
          warnings.push(`No se pudo verificar el archivo adjunto "${attachment.name}" para la tarea "${task.title}": almacenamiento no disponible.`)
        } else {
          throw error
        }
      }
    }
  }

  return dedupeWarnings(warnings)
}

function restoreTaskSelect() {
  return {
    id: true,
    title: true,
    status: true,
    attachments: true,
    assignedUsers: { select: { id: true, name: true, username: true } }
  } as const
}

function permanentDeleteSelect() {
  return {
    id: true
  } as const
}

async function permanentlyDeleteTasksInternal(taskIds: string[], user: TaskSessionUser) {
  const normalizedTaskIds = normalizeTaskIds(taskIds)
  if (normalizedTaskIds.length === 0) return { deletedCount: 0, warnings: [] }
  return prisma.$transaction(async (tx) => {
    const locked = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM "Task" WHERE id IN (${Prisma.join(normalizedTaskIds)})
      ORDER BY id FOR UPDATE
    `
    if (locked.length !== normalizedTaskIds.length) throw new Error("La selección de papelera cambió.")
    const tasks = await tx.task.findMany({
      where: { id: { in: normalizedTaskIds }, ...trashedTaskScopeWhere(user) },
      select: permanentDeleteSelect()
    })
    if (tasks.length !== normalizedTaskIds.length) {
      console.warn("[auth] permission", { operation: "permanent_delete_task", reason: "not_trashed_or_out_of_scope" })
      throw new Error("Una tarea fue restaurada durante la eliminación o no tienes permiso.")
    }
    const deleted = await tx.task.deleteMany({
      where: { id: { in: normalizedTaskIds }, ...trashedTaskScopeWhere(user) }
    })
    if (deleted.count !== tasks.length) throw new Error("La selección de papelera cambió.")
    // Los adjuntos pueden compartirse entre tareas. Su limpieza física requiere
    // inventario y almacenamiento transaccional; conservarlos evita pérdidas.
    return { deletedCount: deleted.count, warnings: [] as string[] }
  })
}

export function getTrashDeadline(deletedAt: Date | string) {
  const deletedAtDate = deletedAt instanceof Date ? deletedAt : new Date(deletedAt)
  return new Date(deletedAtDate.getTime() + THIRTY_DAYS_IN_MS)
}

export function getTrashPurgeCutoff(now = new Date()) {
  return new Date(now.getTime() - THIRTY_DAYS_IN_MS)
}

export async function moveTasksToTrash(params: {
  user: TaskSessionUser
  taskIds: string[]
  columnId: TaskStatus
}) {
  const taskIds = normalizeTaskIds(params.taskIds)
  if (taskIds.length === 0) {
    throw new Error("Debes seleccionar al menos una tarea.")
  }

  return prisma.$transaction(async (tx) => {
    const where: Prisma.TaskWhereInput = {
      id: { in: taskIds },
      ...taskScopeWhere(params.user),
      status: params.columnId,
      deletedAt: null
    }

    const tasks = await tx.task.findMany({
      where,
      select: { id: true, status: true }
    })

    if (tasks.length !== taskIds.length) {
      console.warn("[auth] permission", { operation: "trash_task", reason: "not_active_or_out_of_scope" })
      throw new Error("Una o más tareas no pertenecen a la columna seleccionada o ya están en la papelera.")
    }

    const now = new Date()
    await tx.task.updateMany({
      where: {
        id: { in: taskIds },
        ...taskScopeWhere(params.user),
        status: params.columnId,
        deletedAt: null
      },
      data: {
        deletedAt: now,
        deletedById: params.user.id
      }
    })

    return now
  })
}

export async function restoreTasks(params: { user: TaskSessionUser; taskIds: string[] }) {
  const taskIds = normalizeTaskIds(params.taskIds)
  if (taskIds.length === 0) {
    throw new Error("Debes seleccionar al menos una tarea.")
  }

  const tasks = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "Task" WHERE id IN (${Prisma.join(taskIds)}) ORDER BY id FOR UPDATE`
    const trashedTasks = await tx.task.findMany({
      where: {
        id: { in: taskIds },
        ...trashedTaskScopeWhere(params.user)
      },
      select: { id: true, status: true, deletedAt: true }
    })

    if (trashedTasks.length !== taskIds.length) {
      throw new Error("Una o más tareas no están en la papelera o no tienes permiso para restaurarlas.")
    }

    for (const task of trashedTasks) {
      if (!isValidTaskStatus(task.status)) {
        throw new Error("No se pudo restaurar una tarea porque su columna original no es válida.")
      }
    }

    const updated = await tx.task.updateMany({
      where: {
        id: { in: taskIds },
        ...trashedTaskScopeWhere(params.user)
      },
      data: restoreMeta()
    })
    if (updated.count !== taskIds.length) throw new Error("La papelera cambió durante la restauración.")

    return tx.task.findMany({
      where: { id: { in: taskIds } },
      select: restoreTaskSelect()
    })
  })

  const normalizedTasks = tasks.map((task) => ({
    ...task,
    attachments: normalizeAttachments(task.attachments)
  }))

  return {
    tasks,
    warnings: await collectRestoreWarnings(normalizedTasks)
  }
}

export async function restoreTaskToColumn(params: {
  user: TaskSessionUser
  taskId: string
  columnId: TaskStatus
}) {
  const task = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "Task" WHERE id = ${params.taskId} FOR UPDATE`
    const trashedTask = await tx.task.findFirst({
      where: {
        id: params.taskId,
        ...trashedTaskScopeWhere(params.user)
      },
      select: { id: true, status: true, deletedAt: true }
    })

    if (!trashedTask) {
      throw new Error("Tarea no encontrada en la papelera.")
    }

    if (!isValidTaskStatus(params.columnId)) {
      throw new Error("Debes elegir una columna válida.")
    }

    await tx.task.update({
      where: { id: params.taskId, deletedAt: { not: null } },
      data: {
        status: params.columnId,
        ...restoreMeta()
      }
    })

    return tx.task.findUniqueOrThrow({
      where: { id: params.taskId },
      select: restoreTaskSelect()
    })
  })

  return {
    task,
    warnings: await collectRestoreWarnings([
      {
        ...task,
        attachments: normalizeAttachments(task.attachments)
      }
    ])
  }
}

export async function softDeleteSingleTask(params: { user: TaskSessionUser; taskId: string }) {
  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "Task" WHERE id = ${params.taskId} FOR UPDATE`
    const task = await tx.task.findFirst({
      where: {
        id: params.taskId,
        ...taskScopeWhere(params.user),
        deletedAt: null
      },
      select: { id: true, status: true }
    })

    if (!task) {
      throw new Error("Tarea no encontrada.")
    }

    await tx.task.update({
      where: { id: params.taskId, deletedAt: null },
      data: deletedMeta(params.user.id)
    })

    return task
  })
}

export async function permanentlyDeleteTasks(params: { user: TaskSessionUser; taskIds: string[] }) {
  const taskIds = normalizeTaskIds(params.taskIds)
  if (taskIds.length === 0) {
    throw new Error("Debes seleccionar al menos una tarea.")
  }

  return permanentlyDeleteTasksInternal(taskIds, params.user)
}

export async function purgeExpiredTrash(batchSize = 25, dryRun = true) {
  const startedAt = new Date()
  const cutoff = getTrashPurgeCutoff(startedAt)
  const result = await prisma.$transaction(async (tx) => {
    const [{ acquired }] = await tx.$queryRaw<Array<{ acquired: boolean }>>`
      SELECT pg_try_advisory_xact_lock(728104, 30) AS acquired
    `
    if (!acquired) return { locked: true, deletedCount: 0, deletedNotesCount: 0, batches: 0 }
    if (dryRun) {
      const [deletedCount, deletedNotesCount] = await Promise.all([
        tx.task.count({ where: { deletedAt: { not: null, lte: cutoff } } }),
        tx.note.count({ where: { deletedAt: { not: null, lte: cutoff } } })
      ])
      return { locked: false, deletedCount, deletedNotesCount, batches: 0 }
    }
    let deletedCount = 0
    let deletedNotesCount = 0
    let batches = 0
    for (;;) {
      const rows = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT id FROM "Task" WHERE "deletedAt" IS NOT NULL AND "deletedAt" <= ${cutoff}
        ORDER BY "deletedAt", id FOR UPDATE SKIP LOCKED LIMIT ${batchSize}
      `
      if (!rows.length) break
      const ids = rows.map((row) => row.id)
      const deleted = await tx.task.deleteMany({ where: { id: { in: ids }, deletedAt: { not: null, lte: cutoff } } })
      deletedCount += deleted.count
      batches++
    }
    for (;;) {
      const rows = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT id FROM "Note" WHERE "deletedAt" IS NOT NULL AND "deletedAt" <= ${cutoff}
        ORDER BY "deletedAt", id FOR UPDATE SKIP LOCKED LIMIT ${batchSize}
      `
      if (!rows.length) break
      const ids = rows.map((row) => row.id)
      const deleted = await tx.note.deleteMany({ where: { id: { in: ids }, deletedAt: { not: null, lte: cutoff } } })
      deletedNotesCount += deleted.count
      batches++
    }
    return { locked: false, deletedCount, deletedNotesCount, batches }
  }, { timeout: 120_000 })
  console.info("[purge-trash]", { startedAt, cutoff, dryRun, ...result })
  return { ...result, dryRun, warnings: [] as string[] }
}

export function isAllowedStatus(value: string): value is TaskStatus {
  return isValidTaskStatus(value)
}

export function normalizeTaskIds(taskIds: string[]) {
  return Array.from(new Set(taskIds.map((id) => id.trim()).filter(Boolean)))
}
