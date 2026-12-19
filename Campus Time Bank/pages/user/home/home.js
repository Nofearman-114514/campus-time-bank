/**
 * 他人主页
 * ------------------------------------------------------------------
 * 自定义导航（透明）→ 渐变头图 → 头像压在头图下沿 → 简介 / 信用 / 评分
 * → 数据行 → TA 的技能 → TA 收到的评价 → 底部「打招呼 / 举报」
 * 入口：技能详情页作者、评价列表等，参数 ?openid=xxx
 * ------------------------------------------------------------------
 */
const api = require('../../../utils/api')
const util = require('../../../utils/util')
const credit = require('../../../utils/credit')

Page({
  data: {
    openid: '',
    loading: true,
    /** 加载失败：显示错误态 + 重试，不拿空白档案/空技能冒充满意结果（B23） */
    loadError: false,
    loadErrorText: '',

    user: {},
    stats: {},
    skills: [],
    reviews: [],

    schoolLine: '',
    creditLevel: null,
    isSelf: false,
    goodRate: '暂无',
    doneCount: 0,
    chatLoading: false
  },

  /* ================================================================
   * 生命周期
   * ================================================================ */
  onLoad(options) {
    const openid = (options && options.openid) || ''
    this.setData({ openid: openid })
    this._syncSelf()
    this._ensureLogin()

    if (!openid) {
      this.setData({ loading: false, loadError: true, loadErrorText: '缺少用户标识，请从用户主页进入' })
      util.toast('缺少用户标识')
      return
    }
    this.load()
  },

  onShow() {
    // ★ F-17：冷启动直达（分享）时 onLoad 可能早于登录返回；每次显示都按当前 globalData.openid 重算 isSelf，
    //   并等待在途登录完成后再算一次，避免「自己看自己」被当成他人。
    this._syncSelf()
    this._ensureLogin()
    // P-04：从技能详情/评价返回时静默刷新，保留旧内容不闪骨架
    if (this._shownOnce) this.load(true)
    this._shownOnce = true
  },

  /** 按当前登录 openid 重算 isSelf（目标 openid 来自页面参数，无需依赖 user._openid） */
  _syncSelf() {
    const target = this.data.openid || ''
    const me = (getApp().globalData && getApp().globalData.openid) || ''
    const isSelf = !!target && target === me
    if (isSelf !== !!this.data.isSelf) this.setData({ isSelf: isSelf })
  },

  /** 冷启动时主动复用/发起 app.login()，登录完成后重算 isSelf（仅 onShow 读一次可能仍早于登录） */
  _ensureLogin() {
    if (!this.data.openid) return
    const app = getApp()
    if ((app.globalData.openid || '') === this.data.openid) return
    Promise.resolve(app.login()).then(() => this._syncSelf()).catch(() => {})
  },

  onPullDownRefresh() {
    this.load(true).then(() => wx.stopPullDownRefresh()).catch(() => wx.stopPullDownRefresh())
  },

  /** 错误态「重新加载」 */
  onRetry() {
    if (!this.data.openid) return util.toast('缺少用户标识，请返回重试')
    this.load()
  },

  /* ================================================================
   * 数据
   * ================================================================ */
  async load(silent) {
    const seq = (this._loadSeq = (this._loadSeq || 0) + 1)
    if (!silent) this.setData({ loading: true, loadError: false, loadErrorText: '' })
    else this.setData({ loadError: false })
    try {
      const res = (await api.user.home({ openid: this.data.openid })) || {}
      if (seq !== this._loadSeq) return
      this.apply(res)
      this.setData({ loadError: false, loadErrorText: '' })
    } catch (e) {
      if (seq !== this._loadSeq) return
      const msg = (e && (e.message || e.errMsg)) || '加载失败，请重试'
      if (silent && this.data.user && (this.data.user._openid || this.data.user.nickName)) {
        // ★ M-02：静默刷新失败保留旧内容，不弹 toast、不把页面打成错误态
        return
      }
      util.toast(msg)
      // ★ 加载失败 ≠ 这位同学没有技能/评价：清空旧数据并明确进入错误态（B23）
      this.setData({
        user: {}, skills: [], reviews: [], stats: {},
        schoolLine: '', creditLevel: null, goodRate: '暂无', doneCount: 0,
        loadError: true, loadErrorText: ''
      })
    } finally {
      if (seq === this._loadSeq) this.setData({ loading: false })
    }
  },

  /** 统一落数据（setData 前兜底） */
  apply(res) {
    const app = getApp()
    const user = res.user || {}
    const stats = res.stats || {}
    const avg = Number(stats.avgRating) || 0
    const school = [user.campus, user.college, user.grade].filter(Boolean)

    // 评价按时间友好化 + 匿名处理
    const reviews = (res.reviews || []).map(r => {
      const item = r || {}
      return Object.assign({}, item, {
        fromInfo: item.anonymous
          ? { nickName: '匿名同学', avatarUrl: '' }
          : (item.fromInfo || { nickName: '同学', avatarUrl: '' }),
        timeText: util.fromNow(item.createTime)
      })
    })

    this.setData({
      user: user,
      stats: stats,
      skills: res.skills || [],
      reviews: reviews,
      schoolLine: school.join(' · '),
      creditLevel: credit.getLevel(user.creditScore === undefined ? 100 : user.creditScore),
      goodRate: avg > 0 ? Math.round(avg / 5 * 100) + '%' : '暂无',
      doneCount: (stats.serveCount || 0) + (stats.buyCount || 0),
      // 登录态可能晚于本页加载：按当前 globalData.openid 重算；若仍为空，_ensureLogin 完成后会再 _syncSelf
      isSelf: !!this.data.openid && (this.data.openid === (app.globalData.openid || '') ||
        (!!user._openid && user._openid === app.globalData.openid))
    })
  },

  /* ================================================================
   * 交互
   * ================================================================ */
  /** 技能卡片 → 技能详情 */
  onSkill(e) {
    const item = (e.detail && e.detail.item) || {}
    if (!item._id) return
    wx.navigateTo({ url: `/pages/skill/detail/detail?id=${item._id}` })
  },

  /** 打招呼：先建会话再进聊天室 */
  async onGreet() {
    if (this.data.chatLoading) return
    this.setData({ chatLoading: true })
    try {
      const res = await api.message.openChat({ toId: this.data.openid })
      const chatId = (res && res.chatId) || ''
      if (!chatId) throw new Error('会话创建失败')
      // ★ 带上对方信息：以前只传 chatId，聊天室拿不到 toId/toName/toAvatar，
      //   顶部标题和对方头像都是空的（B10）
      const u = this.data.user || {}
      wx.navigateTo({
        url: `/pages/chat/room/room?chatId=${chatId}`
          + `&toId=${encodeURIComponent(this.data.openid || '')}`
          + `&name=${encodeURIComponent(u.nickName || '')}`
          + `&avatar=${encodeURIComponent(u.avatarUrl || '')}`
      })
    } catch (e) {
      util.toast(e.message)
    } finally {
      this.setData({ chatLoading: false })
    }
  },

  /** 举报该用户 */
  onReport() {
    // ★ 自己不能举报自己（云端也会拒）；按钮已在 WXML 隐藏，这里再挡一次防绕过（B16）
    if (this.data.isSelf) return util.toast('不能举报自己')
    if (!this.data.openid) return util.toast('缺少用户标识')
    wx.navigateTo({
      url: `/pages/report/report?targetType=user&targetId=${this.data.openid}`,
      fail: () => util.toast('页面打开失败')
    })
  },

  /** ★ R-02：举报 TA 收到的某条评价（云端 skill.report 已支持 targetType='review'） */
  onReportReview(e) {
    const id = (e.currentTarget && e.currentTarget.dataset && e.currentTarget.dataset.id) || ''
    if (!id) return
    const item = (this.data.reviews || []).find(x => x._id === id) || {}
    const title = String(item.content || '评价').slice(0, 40)
    wx.navigateTo({
      url: `/pages/report/report?targetType=review&targetId=${encodeURIComponent(id)}&targetTitle=${encodeURIComponent(title)}`,
      fail: () => util.toast('页面打开失败')
    })
  },

  onShareAppMessage() {
    return {
      title: `${(this.data.user && this.data.user.nickName) || '同学'}的校园技能主页`,
      path: `/pages/user/home/home?openid=${this.data.openid}`
    }
  }
})
