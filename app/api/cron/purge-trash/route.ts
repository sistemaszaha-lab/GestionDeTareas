import { NextResponse } from "next/server"
import { purgeExpiredTrash } from "@/lib/task-trash"

export const runtime = "nodejs"

export async function POST(req: Request) {
  try {
    const authHeader = req.headers.get("authorization")
    const secret = process.env.CRON_SECRET

    if (!secret) {
      return NextResponse.json({ error: "Server misconfiguration" }, { status: 500 })
    }

    if (authHeader !== `Bearer ${secret}`) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
    }

    const dryRun = new URL(req.url).searchParams.get("dry-run") !== "false"
    if (!dryRun && process.env.PURGE_TRASH_ENABLED !== "true") {
      return NextResponse.json({ error: "Purge disabled" }, { status: 423 })
    }
    const result = await purgeExpiredTrash(25, dryRun)
    if (result.locked) return NextResponse.json({ error: "Purge already running" }, { status: 409 })

    return NextResponse.json(
      {
        ok: true,
        deletedCount: result.deletedCount,
        deletedNotesCount: result.deletedNotesCount,
        dryRun: result.dryRun,
        batches: result.batches,
        warningsCount: result.warnings.length
      },
      { status: 200 }
    )
  } catch (error) {
    console.error("[POST /api/cron/purge-trash] Error", {
      message: error instanceof Error ? error.message : String(error)
    })
    return NextResponse.json({ error: "Internal Server Error" }, { status: 500 })
  }
}
