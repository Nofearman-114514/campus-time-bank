/**
 * 技能广场（首页 · tab①）
 * ------------------------------------------------------------------
 * 结构：渐变头部（定位 + 搜索）→ 轮播 → 分类横滑 → 吸顶筛选行 → 技能列表
 * 所有网络请求走 utils/api.js；样式只用 CSS 变量 + styles/common.wxss 原子类。
 * ------------------------------------------------------------------
 */
const api = require('../../utils/api')
const util = require('../../utils/util')
const constants = require('../../utils/constants')

const PAGE_SIZE = 10

Page({
  data: {
    /* 定位 */
    locationName: '',
    located: false,        // 是否已成功定位
    locationDenied: false,
    locating: false,

    /* 轮播 */
    banners: [],

    /* 分类 */
    categories: [],
    activeCategoryId: '',

    /* 筛选 */
    typeFilters: [
      { key: '', text: '全部' },
      { key: 'offer', text: '我能提供' },
      { key: 'need', text: '我要求助' }
    ],
    type: '',
    sorts: constants.SKILL_SORT,
    sort: 'new',

    /* 列表 */
    list: [],
    page: 1,
    hasMore: true,
    total: 0,
    firstLoaded: false,   // 首次加载完成前显示骨架屏
    loading: false,       // 正在请求
    loadingMore: false,   // 正在加载下一页
    loadError: false
  },

  /* ================================================================
   * 生命周期
   * ================================================================ */
  onLoad() {
    // 发布 / 编辑成功后自动刷新第一页
    const app = getApp()
    this._onSkillChange = () => this.resetAndLoad()
    app.on('skillChange', this._onSkillChange)
    /*
     * ★ B14：逆地址解析是异步增强（getLocation 不会等它）；配置了 QQMAP_KEY 时，
     *   解析完成会 emit('locationName')。此前全项目没人监听 → 首页位置名一直不更新。
     */
    this._onLocationName = (name) => {
      if (name) this.setData({ locationName: name })
    }
    app.on('locationName', this._onLocationName)

    this.loadBase()
    this.loadList(true)
    this.loadLocation()
  },

  onShow() {
    const app = getApp()
    app.selectTab(this, 0)
    // ★ B3：切回缓存的广场页时，刷新本页 tabBar 实例的未读角标（以前只同步 selected，角标一直是旧的）
    app.refreshTabBadge()
  },

  onUnload() {
    const app = getApp()
    app.off('skillChange', this._onSkillChange)
    app.off('locationName', this._onLocationName)
  },

  /* ================================================================
   * 基础数据：轮播 + 分类
   * ================================================================ */
  async loadBase() {
    // 分类
    try {
      const res = await api.skill.categories({})
      const list = (res && res.list) || []
      this.setData({ categories: list.length ? list : constants.DEFAULT_CATEGORIES })
    } catch (e) {
      // 分类拿不到不阻断，降级为内置默认分类
      this.setData({ categories: constants.DEFAULT_CATEGORIES })
    }
    // 轮播
    try {
      const res = await api.skill.banners({})
      // ★ 云端 banners 的 image 可能还是空（initdb 幂等，不会改已存在文档）——
      //   为空时按 _id 兜底到本地打包的三张图，保证在线模式也能看到轮播图
      const list = ((res && res.list) || []).map(b => {
        if (b && b.image) return b
        const m = /^b([123])$/.exec((b && b._id) || '')
        return Object.assign({}, b, { image: m ? '/images/banner-' + m[1] + '.png' : '' })
      })
      this.setData({ banners: list })
    } catch (e) {
      this.setData({ banners: [] })
    }
  },

  /* ================================================================
   * 列表
   * ================================================================ */
  /** 组装请求参数 */
  buildParams(page) {
    const app = getApp()
    const loc = app.globalData.location || null
    const p = {
      page: page,
      size: PAGE_SIZE,
      categoryId: this.data.activeCategoryId || '',
      type: this.data.type || '',
      sort: this.data.sort || 'new'
    }
    if (loc && (p.sort === 'near' || page === 1)) {
      p.longitude = loc.longitude
      p.latitude = loc.latitude
    }
    return p
  },

  /** 加载中时切换了筛选条件 → 记下待重刷标记 */
  _markDirty() {
    if (this.data.loading) this._pendingReset = true
  },

  /**
   * @param {Boolean} reset 是否重置到第 1 页
   */
  async loadList(reset) {
    // ★ F-09：只有 loadMore 才防重；reset（筛选切换 / 下拉刷新 / onShow）一律发新请求，序号丢弃旧响应
    if (!reset && (this.data.loading || this.data.loadingMore)) return
    this._pendingReset = false
    const page = reset ? 1 : this.data.page + 1
    const seq = (this._seq = (this._seq || 0) + 1)   // 请求序号：丢弃过期响应
    const params = this.buildParams(page)
    this.setData({ loading: true, loadingMore: !reset && this.data.list.length > 0 })

    try {
      const res = await api.skill.list(params)
      if (seq !== this._seq) return          // 已有更新的请求，本次结果作废
      const rows = (res && res.list) || []
      const list = reset ? rows : this.data.list.concat(rows)
      this.setData({
        list: list,
        page: page,
        total: (res && res.total) || list.length,
        hasMore: !!(res && res.hasMore),
        loadError: false
      })
    } catch (e) {
      if (seq !== this._seq) return
      this.setData({ loadError: true })
      util.toast(e.message)
    } finally {
      // 旧请求的 finally 不能把新请求的 loading 清掉，也不能按旧条件触发重刷
      if (seq === this._seq) {
        this.setData({ loading: false, loadingMore: false, firstLoaded: true })
        // 请求期间用户又改了筛选条件 → 用最新条件重刷一次
        if (this._pendingReset) this.loadList(true)
      }
    }
  },

  /** 重置到第 1 页并加载 */
  resetAndLoad() {
    this.setData({ page: 1, hasMore: true })
    return this.loadList(true)
  },

  /* ================================================================
   * 交互
   * ================================================================ */
  /** 分类切换 */
  onCategory(e) {
    const id = e.currentTarget.dataset.id || ''
    if (id === this.data.activeCategoryId) return
    this._markDirty()
    this.setData({ activeCategoryId: id })
    this.resetAndLoad()
  },

  /** 类型筛选：全部 / 我能提供 / 我要求助 */
  onType(e) {
    const key = e.currentTarget.dataset.key || ''
    if (key === this.data.type) return
    this._markDirty()
    this.setData({ type: key })
    this.resetAndLoad()
  },

  /** 排序切换；未授权定位时禁止「离我最近」 */
  onSort(e) {
    const key = e.currentTarget.dataset.key || 'new'
    /*
     * ★ 新-1（M5 修复引入）：用户一旦改选其它排序（包括再次点当前排序，如默认「最新」），
     *   必须取消「定位完成后自动切到离我最近」的挂起意图；否则定位返回会把用户刚选的排序抢回 near。
     */
    if (key !== 'near') {
      this._pendingNear = false
      if (key === this.data.sort) return
      this._markDirty()
      this.setData({ sort: key })
      this.resetAndLoad()
      return
    }
    if (this.data.locationDenied) {
      this._pendingNear = false
      util.toast('未获取到定位，无法按距离排序')
      return
    }
    /*
     * 定位未完成时切 near 会拿不到坐标、云端静默降级为最新发布，界面却仍高亮「离我最近」。
     * 先挂起 _pendingNear，等定位成功再切排序并带坐标重刷；非 near 分支统一清掉 _pendingNear。
     */
    const app = getApp()
    if (!this.data.located || !app.globalData.location) {
      this._pendingNear = true
      util.toast('正在定位，定位完成后将按距离排序')
      if (!this.data.locating) this.loadLocation()
      return
    }
    this._pendingNear = false
    if (key === this.data.sort) return
    this._markDirty()
    this.setData({ sort: key })
    this.resetAndLoad()
  },

  /** 搜索框 → 搜索页 */
  onSearch() {
    wx.navigateTo({ url: '/pages/search/search' })
  },

  /** 位置 chip → 重新定位 */
  async onRelocate() {
    if (this.data.locating) return
    const app = getApp()
    this.setData({ locating: true })
    let loc = null
    try {
      loc = await app.getLocation(true)
    } catch (e) {
      loc = null
    }
    this.setData({ locating: false, locationDenied: !loc, located: !!loc })
    // ★ B14：重定位后若已有（或随后由事件回传的）中文地点名，同步到首页
    if (loc && app.globalData.locationName) this.setData({ locationName: app.globalData.locationName })
    if (this._pendingNear || this.data.sort === 'near') {
      if (!loc) {
        this._pendingNear = false
      } else {
        this._pendingNear = false
        if (this.data.sort !== 'near') this.setData({ sort: 'near' })
        this.resetAndLoad()
      }
    }
    if (!loc) {
      util.toast('未获取到定位，可在设置中开启位置权限')
      return
    }
    util.toastOk('定位已更新')
  },

  /** 首次定位：失败不反复弹窗，只置灰「离我最近」 */
  async loadLocation() {
    const app = getApp()
    if (this.data.locating) return
    this.setData({ locating: true })
    let loc = null
    try { loc = await app.getLocation() } catch (e) { loc = null }
    this.setData({
      locating: false,
      located: !!loc,
      locationDenied: !loc,
      locationName: app.globalData.locationName || ''
    })
    // ★ M5：定位完成 —— 若用户排队了「离我最近」或当前就是 near，现在带坐标重刷
    if (loc) {
      if (this._pendingNear || this.data.sort === 'near') {
        this._pendingNear = false
        if (this.data.sort !== 'near') this.setData({ sort: 'near' })
        this.resetAndLoad()
      }
    } else {
      this._pendingNear = false
    }
  },

  /** 轮播点击（有 link 才跳转，站内路径用 navigateTo） */
  onBanner(e) {
    const link = String((e.currentTarget && e.currentTarget.dataset && e.currentTarget.dataset.link) || '').trim()
    if (!link) return
    // ★ F-18：tabBar 页必须 switchTab（navigateTo 会静默失败）；其它站内页 navigateTo；外链给复制提示
    const TAB_PAGES = ['/pages/square/square', '/pages/order/list/list', '/pages/wallet/wallet', '/pages/mine/mine']
    const pathPart = link.split('?')[0]
    if (TAB_PAGES.indexOf(pathPart) > -1) {
      wx.switchTab({ url: pathPart, fail: () => util.toast('页面打开失败，请稍后重试') })
      return
    }
    if (/^https?:\/\//i.test(link)) {
      util.copyText(link, '外部链接已复制，请在浏览器打开')
      return
    }
    if (link.indexOf('/pages/') !== 0) return util.toast('轮播链接无效')
    wx.navigateTo({ url: link, fail: () => util.toast('页面暂不可用或尚未配置') })
  },

  /** 技能卡片 → 详情 */
  onCard(e) {
    const item = (e.detail && e.detail.item) || {}
    if (!item._id) return
    wx.navigateTo({ url: `/pages/skill/detail/detail?id=${item._id}` })
  },

  /** ★ H3：技能卡片作者栏 → 作者主页（以前组件触发了 author 事件，但广场/搜索都没绑 bindauthor，点了没反应） */
  onAuthor(e) {
    const openid = (e.detail && e.detail.openid) || ''
    if (!openid) return
    wx.navigateTo({
      url: `/pages/user/home/home?openid=${encodeURIComponent(openid)}`,
      fail: () => util.toast('页面打开失败，请稍后重试')
    })
  },

  /** 重试 */
  onRetry() {
    this.resetAndLoad()
  },

  /** 空态按钮 → 去发布 */
  onGoPublish() {
    wx.navigateTo({ url: '/pages/publish/publish', fail: () => {} })
  },

  /* ================================================================
   * 下拉刷新 / 触底加载
   * ================================================================ */
  async onPullDownRefresh() {
    this.setData({ page: 1, hasMore: true })
    await Promise.all([this.loadBase(), this.loadList(true)])
    wx.stopPullDownRefresh()
  },

  onReachBottom() {
    if (!this.data.hasMore || this.data.loading) return
    this.loadList(false)
  },

  /** 分享 */
  onShareAppMessage() {
    return { title: '校园时间银行 · 用技能换技能', path: '/pages/square/square' }
  }
})
