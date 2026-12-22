import { NextResponse } from "next/server"
import type { NextRequest } from "next/server"
import { getToken } from "next-auth/jwt"
import { AUTH_COOKIE_NAME, verifyAuthToken } from "@/lib/auth"

const PUBLIC_PATHS = ["/login"]
const PUBLIC_EXTRA_PATHS = ["/complete-profile"]
const PUBLIC_API_PREFIXES = [
  "/api/auth",
  "/api/debug",
  "/api/tasks/reminders",
  "/api/cron"
]

export async function middleware(req: NextRequest) {
  const { pathname } = req.nextUrl

  const isPublicPath = [...PUBLIC_PATHS, ...PUBLIC_EXTRA_PATHS].some((p) => pathname === p || pathname.startsWith(`${p}/`))
  const isPublicApi = PUBLIC_API_PREFIXES.some((p) => pathname === p || pathname.startsWith(`${p}/`))

  if (isPublicPath || isPublicApi) return NextResponse.next()

  const needsAuth = pathname.startsWith("/dashboard") || pathname.startsWith("/api")
  if (!needsAuth) return NextResponse.next()

  const hasNextAuthCookie = Boolean(
    req.cookies.get("next-auth.session-token") || req.cookies.get("__Secure-next-auth.session-token")
  )
  const nextAuthToken = await getToken({
    req,
    secret: process.env.AUTH_SECRET ?? process.env.NEXTAUTH_SECRET
  }).catch((error) => {
    console.warn("[auth] middleware", { path: pathname, reason: "nextauth_token_error", errorName: error instanceof Error ? error.name : "Unknown" })
    return null
  })
  if (nextAuthToken) {
    return NextResponse.next()
  }

  const token = req.cookies.get(AUTH_COOKIE_NAME)?.value
  if (!token) return deny(req, hasNextAuthCookie ? "invalid_nextauth_cookie" : "missing_session_cookie")

  try {
    await verifyAuthToken(token)
    return NextResponse.next()
  } catch {
    return deny(req, "invalid_legacy_jwt")
  }
}

function deny(req: NextRequest, reason: string) {
  console.warn("[auth] middleware", { path: req.nextUrl.pathname, reason })
  if (req.nextUrl.pathname.startsWith("/api")) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401, headers: { "X-Auth-Stage": "middleware" } })
  }
  const url = req.nextUrl.clone()
  url.pathname = "/login"
  url.searchParams.set("next", req.nextUrl.pathname)
  return NextResponse.redirect(url)
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico).*)"]
}
