import { z } from 'zod'
import { all, fail, id, now, ok, one, run, stmt, uuid, type App, type Ctx } from './core'
import { addFeedPictures, deleteFeedPicture } from './feeds-pictures'

const nonBlank = (message: string) => z.string({ error: message }).regex(/\S/, message)
const feedRequest = z.object({
  feedContent: nonBlank('피드 내용을 입력해주세요.'),
  feedTypeId: z.int().nullish(),
})
const commentRequest = z.object({
  content: nonBlank('댓글 내용은 필수입니다.'),
  parentCommentId: z.int().nullish(),
  taggedMemberId: z.string().transform(uuid).nullish(),
})
const likeRequest = z.object({ liked: z.boolean({ error: '좋아요 여부는 필수 값입니다.' }) })

// ?1 is always the authenticated viewer. Apply the same visibility rules to direct
// lookups and mutations as to lists, including replies under hidden parents.
const visibleMembers = `WITH blocked(id) AS (
    SELECT blocked_id FROM member_blocks WHERE blocker_id=?1 AND member_block_deleted_at IS NULL
    UNION ALL
    SELECT blocker_id FROM member_blocks WHERE blocked_id=?1 AND member_block_deleted_at IS NULL
  ), visible_members AS NOT MATERIALIZED (
    SELECT member_id, member_nickname, member_picture_id FROM members
    WHERE member_deleted_at IS NULL AND member_id NOT IN (SELECT id FROM blocked)
  )`
const visibleFeeds = `${visibleMembers}, visible_feeds AS (
    SELECT f.* FROM feeds f JOIN visible_members m USING(member_id)
    WHERE f.feed_deleted_at IS NULL
  )`
const visibleComments = `${visibleFeeds}, live_comments AS NOT MATERIALIZED (
    SELECT c.*, m.member_nickname, m.member_picture_id FROM comments c JOIN visible_members m USING(member_id)
    WHERE c.comment_deleted_at IS NULL
  ), visible_comments AS (
    SELECT c.* FROM live_comments c JOIN visible_feeds f USING(feed_id)
    WHERE c.parent_comment_id IS NULL OR EXISTS (
      SELECT 1 FROM live_comments p WHERE p.comment_id=c.parent_comment_id
        AND p.feed_id=c.feed_id AND p.parent_comment_id IS NULL)
  )`

const feedFields = `f.feed_id AS feedId, f.feed_content AS feedContent, f.feed_likes_cnt AS feedLikesCount,
    f.feed_comments_cnt AS feedCommentsCount, t.feed_type_id AS feedTypeId,
    t.feed_type_name AS feedTypeName, t.feed_type_desc AS feedTypeDesc`
const authorFields = `m.member_id AS memberId, m.member_nickname AS nickname,
    CASE WHEN p.picture_id IS NOT NULL THEN mp.member_pictures_url END AS thumbnailUrl, p.picture_url AS profileUrl`
const authorPictures = `LEFT JOIN member_pictures mp ON mp.picture_id=m.member_picture_id
      AND mp.member_id=m.member_id AND mp.member_pictures_deleted_at IS NULL
    LEFT JOIN pictures p ON p.picture_id=mp.picture_id AND p.picture_deleted_at IS NULL`
const typeJoin = 'LEFT JOIN feed_types t ON t.feed_type_id=f.feed_type_id'

// Aggregate each feed's pictures independently, so pictures never multiply page rows.
function feedQuery(mine: boolean) {
  return `${visibleMembers}
    SELECT ${feedFields}, f.feed_created_at AS feedCreatedAt,
      EXISTS (SELECT 1 FROM feed_likes WHERE member_id=?1 AND feed_id=f.feed_id) AS feedIsLiked,
      EXISTS (SELECT 1 FROM comments WHERE member_id=?1 AND feed_id=f.feed_id
        AND comment_deleted_at IS NULL) AS feedHasCommented,
      (SELECT json_group_array(json_object('feedPictureId', picture_id, 'feedPictureUrl', picture_url))
       FROM (SELECT fp.picture_id, image.picture_url FROM feed_pictures fp JOIN pictures image USING(picture_id)
         WHERE fp.feed_id=f.feed_id AND image.picture_deleted_at IS NULL ORDER BY fp.picture_id)) AS feedPictures
      ${mine ? '' : `, ${authorFields}`}
    FROM feeds f ${typeJoin}
    ${mine ? '' : `JOIN visible_members m ON m.member_id=f.member_id ${authorPictures}`}
    WHERE f.feed_deleted_at IS NULL ${mine ? 'AND f.member_id=?1' : ''}`
}

type FeedRow = { feedIsLiked: number; feedHasCommented: number; feedPictures: string }
function feedView(row: FeedRow) {
  return {
    ...row,
    feedIsLiked: Boolean(row.feedIsLiked),
    feedHasCommented: Boolean(row.feedHasCommented),
    feedPictures: JSON.parse(row.feedPictures),
  }
}

async function listFeeds(c: Ctx, mine: boolean) {
  const db = c.env.DB
  const { prevFeedId, size } = c.req.query()
  // Spring's PageableDefault is 10; it caps requested page sizes at 2000.
  const requested = Number(size)
  const limit = Number.isInteger(requested) && requested > 0 ? Math.min(2000, requested) : 10
  const cursor = prevFeedId ? z.coerce.number().int().parse(prevFeedId) : null
  const query = stmt(db, `${feedQuery(mine)} ${cursor == null ? '' : 'AND f.feed_id < ?3'}
    ORDER BY f.feed_id DESC LIMIT ?2`, c.var.memberId, limit + 1, ...cursor == null ? [] : [cursor])
  const statements = [query]
  if (mine) statements.push(stmt(db, `SELECT ${authorFields} FROM members m ${authorPictures}
    WHERE m.member_id=? AND m.member_deleted_at IS NULL`, c.var.memberId))
  const [page, profile] = await db.batch<Record<string, unknown>>(statements)
  if (mine && !profile.results.length) fail('MEMBER_NOT_FOUND')
  const rows = page.results as FeedRow[]
  const hasNext = rows.length > limit
  if (hasNext) rows.pop()
  return ok({ ...profile?.results[0], hasNext, feeds: rows.map(feedView) })
}

const ownedFeed = 'member_id=?1 AND feed_id=?2 AND feed_deleted_at IS NULL'
const validType = '(?3 IS NULL OR EXISTS (SELECT 1 FROM feed_types WHERE feed_type_id=?3))'

async function createFeed(c: Ctx) {
  const { feedContent, feedTypeId } = feedRequest.parse(await c.req.json())
  const row = await one(c.env.DB, `INSERT INTO feeds(member_id,feed_content,feed_type_id)
    SELECT ?1,?2,?3 WHERE ${validType} RETURNING feed_id AS feedId`, c.var.memberId, feedContent, feedTypeId ?? null)
  if (!row) fail('FEED_TYPE_NOT_FOUND')
  return ok(row, 'CREATED', 201)
}

async function updateFeed(c: Ctx, feedId: number) {
  const { feedContent, feedTypeId } = feedRequest.parse(await c.req.json())
  const db = c.env.DB
  const [update, current] = await db.batch([
    stmt(db, `UPDATE feeds SET feed_content=?4, feed_type_id=?3, feed_updated_at=?5
      WHERE ${ownedFeed} AND ${validType}`, c.var.memberId, feedId, feedTypeId ?? null, feedContent, now()),
    stmt(db, `SELECT ${feedFields} FROM feeds f ${typeJoin} WHERE ${ownedFeed}`, c.var.memberId, feedId),
  ])
  if (!current.results.length) fail('FEED_NOT_FOUND')
  if (!update.meta.changes) fail('FEED_TYPE_NOT_FOUND')
  return ok(current.results[0], 'UPDATED')
}

type CommentView = {
  commentId: number
  memberId: string
  memberNickname: string
  memberProfileImageUrl: string | null
  memberThumbnailUrl: null
  content: string
  likesCount: number
  commentIsLiked: boolean
  createdAt: string
  taggedMember: { memberId: string | null; memberNickname: string | null }
  children: CommentView[]
}
type CommentRow = Omit<CommentView, 'taggedMember' | 'children' | 'commentIsLiked' | 'memberThumbnailUrl'> & {
  parentId: number | null
  taggedId: string | null
  taggedNickname: string | null
  commentIsLiked: number
}

async function listComments(c: Ctx, feedId: number) {
  const rows = await all<CommentRow>(c.env.DB, `${visibleComments}
    SELECT m.comment_id AS commentId, m.parent_comment_id AS parentId, m.member_id AS memberId,
      m.member_nickname AS memberNickname, p.picture_url AS memberProfileImageUrl,
      m.comment_content AS content, m.comment_likes_cnt AS likesCount, m.comment_created_at AS createdAt,
      EXISTS (SELECT 1 FROM comment_likes WHERE comment_id=m.comment_id AND member_id=?1) AS commentIsLiked,
      tagged.member_id AS taggedId, tagged.member_nickname AS taggedNickname
    FROM visible_comments m ${authorPictures}
    LEFT JOIN comment_tags ct ON ct.comment_id=m.comment_id
    LEFT JOIN visible_members tagged ON tagged.member_id=ct.tagged_member_id
    WHERE m.feed_id=?2
    ORDER BY m.parent_comment_id IS NOT NULL, m.comment_created_at, m.comment_id`, c.var.memberId, feedId)
  if (!rows.length && !await one(c.env.DB, `${visibleFeeds} SELECT 1 FROM visible_feeds WHERE feed_id=?2`,
    c.var.memberId, feedId)) fail('FEED_NOT_FOUND')

  const parents = new Map<number, CommentView>()
  for (const { parentId, taggedId, taggedNickname, commentIsLiked, ...fields } of rows) {
    const comment: CommentView = {
      ...fields, memberThumbnailUrl: null, commentIsLiked: Boolean(commentIsLiked),
      taggedMember: { memberId: taggedId, memberNickname: taggedNickname }, children: [],
    }
    if (parentId == null) parents.set(comment.commentId, comment)
    else parents.get(parentId)!.children.push(comment)
  }
  return ok([...parents.values()])
}

const validParent = `(?3 IS NULL OR EXISTS (SELECT 1 FROM live_comments
  WHERE comment_id=?3 AND feed_id=?2 AND parent_comment_id IS NULL))`

async function createComment(c: Ctx, feedId: number) {
  const { content, parentCommentId, taggedMemberId } = commentRequest.parse(await c.req.json())
  const db = c.env.DB
  const parent = parentCommentId ?? null
  const insert = stmt(db, `${visibleComments}
    INSERT INTO comments(member_id,feed_id,parent_comment_id,comment_content)
    SELECT ?1,?2,?3,?5 FROM visible_feeds WHERE feed_id=?2 AND ${validParent}
      AND (?4 IS NULL OR EXISTS (SELECT 1 FROM visible_members WHERE member_id=?4))
    RETURNING comment_id AS commentId`, c.var.memberId, feedId, parent, taggedMemberId ?? null, content)
  // Every statement after the guarded insert depends on its predecessor in the same D1 transaction.
  const statements = [insert]
  if (taggedMemberId) statements.push(stmt(db, `INSERT INTO comment_tags(comment_id,tagged_member_id)
    SELECT last_insert_rowid(),? WHERE changes()=1`, taggedMemberId))
  statements.push(stmt(db, `UPDATE feeds SET feed_comments_cnt=feed_comments_cnt+1 WHERE feed_id=? AND changes()=1`, feedId))
  const [created] = await db.batch(statements)
  if (!created.results.length) {
    const state = await one<{ validParent: number }>(db, `${visibleComments}
      SELECT ${validParent} AS validParent FROM visible_feeds WHERE feed_id=?2`, c.var.memberId, feedId, parent)
    if (!state) fail('FEED_NOT_FOUND')
    if (!state.validParent) fail('COMMENT_PARENT_NOT_FOUND')
    fail('MEMBER_NOT_FOUND')
  }
  return ok(created.results[0], 'CREATED', 201)
}

async function deleteComment(c: Ctx, commentId: number) {
  const db = c.env.DB
  const [deleted] = await db.batch([
    stmt(db, `UPDATE comments SET comment_deleted_at=? WHERE comment_id=? AND member_id=?
      AND comment_deleted_at IS NULL`, now(), commentId, c.var.memberId),
    stmt(db, `UPDATE feeds SET feed_comments_cnt=max(0,feed_comments_cnt-1)
      WHERE feed_id=(SELECT feed_id FROM comments WHERE comment_id=?) AND changes()=1`, commentId),
  ])
  if (!deleted.meta.changes) {
    const visible = await one(db, `${visibleComments} SELECT 1 FROM visible_comments WHERE comment_id=?2`,
      c.var.memberId, commentId)
    fail(visible ? 'COMMENT_DELETE_FORBIDDEN' : 'COMMENT_NOT_FOUND')
  }
  return ok(null, 'DELETED')
}

async function like(c: Ctx, target: 'feed' | 'comment', targetId: number) {
  const { liked } = likeRequest.parse(await c.req.json())
  const db = c.env.DB
  const scope = target === 'feed' ? visibleFeeds : visibleComments
  const visible = `FROM visible_${target}s WHERE ${target}_id=?2`
  const mutation = liked
    ? `INSERT INTO ${target}_likes(member_id,${target}_id) SELECT ?1,?2 ${visible}
        ON CONFLICT(member_id,${target}_id) DO NOTHING`
    : `DELETE FROM ${target}_likes WHERE member_id=?1 AND ${target}_id=?2 AND EXISTS (SELECT 1 ${visible})`
  // The unique index and changes() turn repeated requests into no-ops, even for overlapping writes.
  const [, , count] = await db.batch<{ likesCount: number }>([
    stmt(db, `${scope} ${mutation}`, c.var.memberId, targetId),
    stmt(db, `UPDATE ${target}s SET ${target}_likes_cnt=max(0,${target}_likes_cnt ${liked ? '+' : '-'} 1)
      WHERE ${target}_id=? AND changes()=1`, targetId),
    stmt(db, `${scope} SELECT ${target}_likes_cnt AS likesCount ${visible}`, c.var.memberId, targetId),
  ])
  if (!count.results.length) fail(target === 'feed' ? 'FEED_NOT_FOUND' : 'COMMENT_NOT_FOUND')
  return ok({ liked, likesCount: count.results[0].likesCount }, 'CREATED', 201)
}

export function registerFeeds(app: App): void {
  app.get('/api/v1/feeds', c => listFeeds(c, false))
  app.get('/api/v1/mypage/feeds', c => listFeeds(c, true))
  app.get('/api/v1/feeds/:feedId', async c => {
    const row = await one<FeedRow>(c.env.DB, `${feedQuery(false)} AND f.feed_id=?2`, c.var.memberId, id(c.req.param('feedId')))
    if (!row) fail('FEED_NOT_FOUND')
    return ok(feedView(row))
  })
  app.post('/api/v1/feeds', createFeed)
  app.patch('/api/v1/feeds/:feedId', c => updateFeed(c, id(c.req.param('feedId'))))
  app.delete('/api/v1/feeds/:feedId', async c => {
    const result = await run(c.env.DB, `UPDATE feeds SET feed_deleted_at=?3, feed_updated_at=?3
      WHERE ${ownedFeed}`, c.var.memberId, id(c.req.param('feedId')), now())
    if (!result.meta.changes) fail('FEED_NOT_FOUND')
    return ok(null, 'DELETED')
  })
  app.post('/api/v1/feeds/:feedId/pictures', c => {
    const feedId = c.req.param('feedId')
    if (/^(-\d+|0+)$/.test(feedId)) fail('INVALID_INPUT_VALUE', '엔티티 유효성 검증에 실패했습니다.', {
      'createFeedPictures.feedId': '올바른 피드 식별자를 입력해주세요',
    })
    return addFeedPictures(c, id(feedId))
  })
  app.delete('/api/v1/feeds/:feedId/pictures/:pictureId', c =>
    deleteFeedPicture(c, id(c.req.param('feedId')), id(c.req.param('pictureId'))))
  app.get('/api/v1/feeds/:feedId/comments', c => listComments(c, id(c.req.param('feedId'))))
  app.post('/api/v1/feeds/:feedId/comments', c => createComment(c, id(c.req.param('feedId'))))
  app.delete('/api/v1/comments/:commentId', c => deleteComment(c, id(c.req.param('commentId'))))
  app.post('/api/v1/feeds/:feedId/like', c => like(c, 'feed', id(c.req.param('feedId'))))
  app.post('/api/v1/comments/:commentId/like', c => like(c, 'comment', id(c.req.param('commentId'))))
}
