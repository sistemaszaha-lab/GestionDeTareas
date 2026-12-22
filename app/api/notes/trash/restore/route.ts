import { prisma } from "@/lib/prisma"
import { jsonError, jsonException, jsonOk } from "@/lib/http"
import { requireSession } from "@/lib/server-auth"
import { noteRestoreBulkSchema } from "@/lib/validators"
import { Prisma } from "@prisma/client"

export const runtime = "nodejs"

function prismaErrorResponse(err: unknown) {
  if (err instanceof Prisma.PrismaClientValidationError) {
    return jsonError("Datos inválidos", 400)
  }
  return null
}

export async function POST(req: Request) {
  try {
    const user = await requireSession(req)
    if (!user) return jsonError("Unauthorized", 401)

    const body = await req.json().catch(() => null)
    if (!body) return jsonError("Body requerido", 400)

    const parsed = noteRestoreBulkSchema.safeParse(body)
    if (!parsed.success) return jsonError("Datos inválidos", 400)

    const noteIds = [...new Set(parsed.data.noteIds)]
    const restored = await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "Note" WHERE id IN (${Prisma.join(noteIds)}) ORDER BY id FOR UPDATE`
      const notes = await tx.note.findMany({
        where: { id: { in: noteIds }, userId: user.id, deletedAt: { not: null } }, select: { id: true }
      })
      if (notes.length !== noteIds.length) return false
      const result = await tx.note.updateMany({
        where: { id: { in: noteIds }, userId: user.id, deletedAt: { not: null } },
        data: { deletedAt: null, deletedById: null }
      })
      return result.count === noteIds.length
    })
    if (!restored) return jsonError("Una o más notas no están en la papelera o no tienes permisos", 403)

    return jsonOk({ ok: true })
  } catch (err) {
    return prismaErrorResponse(err) ?? jsonException(err, { route: "POST /api/notes/trash/restore" })
  }
}
