import { prisma } from "@/lib/prisma"
import { jsonError, jsonException, jsonOk } from "@/lib/http"
import { requireSession } from "@/lib/server-auth"
import { notePermanentDeleteSchema } from "@/lib/validators"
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

    const parsed = notePermanentDeleteSchema.safeParse(body)
    if (!parsed.success) return jsonError("Datos inválidos", 400)

    const noteIds = parsed.data.noteIds

    const ids = [...new Set(noteIds)]
    const deletedCount = await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "Note" WHERE id IN (${Prisma.join(ids)}) ORDER BY id FOR UPDATE`
      const notes = await tx.note.findMany({
        where: { id: { in: ids }, userId: user.id, deletedAt: { not: null } }, select: { id: true }
      })
      if (notes.length !== ids.length) return null
      const result = await tx.note.deleteMany({
        where: { id: { in: ids }, userId: user.id, deletedAt: { not: null } }
      })
      return result.count === ids.length ? result.count : null
    })
    if (deletedCount === null) {
      console.warn("[auth] permission", { operation: "permanent_delete_note", reason: "not_trashed_or_out_of_scope" })
      return jsonError("Una o más notas no están en la papelera o no tienes permisos", 403)
    }
    return jsonOk({ ok: true, deletedCount })
  } catch (err) {
    return prismaErrorResponse(err) ?? jsonException(err, { route: "POST /api/notes/trash/permanent" })
  }
}
