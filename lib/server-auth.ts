import { cookies } from "next/headers"
import { getServerSession } from "next-auth/next"
import { authOptions } from "@/auth"
import { prisma } from "@/lib/prisma"
import { AUTH_COOKIE_NAME, verifyAuthToken } from "@/lib/auth"

export type AuthUser = {
  id: string
  username: string
  name: string
  role: "ADMIN" | "USER"
}

export async function requireSession(_req: Request): Promise<AuthUser | null> {
  const path = new URL(_req.url).pathname
  const nextAuthSession = await getServerSession(authOptions).catch((error) => {
    console.warn("[auth] handler", { path, reason: "nextauth_session_error", errorName: error instanceof Error ? error.name : "Unknown" })
    return null
  })
  const nextAuthUser = nextAuthSession?.user as any

  if (nextAuthUser?.id) {
    if (nextAuthUser.username && nextAuthUser.role && nextAuthUser.name) {
      return {
        id: nextAuthUser.id,
        username: nextAuthUser.username,
        name: nextAuthUser.name,
        role: nextAuthUser.role
      }
    }

    const user = await prisma.user.findUnique({ where: { id: nextAuthUser.id } })
    if (!user) {
      console.warn("[auth] handler", { path, reason: "session_user_not_found" })
      return null
    }
    return {
      id: user.id,
      username: user.username,
      name: user.name,
      role: user.role
    }
  }

  const token = (await cookies()).get(AUTH_COOKIE_NAME)?.value
  if (!token) {
    console.warn("[auth] handler", { path, reason: nextAuthSession ? "session_missing_identity" : "no_valid_session" })
    return null
  }
  try {
    const payload = await verifyAuthToken(token)
    return {
      id: payload.sub,
      username: payload.username,
      name: payload.name,
      role: payload.role
    }
  } catch {
    console.warn("[auth] handler", { path, reason: "invalid_legacy_jwt" })
    return null
  }
}
