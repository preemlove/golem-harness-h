// Headless screenshot of a qa-harness page (same swiftshader recipe as bot.js /snapshot).
//   node tools/viewer-qa/qa-snap.js [url] [outfile] [settleMs]
const path = require('path')
const { URL } = require('url')
const puppeteer = require('puppeteer-core')
const fs = require('fs')

const DEFAULT_URL = 'http://127.0.0.1:3005'
const DEFAULT_OUT = path.join(__dirname, 'qa-snap.png')
const ALLOWED_DIR = path.resolve(__dirname)
const ALLOWED_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])

function validateLocalQaUrl (rawUrl) {
  const candidate = rawUrl || DEFAULT_URL
  let parsed
  try {
    parsed = new URL(candidate)
  } catch (e) {
    throw new Error(`Invalid QA URL "${candidate}": ${e.message}`)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Refusing non-HTTP(S) QA URL protocol "${parsed.protocol}" (expected http: or https:)`)
  }
  if (parsed.username || parsed.password) {
    throw new Error('Refusing QA URL containing embedded credentials')
  }
  const hostname = parsed.hostname.toLowerCase()
  if (!ALLOWED_HOSTS.has(hostname)) {
    throw new Error(`Refusing non-local QA host "${parsed.hostname}" while --no-sandbox is enabled; use 127.0.0.1 or localhost`)
  }
  if (parsed.port) {
    const portNum = Number(parsed.port)
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
      throw new Error(`Invalid port in QA URL: ${parsed.port}`)
    }
  }
  return parsed.toString()
}

function resolveOutFile (rawOut) {
  const resolved = path.resolve(process.cwd(), rawOut || DEFAULT_OUT)
  const root = path.parse(resolved).root
  if (!resolved || resolved === root || resolved.endsWith(path.sep)) {
    throw new Error(`Refusing invalid output file path: ${resolved}`)
  }
  const rel = path.relative(ALLOWED_DIR, resolved)
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`Output file must stay within ${ALLOWED_DIR}: ${resolved}`)
  }
  try {
    const st = fs.lstatSync(resolved)
    if (st.isSymbolicLink()) {
      throw new Error(`Refusing to overwrite symlinked output file: ${resolved}`)
    }
    if (st.isDirectory()) {
      throw new Error(`Output path is a directory, expected a file: ${resolved}`)
    }
  } catch (e) {
    if (!e || (e.code !== 'ENOENT' && e.code !== 'ELOOP')) throw e
    if (e.code === 'ELOOP') {
      throw new Error(`Refusing symlink loop at output path: ${resolved}`)
    }
  }
  return resolved
}

function parseSettleMs (rawSettle) {
  const val = rawSettle || '9000'
  if (!/^\d+$/.test(val)) {
    throw new Error(`Invalid settleMs value "${val}": expected non-negative integer`)
  }
  const ms = Number(val)
  if (!Number.isSafeInteger(ms) || ms < 0 || ms > 120000) {
    throw new Error(`settleMs out of bounds (0..120000): ${val}`)
  }
  return ms
}

const url = validateLocalQaUrl(process.argv[2])
const out = resolveOutFile(process.argv[3])
const settle = parseSettleMs(process.argv[4])

;(async () => {
  const exe = [
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'
  ].find(p => {
    try {
      const st = fs.lstatSync(p)
      return !!(st && !st.isSymbolicLink() && st.isFile())
    } catch (e) {
      return false
    }
  })
  if (!exe) throw new Error('no Chrome/Edge found')

  let browser
  try {
    browser = await puppeteer.launch({
      executablePath: exe,
      headless: 'new',
      args: ['--use-gl=angle', '--use-angle=swiftshader', '--no-sandbox', '--disable-dev-shm-usage']
    })
    const page = await browser.newPage()
    page.on('console', async m => {
      const t = m.text()
      if (!/Unknown entity|Error|error/.test(t)) return
      const parts = []
      for (const a of m.args()) {
        try {
          parts.push(await a.evaluate(x => (x && x.stack) ? String(x.message || x).slice(0, 200) : String(x).slice(0, 200)))
        } catch (e) {
          parts.push('?')
        }
      }
      console.log('[page]', (parts.join(' ') || t).split('\n')[0])
    })
    await page.setViewport({ width: 1280, height: 720 })
    await page.goto(url, { waitUntil: 'networkidle2', timeout: 20000 })
    await new Promise(r => setTimeout(r, settle))
    fs.mkdirSync(path.dirname(out), { recursive: true })
    await page.screenshot({ path: out })
    console.log('saved', out)
  } finally {
    if (browser) {
      await browser.close().catch(() => {})
    }
  }
})().catch(e => { console.error(e); process.exit(1) })
