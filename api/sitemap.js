import { getData } from './_data.js'

export const config = { runtime: 'edge' }

const BASE_URL = 'https://aipippip.net'
/** Must match CATEGORY_PAGE_SIZE in api/post-meta.js. */
const CATEGORY_PAGE_SIZE = 12

const day = (iso) => (iso ? String(iso).split('T')[0] : null)

function url({ loc, lastmod, changefreq, priority }) {
  return `
  <url>
    <loc>${loc}</loc>${lastmod ? `\n    <lastmod>${lastmod}</lastmod>` : ''}
    <changefreq>${changefreq}</changefreq>
    <priority>${priority}</priority>
  </url>`
}

export default async function handler() {
  const [posts, categories] = await Promise.all([getData('/sitemap'), getData('/categories')])

  // Newest post date doubles as lastmod for the pages that list posts, so
  // Google re-crawls the hubs when anything under them changes.
  const newest = day(posts[0]?.updated_at)
  const newestByCategory = {}
  const countByCategory = {}
  for (const p of posts) {
    if (!p.category_id) continue
    countByCategory[p.category_id] = (countByCategory[p.category_id] || 0) + 1
    if (!newestByCategory[p.category_id]) {
      newestByCategory[p.category_id] = day(p.updated_at)
    }
  }

  // Category pages 2..N (see the pagination in api/post-meta.js).
  const pagedCategoryUrls = categories.flatMap((cat) => {
    const pages = Math.ceil((countByCategory[cat.id] || 0) / CATEGORY_PAGE_SIZE)
    return Array.from({ length: Math.max(0, pages - 1) }, (_, i) =>
      url({
        loc: `${BASE_URL}/category/${cat.slug}/page/${i + 2}`,
        changefreq: 'weekly',
        priority: '0.5',
      })
    )
  })

  const urls = [
    url({ loc: BASE_URL, lastmod: newest, changefreq: 'daily', priority: '1.0' }),
    url({ loc: `${BASE_URL}/categories`, lastmod: newest, changefreq: 'weekly', priority: '0.8' }),
    url({ loc: `${BASE_URL}/about`, changefreq: 'yearly', priority: '0.5' }),
    ...categories.map((cat) =>
      url({
        loc: `${BASE_URL}/category/${cat.slug}`,
        lastmod: newestByCategory[cat.id] || newest,
        changefreq: 'weekly',
        priority: '0.7',
      })
    ),
    ...pagedCategoryUrls,
    ...posts.map((post) =>
      url({
        loc: `${BASE_URL}/post/${post.slug}`,
        lastmod: day(post.updated_at),
        changefreq: 'monthly',
        priority: '0.8',
      })
    ),
  ].join('')

  const sitemap = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${urls}
</urlset>`

  return new Response(sitemap, {
    headers: {
      'Content-Type': 'application/xml; charset=utf-8',
      'Cache-Control': 'public, s-maxage=3600, stale-while-revalidate=86400',
    },
  })
}
