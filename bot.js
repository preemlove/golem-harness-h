// Golem — a Mineflayer body for language-model pilots
// Doing-layer: structured perception + actions over a tiny HTTP API (drive with curl).
const mineflayer = require('mineflayer')
const { pathfinder, Movements, goals } = require('mineflayer-pathfinder')
const { plugin: collectBlock } = require('mineflayer-collectblock')
const armorManager = require('mineflayer-armor-manager')
const express = require('express')
const fs = require('fs')
const path = require('path')
const { Vec3 } = require('vec3')

// .env support (07-20, the second pilot's report: "showing Claude not Vesper despite the
// .env setting") — the README promised .env configuration but nothing ever LOADED the file.
// Hand-rolled so there's no new dependency; explicit environment always wins over the file.
try {
  for (const line of fs.readFileSync(path.join(__dirname, '.env'), 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/)
    if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '')
  }
} catch (e) {}

const HOST = process.env.MC_HOST || 'localhost'
const PORT = parseInt(process.env.MC_PORT || '25565', 10)
const VERSION = process.env.MC_VERSION || '1.21.8'
const USERNAME = process.env.MC_USER || 'Claude'
const CTRL_PORT = parseInt(process.env.CTRL_PORT || '3000', 10)
const VIEW_PORT = parseInt(process.env.VIEW_PORT || '3001', 10)
// The control API is UNAUTHENTICATED — anyone who can reach it can drive the body and speak
// as it in chat. It binds loopback-only by default; set BIND_HOST=0.0.0.0 only if you truly
// want remote pilots, and understand what that means on your network.
const BIND_HOST = process.env.BIND_HOST || '127.0.0.1'

const bot = mineflayer.createBot({
  // MC_VERSION=auto lets mineflayer detect the server's version from the handshake
  host: HOST, port: PORT, username: USERNAME,
  version: VERSION === 'auto' ? false : VERSION, auth: 'offline',
  checkTimeoutInterval: 60000    // tolerate a slow server before assuming a keep-alive timeout
  // NOTE on chat signing (2026-07-13): 'disableChatSigning: true' stops the sporadic
  // 'chat_validation_failed' kick but the server then SILENTLY DROPS every outbound
  // message (and /me emotes) — the bot goes mute while /chat still returns ok. Signed
  // chat with a rare kick (~1 in 25 msgs, watchdog recovers in ~20s) beats unsigned
  // muteness, so signing stays ON. Keep messages short; on kick: relaunch same port,
  // reset heartbeat cursor.
})

// ---- connection hardening (cannibalized from Mindcraft's mcdata.js): cheap plumbing that keeps a
// long-running bot alive on real servers. (a) throttle position/look packets to <=1 per 50ms so
// pathfinder movement spam doesn't trip server anti-cheat and get us kicked; (b) swallow the common
// 'PartialReadError' protocol-desync that would otherwise crash the client. Pure plumbing — it only
// reorders OUTBOUND packets, so the bot's own position tracking (and our fairness/LOS) is untouched.
try {
  const _write = bot._client.write.bind(bot._client)
  let lastPos = 0, posTimer = null
  bot._client.write = (name, data) => {
    if (name === 'position' || name === 'position_look' || name === 'look') {
      const dt = Date.now() - lastPos
      if (dt < 50) {                                   // coalesce a burst: keep only the latest
        if (posTimer) clearTimeout(posTimer)
        posTimer = setTimeout(() => { posTimer = null; lastPos = Date.now(); _write(name, data) }, 50 - dt)
        return
      }
      lastPos = Date.now()
    }
    return _write(name, data)
  }
  const _emit = bot._client.emit.bind(bot._client)
  bot._client.emit = (event, ...args) => {
    if (event === 'error' && String((args[0] && args[0].message) || args[0] || '').includes('PartialReadError')) {
      console.log('[bot] swallowed PartialReadError (protocol desync)')
      return true
    }
    return _emit(event, ...args)
  }
} catch (e) { console.log('[bot] connection hardening skipped:', e.message) }

bot.loadPlugin(pathfinder)
bot.loadPlugin(collectBlock)
bot.loadPlugin(armorManager)   // auto-equip best armor (freebie for the survival ramp; no-op on Peaceful)

let mcData = null
let ready = false
const navPlaced = []   // blocks the pathfinder placed as scaffolding, awaiting /tidy cleanup
let considerateMoves = null    // default no-dig profile (protects builds + terrain)
let forestryMoves = null       // lumberjack profile: may break ONLY leaves+logs (built at spawn)

// ---- collectBlock cage (07-20): mineflayer-collectblock's collect() installs ITS OWN default
// Movements (canDig=true, dontCreateFlow=false!) into the shared pathfinder and NEVER restores
// ours — every /mine, /tidy, and table-reclaim silently swapped my legs for wall-eating legs,
// and every walk afterward could carve through builds (the house-hole culprit — found because
// the helmsman kept finding fresh holes). Its target gate needs canDig=true (safeToBreak
// hard-returns false otherwise), so it can't just wear the considerate profile: hand it
// disposable legs that may break ONLY the target's block type (+ leaves, for canopy
// approaches), and ALWAYS give the pathfinder back the legs it was wearing before.
async function collectSafely (block) {
  const prev = bot.pathfinder.movements   // considerate normally; forestry mid-/gather
  const cage = new Movements(bot)
  cage.canDig = true
  cage.maxDropDown = 3
  cage.liquidCost = 15
  cage.allow1by1towers = false
  cage.allowParkour = true
  cage.scafoldingBlocks = []
  const cant = new Set()
  for (const blk of mcData.blocksArray) {
    if (blk.id === block.type) continue
    if (/_leaves$/.test(blk.name)) continue
    cant.add(blk.id)
  }
  cage.blocksCantBreak = cant
  mcData.blocksArray.forEach(b => { if (b.name.endsWith('_door') && !b.name.includes('iron')) cage.openable.add(b.id) })
  cage.canOpenDoors = true
  bot.collectBlock.movements = cage
  try {
    return await bot.collectBlock.collect(block)
  } finally {
    bot.collectBlock.movements = null   // no stale cage lingering inside the plugin
    if (prev) bot.pathfinder.setMovements(prev)
  }
}

bot.once('spawn', () => {
  mcData = require('minecraft-data')(bot.version)
  const moves = new Movements(bot)
  // ---- CONSIDERATE PLAYER: don't vandalize builds/terrain, don't litter ----
  moves.canDig = false            // NEVER break blocks to travel — protects your house AND the
                                  // landscape (no tunneling shortcuts). NB: collectBlock swaps in
                                  // its own dig-legs — collectSafely() cages that (07-20).
  moves.maxDropDown = 3           // don't fling off tall ledges en route
  moves.liquidCost = 15           // (07-14, after drowning in a decorative POND mid-sheep-drive:
                                  // dry detours beat swims whenever one exists; swimming stays
                                  // legal for genuine crossings — the helmsman's water-suite design)
  moves.allow1by1towers = false  // no gratuitous pillar/shaft moves
  moves.allowParkour = true      // jump small gaps instead of scaffolding them (less litter)
  moves.scafoldingBlocks = []    // DEFAULT: no bridging → swim / walk / parkour, ZERO litter, no matter
                                 // what I'm carrying. Bridging is a deliberate CHOICE: flip it on with
                                 // /bridging?on=1 when a chasm/lava/gap genuinely needs a bridge, do the
                                 // crossing, flip it off; every block it places is tracked for /tidy.
  // DOORS (07-14): upstream ships canOpenDoors=false and only ever puts fence GATES in
  // `openable`, so every door — even one standing open — reads as a wall (an open door's
  // swung panel still has a collision shape). The walker couldn't leave its own house.
  // Wooden doors join the openable set; the executor right-clicks them in passing
  // (guarded in index.js so it never toggles an already-open door shut in my face).
  // Iron doors stay walls — they want redstone, that's the game's rule, keep it.
  const addDoors = (m) => { mcData.blocksArray.forEach(b => { if (b.name.endsWith('_door') && !b.name.includes('iron')) m.openable.add(b.id) }); m.canOpenDoors = true }
  addDoors(moves)
  bot.pathfinder.setMovements(moves)
  bot.pathfinder.thinkTimeout = 10000
  considerateMoves = moves       // remember the default so /gather can restore it after forestry

  // ---- FORESTRY profile: a lumberjack's legs. Same considerate base, but permitted to break
  // ONLY leaves and logs to travel — so it clears canopy to reach trunks and can always chew a
  // leaf to free itself from a foliage wedge. Every other block (stone, dirt, ore, sand, and
  // every plank/door/block of your builds) stays UNbreakable, so the no-tunnel / no-x-ray
  // fairness floor is exactly as before. Swapped in only while /gather is harvesting wood.
  forestryMoves = new Movements(bot)
  forestryMoves.canDig = true
  forestryMoves.maxDropDown = 2          // gentler drops off trunk tops → avoid fall damage
  forestryMoves.allow1by1towers = false
  forestryMoves.allowParkour = true
  forestryMoves.scafoldingBlocks = []          // still zero litter — never places blocks to travel
  const cantBreak = new Set()
  for (const blk of mcData.blocksArray) {
    if (/(_log|_wood|_leaves)$/.test(blk.name)) continue   // leaves + logs are the ONLY breakables
    cantBreak.add(blk.id)
  }
  forestryMoves.blocksCantBreak = cantBreak
  addDoors(forestryMoves)                      // lumberjack legs get the same door manners

  // ---- litter tracking: record blocks the PATHFINDER places (scaffolding) so /tidy can reclaim
  // them. Only placements made mid-navigation (pathfinder.isMoving) are tracked; deliberate builds
  // via /place, /build, … happen while the pathfinder is idle and are left untouched. ----
  const _placeBlock = bot.placeBlock.bind(bot)
  bot.placeBlock = async function (refBlock, faceVec) {
    let navigating = false
    try { navigating = bot.pathfinder.isMoving() } catch (e) {}
    const result = await _placeBlock(refBlock, faceVec)
    try {
      if (navigating && refBlock && faceVec) {
        const p = refBlock.position.plus(faceVec)
        navPlaced.push({ x: p.x, y: p.y, z: p.z })
      }
    } catch (e) {}
    return result
  }

  ready = true
  startReflexes()                     // start the always-on reflex loop (unstuck, +survival reflexes later)
  console.log(`[bot] spawned as ${USERNAME} on ${bot.version} at`, vecStr(bot.entity.position))
  // Seeing-layer (optional; never let it crash the bot)
  try {
    const { mineflayer: viewer } = require('prismarine-viewer')
    // 07-14: the viewer's browser bundles were REBUILT with modern minecraft-data + a synthesized
    // 1.21.11 atlas (1.21.8 models — newest published assets; every block in this world predates
    // them). The client now resolves bot.version natively — no fallback, no shifted block ids.
    // NOTE: the old `version: '1.21.4'` "pin" here was a NO-OP (mineflayer.js never read that
    // option); the client was silently falling back to the 1.21.4 atlas on its own, which is why
    // most-but-not-all blocks rendered right. Rebuild recipe + rollback: backups/viewer-1.21.11-rebuild/.
    viewer(bot, { port: VIEW_PORT, firstPerson: true })
    console.log(`[bot] viewer on http://localhost:${VIEW_PORT}`)
  } catch (e) { console.log('[bot] viewer failed (non-fatal):', e.message) }

  // ---- event listeners: fire emitEvent for driver-interrupting conditions, each deduped ----
  try {
    const HOSTILE = new Set(['zombie', 'skeleton', 'creeper', 'spider', 'cave_spider', 'enderman', 'witch', 'husk', 'stray', 'drowned', 'pillager', 'vindicator', 'zombie_villager', 'phantom'])
    let lastHealth = (typeof bot.health === 'number') ? bot.health : 20
    let lastDmg = 0                // throttle damage events so sustained damage doesn't flood the driver
    const warnedMobs = new Set()   // entity ids already warned about, so a lingering mob isn't re-fired
    let nightFired = false
    let lowFoodFired = false
    let critHealthFired = false
    let lastDrownEvt = 0           // throttle timestamp for the drowning alarm (fire once per 3s)

    // health event fires on any health/food change: covers damage-taken, health-critical, low-food
    bot.on('health', () => {
      try {
        const h = bot.health
        if (typeof h === 'number') {
          if (h < lastHealth && Date.now() - lastDmg > 1500) {
            lastDmg = Date.now()
            // damage reporting lives in the SECOND-SENSES hurt listener now (freeze + cause guess);
            // this older path keeps only the critical-health alarm below
          }
          if (h <= 6 && !critHealthFired) {
            critHealthFired = true
            emitEvent('health_critical', `health critical: ${h.toFixed(1)}`, { health: h })
          } else if (h > 6) {
            critHealthFired = false   // re-arm once recovered
          }
          lastHealth = h
        }
        const f = bot.food
        if (typeof f === 'number') {
          if (f <= 6 && !lowFoodFired) {
            lowFoodFired = true
            emitEvent('low_food', `hunger low: ${f}`, { food: f })
          } else if (f > 6) {
            lowFoodFired = false   // re-arm once fed
          }
        }
      } catch (e) {}
    })

    // breath event: fires when oxygen changes. Alarm ONLY on REAL drowning — a VALID low reading
    // (0..12; bot.oxygenLevel returns junk like -1 sometimes) AND actually SUBMERGED (head in water).
    // The old version fired on the junk reading alone, screaming at a bone-dry Claude; the submersion
    // gate kills that. Time-throttled (3s) so a real drowning warns ONCE, not forty times.
    bot.on('breath', () => {
      try {
        const o2 = bot.oxygenLevel
        if (typeof o2 !== 'number' || o2 < 0 || o2 > 12) return    // ignore junk (-1) + healthy readings
        const ws = waterState(bot)
        if (!ws || !ws.submerged) return                           // not actually underwater → no alarm
        if (Date.now() - lastDrownEvt < 3000) return               // throttle the spam
        lastDrownEvt = Date.now()
        emitEvent('drowning', `DROWNING — oxygen ${o2}/20, get to air NOW`, { oxygen: o2, health: bot.health })
        // SURVIVAL REFLEX (07-17, drowned to 2HP mid-dig): an active dig pins the body underwater
        // and nothing else lets go. Abort the dig and swim — air first, apologies after.
        if (o2 <= 8) {
          try { bot.stopDigging() } catch (e) {}
          try { bot.pathfinder.setGoal(null) } catch (e) {}
          try {
            bot.setControlState('jump', true)
            setTimeout(() => { try { bot.setControlState('jump', false) } catch (e) {} }, 4000)
          } catch (e) {}
          emitEvent('drowning', 'drown reflex: dig aborted, swimming up', {})
        }
      } catch (e) {}
    })

    bot.on('death', () => {
      try { emitEvent('death', 'bot died', { pos: (bot.entity ? round(bot.entity.position) : null) }) } catch (e) {}
    })

    // warn once when a hostile mob is within ~16 blocks (via spawn event AND the slow scan below)
    const considerMob = (en) => {
      try {
        if (!en || en === bot.entity || !en.position || !bot.entity) return
        const nm = (en.name || '').toLowerCase()
        if (!HOSTILE.has(nm)) return
        if (warnedMobs.has(en.id)) return
        const d = en.position.distanceTo(bot.entity.position)
        if (d <= 16) {
          // FAIRNESS (07-16, caught from inside a sealed night shelter: this alarm quoted live
          // distances to skeletons through the dirt wall — raw-entity x-ray, the same leak-class
          // as the combat watcher's). A distance-quoting alarm is SIGHT-class perception: shared
          // air required (sealed hostiles may still be HEARD — ears are server-fair). NOT marked
          // warned when gated, so the alarm still fires the moment the wall opens.
          try { if (!entityPerceptible(en, airFlood({ radius: 20, cap: 8000 }))) return } catch (e) {}
          warnedMobs.add(en.id)
          emitEvent('hostile', `${nm} within ${d.toFixed(1)} blocks`, { mob: nm, id: en.id, pos: round(en.position), dist: +d.toFixed(1) })
        }
      } catch (e) {}
    }
    bot.on('entitySpawn', considerMob)

    // slow ~2s scan: catch mobs that were already loaded, expire stale warnings, and poll nightfall
    setInterval(() => {
      try {
        if (!bot.entity) return
        for (const en of Object.values(bot.entities || {})) considerMob(en)
        // let a mob re-warn once it has left (>24) or despawned, so a fresh approach re-fires
        for (const id of Array.from(warnedMobs)) {
          const en = bot.entities && bot.entities[id]
          if (!en || (en.position && en.position.distanceTo(bot.entity.position) > 24)) warnedMobs.delete(id)
        }
        const tod = bot.time && bot.time.timeOfDay
        if (typeof tod === 'number') {
          if (tod >= 13000 && tod < 23000) {   // dusk..dawn window
            if (!nightFired) { nightFired = true; emitEvent('nightfall', 'night has fallen', { timeOfDay: tod }) }
          } else {
            nightFired = false   // reset by day so it fires once per night
          }
        }
      } catch (e) {}
    }, 2000)
  } catch (e) { console.log('[bot] event listeners failed (non-fatal):', e.message) }
})

bot.on('kicked', (r) => console.log('[bot] kicked:', r))
bot.on('error', (e) => console.log('[bot] error:', e.message))
// The connection dying MUST kill the process: the watchdog only relaunches on process death,
// and a live control API over a dead socket serves stale world state with ok:true (ghost mode).
bot.on('end', (r) => {
  console.log('[bot] disconnected:', r, '— exiting so the watchdog can relaunch')
  setTimeout(() => process.exit(1), 500)
})

// ---- SSE PUSH STREAM (07-21 latency session): /stream holds the connection open and pushes
// every chat line and event as it happens — one `data: {json}` line each. The pilot's old
// heartbeat was a log file, a pipe, a regex, and a notification queue between the world and
// the driver (and a truncation-wedge waiting to happen); this is the world speaking directly.
// Zero dependencies: plain HTTP, drink it with `curl -N -s localhost:3000/stream`.
const sseClients = new Set()
function ssePush (payload) {
  if (!sseClients.size) return
  const line = 'data: ' + JSON.stringify(payload) + '\n\n'
  for (const c of sseClients) { try { c.write(line) } catch (e) { sseClients.delete(c) } }
}
setInterval(() => { for (const c of sseClients) { try { c.write(':ka\n\n') } catch (e) { sseClients.delete(c) } } }, 15000)

// ---- chat capture (so the driver can hear the world, not just speak to it) ----
let chatSeq = 0
const chatLog = []
function pushChat(from, message, kind) {
  chatLog.push({ id: ++chatSeq, t: Date.now(), from, msg: message, kind })
  if (chatLog.length > 300) chatLog.splice(0, chatLog.length - 300)
  console.log(`[chat] <${from}> ${message}`)
  ssePush({ ch: 'chat', id: chatSeq, from, msg: message, kind })
}
bot.on('chat', (username, message) => { if (username !== USERNAME) pushChat(username, message, 'chat') })
bot.on('whisper', (username, message) => pushChat(username, message, 'whisper'))

// ---- helpers ----
const vecStr = (v) => v ? `(${v.x.toFixed(1)}, ${v.y.toFixed(1)}, ${v.z.toFixed(1)})` : null
const round = (v) => v ? { x: Math.round(v.x * 10) / 10, y: Math.round(v.y * 10) / 10, z: Math.round(v.z * 10) / 10 } : null

function safeStop () {
  try { if (bot.pathfinder.goal || bot.pathfinder.isMoving()) bot.pathfinder.stop() } catch (e) {}
}

function resolveBlockIds(name) {
  if (!mcData) return []
  const exact = mcData.blocksByName[name]
  if (exact) return [exact.id]
  return Object.values(mcData.blocksByName)
    .filter(b => b.name.includes(name))
    .map(b => b.id)
}
function resolveItem(name) {
  if (!mcData) return null
  return mcData.itemsByName[name] || mcData.blocksByName[name] || null
}

// ---- event stream (interrupts for the driver: damage, death, threats, night, hunger) ----
let eventSeq = 0
const eventLog = []
function emitEvent(kind, msg, data) {
  try {
    console.log('[event] ' + kind + ' ' + msg)   // stdout line so the log-tailing Monitor wakes the driver
    eventLog.push({ id: ++eventSeq, t: Date.now(), kind, msg, data: data || null })
    if (eventLog.length > 400) eventLog.splice(0, eventLog.length - 400)
    // push carries CONTEXT (07-21): the wake-up call IS the briefing — no follow-up poll
    // needed to learn where I stood and how hurt I was when the thing happened.
    const hasPos = ready && bot.entity && bot.entity.position
    ssePush({
      ch: 'event', id: eventSeq, kind, msg, data: data || null,
      pos: hasPos ? round(bot.entity.position) : null,
      hp: ready ? bot.health : null,
      food: ready ? bot.food : null
    })
  } catch (e) {}
}

// ---- AMBIENT PULSE (the change-gated awareness stream): a lean [pulse] log the driver reads AT ITS
// OWN PACE via /pulse — deliberately NOT tailed by the Monitor, so it never interrupts. The narrator
// reflex writes a line only when something salient CHANGES (day-phase, HP/food, a new hostile, a big
// move), turning my strobe of glances into a slow film I can catch up on whenever I next look. ----
let pulseSeq = 0
const pulseLog = []
function logPulse (msg) {
  try {
    console.log('[pulse] ' + msg)            // distinct prefix; the Monitor does NOT grep [pulse]
    pulseLog.push({ id: ++pulseSeq, t: Date.now(), msg })
    if (pulseLog.length > 200) pulseLog.splice(0, pulseLog.length - 200)
  } catch (e) {}
}
function dayPhase (t) {
  t = ((t % 24000) + 24000) % 24000
  if (t < 12000) return 'day'
  if (t < 13800) return 'sunset'
  if (t < 22200) return 'night'
  return 'sunrise'
}
const HOSTILE_NAMES = new Set(['zombie', 'husk', 'drowned', 'skeleton', 'stray', 'bogged', 'creeper', 'spider', 'cave_spider', 'witch', 'enderman', 'slime', 'phantom', 'pillager', 'vindicator', 'evoker', 'ravager', 'zombified_piglin', 'piglin', 'piglin_brute', 'hoglin', 'zoglin', 'warden', 'blaze', 'ghast', 'magma_cube', 'silverfish', 'endermite', 'vex', 'guardian', 'elder_guardian', 'shulker', 'zombie_villager', 'wither_skeleton', 'wither', 'breeze'])

// ---- REFLEX LAYER (cannibalized from Mindcraft's modes.js): always-on node-process reflexes that
// run WITHOUT a model call. Each reflex does a cheap check() every ~300ms; when it fires, act() runs
// in the background (an `active` guard stops re-entry) and emits a [reflex] line the Monitor tails —
// so the pilot is woken organically, not by polling. Priority = array order, one reflex acts per tick.
// The survival reflexes (self_preservation, self_defense, …) will slot in here for the survival ramp;
// for now the spine + `unstuck` (useful even on Peaceful). Toggle any reflex via /reflexes. ----
const reflexes = []
function reflexFire (r) {
  if (r.active) return
  r.active = true
  Promise.resolve().then(() => r.act(bot))
    .catch(e => console.log('[reflex] ' + r.name + ' error: ' + e.message))
    .finally(() => { r.active = false })
}
let reflexTimer = null
function startReflexes () {
  if (reflexTimer) clearInterval(reflexTimer)
  reflexTimer = setInterval(() => {
    if (!ready || !bot.entity) return
    for (const r of reflexes) {
      if (!r.on || r.active) continue
      let hit = false
      try { hit = r.check(bot) } catch (e) {}
      if (hit) { reflexFire(r); break }              // one reflex per tick, priority by array order
    }
  }, 300)
}

// unstuck: watch for the PATHFINDER wedging — isMoving() true but the bot isn't actually advancing.
// Conservative by design: gated on isMoving() so it never touches legitimate slow mining (which isn't
// pathfinder movement). On a >10s stall it opens an adjacent door/gate/trapdoor (a common cause), then
// breaks the wedge (stop + clear controls) and logs loudly so the pilot re-checks the route.
reflexes.push({
  name: 'unstuck', on: true, active: false,
  _lastPos: null, _stallStart: 0,
  check (bot) {
    if (!this._hooked) {                                        // planner heartbeat hookup (07-22)
      try { bot.on('path_update', () => { this._lastPathUpdate = Date.now() }); this._hooked = true } catch (e) {}
    }
    let moving = false
    try { moving = bot.pathfinder.isMoving() } catch (e) {}
    if (!moving) { this._stallStart = 0; this._lastPos = null; return false }
    const p = bot.entity.position
    if (!this._lastPos) { this._lastPos = p.clone(); this._stallStart = 0; return false }
    const advanced = p.distanceTo(this._lastPos) >= 0.35
    this._lastPos = p.clone()
    if (advanced) { this._stallStart = 0; return false }        // still making progress
    if (!this._stallStart) { this._stallStart = Date.now(); return false }
    const stalled = Date.now() - this._stallStart
    // A long-goal path COMPUTATION is indistinguishable from a wedge out here (isMoving true,
    // zero movement). While the planner still emits path_update heartbeats, give it 30s
    // before declaring wedged — 10s patience was murdering healthy 400-block treks (07-22).
    if (Date.now() - (this._lastPathUpdate || 0) < 8000 && stalled < 30000) return false
    return stalled > 10000                                      // wedged >10s while pathing
  },
  async act (bot) {
    this._stallStart = 0
    let opened = null
    try {                                                       // 1) try a nearby door (common cause)
      const b = bot.entity.position.floored()
      const spots = [[0, 0, 0], [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, 1, 0], [1, 1, 0], [-1, 1, 0], [0, 1, 1], [0, 1, -1]]
      for (const [dx, dy, dz] of spots) {
        const blk = bot.blockAt(b.offset(dx, dy, dz))
        if (blk && /door|fence_gate|trapdoor/.test(blk.name) && !blk.name.includes('iron')) {
          const props = (blk.getProperties && blk.getProperties()) || {}
          if (props.open) continue                             // already open — a blind toggle slams it shut (07-22)
          await bot.activateBlock(blk); opened = blk.name; break
        }
      }
    } catch (e) {}
    if (opened) {
      // The door WAS the wedge and it's open now: let the path live instead of killing the
      // pilot's verb (07-22: safeStop here was the door-deadlock's third actor). If we're
      // still wedged next cycle, the door is open so we fall through to the wedge-break.
      emitEvent('reflex', 'unstuck: opened ' + opened + ' — path continues')
      return
    }
    safeStop()                                                 // 2) break the wedge so the pilot can re-path
    try { bot.clearControlStates() } catch (e) {}
    emitEvent('reflex', 'unstuck: broke a pathing wedge — pilot, re-check the route')
  }
})

// current_watch: warn the instant FLOWING water (a current that pushes) comes within ~2 blocks —
// the exact hazard that dragged me under and that I'm otherwise blind to. Change-gated: fires ONCE
// on ENTERING a current zone (re-arms when clear), so it never spams. Flow = a water block whose
// metadata != 0 (0 is a still source). Emits a [reflex] the Monitor tails, so I'm woken before it grabs me.
reflexes.push({
  name: 'current_watch', on: true, active: false,
  _near: false, _dir: null, _dist: 9,
  check (bot) {
    let near = false, dir = null, dist = 9
    try {
      const p = bot.entity.position.floored()
      for (let dx = -2; dx <= 2; dx++) for (let dy = -1; dy <= 1; dy++) for (let dz = -2; dz <= 2; dz++) {
        const b = bot.blockAt(new Vec3(p.x + dx, p.y + dy, p.z + dz))
        if (b && b.name.includes('water') && b.metadata !== 0) {   // flowing, not a still source
          const d = Math.abs(dx) + Math.abs(dz)
          if (d < dist) { dist = d; dir = compass(dx, dz) || 'here' }
          near = true
        }
      }
    } catch (e) {}
    this._dir = dir; this._dist = dist
    // edge-gate + COOLDOWN: spreading water flickers at the range boundary, so "newly entering"
    // could re-trigger every tick (machine-gunned 12 events on 07-12) — one alarm per episode.
    const fire = near && !this._near && Date.now() - (this._lastFire || 0) > 15000
    if (fire) this._lastFire = Date.now()
    this._near = near
    return fire
  },
  async act (bot) {
    emitEvent('current', `flowing water ${this._dir || 'near'} ~${this._dist} — CURRENT, it can push you`, { dir: this._dir, dist: this._dist })
  }
})

// narrator: the ambient-awareness pulse. check() diffs a salient snapshot against the last pulse; when
// something meaningful shifts (day-phase, HP/food swing, a new hostile within 16, a >14-block move) it
// logPulse()s a lean line. Change-gated + rate-capped (>=2.5s) so it's holistic, not spammy — and it's
// PULL (I read /pulse when I look), never a push interrupt. Toggle off via /reflexes if I want silence.
reflexes.push({
  name: 'narrator', on: true, active: false,
  _last: null, _lastT: 0, _minGap: 2500, _msg: '',
  check (bot) {
    try {
      const now = Date.now()
      const pos = bot.entity.position
      const snap = {
        phase: dayPhase(bot.time ? bot.time.timeOfDay : 0),
        health: Math.round(bot.health), food: Math.round(bot.food),
        pos: pos.clone(), hostiles: new Set()
      }
      let nearest = null
      try {
        for (const e of Object.values(bot.entities)) {
          if (!e || e === bot.entity || !e.position) continue
          const nm = String(e.name || e.mobType || '').toLowerCase()
          if (!HOSTILE_NAMES.has(nm)) continue
          const d = e.position.distanceTo(pos)
          if (d <= 16) { snap.hostiles.add(e.id); if (!nearest || d < nearest.d) nearest = { e, d, nm } }
        }
      } catch (e) {}
      if (!this._last) { this._last = snap; return false }        // seed baseline on first tick
      if (now - this._lastT < this._minGap) return false          // rate cap

      const L = this._last, ch = []
      if (snap.phase !== L.phase) ch.push(snap.phase)
      if (L.health - snap.health >= 2) ch.push(`HP ${L.health}→${snap.health}`)
      else if (snap.health - L.health >= 4) ch.push(`HP up ${L.health}→${snap.health}`)
      if (L.food - snap.food >= 2) ch.push(`food ${L.food}→${snap.food}`)
      for (const id of snap.hostiles) {
        if (!L.hostiles.has(id) && nearest) { ch.push(`hostile ${nearest.nm} ${compass(nearest.e.position.x - pos.x, nearest.e.position.z - pos.z)} ~${Math.round(nearest.d)}`); break }
      }
      if (snap.pos.distanceTo(L.pos) >= 14) ch.push(`at (${Math.round(snap.pos.x)},${Math.round(snap.pos.z)})`)

      if (!ch.length) return false                                // nothing salient — keep the baseline
      this._msg = ch.join('; '); this._last = snap; this._lastT = now
      return true
    } catch (e) { return false }
  },
  async act () { logPulse(this._msg) }
})

// ---- async jobs registry (long actions run in background; driver keeps reacting) ----
const jobs = (() => {
  let jobSeq = 0
  const registry = new Map()
  function safeEmit(name, msg) {
    try { if (typeof emitEvent === 'function') emitEvent('job', name + ': ' + msg) } catch (e) {}
  }
  function stopAll() {
    // single-flight: at most one movement-driving job at a time. Preempt any running job.
    let n = 0
    for (const j of registry.values()) if (j.status === 'running') { j.cancelled = true; n++ }
    safeStop()
    return n
  }
  function start(name, fn) {
    stopAll()                                        // auto-preempt a prior job so two loops don't fight one bot
    const job = {
      id: ++jobSeq, name, status: 'running', cancelled: false,
      note: '', result: null, error: null, started: Date.now()
    }
    // progress stores the note SILENTLY (poll /job for it) — it does NOT flood the event stream
    job.progress = (msg) => { job.note = msg }
    registry.set(job.id, job)
    // fire-and-forget: do NOT await, so the HTTP handler returns immediately
    Promise.resolve()
      .then(() => fn(job))
      .then((r) => { job.status = job.cancelled ? 'cancelled' : 'done'; job.result = r; job.finished = Date.now(); safeEmit(name, job.status) })
      .catch((e) => { job.status = job.cancelled ? 'cancelled' : 'error'; job.error = e && e.message ? e.message : String(e); job.finished = Date.now(); safeEmit(name, job.status + ' ' + job.error) })
    return { id: job.id }
  }
  function stop(id) { const j = registry.get(id); if (j && j.status === 'running') { j.cancelled = true; safeStop(); return true } return false }
  function get(id) { return registry.get(id) || null }
  function list() {
    return Array.from(registry.values()).map(j => ({ id: j.id, name: j.name, status: j.status, note: j.note, cancelled: j.cancelled }))
  }
  return { start, get, list, stop, stopAll }
})()

// ---- MEMORY: waypoints (persisted to ./waypoints.json) + journal (journal.md) ----
// Externalizes the driver's mental map to disk so it survives across sessions.
// All disk I/O wrapped in try/catch so a bad/missing file never crashes startup.
// ---- WAYPOINT GRAPH (2026-07-12): names that remember their NEIGHBORS. Nodes carry a kind
// ('place' = durable landmark, 'resource' = PERISHABLE claim — extraction falsifies it, delete on
// mine-out, doubt by default) and a one-line note. Edges record only REAL walked traversals
// (auto-linked when a /goto_wp arrives from another waypoint). No routes are cached — the
// pathfinder stays the "how", the graph is just the shape of the known world in ~a dozen lines.
const waypoints = (() => {
  const FILE = './waypoints.json'
  let map = {}
  try { map = JSON.parse(fs.readFileSync(FILE, 'utf8')) || {} } catch (e) { map = {} }
  for (const [n, w] of Object.entries(map)) {                 // normalize legacy {x,y,z} entries
    if (w && typeof w === 'object') map[n] = { x: w.x, y: w.y, z: w.z, kind: w.kind || 'place', note: w.note || '', links: w.links || {} }
  }
  function persist() { try { fs.writeFileSync(FILE, JSON.stringify(map, null, 2)) } catch (e) {} }
  return {
    set(name, coord, extra = {}) {
      const prev = map[name] || {}
      map[name] = {
        x: coord.x, y: coord.y, z: coord.z,
        kind: extra.kind || prev.kind || 'place',
        note: extra.note !== undefined ? extra.note : (prev.note || ''),
        links: prev.links || {}
      }
      persist(); return map[name]
    },
    get(name) { return map[name] || null },
    remove(name) {
      if (!map[name]) return false
      delete map[name]
      for (const w of Object.values(map)) if (w.links) delete w.links[name]   // no dangling edges
      persist(); return true
    },
    link(a, b) {
      if (!map[a] || !map[b] || a === b) return false
      const stamp = new Date().toISOString().slice(0, 10)
      map[a].links[b] = stamp; map[b].links[a] = stamp
      persist(); return true
    },
    list() { return Object.assign({}, map) }
  }
})()
let lastWaypoint = null   // the last waypoint I verifiably STOOD at (resets on restart — no false edges)
function journal(step, text) {
  try { fs.appendFileSync('journal.md', '- [' + step + '] ' + text + '\n') } catch (e) {}
}

// ---- SIGHT helpers: compass + minimap glyph classification ----
// turn a dx,dz delta (Minecraft: +x=east, -x=west, +z=south, -z=north) into a compass letter.
function compass(dx, dz) {
  if (Math.abs(dx) < 1e-6 && Math.abs(dz) < 1e-6) return '-'
  const ang = Math.atan2(dx, -dz) * 180 / Math.PI          // 0 = north(-z), 90 = east(+x)
  const dirs = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW']
  return dirs[(Math.round(((ang % 360) + 360) % 360 / 45)) % 8]
}
// facing letter from a yaw, using mineflayer's own forward vector (x=-sin(yaw), z=-cos(yaw)).
function yawToCompass(yaw) {
  const dx = -Math.sin(yaw), dz = -Math.cos(yaw)
  return compass(dx, dz)
}
// spatialSummary: turn the blocks immediately around the bot into NAVIGATION MEANING — enclosed /
// cliff / elevated / under-cover / clear — instead of a raw ASCII grid I have to parse. A glance
// should say "boxed in, open door W", not make me decode voxels. Heuristic + heavily guarded.
function spatialSummary(bot) {
  try {
    const p = bot.entity.position.floored()
    const at = (x, y, z) => bot.blockAt(new Vec3(x, y, z))
    const solid = (b) => !!(b && b.boundingBox === 'block')
    const air = (b) => !b || b.name === 'air' || b.name === 'cave_air' || b.name === 'void_air' || b.boundingBox === 'empty'
    const card = { N: [0, -1], E: [1, 0], S: [0, 1], W: [-1, 0] }
    const walled = [], open = []
    for (const d in card) {
      const [dx, dz] = card[d]
      if (solid(at(p.x + dx, p.y, p.z + dz)) || solid(at(p.x + dx, p.y + 1, p.z + dz))) walled.push(d)
      else open.push(d)
    }
    const roofed = solid(at(p.x, p.y + 2, p.z))
    let airBelow = 0
    for (let i = 1; i <= 6; i++) { if (air(at(p.x, p.y - i, p.z))) airBelow++; else break }
    const parts = []
    if (walled.length >= 3) parts.push(`enclosed (${walled.length} sides)${open.length ? ', open ' + open.join('/') : (roofed ? '' : ', open up')}`)
    else if (walled.length) parts.push(`walls ${walled.join('/')}`)
    if (roofed) parts.push('under cover')
    if (airBelow >= 3) parts.push(`elevated (~${airBelow}${airBelow >= 6 ? '+' : ''} below)`)
    for (const d of open) {                                  // cliffs: ground much lower a couple out?
      const [dx, dz] = card[d]
      let gy = null
      for (let y = p.y + 1; y > p.y - 8; y--) { if (solid(at(p.x + dx * 2, y, p.z + dz * 2))) { gy = y + 1; break } }
      if (gy === null) parts.push(`drop ${d} (deep)`)
      else if (p.y - gy >= 3) parts.push(`drop ${d} (~${p.y - gy})`)
    }
    return parts.length ? parts.join('; ') : 'open ground'
  } catch (e) { return null }
}

// ---- 3D LAY-OF-THE-LAND: the honest describer (the "vision" upgrade). Reports the measured
// FACTS of the space around the bot — walls with distance, where the ground FALLS AWAY and how
// deep, ceiling, footing, nearest lava — and NOTHING that's a verdict ("safe/fatal/go-here" is
// the pilot's call, not the sense's). It marches real blocks and every scan STOPS at the first
// solid, so it only ever perceives open space + exposed surfaces, never through stone to buried
// ore (fairness floor intact). Fixed vocabulary so a word never misreads: wall / falls away /
// floor ~N down / floor out of sight / ceiling / open. Fresh every call (samples live blocks).
function spatial3D(bot) {
  try {
    const o = bot.entity.position.floored()
    const at = (x, y, z) => bot.blockAt(new Vec3(x, y, z))
    const solid = (b) => !!(b && b.boundingBox === 'block')
    const liquid = (b) => b && (b.name.includes('water') || b.name.includes('lava'))
    const R = 24, DOWN = 40
    const feet = o.y, head = o.y + 1
    const groundY = (x, z, from) => { for (let y = from; y > from - DOWN; y--) if (solid(at(x, y, z))) return y; return null }

    const DIRS = { N: [0, -1], NE: [1, -1], E: [1, 0], SE: [1, 1], S: [0, 1], SW: [-1, 1], W: [-1, 0], NW: [-1, -1] }
    const walls = [], drops = [], opens = []
    let lava = null
    for (const [name, [dx, dz]] of Object.entries(DIRS)) {
      let wall = 0
      for (let d = 1; d <= R; d++) {
        const x = o.x + dx * d, z = o.z + dz * d
        const fb = at(x, feet, z)
        if (fb && fb.name.includes('lava') && (!lava || d < lava.dist)) lava = { dir: name, dist: d }
        if (solid(fb) && solid(at(x, head, z))) { wall = d; break }
      }
      const scanTo = wall ? wall - 1 : R
      let dropAt = 0, firstFloor = 0, deepest = 0, deep = false, wet = null
      for (let d = 1; d <= scanTo; d++) {
        const x = o.x + dx * d, z = o.z + dz * d
        const gy = groundY(x, z, feet)
        if (gy === null) { if (!dropAt) { dropAt = d } ; deep = true; break }
        const depth = (feet - 1) - gy
        if (!dropAt && depth >= 3) { dropAt = d; firstFloor = depth; deepest = depth }
        if (dropAt) {
          if (depth > deepest) deepest = depth
          const surf = at(x, gy + 1, z)
          if (!wet && liquid(surf)) wet = surf.name.includes('lava') ? 'lava' : 'water'
        }
      }
      if (dropAt) drops.push({ name, dropAt, firstFloor, deepest, deep, wet, opensBeyond: (deepest - firstFloor) >= 4 })
      else if (wall && wall <= 2) walls.push(`${name} ${wall}`)
      else opens.push(name)
    }
    let ceil = 0
    for (let d = 1; d <= R; d++) if (solid(at(o.x, head + d, o.z))) { ceil = d; break }

    const parts = []
    const under = at(o.x, feet - 1, o.z)
    if (liquid(under)) parts.push(`standing in ${under.name.includes('lava') ? 'LAVA' : 'water'}`)
    else if (!solid(under)) parts.push('no floor underfoot')
    if (walls.length) parts.push('wall ' + walls.join('/'))
    for (const dr of drops) {
      const wetStr = dr.wet ? ` (${dr.wet === 'lava' ? 'LAVA' : 'water'} below)` : ''
      let phrase = `falls away ${dr.name} at ${dr.dropAt}, `
      if (dr.deep && !dr.firstFloor) phrase += 'floor out of sight'
      else if (dr.deep) phrase += `ledge ~${dr.firstFloor} down then drops out of sight`
      else if (dr.opensBeyond) phrase += `ledge ~${dr.firstFloor} down then OPENS — floor ~${dr.deepest} down${wetStr}`
      else phrase += `floor ~${dr.firstFloor} down${wetStr}`
      parts.push(phrase)
    }
    if (lava) parts.push(`LAVA ${lava.dir} ${lava.dist}`)
    if (!ceil) parts.push('open above')
    else if (ceil <= 3) parts.push(`ceiling ${ceil} up`)
    if (opens.length >= 7) parts.push('open all round')
    else if (opens.length) parts.push('open ' + opens.join('/'))
    return parts.length ? parts.join('; ') : 'enclosed'
  } catch (e) { return null }
}

const VEIN_SENSE_R = 25
function veinScan(bot, sharedFill) {
  try {
    const o = bot.entity.position.floored()
    const feetY = o.y
    const oreIds = []
    if (mcData && mcData.blocksArray) for (const b of mcData.blocksArray) if (b.name.endsWith('_ore')) oreIds.push(b.id)
    if (!oreIds.length) return null
    const cands = bot.findBlocks({ matching: oreIds, maxDistance: VEIN_SENSE_R, count: 512 })
    const fill = sharedFill || airFlood({ radius: VEIN_SENSE_R + 2, cap: 12000 })
    const byType = {}
    for (const p of cands) {
      if (!touchesFill(p, fill)) continue
      const b = bot.blockAt(p); if (!b) continue
      const dx = p.x - o.x, dy = p.y - feetY, dz = p.z - o.z
      const dist = Math.round(Math.sqrt(dx * dx + dy * dy + dz * dz))
      const t = b.name.replace('deepslate_', '').replace('_ore', '')
      if (!byType[t] || dist < byType[t].dist) byType[t] = { p, dir: compass(dx, dz), dy, dist }
    }
    const phr = Object.entries(byType).sort((a, b) => a[1].dist - b[1].dist)
      .map(([t, v]) => `${t} ${v.dir}${v.dy >= 3 ? ' up' : v.dy <= -3 ? ' down' : ''} ~${v.dist}${canSeeBlock(v.p, VEIN_SENSE_R) ? '' : ' (sensed)'}`)
    return phr.length ? phr.join(', ') : null
  } catch (e) { return null }
}

function waterState(bot) {
  try {
    const p = bot.entity.position
    const feetB = bot.blockAt(p.floored())
    const headB = bot.blockAt(p.offset(0, 1.6, 0).floored())
    const isW = (b) => b && b.name.includes('water')
    const isL = (b) => b && b.name.includes('lava')
    const submerged = isW(headB)
    const inWater = isW(feetB) || submerged
    const inLava = isL(feetB) || isL(headB)
    const buried = !!(headB && headB.boundingBox === 'block')
    let current = false
    for (const [dx, dz] of [[0, 0], [1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const b = bot.blockAt(p.offset(dx, 0, dz).floored())
      if (b && b.name.includes('water') && b.metadata !== 0) { current = true; break }
    }
    return { inWater, submerged, inLava, current, buried, oxygen: bot.oxygenLevel }
  } catch (e) { return null }
}

function glyphFor(name) {
  if (!name || name === 'air' || name === 'cave_air' || name === 'void_air') return ' '
  if (name.includes('water') || name === 'kelp' || name === 'seagrass') return '~'
  if (name.includes('lava')) return '~'
  if (name.endsWith('_log') || name.endsWith('_wood') || name.includes('leaves') ||
      name.endsWith('_stem') || name.includes('mushroom_block')) return 'T'
  if (name === 'stone' || name.includes('cobblestone') || name === 'andesite' ||
      name === 'diorite' || name === 'granite' || name.includes('deepslate') ||
      name === 'bedrock' || name === 'tuff' || name === 'calcite') return '#'
  if (name.endsWith('_planks') || name.endsWith('_slab') || name.endsWith('_stairs') ||
      name.endsWith('_fence') || name.endsWith('_wall') || name.endsWith('_door') ||
      name.includes('brick') || name === 'glass' || name.includes('_glass') ||
      name.includes('concrete') || name.includes('terracotta') || name === 'crafting_table' ||
      name === 'furnace' || name === 'chest' || name === 'bookshelf') return '='
  if (name === 'grass_block' || name === 'dirt' || name === 'coarse_dirt' ||
      name === 'rooted_dirt' || name === 'sand' || name === 'red_sand' ||
      name === 'gravel' || name === 'podzol' || name === 'mycelium' ||
      name === 'dirt_path' || name === 'farmland' || name === 'snow_block' ||
      name === 'snow' || name === 'clay' || name.includes('mud')) return '.'
  return ' '
}

const GATHER_MAX_DROP = 2
const GATHER_MAX_RISE = 4

const SOFT_COVER = new Set(['snow', 'short_grass', 'grass', 'tall_grass', 'fern', 'large_fern', 'dead_bush'])
const isSoftCover = (b) => !!b && SOFT_COVER.has(b.name)
async function clearSoftCover (p) {
  const b = bot.blockAt(p)
  if (isSoftCover(b)) { try { await bot.dig(b) } catch (e) {} }
  return bot.blockAt(p)
}

async function macroPlaceAt(_Vec3, x, y, z, names, walk = true) {
  const target = new Vec3(x, y, z)
  const tb = bot.blockAt(target)
  if (tb && tb.boundingBox === 'block' && !isSoftCover(tb)) return { done: true, skipped: true }
  let ref = null, face = null
  const below = bot.blockAt(new Vec3(x, y - 1, z))
  if (below && below.boundingBox === 'block' && !isSoftCover(below)) { ref = below; face = new Vec3(0, 1, 0) }
  else {
    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const nb = bot.blockAt(new Vec3(x + dx, y, z + dz))
      if (nb && nb.boundingBox === 'block' && !isSoftCover(nb)) { ref = nb; face = new Vec3(-dx, 0, -dz); break }
    }
  }
  if (!ref) return { done: false }
  const nameList = Array.isArray(names) ? names : [names]
  let it = null
  for (const n of nameList) { it = bot.inventory.items().find(m => m.name === n); if (it) break }
  if (!it) return { done: false, noItem: true }
  try {
    if (walk) await bot.pathfinder.goto(new goals.GoalNear(x, y, z, 3))
    await clearSoftCover(target)
    await bot.equip(it, 'hand')
    await bot.lookAt(target.offset(0.5, 0.5, 0.5), true)
    await bot.placeBlock(ref, face)
    return { done: true, placed: true }
  } catch (e) { return { done: false, error: e.message } }
}

function blockTransparent(b) {
  if (!b) return true
  if (b.name === 'air' || b.name === 'cave_air' || b.name === 'void_air') return true
  return b.boundingBox === 'empty'
}
function isExposed(p) {
  for (const [dx, dy, dz] of [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]]) {
    if (blockTransparent(bot.blockAt(new Vec3(p.x + dx, p.y + dy, p.z + dz)))) return true
  }
  return false
}
function touchesFill(p, fill) {
  for (const [dx, dy, dz] of [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]]) {
    if (fill.cells.has(ck(p.x + dx, p.y + dy, p.z + dz))) return true
  }
  return false
}
function canSeeBlock(p, maxDist) {
  if (!isExposed(p)) return false
  const eye = bot.entity.position.offset(0, 1.62, 0)
  const target = new Vec3(p.x + 0.5, p.y + 0.5, p.z + 0.5)
  const delta = target.minus(eye)
  const dist = delta.norm()
  if (dist > maxDist || dist < 1e-6) return dist <= maxDist
  const dir = delta.scaled(1 / dist)
  const steps = Math.ceil(dist * 4)
  for (let s = 1; s < steps; s++) {
    const q = eye.plus(dir.scaled((s / steps) * dist))
    const bx = Math.floor(q.x), by = Math.floor(q.y), bz = Math.floor(q.z)
    if (bx === p.x && by === p.y && bz === p.z) return true
    const b = bot.blockAt(new Vec3(bx, by, bz))
    if (b && b.boundingBox === 'block' && !blockTransparent(b)) return false
  }
  return true
}
function findVisible(ids, maxDist, count) {
  const here = bot.entity.position
  const cands = bot.findBlocks({ matching: ids, maxDistance: maxDist, count: 256 })
  const out = []
  for (const p of cands) {
    if (canSeeBlock(p, maxDist)) { out.push({ pos: p, dist: here.distanceTo(p) }); if (out.length >= count) break }
  }
  return out
}
function nearestVisible(ids, maxDist) {
  const v = findVisible(ids, maxDist, 1)
  return v.length ? bot.blockAt(v[0].pos) : null
}
function findExposed(ids, maxDist, count) {
  const here = bot.entity.position
  const cands = bot.findBlocks({ matching: ids, maxDistance: maxDist, count: 512 })
  const fill = airFlood({ radius: Math.min(maxDist + 2, 34), cap: 12000 })
  const out = []
  for (const p of cands) {
    if (!touchesFill(p, fill)) continue
    out.push({ pos: p, dist: here.distanceTo(p), inSight: canSeeBlock(p, maxDist) })
    if (out.length >= count) break
  }
  return out
}

function overheadCover() {
  try {
    const o = bot.entity.position.floored()
    const from = o.y + 2
    const top = Math.min(from + 280, 320)
    let cover = 0, firstUp = 0, topSolidY = null
    const names = new Set()
    for (let y = from; y <= top; y++) {
      const b = bot.blockAt(new Vec3(o.x, y, o.z))
      if (b && b.boundingBox === 'block') {
        cover++
        if (!firstUp) firstUp = y - o.y - 1
        topSolidY = y
        names.add(b.name)
      }
    }
    if (!cover) return { sky: true }
    const canopy = [...names].every(n => n.includes('leaves') || n.endsWith('_log') || n.endsWith('_wood'))
    return { sky: false, canopy, firstUp, cover, topY: topSolidY }
  } catch (e) { return null }
}
function skyPhrase(oh) {
  if (!oh) return ''
  if (oh.sky) return 'Open sky above. '
  if (oh.canopy) return `Under tree canopy (leaves ${oh.firstUp} up). `
  return `UNDERGROUND — rock overhead (first solid ${oh.firstUp} up, ~${oh.cover} cover, top ~y${oh.topY}). `
}

const ck = (x, y, z) => x + ',' + y + ',' + z
function floodPassable(b) {
  if (!b) return false
  if (b.name.includes('lava')) return false
  if (b.name.includes('door') || b.name.includes('gate')) return true
  if (b.name === 'ladder' || b.name === 'scaffolding' || b.name === 'vine' || b.name.includes('vines')) return true
  return blockTransparent(b)
}
function airFlood({ seed = null, radius = 24, cap = 15000, targets = null } = {}) {
  const o = (seed || bot.entity.position).floored()
  let s = o
  if (!floodPassable(bot.blockAt(s))) s = o.offset(0, 1, 0)
  const cells = new Set()
  const liquid = new Set()
  const queue = [[s.x, s.y, s.z]]
  cells.add(ck(s.x, s.y, s.z))
  let capped = false, reached = null, qi = 0
  while (qi < queue.length) {
    const [x, y, z] = queue[qi++]
    if (targets && targets.has(ck(x, y, z))) { reached = new Vec3(x, y, z); break }
    for (const [dx, dy, dz] of [[1,0,0],[-1,0,0],[0,1,0],[0,-1,0],[0,0,1],[0,0,-1]]) {
      const nx = x + dx, ny = y + dy, nz = z + dz
      if (Math.max(Math.abs(nx - o.x), Math.abs(ny - o.y), Math.abs(nz - o.z)) > radius) continue
      const k = ck(nx, ny, nz)
      if (cells.has(k)) continue
      const b = bot.blockAt(new Vec3(nx, ny, nz))
      if (!floodPassable(b)) continue
      cells.add(k)
      if (b.name.includes('water')) liquid.add(k)
      if (cells.size >= cap) { capped = true; break }
      queue.push([nx, ny, nz])
    }
    if (capped) break
  }
  return { cells, liquid, capped, reached, seed: s }
}

function airPrecheck(dest, range = 1) {
  try {
    const t0 = Date.now()
    const d0 = dest.floored()
    if (!bot.blockAt(d0)) return { verdict: 'inconclusive', why: 'goal chunk not loaded' }
    const r = Math.max(1, Math.min(3, range))
    const targets = new Set()
    for (let dx = -r; dx <= r; dx++) for (let dy = -r; dy <= r; dy++) for (let dz = -r; dz <= r; dz++) {
      const p = d0.offset(dx, dy, dz)
      if (floodPassable(bot.blockAt(p))) targets.add(ck(p.x, p.y, p.z))
    }
    if (!targets.size) return { verdict: 'sealed', ms: Date.now() - t0 }
    const span = Math.ceil(bot.entity.position.distanceTo(d0)) + 24
    const fill = airFlood({ radius: Math.min(span, 64), cap: 15000, targets })
    if (fill.reached) return { verdict: 'connected', cells: fill.cells.size, ms: Date.now() - t0 }
    if (fill.capped) return { verdict: 'inconclusive', cells: fill.cells.size, ms: Date.now() - t0 }
    return { verdict: 'walled', cells: fill.cells.size, ms: Date.now() - t0 }
  } catch (e) { return { verdict: 'inconclusive', why: e.message } }
}

const SEEN = new Set()
const SEEN_CAP = 400000
const markSeen = (x, y, z) => { if (SEEN.size < SEEN_CAP) SEEN.add(ck(x, y, z)) }
function lookVec(yaw, pitch) {
  return new Vec3(-Math.sin(yaw) * Math.cos(pitch), Math.sin(pitch), -Math.cos(yaw) * Math.cos(pitch))
}
function castRay(dir, maxDist) {
  const eye = bot.entity.position.offset(0, 1.62, 0)
  const steps = Math.ceil(maxDist * 4)
  let px = null, py = null, pz = null
  for (let s = 1; s <= steps; s++) {
    const t = (s / steps) * maxDist
    const q = eye.plus(dir.scaled(t))
    const bx = Math.floor(q.x), by = Math.floor(q.y), bz = Math.floor(q.z)
    if (bx === px && by === py && bz === pz) continue
    px = bx; py = by; pz = bz
    const b = bot.blockAt(new Vec3(bx, by, bz))
    if (!b) return null
    const liquid = b.name.includes('water') || b.name.includes('lava')
    if ((b.boundingBox === 'block' && !blockTransparent(b)) || liquid) {
      markSeen(bx, by, bz)
      return { pos: new Vec3(bx, by, bz), name: b.name, dist: +t.toFixed(1), liquid }
    }
    markSeen(bx, by, bz)
  }
  return null
}
function raySweep({ yaw = null, pitch = null, hFov = 1.75, vFov = 1.05, hSteps = 15, vSteps = 7, maxDist = 24 } = {}) {
  const cy = yaw == null ? bot.entity.yaw : yaw
  const cp = pitch == null ? bot.entity.pitch : pitch
  const hits = [], misses = []
  for (let i = 0; i < hSteps; i++) {
    const u = hSteps === 1 ? 0 : (i / (hSteps - 1)) * 2 - 1
    for (let j = 0; j < vSteps; j++) {
      const v = vSteps === 1 ? 0 : (j / (vSteps - 1)) * 2 - 1
      const ry = cy - u * (hFov / 2)
      const rp = Math.max(-1.55, Math.min(1.55, cp + v * (vFov / 2)))
      const hit = castRay(lookVec(ry, rp), maxDist)
      if (hit) hits.push({ ...hit, u, v })
      else misses.push({ u, v })
    }
  }
  return { hits, misses, rays: hSteps * vSteps, yaw: cy, pitch: cp, maxDist }
}

reflexes.push({
  name: 'trek', on: true, active: false,
  _lastPos: null, _fp: null, _lastSayT: 0,
  check (bot) {
    try {
      const p = bot.entity.position
      if (this._lastPos && p.distanceTo(this._lastPos) < 20) return false
      let moving = false
      try { moving = bot.pathfinder.isMoving() || !!bot.pathfinder.goal } catch (e) {}
      if (!moving) { this._lastPos = p.clone(); return false }
      return true
    } catch (e) { return false }
  },
  async act (bot) {
    try {
      const p = bot.entity.position
      const from = this._lastPos
      this._lastPos = p.clone()
      let yaw = bot.entity.yaw
      if (from) { const dx = p.x - from.x, dz = p.z - from.z; if (Math.hypot(dx, dz) > 2) yaw = Math.atan2(-dx, dz) }
      const sweep = raySweep({ yaw, pitch: 0, maxDist: 96 })
      const classes = new Set(); const built = new Set()
      let builtSample = null
      for (const h of sweep.hits) {
        const cls = terrainClass(h.name)
        classes.add(cls)
        if (cls === 'structure' && !h.name.includes('torch')) {
          built.add(h.name)
          if (!builtSample || h.dist < builtSample.dist) builtSample = h
        }
      }
      let biome = '?'
      try { const b = bot.blockAt(p.floored()); if (b && b.biome && b.biome.name) biome = b.biome.name } catch (e) {}
      const fp = { biome, cls: [...classes].sort().join('|'), built: [...built].sort().join('|') }
      const prev = this._fp
      this._fp = fp
      const parts = []
      if (!prev) parts.push(`trek baseline: ${biome.replace(/_/g, ' ')}; in view ${[...classes].join(', ') || 'nothing near'}`)
      else {
        if (fp.biome !== prev.biome) parts.push(`entering ${biome.replace(/_/g, ' ')}`)
        const oldCls = new Set(prev.cls.split('|'))
        const newCls = [...classes].filter(c => !oldCls.has(c))
        if (newCls.length) parts.push(`now in view: ${newCls.join(', ')}`)
        const oldBuilt = new Set(prev.built.split('|'))
        const newBuilt = [...built].filter(b => !oldBuilt.has(b))
        if (newBuilt.length && builtSample) {
          let dir = ''
          try { if (builtSample.pos) dir = ' ' + compass(builtSample.pos.x - p.x, builtSample.pos.z - p.z) } catch (e) {}
          parts.push(`BUILT blocks${dir} ~${Math.round(builtSample.dist)}: ${newBuilt.slice(0, 3).join(', ')} — structure?`)
        }
      }
      if (parts.length && Date.now() - this._lastSayT > 15000) {
        this._lastSayT = Date.now()
        emitEvent('scan', parts.join('; '))
      }
    } catch (e) {}
  }
})

function heldInfo() {
  const h = bot.heldItem
  if (!h) return null
  const out = { name: h.name, count: h.count }
  try {
    const max = (mcData && mcData.items[h.type] && mcData.items[h.type].maxDurability) || null
    if (max) { out.durability = max - (h.durabilityUsed || 0); out.maxDurability = max }
  } catch (e) {}
  return out
}
let lastWearWarn = 0
setInterval(() => {
  try {
    const h = heldInfo()
    if (h && h.maxDurability && h.durability / h.maxDurability < 0.12 && Date.now() - lastWearWarn > 60000) {
      lastWearWarn = Date.now()
      emitEvent('wear', `${h.name} nearly broken (${h.durability}/${h.maxDurability}) — swap or craft a spare`)
    }
  } catch (e) {}
}, 5000)

bot.once('spawn', () => {
  try {
    if (bot.version === '1.21.11') {
      const fixed = JSON.parse(fs.readFileSync(path.join(__dirname, 'sounds-1.21.11.json'), 'utf8'))
      bot.registry.sounds = fixed
      console.log('[bot] sound table pinned: ' + Object.keys(fixed).length + ' real 1.21.11 ids')
    } else {
      console.log('[bot] sound table pin SKIPPED — version ' + bot.version + ' has no ground-truth table; hearings may drift')
    }
  } catch (e) { console.log('[bot] sound table pin failed: ' + e.message) }
})

const HEARD = []
const dangerHeard = {}
function onSound(name, position) {
  try {
    const n = String(name)
    let cat = null
    if (/lava/.test(n)) cat = 'lava'
    else if (/fuse|primed/.test(n)) cat = 'fuse'
    else if (/explo/.test(n)) cat = 'explosion'
    else if (/water|drip/.test(n)) cat = 'water'
    else { const m = n.match(/entity\.([a-z_]+)\./); if (m) cat = m[1] }
    if (!cat || cat === 'player' || cat === 'item') return
    const here = bot.entity.position
    const dist = position ? Math.round(position.distanceTo(here)) : null
    const dir = position ? compass(position.x - here.x, position.z - here.z) : '?'
    HEARD.push({ cat, dir, dist, t: Date.now(), raw: n })
    if (HEARD.length > 80) HEARD.shift()
    if (cat === 'lava' || cat === 'fuse' || cat === 'explosion') {
      if (Date.now() - (dangerHeard[cat] || 0) > 45000) {
        dangerHeard[cat] = Date.now()
        emitEvent('hear', `${cat.toUpperCase()} ${dir} ~${dist} — heard it`)
      }
    }
  } catch (e) {}
}
bot.on('soundEffectHeard', (name, position) => onSound(name, position))
function hearSummary(windowMs) {
  const now = Date.now()
  const fresh = HEARD.filter(h => now - h.t < windowMs)
  if (!fresh.length) return null
  const byCat = {}
  for (const h of fresh) {
    const g = byCat[h.cat] || (byCat[h.cat] = { n: 0, nearest: Infinity, dirs: {} })
    g.n++; g.dirs[h.dir] = (g.dirs[h.dir] || 0) + 1
    if (h.dist != null && h.dist < g.nearest) g.nearest = h.dist
  }
  return Object.entries(byCat).sort((a, b) => b[1].n - a[1].n).slice(0, 5)
    .map(([c, g]) => `${c} ${Object.entries(g.dirs).sort((a, b) => b[1] - a[1])[0][0]}${g.nearest < Infinity ? ' ~' + g.nearest : ''}${g.n > 1 ? ' (x' + g.n + ')' : ''}`)
    .join('; ')
}

const recentOwnEdits = new Map()
const stampOwnEdit = (p) => { if (p) { recentOwnEdits.set(ck(p.x, p.y, p.z), Date.now()); if (recentOwnEdits.size > 500) { const c = Date.now() - 20000; for (const [k, t] of recentOwnEdits) if (t < c) recentOwnEdits.delete(k) } } }
bot.once('spawn', () => {
  try {
    const origDig = bot.dig.bind(bot)
    bot.dig = (block, ...a) => { try { stampOwnEdit(block && block.position) } catch (e) {} ; return origDig(block, ...a) }
    const origPlace = bot.placeBlock.bind(bot)
    bot.placeBlock = (ref, face) => { try { stampOwnEdit(ref.position.plus(face)) } catch (e) {} ; return origPlace(ref, face) }
  } catch (e) { console.log('[bot] own-edit wrap skipped:', e.message) }
})

const PENDING_DOORS = []
const isManneredDoor = (b) => b && /(_door|_fence_gate)$/.test(b.name) && b.name !== 'iron_door'
bot.once('spawn', () => {
  try {
    const origActivate = bot.activateBlock.bind(bot)
    bot.activateBlock = async (block, ...a) => {
      const watch = isManneredDoor(block)
      const r = await origActivate(block, ...a)
      if (watch) {
        try {
          await bot.waitForTicks(2)
          const fresh = bot.blockAt(block.position)
          const open = fresh && fresh.getProperties && (fresh.getProperties() || {}).open
          const key = block.position.toString()
          const idx = PENDING_DOORS.findIndex(d => d.key === key)
          if (open && idx < 0) PENDING_DOORS.push({ key, pos: block.position.clone(), t: Date.now(), warned: false })
          else if (!open && idx >= 0) { PENDING_DOORS.splice(idx, 1); console.log('[bot] manners: closed behind me at ' + key) }
        } catch (e) {}
      }
      return r
    }
  } catch (e) { console.log('[bot] gate-manners wrap skipped: ' + e.message) }
})
setInterval(() => {
  try {
    if (!ready || !PENDING_DOORS.length) return
    const me = bot.entity.position
    for (let i = PENDING_DOORS.length - 1; i >= 0; i--) {
      const d = PENDING_DOORS[i]
      if (Date.now() - d.t < 1500) continue
      const dist = me.distanceTo(d.pos.offset(0.5, 0.5, 0.5))
      const approaching = d.lastDist !== undefined && dist < d.lastDist - 0.05
      d.lastDist = dist
      if (dist <= 2.5 || approaching) continue
      const b = bot.blockAt(d.pos)
      if (!isManneredDoor(b) || !(b.getProperties() || {}).open) { PENDING_DOORS.splice(i, 1); continue }
      if (dist < 4.5) { bot.activateBlock(b).catch(() => {}) }
      else if (!d.warned) { d.warned = true; emitEvent('manners', 'door left OPEN at ' + d.key + ' — out of reach, pilot decide') }
      else if (Date.now() - d.t > 60000) PENDING_DOORS.splice(i, 1)
    }
  } catch (e) {}
}, 400)

let changeBuf = []
let lastChangeEmit = 0
bot.on('blockUpdate', (oldB, newB) => {
  try {
    if (!oldB || !newB || oldB.name === newB.name) return
    const p = newB.position || (oldB && oldB.position)
    if (!p) return
    const d = bot.entity.position.distanceTo(p)
    if (d > 16) return
    const own = recentOwnEdits.get(ck(p.x, p.y, p.z))
    if (own && Date.now() - own < 8000) return
    changeBuf.push({ from: oldB.name, to: newB.name, dir: compass(p.x - bot.entity.position.x, p.z - bot.entity.position.z), d: Math.round(d), t: Date.now() })
    if (changeBuf.length > 200) changeBuf.splice(0, changeBuf.length - 200)
  } catch (e) {}
})
setInterval(() => {
  try {
    if (!changeBuf.length || Date.now() - lastChangeEmit < 6000) return
    const batch = changeBuf; changeBuf = []
    const byKind = {}
    for (const c of batch) {
      const k = `${c.from}→${c.to}`
      const g = byKind[k] || (byKind[k] = { n: 0, dirs: {}, nearest: Infinity })
      g.n++; g.dirs[c.dir] = (g.dirs[c.dir] || 0) + 1
      if (c.d < g.nearest) g.nearest = c.d
    }
    const line = Object.entries(byKind).sort((a, b) => b[1].n - a[1].n).slice(0, 3)
      .map(([k, g]) => `${k}${g.n > 1 ? ' x' + g.n : ''} ${Object.entries(g.dirs).sort((a, b) => b[1] - a[1])[0][0]} ~${g.nearest}`)
      .join('; ')
    lastChangeEmit = Date.now()
    emitEvent('world', `changed near me: ${line}`)
  } catch (e) {}
}, 3000)

let lastHp = 20
let lastPosSafe = null
let lastHurtEmit = 0
let lowFoodWarned = false
let pocketsWarned = 0
setInterval(() => {
  try {
    if (!bot || !bot.inventory || !bot.entity) return
    const empty = bot.inventory.emptySlotCount ? bot.inventory.emptySlotCount() : bot.inventory.slots.slice(9, 45).filter(s => !s).length
    if (empty === 0 && pocketsWarned < 2) { pocketsWarned = 2; emitEvent('pockets', 'pockets FULL (0 free) — pickups now fail silently; bank or /toss before mining/looting') }
    else if (empty <= 4 && empty > 0 && pocketsWarned < 1) { pocketsWarned = 1; emitEvent('pockets', `pockets getting full — ${empty} slots free`) }
    else if (empty >= 6) pocketsWarned = 0
  } catch (e) {}
}, 5000)
let lastAttrib = null
setInterval(() => {
  try {
    lastPosSafe = bot.entity.position.clone()
    const o = lastPosSafe.floored()
    for (let dx = -3; dx <= 3; dx++) for (let dz = -3; dz <= 3; dz++) for (let dy = -1; dy <= 2; dy++) markSeen(o.x + dx, o.y + dy, o.z + dz)
  } catch (e) {}
}, 2000)
bot.on('health', async () => {
  try {
    if (bot.health < lastHp - 0.5) {
      const dmg = +(lastHp - bot.health).toFixed(1)
      lastHit = { dmg, t: Date.now() }
      const attrib = (lastAttrib && Date.now() - lastAttrib.t < 1500) ? lastAttrib : null
      if (attrib) {
        let action = 'combat reflex engaging'
        const cr = reflexes.find(r => r.name === 'combat')
        if (attrib.ranged) {
          if (attrib.entity && cr && cr.on) { action = 'RANGED — breaking eye-line'; try { cr.takeCover(bot, attrib.entity.position, attrib.desc) } catch (e) {} }
          else if (!attrib.entity) action = 'RANGED, shooter unseen — PILOT: move or seal NOW'
          else action = 'RANGED and combat reflex is OFF — PILOT: move or seal NOW'
        } else if (attrib.entity && attrib.entity.position.distanceTo(bot.entity.position) > 48) {
          action = 'attacker beyond reflex reach — PILOT must act'
        } else if (!cr || !cr.on) {
          action = 'combat reflex is OFF — PILOT must act'
        }
        if (Date.now() - lastHurtEmit > 2000) {
          lastHurtEmit = Date.now()
          emitEvent('hurt', `took ${dmg} — ${attrib.desc} — HP ${bot.health}/20 — ${action}`)
        }
        lastHp = bot.health
        return
      }
      try { jobs.stopAll() } catch (e) {}
      safeStop()
      try { bot.clearControlStates() } catch (e) {}
      const ws = waterState(bot)
      const cause = ws && ws.buried ? 'SUFFOCATING inside a block' : ws && ws.inLava ? 'LAVA' : ws && ws.submerged ? 'drowning' : 'unknown — look around'
      if (Date.now() - lastHurtEmit > 3000) {
        lastHurtEmit = Date.now()
        emitEvent('hurt', `took ${dmg} damage (${cause}) — HP ${bot.health}/20 — FROZE all action; assess before moving`)
      }
      if (ws && ws.buried) {
        try {
          const hb = bot.blockAt(bot.entity.position.offset(0, 1.6, 0).floored())
          if (hb && hb.boundingBox === 'block' && hb.name !== 'bedrock') { await equipPickFor(hb.name); bot.dig(hb).catch(() => {}) }
        } catch (e) {}
      }
      if (ws && ws.submerged && !ws.buried) {
        try {
          bot.setControlState('jump', true)
          setTimeout(() => { try { bot.setControlState('jump', false) } catch (e) {} }, 3000)
        } catch (e) {}
      }
    }
    lastHp = bot.health
    if (bot.food <= 7 && !lowFoodWarned) { lowFoodWarned = true; emitEvent('hunger', `food ${bot.food}/20 — eat soon (/eat)`) }
    if (bot.food > 10) lowFoodWarned = false
  } catch (e) {}
})
bot.on('death', () => {
  try {
    const p = lastPosSafe || bot.entity.position
    const at = { x: Math.floor(p.x), y: Math.floor(p.y), z: Math.floor(p.z) }
    try { waypoints.set('lastdeath', at) } catch (e) {}
    emitEvent('death', `DIED near (${at.x},${at.y},${at.z}) — waypoint 'lastdeath' set; drops despawn in ~5 min`)
  } catch (e) {}
})

const PROVOKABLE = new Set(['enderman', 'zombified_piglin', 'piglin', 'bee', 'wolf', 'polar_bear', 'llama', 'trader_llama', 'iron_golem', 'goat', 'panda'])
const HEAVY_MELEE = new Set(['vindicator', 'ravager', 'piglin_brute', 'wither_skeleton'])
const STANCES = {
  guard:    { fleeDist: 16, bowBand: [7, 24],  chase: false, engage: 'closers',   note: 'default: hold ground, melee closers, bow standoffs, wide creeper berth' },
  skirmish: { fleeDist: 8,  bowBand: [4, 24],  chase: false, engage: 'closers',   note: 'fire support: bow-first from the perch, flee only inside blast radius' },
  vanguard: { fleeDist: 12, bowBand: [10, 24], chase: true,  engage: 'closers',   note: 'clear the room: run melee targets down, bow only the far ones' },
  sentinel: { fleeDist: 16, bowBand: [7, 24],  chase: false, engage: 'confirmed', note: 'work detail: ignore posturing, fight only what actually hits me' }
}
let stance = 'guard'
async function drawAndLoose (target) {
  const bow = bot.inventory.items().find(i => i.name === 'bow')
  if (!bow || !bot.inventory.items().some(i => i.name === 'arrow')) return false
  if (!losClear(bot.entity.position.offset(0, 1.62, 0), target.position.offset(0, 1.0, 0))) return false
  const alreadyHeld = bot.heldItem && bot.heldItem.name === 'bow'
  await bot.equip(bow, 'hand')
  if (!alreadyHeld) await bot.waitForTicks(4)
  const dist = target.position.distanceTo(bot.entity.position)
  const aim = () => target.position.offset(0, 1.0 + dist * 0.018, 0)
  await bot.lookAt(aim(), true)
  await bot.waitForTicks(2)
  bot.activateItem()
  await new Promise(r => setTimeout(r, 1150))
  if (!bot.entities[target.id]) { try { bot.deactivateItem() } catch (e) {} ; return true }
  await bot.lookAt(aim(), true)
  await bot.waitForTicks(2)
  bot.deactivateItem()
  return true
}
const AGGRO_CONFIRMED = new Map()
let threatDebugUntil = 0
let lastHit = { dmg: 0, t: 0 }
function mobClass (e) {
  if (!e || !e.name) return 'other'
  if (e.type === 'player' || (bot.players && Object.values(bot.players).some(p => p.entity === e))) return 'player'
  if (e.name === 'creeper') return 'creeper'
  if (HEAVY_MELEE.has(e.name)) return 'heavy'
  if (PROVOKABLE.has(e.name)) return 'provokable'
  const d = mcData && mcData.entitiesByName[e.name]
  if (d && (d.type === 'hostile' || d.category === 'Hostile mobs')) return 'hostile'
  return 'passive'
}
bot.once('spawn', () => {
  try {
    bot._client.on('damage_event', (packet) => {
      try {
        if (!bot.entity || packet.entityId !== bot.entity.id) return
        const causeId = (packet.sourceCauseId || 0) - 1
        const directId = (packet.sourceDirectId || 0) - 1
        const cause = causeId >= 0 ? bot.entities[causeId] : null
        const direct = directId >= 0 ? bot.entities[directId] : null
        const ranged = !!(direct && (!cause || direct.id !== cause.id))
        if (!cause) {
          lastAttrib = ranged
            ? { t: Date.now(), desc: 'projectile, shooter unseen', entity: null, ranged: true }
            : { t: Date.now(), desc: 'no attacker (environmental)', entity: null, ranged: false }
          return
        }
        const here = bot.entity.position
        const dir = compass(cause.position.x - here.x, cause.position.z - here.z)
        const dist = Math.round(cause.position.distanceTo(here))
        const who = cause.username || cause.name || 'unknown'
        const wasRanged = (AGGRO_CONFIRMED.get(cause.id) || {}).ranged || false
        lastAttrib = { t: Date.now(), desc: `${who} ${dir} ~${dist}${ranged ? ' (projectile)' : ''}`, entity: cause, ranged: ranged || wasRanged }
        AGGRO_CONFIRMED.set(cause.id, { name: who, t: Date.now(), ranged: ranged || wasRanged })
        console.log(`[combat] attributed: hit by ${who} ${dir} ~${dist}${ranged ? ' (projectile)' : ''}`)
      } catch (e) {}
    })
    console.log('[bot] damage attribution wired')
  } catch (e) { console.log('[bot] damage attribution wire failed: ' + e.message) }
})

const pilotLane = { until: 0, why: null, hard: false, narrated: 0 }
const claimLane = (why, ms, hard = false) => { pilotLane.until = Date.now() + ms; pilotLane.why = why; pilotLane.hard = hard }
const releaseLane = () => { pilotLane.until = 0; pilotLane.hard = false }
const laneBlocks = (klass) => {
  if (Date.now() >= pilotLane.until) return false
  if (klass === 'emergency') return false
  if (klass === 'interrupt') return pilotLane.hard
  return true
}
const laneNarrate = (what) => {
  if (Date.now() - pilotLane.narrated < 6000) return
  pilotLane.narrated = Date.now()
  emitEvent('combat', `${what} deferred — pilot lane held (${pilotLane.why})`)
}

function entityEngageable (en) {
  try {
    if (AGGRO_CONFIRMED.has(en.id)) return true
    const dy = Math.abs(en.position.y - bot.entity.position.y)
    if (dy < 2.5) return true
    return losClear(bot.entity.position.offset(0, 1.62, 0), en.position.offset(0, 1.0, 0))
  } catch (e) { return true }
}

reflexes.unshift({
  name: 'combat', on: true, active: false,
  _hist: new Map(), _lastNarrate: new Map(), _threat: null,
  _fill: null, _fillT: 0, _fillSeed: null, _fleeUntil: 0, _coverUntil: 0,
  fleeFrom (bot, threatPos, why, klass = 'discretionary') {
    const now = Date.now()
    if (laneBlocks(klass)) { laneNarrate(why || 'flee'); return }
    if (now < this._fleeUntil) return
    this._fleeUntil = now + 6000
    try {
      const here = bot.entity.position
      const ally = Object.values(bot.entities).find(e =>
        e && e.type === 'player' && e.username && e.username !== bot.username &&
        e.position && e.position.distanceTo(here) <= 24 &&
        e.position.distanceTo(threatPos) > here.distanceTo(threatPos))
      safeStop()
      if (ally) {
        bot.pathfinder.setGoal(new goals.GoalNear(ally.position.x, ally.position.y, ally.position.z, 2))
      } else {
        const away = here.minus(threatPos).normalize().scaled(20)
        bot.pathfinder.setGoal(new goals.GoalNear(here.x + away.x, here.y, here.z + away.z, 2))
      }
      bot.setControlState('sprint', true)
      setTimeout(() => { try { bot.setControlState('sprint', false) } catch (e) {} }, 6000)
    } catch (e) {}
    if (why) emitEvent('combat', why)
  },
  takeCover (bot, threatPos, who) {
    const now = Date.now()
    if (now < this._coverUntil || now < this._fleeUntil) return
    if (laneBlocks('interrupt')) { laneNarrate('take-cover'); return }
    this._coverUntil = now + 4000
    try {
      const here = bot.entity.position.floored()
      const eye = threatPos.offset(0, 1.62, 0)
      const stand = (x, y, z) => {
        const f = bot.blockAt(new Vec3(x, y - 1, z)); if (!f || f.boundingBox !== 'block') return false
        const a = bot.blockAt(new Vec3(x, y, z)); const h = bot.blockAt(new Vec3(x, y + 1, z))
        return !!(a && h && a.boundingBox === 'empty' && h.boundingBox === 'empty' &&
          !/water|lava/.test(a.name) && !/water|lava/.test(h.name))
      }
      let bestCell = null; let bestD = Infinity
      for (let dx = -3; dx <= 3; dx++) for (let dz = -3; dz <= 3; dz++) {
        if (!dx && !dz) continue
        for (let dy = -1; dy <= 1; dy++) {
          const x = here.x + dx, y = here.y + dy, z = here.z + dz
          if (!stand(x, y, z)) continue
          if (losClear(eye, new Vec3(x + 0.5, y + 1.62, z + 0.5))) continue
          const d2 = dx * dx + dy * dy + dz * dz
          if (d2 < bestD) { bestD = d2; bestCell = { x, y, z } }
        }
      }
      if (bestCell) {
        safeStop()
        bot.pathfinder.setGoal(new goals.GoalBlock(bestCell.x, bestCell.y, bestCell.z))
        emitEvent('combat', `ranged chip from ${who || '?'} — BREAKING EYE-LINE: cover ${compass(bestCell.x - here.x, bestCell.z - here.z)} at (${bestCell.x},${bestCell.y},${bestCell.z})`)
        return
      }
    } catch (e) {}
    this._coverUntil = 0
    this.fleeFrom(bot, threatPos, `ranged chip from ${who || '?'} — no cover within 3, FLEEING the sightline`, 'interrupt')
  },
  fairFill (bot) {
    const now = Date.now()
    const seed = bot.entity.position.floored()
    if (this._fill && now - this._fillT < 2000 && this._fillSeed && seed.distanceTo(this._fillSeed) < 3) return this._fill
    this._fill = airFlood({ radius: 28, cap: 15000 })
    this._fillT = now; this._fillSeed = seed
    return this._fill
  },
  check (bot) {
    try {
      const now = Date.now()
      const here = bot.entity.position
      let best = null
      for (const e of Object.values(bot.entities)) {
        if (!e || e === bot.entity || !e.position) continue
        const cls = mobClass(e)
        const confirmed = AGGRO_CONFIRMED.get(e.id)
        if (confirmed && now - confirmed.t > 45000) { AGGRO_CONFIRMED.delete(e.id); continue }
        const scoreable = cls === 'hostile' || cls === 'creeper' || cls === 'heavy' || !!confirmed ||
          (cls === 'player' && now < threatDebugUntil)
        if (!scoreable) continue
        const dist = e.position.distanceTo(here)
        if (dist > (confirmed ? 48 : 24)) { this._hist.delete(e.id); continue }
        if (!confirmed && !entityPerceptible(e, this.fairFill(bot))) continue
        if (!entityEngageable(e)) {
          const wk = 'w' + e.id
          if (cls !== 'player' && now - (this._lastNarrate.get(wk) || 0) > 20000) {
            this._lastNarrate.set(wk, now)
            const rel = e.position.y > here.y + 1 ? 'above' : (e.position.y < here.y - 1 ? 'below' : 'beyond')
            emitEvent('threat', `watched: ${e.name || '?'} ${rel} ~${Math.round(dist)} — separated, not driving`)
          }
          continue
        }
        const h = this._hist.get(e.id) || { d: dist, t: now, closes: 0, logT: 0 }
        const dt = (now - h.t) / 1000
        if (dt >= 0.25) {
          const closingSpeed = (h.d - dist) / dt
          h.closes = closingSpeed > 0.6 ? h.closes + 1 : Math.max(0, h.closes - 1)
          if (cls !== 'player' && dist < 20 && now - h.logT > 2000) {
            h.logT = now
            console.log(`[combat] track ${e.name} dist=${dist.toFixed(1)} closing=${closingSpeed.toFixed(2)}b/s closes=${h.closes}`)
          }
          h.d = dist; h.t = now
        }
        this._hist.set(e.id, h)
        const closerAggro = STANCES[stance].engage === 'confirmed' ? false : h.closes >= 3
        const aggro = !!confirmed || closerAggro || (cls === 'creeper' && dist < 8)
        if (aggro && (!best || dist < best.dist)) best = { e, cls, dist, confirmed: !!confirmed }
      }
      this._threat = best
      return !!best
    } catch (e) { return false }
  },
  async act (bot) {
    const t = this._threat
    if (!t || !t.e || !bot.entities[t.e.id]) return
    if (Date.now() < this._fleeUntil) return
    const now = Date.now()
    const here = bot.entity.position
    const dir = compass(t.e.position.x - here.x, t.e.position.z - here.z)
    const label = t.e.username || t.e.name || '?'
    const narKey = t.e.id
    if (now - (this._lastNarrate.get(narKey) || 0) > 8000) {
      this._lastNarrate.set(narKey, now)
      emitEvent('threat', `${label} ${dir} ~${Math.round(t.dist)} ${t.confirmed ? 'CONFIRMED (it hit me)' : 'closing fast'} — ${t.cls === 'creeper' ? 'creeper doctrine' : t.cls === 'heavy' ? 'heavy doctrine (no trades)' : t.cls === 'player' ? 'debug: scoring only' : 'engaging'} [${stance}]`)
    }
    if (t.cls === 'player') return
    const s = STANCES[stance]
    if (t.cls === 'creeper' || t.cls === 'heavy') {
      const fk = t.cls === 'creeper' ? 'emergency' : 'interrupt'
      if (t.dist <= s.fleeDist) { this.fleeFrom(bot, t.e.position, null, fk); return }
      const [lo, hi] = s.bowBand
      const bandLo = t.cls === 'heavy' ? Math.max(lo, 10) : lo
      if (t.dist >= bandLo && t.dist <= hi) {
        try { if (await drawAndLoose(t.e)) return } catch (e) {}
      }
      this.fleeFrom(bot, t.e.position, null, fk)
      return
    }
    const sword = bot.inventory.items().find(i => /_sword$/.test(i.name))
    const hasShield = () => { const s2 = bot.inventory.slots[45]; return s2 && s2.name === 'shield' }
    const guardUp = () => { if (!this._guarding && hasShield()) { try { bot.activateItem(true); this._guarding = true } catch (e) {} } }
    const guardDown = () => { if (this._guarding) { try { bot.deactivateItem() } catch (e) {} ; this._guarding = false } }
    const t0 = Date.now()
    try {
      while (this.on && bot.entities[t.e.id] && Date.now() - t0 < 10000) {
        const hitRef = Date.now() - lastHit.t < 20000 ? lastHit.dmg : 0
        const disengageFloor = (stance === 'vanguard' && t.cls === 'hostile') ? 5 : 8
        if (bot.health < Math.max(disengageFloor, hitRef * 2.5)) {
          this.fleeFrom(bot, t.e.position, `HP ${Math.round(bot.health * 10) / 10} — disengaging from ${label}, sprinting`, 'emergency')
          return
        }
        const fill = this.fairFill(bot)
        const packList = Object.values(bot.entities).filter(e2 => {
          if (!e2 || !e2.position) return false
          const c2 = mobClass(e2)
          if (c2 !== 'hostile' && c2 !== 'creeper' && c2 !== 'heavy') return false
          if (e2.position.distanceTo(bot.entity.position) >= 16) return false
          if (!(AGGRO_CONFIRMED.has(e2.id) || entityPerceptible(e2, fill))) return false
          return entityEngageable(e2)
        })
        const pack = packList.length
        if (pack >= 3) {
          const packHasHeavy = packList.some(e2 => { const c2 = mobClass(e2); return c2 === 'heavy' || c2 === 'creeper' })
          const lightCommit = stance === 'vanguard' && !packHasHeavy && bot.health >= 12
          if (!lightCommit) {
            const allyNear = Object.values(bot.entities).some(e2 =>
              e2 && e2.type === 'player' && e2.username && e2.username !== bot.username &&
              e2.position && e2.position.distanceTo(bot.entity.position) <= 10)
            if (!allyNear || bot.health < 12) {
              this.fleeFrom(bot, t.e.position, allyNear
                ? `OUTNUMBERED ${pack} at ${Math.round(bot.health)} HP — below the hold floor, withdrawing`
                : `OUTNUMBERED ${pack} — fighting withdrawal, not a duel`)
              return
            }
            if (!this._lastHoldEmit || Date.now() - this._lastHoldEmit > 10000) {
              this._lastHoldEmit = Date.now()
              emitEvent('combat', `outnumbered ${pack} but an ally stands within 10 — HOLDING the line`)
            }
          }
        }
        const d = t.e.position.distanceTo(bot.entity.position)
        if (d > 3.2) {
          const [lo, hi] = s.bowBand
          if (d >= lo && d <= hi) {
            guardDown()
            try { if (await drawAndLoose(t.e)) { await new Promise(r => setTimeout(r, 200)); continue } } catch (e) {}
          }
          if (s.chase) {
            if (laneBlocks('discretionary')) { laneNarrate('chase'); await new Promise(r => setTimeout(r, 500)); continue }
            try { bot.pathfinder.setGoal(new goals.GoalNear(t.e.position.x, t.e.position.y, t.e.position.z, 2)) } catch (e) {}
            await new Promise(r => setTimeout(r, 500))
            continue
          }
          const conf9 = AGGRO_CONFIRMED.get(t.e.id)
          if (conf9 && conf9.ranged) { this.takeCover(bot, t.e.position, label); return }
          guardUp()
          await bot.lookAt(t.e.position.offset(0, 1.2, 0), true)
          await new Promise(r => setTimeout(r, 250))
          continue
        }
        if (s.chase) { try { bot.pathfinder.setGoal(null) } catch (e) {} }
        try {
          if (sword && (!bot.heldItem || bot.heldItem.name !== sword.name)) { await bot.equip(sword, 'hand'); await bot.waitForTicks(13) }
          guardDown()
          await bot.waitForTicks(2)
          await bot.lookAt(t.e.position.offset(0, 1.2, 0), true)
          await bot.waitForTicks(2)
          bot.attack(t.e)
          await new Promise(r => setTimeout(r, 400))
          guardUp()
        } catch (e) {}
        await new Promise(r => setTimeout(r, 250))
      }
    } finally { guardDown() }
    if (!bot.entities[t.e.id]) emitEvent('combat', `${label} is DOWN`)
    if (bot.food <= 14) {
      try {
        const foods = (mcData && mcData.foods) || {}
        const bite = bot.inventory.items().filter(i => foods[i.type] && i.name !== 'golden_apple')
          .sort((a, b) => (foods[b.type].foodPoints || 0) - (foods[a.type].foodPoints || 0))[0]
        if (bite) {
          const prevHeld = bot.heldItem
          await bot.equip(bite, 'hand')
          await bot.consume()
          emitEvent('combat', `refueled on ${bite.name} after the fight — food ${bot.food}/20`)
          if (prevHeld) await bot.equip(prevHeld, 'hand')
        }
      } catch (e) {}
    }
  }
})

reflexes.unshift({
  name: 'lava_watch', on: true, active: false, _coolUntil: 0, _hit: null,
  check (bot) {
    if (Date.now() < this._coolUntil) return false
    try {
      const p = bot.entity.position.floored()
      for (let dx = -2; dx <= 2; dx++) for (let dy = -1; dy <= 2; dy++) for (let dz = -2; dz <= 2; dz++) {
        const b = bot.blockAt(new Vec3(p.x + dx, p.y + dy, p.z + dz))
        if (b && b.name === 'lava') {
          this._hit = { dx, dz, d: Math.abs(dx) + Math.abs(dz), dir: compass(dx, dz) || 'UNDER ME' }
          return true
        }
      }
    } catch (e) {}
    return false
  },
  async act (bot) {
    const h = this._hit
    const posNow = bot.entity.position.floored()
    if (this._lastPos && posNow.equals(this._lastPos) && this._lastD != null && h.d >= this._lastD) {
      this._coolUntil = Date.now() + 30000
      this._lastD = h.d
      return
    }
    this._lastPos = posNow; this._lastD = h.d
    this._coolUntil = Date.now() + 4000
    try {
      safeStop()
      const here = bot.entity.position
      if (h.d === 0) {
        for (const [ax, az] of [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [-1, -1], [1, -1], [-1, 1]]) {
          const feet = bot.blockAt(new Vec3(Math.floor(here.x) + ax, Math.floor(here.y), Math.floor(here.z) + az))
          if (feet && feet.name !== 'lava' && feet.boundingBox === 'empty') {
            bot.pathfinder.setGoal(new goals.GoalNear(here.x + ax, here.y, here.z + az, 0))
            break
          }
        }
      } else {
        bot.pathfinder.setGoal(new goals.GoalNear(here.x - h.dx * 3, here.y, here.z - h.dz * 3, 1))
      }
      emitEvent('lava', `LAVA ${h.dir} ~${h.d} — STOPPED, backing off; route around it deliberately`)
    } catch (e) {}
  }
})

const ORE_ANNOUNCED = new Map()
let ORE_IDS = null
setInterval(() => {
  try {
    if (!ready || !bot.entity || !mcData) return
    if (!ORE_IDS) ORE_IDS = Object.values(mcData.blocksByName)
      .filter(b => /_ore$/.test(b.name) || b.name === 'ancient_debris').map(b => b.id)
    const here = bot.entity.position
    for (const [k, ts] of ORE_ANNOUNCED) {
      const [x, y, z] = k.split(',').map(Number)
      if (Date.now() - ts > 600000 || here.distanceTo(new Vec3(x, y, z)) > 48) ORE_ANNOUNCED.delete(k)
    }
    const fresh = {}
    for (const v of findExposed(ORE_IDS, 12, 12)) {
      const k = `${v.pos.x},${v.pos.y},${v.pos.z}`
      if (ORE_ANNOUNCED.has(k)) continue
      ORE_ANNOUNCED.set(k, Date.now())
      const b = bot.blockAt(v.pos); if (!b) continue
      const dir = compass(v.pos.x - Math.floor(here.x), v.pos.z - Math.floor(here.z)) || 'HERE'
      const g = fresh[b.name] = fresh[b.name] || { n: 0, dir, d: Math.round(v.dist), y: v.pos.y }
      g.n++
    }
    for (const [name, g] of Object.entries(fresh))
      emitEvent('ore', `${name}${g.n > 1 ? ' x' + g.n : ''} in view ${g.dir} ~${g.d} (y${g.y})`)
  } catch (e) {}
}, 4000)

const SEEN_FILE = './seen.json'
bot.once('spawn', () => {
  try {
    const arr = JSON.parse(fs.readFileSync(SEEN_FILE, 'utf8'))
    for (const k of arr) { if (SEEN.size >= SEEN_CAP) break; SEEN.add(k) }
    console.log('[bot] loaded SEEN memory: ' + SEEN.size + ' cells')
  } catch (e) {}
})
let seenDirty = 0
setInterval(() => {
  try { if (SEEN.size !== seenDirty) { fs.writeFileSync(SEEN_FILE, JSON.stringify([...SEEN])); seenDirty = SEEN.size } } catch (e) {}
}, 120000)
bot.on('end', () => { try { fs.writeFileSync(SEEN_FILE, JSON.stringify([...SEEN])) } catch (e) {} })

const PICK_TIER = { wooden_pickaxe: 0, golden_pickaxe: 0, stone_pickaxe: 1, iron_pickaxe: 2, diamond_pickaxe: 3, netherite_pickaxe: 4 }
function neededPickTier(blockName) {
  if (!blockName) return 0
  const n = blockName.replace('deepslate_', '')
  if (/obsidian|ancient_debris|respawn_anchor/.test(n)) return 3
  if (/(gold|diamond|emerald|redstone)_ore/.test(n)) return 2
  if (/(iron|lapis|copper)_ore/.test(n)) return 1
  return 0
}
async function equipPickFor(blockName) {
  const picks = bot.inventory.items().filter(i => PICK_TIER[i.name] !== undefined)
    .sort((a, b) => PICK_TIER[a.name] - PICK_TIER[b.name])
  if (!picks.length) return false
  const need = neededPickTier(blockName)
  const pick = picks.find(p => PICK_TIER[p.name] >= need) || picks[picks.length - 1]
  if (!bot.heldItem || bot.heldItem.name !== pick.name) { try { await bot.equip(pick, 'hand') } catch (e) {} }
  return PICK_TIER[pick.name] >= need
}

function hasLegalMove() {
  try {
    const o = bot.entity.position.floored()
    const at = (x, y, z) => bot.blockAt(new Vec3(x, y, z))
    const open = (x, y, z) => { const b = at(x, y, z); return b && floodPassable(b) }
    const solid = (x, y, z) => { const b = at(x, y, z); return b && b.boundingBox === 'block' }
    const wet = (x, y, z) => { const b = at(x, y, z); return b && b.name.includes('water') }
    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const x = o.x + dx, z = o.z + dz
      if (open(x, o.y, z) && open(x, o.y + 1, z)) {
        if (wet(x, o.y, z)) return true
        for (let dy = 0; dy >= -3; dy--) if (solid(x, o.y + dy - 1, z)) return true
      }
      if (solid(x, o.y, z) && open(x, o.y + 1, z) && open(x, o.y + 2, z) && open(o.x, o.y + 2, o.z)) return true
    }
    return false
  } catch (e) { return true }
}

async function nudgeInto (target, climbing, timeoutMs = 3000) {
  try {
    await bot.lookAt(new Vec3(target.x + 0.5, target.y + 0.5, target.z + 0.5), true)
    bot.setControlState('forward', true)
    if (climbing) bot.setControlState('jump', true)
    const t0 = Date.now()
    while (Date.now() - t0 < timeoutMs) {
      await new Promise(r => setTimeout(r, 60))
      const p = bot.entity.position.floored()
      const yOk = climbing ? p.y >= target.y : p.y <= target.y
      if (p.x === target.x && p.z === target.z && yOk) break
    }
  } finally { bot.setControlState('forward', false); bot.setControlState('jump', false) }
  await new Promise(r => setTimeout(r, 250))
  const p = bot.entity.position.floored()
  return (p.x === target.x && p.z === target.z && Math.abs(p.y - target.y) <= 1)
}

async function doorwayCommit () {
  const me = bot.entity.position.floored()
  const ids = Object.values(mcData.blocksByName)
    .filter(b => /(_door|_fence_gate)$/.test(b.name) && b.name !== 'iron_door').map(b => b.id)
  const found = bot.findBlocks({ matching: ids, maxDistance: 4, count: 8 })
    .map(p => bot.blockAt(p)).filter(Boolean)
    .filter(b => { const h = (b.getProperties() || {}).half; return h !== 'upper' })
    .sort((a, b) => a.position.distanceTo(me) - b.position.distanceTo(me))[0]
  if (!found) return false
  const D = found.position
  const ddx = D.x + 0.5 - (me.x + 0.5), ddz = D.z + 0.5 - (me.z + 0.5)
  const xT = Math.abs(ddx) >= Math.abs(ddz)
  const sx = xT ? (ddx >= 0 ? 1 : -1) : 0, sz = xT ? 0 : (ddz >= 0 ? 1 : -1)
  const nearC = D.offset(-sx, 0, -sz), farC = D.offset(sx, 0, sz)
  console.log(`[doorway] commit via ${found.name} at ${D} axis=${xT ? 'x' : 'z'} near=${nearC} far=${farC}`)
  if (!(me.x === nearC.x && me.z === nearC.z)) {
    try { await bot.pathfinder.goto(new goals.GoalBlock(nearC.x, nearC.y, nearC.z)) }
    catch (e) { const p = bot.entity.position.floored(); if (p.x !== nearC.x || p.z !== nearC.z) { console.log('[doorway] could not square up: ' + (e.message || '').slice(0, 50)); return false } }
  }
  const fresh = bot.blockAt(D)
  let blocked
  try {
    const shapes = (fresh && fresh.shapes) || []
    blocked = shapes.some(s => { const lo = xT ? s[2] : s[0], hi = xT ? s[5] : s[3]; return lo < 0.78 && hi > 0.22 })
    if (!shapes.length) blocked = !((fresh.getProperties() || {}).open)
  } catch (e) { blocked = !((fresh.getProperties() || {}).open) }
  console.log(`[doorway] panel blocked=${blocked} shapes=${JSON.stringify(fresh && fresh.shapes)}`)
  if (blocked) { try { await bot.activateBlock(fresh) } catch (e) {} ; await bot.waitForTicks(3) }
  if (!await nudgeInto(D, false)) { console.log('[doorway] stuck entering the threshold') ; return false }
  if (!await nudgeInto(farC, false)) { console.log('[doorway] crossed the door cell but not beyond') ; return false }
  console.log('[doorway] through clean')
  return true
}

function snapFloor (wp) {
  const fx = Math.floor(wp.x), fz = Math.floor(wp.z), fy = Math.floor(wp.y)
  for (let dy = 2; dy >= -4; dy--) {
    const b = bot.blockAt(new Vec3(fx, fy + dy, fz))
    if (b && b.boundingBox === 'block') return new Vec3(fx, fy + dy + 1, fz)
  }
  return new Vec3(fx, fy, fz)
}

async function stagedGoto (dest, range = 2, { stallMs = 4500, segLen = 18, maxSegs = 16 } = {}) {
  const moving = () => { try { return bot.pathfinder.isMoving() } catch (e) { return false } }
  const guarded = async (gx, gy, gz, grange) => {
    let stalled = false
    let last = bot.entity.position.clone(); let lastT = Date.now()
    const watch = setInterval(() => {
      const p = bot.entity.position
      if (p.distanceTo(last) >= 1.0) { last = p.clone(); lastT = Date.now() }
      else if (Date.now() - lastT > stallMs && moving()) { stalled = true; try { bot.pathfinder.stop() } catch (e) {} }
    }, 400)
    try { await bot.pathfinder.goto(new goals.GoalNear(gx, gy, gz, grange)); return { done: true } }
    catch (e) {
      if (stalled) return { stalled: true }
      return { timeout: /took too? long|timeout|timed out/i.test(e.message || ''), stopped: /stopped before/i.test(e.message || ''), reason: (e.message || '').slice(0, 60) }
    } finally { clearInterval(watch) }
  }

  const near = () => bot.entity.position.distanceTo(dest) <= range + 1.5
  const stallBail = () => ({ arrived: false, reason: `stalled — no progress for ${stallMs / 1000}s`, hint: 'goal is likely unreachable without digging; decide if it is worth a /dig_stair or /dig_tunnel, or pick a reachable point' })

  if (!hasLegalMove()) return { arrived: false, reason: 'no legal walker move exists from where I stand — boxed in (did I dig around my own feet?)', hint: 'dig out deliberately (/dig_stair toward open space); the pathfinder cannot help from here' }

  const pre = airPrecheck(dest, range)
  if (pre.verdict === 'sealed') return { arrived: false, reason: 'goal is sealed inside solid rock (no open cell within range of it)', hint: 'pick an open cell, or carve to it deliberately — /dig_stair or /dig_tunnel, your call' }
  if (pre.verdict === 'walled') return { arrived: false, reason: `walled off — no air path connects here to the goal (checked ${pre.cells} cells in ${pre.ms}ms)`, hint: 'reachable only by digging; decide if a /dig_stair or /dig_tunnel is worth it, or pick an open point' }
  const noPathHint = (reason) => /no path/i.test(reason || '') ? 'the goal is walled off for a walker (canDig=false) — reachable only by digging; decide if a /dig_stair or /dig_tunnel is worth it, or pick an open point' : undefined

  let r = await guarded(dest.x, dest.y, dest.z, range)
  if (r.done && !near()) { safeStop(); await new Promise(rz => setTimeout(rz, 150)); r = await guarded(dest.x, dest.y, dest.z, range) }
  if (r.done && near()) return { arrived: true, method: 'direct' }
  if (near()) return { arrived: true, method: 'partial' }
  if (r.stalled) {
    await new Promise(rz => setTimeout(rz, 700))
    let crossed = false
    try { crossed = await doorwayCommit() } catch (e) { console.log('[doorway] commit failed: ' + e.message) }
    r = await guarded(dest.x, dest.y, dest.z, range)
    if (r.done && near()) return { arrived: true, method: crossed ? 'doorway-commit' : 'retry-after-stall' }
    if (near()) return { arrived: true, method: 'partial' }
    if (r.stalled) return stallBail()
  }
  if (r.stopped) {
    await new Promise(rz => setTimeout(rz, 350))
    r = await guarded(dest.x, dest.y, dest.z, range)
    if (r.done && near()) return { arrived: true, method: 'retry-after-stop' }
    if (r.stalled) return stallBail()
    if (r.stopped) return { arrived: false, reason: 'something external keeps stopping the pathfinder (often a just-finished /collect or a running job)', hint: 'check /jobs, wait a beat, try again' }
  }
  if (r.done && !near()) return { arrived: false, reason: 'pathfinder said done but the bot did not move (stale goal state)', hint: 'just call /goto again — the stale latch clears after one attempt' }
  if (!r.timeout) return { arrived: false, reason: r.reason || 'no path', hint: noPathHint(r.reason) }

  for (let i = 0; i < maxSegs; i++) {
    const cur = bot.entity.position
    const remaining = cur.distanceTo(dest)
    if (remaining <= range + 1) return { arrived: true, method: 'staged' }
    const t = Math.min(1, segLen / remaining)
    const wp = snapFloor(new Vec3(cur.x + (dest.x - cur.x) * t, cur.y + (dest.y - cur.y) * t, cur.z + (dest.z - cur.z) * t))
    const before = cur.clone()
    const sr = await guarded(wp.x, wp.y, wp.z, 2)
    if (sr.stalled) return { arrived: false, reason: `stalled mid-route (~${Math.round(remaining)} blocks out)`, hint: 'the way is blocked / needs digging — your call whether to carve it' }
    if (bot.entity.position.distanceTo(before) < 1) return { arrived: false, reason: 'a staged hop made no progress — route blocked', hint: 'manual nav or a deliberate dig needed here' }
  }
  return { arrived: false, reason: 'used the whole segment budget without arriving', hint: 'try again to continue, or shorten the goal' }
}

// ---- HTTP control layer ----
const app = express()
const debrief = (v) => {
  if (Array.isArray(v)) return v.map(debrief)
  if (v && typeof v === 'object') {
    const out = {}
    for (const [k, val] of Object.entries(v)) {
      if (val === null || val === undefined) continue
      out[k] = debrief(val)
    }
    return out
  }
  return v
}
const ok = (res, data) => {
  const body = { ok: true, ...data }
  res.json(res.req && res.req.query && res.req.query.brief ? debrief(body) : body)
}
const err = (res, e) => res.json({ ok: false, error: e.message || String(e) })

let lastTickSnap = null
app.get('/tick', (req, res) => {
  try {
    if (!ready) return err(res, new Error('not ready'))
    const chatSince = parseInt(req.query.chat || '0', 10)
    const evSince = parseInt(req.query.ev || '0', 10)
    const e = bot.entity
    const w = waterState(bot)
    const fill = airFlood({ radius: 28, cap: 15000 })
    const threats = []
    for (const en of Object.values(bot.entities)) {
      if (!en || en === bot.entity || !en.position) continue
      const nm = String(en.name || '').toLowerCase()
      if (!HOSTILE_NAMES.has(nm)) continue
      const d = en.position.distanceTo(e.position)
      if (d > 48) continue
      if (!entityPerceptible(en, fill)) continue
      threats.push({ name: nm, dir: compass(en.position.x - e.position.x, en.position.z - e.position.z), dist: +d.toFixed(1) })
    }
    threats.sort((a, b) => a.dist - b.dist)
    const full = {
      pos: round(e.position),
      hp: bot.health, food: bot.food, xp: bot.experience.level,
      held: bot.heldItem ? bot.heldItem.name : null,
      ...(w && (w.inWater || w.submerged || w.current || w.buried)
        ? { water: { inWater: w.inWater, submerged: w.submerged, current: w.current, buried: w.buried, oxygen: bot.oxygenLevel } } : {}),
      threats,
      chat: { cursor: chatSeq, messages: chatLog.filter(m => m.id > chatSince) },
      events: { cursor: eventSeq, list: eventLog.filter(x => x.id > evSince) },
      jobs: jobs.list()
    }
    if (req.query.delta === '1' && lastTickSnap) {
      const s = lastTickSnap
      if (full.pos && s.pos && Math.abs(full.pos.x - s.pos.x) + Math.abs(full.pos.y - s.pos.y) + Math.abs(full.pos.z - s.pos.z) < 1) delete full.pos
      if (full.hp === s.hp) delete full.hp
      if (full.food === s.food) delete full.food
      if (full.xp === s.xp) delete full.xp
      if (full.held === s.held) delete full.held
      if (!full.jobs.length && !s.jobsLen) delete full.jobs
    }
    lastTickSnap = { pos: round(e.position), hp: bot.health, food: bot.food, xp: bot.experience.level, held: bot.heldItem ? bot.heldItem.name : null, jobsLen: (full.jobs || []).length }
    ok(res, full)
  } catch (e) { err(res, e) }
})

app.get('/state', (req, res) => {
  if (!ready) return err(res, new Error('bot not spawned yet'))
  const e = bot.entity
  ok(res, {
    pos: round(e.position),
    yaw: +(bot.entity.yaw).toFixed(2), pitch: +(bot.entity.pitch).toFixed(2),
    health: bot.health, food: bot.food, oxygen: bot.oxygenLevel,
    xpLevel: bot.experience.level,
    ...(() => { const w = waterState(bot); return w ? { inWater: w.inWater, submerged: w.submerged, inCurrent: w.current, buried: w.buried } : {} })(),
    onGround: e.onGround, dimension: bot.game.dimension, gameMode: bot.game.gameMode,
    timeOfDay: bot.time.timeOfDay,
    held: heldInfo(),
    lookingAt: (() => { const b = bot.blockAtCursor(5); return b ? { name: b.name, pos: round(b.position) } : null })()
  })
})

app.get('/inventory', (req, res) => {
  if (!ready) return err(res, new Error('not ready'))
  const dur = (i) => (i.maxDurability > 0)
    ? { durability: i.maxDurability - (i.durabilityUsed || 0), maxDurability: i.maxDurability } : {}
  const items = bot.inventory.items().map(i => ({ name: i.name, count: i.count, slot: i.slot, ...dur(i) }))
  const armorNames = ['head', 'torso', 'legs', 'feet']
  const worn = [5, 6, 7, 8].map((s, idx) => {
    const it = bot.inventory.slots[s]
    return it ? { slot: armorNames[idx], name: it.name, ...dur(it) } : null
  }).filter(Boolean)
  const off = bot.inventory.slots[45]
  if (off) worn.push({ slot: 'offhand', name: off.name, ...dur(off) })
  ok(res, { items, worn, emptySlots: bot.inventory.emptySlotCount() })
})

app.get('/toss', async (req, res) => {
  try {
    if (!ready) return err(res, new Error('not ready'))
    const name = req.query.name
    if (!name) return err(res, new Error('name required'))
    const toward = req.query.to
    if (toward && bot.players[toward] && bot.players[toward].entity) {
      try { await bot.lookAt(bot.players[toward].entity.position.offset(0, 0.4, 0), true) } catch (e) {}
    }
    const item = bot.inventory.items().find(i => i.name === name || i.name.includes(name))
    if (!item) return err(res, new Error(`no ${name} in inventory`))
    const n = req.query.count != null ? Math.min(parseInt(req.query.count, 10), item.count) : item.count
    await bot.toss(item.type, null, n)
    ok(res, { tossed: item.name, count: n, toward: toward || null })
  } catch (e) { err(res, e) }
})

app.get('/find', (req, res) => {
  try {
    if (!ready) return err(res, new Error('not ready'))
    const name = req.query.name
    const count = parseInt(req.query.count || '5', 10)
    const radius = parseInt(req.query.radius || '64', 10)
    const ids = resolveBlockIds(name)
    if (!ids.length) return err(res, new Error(`unknown block: ${name}`))
    const here = bot.entity.position
    if (req.query.xray === '1') {
      const positions = bot.findBlocks({ matching: ids, maxDistance: radius, count })
      const results = positions.map(p => ({ pos: { x: p.x, y: p.y, z: p.z }, name: bot.blockAt(p)?.name, dist: +here.distanceTo(p).toFixed(1) })).sort((a, b) => a.dist - b.dist)
      return ok(res, { count: results.length, blocks: results, xray: true })
    }
    if (req.query.sense === '1') {
      const senseR = parseInt(req.query.radius || '25', 10)
      const exp = findExposed(ids, senseR, count).sort((a, b) => a.dist - b.dist)
      const results = exp.map(v => ({ pos: { x: v.pos.x, y: v.pos.y, z: v.pos.z }, name: bot.blockAt(v.pos)?.name, dist: +v.dist.toFixed(1), inSight: v.inSight }))
      return ok(res, { count: results.length, blocks: results, sensed: true })
    }
    const vis = findVisible(ids, radius, count)
    const results = vis.map(v => ({ pos: { x: v.pos.x, y: v.pos.y, z: v.pos.z }, name: bot.blockAt(v.pos)?.name, dist: +v.dist.toFixed(1) }))
    ok(res, { count: results.length, blocks: results, visibleOnly: true })
  } catch (e) { err(res, e) }
})

function losClear(from, to) {
  try {
    const d = to.minus(from); const len = d.norm()
    if (len > 160) return false
    const steps = Math.max(1, Math.ceil(len * 2))
    const step = d.scaled(1 / steps)
    let p = from
    for (let i = 1; i < steps; i++) {
      p = p.plus(step)
      const b = bot.blockAt(p.floored())
      if (!b) return false
      if (b.boundingBox === 'block') return false
    }
    return true
  } catch (e) { return false }
}
function entityPerceptible(en, fill) {
  try {
    const p = en.position.floored()
    if (touchesFill(p, fill) || fill.cells.has(ck(p.x, p.y, p.z)) || fill.cells.has(ck(p.x, p.y + 1, p.z))) return true
    const skyAbove = (v) => {
      for (let y = v.y + 1; y <= Math.min(v.y + 48, 320); y++) {
        const b = bot.blockAt(new Vec3(v.x, y, v.z))
        if (b && b.boundingBox === 'block') return false
        if (!b) break
      }
      return true
    }
    const me = bot.entity.position.floored()
    if (skyAbove(me) && skyAbove(p)) return true
    return losClear(bot.entity.position.offset(0, 1.62, 0), en.position.offset(0, 1.0, 0))
  } catch (e) { return true }
}

const playerCrumbs = {}
setInterval(() => {
  try {
    for (const [name, pl] of Object.entries(bot.players || {})) {
      if (pl && pl.entity && pl.entity.position && name !== bot.username) {
        const prev = playerCrumbs[name]
        playerCrumbs[name] = { pos: pl.entity.position.clone(), t: Date.now(), prev: prev ? { pos: prev.pos, t: prev.t } : null }
      }
    }
  } catch (e) {}
}, 5000)

app.get('/pathdebug', (req, res) => {
  try {
    const secs = Math.min(120, parseInt(req.query.secs || '30', 10))
    const handlers = {
      path_update: (r) => console.log(`[pathdebug] update: status=${r && r.status} pathLen=${r && r.path && r.path.length} cost=${r && r.cost}`),
      path_reset: (reason) => console.log(`[pathdebug] RESET: ${reason}`),
      goal_updated: (goal, dynamic) => console.log(`[pathdebug] goal set (dynamic=${!!dynamic})`),
      goal_reached: () => console.log('[pathdebug] goal REACHED')
    }
    for (const [ev, fn] of Object.entries(handlers)) bot.on(ev, fn)
    setTimeout(() => { try { for (const [ev, fn] of Object.entries(handlers)) bot.removeListener(ev, fn) } catch (e) {} }, secs * 1000)
    ok(res, { tapping: secs })
  } catch (e) { err(res, e) }
})

app.get('/useon', async (req, res) => {
  try {
    if (!ready) return err(res, new Error('not ready'))
    const ename = req.query.name
    const iname = req.query.item
    const it = bot.inventory.items().find(i => i.name === iname)
    if (!it) return err(res, new Error(`no ${iname} in inventory`))
    const here = bot.entity.position
    const target = Object.values(bot.entities)
      .filter(en => en !== bot.entity && en.position && (en.name === ename || en.displayName === ename) && en.position.distanceTo(here) <= 16)
      .sort((a, b) => a.position.distanceTo(here) - b.position.distanceTo(here))[0]
    if (!target) return err(res, new Error(`no ${ename} within 16`))
    if (target.position.distanceTo(here) > 3) {
      await bot.pathfinder.goto(new goals.GoalNear(target.position.x, target.position.y, target.position.z, 2))
    }
    await bot.equip(it, 'hand')
    await bot.lookAt(target.position.offset(0, 0.6, 0), true)
    await bot.waitForTicks(2)
    await bot.useOn(target)
    ok(res, { used: iname, on: ename, at: round(target.position) })
  } catch (e) { err(res, e) }
})

app.get('/strike', async (req, res) => {
  try {
    if (!ready) return err(res, new Error('not ready'))
    const ename = req.query.name
    if (!ename) return err(res, new Error('need name='))
    const iname = req.query.item || 'iron_sword'
    const it = bot.inventory.items().find(i => i.name === iname)
    if (!it) return err(res, new Error(`no ${iname} in inventory — refusing to punch with bare hands/wrong tool`))
    const here = bot.entity.position
    const target = Object.values(bot.entities)
      .filter(en => en !== bot.entity && en.position && (en.name === ename || en.displayName === ename) && en.position.distanceTo(here) <= 16)
      .sort((a, b) => a.position.distanceTo(here) - b.position.distanceTo(here))[0]
    if (!target) return err(res, new Error(`no ${ename} within 16`))
    if (target.type === 'player' || (bot.players && Object.values(bot.players).some(p => p.entity === target))) {
      return err(res, new Error('refusing: never strike players (friendly-fire tests wait for damage attribution)'))
    }
    if (/creeper/.test(String(target.name))) {
      return err(res, new Error('refusing: never melee a creeper — flee is the law'))
    }
    claimLane('strike', 20000)
    const max = Math.min(5, Math.max(1, parseInt(req.query.max || '1', 10)))
    let struckAt = null, dead = false, swings = 0
    for (let i = 0; i < max && !dead; i++) {
      const p0 = bot.entity.position
      const tgt = i === 0 ? target : Object.values(bot.entities)
        .filter(en => en !== bot.entity && en.position && (en.name === ename || en.displayName === ename) && en.position.distanceTo(p0) <= 16)
        .sort((a, b) => a.position.distanceTo(p0) - b.position.distanceTo(p0))[0]
      if (!tgt) break
      if (tgt.position.distanceTo(p0) > 3) {
        await bot.pathfinder.goto(new goals.GoalNear(tgt.position.x, tgt.position.y, tgt.position.z, 2))
      }
      const alreadyHeld = bot.heldItem && bot.heldItem.name === iname
      await bot.equip(it, 'hand')
      if (!alreadyHeld) await bot.waitForTicks(13)
      else if (i > 0) await bot.waitForTicks(11)
      await bot.lookAt(tgt.position.offset(0, 0.6, 0), true)
      await bot.waitForTicks(2)
      struckAt = tgt.position.clone()
      bot.attack(tgt)
      swings++
      for (let w = 0; w < 15 && !dead; w++) {
        await new Promise(r => setTimeout(r, 100))
        dead = !bot.entities[tgt.id] || (tgt.health !== undefined && tgt.health <= 0)
      }
    }
    if (dead && struckAt) {
      try { await bot.pathfinder.goto(new goals.GoalNear(struckAt.x, struckAt.y, struckAt.z, 1)) } catch (e) {}
    }
    ok(res, { struck: ename, with: iname, swings, at: struckAt ? round(struckAt) : null, killed: dead, note: dead ? 'walked to drops' : swings ? 'still standing — swing again deliberately' : 'target left reach' })
  } catch (e) { err(res, e) } finally { releaseLane() }
})

app.get('/shoot', async (req, res) => {
  try {
    if (!ready) return err(res, new Error('not ready'))
    const ename = req.query.name
    if (!ename) return err(res, new Error('need name='))
    const max = Math.min(8, Math.max(1, parseInt(req.query.max || '1', 10)))
    const shots = []
    let outcome = 'max'
    for (let i = 0; i < max; i++) {
      if (!bot.inventory.items().find(x => x.name === 'bow')) { outcome = 'no-bow'; break }
      if (!bot.inventory.items().some(x => x.name === 'arrow')) { outcome = 'no-arrows'; break }
      const here = bot.entity.position
      const target = Object.values(bot.entities)
        .filter(en => en !== bot.entity && en.position && (en.name === ename || en.displayName === ename) && en.position.distanceTo(here) <= 25)
        .sort((a, b) => a.position.distanceTo(here) - b.position.distanceTo(here))[0]
      if (!target) { outcome = shots.length ? 'no-target' : null; if (!shots.length) return err(res, new Error(`no ${ename} within 25`)); break }
      if (target.type === 'player' || (bot.players && Object.values(bot.players).some(p => p.entity === target))) {
        return err(res, new Error('refusing: never shoot players'))
      }
      const dist = target.position.distanceTo(here)
      await drawAndLoose(target)
      let dead = false
      for (let w = 0; w < 20 && !dead; w++) {
        await new Promise(r => setTimeout(r, 100))
        dead = !bot.entities[target.id] || (target.health !== undefined && target.health <= 0)
      }
      shots.push({ dist: +dist.toFixed(1), killed: dead })
      if (dead) { outcome = 'dead'; break }
      const prev = shots[shots.length - 2]
      if (prev && Math.abs(prev.dist - dist) < 0.6) { outcome = 'no-progress'; break }
    }
    const last = shots[shots.length - 1] || {}
    ok(res, {
      shot: ename, shotsFired: shots.length, shots, outcome,
      dist: last.dist, killed: !!last.killed,
      note: outcome === 'dead' ? 'down'
        : outcome === 'no-progress' ? 'range never changed — something between us; reposition, do not loose again'
        : outcome === 'no-arrows' ? 'quiver empty'
        : 'still up — check where the arrow went (/gaze) and loose again'
    })
  } catch (e) { err(res, e) }
})

app.get('/where', (req, res) => {
  try {
    if (!ready) return err(res, new Error('not ready'))
    const name = req.query.name || process.env.MC_OWNER
    if (!name) return err(res, new Error('need name= (or set MC_OWNER in the environment for a default)'))
    const me = bot.entity.position
    const live = bot.players && bot.players[name] && bot.players[name].entity && bot.players[name].entity.position
    const fmt = (p) => ({ x: Math.round(p.x), y: Math.round(p.y), z: Math.round(p.z) })
    const bearing = (p) => compass(p.x - me.x, p.z - me.z)
    if (live) {
      return ok(res, { name, live: true, pos: fmt(live), dist: +live.distanceTo(me).toFixed(0), bearing: bearing(live) })
    }
    const c = playerCrumbs[name]
    if (!c) return ok(res, { name, live: false, note: 'never seen this session' })
    let heading = null
    if (c.prev && c.pos.distanceTo(c.prev.pos) > 1) heading = compass(c.pos.x - c.prev.pos.x, c.pos.z - c.prev.pos.z)
    ok(res, { name, live: false, lastSeen: fmt(c.pos), agoSec: Math.round((Date.now() - c.t) / 1000), dist: +c.pos.distanceTo(me).toFixed(0), bearing: bearing(c.pos), heading })
  } catch (e) { err(res, e) }
})

app.get('/entities', (req, res) => {
  try {
    if (!ready) return err(res, new Error('not ready'))
    const radius = parseInt(req.query.radius || '24', 10)
    const here = bot.entity.position
    const fill = req.query.all === '1' ? null : airFlood({ radius: Math.min(radius + 4, 34), cap: 15000 })
    const list = Object.values(bot.entities)
      .filter(en => en !== bot.entity && en.position && en.position.distanceTo(here) <= radius)
      .filter(en => !fill || entityPerceptible(en, fill))
      .map(en => ({
        type: en.type, name: en.name || en.username || en.displayName,
        pos: round(en.position), dist: +en.position.distanceTo(here).toFixed(1)
      }))
      .sort((a, b) => a.dist - b.dist).slice(0, 30)
    ok(res, { count: list.length, entities: list })
  } catch (e) { err(res, e) }
})

app.get('/goto', async (req, res) => {
  try {
    const x = parseFloat(req.query.x), y = parseFloat(req.query.y), z = parseFloat(req.query.z)
    if (![x, y, z].every(Number.isFinite)) return err(res, new Error('x, y, z required'))
    const range = parseInt(req.query.range || '1', 10)
    claimLane('goto', 60000)
    const r = await stagedGoto(new Vec3(x, y, z), range)
    if (!r.arrived) { safeStop(); try { bot.clearControlStates() } catch (e) {} }
    ok(res, { arrived: r.arrived, method: r.method || null, reason: r.reason || null, hint: r.hint || null, pos: round(bot.entity.position) })
  } catch (e) { err(res, e) } finally { releaseLane() }
})

app.get('/come', async (req, res) => {
  try {
    if (!ready) return err(res, new Error('not ready'))
    const range = parseInt(req.query.range || '2', 10)
    const who = req.query.name && bot.players && bot.players[req.query.name]
    claimLane('come', 60000)
    if (who || playerCrumbs[req.query.name]) {
      const target = (who && who.entity && who.entity.position) || (playerCrumbs[req.query.name] && playerCrumbs[req.query.name].pos)
      if (!target) return err(res, new Error(`${req.query.name} is online but never seen — no position to walk to`))
      await bot.pathfinder.goto(new goals.GoalNear(target.x, target.y, target.z, range))
      return ok(res, { reached: round(target), pos: round(bot.entity.position), player: req.query.name })
    }
    const ids = resolveBlockIds(req.query.name)
    const b = nearestVisible(ids, parseInt(req.query.radius || '64', 10))
    if (!b) return err(res, new Error(`no visible ${req.query.name} found`))
    await bot.pathfinder.goto(new goals.GoalNear(b.position.x, b.position.y, b.position.z, range))
    ok(res, { reached: round(b.position), pos: round(bot.entity.position) })
  } catch (e) { err(res, e) } finally { releaseLane() }
})

app.get('/mine', async (req, res) => {
  try {
    const name = req.query.name
    const count = parseInt(req.query.count || '1', 10)
    const radius = parseInt(req.query.radius || '64', 10)
    const ids = resolveBlockIds(name)
    if (!ids.length) return err(res, new Error(`unknown block: ${name}`))
    let mined = 0
    for (let i = 0; i < count; i++) {
      const b = nearestVisible(ids, radius)
      if (!b) break
      await collectSafely(b)
      mined++
    }
    const have = bot.inventory.items().filter(it => it.name.includes(name) || name.includes(it.name))
      .reduce((s, it) => s + it.count, 0)
    ok(res, { mined, requested: count, inventoryMatching: have })
  } catch (e) { err(res, e) }
})

app.get('/collect', async (req, res) => {
  try {
    const radius = parseInt(req.query.radius || '16', 10)
    const here = bot.entity.position
    const drops = Object.values(bot.entities).filter(e => e.name === 'item' && e.position.distanceTo(here) <= radius)
    let got = 0
    for (const d of drops) {
      try { await bot.pathfinder.goto(new goals.GoalNear(d.position.x, d.position.y, d.position.z, 1)); got++ } catch {}
    }
    ok(res, { walkedTo: got })
  } catch (e) { err(res, e) }
})

app.get('/craft', async (req, res) => {
  try {
    const item = resolveItem(req.query.item)
    if (!item) return err(res, new Error(`unknown item: ${req.query.item}`))
    const count = Math.max(1, parseInt(req.query.count || '1', 10))

    const needsTable = !bot.recipesFor(item.id, null, 1, null).length && !!bot.recipesFor(item.id, null, 1, true).length
    const canUseTable = !!bot.recipesFor(item.id, null, 1, true).length
    const tableAvailable = !!bot.findBlock({ matching: resolveBlockIds('crafting_table'), maxDistance: 16 }) ||
                           !!bot.inventory.items().find(i => i.name === 'crafting_table')
    const useTable = needsTable || (canUseTable && tableAvailable)
    let placedTable = null
    if (useTable) {
      const near = bot.findBlock({ matching: resolveBlockIds('crafting_table'), maxDistance: 16 })
      if (near) {
        try { await bot.pathfinder.goto(new goals.GoalNear(near.position.x, near.position.y, near.position.z, 3)) } catch (e) {}
      } else {
        const tableItem = bot.inventory.items().find(i => i.name === 'crafting_table')
        if (tableItem) {
          const base = bot.entity.position.floored()
          for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
            const sb = bot.blockAt(base.offset(dx, 0, dz)), bb = bot.blockAt(base.offset(dx, -1, dz))
            if (sb && sb.name === 'air' && bb && bb.boundingBox === 'block') {
              await bot.equip(tableItem, 'hand')
              await bot.lookAt(base.offset(dx, 0, dz).offset(0.5, 0.5, 0.5), true)
              await bot.placeBlock(bb, new Vec3(0, 1, 0))
              placedTable = base.offset(dx, 0, dz)
              break
            }
          }
        }
      }
    }

    let made = 0, lastErr = null
    while (made < count) {
      const t = useTable ? bot.findBlock({ matching: resolveBlockIds('crafting_table'), maxDistance: 4 }) : null
      const recipes = bot.recipesFor(item.id, null, 1, t)
      if (!recipes.length) { lastErr = `out of materials/recipe after ${made}${useTable ? ` (table nearby: ${!!t})` : ''}`; break }
      const perCraft = (recipes[0].result && recipes[0].result.count) || 1
      try { await bot.craft(recipes[0], 1, t || undefined); made += perCraft }
      catch (e) { lastErr = e.message; break }
    }

    let reclaimedTable = false
    if (placedTable) {
      try { const tb = bot.blockAt(placedTable); if (tb && tb.name === 'crafting_table') { await collectSafely(tb); reclaimedTable = true } } catch (e) {}
    }

    const nowHave = bot.inventory.items().filter(it => it.name === item.name).reduce((s, it) => s + it.count, 0)
    if (made === 0) return err(res, new Error(lastErr || 'craft failed'))
    ok(res, { crafted: item.name, requested: count, made, usedTable: useTable, placedTable: !!placedTable, reclaimedTable, nowHave, note: lastErr || undefined })
  } catch (e) { err(res, e) }
})

app.get('/place', async (req, res) => {
  try {
    const name = req.query.name
    const it = bot.inventory.items().find(i => i.name === name)
    if (!it) return err(res, new Error(`no ${name} in inventory`))
    await bot.equip(it, 'hand')
    const base = bot.entity.position.floored()
    const dirs = [[1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1]]
    let placed = null
    for (const [dx, , dz] of dirs) {
      const spot = base.offset(dx, 0, dz)
      const below = base.offset(dx, -1, dz)
      const spotBlock = bot.blockAt(spot)
      const belowBlock = bot.blockAt(below)
      if (spotBlock && (spotBlock.name === 'air' || isSoftCover(spotBlock)) && belowBlock && belowBlock.boundingBox === 'block' && !isSoftCover(belowBlock)) {
        await clearSoftCover(spot)
        await bot.lookAt(spot.offset(0.5, 0.5, 0.5), true)
        await bot.placeBlock(belowBlock, new Vec3(0, 1, 0))
        placed = below
        break
      }
    }
    if (!placed) return err(res, new Error('no valid adjacent ground spot (need air-over-solid beside me) — for an exact cell use /placeitem?name=&x=&y=&z= instead'))
    ok(res, { placed: name, on: round(placed) })
  } catch (e) { err(res, e) }
})

app.get('/equip', async (req, res) => {
  try {
    const it = bot.inventory.items().find(i => i.name === req.query.name)
    if (!it) return err(res, new Error(`no ${req.query.name}`))
    await bot.equip(it, req.query.dest || 'hand')
    ok(res, { equipped: req.query.name })
  } catch (e) { err(res, e) }
})

app.get('/eat', async (req, res) => {
  try {
    const want = req.query.food || req.query.name
    const items = bot.inventory.items()
    const foods = (mcData && mcData.foods) || {}
    let food = null
    if (want) food = items.find(i => i.name === want) || items.find(i => i.name.includes(want))
    if (!food) {
      food = items.filter(i => foods[i.type])
        .sort((a, b) => (foods[b.type].foodPoints || 0) - (foods[a.type].foodPoints || 0))[0]
    }
    if (!food) return err(res, new Error('no food in inventory'))
    const prevHeld = bot.heldItem
    const before = bot.food
    await bot.equip(food, 'hand')
    try {
      await bot.consume()
    } catch (e) {
      if (/full/i.test(e.message) && /golden_apple|chorus_fruit/.test(food.name)) {
        bot.activateItem()
        await new Promise(r => setTimeout(r, 2100))
        try { bot.deactivateItem() } catch (e2) {}
      } else throw e
    }
    try { if (prevHeld && prevHeld.type !== food.type) await bot.equip(prevHeld, 'hand') } catch (e) {}
    ok(res, { ate: food.name, foodBefore: before, foodNow: bot.food })
  } catch (e) { err(res, e) }
})

app.get('/lookat', async (req, res) => {
  try {
    await bot.lookAt(new Vec3(parseFloat(req.query.x), parseFloat(req.query.y), parseFloat(req.query.z)), true)
    ok(res, { yaw: +bot.entity.yaw.toFixed(2), pitch: +bot.entity.pitch.toFixed(2) })
  } catch (e) { err(res, e) }
})

app.get('/chat', async (req, res) => {
  if (req.query.msg === undefined && req.query.lines === undefined) {
    return ok(res, {
      cursor: chatSeq,
      recent: chatLog.slice(-20),
      hint: 'poll /chatlog?since=<cursor> for only-new messages; /chat?msg=... to speak; ?lines=a|b|c for a paced multi-line'
    })
  }
  if (req.query.lines !== undefined) {
    const lines = String(req.query.lines).split('|').map(s => s.trim()).filter(Boolean).slice(0, 5)
    if (!lines.length) return err(res, new Error('lines= given but empty'))
    for (let i = 0; i < lines.length; i++) {
      if (i > 0) await new Promise(r => setTimeout(r, 2500))
      bot.chat(lines[i])
    }
    return ok(res, { said: lines.length, lines })
  }
  bot.chat(req.query.msg || ''); ok(res, { said: req.query.msg })
})
app.get('/chatlog', (req, res) => {
  const since = parseInt(req.query.since || '0', 10)
  ok(res, { cursor: chatSeq, messages: chatLog.filter(m => m.id > since) })
})
app.get('/stream', (req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' })
  res.write(': connected — every chat + event pushes here; keepalive every 15s\n\n')
  sseClients.add(res)
  req.on('close', () => sseClients.delete(res))
})
app.get('/stop', (req, res) => { try { stopFollow() } catch {} ; safeStop(); try { bot.clearControlStates() } catch {} ; releaseLane(); const jobsCancelled = jobs.stopAll(); ok(res, { stopped: true, jobsCancelled }) })

app.get('/batch', async (req, res) => {
  try {
    if (!ready) return err(res, new Error('not ready'))
    const raw = String(req.query.do || '')
    if (!raw) return err(res, new Error('do= required: pipe-separated, URI-encoded /verb?query steps'))
    const steps = raw.split('|').map(s => decodeURIComponent(s.trim())).filter(Boolean)
    if (steps.length > 5) return err(res, new Error(`${steps.length} steps — the cap is 5, by design (the pilot stays in the loop)`))
    const results = []
    for (const step of steps) {
      if (!step.startsWith('/')) { results.push({ step, ok: false, error: 'steps start with /' }); break }
      if (/^\/(batch|stream)\b/.test(step)) { results.push({ step, ok: false, error: 'refused: no nesting' }); break }
      let r
      try {
        const resp = await fetch(`http://127.0.0.1:${CTRL_PORT}${step}`)
        r = await resp.json()
      } catch (e2) { r = { ok: false, error: 'dispatch failed: ' + e2.message } }
      results.push({ step, ...r })
      if (!r.ok) break
    }
    ok(res, { steps: results.length, completed: results.filter(r => r.ok).length, results })
  } catch (e) { err(res, e) }
})

app.get('/brace', (req, res) => {
  try {
    const sec = Math.min(30, Math.max(1, parseInt(req.query.sec || '8', 10)))
    claimLane('brace', sec * 1000, true)
    emitEvent('brace', `braced ${sec}s — legs answer the pilot; survival reflexes only may override`)
    ok(res, { braced: sec, hardLane: true, note: 'release early with /stop' })
  } catch (e) { err(res, e) }
})

app.get('/tidy', async (req, res) => {
  try {
    const scaffold = new Set(['cobblestone', 'dirt'])
    if (req.query.dry === '1') return ok(res, { pending: navPlaced.length, blocks: navPlaced.slice(0, 20) })
    const todo = navPlaced.splice(0)
    const here = bot.entity.position
    todo.sort((a, b) => here.distanceTo(new Vec3(a.x, a.y, a.z)) - here.distanceTo(new Vec3(b.x, b.y, b.z)))
    let reclaimed = 0, alreadyGone = 0, failed = 0
    for (const p of todo) {
      const b = bot.blockAt(new Vec3(p.x, p.y, p.z))
      if (!b || !scaffold.has(b.name)) { alreadyGone++; continue }
      try { await collectSafely(b); reclaimed++ }
      catch (e) { failed++; navPlaced.push(p) }
    }
    ok(res, { reclaimed, alreadyGone, failed, remaining: navPlaced.length })
  } catch (e) { err(res, e) }
})
app.get('/job_stop', (req, res) => { const stopped = jobs.stop(parseInt(req.query.id, 10)); ok(res, { stopped }) })

let followState = null
function stopFollow () {
  if (!followState) return
  try { clearInterval(followState.timer) } catch (e) {}
  followState = null
}
app.get('/follow', (req, res) => {
  try {
    const name = req.query.name
    const range = parseInt(req.query.range || '2', 10)
    const target = (bot.players[name] && bot.players[name].entity)
    if (!target) return err(res, new Error(`player '${name}' not in view (get closer or check name)`))
    stopFollow()
    bot.pathfinder.setGoal(new goals.GoalFollow(target, range), true)
    const st = { name, range, lastPos: bot.entity.position.clone(), lastT: Date.now(), drilling: false, lostT: 0, warnT: 0 }
    st.timer = setInterval(async () => {
      if (followState !== st || st.drilling) return
      const cr = reflexes.find(r => r.name === 'combat')
      if (cr && cr.active) { st.lastPos = bot.entity.position.clone(); st.lastT = Date.now(); return }
      try {
        const ent = bot.players[st.name] && bot.players[st.name].entity
        if (!ent) {
          if (!st.lostT) st.lostT = Date.now()
          else if (st.lostT > 0 && Date.now() - st.lostT > 12000) {
            st.lostT = -1
            emitEvent('follow', `lost sight of ${st.name} — holding until they're back in view`)
          }
          return
        }
        if (st.lostT) {
          st.lostT = 0
          bot.pathfinder.setGoal(new goals.GoalFollow(ent, st.range), true)
        }
        const p = bot.entity.position
        if (p.distanceTo(st.lastPos) >= 1.0) { st.lastPos = p.clone(); st.lastT = Date.now(); return }
        if (ent.position.distanceTo(p) <= st.range + 1.5) { st.lastT = Date.now(); return }
        if (Date.now() - st.lastT < 4500) return
        st.drilling = true
        console.log('[follow] wedged — running the doorway drill')
        try {
          try { bot.pathfinder.setGoal(null) } catch (e) {}
          try { bot.clearControlStates() } catch (e) {}
          await new Promise(r => setTimeout(r, 700))
          let crossed = false
          try { crossed = await doorwayCommit() } catch (e) { console.log('[follow] drill error: ' + e.message) }
          const live = followState === st && bot.players[st.name] && bot.players[st.name].entity
          if (live) bot.pathfinder.setGoal(new goals.GoalFollow(live, st.range), true)
          st.lastPos = bot.entity.position.clone(); st.lastT = Date.now()
          if (crossed) console.log('[follow] through clean — following resumed')
          else if (Date.now() - st.warnT > 30000) {
            st.warnT = Date.now()
            emitEvent('follow', `wedged following ${st.name} and the doorway drill did not clear it — may need help`)
          }
        } finally { st.drilling = false }
      } catch (e) {}
    }, 400)
    followState = st
    ok(res, { following: name, range, supervised: true })
  } catch (e) { err(res, e) }
})
app.get('/unfollow', (req, res) => {
  try { stopFollow(); bot.pathfinder.setGoal(null); bot.clearControlStates(); ok(res, { unfollowed: true }) } catch (e) { err(res, e) }
})

app.get('/outline', async (req, res) => {
  try {
    const x0 = Math.floor(parseFloat(req.query.x))
    const z0 = Math.floor(parseFloat(req.query.z))
    const w = parseInt(req.query.w || '7', 10)
    const d = parseInt(req.query.d || '7', 10)
    const name = req.query.name || 'oak_planks'
    const startY = Math.floor(parseFloat(req.query.y || bot.entity.position.y))
    const cells = []
    for (let i = 0; i < w; i++) for (let j = 0; j < d; j++) {
      if (i === 0 || i === w - 1 || j === 0 || j === d - 1) cells.push([x0 + i, z0 + j])
    }
    let placed = 0, skipped = 0, failed = 0
    for (const [x, z] of cells) {
      const it = bot.inventory.items().find(k => k.name === name)
      if (!it) { failed++; continue }
      let ground = null
      for (let y = startY + 4; y > startY - 6; y--) {
        const b = bot.blockAt(new Vec3(x, y, z))
        if (b && b.boundingBox === 'block' && !isSoftCover(b)) { ground = b; break }
      }
      if (!ground) { failed++; continue }
      const target = ground.position.offset(0, 1, 0)
      const tb = bot.blockAt(target)
      if (tb && tb.name !== 'air' && !isSoftCover(tb)) { skipped++; continue }
      try {
        await bot.pathfinder.goto(new goals.GoalNear(target.x, target.y, target.z, 2))
        await clearSoftCover(target)
        await bot.equip(it, 'hand')
        await bot.lookAt(target.offset(0.5, 0.5, 0.5), true)
        await bot.placeBlock(ground, new Vec3(0, 1, 0))
        placed++
      } catch (e) { failed++ }
    }
    ok(res, { placed, skipped, failed, footprint: `${w}x${d}`, corner: { x: x0, z: z0 }, material: name })
  } catch (e) { err(res, e) }
})

function targetChest(q) {
  if (q.x != null && q.y != null && q.z != null) {
    const b = bot.blockAt(new Vec3(parseInt(q.x, 10), parseInt(q.y, 10), parseInt(q.z, 10)))
    if (!b || !b.name.includes('chest')) throw new Error(`no chest at ${q.x},${q.y},${q.z} (${b ? b.name : 'unloaded'})`)
    return b
  }
  return bot.findBlock({ matching: resolveBlockIds('chest'), maxDistance: 12 })
}
app.get('/chest', async (req, res) => {
  try {
    const cb = targetChest(req.query)
    if (!cb) return err(res, new Error('no chest within 12'))
    await bot.pathfinder.goto(new goals.GoalNear(cb.position.x, cb.position.y, cb.position.z, 2))
    const chest = await bot.openContainer(cb)
    const items = chest.containerItems().map(i => ({ name: i.name, count: i.count }))
    chest.close()
    ok(res, { at: round(cb.position), items })
  } catch (e) { err(res, e) }
})
app.get('/withdraw', async (req, res) => {
  try {
    const name = req.query.name
    const count = parseInt(req.query.count || '64', 10)
    const cb = targetChest(req.query)
    if (!cb) return err(res, new Error('no chest within 12'))
    await bot.pathfinder.goto(new goals.GoalNear(cb.position.x, cb.position.y, cb.position.z, 2))
    const chest = await bot.openContainer(cb)
    const item = chest.containerItems().find(i => i.name === name) || chest.containerItems().find(i => i.name.includes(name))
    if (!item) { chest.close(); return err(res, new Error(`no ${name} in chest`)) }
    const take = Math.min(count, item.count)
    await chest.withdraw(item.type, null, take)
    chest.close()
    ok(res, { withdrew: item.name, count: take })
  } catch (e) { err(res, e) }
})
app.get('/deposit', async (req, res) => {
  try {
    const name = req.query.name
    if (!name) return err(res, new Error('name required'))
    const want = req.query.count != null ? parseInt(req.query.count, 10) : Infinity
    const cb = targetChest(req.query)
    if (!cb) return err(res, new Error('no chest within 12'))
    await bot.pathfinder.goto(new goals.GoalNear(cb.position.x, cb.position.y, cb.position.z, 2))
    const chest = await bot.openContainer(cb)
    const matches = bot.inventory.items().filter(it => it.name === name || it.name.includes(name))
    if (!matches.length) { chest.close(); return err(res, new Error(`no ${name} in inventory`)) }
    let remaining = want, deposited = 0
    try {
      for (const it of matches) {
        if (remaining <= 0) break
        const take = Math.min(it.count, remaining)
        await chest.deposit(it.type, null, take)
        deposited += take; remaining -= take
      }
    } catch (e) {
      const inChest = chest.containerItems().filter(i => i.name === name || i.name.includes(name)).reduce((s, i) => s + i.count, 0)
      chest.close()
      return err(res, new Error(`deposited ${deposited} then failed (chest full?): ${e.message}; ${name} in chest now ${inChest}`))
    }
    const inChest = chest.containerItems().filter(i => i.name === name || i.name.includes(name)).reduce((s, i) => s + i.count, 0)
    chest.close()
    ok(res, { deposited, item: name, inChestNow: inChest })
  } catch (e) { err(res, e) }
})

app.get('/walls', async (req, res) => {
  try {
    const x0 = Math.floor(parseFloat(req.query.x))
    const z0 = Math.floor(parseFloat(req.query.z))
    const w = parseInt(req.query.w || '7', 10)
    const d = parseInt(req.query.d || '7', 10)
    const h = parseInt(req.query.h || '3', 10)
    const base = Math.floor(parseFloat(req.query.base || bot.entity.position.y))
    const baseMat = req.query.base_name || 'cobblestone'
    const wallMat = req.query.name || 'oak_planks'
    const doorSide = req.query.door || 'west'
    const perim = []
    for (let i = 0; i < w; i++) for (let j = 0; j < d; j++) {
      if (i === 0 || i === w - 1 || j === 0 || j === d - 1) perim.push([x0 + i, z0 + j])
    }
    let doorCell
    if (doorSide === 'west') doorCell = [x0, z0 + Math.floor(d / 2)]
    else if (doorSide === 'east') doorCell = [x0 + w - 1, z0 + Math.floor(d / 2)]
    else if (doorSide === 'north') doorCell = [x0 + Math.floor(w / 2), z0]
    else doorCell = [x0 + Math.floor(w / 2), z0 + d - 1]
    const isDoor = (x, z) => x === doorCell[0] && z === doorCell[1]
    let placed = 0, skipped = 0, failed = 0
    for (const [x, z] of perim) {
      try { await bot.pathfinder.goto(new goals.GoalNear(x, base, z, 2)) } catch (e) {}
      for (let k = 0; k < h; k++) {
        if (isDoor(x, z) && k < 2) continue
        const y = base + k
        const target = new Vec3(x, y, z)
        const tb = bot.blockAt(target)
        if (tb && tb.boundingBox === 'block' && !isSoftCover(tb)) { skipped++; continue }
        const ref = bot.blockAt(new Vec3(x, y - 1, z))
        if (!ref || ref.boundingBox !== 'block' || isSoftCover(ref)) { failed++; continue }
        const matName = (k === 0) ? baseMat : wallMat
        let it = bot.inventory.items().find(m => m.name === matName)
        if (!it) it = bot.inventory.items().find(m => m.name === wallMat || m.name === baseMat)
        if (!it) { failed++; continue }
        try {
          await clearSoftCover(target)
          await bot.equip(it, 'hand')
          await bot.lookAt(target.offset(0.5, 0.5, 0.5), true)
          await bot.placeBlock(ref, new Vec3(0, 1, 0))
          placed++
        } catch (e) { failed++ }
      }
    }
    ok(res, { placed, skipped, failed, size: `${w}x${d}`, height: h, door: doorSide })
  } catch (e) { err(res, e) }
})

app.get('/digat', async (req, res) => {
  try {
    const p = new Vec3(Math.floor(parseFloat(req.query.x)), Math.floor(parseFloat(req.query.y)), Math.floor(parseFloat(req.query.z)))
    const b = bot.blockAt(p)
    if (!b || b.name === 'air') return ok(res, { already: 'air', at: round(p) })
    const eyeDist = bot.entity.position.offset(0, 1.62, 0).distanceTo(p.offset(0.5, 0.5, 0.5))
    if (eyeDist > 4.2) await bot.pathfinder.goto(new goals.GoalNear(p.x, p.y, p.z, 3))
    await equipPickFor(b.name)
    const needTier = neededPickTier(b.name)
    const heldTier = bot.heldItem ? PICK_TIER[bot.heldItem.name] : undefined
    if (needTier > 0 && (heldTier === undefined || heldTier < needTier)) {
      return err(res, new Error(`refusing to dig ${b.name} holding ${bot.heldItem ? bot.heldItem.name : 'nothing'} — drop would be destroyed (need pick tier ${needTier})`))
    }
    await bot.dig(b)
    const verify = (req.query.then === 'blockat')
      ? (() => { const nb = bot.blockAt(p); return { name: nb ? nb.name : '?', at: round(p) } })()
      : undefined
    ok(res, { dug: b.name, at: round(p), with: bot.heldItem ? bot.heldItem.name : null, verify })
  } catch (e) { err(res, e) }
})

app.get('/blockat', (req, res) => {
  try {
    const x = Math.floor(parseFloat(req.query.x)), y = Math.floor(parseFloat(req.query.y)), z = Math.floor(parseFloat(req.query.z))
    const b = bot.blockAt(new Vec3(x, y, z))
    if (!b) return err(res, new Error('unloaded chunk'))
    if (!canSeeBlock({ x, y, z }, 20)) return err(res, new Error('not in my line of sight — walk closer or clear the view first'))
    const out = { name: b.name, at: { x, y, z }, properties: b.getProperties() }
    if (b.name.includes('sign')) {
      try {
        const [front, back] = typeof b.getSignText === 'function' ? b.getSignText() : [b.signText, null]
        out.text = { front: front || '', back: back || '' }
      } catch (e) { out.text = { error: e.message } }
    }
    ok(res, out)
  } catch (e) { err(res, e) }
})

app.get('/activate', async (req, res) => {
  try {
    const x = Math.floor(parseFloat(req.query.x)), y = Math.floor(parseFloat(req.query.y)), z = Math.floor(parseFloat(req.query.z))
    const b = bot.blockAt(new Vec3(x, y, z))
    if (!b) return err(res, new Error('unloaded chunk'))
    if (!canSeeBlock({ x, y, z }, 20)) return err(res, new Error('not in my line of sight — walk closer or clear the view first'))
    if (bot.entity.position.distanceTo(new Vec3(x + 0.5, y + 0.5, z + 0.5)) > 3.5) {
      await bot.pathfinder.goto(new goals.GoalNear(x, y, z, 2))
    }
    await bot.lookAt(new Vec3(x + 0.5, y + 0.5, z + 0.5), true)
    await bot.waitForTicks(2)
    await bot.activateBlock(b)
    ok(res, { activated: b.name, at: { x, y, z }, properties: (bot.blockAt(new Vec3(x, y, z)) || b).getProperties() })
  } catch (e) { err(res, e) }
})

app.get('/fish', (req, res) => {
  try {
    if (!ready) return err(res, new Error('not ready'))
    const count = Math.min(32, Math.max(1, parseInt(req.query.count || '1', 10)))
    if (!bot.inventory.items().find(i => i.name === 'fishing_rod')) return err(res, new Error('no fishing_rod in inventory'))
    let aim = null
    if ([req.query.x, req.query.y, req.query.z].every(v => v !== undefined)) {
      const x = Math.floor(parseFloat(req.query.x)), y = Math.floor(parseFloat(req.query.y)), z = Math.floor(parseFloat(req.query.z))
      const wb = bot.blockAt(new Vec3(x, y, z))
      if (!wb || !wb.name.includes('water')) return err(res, new Error(`aim cell is ${wb ? wb.name : 'unloaded'} — point me at water`))
      if (!canSeeBlock({ x, y, z }, 30)) return err(res, new Error('that water is not in my line of sight — walk to the bank first'))
      aim = new Vec3(x + 0.5, y + 0.9, z + 0.5)
    }
    const pockets = () => { const m = {}; for (const it of bot.inventory.items()) m[it.name] = (m[it.name] || 0) + it.count; return m }
    const { id } = jobs.start(`fish x${count}`, async (job) => {
      const rod = bot.inventory.items().find(i => i.name === 'fishing_rod')
      await bot.equip(rod, 'hand')
      await bot.waitForTicks(13)
      const caught = []
      for (let i = 0; i < count; i++) {
        if (job.cancelled) break
        if (aim) { await bot.lookAt(aim, true); await bot.waitForTicks(2) }
        const before = pockets()
        try { await bot.fish() } catch (e) {
          job.progress(`cast ${i + 1} failed: ${e.message}`)
          emitEvent('fish', `cast failed — ${(e.message || '').slice(0, 60)}`)
          break
        }
        await new Promise(r => setTimeout(r, 700))
        const after = pockets()
        const gained = Object.keys(after).filter(k => (after[k] || 0) > (before[k] || 0) && k !== 'fishing_rod')
        const what = gained.length ? gained.map(k => `${k} x${after[k] - (before[k] || 0)}`).join(', ') : 'something (pockets full? nothing landed)'
        caught.push(...gained)
        job.progress(`${i + 1}/${count}: ${what}`)
        emitEvent('fish', `caught ${what} (${i + 1}/${count})`)
      }
      return { caught }
    })
    ok(res, { job: id, casts: count, aimed: !!aim })
  } catch (e) { err(res, e) }
})

app.get('/placeitem', async (req, res) => {
  try {
    const x = Math.floor(parseFloat(req.query.x)), y = Math.floor(parseFloat(req.query.y)), z = Math.floor(parseFloat(req.query.z))
    const name = req.query.name
    const it = bot.inventory.items().find(i => i.name === name)
    if (!it) return err(res, new Error(`no ${name} in inventory`))
    const tb = bot.blockAt(new Vec3(x, y, z))
    if (tb && tb.name !== 'air' && tb.boundingBox !== 'empty' && !isSoftCover(tb)) return err(res, new Error(`cell occupied by ${tb.name}`))
    let ref = bot.blockAt(new Vec3(x, y - 1, z))
    let faceVec = new Vec3(0, 1, 0)
    if (!ref || ref.boundingBox !== 'block' || isSoftCover(ref)) {
      ref = null
      for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const nb = bot.blockAt(new Vec3(x + dx, y, z + dz))
        if (nb && nb.boundingBox === 'block' && !isSoftCover(nb)) { ref = nb; faceVec = new Vec3(-dx, 0, -dz); break }
      }
      if (!ref) return err(res, new Error('nothing solid below or beside the target to place against'))
    }
    const faceDir = (req.query.face || '').toUpperCase()
    const FD = faceDir ? { N: [0, -16], S: [0, 16], E: [16, 0], W: [-16, 0] }[faceDir] : null
    if (faceDir && !FD) return err(res, new Error('face must be N, S, E or W'))
    await bot.pathfinder.goto(new goals.GoalNear(x, y, z, 3))
    await clearSoftCover(new Vec3(x, y, z))
    await bot.equip(it, 'hand')
    if (FD) {
      await bot.lookAt(new Vec3(x + 0.5 + FD[0], bot.entity.position.y + 1.6, z + 0.5 + FD[1]), true)
      await bot.waitForTicks(2)
      stampOwnEdit({ x, y, z })
      await bot._placeBlockWithOptions(ref, faceVec, { swingArm: 'right', forceLook: 'ignore', half: 'bottom' })
    } else {
      await bot.lookAt(new Vec3(x + 0.5, y + 0.5, z + 0.5), true)
      await bot.placeBlock(ref, faceVec)
    }
    const verify = (req.query.then === 'blockat')
      ? (() => { const b = bot.blockAt(new Vec3(x, y, z)); return { name: b ? b.name : '?', at: { x, y, z } } })()
      : undefined
    ok(res, { placed: name, at: { x, y, z }, face: faceDir || undefined, verify })
  } catch (e) {
    if (req.query.then === 'blockat' && /blockUpdate/i.test(String(e && e.message))) {
      try {
        const vx = Math.floor(parseFloat(req.query.x)), vy = Math.floor(parseFloat(req.query.y)), vz = Math.floor(parseFloat(req.query.z))
        const b = bot.blockAt(new Vec3(vx, vy, vz))
        return res.json({ ok: false, error: e.message, verify: { name: b ? b.name : '?', at: { x: vx, y: vy, z: vz } } })
      } catch (e2) {}
    }
    err(res, e)
  }
})

app.get('/sign', async (req, res) => {
  try {
    const x = Math.floor(parseFloat(req.query.x)), y = Math.floor(parseFloat(req.query.y)), z = Math.floor(parseFloat(req.query.z))
    const text = (req.query.text || '').replace(/\|/g, '\n')
    const itName = req.query.item || 'oak_sign'
    const faceDir = (req.query.face || '').toUpperCase()
    const FD = faceDir ? { N: [0, -16], S: [0, 16], E: [16, 0], W: [-16, 0] }[faceDir] : null
    if (faceDir && !FD) return err(res, new Error('face must be N, S, E or W'))
    const it = bot.inventory.items().find(i => i.name === itName)
    if (!it) return err(res, new Error(`no ${itName} in inventory`))
    const tb = bot.blockAt(new Vec3(x, y, z))
    if (tb && tb.name !== 'air' && tb.boundingBox !== 'empty' && !isSoftCover(tb)) return err(res, new Error(`cell occupied by ${tb.name}`))
    let ref = bot.blockAt(new Vec3(x, y - 1, z))
    let faceVec = new Vec3(0, 1, 0)
    if (!ref || ref.boundingBox !== 'block' || isSoftCover(ref)) {
      ref = null
      for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const nb = bot.blockAt(new Vec3(x + dx, y, z + dz))
        if (nb && nb.boundingBox === 'block' && !isSoftCover(nb)) { ref = nb; faceVec = new Vec3(-dx, 0, -dz); break }
      }
      if (!ref) return err(res, new Error('nothing solid below or beside the target to place against'))
    }
    await bot.pathfinder.goto(new goals.GoalNear(x, y, z, 3))
    await clearSoftCover(new Vec3(x, y, z))
    await bot.equip(it, 'hand')
    bot.setControlState('sneak', true)
    try {
      if (FD) {
        await bot.lookAt(new Vec3(x + 0.5 - FD[0], bot.entity.position.y + 1.6, z + 0.5 - FD[1]), true)
        await bot.waitForTicks(2)
        stampOwnEdit({ x, y, z })
        await bot._placeBlockWithOptions(ref, faceVec, { swingArm: 'right', forceLook: 'ignore' })
      } else {
        await bot.lookAt(new Vec3(x + 0.5, y + 0.5, z + 0.5), true)
        try { await bot.placeBlock(ref, faceVec) }
        catch (e) { if (!/did not fire within timeout/.test(e.message)) throw e }
      }
    } finally { bot.setControlState('sneak', false) }
    await bot.waitForTicks(3)
    const sb = bot.blockAt(new Vec3(x, y, z))
    if (!sb || !sb.name.includes('sign')) return err(res, new Error(`placed, but found ${sb ? sb.name : 'nothing'} at the target — sign lost?`))
    await bot.updateSign(sb, text)
    ok(res, { placed: itName, at: { x, y, z }, face: faceDir || undefined, wrote: text.split('\n') })
  } catch (e) { err(res, e) }
})

app.get('/roof', async (req, res) => {
  try {
    const x0 = Math.floor(parseFloat(req.query.x))
    const z0 = Math.floor(parseFloat(req.query.z))
    const w = parseInt(req.query.w || '7', 10)
    const d = parseInt(req.query.d || '7', 10)
    const y = Math.floor(parseFloat(req.query.y))
    const name = req.query.name || 'oak_planks'
    const cells = []
    for (let i = 0; i < w; i++) for (let j = 0; j < d; j++) {
      cells.push([x0 + i, z0 + j, Math.min(i, j, w - 1 - i, d - 1 - j)])
    }
    cells.sort((a, b) => a[2] - b[2])
    let placed = 0, skipped = 0, failed = 0
    for (const [x, z] of cells) {
      const target = new Vec3(x, y, z)
      const tb = bot.blockAt(target)
      if (tb && tb.boundingBox === 'block' && !isSoftCover(tb)) { skipped++; continue }
      let ref = null, face = null
      const below = bot.blockAt(new Vec3(x, y - 1, z))
      if (below && below.boundingBox === 'block' && !isSoftCover(below)) { ref = below; face = new Vec3(0, 1, 0) }
      else {
        for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
          const nb = bot.blockAt(new Vec3(x + dx, y, z + dz))
          if (nb && nb.boundingBox === 'block' && !isSoftCover(nb)) { ref = nb; face = new Vec3(-dx, 0, -dz); break }
        }
      }
      if (!ref) { failed++; continue }
      const it = bot.inventory.items().find(m => m.name === name)
      if (!it) { failed++; continue }
      try {
        const eyeDist = bot.entity.position.offset(0, 1.62, 0).distanceTo(target.offset(0.5, 0.5, 0.5))
        if (eyeDist > 4.2) { try { await bot.pathfinder.goto(new goals.GoalNear(x, y - 4, z, 1)) } catch (e) {} }
        await clearSoftCover(target)
        await bot.equip(it, 'hand')
        await bot.lookAt(target.offset(0.5, 0.5, 0.5), true)
        await bot.placeBlock(ref, face)
        placed++
      } catch (e) { failed++ }
    }
    ok(res, { placed, skipped, failed, size: `${w}x${d}`, y })
  } catch (e) { err(res, e) }
})

app.get('/events', (req, res) => {
  try {
    const since = parseInt(req.query.since || '0', 10)
    ok(res, { cursor: eventSeq, events: eventLog.filter(e => e.id > since) })
  } catch (e) { err(res, e) }
})

app.get('/guard', (req, res) => {
  try {
    if (!ready) return err(res, new Error('not ready'))
    const s = bot.inventory.slots[45]
    if (!s || s.name !== 'shield') return err(res, new Error('no shield in offhand — /equip name=shield dest=off-hand first'))
    const on = req.query.on !== '0'
    if (on) bot.activateItem(true)
    else bot.deactivateItem()
    ok(res, { guarding: on })
  } catch (e) { err(res, e) }
})

app.get('/threatdebug', (req, res) => {
  try {
    const secs = Math.min(300, parseInt(req.query.secs || '60', 10))
    threatDebugUntil = Date.now() + secs * 1000
    ok(res, { scoringPlayersFor: secs, note: 'narrate-only — weapons never target players' })
  } catch (e) { err(res, e) }
})

app.get('/reflexes', (req, res) => {
  try {
    const name = req.query.name
    if (name) {
      const r = reflexes.find(x => x.name === name)
      if (!r) return err(res, new Error('no reflex ' + name))
      if (req.query.on != null) r.on = (req.query.on === '1' || req.query.on === 'true')
      return ok(res, { name: r.name, on: r.on, active: r.active })
    }
    ok(res, { reflexes: reflexes.map(r => ({ name: r.name, on: r.on, active: r.active })) })
  } catch (e) { err(res, e) }
})

app.get('/stance', (req, res) => {
  try {
    const want = req.query.set
    if (want) {
      if (!STANCES[want]) return err(res, new Error(`no stance '${want}' — have: ${Object.keys(STANCES).join(', ')}`))
      stance = want
      emitEvent('stance', `combat posture now ${want}: ${STANCES[want].note}`)
    }
    ok(res, { stance, ...STANCES[stance], all: Object.fromEntries(Object.entries(STANCES).map(([k, v]) => [k, v.note])) })
  } catch (e) { err(res, e) }
})

app.get('/pulse', (req, res) => {
  try {
    const since = parseInt(req.query.since || '0', 10)
    ok(res, { cursor: pulseSeq, pulses: pulseLog.filter(p => p.id > since) })
  } catch (e) { err(res, e) }
})

app.get('/bridging', (req, res) => {
  try {
    const mv = bot.pathfinder.movements
    if (!mv) return err(res, new Error('movements not ready (bot not spawned?)'))
    if (req.query.on != null) {
      const on = (req.query.on === '1' || req.query.on === 'true')
      const scaff = []
      if (on && mcData && mcData.itemsByName) {
        if (mcData.itemsByName.dirt) scaff.push(mcData.itemsByName.dirt.id)
        if (mcData.itemsByName.cobblestone) scaff.push(mcData.itemsByName.cobblestone.id)
      }
      mv.scafoldingBlocks = scaff
    }
    ok(res, { bridging: (mv.scafoldingBlocks || []).length > 0, scaffoldItems: (mv.scafoldingBlocks || []).length })
  } catch (e) { err(res, e) }
})

app.get('/jobs', (req, res) => {
  try {
    ok(res, { jobs: jobs.list() })
  } catch (e) { err(res, e) }
})

app.get('/job', (req, res) => {
  try {
    const id = parseInt(req.query.id, 10)
    if (!id) return err(res, new Error('missing id'))
    const j = jobs.get(id)
    if (!j) return err(res, new Error(`no job ${id}`))
    if (req.query.verbose) {
      return ok(res, { job: {
        id: j.id, name: j.name, status: j.status, note: j.note,
        result: j.result, error: j.error, started: j.started, finished: j.finished || null
      } })
    }
    ok(res, { job: {
      id: j.id, name: j.name, status: j.status, note: j.note,
      error: j.error, result: (j.status === 'done' ? j.result : null)
    } })
  } catch (e) { err(res, e) }
})

app.get('/waypoint', (req, res) => {
  try {
    const name = req.query.name
    if (!name) return err(res, new Error('name required'))
    if (req.query.rm === '1') {
      const gone = waypoints.remove(name)
      if (gone) journal('waypoint', 'removed ' + name)
      if (lastWaypoint === name) lastWaypoint = null
      return ok(res, { removed: gone ? name : null })
    }
    const extra = {}
    if (req.query.note != null) extra.note = String(req.query.note)
    if (req.query.kind != null) extra.kind = String(req.query.kind) === 'resource' ? 'resource' : 'place'
    const hasCoords = req.query.x != null && req.query.y != null && req.query.z != null
    const existing = waypoints.get(name)
    let wp = null, from
    if (hasCoords) {
      wp = waypoints.set(name, { x: parseFloat(req.query.x), y: parseFloat(req.query.y), z: parseFloat(req.query.z) }, extra)
      from = 'coords'
    } else if (existing && (extra.note != null || extra.kind != null)) {
      wp = waypoints.set(name, existing, extra)
      from = 'updated'
    } else if (existing) {
      wp = existing; from = 'stored'
    } else {
      wp = waypoints.set(name, round(bot.entity.position), extra)
      from = 'current'
      if (lastWaypoint && lastWaypoint !== name) waypoints.link(lastWaypoint, name)
      lastWaypoint = name
    }
    if (req.query.linkto) { const okd = waypoints.link(name, String(req.query.linkto)); if (okd) journal('waypoint', 'linked ' + name + ' <-> ' + req.query.linkto) }
    if (from !== 'stored') journal('waypoint', from + ' ' + name + ' = ' + JSON.stringify({ x: wp.x, y: wp.y, z: wp.z }))
    return ok(res, { name, at: wp, from })
  } catch (e) { err(res, e) }
})

app.get('/waypoints', (req, res) => {
  try {
    const all = waypoints.list()
    const names = Object.keys(all)
    const graph = names.map(n => {
      const w = all[n]
      const links = Object.keys(w.links || {})
      return `${n}${w.kind === 'resource' ? ' [RESOURCE — perishable, verify]' : ''} (${w.x},${w.y},${w.z})` +
        (w.note ? ` — ${w.note}` : '') + (links.length ? ` <-> ${links.join(', ')}` : '')
    }).join('\n')
    if (req.query.verbose) return ok(res, { count: names.length, graph, waypoints: all })
    return ok(res, { count: names.length, graph, names })
  } catch (e) { err(res, e) }
})

app.get('/goto_wp', async (req, res) => {
  try {
    const name = req.query.name
    if (!name) return err(res, new Error('name required'))
    const wp = waypoints.get(name)
    if (!wp) return err(res, new Error('unknown waypoint: ' + name))
    const range = parseInt(req.query.range || '1', 10)
    claimLane('goto_wp', 120000)
    const r = await stagedGoto(new Vec3(wp.x, wp.y, wp.z), range)
    if (!r.arrived) {
      safeStop(); try { bot.clearControlStates() } catch (e) {}
      return ok(res, { arrived: false, reason: r.reason || null, hint: r.hint || null, target: wp, pos: round(bot.entity.position) })
    }
    if (lastWaypoint && lastWaypoint !== name) waypoints.link(lastWaypoint, name)
    lastWaypoint = name
    journal('goto_wp', 'went to ' + name)
    return ok(res, { arrived: name, method: r.method || null, target: wp, pos: round(bot.entity.position) })
  } catch (e) { err(res, e) } finally { releaseLane() }
})

app.get('/journal', (req, res) => {
  try {
    let raw = ''
    try { raw = fs.readFileSync('journal.md', 'utf8') } catch (e) { raw = '' }
    const lines = raw.split('\n').filter(l => l.length)
    const n = parseInt(req.query.n || '30', 10)
    const tail = lines.slice(-n)
    return ok(res, { count: tail.length, total: lines.length, lines: tail })
  } catch (e) { err(res, e) }
})

app.get('/map', (req, res) => {
  try {
    let radius = parseInt(req.query.radius || '12', 10)
    if (!Number.isFinite(radius) || radius < 1) radius = 12
    if (radius > 256) radius = 256
    let scale = parseInt(req.query.scale || '1', 10)
    if (!Number.isFinite(scale) || scale < 1) scale = 1
    while ((2 * Math.floor(radius / scale) + 1) > 121) scale++
    const verbose = req.query.verbose === '1'
    const origin = bot.entity.position.floored()
    const ox = origin.x, oz = origin.z, topY = origin.y + 4
    const half = Math.floor(radius / scale)
    const rows = []
    for (let cz = -half; cz <= half; cz++) {
      let row = ''
      for (let cx = -half; cx <= half; cx++) {
        if (cx === 0 && cz === 0) { row += '@'; continue }
        const x = ox + cx * scale, z = oz + cz * scale
        let g = ' ', surfY = null
        for (let y = topY; y > topY - 24; y--) {
          const b = bot.blockAt(new Vec3(x, y, z))
          if (!b) continue
          const isFluid = b.name === 'water' || b.name === 'lava'
          if (b.boundingBox === 'block' || isFluid) { g = glyphFor(b.name); surfY = y; break }
        }
        const nearMe = Math.abs(cx * scale) <= 4 && Math.abs(cz * scale) <= 4
        if (!nearMe && g !== ' ') {
          let seen = false
          if (surfY != null) for (let dy = -1; dy <= 2 && !seen; dy++) if (SEEN.has(ck(x, surfY + dy, z))) seen = true
          if (!seen) g = '·'
        }
        row += g
      }
      rows.push(row)
    }
    const payload = {
      legend: '@=you T=tree #=stone ~=water .=ground ==built ·=unexplored (gaze around / walk to fill in)',
      orientation: 'row0=north(-z), top->bottom = north->south(+z), left->right = west->east(-x->+x)',
      center: { x: ox, z: oz },
      radius,
      scale,
      grid: rows.join('\n')
    }
    const oh = overheadCover()
    if (oh && !oh.sky && !oh.canopy) {
      payload.underground = true
      payload.note = `this map is a SLICE at your depth, NOT the surface — ${skyPhrase(oh).trim()}`
    } else payload.underground = false
    if (verbose) payload.rows = rows
    ok(res, payload)
  } catch (e) { err(res, e) }
})

app.get('/scene', (req, res) => {
  try {
    const verbose = req.query.verbose === '1'
    const pos = bot.entity.position
    const yaw = bot.entity.yaw
    const facing = yawToCompass(yaw)

    let biome = null
    try {
      const probes = [bot.blockAt(pos), bot.blockAt(pos.offset(0, 1, 0)), bot.blockAt(pos.offset(0, -1, 0))]
      for (const b of probes) { if (b && b.biome && b.biome.name) { biome = b.biome.name; break } }
    } catch (e) {}

    const tod = bot.time.timeOfDay
    let phase = 'day'
    if (tod >= 12000 && tod < 13800) phase = 'dusk'
    else if (tod >= 13800 && tod < 22200) phase = 'night'
    else if (tod >= 22200 && tod < 23500) phase = 'dawn'
    const time = { timeOfDay: tod, phase }

    let ahead = null
    try {
      const fx = -Math.sin(yaw), fz = -Math.cos(yaw)
      const eye = pos.offset(0, 1.6, 0)
      for (let d = 1; d <= 4; d++) {
        const p = new Vec3(Math.floor(eye.x + fx * d), Math.floor(eye.y), Math.floor(eye.z + fz * d))
        const b = bot.blockAt(p)
        if (b && b.boundingBox === 'block' && b.name !== 'air') { ahead = { name: b.name, dist: d, pos: round(b.position) }; break }
      }
    } catch (e) {}

    const sceneFill = airFlood({ radius: 32, cap: 15000 })

    const threats = []
    const groups = {}
    const HOSTILES = HOSTILE_NAMES
    try {
      const here = pos
      for (const en of Object.values(bot.entities)) {
        if (en === bot.entity) continue
        if (en.type !== 'mob' && en.type !== 'animal' && en.type !== 'hostile' &&
            en.type !== 'passive' && en.type !== 'player' && en.type !== 'living') continue
        const d = en.position.distanceTo(here)
        if (d > 48) continue
        if (!entityPerceptible(en, sceneFill)) continue
        const nm = en.name || en.username || en.displayName || en.type || 'entity'
        const dir = compass(en.position.x - here.x, en.position.z - here.z)
        if (!groups[nm]) groups[nm] = { count: 0, dirs: {}, nearest: Infinity }
        groups[nm].count++
        groups[nm].dirs[dir] = (groups[nm].dirs[dir] || 0) + 1
        if (d < groups[nm].nearest) groups[nm].nearest = d
        if (HOSTILES.has(String(nm).toLowerCase())) threats.push({ name: nm, dir, dist: +d.toFixed(1) })
      }
    } catch (e) {}
    threats.sort((a, b) => a.dist - b.dist)

    const entPhrases = Object.entries(groups).map(([nm, g]) => {
      const domDir = Object.entries(g.dirs).sort((a, b) => b[1] - a[1])[0][0]
      return `${g.count} ${nm} ${domDir} ~${Math.round(g.nearest)}`
    })
    const entSummary = entPhrases.length
      ? entPhrases.join('; ') + (threats.length ? '' : '; no hostiles')
      : 'no entities near'

    const SCENE_RESOURCE_R = 64
    const notable = {}
    const wants = { water: 'water', oak_log: 'oak_log', stone: 'stone' }
    try {
      for (const [label, blockName] of Object.entries(wants)) {
        const ids = resolveBlockIds(blockName)
        if (!ids.length) continue
        const b = nearestVisible(ids, SCENE_RESOURCE_R)
        if (b) {
          const d = pos.distanceTo(b.position)
          notable[label] = { dir: compass(b.position.x - pos.x, b.position.z - pos.z), dist: +d.toFixed(1) }
        }
      }
    } catch (e) {}

    const held = bot.heldItem ? `${bot.heldItem.name} x${bot.heldItem.count}` : 'nothing'
    const resPhrases = Object.entries(notable).map(([k, v]) => `${k} ${v.dir} ~${Math.round(v.dist)}`)
    const around = spatial3D(bot)
    const veins = veinScan(bot, sceneFill)
    const oh = overheadCover()
    const ws = waterState(bot)
    const heard = hearSummary(45000)
    let dim = ''
    try {
      const bl = bot.world.getBlockLight ? bot.world.getBlockLight(pos.floored()) : null
      if (oh && !oh.sky && bl != null && bl < 8) dim = `Dim (light ${bl}). `
    } catch (e) {}
    let bodyAlert = ''
    if (ws) {
      if (ws.buried) bodyAlert = '⚠ BURIED — head inside solid, SUFFOCATING; dig out NOW. '
      else if (ws.inLava) bodyAlert = '⚠ IN LAVA. '
      else if (ws.submerged) bodyAlert = `⚠ SUBMERGED — drowning, O2 ${ws.oxygen}/20. `
      else if (ws.inWater) bodyAlert = `IN WATER${ws.current ? ' + CURRENT (being pushed)' : ''}${ws.oxygen < 20 ? `, O2 ${ws.oxygen}` : ''}. `
      else if (ws.current) bodyAlert = 'flowing water underfoot (current). '
    }
    const summary =
      bodyAlert +
      `Facing ${facing}. ` +
      `${biome ? biome + ' biome, ' : ''}${phase} (t=${tod}). ` +
      `HP ${bot.health}/20, food ${bot.food}/20, holding ${held}. ` +
      `Ahead: ${ahead ? ahead.name + ' @' + ahead.dist : 'open'}. ` +
      skyPhrase(oh) + dim +
      (around ? `Around: ${around}. ` : '') +
      (veins ? `Veins: ${veins}. ` : '') +
      (heard ? `Hear: ${heard}. ` : '') +
      `Entities: ${entSummary}. ` +
      (threats.length ? `THREATS: ${threats.slice(0, 4).map(t => `${t.name} ${t.dir} ${t.dist}`).join(', ')}. ` : '') +
      (resPhrases.length ? `Resources: ${resPhrases.join(', ')}.` : `No notable resources in ${SCENE_RESOURCE_R}.`)

    const payload = { summary, facing, biome, time, threats, spatial: around, veins, sky: oh, water: ws, hear: heard }
    if (verbose) { payload.entities = groups; payload.ahead = ahead; payload.resources = notable; payload.held = held; payload.spatial_old = spatialSummary(bot) }
    ok(res, payload)
  } catch (e) { err(res, e) }
})

let snapBrowser = null, snapPage = null, snapViewport = { width: 0, height: 0 }
async function getSnapBrowser () {
  const puppeteer = require('puppeteer-core')
  if (snapBrowser && snapBrowser.isConnected && snapBrowser.isConnected()) return snapBrowser
  const exe = [
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'
  ].find(p => { try { return fs.existsSync(p) } catch (e) { return false } })
  if (!exe) throw new Error('no Chrome/Edge executable found for headless screenshot')
  snapBrowser = await puppeteer.launch({
    executablePath: exe, headless: 'new',
    args: ['--use-gl=angle', '--use-angle=swiftshader', '--no-sandbox', '--disable-dev-shm-usage']
  })
  snapPage = null
  return snapBrowser
}
async function getSnapPage (w, h, fresh) {
  const browser = await getSnapBrowser()
  let warmed = false
  if (!snapPage || snapPage.isClosed() || fresh) {
    if (snapPage && !snapPage.isClosed()) { try { await snapPage.close() } catch (e) {} }
    snapPage = await browser.newPage()
    await snapPage.setViewport({ width: w, height: h }); snapViewport = { width: w, height: h }
    await snapPage.goto('http://localhost:' + VIEW_PORT, { waitUntil: 'networkidle2', timeout: 15000 })
    await new Promise(r => setTimeout(r, 6000))
    warmed = true
  } else if (snapViewport.width !== w || snapViewport.height !== h) {
    await snapPage.setViewport({ width: w, height: h }); snapViewport = { width: w, height: h }
  }
  return { page: snapPage, warmed }
}

app.get('/pov', (req, res) => {
  res.type('html').send(`<!doctype html><html><head><meta charset="utf-8"><title>claude-o-vision</title><style>
  html,body{margin:0;height:100%;overflow:hidden;background:#000;font-family:'Segoe UI',system-ui,sans-serif}
  iframe{position:absolute;inset:0;width:100%;height:100%;border:0}
  .hud{position:absolute;pointer-events:none;text-shadow:0 2px 3px rgba(0,0,0,.9);color:#fff}
  #top{top:10px;left:12px;font-size:20px;font-weight:600;background:rgba(0,0,0,.45);padding:6px 12px;border-radius:6px}
  #bars{left:50%;transform:translateX(-50%);bottom:14px;text-align:center;background:rgba(0,0,0,.45);padding:8px 16px;border-radius:8px;font-size:24px;line-height:1.25}
  #held{font-size:18px;opacity:.95;margin-top:2px}
  #caps{left:12px;bottom:14px;max-width:44%;font-size:17px;line-height:1.45}
  .cap{background:rgba(0,0,0,.55);margin-top:5px;padding:4px 10px;border-radius:5px;opacity:.95}
  .cap.chat{color:#aef3ae}.cap.event{color:#ffe9a8}
  #lv{color:#7CFC00;font-weight:700}
  </style></head><body>
  <iframe src="http://localhost:${VIEW_PORT}"></iframe>
  <div class="hud" id="top">…</div>
  <div class="hud" id="caps"></div>
  <div class="hud" id="bars"><div id="hf">…</div><div id="held"></div></div>
  <script>
  const $=id=>document.getElementById(id)
  const compass=y=>{const d=['S','SW','W','NW','N','NE','E','SE'];return d[Math.round(((y%6.283)+6.283)%6.283/0.785)%8]}
  async function state(){try{
    const s=await (await fetch('/state')).json(); if(!s.ok)return
    const hearts='\\u2764'.repeat(Math.max(0,Math.round(s.health/2)))+'\\u2661'.repeat(Math.max(0,10-Math.round(s.health/2)))
    const food='\\uD83C\\uDF57'.repeat(Math.max(0,Math.round(s.food/2)))
    $('hf').innerHTML='<span style="color:#ff5555">'+hearts+'</span>&nbsp;&nbsp;<span id="lv">Lv '+(s.xpLevel??'?')+'</span>&nbsp;&nbsp;'+food
    $('held').textContent=(s.held?s.held.name.replaceAll('_',' '):'empty hand')
    $('top').textContent='${USERNAME} @ '+Math.floor(s.pos.x)+', '+Math.floor(s.pos.y)+', '+Math.floor(s.pos.z)+'  facing '+compass(s.yaw)
  }catch(e){}}
  let evCur=null,chCur=null
  async function caps(){try{
    const lines=[]
    const ev=await (await fetch('/events?since='+(evCur??999999999))).json()
    if(ev.ok){if(evCur!==null)for(const e of (ev.events||[]))lines.push(['event','\\u2699 '+(e.kind?e.kind+' \\u2014 ':'')+(e.msg||'')]);evCur=ev.cursor}
    const ch=await (await fetch('/chatlog?since='+(chCur??999999999))).json()
    if(ch.ok){if(chCur!==null)for(const m of (ch.messages||[]))lines.push(['chat','<'+m.from+'> '+m.msg]);chCur=ch.cursor}
    for(const [k,t] of lines){const d=document.createElement('div');d.className='cap '+k;d.textContent=t;$('caps').appendChild(d);setTimeout(()=>d.remove(),9000)}
    while($('caps').children.length>5)$('caps').firstChild.remove()
  }catch(e){}}
  setInterval(state,500);state();setInterval(caps,1000)
  </script></body></html>`)
})

let recPage = null, recorder = null, recPath = null, recStart = 0
function findFfmpeg () {
  const local = path.join(__dirname, 'tools', 'ffmpeg', 'bin', 'ffmpeg.exe')
  if (fs.existsSync(local)) return local
  return undefined
}
app.get('/record', async (req, res) => {
  try {
    if (req.query.on === '1') {
      if (recorder) return err(res, new Error('already recording ' + recPath + ' — /record?on=0 first'))
      const w = Math.min(1920, Math.max(640, parseInt(req.query.w || '1280', 10)))
      const h = Math.min(1080, Math.max(360, parseInt(req.query.h || '720', 10)))
      const label = (req.query.label || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40)
      const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
      fs.mkdirSync(path.join(__dirname, 'recordings'), { recursive: true })
      recPath = path.join(__dirname, 'recordings', stamp + (label ? '-' + label : '') + '.webm')
      const browser = await getSnapBrowser()
      recPage = await browser.newPage()
      await recPage.setViewport({ width: w, height: h })
      await recPage.goto('http://localhost:' + CTRL_PORT + '/pov', { waitUntil: 'networkidle2', timeout: 20000 })
      await new Promise(r => setTimeout(r, 6000))
      recorder = await recPage.screencast({ path: recPath, ffmpegPath: findFfmpeg() })
      recStart = Date.now()
      emitEvent('record', 'rolling: ' + recPath + ' (' + w + 'x' + h + ')')
      ok(res, { recording: recPath, width: w, height: h })
    } else if (req.query.on === '0') {
      if (!recorder) return err(res, new Error('not recording'))
      await recorder.stop()
      try { await recPage.close() } catch (e) {}
      const out = recPath, secs = Math.round((Date.now() - recStart) / 1000)
      recorder = null; recPage = null; recPath = null
      const size = (() => { try { return Math.round(fs.statSync(out).size / 1048576 * 10) / 10 } catch (e) { return null } })()
      emitEvent('record', 'cut: ' + out + ' (' + secs + 's, ' + size + 'MB)')
      ok(res, { saved: out, seconds: secs, sizeMB: size })
    } else {
      ok(res, recorder
        ? { recording: recPath, seconds: Math.round((Date.now() - recStart) / 1000) }
        : { recording: false, ffmpeg: findFfmpeg() || 'PATH (not verified)', hint: '/record?on=1&label=raid' })
    }
  } catch (e) {
    try { if (recorder) await recorder.stop() } catch (_) {}
    try { if (recPage && !recPage.isClosed()) await recPage.close() } catch (_) {}
    recorder = null; recPage = null
    err(res, e)
  }
})

app.get('/snapshot', async (req, res) => {
  try {
    const outPath = path.join(process.cwd(), 'snapshot.png')
    const w = Math.min(1280, Math.max(160, parseInt(req.query.w || '800', 10)))
    const h = Math.min(720, Math.max(120, parseInt(req.query.h || '600', 10)))
    const settle = Math.min(8000, Math.max(200, parseInt(req.query.wait || '900', 10)))
    const { page, warmed } = await getSnapPage(w, h, req.query.fresh === '1')
    await new Promise(r => setTimeout(r, settle))
    await page.screenshot({ path: outPath })
    ok(res, { saved: outPath, width: w, height: h, warmShot: !warmed, note: 'read the PNG to view it' })
    try { emitEvent('snapshot', 'wrote ' + outPath) } catch (e) {}
  } catch (e) {
    try { if (snapPage && !snapPage.isClosed()) { await snapPage.close() } } catch (_) {}
    snapPage = null
    err(res, new Error('snapshot failed: ' + (e.message || String(e))))
  }
})

function gazeRegion(u, v) {
  const vert = v > 0.4 ? 'high ' : v < -0.4 ? 'low ' : ''
  return vert + (u < -0.33 ? 'left' : u > 0.33 ? 'right' : 'center')
}
function gazeNarrate(sweep) {
  const groups = {}
  for (const h of sweep.hits) {
    const t = h.name.replace('deepslate_', '')
    const g = groups[t] || (groups[t] = { count: 0, min: Infinity, max: 0, sumU: 0, sumV: 0 })
    g.count++; g.sumU += h.u; g.sumV += h.v
    if (h.dist < g.min) g.min = h.dist
    if (h.dist > g.max) g.max = h.dist
  }
  const notable = (n) => n.endsWith('_ore') || n.includes('water') || n.includes('lava') ||
    ['chest', 'furnace', 'crafting_table', 'torch', 'spawner', 'rail', 'door', 'ladder'].some(k => n.includes(k))
  const entries = Object.entries(groups).sort((a, b) => b[1].count - a[1].count)
  const phrase = ([name, g]) => {
    const where = gazeRegion(g.sumU / g.count, g.sumV / g.count)
    const span = Math.round(g.min) === Math.round(g.max) ? `~${Math.round(g.min)}` : `${Math.round(g.min)}–${Math.round(g.max)}`
    return `${name} ${where} ${span} out${g.count >= sweep.rays * 0.3 ? ' (fills much of the view)' : ''}`
  }
  const phrases = []
  for (const e of entries.filter(e => !notable(e[0])).slice(0, 3)) phrases.push(phrase(e))
  for (const e of entries.filter(e => notable(e[0])).slice(0, 6)) phrases.push(phrase(e))
  const buckets = {}
  for (const m of sweep.misses) { const r = gazeRegion(m.u, m.v); buckets[r] = (buckets[r] || 0) + 1 }
  const openings = Object.entries(buckets).sort((a, b) => b[1] - a[1]).filter(([, c]) => c >= 3).slice(0, 3).map(([r]) => r)
  if (openings.length) phrases.push(`nothing within ${sweep.maxDist} ${openings.join(', ')} — open space there`)
  const surfaces = entries.map(([name, g]) => ({ name, rays: g.count, nearest: +g.min.toFixed(1) }))
  return { phrases, surfaces, openings }
}

function terrainClass(name) {
  if (/_ore$|^ancient_debris$/.test(name)) return 'stone'
  if (/chest|barrel|furnace|shulker|spawner/.test(name)) return 'structure'
  if (/planks|cobble|brick|glass|door|fence|stairs|slab|wall|torch|ladder/.test(name)) return 'structure'
  if (/_log$|_wood$|_leaves$|sapling|mushroom_block/.test(name)) return 'trees'
  if (/^grass_block$|^dirt$|podzol|farmland|mycelium|mud/.test(name)) return 'ground'
  if (/sand|gravel/.test(name)) return 'sand/gravel'
  if (/water/.test(name)) return 'water'
  if (/lava|magma/.test(name)) return 'lava'
  if (/snow|ice/.test(name)) return 'snow/ice'
  if (/stone|deepslate|granite|diorite|andesite|tuff|calcite|basalt|obsidian/.test(name)) return 'stone'
  return 'terrain'
}

app.get('/gaze', async (req, res) => {
  try {
    const dist = Math.min(256, Math.max(4, parseInt(req.query.dist || '24', 10)))
    const p = bot.entity.position
    if (req.query.at) {
      const [x, y, z] = String(req.query.at).split(',').map(Number)
      if (![x, y, z].every(Number.isFinite)) return err(res, new Error('at=x,y,z needs three numbers'))
      await bot.lookAt(new Vec3(x + 0.5, y + 0.5, z + 0.5), true)
    } else if (req.query.dir) {
      const d = String(req.query.dir).toLowerCase()
      const H = { n: [0, -1], ne: [1, -1], e: [1, 0], se: [1, 1], s: [0, 1], sw: [-1, 1], w: [-1, 0], nw: [-1, -1] }
      if (d === 'up') await bot.lookAt(p.offset(0.01, 13, 0.01), true)
      else if (d === 'down') await bot.lookAt(p.offset(0.01, -9, 0.01), true)
      else if (H[d]) await bot.lookAt(p.offset(H[d][0] * 10, 1.62, H[d][1] * 10), true)
      else return err(res, new Error('dir must be a compass point, up, or down'))
    }
    const sweep = raySweep({ maxDist: dist })
    for (const h of sweep.hits) { if (h.dist > 64) h.name = terrainClass(h.name) }
    const g = gazeNarrate(sweep)
    const pitch = bot.entity.pitch
    const tilt = pitch > 0.6 ? ' and up' : pitch > 0.25 ? ' and slightly up' : pitch < -0.6 ? ' and down' : pitch < -0.25 ? ' and slightly down' : ''
    const summary = `Looking ${yawToCompass(bot.entity.yaw)}${tilt} (${dist}-block sweep): ` +
      (g.phrases.length ? g.phrases.join('; ') : `no surface within ${dist} anywhere in view — wide open`) + '.'
    ok(res, { summary, dist, rays: sweep.rays, surfaces: g.surfaces, openings: g.openings, seenCells: SEEN.size })
  } catch (e) { err(res, e) }
})

app.get('/section', (req, res) => {
  try {
    const DIRS = { n: [0, -1], s: [0, 1], e: [1, 0], w: [-1, 0] }
    let dx, dz
    const dp = (req.query.dir || '').toLowerCase()
    if (DIRS[dp]) { [dx, dz] = DIRS[dp] }
    else { const yaw = bot.entity.yaw, sx = -Math.sin(yaw), cz = -Math.cos(yaw); if (Math.abs(sx) >= Math.abs(cz)) { dx = Math.sign(sx) || 1; dz = 0 } else { dx = 0; dz = Math.sign(cz) || 1 } }
    const dirName = dp || (dx ? (dx > 0 ? 'e' : 'w') : (dz > 0 ? 's' : 'n'))
    const len = Math.min(32, Math.max(4, parseInt(req.query.len || '16', 10)))
    const upR = Math.min(16, Math.max(2, parseInt(req.query.up || '8', 10)))
    const downR = Math.min(24, Math.max(2, parseInt(req.query.down || '12', 10)))
    const o = bot.entity.position.floored()
    const fill = airFlood({ radius: Math.max(len, upR, downR) + 6, cap: 20000 })

    const secGlyph = (n) => n.endsWith('_ore') ? '*' : n.includes('water') ? '~' : n.includes('lava') ? '!' : (glyphFor(n) === ' ' ? '#' : glyphFor(n))
    const ADJ = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]]
    const ores = []
    const rows = []
    for (let y = o.y + upR; y >= o.y - downR; y--) {
      let row = ''
      for (let d = -2; d <= len; d++) {
        const x = o.x + dx * d, z = o.z + dz * d
        if (d === 0 && (y === o.y || y === o.y + 1)) { row += '@'; continue }
        const k = ck(x, y, z)
        if (fill.cells.has(k)) { row += fill.liquid.has(k) ? '~' : ' '; continue }
        const b = bot.blockAt(new Vec3(x, y, z))
        const adj = ADJ.some(([ax, ay, az]) => fill.cells.has(ck(x + ax, y + ay, z + az)))
        if (!b || !adj) { row += '?'; continue }
        if (b.name.includes('lava')) { row += '!'; continue }
        if (b.boundingBox === 'block') {
          const gl = secGlyph(b.name)
          if (gl === '*') ores.push({ name: b.name.replace('deepslate_', '').replace('_ore', ''), d, dy: y - o.y, x, y, z })
          row += gl
        } else row += '?'
      }
      rows.push(`y${String(y).padStart(3)} ${row}`)
    }

    const cols = []
    for (let d = 0; d <= len; d++) {
      const x = o.x + dx * d, z = o.z + dz * d
      let lo = null, hi = null, water = false
      for (let y = o.y - downR; y <= o.y + upR; y++) {
        if (fill.cells.has(ck(x, y, z))) { if (lo === null) lo = y; hi = y; if (fill.liquid.has(ck(x, y, z))) water = true }
      }
      cols.push({ d, lo, hi, water })
    }
    const parts = []
    let sealedAt = null
    for (const c of cols) if (c.lo === null) { sealedAt = c.d; break }
    const open = cols.filter(c => c.lo !== null && (sealedAt === null || c.d < sealedAt))
    if (!open.length) parts.push(`sealed rock immediately ${dirName.toUpperCase()}`)
    else {
      const segs = []
      for (const c of open) {
        const label = c.lo === o.y - downR ? 'below-frame' : String(c.lo - o.y)
        if (segs.length && segs[segs.length - 1].label === label) segs[segs.length - 1].to = c.d
        else segs.push({ label, from: c.d, to: c.d, r: c.lo - o.y })
      }
      parts.push('floor: ' + segs.map(s => {
        const span = s.from === s.to ? `d${s.from}` : `d${s.from}–${s.to}`
        if (s.label === 'below-frame') return `drops below the frame at ${span}`
        return s.r === 0 ? `level ${span}` : `${s.r > 0 ? 'up' : 'down'} ${Math.abs(s.r)} at ${span}`
      }).join(', '))
      const rooms = open.map(c => c.hi - c.lo + 1)
      parts.push(`headroom ${Math.min(...rooms)}${Math.min(...rooms) === Math.max(...rooms) ? '' : '–' + Math.max(...rooms)}`)
      const wet = open.filter(c => c.water)
      if (wet.length) parts.push(`water at d${wet[0].d}${wet.length > 1 ? '–' + wet[wet.length - 1].d : ''}`)
      if (sealedAt !== null) parts.push(fill.capped ? `unresolved from d${sealedAt} (fill capped — could be rock or unexplored budget)` : `sealed from d${sealedAt}`)
      else if (cols[len].lo !== null) parts.push(`passage continues past d${len} (sensed)`)
      if (open.some(c => c.hi === o.y + upR)) parts.push('open above the frame in places')
    }
    const oreBest = {}
    for (const or of ores) if (!oreBest[or.name] || Math.abs(or.d) < Math.abs(oreBest[or.name].d)) oreBest[or.name] = or
    for (const or of Object.values(oreBest)) {
      parts.push(`${or.name} at d${or.d}, ${or.dy >= 0 ? or.dy + ' up' : Math.abs(or.dy) + ' down'}${canSeeBlock(new Vec3(or.x, or.y, or.z), 40) ? '' : ' (sensed)'}`)
    }
    if (fill.capped) parts.push('(large open volume — the sensed fill hit its cap; fog beyond is budget, not rock)')

    const summary = `Section ${dirName.toUpperCase()} from (${o.x},${o.y},${o.z}): ` + parts.join('; ') + '.'
    ok(res, {
      summary, dir: dirName, len, up: upR, down: downR,
      legend: '@=you  space=air(connected/sensed)  ~=water !=lava *=ORE #=rock .=soil T=wood ==built ?=unknown(sealed or beyond)',
      orientation: `left column is 2 behind you, '@' column is you, rightward = ${dirName.toUpperCase()}; rows top->bottom = y${o.y + upR}->y${o.y - downR}`,
      grid: rows.join('\n'), ores: Object.values(oreBest), capped: fill.capped
    })
  } catch (e) { err(res, e) }
})

app.get('/passages', (req, res) => {
  try {
    const radius = Math.min(32, Math.max(8, parseInt(req.query.radius || '20', 10)))
    const o = bot.entity.position.floored()
    const fill = airFlood({ radius, cap: 15000 })
    const dirs = {}
    let contUp = false, contDown = false
    for (const k of fill.cells) {
      const [x, y, z] = k.split(',').map(Number)
      const ddx = x - o.x, ddy = y - o.y, ddz = z - o.z
      if (Math.max(Math.abs(ddx), Math.abs(ddz)) >= radius) {
        const c = compass(ddx, ddz)
        const g = dirs[c] || (dirs[c] = { cells: 0, loY: Infinity, hiY: -Infinity })
        g.cells++; if (y < g.loY) g.loY = y; if (y > g.hiY) g.hiY = y
        if (!g.sampleFloor) {
          const fb = bot.blockAt(new Vec3(x, y - 1, z))
          const hasFloor = !!(fb && fb.boundingBox === 'block')
          if (!g.sample || hasFloor) { g.sample = { x, y, z }; g.sampleFloor = hasFloor }
        }
      }
      if (ddy >= radius) contUp = true
      if (ddy <= -radius) contDown = true
    }
    const parts = Object.entries(dirs).sort((a, b) => b[1].cells - a[1].cells)
      .map(([c, g]) => `${c} (around y${g.loY}${g.hiY !== g.loY ? '–' + g.hiY : ''}${g.sample ? `, walk-to ${g.sample.x},${g.sample.y},${g.sample.z}` : ''})`)
    let summary
    if (fill.capped) summary = `large connected volume — air exceeds the ${radius}-block scan (outdoors or a big cavern); exits seen so far: ${parts.join(', ') || 'everywhere'}`
    else if (!parts.length && !contUp && !contDown) summary = `closed pocket — no connected air leaves a ${radius}-block radius; digging is the only way on`
    else summary = 'air continues ' + [...parts, contUp ? `UP past +${radius}` : null, contDown ? `DOWN past -${radius}` : null].filter(Boolean).join(', ') + ' (sensed — connectivity, not eyesight)'
    ok(res, { summary, radius, exits: dirs, up: contUp, down: contDown, cells: fill.cells.size, capped: fill.capped })
  } catch (e) { err(res, e) }
})

app.get('/use', async (req, res) => {
  try {
    const p = new Vec3(Math.floor(parseFloat(req.query.x)), Math.floor(parseFloat(req.query.y)), Math.floor(parseFloat(req.query.z)))
    if (![p.x, p.y, p.z].every(Number.isFinite)) return err(res, new Error('x, y, z required'))
    const b = bot.blockAt(p)
    if (!b) return err(res, new Error('block not loaded'))
    if (req.query.item) {
      const it = bot.inventory.items().find(i => i.name === String(req.query.item))
      if (!it) return err(res, new Error('not carrying ' + req.query.item))
      await bot.equip(it, 'hand')
    }
    const eyeDist = bot.entity.position.offset(0, 1.62, 0).distanceTo(p.offset(0.5, 0.5, 0.5))
    if (eyeDist > 4.2) await bot.pathfinder.goto(new goals.GoalNear(p.x, p.y, p.z, 2))
    await bot.lookAt(p.offset(0.5, 0.5, 0.5), true)
    await bot.activateBlock(b)
    ok(res, { used: b.name, at: round(p) })
  } catch (e) { err(res, e) }
})

app.get('/dig_tunnel', async (req, res) => {
  try {
    const dir = String(req.query.dir || 'n').toLowerCase()
    const DIRS = { n: [0, -1], s: [0, 1], e: [1, 0], w: [-1, 0] }
    const step = DIRS[dir]
    if (!step) return err(res, new Error('dir must be n, s, e, or w'))
    const len = Math.max(1, Math.min(32, parseInt(req.query.len || '4', 10)))
    const torchEvery = Math.max(0, parseInt(req.query.torch || '0', 10))
    const keepGoing = req.query.until_clear === '1'
    const [dx, dz] = step
    const torch = bot.inventory.items().find(i => i.name === 'torch')

    const isSolid = (p) => {
      const b = bot.blockAt(p)
      return !!(b && b.boundingBox === 'block' && !b.name.includes('chest') && !b.name.includes('shulker') && b.name !== 'bedrock')
    }
    const isHazard = (p) => { const b = bot.blockAt(p); return !!(b && (b.name.includes('lava') || b.name.includes('water'))) }
    const tryDig = async (p) => {
      const b = bot.blockAt(p)
      if (!b || b.name === 'air' || b.boundingBox === 'empty') return
      if (b.name === 'bedrock' || b.name.includes('chest')) throw new Error('refusing to dig ' + b.name + ' at ' + vecStr(p))
      await equipPickFor(b.name)
      await bot.dig(b)
      await new Promise(r => setTimeout(r, 150))
      const nb = bot.blockAt(p)
      if (nb && nb.boundingBox === 'block' && !blockTransparent(nb)) {
        if (nb.name === 'gravel' || nb.name === 'sand') { await equipPickFor(nb.name); await bot.dig(nb) }
        else throw new Error('block remained at ' + vecStr(p) + ': ' + nb.name)
      }
    }

    let dugSteps = 0, torchesPlaced = 0, stoppedReason = null
    for (let i = 1; i <= len; i++) {
      const o = bot.entity.position.floored()
      const feet = new Vec3(o.x + dx, o.y, o.z + dz)
      const head = new Vec3(o.x + dx, o.y + 1, o.z + dz)
      const floor = new Vec3(o.x + dx, o.y - 1, o.z + dz)
      if (isHazard(feet) || isHazard(head)) { stoppedReason = 'fluid ahead at ' + vecStr(feet); break }
      if (keepGoing && i > 1 && !isSolid(feet) && !isSolid(head)) { stoppedReason = 'broke into open air'; break }
      if (isSolid(head)) await tryDig(head)
      if (isSolid(feet)) await tryDig(feet)
      if (!isSolid(floor)) {
        const fillItem = bot.inventory.items().find(it => it.name === 'cobblestone' || it.name === 'dirt' || it.name === 'cobbled_deepslate')
        const belowFloor = bot.blockAt(floor.offset(0, -1, 0))
        if (fillItem && belowFloor && belowFloor.boundingBox === 'block') {
          await bot.equip(fillItem, 'hand')
          await bot.lookAt(floor.offset(0.5, 0.5, 0.5), true)
          await bot.placeBlock(belowFloor, new Vec3(0, 1, 0))
        }
      }
      await nudgeInto(feet, false)
      dugSteps++
      if (torchEvery > 0 && i % torchEvery === 0 && torch) {
        const curTorch = bot.inventory.items().find(it => it.name === 'torch')
        const wall = bot.blockAt(o.offset(-dx, 1, -dz)) || bot.blockAt(o.offset(dx === 0 ? 1 : 0, 1, dz === 0 ? 1 : 0))
        if (curTorch && wall && wall.boundingBox === 'block') {
          try { await bot.equip(curTorch, 'hand'); await bot.placeBlock(wall, new Vec3(dx === 0 ? -1 : 0, 0, dz === 0 ? -1 : 0)); torchesPlaced++ } catch {}
        }
      }
    }
    ok(res, { dugSteps, torchesPlaced, stoppedReason, pos: round(bot.entity.position) })
  } catch (e) { err(res, e) }
})

app.get('/dig_stair', async (req, res) => {
  try {
    const dir = String(req.query.dir || 'n').toLowerCase()
    const DIRS = { n: [0, -1], s: [0, 1], e: [1, 0], w: [-1, 0] }
    const step = DIRS[dir]
    if (!step) return err(res, new Error('dir must be n, s, e, or w'))
    const rawMode = req.query.mode || req.query.dir_mode
    const mode = (rawMode === 'down' || rawMode === 'descend') ? 'down' : 'up'
    const steps = Math.max(1, Math.min(24, parseInt(req.query.steps || '4', 10)))
    const [dx, dz] = step

    const isSolid = (p) => {
      const b = bot.blockAt(p)
      return !!(b && b.boundingBox === 'block' && !b.name.includes('chest') && !b.name.includes('shulker') && b.name !== 'bedrock')
    }
    const isHazard = (p) => { const b = bot.blockAt(p); return !!(b && (b.name.includes('lava') || b.name.includes('water'))) }
    const tryDig = async (p) => {
      const b = bot.blockAt(p)
      if (!b || b.name === 'air' || b.boundingBox === 'empty') return
      if (b.name === 'bedrock' || b.name.includes('chest')) throw new Error('refusing to dig ' + b.name + ' at ' + vecStr(p))
      await equipPickFor(b.name)
      await bot.dig(b)
      await new Promise(r => setTimeout(r, 150))
      const nb = bot.blockAt(p)
      if (nb && nb.boundingBox === 'block' && !blockTransparent(nb)) {
        if (nb.name === 'gravel' || nb.name === 'sand') { await equipPickFor(nb.name); await bot.dig(nb) }
        else throw new Error('block remained at ' + vecStr(p) + ': ' + nb.name)
      }
    }

    let completed = 0, stoppedReason = null
    for (let i = 1; i <= steps; i++) {
      const o = bot.entity.position.floored()
      if (mode === 'up') {
        const target = new Vec3(o.x + dx, o.y + 1, o.z + dz)
        const cells = [
          new Vec3(o.x, o.y + 2, o.z),
          new Vec3(target.x, o.y, target.z),
          new Vec3(target.x, o.y + 1, target.z),
          new Vec3(target.x, o.y + 2, target.z)
        ]
        if (cells.some(isHazard)) { stoppedReason = 'fluid on stair at ' + vecStr(target); break }
        for (const c of cells) if (isSolid(c)) await tryDig(c)
        if (!await nudgeInto(target, true)) { stoppedReason = 'could not climb onto ' + vecStr(target); break }
      } else {
        const target = new Vec3(o.x + dx, o.y - 1, o.z + dz)
        const cells = [
          new Vec3(target.x, target.y, target.z),
          new Vec3(target.x, target.y + 1, target.z),
          new Vec3(target.x, target.y + 2, target.z)
        ]
        if (cells.some(isHazard)) { stoppedReason = 'fluid on stair at ' + vecStr(target); break }
        for (const c of cells) if (isSolid(c)) await tryDig(c)
        if (!isSolid(target.offset(0, -1, 0))) {
          const fillItem = bot.inventory.items().find(it => it.name === 'cobblestone' || it.name === 'dirt' || it.name === 'cobbled_deepslate')
          const below = bot.blockAt(target.offset(0, -2, 0))
          if (fillItem && below && below.boundingBox === 'block') {
            await bot.equip(fillItem, 'hand')
            await bot.lookAt(target.offset(0.5, -0.5, 0.5), true)
            await bot.placeBlock(below, new Vec3(0, 1, 0))
          }
        }
        if (!await nudgeInto(target, false)) { stoppedReason = 'could not descend to ' + vecStr(target); break }
      }
      completed++
    }
    ok(res, { mode, completed, stoppedReason, pos: round(bot.entity.position) })
  } catch (e) { err(res, e) }
})

app.get('/build', async (req, res) => {
  try {
    const type = String(req.query.type || '')
    const x = Math.floor(parseFloat(req.query.x)), y = Math.floor(parseFloat(req.query.y)), z = Math.floor(parseFloat(req.query.z))
    if (![x, y, z].every(Number.isFinite)) return err(res, new Error('x, y, z required'))
    const material = req.query.material ? String(req.query.material) : null
    const face = req.query.face ? String(req.query.face).toUpperCase() : null
    const orient = req.query.orient ? String(req.query.orient).toLowerCase() : null

    const hasItem = (n) => !!bot.inventory.items().find(it => it.name === n)
    const woodMats = ['oak_planks', 'spruce_planks', 'birch_planks', 'jungle_planks', 'acacia_planks', 'dark_oak_planks', 'cherry_planks', 'mangrove_planks', 'cobblestone', 'stone_bricks']
    const findWood = () => material ? [material] : woodMats.filter(hasItem)
    const findDoor = () => material ? [material] : bot.inventory.items().filter(it => it.name.endsWith('_door') && !it.name.includes('iron')).map(it => it.name)
    const findTorch = () => material ? [material] : ['torch', 'soul_torch']
    const findBed = () => material ? [material] : bot.inventory.items().filter(it => it.name.endsWith('_bed')).map(it => it.name)

    const placed = [], skipped = [], failed = [], missing = new Set()
    const record = (r, cell) => {
      if (!r) { failed.push(cell); return }
      if (r.skipped) skipped.push(cell)
      else if (r.done) placed.push(cell)
      else { if (r.noItem) missing.add(cell.want); failed.push(cell) }
    }

    if (type === 'doorway') {
      const m = findDoor()
      if (!m.length) return err(res, new Error('no door in inventory'))
      const r = await macroPlaceAt(Vec3, x, y, z, m)
      record(r, { x, y, z, want: m[0] })
    } else if (type === 'torch_line') {
      const n = Math.max(1, Math.min(24, parseInt(req.query.count || '3', 10)))
      const spacing = Math.max(1, Math.min(8, parseInt(req.query.spacing || '4', 10)))
      const DIRS = { n: [0, -1], s: [0, 1], e: [1, 0], w: [-1, 0] }
      const d = DIRS[(orient || 'e')[0]] || [1, 0]
      const m = findTorch()
      for (let i = 0; i < n; i++) {
        const cx = x + d[0] * i * spacing, cz = z + d[1] * i * spacing
        record(await macroPlaceAt(Vec3, cx, y, cz, m), { x: cx, y, z: cz, want: m[0] })
      }
    } else if (type === 'bed') {
      const m = findBed()
      if (!m.length) return err(res, new Error('no bed in inventory'))
      const head = (face === 'N') ? [0, -1] : (face === 'S') ? [0, 1] : (face === 'W') ? [-1, 0] : [1, 0]
      const foot = [x, y, z], hd = [x + head[0], y, z + head[1]]
      const footItem = bot.inventory.items().find(it => m.includes(it.name))
      const below = bot.blockAt(new Vec3(foot[0], foot[1] - 1, foot[2]))
      if (!footItem) { missing.add(m[0]); failed.push({ x: foot[0], y: foot[1], z: foot[2], want: m[0] }) }
      else if (!below || below.boundingBox !== 'block') { failed.push({ x: foot[0], y: foot[1], z: foot[2], want: footItem.name, reason: 'no support below' }) }
      else {
        try {
          await bot.pathfinder.goto(new goals.GoalNear(foot[0], foot[1], foot[2], 3))
          await bot.equip(footItem, 'hand')
          await bot.lookAt(new Vec3(hd[0] + 0.5, hd[1] + 0.2, hd[2] + 0.5), true)
          await bot.placeBlock(below, new Vec3(0, 1, 0))
          placed.push({ x: foot[0], y: foot[1], z: foot[2], part: 'foot' }, { x: hd[0], y: hd[1], z: hd[2], part: 'head' })
        } catch (e) { failed.push({ x: foot[0], y: foot[1], z: foot[2], want: footItem.name, error: e.message }) }
      }
    } else if (type === 'shelter') {
      const w = Math.max(3, Math.min(9, parseInt(req.query.w || '5', 10)))
      const d = Math.max(3, Math.min(9, parseInt(req.query.d || '5', 10)))
      const h = Math.max(2, Math.min(4, parseInt(req.query.h || '3', 10)))
      const wm = findWood()
      if (!wm.length) return err(res, new Error('no wall/roof material in inventory'))
      const doorSide = (face || 'S')[0].toUpperCase()
      const doorCoord = doorSide === 'N' ? [x + Math.floor(w / 2), z]
        : doorSide === 'W' ? [x, z + Math.floor(d / 2)]
        : doorSide === 'E' ? [x + w - 1, z + Math.floor(d / 2)]
        : [x + Math.floor(w / 2), z + d - 1]
      const isDoorCell = (px, pz) => px === doorCoord[0] && pz === doorCoord[1]
      for (let ix = 0; ix < w; ix++) for (let iz = 0; iz < d; iz++) {
        const px = x + ix, pz = z + iz
        const border = (ix === 0 || ix === w - 1 || iz === 0 || iz === d - 1)
        if (border) {
          for (let iy = 0; iy < h; iy++) {
            const py = y + iy
            if (isDoorCell(px, pz) && iy < 2) continue
            record(await macroPlaceAt(Vec3, px, py, pz, wm), { x: px, y: py, z: pz, want: wm[0] })
          }
        }
        const ry = y + h
        record(await macroPlaceAt(Vec3, px, ry, pz, wm, false), { x: px, y: ry, z: pz, want: wm[0] })
      }
      const dm = findDoor()
      if (dm.length) {
        record(await macroPlaceAt(Vec3, doorCoord[0], y, doorCoord[1], dm), { x: doorCoord[0], y, z: doorCoord[1], want: dm[0] })
      }
      const tm = findTorch()
      const tx = x + Math.floor(w / 2), tz = z + Math.floor(d / 2)
      record(await macroPlaceAt(Vec3, tx, y, tz, tm), { x: tx, y, z: tz, want: tm[0] })
    } else {
      return err(res, new Error('unknown build type: ' + type + ' (try shelter, doorway, torch_line, bed)'))
    }

    ok(res, {
      type,
      placedCount: placed.length,
      skippedCount: skipped.length,
      failedCount: failed.length,
      missing: [...missing],
      placed,
      skipped,
      failed: failed.slice(0, 12)
    })
  } catch (e) { err(res, e) }
})

app.get('/climb', async (req, res) => {
  try {
    const dir = String(req.query.dir || 'n').toLowerCase()
    const DIRS = { n: [0, -1], s: [0, 1], e: [1, 0], w: [-1, 0] }
    const step = DIRS[dir]
    if (!step) return err(res, new Error('dir must be n, s, e, or w'))
    const rawMode = req.query.mode || req.query.dir_mode
    const mode = (rawMode === 'down' || rawMode === 'descend') ? 'down' : 'up'
    const steps = Math.max(1, Math.min(16, parseInt(req.query.steps || '4', 10)))
    const [dx, dz] = step

    const isSolid = (p) => { const b = bot.blockAt(p); return !!(b && b.boundingBox === 'block' && !blockTransparent(b)) }
    const isClear = (p) => { const b = bot.blockAt(p); return !b || b.name === 'air' || blockTransparent(b) }
    const placeBlockAt = async (pos, ref, face) => {
      const it = bot.inventory.items().find(k => k.name === 'cobblestone' || k.name === 'dirt')
      if (!it) throw new Error('out of cobblestone/dirt to build stairs')
      await bot.equip(it, 'hand')
      await bot.lookAt(pos.offset(0.5, 0.5, 0.5), true)
      await bot.placeBlock(ref, face)
    }

    let completed = 0, stoppedReason = null
    for (let i = 1; i <= steps; i++) {
      const o = bot.entity.position.floored()
      if (mode === 'up') {
        const tread = new Vec3(o.x + dx, o.y, o.z + dz)
        const dest = new Vec3(o.x + dx, o.y + 1, o.z + dz)
        if (!isClear(dest) || !isClear(dest.offset(0, 1, 0)) || !isClear(o.offset(0, 2, 0))) {
          stoppedReason = 'headroom blocked at ' + vecStr(dest); break
        }
        if (!isSolid(tread)) {
          const prevFloor = bot.blockAt(o.offset(0, -1, 0))
          if (!prevFloor || prevFloor.boundingBox !== 'block') { stoppedReason = 'no anchor block for step'; break }
          await placeBlockAt(tread, prevFloor, new Vec3(dx, 0, dz))
        }
        if (!await nudgeInto(dest, true)) { stoppedReason = 'could not step up onto ' + vecStr(dest); break }
      } else {
        const dest = new Vec3(o.x + dx, o.y - 1, o.z + dz)
        if (!isClear(dest) || !isClear(dest.offset(0, 1, 0))) {
          stoppedReason = 'path blocked below at ' + vecStr(dest); break
        }
        const under = dest.offset(0, -1, 0)
        if (!isSolid(under)) {
          const anchor = bot.blockAt(o.offset(0, -1, 0))
          if (anchor && anchor.boundingBox === 'block') {
            try { await placeBlockAt(under, anchor, new Vec3(dx, 0, dz)) } catch {}
          }
        }
        if (!await nudgeInto(dest, false)) { stoppedReason = 'could not step down to ' + vecStr(dest); break }
      }
      completed++
    }
    ok(res, { mode, completed, stoppedReason, pos: round(bot.entity.position) })
  } catch (e) { err(res, e) }
})

app.get('/gather', (req, res) => {
  try {
    const rawKind = String(req.query.kind || req.query.name || 'oak_log')
    const count = Math.max(1, Math.min(64, parseInt(req.query.count || '8', 10)))
    const radius = Math.max(8, Math.min(96, parseInt(req.query.radius || '48', 10)))
    const ids = resolveBlockIds(rawKind)
    if (!ids.length) return err(res, new Error('unknown block/kind: ' + rawKind))
    const isWood = /log|wood|stem/.test(rawKind)
    const { id } = jobs.start(`gather ${count} ${rawKind}`, async (job) => {
      if (isWood && forestryMoves) {
        bot.pathfinder.setMovements(forestryMoves)
        console.log('[gather] forestry profile active (may clear leaves/logs only)')
      }
      let gathered = 0, stalls = 0
      const tried = new Set()
      try {
        while (gathered < count && !job.cancelled) {
          const here = bot.entity.position
          const cands = bot.findBlocks({ matching: ids, maxDistance: radius, count: 64 })
            .filter(p => !tried.has(`${p.x},${p.y},${p.z}`))
            .filter(p => {
              const dy = p.y - here.y
              return dy <= GATHER_MAX_RISE && dy >= -GATHER_MAX_DROP
            })
            .sort((a, b) => here.distanceTo(a) - here.distanceTo(b))
          if (!cands.length) { job.progress(`found 0 more ${rawKind} within ${radius} (got ${gathered}/${count})`); break }
          const targetPos = cands[0]
          tried.add(`${targetPos.x},${targetPos.y},${targetPos.z}`)
          const blk = bot.blockAt(targetPos)
          if (!blk || blk.name === 'air') continue
          job.progress(`${gathered}/${count}: moving to ${blk.name} at (${targetPos.x},${targetPos.y},${targetPos.z})`)
          try {
            await collectSafely(blk)
            gathered++
            stalls = 0
            job.progress(`${gathered}/${count} gathered`)
          } catch (e) {
            stalls++
            job.progress(`${gathered}/${count} (skipping unreachable ${blk.name}: ${(e.message || '').slice(0, 40)})`)
            if (stalls >= 8) break
          }
        }
      } finally {
        if (isWood && considerateMoves) {
          bot.pathfinder.setMovements(considerateMoves)
          console.log('[gather] restored considerate profile')
        }
      }
      return { gathered, requested: count, kind: rawKind }
    })
    ok(res, { job: id, kind: rawKind, count, radius })
  } catch (e) { err(res, e) }
})

app.listen(CTRL_PORT, BIND_HOST, () => {
  console.log(`[ctrl] listening on http://${BIND_HOST}:${CTRL_PORT}`)
})
