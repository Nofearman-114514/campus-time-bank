/**
 * 时间币钱包（tab ③）
 * ------------------------------------------------------------------
 * 结构：橙色渐变资产卡（余额/冻结/累计）→ 信用分入口 → 近 7 天收支柱图
 *       → 明细 tab（全部/收入/支出/冻结）+ 分页列表
 *
 * ★ 合规点（答辩必讲）：时间币不可充值、不可提现，
 *   只能通过帮助他人获得 —— 页面里不存在任何充值/提现/支付入口。
 * 图表：**不引入任何图表库**，近 7 天收支用 WXSS 手绘柱子（高度百分比）。
 * ------------------------------------------------------------------
 */
const api = require('../../utils/api')
const util = require('../../utils/util')
const constants = require('../../utils/constants')
const credit = require('../../utils/credit')

const PAGE_SIZE = 15

/** 流水行展示字段兜底（顶层函数，map 回调里不依赖 this） */
function decorateLog(log) {
  const l = log || {}
  const meta = constants.WALLET_LOG_TYPES[l.type] || { text: '其他变动', icon: '•', color: 'var(--c-t2)' }
  const amount = Number(l.amount) || 0
  return {
    _id: l._id || '',
    type: l.type || 'admin',
    typeText: meta.text,
    typeIcon: meta.icon,
    typeColor: meta.color,
    remark: l.remark || '—',
    orderId: l.orderId || '',
    timeText: util.formatShort(l.createTime),
    amount: amount,
    amountText: (amount > 0 ? '+' : '') + amount,
    isIncome: amount > 0
  }
}

Page({
  data: {
    /* 资产 */
    coins: 0,
    frozenCoins: 0,
    totalAssets: 0,
    totalEarned: 0,
    totalSpent: 0,
    income7d: 0,
    expense7d: 0,

    /* 信用分入口小卡 */
    creditScore: 100,
    creditLevelText: '',
    creditPercent: 0,

    /* 近 7 天柱图 */
    trend: [],
    /* 支出分类分布（已完成订单，后端 byCategory；B38 前端补渲染） */
    byCategory: [],

    /* 明细 */
    tabs: constants.WALLET_LOG_TABS,
    activeTab: 'all',
    list: [],
    page: 1,
    hasMore: true,
    total: 0,
    loading: false,
    loadingMore: false,
    firstLoaded: false
  },

  /* ================================================================
   * 生命周期
   * ================================================================ */
  onShow() {
    // ★ tab 页必须同步自定义 tabBar 选中态
    const app = getApp()
    app.selectTab(this, 2)
    this.loadAll(true)
  },

  /* ================================================================
   * 数据加载
   * ================================================================ */
  loadAll(reset) {
    return Promise.all([
      this.loadInfo(),
      this.loadStats(),
      this.loadLogs(reset)
    ])
  },

  /** 余额与累计 */
  async loadInfo() {
    try {
      const res = await api.wallet.info({}) || {}
      const coins = Number(res.coins) || 0
      const frozen = Number(res.frozenCoins) || 0
      this.setData({
        coins: coins,
        frozenCoins: frozen,
        totalAssets: coins + frozen,
        totalEarned: Number(res.totalEarned) || 0,
        totalSpent: Number(res.totalSpent) || 0,
        income7d: Number(res.income7d) || 0,
        expense7d: Number(res.expense7d) || 0
      })
      this.syncCreditFromUser()
    } catch (e) {
      util.toast(e.message)
    }
  },

  /**
   * 信用分入口：★ 每次都强制刷新用户态（B27）
   * 以前直接用 globalData.userInfo 缓存 —— 刚完成订单/被审核加分后进入钱包，
   * 这里显示的还是旧信用分。refreshUser() 会强制 login(true) 并回写 globalData。
   */
  async syncCreditFromUser() {
    const app = getApp()
    let user = null
    try {
      user = await app.refreshUser()
    } catch (e) {
      user = app.globalData.userInfo || null
    }
    if (!user) {
      try {
        const res = await api.login.login({})
        user = (res && res.user) || null
      } catch (e) {
        user = null
      }
    }
    const raw = user && user.creditScore
    const score = raw === undefined || raw === null || isNaN(Number(raw)) ? credit.BASE_SCORE : Number(raw)
    const level = credit.getLevel(score)
    this.setData({
      creditScore: score,
      creditLevelText: level ? level.text : '',
      creditPercent: credit.scorePercent(score)
    })
  },

  /** 近 7 天收支趋势 → 手绘柱子数据（高度按当周最大值归一化） */
  async loadStats() {
    try {
      const res = await api.wallet.stats({}) || {}
      const raw = res.trend || []
      let max = 1
      raw.forEach(t => {
        max = Math.max(max, Number(t.income) || 0, Number(t.expense) || 0)
      })
      const trend = raw.map(t => {
        const income = Number(t.income) || 0
        const expense = Number(t.expense) || 0
        return {
          date: String(t.date || '').slice(-5),
          income: income,
          expense: expense,
          // 柱子高度百分比（最低留 4% 保证空数据也有一条基线）
          incomeH: Math.max(4, Math.round(income / max * 100)),
          expenseH: Math.max(4, Math.round(expense / max * 100))
        }
      })
      // B38：后端已返回 byCategory（本人作为买家的已完成订单支出分类），此前前端完全没渲染
      const rawCat = Array.isArray(res.byCategory) ? res.byCategory : []
      let catMax = 1
      rawCat.forEach(c => { catMax = Math.max(catMax, Number(c.value) || 0) })
      const byCategory = rawCat.map(c => {
        const value = Number(c.value) || 0
        return {
          name: c.name || '其他',
          value: value,
          width: Math.max(6, Math.round(value / catMax * 100))
        }
      })
      this.setData({ trend: trend, byCategory: byCategory })
    } catch (e) {
      this.setData({ trend: [], byCategory: [] })
      util.toast(e.message)
    }
  },

  /** 明细列表 */
  async loadLogs(reset) {
    // ★ B15：loadMore 才防重；切 Tab 一律发新请求，用序号丢弃旧响应
    if (!reset && (this.data.loading || this.data.loadingMore)) return
    const seq = (this._logSeq = (this._logSeq || 0) + 1)
    const page = reset ? 1 : this.data.page + 1
    const type = this.data.activeTab
    this.setData({ loading: true, loadingMore: !reset && this.data.list.length > 0 })

    try {
      const res = await api.wallet.logs({
        page: page,
        size: PAGE_SIZE,
        type: type
      })
      if (seq !== this._logSeq) return
      const rows = ((res && res.list) || []).map(decorateLog)
      const list = reset ? rows : this.data.list.concat(rows)
      this.setData({
        list: list,
        page: page,
        total: (res && res.total) || list.length,
        hasMore: !!(res && res.hasMore)
      })
    } catch (e) {
      if (seq !== this._logSeq) return
      util.toast(e.message)
    } finally {
      if (seq === this._logSeq) this.setData({ loading: false, loadingMore: false, firstLoaded: true })
    }
  },

  /* ================================================================
   * 交互
   * ================================================================ */
  onTab(e) {
    const key = e.currentTarget.dataset.key || 'all'
    if (key === this.data.activeTab) return
    this.setData({ activeTab: key, list: [], page: 1, hasMore: true })
    this.loadLogs(true)
  },

  /** → 信用分详情 */
  goCredit() {
    wx.navigateTo({ url: '/pages/credit/detail/detail' })
  },

  /** 流水关联订单 → 订单详情 */
  goOrder(e) {
    const id = e.currentTarget.dataset.id
    // B17：无关联订单的流水（注册赠送 / 平台调整等）不能点了毫无反应，给出明确反馈
    if (!id) return util.toast('该条流水没有关联订单，仅作记录')
    wx.navigateTo({ url: '/pages/order/detail/detail?orderId=' + id })
  },

  /** → 平台规则说明（不可充值不可提现的完整解释） */
  goAbout() {
    wx.navigateTo({ url: '/pages/about/about' })
  },

  /* ================================================================
   * 下拉刷新 / 触底加载
   * ================================================================ */
  async onPullDownRefresh() {
    this.setData({ page: 1, hasMore: true })
    await this.loadAll(true)
    wx.stopPullDownRefresh()
  },

  onReachBottom() {
    if (!this.data.hasMore || this.data.loading) return
    this.loadLogs(false)
  },

  onShareAppMessage() {
    return { title: '校园时间银行 · 用技能换技能', path: '/pages/square/square' }
  }
})
