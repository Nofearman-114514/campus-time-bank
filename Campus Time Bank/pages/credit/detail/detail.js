/**
 * 信用分详情
 * ------------------------------------------------------------------
 * 顶部蓝色渐变卡（分数 / 等级 / 进度条 / 距下一等级）
 * → 权益说明卡（constants.CREDIT_LEVELS 5 档，当前档高亮，显示可同时进行 N 单）
 * → 加减分规则表（constants.CREDIT_RULES）
 * → 变动明细（api.user.creditLogs 分页）
 * ------------------------------------------------------------------
 */
// 本页在 pages/<目录>/<子目录>/ 下（深度 3 层），回 miniprogram/ 需 3 个 ..
const api = require('../../../utils/api')
const util = require('../../../utils/util')
const constants = require('../../../utils/constants')
const credit = require('../../../utils/credit')

const PAGE_SIZE = 15

/** 明细行兜底：reason 映射不到时用服务端 reasonText（顶层函数，map 回调不依赖 this） */
function decorateCreditLog(log) {
  const l = log || {}
  const rule = constants.CREDIT_RULES.find(r => r.key === l.reason)
  const change = Number(l.change) || 0
  return {
    _id: l._id || '',
    reasonText: l.reasonText || (rule ? rule.text : '信用分变动'),
    orderId: l.orderId || '',
    timeText: util.formatShort(l.createTime),
    score: Number(l.score) || 0,
    change: change,
    changeText: (change > 0 ? '+' : '') + change,
    isUp: change > 0,
    isZero: change === 0
  }
}

Page({
  data: {
    /* 顶部卡 */
    score: credit.BASE_SCORE,
    levelText: '',
    levelDesc: '',
    levelColor: 'var(--c-success)',
    percent: 0,
    minText: '',
    maxText: '',
    nextText: '',
    nextGap: 0,

    /* 权益档位（当前档高亮） */
    levels: [],

    /* 规则表 */
    rules: [],

    /* 明细 */
    list: [],
    page: 1,
    hasMore: true,
    total: 0,
    loading: false,
    loadingMore: false,
    firstLoaded: false,
    /** ★ B7：信用分明细加载失败时的错误态（与「还没有信用分变动」区分，带重试） */
    loadError: ''
  },

  onLoad() {
    this.loadScore()
    this.loadLogs(true)
  },

  onShow() {
    // 首次 onShow 紧跟 onLoad 不重复；从订单/钱包返回后刷新分数与明细（B27）
    if (this._shownOnce) {
      this.loadScore()
      this.loadLogs(true)
    }
    this._shownOnce = true
  },

  /* ================================================================
   * 顶部卡片：分数 / 等级 / 进度
   * ================================================================ */
  async loadScore() {
    const app = getApp()
    // ★ B27：信用分会随订单完成/审核变动，不能只读 globalData 旧缓存；强制刷新用户态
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
        // 拿不到用户信息时用初始分兜底，不阻断页面
      }
    }
    const raw = user && user.creditScore
    const score = credit.clampScore(raw === undefined || raw === null || isNaN(Number(raw)) ? credit.BASE_SCORE : Number(raw))
    this.applyScore(score)
  },

  /** 把分数换算成页面需要的所有文案与百分比 */
  applyScore(score) {
    const level = credit.getLevel(score)
    const next = credit.nextLevel(score)
    const levels = constants.CREDIT_LEVELS.map(l => Object.assign({}, l, { current: !!level && l.key === level.key }))

    this.setData({
      score: score,
      levelText: level ? level.text : '',
      levelDesc: level ? level.desc : '',
      levelColor: level ? level.color : 'var(--c-success)',
      percent: credit.scorePercent(score),
      minText: level ? String(level.min) : '0',
      maxText: level ? String(level.max) : '150',
      nextText: next.text,
      nextGap: next.gap || 0,
      levels: levels,
      rules: constants.CREDIT_RULES.map(r => Object.assign({}, r, {
        changeText: (r.change > 0 ? '+' : '') + r.change,
        isUp: r.change > 0,
        isZero: r.change === 0
      }))
    })
  },

  /* ================================================================
   * 变动明细
   * ================================================================ */
  async loadLogs(reset) {
    // ★ F-09：只有 loadMore 防重；reset（下拉刷新/onShow 刷新）一律发新请求，用序号丢弃旧响应
    if (!reset && (this.data.loading || this.data.loadingMore)) return
    const seq = (this._logsSeq = (this._logsSeq || 0) + 1)
    const page = reset ? 1 : this.data.page + 1
    this.setData(Object.assign({ loading: true, loadingMore: !reset && this.data.list.length > 0 }, reset ? { loadError: '' } : {}))

    try {
      const res = await api.user.creditLogs({ page: page, size: PAGE_SIZE })
      if (seq !== this._logsSeq) return
      const rows = ((res && res.list) || []).map(decorateCreditLog)
      const list = reset ? rows : this.data.list.concat(rows)
      this.setData({
        list: list,
        page: page,
        total: (res && res.total) || list.length,
        hasMore: !!(res && res.hasMore),
        loadError: ''
      })
    } catch (e) {
      if (seq !== this._logsSeq) return
      const msg = (e && (e.message || e.errMsg)) || '加载失败，请重试'
      // ★ B7：首次/下拉刷新失败 → 错误态 + 重试；加载更多失败保留列表并 toast
      if (reset) this.setData({ loadError: msg })
      else util.toast(msg)
    } finally {
      if (seq === this._logsSeq) this.setData({ loading: false, loadingMore: false, firstLoaded: true })
    }
  },

  /** ★ B7：错误态「重新加载」 */
  onRetry() {
    this.setData({ loading: true, firstLoaded: false, loadError: '' })
    this.loadScore()
    this.loadLogs(true)
  },

  /** 明细行兜底：见文件顶部 decorateCreditLog */

  /* ================================================================
   * 交互
   * ================================================================ */
  /** 明细关联订单 → 订单详情 */
  goOrder(e) {
    const id = e.currentTarget.dataset.id
    // B17：无关联订单的信用分记录（如注册/评价/审核加分）点整行时给出反馈，不静默
    if (!id) return util.toast('该条信用分记录没有关联订单，仅作记录')
    wx.navigateTo({ url: '/pages/order/detail/detail?orderId=' + id })
  },

  /* ================================================================
   * 下拉刷新 / 触底加载
   * ================================================================ */
  async onPullDownRefresh() {
    this.setData({ page: 1, hasMore: true })
    await Promise.all([this.loadScore(), this.loadLogs(true)])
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
