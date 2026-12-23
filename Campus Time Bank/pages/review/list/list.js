/**
 * 我的评价
 * ------------------------------------------------------------------
 * 两个 tab：收到的评价（role=received）/ 我发出的评价（role=sent）
 * 顶部综合评分：
 *   ★ 优先使用 credit.weightedRating(reviews) —— 前端按 §6.2 的时间衰减加权公式算，
 *     w = 0.9 ^ 距今天数，越近的评价权重越高，突出「最近表现」。
 *   ★ 与后端 stats.avgRating 的区别：avgRating 是【全部评价的算术平均】，简单直观、
 *     但一条两年前的差评和昨天的差评权重相同；weightedRating 会自然「冲淡」旧评价，
 *     更适合做门面展示。两者口径不同、数值可能不一样，答辩时说明即可。
 * 收到的评价可回复（api.user.reviewReply）。
 * ------------------------------------------------------------------
 */
const api = require('../../../utils/api')
const util = require('../../../utils/util')
const credit = require('../../../utils/credit')
const envList = require('../../../envList')

const PAGE_SIZE = envList.PAGE_SIZE || 10
const REPLY_MAX = 100

Page({
  data: {
    role: 'received',
    list: [],
    page: 1,
    hasMore: false,
    total: 0,
    loading: true,
    loadingMore: false,
    /* ★ F-20：加载失败错误态（不再伪装成空评价列表） */
    loadError: false,
    loadErrorText: '',

    /* 综合评分 */
    avgScore: 0,
    scoreSource: '',      // 'weighted' | 'backend'
    scoreCount: 0,

    /* 回复弹层 */
    replyVisible: false,
    replyContent: '',
    replyTarget: {},
    REPLY_MAX,

    replying: false
  },

  onLoad() {
    this.loadList(true)
  },

  onShow() {
    // 从评价页返回后静默刷新（P-04：保留旧内容不闪骨架）；首次 onShow 紧跟 onLoad 不重复
    if (this._loaded) this.loadList(true, true)
    this._loaded = true
  },

  /* ================================================================
   * 数据加载
   * ================================================================ */
  async loadList(reset, silent) {
    // ★ B15：loadMore 才防重；切换「收到的/我发出的」一律发新请求，用序号丢弃旧响应
    if (!reset && (this.data.loading || this.data.loadingMore)) return
    const seq = (this._listSeq = (this._listSeq || 0) + 1)
    const page = reset ? 1 : this.data.page + 1
    const role = this.data.role
    // silent（P-04）：onShow / 下拉刷新保留旧内容，不闪骨架
    this.setData(reset ? { loading: !silent, loadingMore: false, loadError: false, loadErrorText: '' } : { loadingMore: true })

    try {
      const res = await api.user.reviews({ role, page, size: PAGE_SIZE })
      if (seq !== this._listSeq) return
      const fresh = ((res && res.list) || []).map(r => this.decorate(r))
      const list = reset ? fresh : this.data.list.concat(fresh)
      const total = (res && res.total) || list.length

      const patch = {
        list,
        page,
        total,
        hasMore: !!(res && res.hasMore),
        loading: false,
        loadingMore: false,
        loadError: false,
        loadErrorText: ''
      }
      // 「发出的评价」总数也要显示在顶部（以前只在 received 分支赋值，sent 恒为 0）
      patch.scoreCount = total
      // 综合评分只在「收到的评价」页显示
      if (role === 'received') {
        if (reset) {
          /*
           * ★ B39：综合评分必须是「全部收到的评价」的加权分，不是第一页的加权分。
           *   优先用后端全量值 avgScore / scoreCount；旧云端或尚未返回这两个字段的
           *   mock 走分页兜底（按 total 拉全部可见评价），保证不把第一页当全部。
           */
          const hasBackendAvg = res && res.avgScore !== undefined && res.avgScore !== null && res.avgScore !== ''
          if (hasBackendAvg) {
            patch.avgScore = Number(res.avgScore) || 0
            patch.scoreSource = 'weighted'
            if (res.scoreCount !== undefined && res.scoreCount !== null && res.scoreCount !== '') {
              patch.scoreCount = Number(res.scoreCount) || 0
            }
          } else {
            const all = await this.fetchAllReceived()
            if (seq !== this._listSeq) return
            const weighted = credit.weightedRating(all)
            const backend = this.backendAvg()
            patch.avgScore = weighted || backend || 0
            patch.scoreSource = weighted ? 'weighted' : (backend ? 'backend' : '')
            patch.scoreCount = total || all.length
          }
        }
      }
      this.setData(patch)
    } catch (e) {
      if (seq !== this._listSeq) return
      const msg = (e && (e.message || e.errMsg)) || '加载失败，请重试'
      const hasList = (this.data.list || []).length > 0
      this.setData(Object.assign({ loading: false, loadingMore: false },
        (!hasList ? { loadError: true, loadErrorText: msg } : { loadError: false })))
      // ★ M-02：静默刷新失败保留旧内容且不弹错；首次加载/重试（非 silent）才 toast
      if (!silent) util.toast(msg)
    }
  },

  /** 错误态「重新加载」（F-20） */
  onRetryLoad() {
    this.setData({ loadError: false, loadErrorText: '' })
    this.loadList(true)
  },

  /** 后端冗余的平均分（登录态里带的 stats.avgRating） */
  backendAvg() {
    const g = getApp().globalData || {}
    const stats = (g.userInfo && g.userInfo.stats) || {}
    return Number(stats.avgRating) || 0
  },

  /**
   * 分页兜底：后端未返回全量加权分时（旧云端 / 旧 mock），按 50 条/页拉完所有
   * 「收到的评价」再本地算加权；最多 20 页（1000 条），防止异常数据拖慢页面。
   */
  async fetchAllReceived() {
    const all = []
    let page = 1
    for (let i = 0; i < 20; i++) {
      const r = (await api.user.reviews({ role: 'received', page, size: 50 })) || {}
      const rows = r.list || []
      if (!rows.length) break
      for (const x of rows) all.push(x)
      if (!r.hasMore) break
      page += 1
    }
    return all
  },

  /** 列表项预处理：匿名、时间、标签兜底 */
  decorate(r) {
    const item = Object.assign({}, r || {})
    item.tags = item.tags || []
    item.timeText = util.formatShort(item.createTime) || '—'
    item.skillName = item.skillName || (item.skillSnapshot && item.skillSnapshot.title) || ''
    item.fromName = item.anonymous ? '匿名同学' : ((item.fromInfo && item.fromInfo.nickName) || '同学')
    item.fromAvatar = item.anonymous ? '' : ((item.fromInfo && item.fromInfo.avatarUrl) || '')
    // 匿名时头像在 wxml 里加 .rv-avatar--anon 置灰
    item.replyContent = (item.reply && item.reply.content) || ''
    item.replyTimeText = item.reply && item.reply.time ? util.formatShort(item.reply.time) : ''
    return item
  },

  onPullDownRefresh() {
    this.loadList(true, true).then(() => wx.stopPullDownRefresh()).catch(() => wx.stopPullDownRefresh())
  },

  onReachBottom() {
    if (!this.data.hasMore || this.data.loadingMore || this.data.loading) return
    this.loadList(false)
  },

  /** ★ R-02：举报这条收到的评价（云端 skill.report 已支持 targetType='review'） */
  onReportReview(e) {
    const id = (e.currentTarget && e.currentTarget.dataset && e.currentTarget.dataset.id) || ''
    if (!id) return
    const item = (this.data.list || []).find(x => x._id === id) || {}
    const title = String(item.content || item.skillName || '评价').slice(0, 40)
    wx.navigateTo({
      url: `/pages/report/report?targetType=review&targetId=${encodeURIComponent(id)}&targetTitle=${encodeURIComponent(title)}`,
      fail: () => util.toast('页面打开失败')
    })
  },

  onSwitchRole(e) {
    const role = e.currentTarget.dataset.role
    if (!role || role === this.data.role) return
    this.setData({ role, list: [], page: 1, hasMore: false, total: 0, avgScore: 0, scoreCount: 0 })
    this.loadList(true)
  },

  /* ================================================================
   * 回复
   * ================================================================ */
  onOpenReply(e) {
    const id = e.currentTarget.dataset.id
    const item = this.data.list.find(x => x._id === id) || {}
    this.setData({
      replyVisible: true,
      replyTarget: item,
      replyContent: item.replyContent || ''
    })
  },

  onCloseReply() {
    this.setData({ replyVisible: false, replyContent: '', replyTarget: {} })
  },

  onReplyInput(e) {
    this.setData({ replyContent: e.detail.value || '' })
  },

  /** 阻止弹层内部点击穿透到遮罩 */
  noop() {},

  async onSubmitReply() {
    if (this.data.replying) return
    const content = util.trimMultiline(this.data.replyContent)
    const target = this.data.replyTarget || {}
    if (!target._id) return
    if (!content) return util.toast('请填写回复内容')
    if (content.length > REPLY_MAX) return util.toast(`回复最多 ${REPLY_MAX} 个字`)

    this.setData({ replying: true })
    util.loading('提交中')
    try {
      await api.user.reviewReply({ reviewId: target._id, content })
      util.hideLoading()
      util.toastOk('回复成功')
      // 本地即时更新，避免整页重载
      const list = this.data.list.map(x => {
        if (x._id !== target._id) return x
        return Object.assign({}, x, {
          replyContent: content,
          replyTimeText: util.formatShort(new Date())
        })
      })
      this.setData({ list, replyVisible: false, replyContent: '', replyTarget: {} })
    } catch (e) {
      util.hideLoading()
      util.toast(e.message)
    } finally {
      this.setData({ replying: false })
    }
  }
})
