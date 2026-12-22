import { fail, id, now, ok, one, stmt, type App, type Ctx } from './core'
import { discard, objectKey, upload } from './media'
import { processTasks } from './exercises-photos'

type ProfileImage = {
  profileImageId: number
  profileImageUrl: string
  profileImageName: string
  profileImageExtension: string
}

const activePictures = `FROM member_pictures mp JOIN pictures p ON p.picture_id = mp.picture_id
  WHERE mp.member_id = ? AND mp.member_pictures_deleted_at IS NULL AND p.picture_deleted_at IS NULL`

async function listPictures(c: Ctx) {
  const db = c.env.DB
  const [member, images] = await db.batch([
    stmt(db, 'SELECT member_picture_id FROM members WHERE member_id = ? AND member_deleted_at IS NULL', c.var.memberId),
    stmt(db, `SELECT p.picture_id AS profileImageId, p.picture_url AS profileImageUrl,
      p.picture_name AS profileImageName, p.picture_extension AS profileImageExtension
      ${activePictures} ORDER BY p.picture_id`, c.var.memberId),
  ])
  const owner = member.results[0] as { member_picture_id: number | null } | undefined
  if (!owner) fail('MEMBER_NOT_FOUND')
  const profileImages = images.results as ProfileImage[]
  const representativeProfileImage = profileImages.find(image => image.profileImageId === owner.member_picture_id) ?? null
  return ok({ representativeProfileImage, profileImageCount: profileImages.length, profileImages })
}

async function createPicture(c: Ctx) {
  const form = await c.req.raw.formData().catch(() => fail('INVALID_INPUT_VALUE'))
  const file = form.get('profilePicture')
  if (!file || typeof file === 'string') fail('INTERNAL_SERVER_ERROR', "Required part 'profilePicture' is not present.")
  if (!file.size) fail('PICTURE_IS_EMPTY')
  if (!/\.(jpe?g|png)$/i.test(file.name)) {
    fail('INVALID_INPUT_VALUE', '요청 파라미터 유효성 검증에 실패했습니다.', { profilePicture: '허용되지 않은 파일 확장자입니다.' })
  }
  const db = c.env.DB
  const owner = c.var.memberId
  const image = await upload(c, file, 'profiles')
  let result: D1Result<{ pictureId: number }>[]
  try {
    result = await db.batch<{ pictureId: number }>([
      stmt(db, `INSERT INTO pictures (picture_name, picture_extension, picture_size, picture_url)
        SELECT ?, ?, ?, ? FROM members WHERE member_id = ? AND member_deleted_at IS NULL`,
        image.name.slice(0, 255), image.extension, image.size, image.url, owner),
      stmt(db, `INSERT INTO member_pictures (picture_id, member_id)
        SELECT last_insert_rowid(), ? WHERE changes() = 1`, owner),
      stmt(db, `UPDATE members SET member_picture_id = last_insert_rowid()
        WHERE member_id = ? AND member_deleted_at IS NULL AND changes() = 1 RETURNING member_picture_id AS pictureId`, owner),
    ])
  } catch {
    // A failed D1 response can follow a successful commit. Never discard a linked object.
    const persisted = await one(db, `SELECT 1 FROM member_pictures JOIN pictures USING (picture_id)
      WHERE member_id = ? AND picture_url = ?`, owner, image.url)
    if (!persisted) await discard(c.env, image.key)
    fail('PICTURE_UPLOAD_FAILED')
  }
  const link = result[2].results[0]
  if (!link) {
    await discard(c.env, image.key)
    fail('MEMBER_NOT_FOUND')
  }
  return ok({ pictureId: link.pictureId, profileImageUrl: image.url }, 'CREATED', 201)
}

async function represent(c: Ctx) {
  const pictureId = id(c.req.param('pictureId'))
  const updated = await one(c.env.DB, `UPDATE members SET member_picture_id = ?
    WHERE member_id = ? AND member_deleted_at IS NULL AND EXISTS (SELECT 1 ${activePictures} AND p.picture_id = ?)
    RETURNING member_picture_id AS profileImageId`, pictureId, c.var.memberId, c.var.memberId, pictureId)
  if (!updated) {
    if (!await one(c.env.DB, 'SELECT 1 FROM pictures WHERE picture_id = ? AND picture_deleted_at IS NULL', pictureId)) {
      fail('PICTURE_NOT_FOUND')
    }
    fail('AUTHORIZATION_DENIED')
  }
  return ok(updated, 'UPDATED')
}

async function deletePicture(c: Ctx) {
  const db = c.env.DB
  const memberId = c.var.memberId
  const pictureId = id(c.req.param('pictureId'))
  const image = await one<{ member_id: string | null; picture_url: string | null; member_pictures_url: string | null }>(db,
    `SELECT mp.member_id, p.picture_url, mp.member_pictures_url FROM pictures p
      LEFT JOIN member_pictures mp ON mp.picture_id = p.picture_id AND mp.member_pictures_deleted_at IS NULL
        AND p.picture_deleted_at IS NULL WHERE p.picture_id = ?`, pictureId)
  if (!image) fail('PICTURE_NOT_FOUND')
  if (image.member_id !== memberId) fail('AUTHORIZATION_DENIED')
  const keys = new Set<string>()
  if (image.picture_url) keys.add(objectKey(image.picture_url))
  if (image.member_pictures_url) keys.add(objectKey(image.member_pictures_url))
  const deletedAt = now()
  const writes = [
    stmt(db, `UPDATE member_pictures SET member_pictures_deleted_at = ?
      WHERE picture_id = ? AND member_id = ? AND member_pictures_deleted_at IS NULL
        AND EXISTS (SELECT 1 FROM members WHERE member_id = ? AND member_deleted_at IS NULL)
        AND EXISTS (SELECT 1 FROM pictures WHERE picture_id = ? AND picture_deleted_at IS NULL)`,
      deletedAt, pictureId, memberId, memberId, pictureId),
    stmt(db, 'UPDATE pictures SET picture_deleted_at = ? WHERE picture_id = ? AND changes() = 1', deletedAt, pictureId),
  ]
  // Queue object removal in the same transaction as the soft delete. A transient R2
  // failure leaves a durable task for the shared photo cleanup worker.
  if (keys.size) writes.push(stmt(db, `INSERT INTO exercise_photo_cleanup (object_key, next_attempt_at)
    SELECT value, ? FROM json_each(?) WHERE changes() = 1`, deletedAt, JSON.stringify([...keys])))
  writes.push(stmt(db, `UPDATE members SET member_picture_id = (
      SELECT p.picture_id ${activePictures} ORDER BY p.picture_created_at DESC, p.picture_id DESC LIMIT 1)
    WHERE member_id = ? AND member_picture_id = ? AND changes() > 0`, memberId, memberId, pictureId))
  const [deleted] = await db.batch(writes)
  if (!deleted.meta.changes) fail('PICTURE_NOT_FOUND')
  await processTasks(c.env, [...keys].map(object_key => ({ object_key, attempts: 0 })))
  return ok(null, 'DELETED')
}

export function registerPictures(app: App): void {
  app.get('/api/v1/profile-pictures', listPictures)
  app.post('/api/v1/profile-pictures', createPicture)
  app.put('/api/v1/profile-pictures/:pictureId/represent', represent)
  app.delete('/api/v1/profile-pictures/:pictureId', deletePicture)
}
