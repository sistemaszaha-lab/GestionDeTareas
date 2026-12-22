import { GetObjectCommand, HeadObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3"

export class AttachmentStorageUnavailable extends Error {
  constructor() {
    super("Almacenamiento de archivos no disponible.")
    this.name = "AttachmentStorageUnavailable"
  }
}

type BucketConfig = { bucket: string; client: S3Client }

function bucketConfig(): BucketConfig {
  const bucket = process.env.ATTACHMENT_S3_BUCKET
  const region = process.env.ATTACHMENT_S3_REGION
  const endpoint = process.env.ATTACHMENT_S3_ENDPOINT
  const accessKeyId = process.env.ATTACHMENT_S3_ACCESS_KEY_ID
  const secretAccessKey = process.env.ATTACHMENT_S3_SECRET_ACCESS_KEY
  if (!bucket || !region || !endpoint || !accessKeyId || !secretAccessKey) throw new AttachmentStorageUnavailable()
  let parsed: URL
  try {
    parsed = new URL(endpoint)
  } catch {
    throw new AttachmentStorageUnavailable()
  }
  const localTest = process.env.NODE_ENV !== "production" && ["localhost", "127.0.0.1"].includes(parsed.hostname)
  if (parsed.protocol !== "https:" && !(localTest && parsed.protocol === "http:")) throw new AttachmentStorageUnavailable()
  return {
    bucket,
    client: new S3Client({
      region,
      endpoint: parsed.toString(),
      credentials: { accessKeyId, secretAccessKey },
      forcePathStyle: process.env.ATTACHMENT_S3_FORCE_PATH_STYLE === "true",
      requestChecksumCalculation: "WHEN_REQUIRED"
    })
  }
}

export function uploadKey(filename: string) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,254}$/.test(filename) || filename === "." || filename === "..") {
    throw new Error("Nombre de archivo inválido")
  }
  return `uploads/${filename}`
}

export async function storeAttachment(filename: string, body: Buffer, contentType: string) {
  const { bucket, client } = bucketConfig()
  const key = uploadKey(filename)
  try {
    await client.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: body, ContentType: contentType }))
    const head = await client.send(new HeadObjectCommand({ Bucket: bucket, Key: key }))
    if (head.ContentLength !== body.length) throw new AttachmentStorageUnavailable()
  } catch {
    throw new AttachmentStorageUnavailable()
  } finally {
    client.destroy()
  }
}

export async function readAttachment(filename: string) {
  const { bucket, client } = bucketConfig()
  try {
    const result = await client.send(new GetObjectCommand({ Bucket: bucket, Key: uploadKey(filename) }))
    if (!result.Body) throw new AttachmentStorageUnavailable()
    return { body: Buffer.from(await result.Body.transformToByteArray()), contentType: result.ContentType }
  } catch (error) {
    const name = error instanceof Error ? error.name : ""
    if (name === "NoSuchKey" || name === "NotFound") return null
    throw new AttachmentStorageUnavailable()
  } finally {
    client.destroy()
  }
}

export async function attachmentExists(filename: string) {
  const { bucket, client } = bucketConfig()
  try {
    await client.send(new HeadObjectCommand({ Bucket: bucket, Key: uploadKey(filename) }))
    return true
  } catch (error) {
    const name = error instanceof Error ? error.name : ""
    if (name === "NotFound" || name === "NoSuchKey") return false
    throw new AttachmentStorageUnavailable()
  } finally {
    client.destroy()
  }
}
