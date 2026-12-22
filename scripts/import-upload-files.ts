import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import fs from "node:fs/promises"
import path from "node:path"
import { readAttachment, storeAttachment, uploadKey } from "../lib/attachment-storage"

const directory = process.env.IMPORT_UPLOADS_DIR
if (!directory || !path.isAbsolute(directory)) throw new Error("IMPORT_UPLOADS_DIR debe ser un directorio absoluto")
const importDirectory: string = directory
const apply = process.env.IMPORT_UPLOADS_APPLY === "true"
const hash = (data: Buffer) => createHash("sha256").update(data).digest("hex")

async function main() {
  const entries = await fs.readdir(importDirectory, { withFileTypes: true })
  let verified = 0
  for (const entry of entries) {
    if (!entry.isFile()) throw new Error(`Entrada no regular: ${entry.name}`)
    uploadKey(entry.name)
    const body = await fs.readFile(path.join(importDirectory, entry.name))
    const digest = hash(body)
    if (apply) {
      const existing = await readAttachment(entry.name)
      if (existing) assert.equal(hash(existing.body), digest, `Objeto distinto ya existe: ${entry.name}`)
      else await storeAttachment(entry.name, body, "application/octet-stream")
      const confirmed = await readAttachment(entry.name)
      assert.ok(confirmed, `No se pudo recuperar ${entry.name}`)
      assert.equal(hash(confirmed.body), digest, `SHA-256 distinto: ${entry.name}`)
      verified++
    }
    console.log(JSON.stringify({ filename: entry.name, sha256: digest, applied: apply }))
  }
  console.log(JSON.stringify({ files: entries.length, verified, dryRun: !apply }))
}

main().catch((error) => { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1 })
