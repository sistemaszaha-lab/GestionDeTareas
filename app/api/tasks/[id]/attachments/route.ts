import { NextRequest } from "next/server"
import { prisma } from "@/lib/prisma"
import { requireSession } from "@/lib/server-auth"
import { jsonError, jsonException, jsonOk } from "@/lib/http"
import { isAdmin, taskByIdWhere } from "@/lib/task-permissions"
import path from "path"
import crypto from "crypto"
import { AttachmentStorageUnavailable, storeAttachment } from "@/lib/attachment-storage"

export const runtime = "nodejs"

type Attachment = {
  id: string
  name: string
  url: string
  type: "file" | "link"
  fileType?: string
  createdAt: string
}

function getFiles(formData: FormData) {
  const multipleFiles = formData
    .getAll("files")
    .filter((value): value is File => value instanceof File && value.size > 0)

  if (multipleFiles.length > 0) return multipleFiles

  const singleFile = formData.get("file")
  if (singleFile instanceof File && singleFile.size > 0) return [singleFile]

  return []
}

export async function POST(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  try {
    if (process.env.ATTACHMENT_UPLOADS_DISABLED === "true") {
      return jsonError("Subidas temporalmente deshabilitadas", 503)
    }
    const user = await requireSession(req)
    if (!user) return jsonError("Unauthorized", 401)

    const { id: taskId } = await Promise.resolve(ctx.params)
    const task = await prisma.task.findFirst({
      where: taskByIdWhere(user, taskId),
      include: { assignedUsers: { select: { id: true } } }
    })
    if (!task) return jsonError("Tarea no encontrada", 404)

    const canEdit = isAdmin(user) || task.assignedUsers.some((u) => u.id === user.id)
    if (!canEdit) return jsonError("No tienes permisos para adjuntar archivos a esta tarea", 403)

    const formData = await req.formData()
    const files = getFiles(formData)
    const linkUrl = formData.get("url") as string | null
    const linkName = formData.get("name") as string | null

    const newAttachments: Attachment[] = []

    if (files.length > 0) {
      for (const file of files) {
        if (file.size > 5 * 1024 * 1024) {
          return jsonError("El archivo excede el límite de 5MB", 400)
        }
      }

      for (const file of files) {
        const buffer = Buffer.from(await file.arrayBuffer())
        const ext = path.extname(file.name).toLowerCase().replace(/[^a-z0-9.]/g, "").slice(0, 16)
        const filename = `${crypto.randomUUID()}${ext}`
        await storeAttachment(filename, buffer, file.type || "application/octet-stream")

        newAttachments.push({
          id: crypto.randomUUID(),
          name: file.name,
          url: `/uploads/${filename}`,
          type: "file",
          fileType: file.type,
          createdAt: new Date().toISOString()
        })
      }
    } else if (linkUrl && linkName) {
      newAttachments.push({
        id: crypto.randomUUID(),
        name: linkName,
        url: linkUrl,
        type: "link",
        createdAt: new Date().toISOString()
      })
    } else {
      return jsonError("Datos inválidos", 400)
    }

    const updatedAttachments = await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "Task" WHERE id = ${taskId} FOR UPDATE`
      const current = await tx.task.findFirst({ where: taskByIdWhere(user, taskId) })
      if (!current) return null
      const existing = Array.isArray(current.attachments) ? (current.attachments as Attachment[]) : []
      const next = [...existing, ...newAttachments]
      await tx.task.update({ where: { id: taskId, deletedAt: null }, data: { attachments: next } })
      return next
    })
    if (!updatedAttachments) return jsonError("Tarea no disponible para adjuntar archivos", 409)

    return jsonOk({
      attachment: newAttachments[0] ?? null,
      attachments: updatedAttachments
    })
  } catch (err) {
    if (err instanceof AttachmentStorageUnavailable) {
      console.warn("[attachments] storage unavailable during upload")
      return jsonError("Almacenamiento de archivos no disponible", 503)
    }
    return jsonException(err, { route: "POST /api/tasks/[id]/attachments" })
  }
}
