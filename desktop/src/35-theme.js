/**
 * 35-theme.js — wallpaper theme colour (Hermes Desktop accent).
 *
 * The backend route GET /theme reads the current wallpaper's preview and
 * answers a palette (dominant / accent / accentDark / accentLight / tint).
 * This module owns the client half:
 *
 *   1. **accent** — when `settings.wallpaperTheme` is on and `themeSeed` holds
 *      a `#rrggbb`, repaint the shell's ACCENT colour only (never surfaces,
 *      glass or the wallpaper itself):
 *        - preferred: the host SDK's `setAccentOverride(hex)` retints the
 *          active theme's accent family — the same path the host accent
 *          picker preview uses; cleared with `setAccentOverride(null)` when the
 *          switch turns off or the plugin disposes.
 *        - portal shell: the four raw accent variables the redesign reads
 *          (`--portal-raw-accent`, `--portal-raw-accent-on`,
 *          `--portal-raw-accent-ink-light`, `--portal-raw-accent-ink-dark`)
 *          are written inline on <html>, snapshotted and restored exactly like
 *          30-glass does for its tokens.
 *        - fallback (host has no accent verb): the four theme accent tokens
 *          (`--ui-accent`, `--ui-accent-secondary`, `--theme-primary`,
 *          `--theme-midground`) are written inline and restored.
 *   2. **extract** — `weThemeExtract(ctx, opts)` calls `GET /theme` and PUTs
 *      the seed into `config.settings.themeSeed` (optionally turning
 *      `wallpaperTheme` on). `weThemeStart(ctx)` subscribes to the store and
 *      re-extracts once whenever the selected wallpaper changes while the
 *      switch is on.
 *
 * Rules of this file (build.py): no `import`, no `export`, top-level only
 * `function`/`const`, every symbol `we`-prefixed / `WE_`-prefixed.
 * 30-glass calls `weThemeApply` / `weThemeRestore` through `typeof` guards, so
 * the glass suites can load without this file.
 */

// --------------------------------------------------------------------------- //
// constants
// --------------------------------------------------------------------------- //

/** Theme accent tokens (classic skin / fallback when the SDK verb is absent). */
const WE_THEME_TOKENS = Object.freeze([
  '--ui-accent',
  '--ui-accent-secondary',
  '--theme-primary',
  '--theme-midground',
])

/** Portal shell (redesign) raw accent variables. Their derived roles
 *  (`--portal-surface-brand`, `--portal-raw-brand-*`, `--portal-text-brand`...)
 *  all resolve from these via var(), so writing the four is enough. */
const WE_THEME_PORTAL_TOKENS = Object.freeze([
  '--portal-raw-accent',
  '--portal-raw-accent-on',
  '--portal-raw-accent-ink-light',
  '--portal-raw-accent-ink-dark',
])

const WE_THEME_SEED_RE = /^#[0-9a-f]{6}$/i
const WE_THEME_INK_DARK = '#f2f2f2'
const WE_THEME_INK_LIGHT = '#0b0b24'
const WE_THEME_TOAST_OK = '已从壁纸提取主题色'

// --------------------------------------------------------------------------- //
// module state (not a render input — mirrors 30-glass's own state)
// --------------------------------------------------------------------------- //

const weThemeState = {
  ctx: null,
  env: null,
  /** per-token baseline: `{present, value}` */
  snapshot: Object.create(null),
  /** per-token value we wrote */
  applied: Object.create(null),
  /** true when we currently own the host SDK's accent override */
  sdk: false,
  unsubscribe: null,
  /** wallpaper id we last tried to extract for ('' = none) */
  lastId: '',
  /** wallpaper id of the extraction in flight, '' when idle */
  pendingId: '',
  extractions: 0,
  error: null,
}

// --------------------------------------------------------------------------- //
// small helpers
// --------------------------------------------------------------------------- //

function weThemeClamp(value, low, high) {
  return value < low ? low : value > high ? high : value
}

function weThemeSame(left, right) {
  return String(left === undefined || left === null ? '' : left).trim() === String(right === undefined || right === null ? '' : right).trim()
}

function weThemeParse(hex) {
  if (typeof hex !== 'string' || !WE_THEME_SEED_RE.test(hex.trim())) {
    return null
  }
  const text = hex.trim()
  return {
    r: parseInt(text.slice(1, 3), 16),
    g: parseInt(text.slice(3, 5), 16),
    b: parseInt(text.slice(5, 7), 16),
  }
}

function weThemeHex(rgb) {
  const channel = function channel(value) {
    const clamped = Math.round(weThemeClamp(value, 0, 255))
    return (clamped < 16 ? '0' : '') + clamped.toString(16)
  }
  return '#' + channel(rgb.r) + channel(rgb.g) + channel(rgb.b)
}

/** sRGB 0–255 → HLS with h/s/l in 0..1 (colorsys convention). */
function weThemeToHsl(rgb) {
  const r = rgb.r / 255
  const g = rgb.g / 255
  const b = rgb.b / 255
  const max = Math.max(r, g, b)
  const min = Math.min(r, g, b)
  const l = (max + min) / 2
  if (max === min) {
    return { h: 0, s: 0, l: l }
  }
  const d = max - min
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min)
  let h
  if (max === r) {
    h = (g - b) / d + (g < b ? 6 : 0)
  } else if (max === g) {
    h = (b - r) / d + 2
  } else {
    h = (r - g) / d + 4
  }
  return { h: h / 6, s: s, l: l }
}

function weThemeFromHsl(hsl) {
  const h = ((hsl.h % 1) + 1) % 1
  const s = weThemeClamp(hsl.s, 0, 1)
  const l = weThemeClamp(hsl.l, 0, 1)
  const channel = function channel(p, q, t) {
    let value = t
    if (value < 0) {
      value += 1
    }
    if (value > 1) {
      value -= 1
    }
    if (value < 1 / 6) {
      return p + (q - p) * 6 * value
    }
    if (value < 1 / 2) {
      return q
    }
    if (value < 2 / 3) {
      return p + (q - p) * (2 / 3 - value) * 6
    }
    return p
  }
  if (s === 0) {
    return { r: Math.round(l * 255), g: Math.round(l * 255), b: Math.round(l * 255) }
  }
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s
  const p = 2 * l - q
  return {
    r: Math.round(channel(p, q, h + 1 / 3) * 255),
    g: Math.round(channel(p, q, h) * 255),
    b: Math.round(channel(p, q, h - 1 / 3) * 255),
  }
}

function weThemeIsDark(doc) {
  try {
    const root = doc && doc.documentElement
    if (root && root.classList && typeof root.classList.contains === 'function') {
      return root.classList.contains('dark') === true
    }
  } catch (error) {
    return true
  }
  return true
}

/** The plugin SDK namespace installed by the host (`window.__HERMES_PLUGIN_SDK__`). */
function weThemeSdk() {
  try {
    const sdk = globalThis.__HERMES_PLUGIN_SDK__
    return sdk && typeof sdk === 'object' ? sdk : null
  } catch (error) {
    return null
  }
}

/**
 * Re-pitch one seed colour for the current surface mode, keeping its hue.
 * Dark surfaces get a lighter accent; light surfaces get a deeper one — the
 * same idea as the host's own accent retinting.
 *
 * @param {string} seed #rrggbb
 * @param {boolean} dark
 * @returns {string} #rrggbb, or '' when the seed is unusable
 */
function weThemeAccentForMode(seed, dark) {
  const rgb = weThemeParse(seed)
  if (!rgb) {
    return ''
  }
  const hsl = weThemeToHsl(rgb)
  const sat = weThemeClamp(hsl.s, 0.45, 0.9)
  const light = dark ? weThemeClamp(hsl.l, 0.6, 0.78) : weThemeClamp(hsl.l, 0.38, 0.52)
  return weThemeHex(weThemeFromHsl({ h: hsl.h, s: sat, l: light, a: 1 }))
}

/** Ink that stays readable on an accent fill (portal's white / navy pair). */
function weThemeInkOn(seed) {
  const rgb = weThemeParse(seed)
  if (!rgb) {
    return WE_THEME_INK_DARK
  }
  const linear = function linear(value) {
    const v = value / 255
    return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4)
  }
  const lum = 0.2126 * linear(rgb.r) + 0.7152 * linear(rgb.g) + 0.0722 * linear(rgb.b)
  return lum > 0.4 ? WE_THEME_INK_LIGHT : WE_THEME_INK_DARK
}

function weThemeEnv(ctx) {
  if (weThemeState.env) {
    return weThemeState.env
  }
  let env = null
  try {
    if (typeof weGlassEnv === 'function') {
      env = weGlassEnv(ctx)
    }
  } catch (error) {
    env = null
  }
  if (!env || (!env.doc && !env.win)) {
    env = {
      doc: typeof document !== 'undefined' ? document : null,
      win: typeof window !== 'undefined' ? window : null,
    }
  }
  weThemeState.env = env
  return env
}

function weThemeSeedOf(settings) {
  const source = settings && typeof settings === 'object' ? settings : {}
  const seed = typeof source.themeSeed === 'string' ? source.themeSeed.trim().toLowerCase() : ''
  return WE_THEME_SEED_RE.test(seed) ? seed : ''
}

// --------------------------------------------------------------------------- //
// apply / restore (accent family)
// --------------------------------------------------------------------------- //

function weThemeSnapshotToken(root, token) {
  const current = root.style.getPropertyValue(token) || ''
  const ours = weThemeState.applied[token]
  if (!weThemeState.snapshot[token]) {
    weThemeState.snapshot[token] = { present: current.trim() !== '', value: current }
  } else if (ours !== undefined && ours !== null && !weThemeSame(current, ours)) {
    // an external writer replaced our value — that new value becomes the baseline
    weThemeState.snapshot[token] = { present: current.trim() !== '', value: current }
  }
}

function weThemeWriteToken(root, token, value) {
  const current = root.style.getPropertyValue(token) || ''
  if (!weThemeSame(current, value)) {
    root.style.setProperty(token, value)
  }
  weThemeState.applied[token] = value
}

function weThemeReleaseToken(root, token) {
  const baseline = weThemeState.snapshot[token]
  try {
    if (root && root.style) {
      if (baseline && baseline.present) {
        root.style.setProperty(token, baseline.value)
      } else {
        root.style.removeProperty(token)
      }
    }
  } catch (error) {
    weThemeState.error = error
  }
  delete weThemeState.applied[token]
  delete weThemeState.snapshot[token]
}

/**
 * Write (or clear) the wallpaper accent. Never throws.
 *
 * @param {*} [ctx]
 * @param {*} [settings] defaults to the store's `config.settings`
 * @returns {{ok: boolean, applied: boolean, accent: string|null, sdk?: boolean, error: *}}
 */
function weThemeApply(ctx, settings) {
  try {
    const env = weThemeEnv(ctx)
    const doc = env ? env.doc : null
    const root = doc && doc.documentElement
    const source = settings && typeof settings === 'object' ? settings : (typeof weGetState === 'function' ? (weGetState().config || {}).settings || {} : {})
    const seed = weThemeSeedOf(source)
    const enabled = source.enabled !== false && source.wallpaperTheme === true && seed !== ''
    if (!root || !root.style) {
      return { ok: false, applied: false, accent: null, error: weThemeState.error }
    }
    if (!enabled) {
      weThemeRestore(ctx)
      return { ok: true, applied: false, accent: null, error: null }
    }
    const dark = weThemeIsDark(doc)
    const accent = weThemeAccentForMode(seed, dark)
    if (!accent) {
      weThemeRestore(ctx)
      return { ok: false, applied: false, accent: null, error: new Error('无效的主题色') }
    }
    // 1. Host theme accent family through the SDK (the accent picker's path).
    let sdkUsed = false
    const sdk = weThemeSdk()
    if (sdk && typeof sdk.setAccentOverride === 'function') {
      try {
        sdk.setAccentOverride(accent)
        weThemeState.sdk = true
        sdkUsed = true
      } catch (error) {
        weThemeState.error = error
      }
    }
    // 2. Inline accent vars — portal raw family + fallback theme tokens.
    const values = {}
    values['--portal-raw-accent'] = seed
    values['--portal-raw-accent-on'] = weThemeInkOn(seed)
    values['--portal-raw-accent-ink-light'] = weThemeAccentForMode(seed, false) || seed
    values['--portal-raw-accent-ink-dark'] = weThemeAccentForMode(seed, true) || accent
    if (!sdkUsed) {
      for (const token of WE_THEME_TOKENS) {
        values[token] = accent
      }
    }
    for (const token of Object.keys(values)) {
      weThemeSnapshotToken(root, token)
      weThemeWriteToken(root, token, values[token])
    }
    // Release fallback tokens written before the SDK became available.
    if (sdkUsed) {
      for (const token of WE_THEME_TOKENS) {
        if (weThemeState.applied[token] !== undefined && weThemeState.applied[token] !== null) {
          weThemeReleaseToken(root, token)
        }
      }
    }
    weThemeState.error = null
    return { ok: true, applied: true, accent: accent, sdk: sdkUsed, error: null }
  } catch (error) {
    weThemeState.error = error
    return { ok: false, applied: false, accent: null, error: error }
  }
}

/**
 * Put every accent token back to its pre-plugin baseline, release the SDK
 * accent override and forget the rest. Safe to call when nothing was applied.
 *
 * @param {*} [ctx]
 * @returns {{restored: string[]}}
 */
function weThemeRestore(ctx) {
  const restored = []
  const env = weThemeEnv(ctx)
  const doc = env ? env.doc : null
  const root = doc && doc.documentElement
  if (weThemeState.sdk) {
    const sdk = weThemeSdk()
    if (sdk && typeof sdk.setAccentOverride === 'function') {
      try {
        sdk.setAccentOverride(null)
      } catch (error) {
        weThemeState.error = error
      }
    }
    weThemeState.sdk = false
  }
  const tokens = Object.keys(weThemeState.applied)
  for (const token of tokens) {
    const baseline = weThemeState.snapshot[token]
    try {
      if (root && root.style) {
        if (baseline && baseline.present) {
          root.style.setProperty(token, baseline.value)
        } else {
          root.style.removeProperty(token)
        }
      }
    } catch (error) {
      weThemeState.error = error
    }
    delete weThemeState.applied[token]
    restored.push(token)
  }
  weThemeState.snapshot = Object.create(null)
  weThemeState.applied = Object.create(null)
  return { restored: restored }
}

// --------------------------------------------------------------------------- //
// extraction (GET /theme → PUT /config themeSeed)
// --------------------------------------------------------------------------- //

/**
 * Ask the backend for the current wallpaper's palette.
 *
 * @param {*} ctx
 * @returns {Promise<{ok: boolean, seed?: string, reply?: *, error?: *}>}
 */
function weThemeRequest(ctx) {
  return weRestCall(ctx, '/theme').then(
    function onBody(body) {
      if (!body || typeof body !== 'object' || body.ok !== true) {
        return { ok: false, error: weBodyError(body, '主题色提取失败') }
      }
      const seed = typeof body.accent === 'string' && WE_THEME_SEED_RE.test(body.accent) ? body.accent.toLowerCase() : ''
      if (!seed) {
        return { ok: false, error: new Error('提取结果缺少主题色') }
      }
      return { ok: true, seed: seed, reply: body }
    },
    function onError(error) {
      return { ok: false, error: error }
    },
  )
}

/**
 * Extract the current wallpaper's theme colour and save it as `themeSeed`.
 *
 * @param {*} ctx
 * @param {{silent?: boolean, enableTheme?: boolean}} [options]
 * @returns {Promise<{ok: boolean, seed?: string, error?: *}>}
 */
function weThemeExtract(ctx, options) {
  const opts = options || {}
  if (weThemeState.pendingId) {
    return Promise.resolve({ ok: false, error: new Error('正在提取主题色') })
  }
  const snapshot = typeof weGetState === 'function' ? weGetState() : null
  const item = snapshot && snapshot.current ? snapshot.current : null
  const currentId = item && item.id ? String(item.id) : ''
  weThemeState.pendingId = currentId || 'pending'
  weThemeState.extractions += 1
  return weThemeRequest(ctx).then(function onExtracted(result) {
    weThemeState.pendingId = ''
    if (!result.ok) {
      if (opts.silent !== true) {
        weSet({ toast: weFailureToast('主题色提取失败', result.error) })
      }
      return { ok: false, error: result.error }
    }
    weThemeState.lastId = currentId
    const patch = { themeSeed: result.seed }
    if (opts.enableTheme === true) {
      patch.wallpaperTheme = true
    }
    return weSaveConfig(ctx, { settings: patch }).then(function onSaved(saved) {
      if (saved && saved.ok === true) {
        weShowToast(WE_THEME_TOAST_OK + ' ' + result.seed, WE_TOAST.INFO)
        return { ok: true, seed: result.seed }
      }
      return { ok: false, seed: result.seed, error: saved ? saved.error : new Error('保存主题色失败') }
    })
  })
}

// --------------------------------------------------------------------------- //
// store glue (auto-extract on wallpaper change)
// --------------------------------------------------------------------------- //

function weThemeSync(ctx, state) {
  const snapshot = state || (typeof weGetState === 'function' ? weGetState() : null)
  const settings = snapshot && snapshot.config && snapshot.config.settings ? snapshot.config.settings : null
  const on = !!settings && settings.wallpaperTheme === true && settings.enabled !== false
  if (!on) {
    weThemeState.lastId = ''
    return
  }
  const item = snapshot && snapshot.current ? snapshot.current : null
  const id = item && item.id ? String(item.id) : ''
  if (!id) {
    return
  }
  if (weThemeState.lastId === id || weThemeState.pendingId) {
    return
  }
  weThemeState.lastId = id
  weThemeExtract(ctx, { silent: true })
}

/**
 * Start the auto-extract watcher. Idempotent (stops a previous one first).
 *
 * @param {*} ctx
 * @returns {() => void} disposer (same as `weThemeStop`)
 */
function weThemeStart(ctx) {
  weThemeStop()
  weThemeState.ctx = ctx || null
  weThemeSync(ctx, typeof weGetState === 'function' ? weGetState() : null)
  if (typeof weSubscribe !== 'function') {
    return weThemeStop
  }
  const unsubscribe = weSubscribe(function onStore(state) {
    weThemeSync(ctx, state)
  })
  weThemeState.unsubscribe = typeof unsubscribe === 'function' ? unsubscribe : null
  return weThemeStop
}

function weThemeStop() {
  if (typeof weThemeState.unsubscribe === 'function') {
    try {
      weThemeState.unsubscribe()
    } catch (error) {
      weThemeState.error = error
    }
  }
  weThemeState.unsubscribe = null
  weThemeState.ctx = null
  weThemeState.pendingId = ''
  weThemeState.lastId = ''
  weThemeState.extractions = 0
}

function weThemeDiag() {
  return {
    applied: Object.assign({}, weThemeState.applied),
    snapshot: Object.assign({}, weThemeState.snapshot),
    sdk: weThemeState.sdk,
    lastId: weThemeState.lastId,
    pendingId: weThemeState.pendingId,
    extractions: weThemeState.extractions,
    error: weThemeState.error,
  }
}
