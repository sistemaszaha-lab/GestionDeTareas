import assert from "node:assert/strict"

// Read-only smoke test for a designated account after an authorized deployment.
// Supply credentials through the environment; never print cookies or tokens.
const base = process.env.SMOKE_BASE_URL ?? ""
const username = process.env.SMOKE_USERNAME ?? ""
const password = process.env.SMOKE_PASSWORD ?? ""
if (!base || !username || !password) throw new Error("SMOKE_BASE_URL, SMOKE_USERNAME y SMOKE_PASSWORD son requeridos")
const origin = new URL(base).origin
if (!origin.startsWith("https://") && !origin.startsWith("http://127.0.0.1:")) throw new Error("Se requiere HTTPS o localhost")

function cookies(response: Response) {
  return response.headers.getSetCookie().map((line) => line.split(";", 1)[0]).join("; ")
}

async function call(path: string, cookie = "", init: RequestInit = {}) {
  return fetch(`${origin}${path}`, {
    ...init,
    headers: { ...(init.headers ?? {}), ...(cookie ? { cookie } : {}) },
    redirect: "manual"
  })
}

async function main() {
  const anonymous = await call("/api/tasks/trash")
  assert.equal(anonymous.status, 401)
  assert.equal(anonymous.headers.get("x-auth-stage"), "middleware")

  const legacyLogin = await call("/api/auth/login", "", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username, password })
  })
  assert.equal(legacyLogin.status, 200)
  const legacyCookie = cookies(legacyLogin)
  assert.ok(legacyCookie.includes("auth_token="))
  const legacyTrash = await call("/api/tasks/trash", legacyCookie)
  assert.equal(legacyTrash.status, 200)

  const csrfResponse = await call("/api/auth/csrf")
  assert.equal(csrfResponse.status, 200)
  const csrf = (await csrfResponse.json()).csrfToken as string
  const form = new URLSearchParams({ csrfToken: csrf, username, password, callbackUrl: `${origin}/dashboard`, json: "true" })
  const nextAuthLogin = await call("/api/auth/callback/credentials", cookies(csrfResponse), {
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: form
  })
  const nextAuthCookie = cookies(nextAuthLogin)
  assert.ok(nextAuthCookie.includes("next-auth.session-token=") || nextAuthCookie.includes("__Secure-next-auth.session-token="))
  const nextAuthTrash = await call("/api/tasks/trash", nextAuthCookie)
  assert.equal(nextAuthTrash.status, 200)

  console.log(JSON.stringify({ origin, anonymous: anonymous.status, anonymousStage: anonymous.headers.get("x-auth-stage"), legacyLogin: legacyLogin.status, legacyTrash: legacyTrash.status, nextAuthLogin: nextAuthLogin.status, nextAuthTrash: nextAuthTrash.status }))
}

main().catch((error) => { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1 })
