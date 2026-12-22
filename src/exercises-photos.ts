import { all, ApiError, fail, id, now, one, stmt, uuid, type Bindings, type Ctx } from './core'
import { discard, objectKey, trash, upload } from './media'
import { digest, mutate, replay, sync, type Mutation } from './exercises-sync'

type Task = { object_key: string; attempts: number }
type Uploaded = { key: string; url: string; name: string; extension: string; size: number }

export async function processTasks(env: Bindings, tasks: Task[]) {
  if (!tasks.length) return
  const updates = []
  for (const { object_key, attempts } of tasks) {
    try {
      await trash(env, object_key)
      updates.push(stmt(env.DB, 'DELETE FROM exercise_photo_cleanup WHERE object_key=?', object_key))
    } catch {
      updates.push(stmt(env.DB, `UPDATE exercise_photo_cleanup SET attempts=attempts+1, next_attempt_at=?
        WHERE object_key=? AND attempts=?`, now(Date.now() + 300_000), object_key, attempts))
    }
  }
  await env.DB.batch(updates)
}

export async function cleanupPhotos(env: Bindings): Promise<void> {
  // Each trash operation may require three R2 subrequests.
  const due = await all<Task>(env.DB, `SELECT object_key,attempts FROM exercise_photo_cleanup
    WHERE next_attempt_at<=? ORDER BY exercise_photo_cleanup_id LIMIT 15`, now())
  await processTasks(env, due)
}

function params(c: Ctx, name: string, form?: FormData) {
  const values = [...c.req.queries(name) ?? [], ...form?.getAll(name) ?? []]
  return values.flatMap(v => typeof v === 'string' ? v.split(',').map(x => x.trim()) : fail('INVALID_INPUT_VALUE'))
}

export async function addPictures(c: Ctx, exerciseId: number) {
  if (!c.req.header('content-type')?.toLowerCase().startsWith('multipart/form-data')) fail('INVALID_INPUT_VALUE')
  const form = await c.req.raw.formData().catch(() => fail('INVALID_INPUT_VALUE'))
  const files = form.getAll('pictures').map(f => typeof f === 'string' ? fail('INVALID_INPUT_VALUE') : f)
  const keys = params(c, 'uploadRequestId', form)
  const key = keys.length ? uuid(keys[0]) : null
  const ids = params(c, 'clientImageIds', form).map(uuid)
  if (!files.length || files.length > 5 || keys.length > 1 || ids.length !== (key ? files.length : 0)
    || new Set(ids).size !== ids.length) fail('INVALID_INPUT_VALUE')
  const fields = []
  if (key) {
    for (const [i, file] of files.entries()) fields.push([ids[i], file.name, file.type, file.size, await digest(await file.arrayBuffer())])
  }
  const s = await sync('UPLOAD_PICTURES', exerciseId, key, [fields])
  const db = c.env.DB
  // Every competing attempt gets private object keys. A losing attempt must not overwrite
  // the winner or remove its files when a receipt arrives during the upload.
  const uploaded: Uploaded[] = []
  let committed = false
  try {
    return await mutate(c, s, async () => {
      const count = await one<{ n: number }>(db, `SELECT count(*) n FROM exercise_pictures JOIN pictures USING(picture_id)
        WHERE exercise_id=? AND picture_deleted_at IS NULL`, exerciseId)
      if (count!.n + files.length > 5) fail('EXERCISE_PICTURE_COUNT_EXCEEDED')
      if (!uploaded.length) {
        for (const file of files) uploaded.push(await upload(c, file, 'exercises'))
      }
      const follow = []
      for (const file of uploaded) {
        follow.push(stmt(db, `INSERT INTO pictures(picture_name,picture_extension,picture_size,picture_url)
          SELECT ?,?,?,? WHERE changes()=1`, file.name.slice(0, 255), file.extension, file.size, file.url),
        stmt(db, `INSERT INTO exercise_pictures(picture_id,exercise_id) SELECT last_insert_rowid(),? WHERE changes()=1`, exerciseId))
      }
      return {
        set: 'version=version+1', values: [], follow,
        pictures: key ? uploaded.map((file, i) => ({ clientImageId: ids[i], pictureUrl: file.url })) : undefined,
        afterCommit: async () => { committed = true },
      }
    })
  } catch (error) {
    if (error instanceof ApiError) {
      if (error.key === 'EXERCISE_PICTURE_COUNT_EXCEEDED') {
        const prior = await replay(c, s)
        if (prior) return prior
      }
      if (error.key !== 'PICTURE_UPLOAD_FAILED') throw error
    }
    fail('EXERCISE_PICTURE_UPLOAD_FAILED')
  } finally {
    if (!committed && uploaded.length) {
      // A transport failure can leave a committed transaction without a response.
      const persisted = await one(db, `SELECT 1 FROM exercise_pictures JOIN pictures USING(picture_id)
        WHERE exercise_id=? AND picture_url=?`, exerciseId, uploaded[0].url)
      if (!persisted) await Promise.all(uploaded.map(file => discard(c.env, file.key)))
    }
  }
}

export async function remove(c: Ctx, exerciseId: number, picturesOnly: boolean) {
  const editId = c.req.query('editId')
  const key = editId == null ? null : uuid(editId)
  const ids = picturesOnly ? [...new Set(params(c, 'pictureIds').map(id))].sort((a, b) => a - b) : null
  if (ids && !ids.length) fail('INVALID_INPUT_VALUE')
  const s = await sync(picturesOnly ? 'DELETE_PICTURES' : 'DELETE', exerciseId, key, [ids ?? exerciseId])
  const db = c.env.DB
  const result = await mutate(c, s, async row => {
    const unchanged = { set: 'version=version', values: [] }
    if (!ids && row.exercise_deleted_at) return unchanged
    const pictures = await all<{ picture_id: number; picture_url: string; picture_deleted_at: string | null }>(db,
      `SELECT picture_id,picture_url,picture_deleted_at FROM exercise_pictures JOIN pictures USING(picture_id)
       WHERE exercise_id=? AND ${ids ? 'picture_id IN (SELECT value FROM json_each(?))' : 'picture_deleted_at IS NULL'}`,
      exerciseId, ...ids ? [JSON.stringify(ids)] : [])
    if (ids && pictures.length !== ids.length) fail('AUTHORIZATION_DENIED')
    const active = pictures.filter(p => !p.picture_deleted_at)
    if (ids && !active.length) return unchanged
    const time = now()
    const plan: Mutation = ids ? { set: 'version=version+1', values: [] }
      : { set: 'version=version+1, exercise_deleted_at=?', values: [time] }
    if (active.length) {
      const keys = active.map(p => objectKey(p.picture_url))
      plan.follow = [
        stmt(db, `UPDATE pictures SET picture_deleted_at=? WHERE changes()=1 AND picture_deleted_at IS NULL
          AND picture_id IN (SELECT value FROM json_each(?))`, time, JSON.stringify(active.map(p => p.picture_id))),
        stmt(db, `INSERT INTO exercise_photo_cleanup(object_key,next_attempt_at)
          SELECT value,? FROM json_each(?) WHERE changes()>0`, time, JSON.stringify(keys)),
      ]
      plan.afterCommit = async () => {
        try {
          await processTasks(c.env, keys.map(object_key => ({ object_key, attempts: 0 })))
        } catch (error) {
          console.warn('Exercise photo cleanup remains queued', error)
        }
      }
    }
    return plan
  })
  return key ? result : undefined
}
