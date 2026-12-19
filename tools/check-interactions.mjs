#!/usr/bin/env node
/**
 * 页面交互静态审计（不是 UI 自动化的替代，是补它的盲区）
 * ==================================================================
 * 为什么要有它：
 *   · ui-smoke / ui-flow 需要开发者工具 + 服务端口，环境里不一定有；
 *   · check-project 已经查了「事件处理函数存在」+「wx:for 有 wx:key」；
 *   · 但还有几类错误会**静默失败**（页面不报错、按钮就是没反应）：
 *       - 跳转到不存在的页面 / 用 navigateTo 打开 tabBar 页（会直接失败）
 *       - WXML 写 data-user-id，JS 读 dataset.userId 拼错 → undefined
 *       - wx.xxx 拼错（如 wx.navigateTo 写成 wx.navigatTo）→ 什么都没发生
 *       - api.xxx.yyy 调了不存在的方法 → TypeError
 *
 * 跑法：node tools/check-interactions.mjs
 * ==================================================================
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..')
const SRC = path.join(ROOT, 'Campus Time Bank')

const app = JSON.parse(fs.readFileSync(path.join(SRC, 'app.json'), 'utf8'))
const allPages = []
for (const p of app.pages || []) allPages.push(p)
for (const sp of (app.subpackages || app.subPackages || [])) {
  for (const p of sp.pages || []) allPages.push(sp.root.replace(/\/+$/, '') + '/' + p)
}
const pageSet = new Set(allPages)
const tabSet = new Set(((app.tabBar && app.tabBar.list) || []).map(t => t.pagePath))

const errors = []
const warns = []
const stats = { pages: 0, navs: 0, datasets: 0, wxCalls: 0 }

const camel = s => s.replace(/-([a-z0-9])/g, (_, c) => c.toUpperCase())

/* ---------- 从 api.js 静态解析出 命名空间 → 方法名 ---------- */
function readApiSurface() {
  const file = path.join(SRC, 'utils', 'api.js')
  if (!fs.existsSync(file)) return null
  const src = fs.readFileSync(file, 'utf8')
  const surface = new Map()
  // ★ 按「下一个 const 声明 / module.exports」切段 —— 不搞花括号配对
  //   （上一版做花括号配对 + 只认 `async (` / `function (`，结果只解出 1 个
  //    命名空间，还把 account.login 误报成不存在）
  const hits = [...src.matchAll(/^const\s+(\w+)\s*=\s*\{/gm)]
  const expAt = src.indexOf('module.exports')
  for (let k = 0; k < hits.length; k++) {
    const name = hits[k][1]
    const from = hits[k].index + hits[k][0].length
    const to = k + 1 < hits.length ? hits[k + 1].index : (expAt > from ? expAt : src.length)
    const body = src.slice(from, to)
    const methods = new Set()
    // 方法写法有几种：`async p => {` / `p => {` / `async () => {` / `function () {`
    for (const mm of body.matchAll(/^\s{2}([a-zA-Z_$][\w$]*)\s*:\s*(?:async\b|function\b|\(|[\w$]+\s*=>)/gm)) {
      methods.add(mm[1])
    }
    if (methods.size) surface.set(name, methods)
  }
  // module.exports 里导出的命名空间
  const exp = src.match(/module\.exports\s*=\s*\{([\s\S]*?)\n\}/)
  if (exp) {
    const exported = new Set()
    for (const mm of exp[1].matchAll(/^\s{2}([a-zA-Z_$][\w$]*)\s*[,:]/gm)) exported.add(mm[1])
    return { surface, exported }
  }
  return { surface, exported: null }
}
const apiSurf = readApiSurface()

/* ---------- wx API 白名单（用到过的、确定存在的） ---------- */
const KNOWN_WX = new Set([
  'navigateTo', 'redirectTo', 'switchTab', 'reLaunch', 'navigateBack',
  'showToast', 'hideToast', 'showLoading', 'hideLoading', 'showModal', 'showActionSheet',
  'setStorageSync', 'getStorageSync', 'removeStorageSync', 'clearStorageSync',
  'getStorageInfoSync', 'setStorage', 'getStorage',
  'cloud', 'login', 'getUserProfile', 'getUserInfo', 'getSetting',
  'request', 'uploadFile', 'downloadFile',
  'chooseMedia', 'chooseImage', 'previewImage', 'saveImageToPhotosAlbum',
  'getLocation', 'chooseLocation', 'openLocation', 'authorize',
  'setClipboardData', 'getClipboardData', 'makePhoneCall', 'openDocument',
  'pageScrollTo', 'stopPullDownRefresh', 'startPullDownRefresh',
  'onWindowResize', 'offWindowResize', 'nextTick',
  'createSelectorQuery', 'createCanvasContext', 'getSystemInfoSync', 'getWindowInfo',
  'getSystemSetting', 'getAppAuthorizeSetting', 'getDeviceInfo',
  'showTabBar', 'hideTabBar', 'setTabBarBadge', 'removeTabBarBadge', 'setTabBarStyle',
  'onNetworkStatusChange', 'getNetworkType',
  'setNavigationBarTitle', 'setNavigationBarColor',
  'on', 'off', 'connectSocket', 'onSocketOpen', 'onSocketMessage', 'sendSocketMessage',
  'getMenuButtonBoundingClientRect', 'showShareMenu', 'hideShareMenu',
  'vibrateShort', 'vibrateLong', 'setEnableDebug',
  'openSetting', 'onKeyboardHeightChange', 'offKeyboardHeightChange'
])

/* ---------- 遍历页面 ---------- */
for (const p of allPages) {
  const jsPath = path.join(SRC, p + '.js')
  const wxmlPath = path.join(SRC, p + '.wxml')
  if (!fs.existsSync(jsPath)) { errors.push(`[缺 JS] ${p}.js 不存在`); continue }
  if (!fs.existsSync(wxmlPath)) { errors.push(`[缺 WXML] ${p}.wxml 不存在`); continue }
  const js = fs.readFileSync(jsPath, 'utf8')
  const wxml = fs.readFileSync(wxmlPath, 'utf8')
  stats.pages++

  /* ① 跳转 ------------------------------------------------ */
  // JS 里的 url: '...'  （只认以 / 开头的绝对页面路径）
  for (const mm of js.matchAll(/url\s*:\s*(['"`])(\/[^'"`]+)\1/g)) {
    stats.navs++
    let u = mm[2].split('?')[0].replace(/\$\{[^}]*\}/g, '').replace(/\/+$/, '')
    if (!u) continue
    const key = u.replace(/^\//, '')
    if (!pageSet.has(key)) {
      errors.push(`[跳转不存在] ${p}.js → "${mm[2]}"（页面不在 app.json 里）`)
    } else if (tabSet.has(key)) {
      // 找到这次 url 之前最近的 wx.xxx 调用
      const ctx = js.slice(Math.max(0, mm.index - 220), mm.index)
      const api = [...ctx.matchAll(/wx\.(navigateTo|redirectTo|switchTab|reLaunch)\s*\(/g)].pop()
      if (api && (api[1] === 'navigateTo' || api[1] === 'redirectTo')) {
        errors.push(`[tabBar 页用错跳转] ${p}.js → wx.${api[1]}("${key}") 会失败，应改用 wx.switchTab`)
      }
    } else {
      const ctx = js.slice(Math.max(0, mm.index - 220), mm.index)
      const api = [...ctx.matchAll(/wx\.(navigateTo|redirectTo|switchTab|reLaunch)\s*\(/g)].pop()
      if (api && api[1] === 'switchTab') {
        errors.push(`[switchTab 用错目标] ${p}.js → wx.switchTab("${key}")，它不是 tabBar 页`)
      }
    }
  }
  // WXML 里的 <navigator url="...">
  for (const mm of wxml.matchAll(/<navigator\b[^>]*\burl\s*=\s*"([^"]+)"/g)) {
    stats.navs++
    const raw = mm[1]
    if (raw.includes('{{')) continue
    let u = raw.split('?')[0].replace(/^\//, '')
    if (u.startsWith('pages/') || u.startsWith('packageAdmin/')) {
      if (!pageSet.has(u)) errors.push(`[navigator 不存在] ${p}.wxml → "${raw}"`)
    }
  }

  /* ② data-* ↔ dataset ------------------------------------ */
  const dataKeys = new Set()
  for (const mm of wxml.matchAll(/\bdata-([a-zA-Z0-9_-]+)/g)) dataKeys.add(camel(mm[1]))
  const dsUsed = new Set()
  const dsRe = /dataset\s*(?:\.\s*([a-zA-Z_$][\w$]*)|\[\s*['"]([a-zA-Z_$][\w$]*)['"]\s*\])/g
  let dm
  while ((dm = dsRe.exec(js))) dsUsed.add(dm[1] || dm[2])
  for (const k of dsUsed) {
    stats.datasets++
    if (!dataKeys.has(k)) {
      warns.push(`[dataset 可能对不上] ${p}.js 读了 dataset.${k}，但 ${p}.wxml 里没有 data-${k.replace(/[A-Z]/g, c => '-' + c.toLowerCase())}`)
    }
  }

  /* ③ wx.* 拼写 -------------------------------------------- */
  for (const mm of js.matchAll(/\bwx\.([a-zA-Z_$][\w$]*)/g)) {
    stats.wxCalls++
    const n = mm[1]
    // 只列白名单外的，交给人看
    if (!KNOWN_WX.has(n)) warns.push(`[wx API 不在白名单] ${p}.js → wx.${n}`)
  }

  /* ④ api.xxx.yyy ------------------------------------------ */
  if (apiSurf) {
    for (const mm of js.matchAll(/\bapi\s*\.\s*([a-zA-Z_$][\w$]*)\s*\.\s*([a-zA-Z_$][\w$]*)\s*\(/g)) {
      const ns = mm[1], fn = mm[2]
      if (apiSurf.exported && !apiSurf.exported.has(ns)) {
        errors.push(`[api 命名空间不存在] ${p}.js → api.${ns}.${fn}()`)
        continue
      }
      const methods = apiSurf.surface.get(ns)
      if (methods && !methods.has(fn)) {
        errors.push(`[api 方法不存在] ${p}.js → api.${ns}.${fn}()`)
      }
    }
  }
}

/* ---------- 报告 ---------- */
const dim = s => `\x1b[2m${s}\x1b[0m`
const red = s => `\x1b[31m${s}\x1b[0m`
const yel = s => `\x1b[33m${s}\x1b[0m`
const grn = s => `\x1b[32m${s}\x1b[0m`

console.log('页面交互静态审计')
console.log(`  扫描页面 ${stats.pages} 个  ·  跳转引用 ${stats.navs} 处  ·  dataset 读取 ${stats.datasets} 处  ·  wx.* 调用 ${stats.wxCalls} 处`)
if (apiSurf) console.log(dim(`  api 表面：${apiSurf.surface.size} 个命名空间，导出 ${apiSurf.exported ? apiSurf.exported.size : '?'} 项`))

if (errors.length) {
  console.log('\n' + red(`✗ 错误 ${errors.length} 条`))
  for (const e of errors) console.log('  ' + red(e))
} else {
  console.log(grn('\n✓ 没有硬错误（跳转目标 / tabBar 用法 / api 方法 全部对得上）'))
}
if (warns.length) {
  console.log('\n' + yel(`⚠ 需要人看的 ${warns.length} 条`))
  for (const w of warns) console.log('  ' + yel(w))
}
console.log('\n' + dim('提示：这套只做静态对账；真机上「点了没反应」的运行时错误还需开发者工具 ui-flow。'))
process.exit(errors.length ? 1 : 0)

