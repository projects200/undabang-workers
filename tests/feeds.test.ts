import { expect, test } from 'bun:test'
import { one, run } from '../src/core'
import { registerFeeds } from '../src/feeds'
import { objectKey } from '../src/media'
import { fixture, type Payload } from './helpers'

type Feed = { feedId: number; feedContent: string; feedIsLiked: boolean; feedCommentsCount: number; feedPictures: unknown[] }
type Page = { feeds: Feed[]; hasNext: boolean }
type Comment = { commentId: number; taggedMember: unknown; children: Comment[]; commentIsLiked: boolean }

const feeds = '/api/v1/feeds'
const comments = '/api/v1/comments'
const mine = '/api/v1/mypage/feeds'
const remove = { method: 'DELETE' }
function json(body: object, method = 'POST') {
  return { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }
}
function setup() {
  const f = fixture(registerFeeds)
  const body = async <T = unknown>(path: string, init?: RequestInit) => (await f.request(path, init)).json<Payload<T>>()
  return { ...f, body }
}

test('only the author can edit a feed, and omitting the type clears it without erasing text whitespace', async () => {
  const { db, other, request, body, close } = setup()
  try {
    await run(db, `INSERT INTO feed_types(feed_type_id,feed_type_name,feed_type_desc,feed_type_is_active)
      VALUES (8,'Run','Road',1)`)
    await run(db, `INSERT INTO feeds(feed_id,member_id,feed_content) VALUES (3,?,'untouched')`, other)
    const patch = (feedContent: string, feedTypeId?: number) => json({ feedContent, feedTypeId }, 'PATCH')
    expect((await body(`${feeds}/3`, patch('forged', 99))).code).toBe('FEED_NOT_FOUND')
    expect((await body(`${feeds}/3`, remove)).code).toBe('FEED_NOT_FOUND')
    expect((await body<Feed>(`${feeds}/3`)).data.feedContent).toBe('untouched')
    expect((await request(feeds, json({ feedContent: '  \n' }))).status).toBe(400)
    const created = await request(feeds, json({ feedContent: 'pace', feedTypeId: 8 }))
    expect(created.status).toBe(201)
    const url = `${feeds}/${(await created.json<Payload<Feed>>()).data.feedId}`
    expect((await body(url, patch('lost', 7))).code).toBe('FEED_TYPE_NOT_FOUND')
    expect((await body(url)).data).toMatchObject({ feedContent: 'pace', feedTypeName: 'Run', feedTypeDesc: 'Road' })
    expect((await body(url, patch(' done '))).data).toMatchObject({
      feedContent: ' done ', feedTypeId: null, feedTypeName: null, feedTypeDesc: null,
    })
    expect((await body(url, remove)).code).toBe('DELETED')
    expect((await body(url, patch('restore'))).code).toBe('FEED_NOT_FOUND')
    expect((await body(`${url}/comments`, json({ content: 'hidden' }))).code).toBe('FEED_NOT_FOUND')
    expect((await body(`${url}/like`, json({ liked: true }))).code).toBe('FEED_NOT_FOUND')
  } finally { close() }
})

test('feed pages apply exclusions before the cursor limit and keep my profile outside the records', async () => {
  const { db, member, other, body, close } = setup()
  try {
    await run(db, `INSERT INTO pictures(picture_id,picture_url) VALUES (6,'profile')`)
    await run(db, `INSERT INTO member_pictures(picture_id,member_id,member_pictures_url) VALUES (6,?,'thumbnail')`, member)
    await run(db, 'UPDATE members SET member_picture_id=6 WHERE member_id=?', member)
    await run(db, `INSERT INTO feeds(feed_id,member_id,feed_content,feed_deleted_at) VALUES
      (1,?,'first',NULL),(2,?,'deleted','2026-01-05T12:00:00.000'),(3,?,'third',NULL),(4,?,'fourth',NULL)`,
      member, member, member, other)
    await run(db, 'INSERT INTO member_blocks(blocker_id,blocked_id) VALUES(?,?)', other, member)
    const first = (await body<Page>(`${feeds}?size=1`)).data
    expect(first.hasNext).toBe(true)
    expect(first.feeds.map((f: { feedId: number }) => f.feedId)).toEqual([3])
    expect(first.feeds[0]).toMatchObject({ memberId: member, profileUrl: 'profile', thumbnailUrl: 'thumbnail', feedPictures: [] })
    expect((await body(`${feeds}/4`)).code).toBe('FEED_NOT_FOUND')
    const next = (await body<Page>(`${feeds}?prevFeedId=3&size=1`)).data
    expect(next.hasNext).toBe(false)
    expect(next.feeds[0].feedId).toBe(1)
    await run(db, `UPDATE member_blocks SET member_block_deleted_at='2026-01-06T12:00:00.000'`)
    expect((await body<Page>(`${feeds}?size=1`)).data.feeds[0].feedId).toBe(4)
    const personal = (await body<Page>(`${mine}?size=1`)).data
    expect(personal).toMatchObject({ memberId: member, profileUrl: 'profile', thumbnailUrl: 'thumbnail', hasNext: true })
    expect(personal.feeds[0].feedId).toBe(3)
    expect(personal.feeds[0]).not.toHaveProperty('memberId')
    expect((await body(`${mine}?prevFeedId=1`)).data).toMatchObject({ memberId: member, feeds: [], hasNext: false })
  } finally { close() }
})

test('reply and tag validation cannot leak across feeds or leave partial counters or tags', async () => {
  const { db, member, other, body, close } = setup()
  try {
    await run(db, `INSERT INTO feeds(feed_id,member_id,feed_content) VALUES (1,?,'one'),(2,?,'two')`, member, member)
    const thread = `${feeds}/1/comments`
    const root = (await body<Comment>(thread, json({ content: 'root' }))).data.commentId
    const reply = { parentCommentId: root, content: 'child', taggedMemberId: other }
    expect((await body(`${feeds}/2/comments`, json(reply))).code).toBe('COMMENT_PARENT_NOT_FOUND')
    expect((await body(thread, json({ ...reply, taggedMemberId: '33333333-3333-4333-8333-333333333333' }))).code).toBe('USER_NOT_FOUND')
    const child = (await body<Comment>(thread, json(reply))).data.commentId
    expect((await body(thread, json({ ...reply, parentCommentId: child }))).code).toBe('COMMENT_PARENT_NOT_FOUND')
    const list = (await body<Comment[]>(thread)).data
    expect(list).toHaveLength(1)
    expect(list[0].taggedMember).toEqual({ memberId: null, memberNickname: null })
    expect(list[0].children).toHaveLength(1)
    expect(list[0].children[0]).toMatchObject({ commentId: child, content: 'child', children: [],
      taggedMember: { memberId: other, memberNickname: 'second' } })
    expect((await body(`${feeds}/1`)).data).toMatchObject({ feedCommentsCount: 2, feedHasCommented: true })
    expect((await body<Feed>(`${feeds}/2`)).data.feedCommentsCount).toBe(0)
    expect(await one(db, 'SELECT count(*) AS n FROM comment_tags')).toEqual({ n: 1 })
    await run(db, 'INSERT INTO member_blocks(blocker_id,blocked_id) VALUES (?,?)', member, other)
    expect((await body<Comment[]>(thread)).data[0].children[0].taggedMember).toEqual({ memberId: null, memberNickname: null })
    expect((await body(`${comments}/${child}`, remove)).code).toBe('DELETED')
    expect((await body(`${comments}/${child}`, remove)).code).toBe('COMMENT_NOT_FOUND')
    expect((await body<Comment[]>(thread)).data[0].children).toEqual([])
    expect((await body<Feed>(`${feeds}/1`)).data.feedCommentsCount).toBe(1)
    await body(`${comments}/${root}`, remove)
    expect((await body(thread)).data).toEqual([])
    expect((await body(`${feeds}/1`)).data).toMatchObject({ feedCommentsCount: 0, feedHasCommented: false })
  } finally { close() }
})

test('like retries preserve other members’ likes and a blocked parent hides its replies', async () => {
  const { db, member, other, request, body, close } = setup()
  try {
    await run(db, `INSERT INTO feeds(feed_id,member_id,feed_content,feed_likes_cnt,feed_comments_cnt) VALUES (1,?,'one',1,2)`, member)
    await run(db, `INSERT INTO comments(comment_id,member_id,feed_id,parent_comment_id,comment_content,comment_likes_cnt)
      VALUES (2,?,1,NULL,'other',1),(3,?,1,2,'mine',0)`, other, member)
    await run(db, 'INSERT INTO feed_likes(member_id,feed_id) VALUES (?,1)', other)
    await run(db, 'INSERT INTO comment_likes(member_id,comment_id) VALUES (?,2)', other)
    expect((await body(`${comments}/2`, remove)).code).toBe('COMMENT_DELETE_FORBIDDEN')
    expect((await body<Feed>(`${feeds}/1`)).data.feedCommentsCount).toBe(2)
    for (const target of [`${feeds}/1`, `${comments}/2`]) {
      const react = (liked: boolean) => request(`${target}/like`, json({ liked }))
      for (const response of await Promise.all([react(true), react(true)])) {
        expect(response.status).toBe(201)
        expect((await response.json()).data).toEqual({ liked: true, likesCount: 2 })
      }
      const view = target.startsWith(feeds) ? (await body<Feed>(target)).data.feedIsLiked
        : (await body<Comment[]>(`${feeds}/1/comments`)).data[0].commentIsLiked
      expect(view).toBe(true)
      for (const response of await Promise.all([react(false), react(false)])) {
        expect((await response.json()).data).toEqual({ liked: false, likesCount: 1 })
      }
    }
    await run(db, 'INSERT INTO member_blocks(blocker_id,blocked_id) VALUES (?,?)', member, other)
    expect((await body(`${feeds}/1/comments`)).data).toEqual([])
    expect((await body(`${comments}/3/like`, json({ liked: true }))).code).toBe('COMMENT_NOT_FOUND')
  } finally { close() }
})

test('feed pictures cannot cross ownership or feed boundaries, and competing uploads share one live quota', async () => {
  const { db, env, member, other, request, body, close } = setup()
  try {
    await run(db, `UPDATE policies SET policy_value='2' WHERE policy_key='FEED_PICTURE_MAX_COUNT'`)
    await run(db, `INSERT INTO feeds(feed_id,member_id,feed_content) VALUES (1,?,'one'),(2,?,'two'),(3,?,'other')`, member, member, other)
    const png = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='), x => x.charCodeAt(0))
    const send = (feedId: number, ...names: string[]) => {
      const form = new FormData()
      for (const name of names) form.append('pictures', new File([png], name, { type: 'image/png' }))
      return request(`${feeds}/${feedId}/pictures`, { method: 'POST', body: form })
    }
    expect((await (await send(3, 'forged.png')).json()).code).toBe('FEED_NOT_FOUND')
    const [first, second] = (await (await send(1, 'a.png', 'b.png')).json<Payload<{ pictureId: number; pictureUrl: string }[]>>()).data
    const key = objectKey(first.pictureUrl)
    expect((await body(`${feeds}/2/pictures/${first.pictureId}`, remove)).code).toBe('FEED_PICTURE_NOT_FOUND')
    expect((await body(`${feeds}/3/pictures/${first.pictureId}`, remove)).code).toBe('FEED_NOT_FOUND')
    expect(await env.MEDIA.head(key)).not.toBeNull()
    expect((await body(`${feeds}/1/pictures/${first.pictureId}`, remove)).code).toBe('DELETED')
    expect(await env.MEDIA.head(key)).toBeNull()
    const racing = await Promise.all([send(1, 'c.png'), send(1, 'd.png')])
    expect(racing.map(r => r.status).sort()).toEqual([201, 409])
    const pictures = (await body<Feed>(`${feeds}/1`)).data.feedPictures
    expect(pictures).toHaveLength(2)
    expect(pictures[0]).toEqual({ feedPictureId: second.pictureId, feedPictureUrl: second.pictureUrl })
    expect(await one(db, 'SELECT count(*) n FROM pictures WHERE picture_deleted_at IS NULL')).toEqual({ n: 2 })
  } finally { close() }
})
