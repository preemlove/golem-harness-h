#!/usr/bin/env node
// Block-entity stand-ins for prismarine-viewer's runtime blocksStates (2026-07-20).
//
// Chests and banners are block ENTITIES — their models live outside blockstate JSON, so the
// viewer ships them as empty models (elements: []) and they render invisible. Mansion loot
// rooms need visible chests. This script writes simple cube/panel stand-ins into
// public/blocksStates/1.21.11.json, borrowing atlas texture refs from donor blocks
// (chest → oak_planks, ender_chest → obsidian, banners → their wool color).
//
// blocksStates is RUNTIME-FETCHED by the browser — no webpack rebuild needed. But npm
// reinstall wipes it: the file is part of the viewer backup mirror (install-viewer.sh).
// Idempotent: overwrites exactly the keys it owns, tagged _standin.
//
// Usage: node tools/blockstates-standins.js [path-to-blocksStates.json]

const fs = require('fs')
const path = require('path')

const DEFAULT_TARGET = path.join(
  __dirname, '..', 'node_modules', 'prismarine-viewer', 'public', 'blocksStates', '1.21.11.json'
)
const ALLOWED_ROOT = path.resolve(__dirname, '..')

function resolveTargetPath (rawArg) {
  const resolved = path.resolve(process.cwd(), rawArg || DEFAULT_TARGET)
  const root = path.parse(resolved).root
  if (!resolved || resolved === root || resolved.endsWith(path.sep)) {
    throw new Error(`refusing invalid target path: ${resolved}`)
  }
  if (path.extname(resolved).toLowerCase() !== '.json') {
    throw new Error(`target file must have a .json extension: ${resolved}`)
  }
  const relFromRoot = path.relative(ALLOWED_ROOT, resolved)
  if (relFromRoot.startsWith('..') || path.isAbsolute(relFromRoot)) {
    throw new Error(`target path escapes project root (${ALLOWED_ROOT}): ${resolved}`)
  }
  return resolved
}

function safeLstat (filePath) {
  try {
    return fs.lstatSync(filePath)
  } catch (e) {
    if (e && (e.code === 'ENOENT' || e.code === 'ELOOP')) return null
    throw e
  }
}

function main () {
  const target = resolveTargetPath(process.argv[2])

  const targetStat = safeLstat(target)
  if (targetStat && targetStat.isSymbolicLink()) {
    throw new Error(`refusing to write through symlinked target: ${target}`)
  }
  if (targetStat && targetStat.isDirectory()) {
    throw new Error(`target path is a directory, expected a JSON file: ${target}`)
  }

  let bs
  try {
    bs = JSON.parse(fs.readFileSync(target, 'utf8'))
  } catch (e) {
    throw new Error(`failed to read/parse blocksStates JSON at ${target}: ${e.message}`)
  }

  function faceTextures (donorName) { // per-face texture refs from a donor full-cube block
    const el = bs[donorName]?.variants?.['']?.model?.elements?.[0]
    if (!el || !el.faces) throw new Error('donor block missing or empty: ' + donorName)
    const out = {}
    for (const [face, spec] of Object.entries(el.faces)) out[face] = spec.texture
    return out
  }

  function boxModel (donorName, from, to) {
    const tex = faceTextures(donorName)
    const faces = {}
    for (const face of ['down', 'up', 'north', 'south', 'west', 'east']) {
      faces[face] = { texture: tex[face] } // no cullface: shrunken box must render beside solids
    }
    const particle = bs[donorName].variants[''].model.textures?.particle || tex.up
    return { variants: { '': { model: { textures: { particle }, elements: [{ from, to, faces }], ao: true, _standin: true } } } }
  }

  const written = []
  function put (name, model) {
    if (!(name in bs)) return // only stand-in for states this version actually has
    bs[name] = model
    written.push(name)
  }

  // chests: 14/16-high wooden box, ender chest in obsidian
  put('chest', boxModel('oak_planks', [1, 0, 1], [15, 14, 15]))
  put('trapped_chest', boxModel('oak_planks', [1, 0, 1], [15, 14, 15]))
  put('ender_chest', boxModel('obsidian', [1, 0, 1], [15, 14, 15]))

  // banners: thin wool-colored panel (standing: centered; wall: against north face)
  const COLORS = ['white', 'orange', 'magenta', 'light_blue', 'yellow', 'lime', 'pink', 'gray',
    'light_gray', 'cyan', 'purple', 'blue', 'brown', 'green', 'red', 'black']
  for (const c of COLORS) {
    try {
      put(c + '_banner', boxModel(c + '_wool', [6.5, 0, 7], [9.5, 16, 9]))
      put(c + '_wall_banner', boxModel(c + '_wool', [1, 0, 14], [15, 13, 15.5]))
    } catch (e) { console.log('skip ' + c + ': ' + e.message) }
  }

  try {
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, JSON.stringify(bs))
  } catch (e) {
    throw new Error(`failed to write blocksStates JSON at ${target}: ${e.message}`)
  }

  console.log('stand-ins written into ' + target + ': ' + written.length + ' states')
  console.log(written.join(', '))
}

try {
  main()
} catch (e) {
  console.error('[standins] error:', e.message)
  process.exit(1)
}
```[cite: 20]

### `tools/entity-registry/convert.js`

```javascript
#!/usr/bin/env node
// Regenerate prismarine-viewer's entity registry from Mojang/bedrock-samples (2026-07-20).
//
// Why: upstream prismarine-viewer abandoned its entity layer in ~2020 — a ~94-mob registry in
// old-bedrock format, textures pinned to 1.16.4. Anything newer (allay, warden, camel, ...)
// throws "Unknown entity" and renders as a magenta box. This script parses the modern
// bedrock-samples geometry (.geo.json) + client-entity wiring (.entity.json) and emits entries
// in the registry format the viewer's Entity.js renderer already understands, then merges them
// over the old registry: prefer the fresh conversion, keep the old entry on any doubt.
//
// Renderer contract (viewer/lib/entity/Entity.js): box-UV only (uv = [u,v]); bones
// {name, parent, pivot, rotation|bind_pose_rotation, cubes}; cubes {origin, size, uv, inflate,
// rotation}. Cube rotation is applied about the MODEL ORIGIN, not the cube's bedrock pivot —
// we compensate exactly: feed origin' = origin − p + Rᵀ·p (renderer then produces R·(v−p)+p).
// R = Rx·Ry·Rz built from NEGATED degrees, verified numerically against THREE.Euler 'XYZ'.
//
// Usage: node tools/entity-registry/convert.js [out-dir]   (from the repo root or anywhere)
// Reads:  tools/entity-registry/bedrock-samples/resource_pack/{models/entity,entity}
//         node_modules/prismarine-viewer/viewer/lib/entity/entities.json   (the old registry)
//         node_modules/prismarine-viewer/public/textures/1.21.1/           (texture truth)
// Writes: <out-dir>/{converted.json, merged-entities.json, report.md} (defaults to ./out)

const fs = require('fs')
const path = require('path')

const ROOT = path.join(__dirname, '..', '..')
const SAMPLES = path.join(__dirname, 'bedrock-samples', 'resource_pack')
const OLD_REGISTRY = path.join(ROOT, 'node_modules', 'prismarine-viewer', 'viewer', 'lib', 'entity', 'entities.json')
const TEX_ROOT = path.join(ROOT, 'node_modules', 'prismarine-viewer', 'public', 'textures', '1.21.1')
const DEFAULT_OUT = path.join(__dirname, 'out')

function resolveOutDir (rawArg) {
  const resolved = path.resolve(process.cwd(), rawArg || DEFAULT_OUT)
  const root = path.parse(resolved).root
  if (!resolved || resolved === root) {
    throw new Error(`refusing unsafe output directory: ${resolved}`)
  }
  const relFromRoot = path.relative(path.resolve(ROOT), resolved)
  if (relFromRoot.startsWith('..') || path.isAbsolute(relFromRoot)) {
    throw new Error(`output directory escapes repository root (${path.resolve(ROOT)}): ${resolved}`)
  }
  return resolved
}

function safeLstat (targetPath) {
  try {
    return fs.lstatSync(targetPath)
  } catch (e) {
    if (e && (e.code === 'ENOENT' || e.code === 'ELOOP')) return null
    throw e
  }
}

function readJsonSafe (filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'))
  } catch (e) {
    console.warn(`[convert] skipping invalid/unreadable JSON ${filePath}: ${e.message}`)
    return null
  }
}

// bedrock name → java name, where they differ
const NAME_MAP = {
  zombie_pigman: 'zombified_piglin',
  tropicalfish: 'tropical_fish',
  fish: 'cod',
  evocation_illager: 'evoker',
  evocation_fang: 'evoker_fangs',
  villager_v2: 'villager',
  zombie_villager_v2: 'zombie_villager',
  ender_crystal: 'end_crystal',
  eye_of_ender_signal: 'eye_of_ender',
  xp_bottle: 'experience_bottle',
  xp_orb: 'experience_orb',
  fireworks_rocket: 'firework_rocket',
  fishing_hook: 'fishing_bobber',
  thrown_trident: 'trident',
  wind_charge_projectile: 'wind_charge',
  breeze_wind_charge_projectile: 'breeze_wind_charge',
  moving_block: null, // bedrock-only tech entities & block entities: null = skip entirely
  shield: null,
  agent: null,
  npc: null,
  tripod_camera: null,
  elder_guardian_ghost: null,
  wither_skull_dangerous: null,
  chalkboard: null,
  bed: null,
  skull: null,
  decorated_pot: null,
  trial_spawner: null,
  sulfur_cube: null,
  chest_boat: null // java 1.21.2+ split boats
