/**
 * 通用工具方法
 */

/* ============================ 时间格式化 ============================ */
function pad(n) { return n < 10 ? '0' + n : '' + n }

/**
 * Date | number | string → Date
 *
 * ★ 云函数返回的 Date 经 JSON 序列化后是**带时区的 ISO 串**：
 *     "2026-12-19T14:40:58.781Z"（UTC，北京时间是 22:40）
 *   带 Z / ±HH:MM 的字符串必须交给 Date 按 UTC 解析；
 *   以前把 T 换空格、剥掉 .000Z 再按本地时间解析，相当于把 UTC 当北京时间，
 *   全站时间会少 8 小时（2026-12-19 实测：22:40 的单显示成 14:40）。
 *   只有**不带时区**的本地时间串才走 iOS 兼容的 `/` 替换兜底。
 */
function toDate(v) {
  if (!v) return null
  if (v instanceof Date) return v
  if (typeof v === 'number') return new Date(v)
  let s = String(v).trim()
  if (!s) return null
  // 纯数字时间戳：10 位按秒、13 位按毫秒
  if (/^\d{10}$/.test(s)) return new Date(Number(s) * 1000)
  if (/^\d{13}$/.test(s)) return new Date(Number(s))
  // ① 带时区的 ISO 8601（Z 或 +08:00 / -0500）→ 必须保留时区信息
  if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/i.test(s)) {
    // 个别环境不认空格分隔，统一成 T；Z 统一大写
    return new Date(s.replace(' ', 'T').replace(/z$/i, 'Z'))
  }
  // ② 不带时区的本地时间串：兼容 iOS 不识别 "2025-06-01 12:00:00"
  return new Date(s.replace(/-/g, '/').replace(/T/, ' ').replace(/\.\d+$/, ''))
}

/** 2025-06-01 */
function formatDate(v) {
  const d = toDate(v)
  if (!d || isNaN(d.getTime())) return ''
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

/** 2025-06-01 12:30 */
function formatTime(v, withSecond) {
  const d = toDate(v)
  if (!d || isNaN(d.getTime())) return ''
  const base = `${formatDate(d)} ${pad(d.getHours())}:${pad(d.getMinutes())}`
  // ★ M-01：withSecond 必须是布尔 true 才带秒；以前传非空字符串（如 'MM-DD HH:mm'）也会被当 true，误显示秒
  return withSecond === true ? `${base}:${pad(d.getSeconds())}` : base
}

/** 06-01 12:30 */
function formatShort(v) {
  const d = toDate(v)
  if (!d || isNaN(d.getTime())) return ''
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/** 12:30 */
function formatClock(v) {
  const d = toDate(v)
  if (!d || isNaN(d.getTime())) return ''
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/** 刚刚 / 5 分钟前 / 3 小时前 / 昨天 12:30 / 06-01 */
function fromNow(v) {
  const d = toDate(v)
  if (!d || isNaN(d.getTime())) return ''
  const diff = Date.now() - d.getTime()
  if (diff < 0) return formatShort(d)
  const min = Math.floor(diff / 60000)
  if (min < 1) return '刚刚'
  if (min < 60) return `${min} 分钟前`
  const hour = Math.floor(min / 60)
  if (hour < 24) return `${hour} 小时前`
  const day = Math.floor(hour / 24)
  if (day === 1) return `昨天 ${formatClock(d)}`
  if (day < 7) return `${day} 天前`
  return formatDate(d).slice(5)
}

/** 聊天时间分隔：今天 12:30 / 昨天 12:30 / 06-01 12:30 */
function chatTime(v) {
  const d = toDate(v)
  if (!d || isNaN(d.getTime())) return ''
  const now = new Date()
  const isSameDay = d.toDateString() === now.toDateString()
  if (isSameDay) return formatClock(d)
  const y = new Date(now.getTime() - 86400000)
  if (d.toDateString() === y.toDateString()) return `昨天 ${formatClock(d)}`
  return formatShort(d)
}

/** 倒计时文案：剩余 3 小时 20 分 */
function countdown(deadline) {
  const d = toDate(deadline)
  if (!d) return ''
  let diff = d.getTime() - Date.now()
  if (diff <= 0) return '已超时'
  const h = Math.floor(diff / 3600000)
  const m = Math.floor((diff % 3600000) / 60000)
  if (h >= 24) return `剩余 ${Math.floor(h / 24)} 天 ${h % 24} 小时`
  if (h > 0) return `剩余 ${h} 小时 ${m} 分`
  return `剩余 ${m} 分钟`
}

/* ============================ 交互封装 ============================ */
function toast(title, icon) {
  if (!title) return
  wx.showToast({ title: String(title).slice(0, 30), icon: icon || 'none', duration: 1800 })
}
function toastOk(title) { wx.showToast({ title: title || '操作成功', icon: 'success' }) }
function loading(title) { wx.showLoading({ title: title || '加载中', mask: true }) }
function hideLoading() { try { wx.hideLoading() } catch (e) {} }

/** 确认弹窗 → Promise<boolean> */
function confirm(content, title) {
  return new Promise(resolve => {
    wx.showModal({
      title: title || '提示',
      content: content || '',
      confirmColor: '#0EA47A',
      success: res => resolve(!!res.confirm),
      fail: () => resolve(false)
    })
  })
}

/**
 * 输入弹窗 → Promise<string|null>（null = 用户取消）
 *
 * ★★★ 一个必须知道的坑：`wx.showModal` 在 `editable: true` 时，
 *     **`content` 是输入框的「初始值」，不是提示文字。**
 *
 *     而 content 又是这个 API 里唯一能放长文本的字段 ——
 *     于是「把说明写进 content」会导致那段说明**直接预填进输入框**：
 *     用户什么都没输，看起来却像已经填好了。
 *
 *     更危险的是：如果那段说明恰好等于期望输入
 *     （例如二次确认的「确认清空」），校验就形同虚设。
 *
 * ★ 所以这里的参数语义刻意设计成三个互不混淆的口子：
 *     title       标题。**说明文字放这里**（它是唯一不会变成输入内容的字段）
 *     placeholder 输入框里的灰色提示
 *     value       输入框的**初始值** —— 默认空；只有确实要预填时才传
 *
 *   「不小心把说明预填进去」在这个签名下不可能发生。
 *
 * @param {String} title       标题 / 说明
 * @param {String} placeholder 输入框提示
 * @param {String} value       初始值（通常不传）
 */
function prompt(title, placeholder, value) {
  return new Promise(resolve => {
    wx.showModal({
      title: title || '请输入',
      content: value || '',
      editable: true,
      placeholderText: placeholder || '',
      confirmColor: '#0EA47A',
      success: res => resolve(res.confirm ? (res.content || '') : null),
      fail: () => resolve(null)
    })
  })
}

/** 底部动作菜单 → Promise<index|null> */
function actionSheet(itemList, itemColor) {
  return new Promise(resolve => {
    const opt = {
      itemList,
      success: res => resolve(res.tapIndex),
      fail: err => {
        // ★ 别再把错误吞了：之前 fail: () => resolve(null) 掩盖了
        //   「itemColor: undefined 被严格校验 fail」这条报错（2026-12-19 实锤）
        console.warn('[actionSheet] fail:', (err && err.errMsg) || err)
        resolve(null)
      }
    }
    // ★ 只有真传了 itemColor 才带这个字段 —— 传 undefined 会被参数校验拒绝：
    //   showActionSheet:fail parameter error: parameter.itemColor should be String instead of Undefined
    if (itemColor) opt.itemColor = itemColor
    wx.showActionSheet(opt)
  })
}

/* ============================ 函数工具 ============================ */
function debounce(fn, wait) {
  let timer = null
  function debounced() {
    const args = arguments
    const ctx = this
    if (timer) clearTimeout(timer)
    timer = setTimeout(() => { timer = null; fn.apply(ctx, args) }, wait || 300)
  }
  // ★ F-16：提供 cancel，页面 onUnload 时可清掉待触发定时器，避免已卸载页面继续请求/setData
  debounced.cancel = function () {
    if (timer) {
      clearTimeout(timer)
      timer = null
    }
  }
  return debounced
}
/* ============================ 校验 ============================ */
/** 学号：4~20 位数字或字母 */
function isStudentNo(v) { return /^[A-Za-z0-9]{4,20}$/.test(String(v || '')) }
/** 时间币金额：1~999 的整数 */
function isValidCoin(v) { return /^\d+$/.test(String(v)) && +v >= 1 && +v <= 999 }
/**
 * 清洗不可见格式字符（B52）：零宽空格 U+200B、U+200C、U+2060、U+FEFF。
 * U+200D（ZWJ）用于组合 emoji（如 👨‍👩‍👧），正文保留；只有整串只剩 ZWJ/空白时才一并清掉，
 * 避免「只输入零宽字符」绕过非空校验。云端 `_shared.cleanText` 用同一口径。
 */
function cleanInvisible(v) {
  let s = String(v == null ? '' : v).replace(/[\u200B\u200C\u2060\uFEFF]/g, '')
  if (!s.replace(/\u200D/g, '').trim()) s = s.replace(/\u200D/g, '')
  return s
}

/** 去除首尾空白与连续空格（同时清洗零宽字符；普通空白一律 trim） */
function trimAll(v) { return cleanInvisible(v).trim().replace(/\s+/g, ' ') }
/**
 * ★ B12：多行文本（textarea）专用清洗 —— 保留换行，不把 \n 折叠成空格。
 *   规则：清不可见字符；统一换行符；去每行行尾空白；连续 3+ 换行压成 2 个（最多留一空行）；整段 trim。
 *   单行输入（昵称/标题/搜索词等）继续用 trimAll。
 */
function trimMultiline(v) {
  return cleanInvisible(v == null ? '' : v)
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map(line => line.replace(/[ \t\u00a0]+$/g, ''))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/* ============================ 云存储上传 ============================ */
/**
 * 上传图片到云存储
 * @param {String} filePath 本地临时路径
 * @param {String} dir      云端目录，如 'skill' | 'auth' | 'chat'
 * @returns {Promise<String>} fileID
 */
async function uploadFile(filePath, dir) {
  const ext = (filePath.split('.').pop() || 'png').toLowerCase()
  const cloudPath = `${dir || 'common'}/${Date.now()}-${Math.floor(Math.random() * 1e6)}.${ext}`
  const res = await wx.cloud.uploadFile({ cloudPath, filePath })
  return res.fileID
}

/**
 * 选择图片（含压缩提示）
 * @returns {Promise<String[]>} 本地临时路径数组
 */
function chooseImage(count, sourceType) {
  return new Promise((resolve, reject) => {
    wx.chooseMedia({
      count: count || 1,
      mediaType: ['image'],
      sourceType: sourceType || ['album', 'camera'],
      sizeType: ['compressed'],
      success: res => resolve(res.tempFiles.map(f => f.tempFilePath)),
      fail: err => {
        if (err && /cancel/.test(err.errMsg || '')) resolve([])
        else reject(err)
      }
    })
  })
}

/** fileID / cloud:// 批量转临时链接（image 组件可直接用 cloud://，此处供 canvas 等场景） */
async function getTempFileURL(fileIDs) {
  const ids = (Array.isArray(fileIDs) ? fileIDs : [fileIDs]).filter(Boolean)
  if (!ids.length) return {}
  const res = await wx.cloud.getTempFileURL({ fileList: ids })
  const map = {}
  res.fileList.forEach(f => { map[f.fileID] = f.tempFileURL })
  return map
}

/* ============================ 位置 ============================ */
/** 获取当前位置 → { longitude, latitude } */
function getLocation() {
  return new Promise((resolve, reject) => {
    wx.getLocation({
      type: 'gcj02',
      isHighAccuracy: false,
      success: res => resolve({ longitude: res.longitude, latitude: res.latitude }),
      fail: err => reject(err)
    })
  })
}
/** 地图选点 → { name, address, latitude, longitude } */
function chooseLocation() {
  return new Promise((resolve, reject) => {
    wx.chooseLocation({
      success: res => resolve({
        name: res.name || '',
        address: res.address || '',
        latitude: res.latitude,
        longitude: res.longitude
      }),
      fail: err => {
        if (err && /cancel/.test(err.errMsg || '')) resolve(null)
        else reject(err)
      }
    })
  })
}

/** 两个坐标间直线距离（米） */
function distance(lat1, lng1, lat2, lng2) {
  if ([lat1, lng1, lat2, lng2].some(v => v === undefined || v === null || isNaN(v))) return null
  const R = 6371000
  const rad = d => d * Math.PI / 180
  const dLat = rad(lat2 - lat1)
  const dLng = rad(lng2 - lng1)
  const a = Math.sin(dLat / 2) ** 2 +
    Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(dLng / 2) ** 2
  return Math.round(R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a)))
}

/** 距离友好文案 */
function distanceText(meters) {
  if (meters === null || meters === undefined) return ''
  if (meters < 100) return '100m 内'
  if (meters < 1000) return `${Math.round(meters / 10) * 10}m`
  return `${(meters / 1000).toFixed(1)}km`
}

/* ============================ 导航 ============================ */
/** 真正的 tabBar 页面（只有它们能用 switchTab 打开） */
const TAB_PAGES = ['/pages/square/square', '/pages/order/list/list', '/pages/wallet/wallet', '/pages/mine/mine']
function navTo(url) {
  if (!url) return
  /*
   * navTo 失败兜底：仅 tab 页走 switchTab；非 tab 页改用 redirectTo 替换当前页，仍失败才明确 toast。
   * （页面栈满时 navigateTo 会失败；对非 tab 页调 switchTab 必然再失败，不能静默。）
   */
  const path = String(url).split('?')[0]
  wx.navigateTo({
    url,
    fail: () => {
      if (TAB_PAGES.indexOf(path) > -1) {
        wx.switchTab({ url: path, fail: () => wx.showToast({ title: '页面打开失败，请稍后重试', icon: 'none' }) })
        return
      }
      wx.redirectTo({
        url,
        fail: () => wx.showToast({ title: '页面打开失败，请稍后重试', icon: 'none' })
      })
    }
  })
}
function switchTab(url) { wx.switchTab({ url }) }
/** ★ M4：回到首页（广场 tab）；switchTab 失败时 reLaunch 兜底 */
function goHome() {
  wx.switchTab({
    url: '/pages/square/square',
    fail: () => wx.reLaunch({ url: '/pages/square/square' })
  })
}
/** ★ M4：返回上一页；页面栈仅 1 层（深链/扫码直达）时回首页，避免 navigateBack 失败卡死 */
function backOrHome() {
  if (getCurrentPages().length > 1) {
    wx.navigateBack({ delta: 1, fail: () => goHome() })
  } else {
    goHome()
  }
}

/* ============================ 其它 ============================ */
function copyText(text, tip) {
  wx.setClipboardData({
    data: String(text || ''),
    success: () => toast(tip || '已复制')
  })
}
/** 预览图片，支持 cloud:// */
function previewImage(urls, current) {
  const list = (Array.isArray(urls) ? urls : [urls]).filter(Boolean)
  if (!list.length) return
  wx.previewImage({ urls: list, current: current || list[0] })
}
module.exports = {
  toDate, formatDate, formatTime, formatShort, fromNow, chatTime, countdown,
  toast, toastOk, loading, hideLoading, confirm, prompt, actionSheet,
  debounce,
  isStudentNo, isValidCoin, trimAll, trimMultiline,
  uploadFile, chooseImage, getTempFileURL,
  getLocation, chooseLocation, distance, distanceText,
  navTo, switchTab, goHome, backOrHome,
  copyText, previewImage
}
