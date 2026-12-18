import { readFileSync, writeFileSync } from 'node:fs'
import { loadEnv } from 'vite'

const env = loadEnv('production', '.')
function origin(value) {
  if (!value) return ''
  const url = new URL(value)
  if (url.origin !== value.replace(/\/$/, '') ||
      !(url.protocol === 'https:' || (url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname)))) {
    throw new Error('Expected an HTTPS origin or local HTTP origin')
  }
  return ' ' + url.origin
}

for (const file of ['dist/_headers', 'dist/.htaccess', 'vercel.json', 'firebase.json']) {
  let config = readFileSync(file, 'utf8')
    .replace('https://nominatim.openstreetmap.org;', 'https://nominatim.openstreetmap.org' + origin(env.VITE_API_URL) + ';')
    .replace('https://images.unsplash.com;', 'https://images.unsplash.com' + origin(env.VITE_IMAGE_ORIGIN) + ';')
  if (env.VITE_CAPTCHA_SITE_KEY) {
    config = config.replace("script-src 'self';", "script-src 'self' https://challenges.cloudflare.com; frame-src https://challenges.cloudflare.com;")
  }
  writeFileSync(file.endsWith('.json') ? file + '.local' : file, config)
}
