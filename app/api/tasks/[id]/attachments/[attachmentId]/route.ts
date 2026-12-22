import { NextRequest } from "next/server";
import { prisma } from "@/lib/prisma";
import { requireSession } from "@/lib/server-auth";
import { jsonError, jsonException, jsonOk } from "@/lib/http";
import { isAdmin, taskByIdWhere } from "@/lib/task-permissions";

export const runtime = "nodejs";

type Attachment = {
  id: string
  name: string
  url: string
  type: "file" | "link"
}

export async function DELETE(req: NextRequest, ctx: { params: Promise<{ id: string, attachmentId: string }> }) {
  try {
    const user = await requireSession(req);
    if (!user) return jsonError("Unauthorized", 401);

    const { id: taskId, attachmentId } = await Promise.resolve(ctx.params);
    const result = await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "Task" WHERE id = ${taskId} FOR UPDATE`
      const task = await tx.task.findFirst({
        where: taskByIdWhere(user, taskId),
        include: { assignedUsers: { select: { id: true } } }
      })
      if (!task) return "not-found"
      const canEdit = isAdmin(user) || task.assignedUsers.some((u) => u.id === user.id)
      if (!canEdit) return "forbidden"
      const attachments = Array.isArray(task.attachments) ? (task.attachments as Attachment[]) : []
      if (!attachments.some((a) => a.id === attachmentId)) return "attachment-not-found"
      // Sólo se retira esta referencia. La URL puede pertenecer también a otra tarea.
      await tx.task.update({
        where: { id: taskId, deletedAt: null },
        data: { attachments: attachments.filter((a) => a.id !== attachmentId) }
      })
      return "ok"
    });

    if (result === "not-found") return jsonError("Tarea no encontrada", 404)
    if (result === "forbidden") return jsonError("No tienes permisos para modificar esta tarea", 403)
    if (result === "attachment-not-found") return jsonError("Adjunto no encontrado", 404)

    return jsonOk({ ok: true });
  } catch (err) {
    return jsonException(err, { route: "DELETE /api/tasks/[id]/attachments/[attachmentId]" });
  }
}
