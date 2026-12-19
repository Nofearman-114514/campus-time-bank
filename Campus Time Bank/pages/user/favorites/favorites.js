/**
 * 我的收藏
 * ------------------------------------------------------------------
 * 入口：个人中心 → 我的收藏
 *   api.skill.myFavorites({ page, size }) → { list, total, hasMore, page }
 *
 * 列表按**收藏时间倒序**，每条技能附带 collectedTime（前端渲染成「x 天前收藏」）。
 * 取消收藏**就地移除**而不是整页重载 —— 用户可能已经翻了好几页，
 * 重载会把滚动位置和已加载的分页全丢掉。
 *
 * ★ 2026-12-20 第三批修复（B20 / B22 / B23 · B45）：
 *   · B20：onShow 从详情/编辑返回后静默刷新（首次 onShow 紧跟 onLoad，不重复请求）；
 *   · B22：取消收藏会让后端收藏记录整体前移，下一次分页不能简单用 page+1。
 *          这里记录「已覆盖到的收藏记录数 _coveredUntil」与「已取消条数 _removed」，
 *          从 (已覆盖 - 已取消) 的位置所在页取数，并按 _id 去重合并，避免漏一条/重复；
 *          即使某些收藏的技能已被删除（单页返回不足 10 条）也能继续翻页；
 *   · B23/B45：首次加载失败显示错误态 +「重新加载」，不再伪装成「还没有收藏」。
 * ------------------------------------------------------------------
 */
const api = require('../../../utils/api')
const util = require('../../../utils/util')

const PAGE_SIZE = 10

Page({
  data: {
    list: [],
    page: 1,
    total: 0,
    hasMore: true,
    firstLoaded: false,
    loading: false,
    loadingMore: false,
    removing: false,
    loadError: false
  },

  /* ================================================================
   * 生命周期
   * ================================================================ */
  onLoad() {
    wx.setNavigationBarTitle({ title: '我的收藏' })
    this.loadList(true)
  },

  onShow() {
    // ★ B20：首次 onShow 紧跟 onLoad，不重复拉；之后从详情/编辑页返回时静默刷新
    if (this._shownOnce) this.loadList(true, true)
    this._shownOnce = true
  },

  onPullDownRefresh() {
    this.loadList(true).then(() => wx.stopPullDownRefresh())
  },

  onReachBottom() {
    if (!this.data.hasMore || this.data.loading || this.data.loadingMore || this.data.loadError) return
    this.loadList(false)
  },

  /* ================================================================
   * 数据
   * ================================================================ */
  /**
   * 加载一页。
   * @param {Boolean} reset  true=从头加载第 1 页；false=加载更早的收藏
   * @param {Boolean} silent true=静默刷新（失败且有旧数据时不弹 toast）
   */
  async loadList(reset, silent) {
    // ★ 请求序号：reset 一律发新请求；loadMore 才防重（同 B15 思路）
    if (!reset && (this.data.loading || this.data.loadingMore || !this.data.hasMore || this.data.loadError)) return
    const seq = (this._seq = (this._seq || 0) + 1)

    /*
     * ★ B22：后端按「收藏记录」分页（不是按返回的 skill 条数）。
     *   _coveredUntil = 已覆盖到的记录数（从最新的收藏记录往下数）
     *   _removed     = 自上次取数后，已加载列表里被取消收藏的记录数
     *   下一条未读记录的位置 = _coveredUntil - _removed；从它所在的页开始取，
     *   再按 _id 去重合并。这样取消后不会跳过前移到最后的那一条。
     */
    const covered = this._coveredUntil == null ? PAGE_SIZE : this._coveredUntil
    const removed = this._removed || 0
    const offset = reset ? 0 : Math.max(0, covered - removed)
    const page = Math.floor(offset / PAGE_SIZE) + 1
    const skip = (page - 1) * PAGE_SIZE

    if (reset) {
      this.setData({ loading: true, loadingMore: false, loadError: false })
    } else {
      this.setData({ loadingMore: true })
    }

    try {
      const res = (await api.skill.myFavorites({ page: page, size: PAGE_SIZE })) || {}
      if (seq !== this._seq) return
      const rows = this.decorate(res.list || [])

      let list
      if (reset) {
        list = rows
      } else {
        const seen = {}
        ;(this.data.list || []).forEach(x => { if (x && x._id) seen[x._id] = true })
        const fresh = rows.filter(x => x && x._id && !seen[x._id])
        list = (this.data.list || []).concat(fresh)
      }

      // 本页覆盖到的记录区间是 [skip, skip + PAGE_SIZE)；之后从头开始计「已取消」
      this._coveredUntil = skip + PAGE_SIZE
      this._removed = 0

      this.setData({
        list: list,
        page: page,
        total: Math.max(0, typeof res.total === 'number' ? res.total : list.length),
        hasMore: !!res.hasMore,
        loadError: false
      })
    } catch (e) {
      if (seq !== this._seq) return
      if (!silent || !this.data.list.length) util.toast(e.message)
      // ★ B23/B45：首次加载失败 → 错误态（保留重试入口），不显示成「还没有收藏」；
      //   已有列表的静默刷新失败则保留旧列表，不把用户已看到的内容清空。
      if (reset && !this.data.list.length) {
        this.setData({ loadError: true, hasMore: false, total: 0 })
      }
    } finally {
      if (seq === this._seq) this.setData({ loading: false, loadingMore: false, firstLoaded: true })
    }
  },

  /** 错误态 / 空态按钮：重新加载 */
  onRetry() {
    this.loadList(true)
  },

  /** 补上「x 天前收藏」文案 */
  decorate(list) {
    return (list || []).map((item) => {
      const it = item || {}
      return Object.assign({}, it, { collectedText: agoText(it.collectedTime) })
    })
  },

  /* ================================================================
   * 交互
   * ================================================================ */
  onCard(e) {
    const item = (e.detail && e.detail.item) || {}
    if (!item._id) return
    wx.navigateTo({ url: `/pages/skill/detail/detail?id=${item._id}` })
  },

  async onRemove(e) {
    const id = e.currentTarget.dataset.id
    if (!id || this.data.removing) return

    this.setData({ removing: true })
    try {
      await api.skill.collect({ id: id, collected: false })
      util.toastOk('已取消收藏')
      const list = this.data.list.filter((x) => x._id !== id)
      // ★ B22：记下「已取消一条」，下一次分页按 (已覆盖 - 已取消) 对齐起点
      if (list.length !== this.data.list.length) this._removed = (this._removed || 0) + 1
      this.setData(
        { list: list, total: Math.max(0, this.data.total - 1) },
        () => {
          // 取消后当前已加载列表空了、但后面还有收藏 → 自动补下一页；
          // 失败也没关系，用户可下拉刷新 / 点重试。
          if (!this.data.list.length && this.data.hasMore) this.loadList(false, true)
        }
      )
    } catch (err) {
      util.toast(err.message)
    } finally {
      this.setData({ removing: false })
    }
  },

  onEmptyAction() {
    util.switchTab('/pages/square/square')
  }
})

/** 相对时间文案（列表里只需要天粒度的粗略感） */
function agoText(t) {
  if (!t) return ''
  const diff = Date.now() - new Date(t).getTime()
  if (isNaN(diff) || diff < 0) return ''
  const day = Math.floor(diff / 86400000)
  if (day <= 0) return '今天收藏'
  if (day === 1) return '昨天收藏'
  if (day < 30) return day + ' 天前收藏'
  return Math.floor(day / 30) + ' 个月前收藏'
}
