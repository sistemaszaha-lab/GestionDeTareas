import { prisma } from "@/lib/prisma"
import { requireSession } from "@/lib/server-auth"
import { AttachmentStorageUnavailable, readAttachment, uploadKey } from "@/lib/attachment-storage"

export const runtime = "nodejs"

export async function GET(req: Request, ctx: { params: Promise<{ filename: string }> }) {
  const { filename } = await ctx.params
  try {
    uploadKey(filename)
  } catch {
    return new Response("Not found", { status: 404 })
  }

  const user = await requireSession(req)
  if (!user) return new Response("Unauthorized", { status: 401 })

  const url = `/uploads/${filename}`
  const referencedTask = await prisma.task.findFirst({
    where: {
      attachments: { array_contains: [{ type: "file", url }] },
      ...(user.role === "ADMIN" ? {} : { assignedUsers: { some: { id: user.id } } })
    },
    select: { id: true }
  })
  if (!referencedTask) return new Response("Not found", { status: 404 })

  try {
    const object = await readAttachment(filename)
    if (!object) return new Response("Not found", { status: 404 })
    return new Response(new Uint8Array(object.body), {
      headers: {
        "Content-Type": object.contentType || "application/octet-stream",
        "Content-Disposition": `attachment; filename="${filename.replaceAll('"', "")}"`,
        "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff"
      }
    })
  } catch (error) {
    if (error instanceof AttachmentStorageUnavailable) return new Response("Storage unavailable", { status: 503 })
    throw error
  }
}
