/**
 * 搜索页
 * ------------------------------------------------------------------
 * 未输入：搜索历史（本地存储，最多 10 条）+ 热门标签
 * 输入后：结果列表（关键词高亮）+ 分页加载
 * 说明：高亮采用「切片成多个 text」方案（不使用 rich-text，天然免疫 HTML 注入）。
 * ------------------------------------------------------------------
 */
const api = require('../../utils/api')
const util = require('../../utils/util')

const PAGE_SIZE = 10
const HISTORY_KEY = 'searchHistory'
const HISTORY_MAX = 10

/** 热门标签（写死在页面内） */
const HOT_TAGS = ['吉他', '证件照', '高数', 'PPT', '羽毛球', '修电脑', '口语', '简历']

Page({
  data: {
    keyword: '',
    inputFocus: false,
    searched: false,        // 是否已执行过搜索
    searching: false,

    hotTags: HOT_TAGS,
    hotCats: [],            // 热门分类（config.hotCategories → 分类名），见 loadHotCategories
    history: [],

    list: [],               // 结果列表（title 为切片数组，用于高亮）
    page: 1,
    total: 0,
    hasMore: true,
    loadingMore: false,
    loadError: false
  },

  onLoad() {
    const history = this._readHistory()
    // 400ms 防抖：输入过程中不请求
    this._debouncedSearch = util.debounce(() => this.doSearch(), 400)
    this.setData({ history: history, inputFocus: true })
    this.loadHotCategories()
  },

  // ★ F-16：离开页面清掉防抖定时器，避免返回后仍触发 doSearch / setData
  onUnload() {
    if (this._debouncedSearch && this._debouncedSearch.cancel) this._debouncedSearch.cancel()
  },

  /**
   * 加载「热门分类」。
   *
   * config.hotCategories 里存的是**分类 _id**（如 ['c1','c2','c3']），
   * 需要映射成分类名才能展示与搜索。注意：initdb 种下的是**分类 id**，
   * 不是名字，页面侧必须自己映射，不要假定它已经是可展示的文案。
   *
   * 失败时保持空数组，wxml 的 wx:if 会让整个区块隐藏，不影响搜索主流程。
   */
  loadHotCategories() {
    const app = getApp()
    const ids = (app.globalData.config && app.globalData.config.hotCategories) || []
    if (!ids.length) return
    api.skill.categories()
      .then((res) => {
        const map = {}
        ;((res && res.list) || []).forEach((c) => { map[c._id] = c })
        const hotCats = ids.map((id) => map[id]).filter(Boolean)
        if (hotCats.length) this.setData({ hotCats })
      })
      .catch(() => { /* 拿不到就隐藏区块，不打扰用户 */ })
  },

  /* ================================================================
   * 搜索历史（本地存储）
   * ================================================================ */
  _readHistory() {
    let list = []
    try {
      list = wx.getStorageSync(HISTORY_KEY) || []
    } catch (e) {
      list = []
    }
    return Array.isArray(list) ? list.slice(0, HISTORY_MAX) : []
  },

  _writeHistory(list) {
    const arr = (list || []).slice(0, HISTORY_MAX)
    try {
      wx.setStorageSync(HISTORY_KEY, arr)
    } catch (e) { /* 存储失败不影响主流程 */ }
    return arr
  },

  /** 记录一条搜索词（去重 + 置顶） */
  _pushHistory(kw) {
    const k = util.trimAll(kw)
    if (!k) return
    const list = [k].concat(this.data.history.filter(h => h !== k))
    this.setData({ history: this._writeHistory(list) })
  },

  /** 单个删除 */
  onDeleteHistory(e) {
    const k = e.currentTarget.dataset.kw
    const list = this.data.history.filter(h => h !== k)
    this.setData({ history: this._writeHistory(list) })
  },

  /** 全部清空 */
  async onClearHistory() {
    const ok = await util.confirm('确定清空全部搜索历史吗？')
    if (!ok) return
    wx.removeStorageSync(HISTORY_KEY)
    this.setData({ history: [] })
    util.toastOk('已清空')
  },

  /* ================================================================
   * 输入 / 触发搜索
   * ================================================================ */
  onInput(e) {
    const kw = (e.detail && e.detail.value) || ''
    if (!util.trimAll(kw)) {
      // 作废可能仍在途的旧请求，避免它回来把旧结果写进已清空的搜索态
      this._seq = (this._seq || 0) + 1
      // ★ L3：清空输入时取消防抖，避免 400ms 后又发一次空搜索
      if (this._debouncedSearch && this._debouncedSearch.cancel) this._debouncedSearch.cancel()
      // 清空后回到「历史 + 热门」态
      this.setData({
        keyword: kw,
        searched: false,
        searching: false,
        list: [],
        page: 1,
        total: 0,
        hasMore: true,
        loadError: false
        // ★ L3：删到空白时不再强制 inputFocus:false（以前会把键盘收起，想继续输入还得再点一下）
      })
      return
    }
    /*
     * ★ B21：关键词一变就清掉旧结果（含 total），防抖期间显示骨架屏；
     *   不能让上一个关键词的结果挂在新关键词下；请求失败进入错误态。
     */
    // 立即作废旧关键词的在途请求：否则它可能在防抖触发前返回，把旧结果显示在新关键词下
    this._seq = (this._seq || 0) + 1
    this.setData({
      keyword: kw,
      searched: true,
      searching: true,
      list: [],
      page: 1,
      total: 0,
      hasMore: true,
      loadError: false
    })
    this._debouncedSearch()
  },

  /** 键盘「搜索」 */
  onConfirm(e) {
    const kw = (e.detail && e.detail.value) || this.data.keyword
    this.setData({ keyword: kw, inputFocus: false })
    // ★ L3：立刻搜索前取消防抖，避免 400ms 后同一关键词再发一次
    if (this._debouncedSearch && this._debouncedSearch.cancel) this._debouncedSearch.cancel()
    this.doSearch()
  },

  /** 清空输入框 */
  onClear() {
    this._seq = (this._seq || 0) + 1
    if (this._debouncedSearch && this._debouncedSearch.cancel) this._debouncedSearch.cancel()
    this.setData({
      keyword: '',
      searched: false,
      searching: false,
      list: [],
      page: 1,
      total: 0,
      hasMore: true,
      loadError: false,
      inputFocus: true
    })
  },

  /** 点击历史 / 热门标签 */
  onTagTap(e) {
    const kw = e.currentTarget.dataset.kw || ''
    if (!kw) return
    this.setData({ keyword: kw, inputFocus: false })
    // ★ L3：点标签立即搜索前取消防抖，避免刚输入的关键词在 400ms 后再发一次
    if (this._debouncedSearch && this._debouncedSearch.cancel) this._debouncedSearch.cancel()
    this.doSearch()
  },

  /* ================================================================
   * 结果
   * ================================================================ */
  /** 按 Unicode 码点做小写展开并记录对应原串下标：个别字符小写后长度会变，不能直接用 indexOf 下标切原串。 */
  _lowerMap(s) {
    let lower = ''
    const map = []
    let o = 0
    for (const ch of s) {
      const lc = ch.toLowerCase()
      for (let j = 0; j < lc.length; j++) {
        map.push(o)
        lower += lc[j]
      }
      o += ch.length
    }
    map.push(s.length)
    return { lower: lower, map: map }
  },

  /** 小写命中区间 [lStart, lEnd) → 原串区间；若只命中展开字符的一部分，则扩到完整原字符 */
  _origRange(map, lStart, lEnd, s) {
    let start = map[lStart]
    let end = map[lEnd]
    if (start === undefined) start = s.length
    if (end === undefined) end = s.length
    if (end <= start && start < s.length) {
      const cp = s.codePointAt(start)
      end = start + (cp > 0xFFFF ? 2 : 1)
    }
    return [start, end]
  },

  /**
   * 关键词切片：把命中词单独成片，交给 wxml 用不同样式渲染。
   * 纯文本切片 + wxml 逐片包 <text>，不使用 rich-text，天然免疫 HTML 注入。
   * ★ L1：统一用 _lowerMap / _origRange 做「小写下标 → 原串下标」映射，保证切片边界正确且拼接后等于原文。
   */
  _slice(text, kw) {
    const s = String(text == null ? '' : text)
    const k = String(kw == null ? '' : kw)
    if (!k) return [{ t: s, hit: false }]
    const kl = k.toLowerCase()
    if (!kl) return [{ t: s, hit: false }]
    const lm = this._lowerMap(s)
    const lower = lm.lower
    const map = lm.map
    const out = []
    let i = 0
    let tailStart = 0
    while (i < lower.length) {
      const idx = lower.indexOf(kl, i)
      if (idx < 0) break
      const range = this._origRange(map, idx, idx + kl.length, s)
      if (range[0] < tailStart) range[0] = tailStart
      if (range[0] > tailStart) out.push({ t: s.slice(tailStart, range[0]), hit: false })
      if (range[1] > range[0]) out.push({ t: s.slice(range[0], range[1]), hit: true })
      tailStart = Math.max(tailStart, range[1])
      i = idx + kl.length
    }
    if (tailStart < s.length) out.push({ t: s.slice(tailStart), hit: false })
    return out.filter(p => p.t !== '')
  },

  /** 为一条结果生成高亮片段：标题 + 描述命中处 */
  _decorate(it, kw) {
    const o = Object.assign({}, it || {})
    o.titleParts = this._slice(o.title, kw)
    const descHit = String(o.desc || '').toLowerCase().indexOf(String(kw).toLowerCase()) > -1
    o.descParts = descHit ? this._slice(this._clip(o.desc, kw, 26), kw) : []
    return o
  },

  /** 截取关键词前后文，避免详情整段太长 */
  _clip(text, kw, radius) {
    const s = String(text == null ? '' : text).replace(/\s+/g, ' ')
    const k = String(kw == null ? '' : kw)
    if (!k) return s.slice(0, radius * 2)
    const lm = this._lowerMap(s)
    const idx = lm.lower.indexOf(k.toLowerCase())
    if (idx < 0) return s.slice(0, radius * 2)
    const range = this._origRange(lm.map, idx, idx + k.length, s)
    const start = Math.max(0, range[0] - radius)
    const end = Math.min(s.length, range[1] + radius)
    return (start > 0 ? '…' : '') + s.slice(start, end) + (end < s.length ? '…' : '')
  },

  async doSearch(reset) {
    const kw = util.trimAll(this.data.keyword)
    if (!kw) return
    const toFirst = reset !== false     // 默认视为重置到第 1 页
    if (!toFirst && (this.data.loadingMore || this.data.searching || !this.data.hasMore || this.data.loadError)) return
    const page = toFirst ? 1 : this.data.page + 1

    // 请求序号：连续输入时丢弃过期响应（新请求直接顶掉旧请求，不再用 _querying 丢掉新搜索）
    const seq = (this._seq = (this._seq || 0) + 1)
    if (toFirst) {
      // ★ B21：重新搜索先清空旧结果/总数，骨架屏期间不展示旧关键词的结果
      this.setData({ searching: true, loadingMore: false, loadError: false, list: [], page: 1, total: 0, hasMore: true })
    } else {
      this.setData({ loadingMore: true, loadError: false })
    }
    try {
      const res = await api.skill.list({ keyword: kw, page: page, size: PAGE_SIZE, sort: 'new' })
      if (seq !== this._seq) return
      const rows = (res && res.list) || []
      const mapped = rows.map(it => this._decorate(it, kw))
      this._pushHistory(kw)
      this.setData({
        list: toFirst ? mapped : this.data.list.concat(mapped),
        page: page,
        total: (res && res.total) || mapped.length,
        hasMore: !!(res && res.hasMore),
        searched: true,
        loadError: false
      })
    } catch (e) {
      if (seq !== this._seq) return
      // ★ B21：失败时清掉旧 list/total（wxml 里错误态优先于结果分支）
      this.setData({ loadError: true, searched: true, list: [], page: 1, total: 0, hasMore: false })
      util.toast(e.message)
    } finally {
      // 旧请求的 finally 不能把新请求的 searching/loadingMore 提前关掉
      if (seq === this._seq) this.setData({ searching: false, loadingMore: false })
    }
  },

  /** 结果卡片 → 详情（skill-card 事件带 item，高亮行只用 data-id） */
  onCard(e) {
    const item = (e.detail && e.detail.item) || {}
    const id = item._id || (e.currentTarget && e.currentTarget.dataset && e.currentTarget.dataset.id) || ''
    if (!id) return
    wx.navigateTo({ url: `/pages/skill/detail/detail?id=${id}` })
  },

  /** ★ H3：搜索结果作者栏 → 作者主页 */
  onAuthor(e) {
    const openid = (e.detail && e.detail.openid) || ''
    if (!openid) return
    wx.navigateTo({
      url: `/pages/user/home/home?openid=${encodeURIComponent(openid)}`,
      fail: () => util.toast('页面打开失败，请稍后重试')
    })
  },

  /** 空态 / 失败态的按钮 */
  onRetry() {
    this.doSearch(true)
  },

  onGoPublish() {
    wx.navigateTo({ url: '/pages/publish/publish', fail: () => {} })
  },

  /* ================================================================
   * 触底分页
   * ================================================================ */
  onReachBottom() {
    if (!this.data.searched || this.data.searching || !this.data.hasMore || this.data.loadingMore || this.data.loadError || !this.data.list.length) return
    this.doSearch(false)
  }
})
