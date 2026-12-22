import { fail, now, type Bindings, type Ctx } from './core'

type Category = 'profiles' | 'feeds' | 'exercises' | 'thumbnails'
const host = 'media.undabang.site'
const imagePath = /^uploads\/(profiles|feeds|exercises|thumbnails)\/.+\.(jpe?g|png)$/i
const invalid = /[\0-\x1f\x7f\\]|(?:^|\/)\.{1,2}(?:\/|$)|\/\//

export function objectKey(input: string): string {
  let key = input
  if (input.startsWith('https://')) {
    const url = new URL(input)
    if (url.hostname !== host) fail('INVALID_FILE_NAME')
    key = decodeURIComponent(url.pathname.replace(/^\/(dev|prod)\//, ''))
  }
  if (invalid.test(key) || !imagePath.test(key)) fail('INVALID_FILE_NAME')
  return key
}

export async function upload(c: Ctx, file: File, category: Category, key?: string) {
  if (!file.size) fail('PICTURE_IS_EMPTY')
  if (file.size > 10 * 1024 * 1024) fail('INVALID_INPUT_VALUE', '파일은 10MB 이하여야 합니다.')
  const extension = /\.(png|jpe?g)$/i.exec(file.name)?.[0]
  if (!extension) fail('INVALID_INPUT_VALUE', '허용되지 않은 파일 확장자입니다.')
  const png = extension.toLowerCase() === '.png'
  const bytes = new Uint8Array(await file.slice(0, 8).arrayBuffer())
  const magic = png ? [137,80,78,71,13,10,26,10] : [255,216,255]
  if (!magic.every((v, i) => bytes[i] === v)) fail('INVALID_INPUT_VALUE', '이미지 형식이 올바르지 않습니다.')
  const month = now().slice(0, 7).replace('-', '/')
  const path = objectKey(key ?? `uploads/${category}/${c.var.memberId}/${month}/${crypto.randomUUID()}${extension}`)
  try {
    await c.env.MEDIA.put(path, file.stream(), { httpMetadata: { contentType: png ? 'image/png' : 'image/jpeg' } })
  } catch {
    fail('PICTURE_UPLOAD_FAILED')
  }
  const url = `https://${host}/${c.env.STAGE}/${path.split('/').map(encodeURIComponent).join('/')}`
  return { key: path, url, name: file.name.slice(0, 255), size: file.size, extension }
}

export async function trash(env: Bindings, urlOrKey: string) {
  const key = objectKey(urlOrKey)
  const source = await env.MEDIA.get(key)
  if (!source) return
  await env.MEDIA.put(`trash/${key}`, source.body, {
    httpMetadata: source.httpMetadata, customMetadata: source.customMetadata,
  })
  await env.MEDIA.delete(key)
}

export function discard(env: Bindings, key: string) {
  return env.MEDIA.delete(objectKey(key))
}

export async function media(request: Request, env: Bindings) {
  if (!['GET','HEAD'].includes(request.method)) return new Response(null, { status: 405 })
  const path = decodeURIComponent(new URL(request.url).pathname.slice(1))
  const prefix = `${env.STAGE}/`
  const key = path.startsWith(prefix) ? path.slice(prefix.length) : path
  const icon = env.STAGE === 'prod' && /^assets\/images\/exercises\/[^/]+\.png$/i.test(path)
  if (invalid.test(path) || !(icon || (path.startsWith(prefix) && imagePath.test(key)))) {
    return new Response(null, { status: 404 })
  }
  const object = request.method === 'HEAD' ? await env.MEDIA.head(key) : await env.MEDIA.get(key)
  if (!object) return new Response(null, { status: 404 })
  const headers = new Headers({
    'Content-Type': /\.png$/i.test(key) ? 'image/png' : 'image/jpeg',
    'Content-Length': String(object.size), 'ETag': object.httpEtag,
    'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; sandbox",
    'Cache-Control': icon ? 'public, max-age=86400' : 'no-store', 'Access-Control-Allow-Origin': '*',
  })
  return new Response('body' in object ? object.body as ReadableStream : null, { headers })
}
