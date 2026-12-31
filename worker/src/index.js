// Data API for aipippip.net: D1 for rows, R2 for images. Replaces Supabase.
//
// D1 has no row-level security, so this file is the whole access policy:
// public routes only ever return published posts, and everything under /admin
// goes through requireAdmin().

const LIST = 'id, title, slug, excerpt, cover_image, created_at'
const SESSION_DAYS = 30
const PBKDF2_ITERATIONS = 100_000 // the most the Workers runtime allows
const EMAIL = /^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/

const CORS = {
  // Sessions travel in the Authorization header, not in cookies, so another
  // site gains nothing from being able to call this.
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, PUT, DELETE, OPTIONS',
  'access-control-allow-headers': 'authorization, content-type',
  'access-control-max-age': '86400',
}

class HttpError extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
  }
}

const json = (body, status = 200) =>
  Response.json(body, { status, headers: { ...CORS, 'cache-control': 'no-store' } })

const now = () => new Date().toISOString()
const bool = (row, key) => (row ? { ...row, [key]: row[key] === 1 } : row)

const clamp = (raw, fallback, min, max) => {
  const n = raw === null ? fallback : Number(raw)
  return Number.isInteger(n) ? Math.min(max, Math.max(min, n)) : fallback
}

async function readJson(request) {
  const body = await request.json().catch(() => null)
  if (!body || typeof body !== 'object') throw new HttpError(400, 'Malformed request.')
  return body
}

async function rateLimit(request, env, bucket) {
  const ip = request.headers.get('cf-connecting-ip') || 'unknown'
  const { success } = await env.WRITE_LIMIT.limit({ key: `${bucket}:${ip}` })
  if (!success) throw new HttpError(429, 'Too many requests. Try again in a minute.')
}

// ---------------------------------------------------------------- auth

const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('')
const unhex = (s) => Uint8Array.from(s.match(/../g), (h) => parseInt(h, 16))
const sha256 = async (s) => hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)))

async function derive(password, salt, iterations) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, [
    'deriveBits',
  ])
  return crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, key, 256)
}

async function hashPassword(password) {
  const salt = crypto.getRandomValues(new Uint8Array(16))
  return `${PBKDF2_ITERATIONS}:${hex(salt)}:${hex(await derive(password, salt, PBKDF2_ITERATIONS))}`
}

async function verifyPassword(password, stored) {
  const [iterations, salt, hash] = stored.split(':')
  const actual = new Uint8Array(await derive(password, unhex(salt), Number(iterations)))
  return crypto.subtle.timingSafeEqual(actual, unhex(hash))
}

/** Supabase's own hash is not readable over its API, so ask it to check once. */
async function verifyWithSupabase(env, user, password) {
  if (!env.LEGACY_SUPABASE_URL || !env.LEGACY_SUPABASE_ANON_KEY) return false
  const res = await fetch(`${env.LEGACY_SUPABASE_URL}/auth/v1/token?grant_type=password`, {
    method: 'POST',
    headers: { apikey: env.LEGACY_SUPABASE_ANON_KEY, 'content-type': 'application/json' },
    body: JSON.stringify({ email: user.email, password }),
  })
  if (!res.ok) return false
  return (await res.json())?.user?.id === user.id
}

async function login(request, env) {
  await rateLimit(request, env, 'login')
  const { email, password } = await readJson(request)
  if (typeof email !== 'string' || typeof password !== 'string' || !password) {
    throw new HttpError(400, 'Email and password are required.')
  }

  const user = await env.DB.prepare('SELECT id, email, role, password_hash FROM users WHERE email = ?')
    .bind(email.trim())
    .first()
  if (!user) throw new HttpError(401, 'Invalid login credentials')

  if (user.password_hash) {
    if (!(await verifyPassword(password, user.password_hash))) {
      throw new HttpError(401, 'Invalid login credentials')
    }
  } else {
    if (!(await verifyWithSupabase(env, user, password))) {
      throw new HttpError(401, 'Invalid login credentials')
    }
    await env.DB.prepare('UPDATE users SET password_hash = ? WHERE id = ?')
      .bind(await hashPassword(password), user.id)
      .run()
  }

  const token = hex(crypto.getRandomValues(new Uint8Array(32)))
  const expires = new Date(Date.now() + SESSION_DAYS * 86_400_000).toISOString()
  await env.DB.batch([
    env.DB.prepare('DELETE FROM sessions WHERE expires_at < ?').bind(now()),
    env.DB.prepare('INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)').bind(
      await sha256(token),
      user.id,
      expires
    ),
  ])
  return json({ token, user: { id: user.id, email: user.email, role: user.role } })
}

const bearer = (request) => (request.headers.get('authorization') || '').match(/^Bearer (.+)$/)?.[1]

async function requireUser(request, env) {
  const token = bearer(request)
  if (!token) throw new HttpError(401, 'Sign in first.')
  const user = await env.DB.prepare(
    `SELECT u.id, u.email, u.role FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = ? AND s.expires_at > ?`
  )
    .bind(await sha256(token), now())
    .first()
  if (!user) throw new HttpError(401, 'Session expired. Sign in again.')
  return user
}

async function requireAdmin(request, env) {
  const user = await requireUser(request, env)
  if (user.role !== 'admin') throw new HttpError(403, 'Admins only.')
  return user
}

// ---------------------------------------------------------------- posts

const all = async (stmt) => (await stmt.all()).results

async function listPosts(params, env) {
  const categoryId = params.get('category_id') || ''
  const limit = clamp(params.get('limit'), 12, 1, 50)
  const offset = clamp(params.get('offset'), 0, 0, 1_000_000)
  const [rows, count] = await env.DB.batch([
    env.DB.prepare(
      `SELECT ${LIST} FROM posts WHERE published = 1 AND category_id = ?
       ORDER BY created_at DESC LIMIT ? OFFSET ?`
    ).bind(categoryId, limit, offset),
    env.DB.prepare('SELECT COUNT(*) AS n FROM posts WHERE published = 1 AND category_id = ?').bind(categoryId),
  ])
  return json({ posts: rows.results, total: count.results[0].n })
}

async function getPost(slug, env) {
  const post = await env.DB.prepare('SELECT * FROM posts WHERE slug = ? AND published = 1').bind(slug).first()
  if (!post) throw new HttpError(404, 'Not found.')
  const categories = await env.DB.prepare('SELECT name, slug, icon FROM categories WHERE id = ?')
    .bind(post.category_id)
    .first()
  return json({ ...bool(post, 'published'), categories })
}

/** The closest posts by date on each side. api/_related.js picks from them. */
async function relatedPosts(id, params, env) {
  const limit = clamp(params.get('limit'), 6, 1, 20)
  const post = await env.DB.prepare('SELECT category_id, created_at FROM posts WHERE id = ? AND published = 1')
    .bind(id)
    .first()
  if (!post) return json({ newer: [], older: [] })
  const side = (op, dir) =>
    env.DB.prepare(
      `SELECT ${LIST}, category_id FROM posts WHERE published = 1 AND category_id = ? AND created_at ${op} ?
       ORDER BY created_at ${dir} LIMIT ?`
    ).bind(post.category_id, post.created_at, limit)
  const [newer, older] = await env.DB.batch([side('>', 'ASC'), side('<', 'DESC')])
  return json({ newer: newer.results, older: older.results })
}

async function search(params, env) {
  const q = (params.get('q') || '').trim().slice(0, 40)
  if (q.length < 2) return json([])
  // % and _ are LIKE wildcards; a reader typing "100%" means the character.
  const pattern = `%${q.replace(/[\\%_]/g, '\\$&')}%`
  return json(
    await all(
      env.DB.prepare(
        `SELECT id, title, slug, excerpt FROM posts WHERE published = 1 AND title LIKE ? ESCAPE '\\' LIMIT 8`
      ).bind(pattern)
    )
  )
}

const POST_FIELDS = [
  'title',
  'slug',
  'excerpt',
  'content',
  'cover_image',
  'category_id',
  'published',
  'meta_title',
  'meta_description',
  'meta_keywords',
]

function postValues(body) {
  for (const key of ['title', 'slug', 'category_id']) {
    if (typeof body[key] !== 'string' || !body[key].trim()) throw new HttpError(400, `${key} is required.`)
  }
  if (typeof body.content !== 'string') throw new HttpError(400, 'content is required.')
  return POST_FIELDS.map((key) => (key === 'published' ? (body.published ? 1 : 0) : (body[key] ?? null)))
}

/** Turns constraint failures into something the author can act on. */
async function writePost(stmt) {
  try {
    return await stmt.run()
  } catch (err) {
    const message = String(err?.message)
    if (message.includes('UNIQUE constraint failed: posts.slug')) {
      throw new HttpError(409, 'Another post already uses this slug.')
    }
    if (message.includes('FOREIGN KEY constraint failed')) {
      throw new HttpError(400, 'That category does not exist.')
    }
    throw err
  }
}

// ---------------------------------------------------------------- reader input

async function addComment(request, env) {
  await rateLimit(request, env, 'comment')
  const body = await readJson(request)
  const name = String(body.author_name || '').trim()
  const content = String(body.content || '').trim()
  if (!name || name.length > 100) throw new HttpError(400, 'Name must be 1 to 100 characters.')
  if (!content || content.length > 2000) throw new HttpError(400, 'Comment must be 1 to 2000 characters.')

  const result = await env.DB.prepare(
    `INSERT INTO comments (id, post_id, author_name, content, created_at)
     SELECT ?, id, ?, ?, ? FROM posts WHERE id = ? AND published = 1`
  )
    .bind(crypto.randomUUID(), name, content, now(), String(body.post_id || ''))
    .run()
  if (!result.meta.changes) throw new HttpError(404, 'Post not found.')
  return json({ ok: true }, 201)
}

async function subscribe(request, env) {
  await rateLimit(request, env, 'subscribe')
  const email = String((await readJson(request)).email || '').trim()
  if (email.length > 254 || !EMAIL.test(email)) throw new HttpError(400, 'Enter a valid email address.')
  const result = await env.DB.prepare(
    'INSERT INTO email_subscribers (id, email, subscribed_at) VALUES (?, ?, ?) ON CONFLICT (email) DO NOTHING'
  )
    .bind(crypto.randomUUID(), email, now())
    .run()
  if (!result.meta.changes) throw new HttpError(409, 'Already subscribed.')
  return json({ ok: true }, 201)
}

async function image(key, env) {
  const object = await env.IMAGES.get(key)
  if (!object) throw new HttpError(404, 'Not found.')
  const headers = new Headers(CORS)
  object.writeHttpMetadata(headers)
  headers.set('etag', object.httpEtag)
  headers.set('cache-control', 'public, max-age=31536000, immutable')
  headers.set('x-content-type-options', 'nosniff')
  return new Response(object.body, { headers })
}

// ---------------------------------------------------------------- routing

async function admin(request, env, method, path) {
  const user = await requireAdmin(request, env)

  if (method === 'GET' && path === '/admin/posts') {
    const rows = await all(
      env.DB.prepare(
        `SELECT p.*, c.name AS category_name FROM posts p JOIN categories c ON c.id = p.category_id
         ORDER BY p.created_at DESC`
      )
    )
    return json(
      rows.map(({ category_name, ...post }) => ({
        ...bool(post, 'published'),
        categories: { name: category_name },
      }))
    )
  }

  if (method === 'GET' && path === '/admin/subscribers') {
    const rows = await all(
      env.DB.prepare('SELECT id, email, subscribed_at, is_active FROM email_subscribers ORDER BY subscribed_at DESC')
    )
    return json(rows.map((row) => bool(row, 'is_active')))
  }

  if (method === 'POST' && path === '/admin/posts') {
    const values = postValues(await readJson(request))
    const id = crypto.randomUUID()
    const at = now()
    const columns = ['id', 'author_id', 'created_at', 'updated_at', ...POST_FIELDS]
    await writePost(
      env.DB.prepare(
        `INSERT INTO posts (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`
      ).bind(id, user.id, at, at, ...values)
    )
    return json({ id }, 201)
  }

  const id = path.match(/^\/admin\/posts\/([^/]+)$/)?.[1]
  if (id && method === 'PUT') {
    const values = postValues(await readJson(request))
    const result = await writePost(
      env.DB.prepare(
        `UPDATE posts SET ${POST_FIELDS.map((f) => `${f} = ?`).join(', ')}, updated_at = ? WHERE id = ?`
      ).bind(...values, now(), id)
    )
    if (!result.meta.changes) throw new HttpError(404, 'Post not found.')
    return json({ ok: true })
  }
  if (id && method === 'DELETE') {
    await env.DB.prepare('DELETE FROM posts WHERE id = ?').bind(id).run()
    return json({ ok: true })
  }

  const commentId = path.match(/^\/admin\/comments\/([^/]+)$/)?.[1]
  if (commentId && method === 'DELETE') {
    await env.DB.prepare('DELETE FROM comments WHERE id = ?').bind(commentId).run()
    return json({ ok: true })
  }

  throw new HttpError(404, 'Not found.')
}

async function route(request, env) {
  const { pathname, searchParams } = new URL(request.url)
  const method = request.method === 'HEAD' ? 'GET' : request.method
  let path
  try {
    path = decodeURIComponent(pathname)
  } catch {
    throw new HttpError(400, 'Malformed URL.')
  }

  if (path.startsWith('/admin/')) return admin(request, env, method, path)

  if (method === 'GET') {
    if (path === '/categories') {
      return json(
        await all(
          env.DB.prepare('SELECT id, name, slug, icon, description, sort_order FROM categories ORDER BY sort_order')
        )
      )
    }
    if (path === '/posts') return listPosts(searchParams, env)
    if (path === '/search') return search(searchParams, env)
    if (path === '/sitemap') {
      return json(
        await all(
          env.DB.prepare(
            'SELECT slug, updated_at, category_id FROM posts WHERE published = 1 ORDER BY updated_at DESC'
          )
        )
      )
    }
    if (path === '/roundup') {
      return json(
        await all(
          env.DB.prepare(
            `SELECT title, slug, excerpt, content, view_count FROM posts
             WHERE published = 1 AND category_id = ? ORDER BY view_count DESC LIMIT ?`
          ).bind(searchParams.get('category_id') || '', clamp(searchParams.get('limit'), 21, 1, 30))
        )
      )
    }
    if (path === '/comments') {
      return json(
        await all(
          env.DB.prepare('SELECT * FROM comments WHERE post_id = ? ORDER BY created_at DESC').bind(
            searchParams.get('post_id') || ''
          )
        )
      )
    }
    if (path === '/auth/me') return json(await requireUser(request, env))
    if (path.startsWith('/images/')) return image(path.slice('/images/'.length), env)

    let m
    if ((m = path.match(/^\/categories\/([^/]+)$/))) {
      const category = await env.DB.prepare('SELECT id, name, slug, icon, description FROM categories WHERE slug = ?')
        .bind(m[1])
        .first()
      if (!category) throw new HttpError(404, 'Not found.')
      return json(category)
    }
    if ((m = path.match(/^\/posts\/([^/]+)\/related$/))) return relatedPosts(m[1], searchParams, env)
    if ((m = path.match(/^\/posts\/([^/]+)$/))) return getPost(m[1], env)
  }

  if (method === 'POST') {
    if (path === '/auth/login') return login(request, env)
    if (path === '/auth/logout') {
      const token = bearer(request)
      if (token) {
        await env.DB.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(await sha256(token)).run()
      }
      return json({ ok: true })
    }
    if (path === '/comments') return addComment(request, env)
    if (path === '/subscribe') return subscribe(request, env)

    const viewed = path.match(/^\/posts\/([^/]+)\/view$/)?.[1]
    if (viewed) {
      await env.DB.prepare('UPDATE posts SET view_count = view_count + 1 WHERE slug = ? AND published = 1')
        .bind(viewed)
        .run()
      return json({ ok: true })
    }
  }

  throw new HttpError(404, 'Not found.')
}

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS })
    try {
      return await route(request, env)
    } catch (err) {
      if (err instanceof HttpError) return json({ error: err.message }, err.status)
      console.error(request.method, request.url, err)
      return json({ error: 'Internal error.' }, 500)
    }
  },
}
