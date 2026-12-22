import { all, fail, id, now, ok, stmt, type App } from './core'
import { discard, objectKey, upload } from './media'
import { processTasks } from './exercises-photos'

// Standalone picture uploads are never allowed to delete a profile, exercise or feed attachment.
export function registerPictureUploads(app: App) {
  app.post('/api/v1/pictures', async c => {
    const form = await c.req.raw.formData().catch(() => fail('INVALID_INPUT_VALUE'))
    const files = form.getAll('pictures')
    if (!files.length || files.length > 10) fail('INVALID_INPUT_VALUE')
    const images = []
    try {
      for (const file of files) {
        if (typeof file === 'string') fail('INVALID_INPUT_VALUE')
        images.push(await upload(c, file, 'profiles'))
      }
      const results = await c.env.DB.batch<{ picture_id: number }>(images.map(image => stmt(c.env.DB,
        `INSERT INTO pictures(picture_name,picture_extension,picture_size,picture_url) VALUES(?,?,?,?) RETURNING picture_id`,
        image.name, image.extension, image.size, image.url)))
      return ok(results.map(r => r.results[0].picture_id))
    } catch (error) {
      if (images.length) {
        const stored = await all<{ picture_url: string }>(c.env.DB,
          'SELECT picture_url FROM pictures WHERE picture_url IN (SELECT value FROM json_each(?))', JSON.stringify(images.map(i => i.url)))
        await Promise.all(images.filter(i => !stored.some(s => i.url === s.picture_url)).map(i => discard(c.env, i.key)))
      }
      throw error
    }
  })
  app.delete('/api/v1/pictures', async c => {
    const ids = [...new Set((c.req.queries('pictureIds') ?? []).flatMap(s => s.split(',')).map(id))]
    if (!ids.length || ids.length > 10) fail('INVALID_INPUT_VALUE')
    const db = c.env.DB
    const rows = await all<{ picture_url: string }>(db, `SELECT picture_url FROM pictures p
      WHERE picture_id IN (SELECT value FROM json_each(?)) AND picture_deleted_at IS NULL
      AND NOT EXISTS (SELECT 1 FROM member_pictures WHERE picture_id=p.picture_id)
      AND NOT EXISTS (SELECT 1 FROM exercise_pictures WHERE picture_id=p.picture_id)
      AND NOT EXISTS (SELECT 1 FROM feed_pictures WHERE picture_id=p.picture_id)`, JSON.stringify(ids))
    const keys = rows.map(r => objectKey(r.picture_url))
    if (keys.length !== ids.length || keys.some(k => !k.startsWith(`uploads/profiles/${c.var.memberId}/`))) fail('AUTHORIZATION_DENIED')
    const time = now()
    await db.batch([
      stmt(db, 'UPDATE pictures SET picture_deleted_at=? WHERE picture_id IN (SELECT value FROM json_each(?))', time, JSON.stringify(ids)),
      stmt(db, 'INSERT OR IGNORE INTO exercise_photo_cleanup(object_key,next_attempt_at) SELECT value,? FROM json_each(?)', time, JSON.stringify(keys)),
    ])
    await processTasks(c.env, keys.map(object_key => ({ object_key, attempts: 0 })))
    return ok()
  })
}
