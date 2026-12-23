/**
 * 聊天室（实时消息监听）
 * ==================================================================
 * 实时方案（ARCHITECTURE.md §9）：
 *   1. 先拉 history 保证首屏可见；再对 messages 集合 watch()，snapshot.docs 与已加载历史按 _id 去重合并
 *      （不覆盖已加载的更早历史），默认只渲染最近 MAX_MESSAGES 条；
 *   2. watch 出错（断线/权限变动）→ 降级为 3 秒轮询 history。
 *   MOCK 模式没有真实云环境，不建 watch，直接用 setInterval 轮询 history 模拟实时下发。
 * 连接泄漏：onUnload 必须统一调用 _stopRealtime()，关闭 watcher 并 clearInterval。
 * ==================================================================
 */
const api = require('../../../utils/api')
const util = require('../../../utils/util')

/** 一次性最多渲染多少条（长列表性能：只保留最近 100 条） */
const MAX_MESSAGES = 100
/** 每页拉取条数 */
const PAGE_SIZE = 20
/** 降级轮询间隔（§9 规定 3 秒） */
const POLL_INTERVAL = 3000
/** MOCK 模拟实时间隔（2 秒，快一点便于演示） */
const MOCK_INTERVAL = 2000
/** 相邻消息超过 5 分钟才插入一条时间分隔 */
const TIME_GAP = 5 * 60 * 1000

/** 当前用户 openid 缓存：轮询每 2 秒渲染一次，避免每次都 getApp() */
let MY_ID = ''

/** 安全解码 URL 参数（B44）：已解码 / 含普通 % 的文本不抛 URIError */
function safeDecode(v) {
  const s = v === undefined || v === null ? '' : String(v)
  if (s.indexOf('%') < 0) return s
  try { return decodeURIComponent(s) } catch (e) { return s }
}

/** 统一取可读错误文案（★ F-14：微信 API 抛的常是 {errMsg}，没有 message） */
function errText(e, fallback) {
  if (!e) return fallback || ''
  if (typeof e === 'string') return e
  return e.message || e.errMsg || e.msg || fallback || ''
}

/** 消息时间戳（兼容 Date / ISO 字符串 / 毫秒数） */
function msgTime(m) {
  const v = m && m.createTime
  if (!v) return 0
  const t = v instanceof Date ? v.getTime() : new Date(v).getTime()
  return isNaN(t) ? 0 : t
}

/** 消息去重键：优先 _id；极端缺失时用内容+时间兜底 */
function msgKey(m) {
  if (!m) return ''
  if (m._id) return String(m._id)
  return [m.fromId || '', m.createTime || '', m.type || '', m.content || ''].join('|')
}

Page({
  data: {
    chatId: '',
    /** ★ M4：深链缺 chatId 时的缺参错误态（不再停在可输入的空聊天页） */
    invalidChat: false,
    toId: '',
    toName: '',
    toAvatar: '',

    /* 消息 */
    messages: [],        // 渲染用（已算好 isMine / showTime）
    scrollInto: '',
    scrollHeight: 400,

    /* 关联订单 */
    orderId: '',
    orderNo: '',

    /* 状态 */
    inputText: '',
    sending: false,
    loading: false,
    hasMore: false,      // 还有更早的历史
    loadingMore: false,
    mockMode: false,     // 离线演示模式标识
    realtimeDegraded: false, // 实时连接断开、已降级为轮询
    keyboardHeight: 0,
    /** ★ 真机反馈：键盘弹起时 room-page 的实际像素高度（0 = 未弹起，走 CSS 100vh） */
    pageHeight: 0,
    /**
     * nav-bar 的颜色是「属性 → 内联 style」，属性只能传色值字符串：
     * 内联 style 里 var(--x) 在自定义组件内不保证解析，所以这里用与
     * app.json window / theme 完全一致的字面色（--c-card / --c-t1）。
     */
    navBg: '#FFFFFF',
    navColor: '#1A1D1F'
  },

  /* ================================================================
   * 生命周期
   * ================================================================ */
  onLoad(options) {
    const app = getApp()
    const opt = options || {}

    const chatId = safeDecode(opt.chatId)
    if (!chatId) {
      // ★ M4：缺 chatId 直接进入明确的错误态（隐藏输入栏），不靠 navigateBack 定时器（单页栈会失败）
      this.setData({ invalidChat: true })
      util.toast('会话不存在')
      return
    }

    // ★ M3：「催一下」等场景可通过 draft 预填输入框文案（不自动发送，由用户确认）
    const draft = safeDecode(opt.draft)
    this.setData({
      chatId: chatId,
      toId: safeDecode(opt.toId),
      toName: safeDecode(opt.name),
      toAvatar: safeDecode(opt.avatar),
      orderId: safeDecode(opt.orderId),
      inputText: draft || '',
      mockMode: !!app.globalData.MOCK
    })

    // ★ B25：_raw = 已加载的全部消息（升序）；_render 只取最近 MAX_MESSAGES 条展示
    this._raw = []
    /*
     * ★ B2：默认只渲染最近 MAX_MESSAGES 条；一旦用户上滑加载过更早历史，
     *   就把已加载的全部消息都渲染出来（否则 _raw 有 125 条、界面永远只显示后 100 条）。
     */
    this._renderAll = false
    this._destroyed = false
    this._scrollViewH = 0
    this._baseRoomH = 0
    this._bottomFlip = false
    this._pollPaused = false
    // ★ B24：页面是否可见（onHide 后 watch/轮询不抢着标已读，回到前台 onShow 再标）
    this._isVisible = true
    this._lastIncomingMarkAt = 0

    // 动态改导航栏标题为对方昵称
    if (this.data.toName) {
      wx.setNavigationBarTitle({ title: this.data.toName })
    } else {
      // 列表页没带昵称时兜底拉一次
      this._loadCounterpartName()
    }

    this._calcScrollHeight()
    this._loadOrder()
    this.init()

    /*
     * ★ 真机反馈：不再让 input 的 adjust-position 整页上推（旧方案 cursor-spacing + 安全区会在输入栏与键盘间留空，
     *   且系统上推会把导航栏/消息顶出视野）。改为：
     *   1) 键盘高度写入 keyboardHeight → room-page 内联 style 缩短页面（height: calc(100vh - Kpx)）；
     *   2) scroll-view 由 flex 自动收缩；若用户本就在底部附近，重设底部锚点保持最新消息可见；
     *   3) setData 渲染完成后再量一次 scroll-view 高度。
     */
    this._onKeyboard = res => {
      const h = Math.max(0, (res && res.height) || 0)
      /*
       * ★ 真机反馈二次修正：WXML 里 calc(100vh - {{k}}px) 在真机上不生效（页面没缩短，内容被系统上推顶走），
       *   改为用实测的整页高度 _baseRoomH 计算像素高度：pageHeight = 整页高 - 键盘高。
       */
      let base = this._baseRoomH
      if (!base) {
        try { base = (wx.getWindowInfo ? wx.getWindowInfo().screenHeight : wx.getSystemInfoSync().screenHeight) || 0 } catch (e) { base = 0 }
      }
      const pageHeight = h > 0 && base ? Math.max(200, Math.round(base - h)) : 0
      const patch = { keyboardHeight: h, pageHeight }
      if (this._nearBottom !== false && (this.data.messages || []).length) {
        patch.scrollInto = this._nextBottomAnchor()
      }
      this.setData(patch, () => this._measureScrollHeight())
    }
    wx.onKeyboardHeightChange(this._onKeyboard)

    // 进入即标记已读（★ F-14：自动已读静默，网络抖动不弹错）
    this.markRead(true)
  },

  onShow() {
    this._isVisible = true
    // ★ F-14：恢复 onHide 时暂停的轮询；watch 长连接不受影响（B24：隐藏时仍收消息，只是不标已读）
    if (this._pollPaused) {
      this._pollPaused = false
      this._startPolling(this._pollInterval || POLL_INTERVAL, this._pollIsMock)
    }
    this._measureScrollHeight()
    // onLoad 里已经标记过一次，首次 onShow 跳过，避免重复请求
    if (!this._firstShow) {
      this._firstShow = true
      return
    }
    // 从订单详情等页面返回，重新标记已读
    if (this.data.chatId) this.markRead(true)
  },

  onHide() {
    // ★ B24：页面切到后台/别的页面时，实时通道照常收消息，但不在隐藏时抢着标已读；
    //   回到前台由 onShow 统一 markRead，未读红点保留到用户真的看见。
    this._isVisible = false
    // ★ F-14：隐藏时暂停轮询（否则每 2/3 秒仍在拉 history 并 setData）；回到前台由 onShow 恢复
    if (this.pollTimer) {
      this._stopPolling()
      this._pollPaused = true
    }
  },

  onUnload() {
    // ★★ 必须：关闭 watch 长连接 + 清掉轮询定时器，否则连接泄漏
    this._destroyed = true
    this._isVisible = false
    this._pollPaused = false
    if (this._navTimer) {
      clearTimeout(this._navTimer)
      this._navTimer = null
    }
    this._stopRealtime()
    if (this._onKeyboard) {
      wx.offKeyboardHeightChange(this._onKeyboard)
      this._onKeyboard = null
    }
    const app = getApp()
    app.refreshTabBadge()
  },

  // ★ F-13：首屏渲染后量一次 scroll-view 真实高度（布局用 flex 撑满，不能再用 window 公式硬算）
  onReady() {
    this._measureRoomHeight()
    this._measureScrollHeight()
  },

  /** ★ M4：缺参错误态「回首页」 */
  onGoHome() {
    util.goHome()
  },

  /* ================================================================
   * 初始化：历史 + 实时
   * ================================================================ */
  async init() {
    await this.loadHistory(1)
    if (this._destroyed) return
    this._startRealtime()
  },

  /**
   * 首屏历史（page 1 = 最新一页）。
   * ★ B25：历史与实时统一走 _mergeRaw（按 _id 去重、按时间升序），不再整段替换。
   */
  async loadHistory(page) {
    if (this.data.loading) return
    this.setData({ loading: true })
    try {
      const res = await api.message.history({
        chatId: this.data.chatId,
        page: page || 1,
        size: PAGE_SIZE
      })
      if (this._destroyed) return
      const list = (res && res.list) || []
      this._mergeRaw(list)
      /*
       * ★ 入口没带 toId 时的兜底（如从主页「打招呼」/「TA 的订单」进入）：
       *   从消息的 fromId / toId 推断对方；拿到 toId 后再拉公开资料补昵称头像。
       *   以前 room 见 toId 为空就直接跳过，顶部永远是「聊天」+ 灰头像（B10）。
       */
      if (!this.data.toId && list.length) {
        const myId = this._myId()
        const other = list.map(m => (m.fromId === myId ? m.toId : m.fromId)).find(x => x && x !== myId) || ''
        if (other) {
          this.setData({ toId: other })
          if (!this.data.toName) this._loadCounterpartName()
        }
      }
      // 只渲染最近 MAX_MESSAGES 条；_raw 保留全部已加载（上滑加载的更早历史 + 实时新消息）
      // 首屏历史：进入聊天室默认定位到最新消息
      this._render(false, true)
      this.setData({ hasMore: !!(res && res.hasMore) })
    } catch (e) {
      if (!this._destroyed) util.toast(e.message)
    } finally {
      if (!this._destroyed) this.setData({ loading: false })
    }
  },

  /**
   * 建立实时监听
   * MOCK → 定时轮询；真实环境 → db.watch()，出错降级轮询
   */
  _startRealtime() {
    const app = getApp()
    const chatId = this.data.chatId

    // ---------- 分支一：离线演示模式（无云环境，watch 必然报错）----------
    if (app.globalData.MOCK) {
      this._startPolling(MOCK_INTERVAL, true)
      return
    }

    // ---------- 分支二：真实云端 watch ----------
    try {
      const db = wx.cloud.database()
      this.watcher = db.collection('messages')
        .where({ chatId: chatId })
        .orderBy('createTime', 'asc')
        .watch({
          onChange: snapshot => {
            if (this._destroyed) return
            /*
             * ★ B25：watch 快照只「合并」进 _raw（按 _id 去重、保持升序），绝不整段覆盖：
             *   快照通常只含最近一页/窗口，直接覆盖会把上滑加载的更早历史抹掉。
             */
            const docs = (snapshot && snapshot.docs) || []
            const added = this._mergeRaw(docs)
            this.setData({ realtimeDegraded: false })
            if (added.length) {
              // 新消息到达时：仅当用户本来就在底部附近，或新增里有自己发的消息，才滚到底；
              // 用户正在上滑看旧消息时不打断（原先是无条件 _render(false) 滚到底）
              const mineAdded = added.some(m => m && m.fromId && m.fromId === this._myId())
              this._render(false, mineAdded)
              // ★ B24：页面可见时，收到对方新消息就标已读（与轮询分支同一套节流逻辑）
              if (added.some(m => m && m.fromId && m.fromId !== this._myId())) this._maybeMarkRead()
            }
          },
          onError: err => {
            // 实时连接失败 → 降级为 3 秒轮询，并提示用户
            console.warn('[chat] watch 失败，降级轮询：', err && (err.errMsg || err.message))
            if (this.watcher) {
              try { this.watcher.close() } catch (e) {}
              this.watcher = null
            }
            this.setData({ realtimeDegraded: true })
            util.toast('实时连接已断开，已切换轮询')
            this._startPolling(POLL_INTERVAL, false)
          }
        })
    } catch (e) {
      // 云环境未就绪等情况，同样降级，保证功能可用
      console.warn('[chat] 无法建立 watch，降级轮询：', e.message)
      this.setData({ realtimeDegraded: true })
      this._startPolling(POLL_INTERVAL, false)
    }
  },

  /** 轮询降级方案（MOCK / watch 断线）：只合并新消息，不覆盖已加载的更早历史（B25） */
  _startPolling(interval, isMock) {
    this._stopPolling()
    this._pollInterval = interval || POLL_INTERVAL
    this._pollIsMock = !!isMock
    if (isMock) this.setData({ mockMode: true })
    // ★ F-14：页面不可见时不跑定时器；watch 降级时若页面在后台，先挂起等 onShow 恢复
    if (!this._isVisible) {
      this._pollPaused = true
      return
    }
    this._pollPaused = false
    this.pollTimer = setInterval(async () => {
      // 页面已销毁就直接退出，避免在已卸载的页面上 setData
      if (this._destroyed || this._pollBusy || !this._isVisible) return
      this._pollBusy = true
      try {
        let addedAll = []
        /*
         * 轮询补齐：从最新一页往前翻，直到碰到已加载消息（overlap）或没有更多，
         * 避免两次轮询间新增超过 20 条时在已加载历史与新消息之间留下空洞；最多补 5 页。
         */
        for (let p = 1; p <= 5; p++) {
          const res = await api.message.history({
            chatId: this.data.chatId,
            page: p,
            size: PAGE_SIZE
          })
          if (this._destroyed) return
          const docs = (res && res.list) || []
          const known = {}
          ;(this._raw || []).forEach(m => { const k = msgKey(m); if (k) known[k] = true })
          const overlap = docs.some(m => known[msgKey(m)])
          const added = this._mergeRaw(docs)
          addedAll = addedAll.concat(added)
          if (!docs.length || !(res && res.hasMore) || overlap || !added.length) break
        }
        if (addedAll.length) {
          const mineAdded = addedAll.some(m => m && m.fromId && m.fromId === this._myId())
          this._render(false, mineAdded)
          // ★ B24：只有「对方的新消息」且页面可见才标已读；自己发的不重复触发
          if (addedAll.some(m => m && m.fromId && m.fromId !== this._myId())) this._maybeMarkRead()
        }
      } catch (e) {
        // 轮询失败静默处理，下一次继续
      } finally {
        this._pollBusy = false
      }
    }, this._pollInterval)
  },

  /** 停止一切实时通道（★ 关键：页面销毁必须调用） */
  _stopRealtime() {
    if (this.watcher) {
      try { this.watcher.close() } catch (e) {}
      this.watcher = null
    }
    this._stopPolling()
  },

  _stopPolling() {
    if (this.pollTimer) {
      clearInterval(this.pollTimer)
      this.pollTimer = null
    }
  },

  /* ================================================================
   * 渲染处理
   * ================================================================ */
  /** 当前用户 openid（登录是异步的 → 惰性补齐） */
  _myId() {
    // ★ F-12：每次读当前登录态，账号切换（内部账号登录/退出 reLaunch）后不会继续用旧 openid；
    //   仅当 globalData.openid 暂时为空时回退上次缓存。
    const cur = (getApp().globalData && getApp().globalData.openid) || ''
    if (cur) MY_ID = cur
    return cur || MY_ID || ''
  },

  /**
   * 把一批消息合并进 _raw：按 _id 去重、按 createTime 升序（B25）。
   * 只合并、不替换 —— 实时快照/最新一页不能抹掉已加载的更早历史。
   * @returns {Array} 本次真正新增的消息
   */
  _mergeRaw(list) {
    const incoming = Array.isArray(list) ? list.filter(Boolean) : []
    if (!incoming.length) return []
    if (!Array.isArray(this._raw)) this._raw = []
    const known = {}
    this._raw.forEach(m => { const k = msgKey(m); if (k) known[k] = true })
    const added = []
    incoming.forEach(m => {
      const k = msgKey(m)
      if (!k || known[k]) return
      known[k] = true
      added.push(m)
    })
    if (!added.length) return []
    // 稳定排序：同一毫秒的消息保持原有先后顺序
    this._raw = this._raw.concat(added).sort((a, b) => msgTime(a) - msgTime(b))
    return added
  },

  /**
   * 计算 isMine / 时间分隔 / 滚动锚点。_raw 保留全部已加载消息，只渲染最近 MAX_MESSAGES 条。
   * @param {Boolean} keepScroll true=上滑加载更早历史：保持当前阅读位置
   * @param {Boolean} forceBottom true=首次加载 / 自己发的消息：必须滚到底
   * 其余情况仅在 _nearBottom !== false（用户本来就在底部附近）时滚底，否则不改变滚动位置。
   */
  _render(keepScroll, forceBottom, anchorId) {
    const myId = this._myId()
    const all = this._raw || []
    // ★ B2：上滑加载过更早历史后渲染全部已加载消息；默认仍只取最近 MAX_MESSAGES 条
    const source = this._renderAll ? all : all.slice(-MAX_MESSAGES)
    const rows = []
    let lastTime = 0

    source.forEach((m, i) => {
      const msg = m || {}
      const t = msgTime(msg)
      // 相邻消息超过 5 分钟才显示一次时间分隔
      const showTime = !!t && (i === 0 || t - lastTime > TIME_GAP)
      if (t) lastTime = t
      const isImage = msg.type === 'image'
      rows.push({
        _id: msg._id || ('local_' + i),
        isMine: !!msg.fromId && msg.fromId === myId,
        isImage: isImage,
        content: isImage ? '' : (msg.content || ''),
        image: isImage ? (msg.content || '') : '',
        showTime: showTime,
        timeText: showTime && t ? util.chatTime(msg.createTime) : ''
      })
    })

    const patch = { messages: rows }
    const shouldScroll = !keepScroll && (!!forceBottom || this._nearBottom !== false)
    // 滚底用两个交替锚点，避免同值 scrollInto 不再次触发滚动；不需要滚底时清空。
    // keepScroll=true（上滑加载更早历史）时用 anchorId 把原第一条可见消息钉在顶部，避免阅读位置被冲走。
    patch.scrollInto = (keepScroll && anchorId)
      ? anchorId
      : (shouldScroll ? (rows.length ? this._nextBottomAnchor() : '') : '')
    this.setData(patch, () => {
      if (shouldScroll) this._nearBottom = true
      this._measureScrollHeight()
    })
  },

  /** 底部锚点交替（F-13）：返回下一个要滚到的锚点 id */
  _nextBottomAnchor() {
    this._bottomFlip = !this._bottomFlip
    return this._bottomFlip ? 'msg-bottom-b' : 'msg-bottom-a'
  },

  /**
   * 量整页（room-page）在键盘收起时的像素高度（★ 真机反馈）：
   * 键盘弹起时用它减 keyboardHeight 得到缩短后的页面高度；不能用 windowHeight（自定义导航下 100vh 是整屏高）。
   */
  _measureRoomHeight() {
    try {
      wx.createSelectorQuery().in(this).select('.room-page').boundingClientRect(rect => {
        if (this._destroyed || !rect || !rect.height) return
        if (this.data.keyboardHeight > 0) return   // 键盘弹起中量到的是缩短后的高度，不作为基准
        this._baseRoomH = Math.round(rect.height)
      }).exec()
    } catch (e) { /* 忽略测量失败，键盘事件里回退 screenHeight */ }
  },

  /**
   * 量 scroll-view 的真实可视高度（F-13）：
   * 布局改为 `.room-page{height:100vh}` + `.msg-scroll{flex:1;min-height:0}` 后，
   * 高度由 flex 分配（受模式提示条/安全区影响），不能再用 window 公式估算。
   */
  _measureScrollHeight() {
    try {
      wx.createSelectorQuery().in(this).select('.msg-scroll').boundingClientRect(rect => {
        if (this._destroyed || !rect || !rect.height) return
        this._scrollViewH = rect.height
        const h = Math.round(rect.height)
        if (h !== Number(this.data.scrollHeight)) this.setData({ scrollHeight: h })
      }).exec()
    } catch (e) { /* 忽略测量失败，onScroll 会回退 data.scrollHeight */ }
  },

  /**
   * scroll-view 滚动事件：记录用户当前是否在「底部附近」（距底 ≤ 80px 视为在底部）。
   * 用于决定收到新消息时要不要自动滚到底 — 正在上滑看旧消息时保持当前位置不打断。
   * 注：e.detail 里带 scrollTop / scrollHeight（不同基础库若缺 scrollHeight，
   *     则沿用上一次观察到的内容高度；都没有时保持原判断不动）。
   */
  onScroll(e) {
    const d = (e && e.detail) || {}
    const top = Number(d.scrollTop) || 0
    const contentH = Number(d.scrollHeight) || this._scrollContentH || 0
    if (contentH) this._scrollContentH = contentH
    const viewH = Number(this._scrollViewH) || Number(this.data.scrollHeight) || 0
    if (!viewH || !contentH) return
    this._nearBottom = top + viewH >= contentH - 80
  },

  /** 文案兜底：列表页没带昵称时拉一次对方公开资料 */
  async _loadCounterpartName() {
    if (!this.data.toId) return
    try {
      const res = await api.login.getUser({ openid: this.data.toId })
      const u = (res && res.user) || {}
      const name = u.nickName || '聊天'
      this.setData({ toName: name, toAvatar: u.avatarUrl || this.data.toAvatar })
      wx.setNavigationBarTitle({ title: name })
    } catch (e) {
      wx.setNavigationBarTitle({ title: '聊天' })
    }
  },

  /** 有关联订单时，导航栏右侧显示「查看订单」 */
  async _loadOrder() {
    if (!this.data.orderId) return
    try {
      const res = await api.order.detail({ orderId: this.data.orderId })
      const order = (res && res.order) || {}
      this.setData({ orderNo: order.orderNo || '' })
    } catch (e) {
      // 无权查看（例如订单已被删除）则隐藏入口，不打扰用户
      this.setData({ orderId: '' })
    }
  },

  /** 重新测量 scroll-view 高度（保留给键盘/失焦回调调用）。
   *  布局由 flex 分配剩余空间，高度以 boundingClientRect 为准，不再用 window 公式硬算。 */
  _calcScrollHeight(keyboardH) {
    this._measureScrollHeight()
  },

  /* ================================================================
   * 发送
   * ================================================================ */
  onInput(e) {
    this.setData({ inputText: e.detail.value || '' })
  },

  /** 输入框失焦（发送按钮点击时也应先收键盘） */
  onBlur() {
    // ★ 真机反馈：键盘收起后页面高度恢复 100vh，渲染完再量一次 scroll-view
    this.setData({ keyboardHeight: 0, pageHeight: 0 }, () => this._measureScrollHeight())
  },

  /** 发送文本 */
  async onSend() {
    const text = util.trimAll(this.data.inputText)
    if (!text) {
      util.toast('请输入内容')
      return
    }
    if (this.data.sending) return
    this.setData({ sending: true })

    try {
      // ★ L2：每次发送尝试带幂等键（弱网超时重试由 cloud.js 用同一 payload 重发，服务端按 token 去重）
      const clientToken = 'msg_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 10)
      const payload = {
        chatId: this.data.chatId,
        toId: this.data.toId,
        content: text,
        type: 'text',
        clientToken: clientToken
      }
      const res = await api.message.send(payload)
      /*
       * ★ L6：发送成功后用服务端返回的 msgId/createTime 立刻本地追加并上屏，
       *   不再等 watch 推送或 2s/3s 轮询；后续 watch/轮询/history 回来时 _mergeRaw 按 _id 去重。
       */
      this.setData({ inputText: '' })
      this._appendSentMessage(res, payload)
    } catch (e) {
      util.toast(errText(e, '发送失败，请重试'))
    } finally {
      this.setData({ sending: false })
    }
  },

  /** 发送图片：选图 → 上传云存储 → 发 image 消息 */
  async onSendImage() {
    if (this.data.sending) return
    try {
      const paths = await util.chooseImage(1)
      const local = (paths && paths[0]) || ''
      if (!local) return

      this.setData({ sending: true })
      const app = getApp()
      let fileId = local
      if (app.globalData.MOCK) {
        // 离线模式没有云存储，直接用本地临时路径当图片地址展示
        fileId = local
      } else {
        util.loading('上传中')
        fileId = await util.uploadFile(local, 'chat')
        util.hideLoading()
      }

      // ★ L2/L6：带幂等键发送；成功后立刻本地追加图片消息，不等轮询
      const clientToken = 'img_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 10)
      const payload = {
        chatId: this.data.chatId,
        toId: this.data.toId,
        content: fileId,
        type: 'image',
        clientToken: clientToken
      }
      const res = await api.message.send(payload)
      this._appendSentMessage(res, payload)
    } catch (e) {
      util.hideLoading()
      util.toast(errText(e, '发送图片失败，请重试'))
    } finally {
      this.setData({ sending: false })
    }
  },

  /**
   * ★ L6：把自己刚发送成功的消息立即并入 _raw 并渲染（乐观上屏，但用服务端返回的真实 _id/createTime）。
   *   之后 watch/轮询/history 带回同一条消息时，_mergeRaw 按 msgKey(_id) 去重，不会出现两条。
   */
  _appendSentMessage(res, payload) {
    const myId = this._myId()
    const msg = {
      _id: (res && res.msgId) || ('local_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8)),
      _openid: myId,
      chatId: this.data.chatId,
      fromId: myId,
      toId: this.data.toId,
      type: (payload && payload.type) || 'text',
      content: (payload && payload.content) || '',
      read: false,
      createTime: (res && res.createTime) || Date.now()
    }
    this._nearBottom = true
    const added = this._mergeRaw([msg])
    if (added.length) this._render(false, true)
    else this.setData({ scrollInto: (this.data.messages || []).length ? this._nextBottomAnchor() : '' })
  },

  /** 点击图片放大预览 */
  onPreview(e) {
    const url = e.currentTarget.dataset.url
    const urls = this.data.messages.filter(m => m.isImage && m.image).map(m => m.image)
    util.previewImage(urls, url)
  },

  /* ================================================================
   * 已读 / 订单
   * ================================================================ */
  /** 节流标记已读：800ms 内只调一次 read；页面不可见/已销毁时不调用。 */
  _maybeMarkRead() {
    if (this._destroyed || !this._isVisible) return
    const now = Date.now()
    // 只对「由新消息触发的自动已读」做节流；不能用 onLoad/onShow 的 markRead 时间来压住
    // 刚进页面后 800ms 内到达的第一条新消息（否则它会一直未读）。
    if (now - (this._lastIncomingMarkAt || 0) < 800) return
    this._lastIncomingMarkAt = now
    this.markRead(true)
  },

  async markRead(silent) {
    if (!this.data.chatId) return
    try {
      await api.message.read({ chatId: this.data.chatId })
    } catch (e) {
      if (!silent) util.toast(errText(e, '操作失败，请重试'))
    }
  },

  /** 导航栏右侧「查看订单」 */
  goOrder() {
    if (!this.data.orderId) return
    wx.navigateTo({ url: '/pages/order/detail/detail?orderId=' + this.data.orderId })
  },

  /** 上滑到顶：加载更早的历史（长列表分页） */
  async onScrollUpper() {
    if (this.data.loading || this.data.loadingMore || !this.data.hasMore) return
    if (this._destroyed) return
    // ★ B2：记录当前第一条可见消息，加载更早历史后用它做滚动锚点
    const anchorId = (this.data.messages && this.data.messages.length)
      ? ('msg-' + this.data.messages[0]._id)
      : ''
    // scroll-upper 是「到达顶部」时触发，这里再补一层时间节流，避免抖动反复请求
    const now = Date.now()
    if (this._upperLock && now - this._upperLock < 800) return
    this._upperLock = now

    this.setData({ loadingMore: true })
    try {
      /*
       * 从「已加载条数」反推页号（floor(N / PAGE_SIZE) + 1），不固定 page+1；整页合并去重，
       * 这样实时新消息挤后也不会重复或跳页，已加载的更早历史也不会丢。
       */
      const loaded = (this._raw || []).length
      const page = Math.floor(loaded / PAGE_SIZE) + 1
      const res = await api.message.history({
        chatId: this.data.chatId,
        page: page,
        size: PAGE_SIZE
      })
      if (this._destroyed) return
      const list = (res && res.list) || []
      const added = this._mergeRaw(list)
      if (added.length) {
        // ★ B2：一旦加载过更早历史，就渲染全部已加载消息，而不是继续 slice(-100)
        this._renderAll = true
        this._render(true, false, anchorId)
      }
      this.setData({ hasMore: !!(res && res.hasMore) && list.length > 0 })
    } catch (e) {
      // 翻页失败不打断聊天，静默即可（toast 会盖住输入框）
      console.warn('[chat] 加载更早消息失败：', e.message)
    } finally {
      if (!this._destroyed) this.setData({ loadingMore: false })
    }
  },

  onShareAppMessage() {
    return { title: '校园时间银行 · 用技能换技能', path: '/pages/square/square' }
  }
})
