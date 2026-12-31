// Shared read helper for the API functions. The data lives in Cloudflare D1,
// behind the Worker in worker/.

export const API_URL = process.env.API_URL || 'https://aipippip-api.swarriorspace.workers.dev'

/**
 * GETs a path from the data API. Returns null on 404 and throws on any other
 * failure, so an outage is never mistaken for a missing page.
 */
export async function getData(path) {
  const res = await fetch(`${API_URL}${path}`)
  if (res.status === 404) return null
  if (!res.ok) throw new Error(`Data API answered HTTP ${res.status}`)
  return res.json()
}
