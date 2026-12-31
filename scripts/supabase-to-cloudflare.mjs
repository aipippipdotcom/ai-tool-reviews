// Copies everything from Supabase into D1 + R2, then compares every row back.
// Supabase is only ever read.
//
//   node scripts/supabase-to-cloudflare.mjs export   write backup/ (JSON, SQL, images)
//   node scripts/supabase-to-cloudflare.mjs import   load backup/ into D1 and R2
//   node scripts/supabase-to-cloudflare.mjs verify   compare Supabase with D1 and R2
//
// Safe to repeat before cutover. Do NOT run import once the site writes to D1:
// it would put Supabase's older copy of each row back.

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

const API_URL = process.env.API_URL
const BUCKET = 'aipippip-images'
const OUT = 'backup'

const env = Object.fromEntries(
  readFileSync('migrate.env', 'utf8')
    .split('\n')
    .filter((l) => /^\w+=/.test(l))
    .map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1).trim().replace(/^["']|["']$/g, '')])
)
const BASE = env.SUPABASE_URL
const headers = { apikey: env.SUPABASE_SERVICE_KEY, authorization: `Bearer ${env.SUPABASE_SERVICE_KEY}` }

async function get(path, init) {
  const res = await fetch(BASE + path, { ...init, headers: { ...headers, ...init?.headers } })
  if (!res.ok) throw new Error(`${path}: HTTP ${res.status} ${await res.text()}`)
  return res
}

async function table(name) {
  const rows = []
  for (;;) {
    const page = await (await get(`/rest/v1/${name}?select=*&order=id&limit=100&offset=${rows.length}`)).json()
    rows.push(...page)
    if (page.length < 100) return rows
  }
}

async function listFiles(prefix = '') {
  const files = []
  for (let offset = 0; ; offset += 100) {
    const page = await (
      await get('/storage/v1/object/list/post-images', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ prefix, limit: 100, offset }),
      })
    ).json()
    for (const o of page) {
      const path = prefix ? `${prefix}/${o.name}` : o.name
      if (o.id === null) files.push(...(await listFiles(path)))
      else files.push({ path, type: o.metadata.mimetype, size: o.metadata.size })
    }
    if (page.length < 100) return files
  }
}

/** Reads Supabase and shapes it exactly as D1 should hold it. */
async function load() {
  if (!API_URL) throw new Error('Set API_URL to the Worker URL; image links are rewritten to it.')
  const [categories, posts, comments, subscribers, roles, auth] = await Promise.all([
    table('categories'),
    table('posts'),
    table('comments'),
    table('email_subscribers'),
    table('user_roles'),
    get('/auth/v1/admin/users?per_page=1000').then((r) => r.json()),
  ])
  const oldImages = `${BASE}/storage/v1/object/public/post-images/`
  const relink = (s) => (s ? s.replaceAll(oldImages, `${API_URL}/images/`) : s)
  return {
    users: auth.users.map((u) => ({
      id: u.id,
      email: u.email,
      role: roles.find((r) => r.user_id === u.id)?.role ?? 'user',
      created_at: u.created_at,
    })),
    categories,
    posts: posts.map((p) => ({
      ...p,
      content: relink(p.content),
      cover_image: relink(p.cover_image),
      published: p.published ? 1 : 0,
      view_count: p.view_count ?? 0,
    })),
    comments,
    email_subscribers: subscribers.map((s) => ({ ...s, is_active: s.is_active ? 1 : 0 })),
  }
}

const literal = (v) =>
  v === null || v === undefined ? 'NULL' : typeof v === 'number' ? String(v) : `'${String(v).replaceAll("'", "''")}'`

function toSql(data) {
  const lines = []
  for (const [name, rows] of Object.entries(data)) {
    for (const row of rows) {
      const cols = Object.keys(row)
      // Not INSERT OR REPLACE: replacing a post would cascade away its comments.
      const sql =
        `INSERT INTO ${name} (${cols.join(', ')}) VALUES (${cols.map((c) => literal(row[c])).join(', ')}) ` +
        `ON CONFLICT (id) DO UPDATE SET ${cols.filter((c) => c !== 'id').map((c) => `${c} = excluded.${c}`).join(', ')};`
      if (Buffer.byteLength(sql) > 100_000) throw new Error(`${name} ${row.id} exceeds D1's 100 KB statement limit`)
      lines.push(sql)
    }
  }
  return lines.join('\n') + '\n'
}

const exec = promisify(execFile)
const wrangler = async (...args) =>
  (await exec('wrangler', [...args, '--config', 'worker/wrangler.jsonc'], { maxBuffer: 256 * 1024 * 1024 })).stdout

const query = async (sql) =>
  JSON.parse(await wrangler('d1', 'execute', 'aipippip', '--remote', '--json', '--command', sql))[0].results

const sha = (buf) => createHash('sha256').update(buf).digest('hex')

const commands = {
  async export() {
    const data = await load()
    const files = await listFiles()
    mkdirSync(OUT, { recursive: true })
    for (const f of files) {
      const res = await get(`/storage/v1/object/post-images/${f.path.split('/').map(encodeURIComponent).join('/')}`)
      const to = join(OUT, 'images', f.path)
      mkdirSync(dirname(to), { recursive: true })
      writeFileSync(to, Buffer.from(await res.arrayBuffer()))
    }
    writeFileSync(join(OUT, 'data.json'), JSON.stringify(data, null, 1))
    writeFileSync(join(OUT, 'files.json'), JSON.stringify(files, null, 1))
    writeFileSync(join(OUT, 'data.sql'), toSql(data))
    for (const [name, rows] of Object.entries(data)) console.log(name, rows.length)
    console.log('images', files.length)
  },

  async import() {
    await wrangler('d1', 'execute', 'aipippip', '--remote', '--yes', '--file', join(OUT, 'data.sql'))
    for (const f of JSON.parse(readFileSync(join(OUT, 'files.json'), 'utf8'))) {
      await wrangler('r2', 'object', 'put', `${BUCKET}/${f.path}`, '--remote', '--file', join(OUT, 'images', f.path), '--content-type', f.type)
    }
    console.log('imported')
  },

  async verify() {
    const data = await load()
    let bad = 0
    await Promise.all(Object.entries(data).map(async ([name, rows]) => {
      const got = []
      for (;;) {
        const page = await query(`SELECT * FROM ${name} ORDER BY id LIMIT 100 OFFSET ${got.length}`)
        got.push(...page)
        if (page.length < 100) break
      }
      const byId = new Map(got.map((r) => [r.id, r]))
      const wrong = rows.filter((r) => {
        const g = byId.get(r.id)
        return !g || Object.keys(r).some((k) => (g[k] ?? null) !== (r[k] ?? null))
      })
      const ok = !wrong.length && got.length === rows.length
      if (!ok) bad++
      console.log(ok ? 'OK  ' : 'DIFF', name, `supabase=${rows.length} d1=${got.length} different=${wrong.length}`)
    }))
    for (const f of await listFiles()) {
      const url = f.path.split('/').map(encodeURIComponent).join('/')
      const [a, b] = await Promise.all([
        get(`/storage/v1/object/post-images/${url}`).then((r) => r.arrayBuffer()),
        fetch(`${API_URL}/images/${url}`).then((r) => (r.ok ? r.arrayBuffer() : new ArrayBuffer(0))),
      ])
      const ok = sha(Buffer.from(a)) === sha(Buffer.from(b))
      if (!ok) bad++
      console.log(ok ? 'OK  ' : 'DIFF', 'image', f.path)
    }
    if (bad) process.exitCode = 1
  },
}

const run = commands[process.argv[2]]
if (!run) {
  console.error('Usage: supabase-to-cloudflare.mjs export|import|verify')
  process.exit(2)
}
await run()
