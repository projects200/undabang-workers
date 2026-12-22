import { ApiError, fail, now, ok, one, stmt, type Ctx } from './core'
import { processTasks } from './exercises-photos'
import { discard, objectKey, upload } from './media'

const owned = `FROM feeds f JOIN members m USING(member_id)
  WHERE f.feed_id=? AND f.member_id=? AND f.feed_deleted_at IS NULL AND m.member_deleted_at IS NULL`
const capacity = `SELECT
    (SELECT CAST(policy_value AS INTEGER) FROM policies WHERE policy_key='FEED_PICTURE_MAX_COUNT') -
    (SELECT count(*) FROM feed_pictures fp JOIN pictures p USING(picture_id)
      WHERE fp.feed_id=f.feed_id AND p.picture_deleted_at IS NULL) AS remaining
  ${owned}`

async function remainingSlots(c: Ctx, feedId: number) {
  const row = await one<{ remaining: number | null }>(c.env.DB, capacity, feedId, c.var.memberId)
  if (!row) fail('FEED_NOT_FOUND')
  if (row.remaining == null) fail('POLICY_NOT_FOUND', '요청한 정책 키(FEED_PICTURE_MAX_COUNT)가 존재하지 않습니다.')
  return row.remaining
}

export async function addFeedPictures(c: Ctx, feedId: number) {
  if (!c.req.header('content-type')?.toLowerCase().startsWith('multipart/form-data')) fail('INVALID_INPUT_VALUE')
  const form = await c.req.raw.formData().catch(() => fail('INVALID_INPUT_VALUE'))
  const files = form.getAll('pictures')
  if (!files.length || !files.every(file => typeof file !== 'string')) fail('INVALID_INPUT_VALUE')
  if (files.length > 5) fail('INVALID_INPUT_VALUE', '엔티티 유효성 검증에 실패했습니다.', {
    'createFeedPictures.feedPictureList': '최대 5개의 파일만 업로드 할 수 있습니다.',
  })
  for (const file of files) {
    if (!/\.(jpe?g|png)$/i.test(file.name)) fail('INVALID_INPUT_VALUE', '엔티티 유효성 검증에 실패했습니다.', {
      'createFeedPictures.feedPictureList': '허용되지 않은 파일 확장자입니다.',
    })
  }
  if (await remainingSlots(c, feedId) < files.length) fail('FEED_PICTURE_MAX_COUNT_EXCEED')

  const db = c.env.DB
  const uploaded: { key: string; url: string }[] = []
  const writes: D1PreparedStatement[] = []
  try {
    for (const file of files) {
      const image = await upload(c, file, 'feeds')
      uploaded.push(image)
      // The first insert rechecks the entire request's quota after R2 I/O. Every
      // subsequent insert is conditional on the previous write in this same batch.
      const first = uploaded.length === 1
      writes.push(stmt(db, `INSERT INTO pictures(picture_name,picture_extension,picture_size,picture_url)
          SELECT ?,?,?,? WHERE ${first ? `(${capacity}) >= ?` : 'changes()=1'}
          RETURNING picture_id AS pictureId, picture_url AS pictureUrl`,
        image.name.slice(0, 255), image.extension, image.size, image.url,
        ...first ? [feedId, c.var.memberId, files.length] : []),
      stmt(db, `INSERT INTO feed_pictures(picture_id,feed_id) SELECT last_insert_rowid(),? WHERE changes()=1`, feedId))
    }
    const results = await db.batch(writes)
    if (!results[0].results.length) {
      await remainingSlots(c, feedId)
      fail('FEED_PICTURE_MAX_COUNT_EXCEED')
    }
    return ok(results.flatMap(result => result.results), 'CREATED', 201)
  } catch (error) {
    // A lost batch response can follow a successful commit. All links commit together.
    if (uploaded.length && !await one(db, `SELECT 1 FROM feed_pictures JOIN pictures USING(picture_id)
      WHERE feed_id=? AND picture_url=?`, feedId, uploaded[0].url)) {
      await Promise.all(uploaded.map(image => discard(c.env, image.key)))
    }
    if (error instanceof ApiError) throw error
    fail('PICTURE_UPLOAD_FAILED')
  }
}

export async function deleteFeedPicture(c: Ctx, feedId: number, pictureId: number) {
  const db = c.env.DB
  const target = `picture_id=? AND picture_deleted_at IS NULL AND EXISTS (
    SELECT 1 FROM feed_pictures fp WHERE fp.picture_id=pictures.picture_id AND fp.feed_id IN (SELECT f.feed_id ${owned}))`
  const image = await one<{ picture_url: string | null }>(db, `SELECT picture_url FROM pictures WHERE ${target}`,
    pictureId, feedId, c.var.memberId)
  if (!image) {
    if (!await one(db, `SELECT 1 ${owned}`, feedId, c.var.memberId)) fail('FEED_NOT_FOUND')
    fail('FEED_PICTURE_NOT_FOUND')
  }
  const deletedAt = now()
  const writes = [stmt(db, `UPDATE pictures SET picture_deleted_at=? WHERE ${target}`,
    deletedAt, pictureId, feedId, c.var.memberId)]
  // Use the shared R2 cleanup queue so an outage can't leave an untracked live object.
  const key = image.picture_url && objectKey(image.picture_url)
  if (key) writes.push(stmt(db, `INSERT INTO exercise_photo_cleanup(object_key,next_attempt_at)
    SELECT ?,? WHERE changes()=1`, key, deletedAt))
  const [deleted] = await db.batch(writes)
  if (!deleted.meta.changes) fail('FEED_PICTURE_NOT_FOUND')
  if (key) await processTasks(c.env, [{ object_key: key, attempts: 0 }])
  return ok(null, 'DELETED')
}
