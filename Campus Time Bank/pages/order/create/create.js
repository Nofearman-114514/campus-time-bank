/**
 * 下单确认页
 * ------------------------------------------------------------------
 * 流程：skill.detail 拿技能 → 校验信用分 / 余额 → order.create（冻结时间币）
 *      → 成功跳订单详情（redirectTo），并请求订阅消息授权（失败静默）
 * 答辩要点：下单只「冻结」不扣款，完成并确认后才真正结算给服务者。
 * ------------------------------------------------------------------
 */
const api = require('../../../utils/api')
const util = require('../../../utils/util')

const DURATION_TEXT = {
  30: '30 分钟', 60: '1 小时', 90: '1.5 小时', 120: '2 小时',
  150: '2.5 小时', 180: '3 小时', 240: '4 小时'
}

const COVER_ICON = {
  学业辅导: '📚', 技能教学: '🎸', 摄影修图: '📷', 代取代买: '🛵',
  电脑技术: '💻', 运动健身: '🏃', 生活服务: '🧺', 设计美工: '🎨',
  语言互助: '🌏', 其他: '✨'
}

/** 默认期望时间：明天此刻（整点） */
function defaultExpect() {
  const d = new Date(Date.now() + 86400000)
  const pad = n => (n < 10 ? '0' + n : '' + n)
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:00`
}

/** 'YYYY-MM-DD HH:mm' → 本地毫秒时间戳；非标准格式返回 null（B57 期望时间防过去） */
function expectTimeMs(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})$/.exec(String(s == null ? '' : s).trim())
  if (!m) return null
  const t = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5])).getTime()
  return isNaN(t) ? null : t
}

/** 今天（本地）'YYYY-MM-DD'：日期选择器最小可选日（B57） */
function todayText() {
  const d = new Date()
  const pad = n => (n < 10 ? '0' + n : '' + n)
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

Page({
  data: {
    skillId: '',
    loading: true,
    /* ★ F-11：技能加载失败错误态（不再显示「可提交 + 金额 0」的假表单） */
    loadError: false,
    loadErrorText: '',
    /* ★ M4：深链缺 skillId 时的缺参错误态（不再永久骨架屏/自动 navigateBack 失败） */
    paramError: false,
    /**
     * 求助帖（skill.type === 'need'）的方向与提供帖相反：
     * 发布者（作者）是买家/出币方；当前用户是帮忙者/服务者/收款方。
     * 页面文案与校验都据此切换（2026-12-19 B06）。
     */
    isNeed: false,
    skill: {},
    author: {},

    coverIcon: '✨',
    durationText: '',

    /* 时间币结算 */
    coins: 0,
    frozenCoins: 0,
    amount: 0,
    balanceAfter: 0,
    enough: true,
    shortfall: 0,

    /* 信用分 */
    creditScore: 100,
    minCredit: 60,
    creditBlocked: false,

    /* 表单 */
    minDate: '',
    expectDate: '',
    expectTime: '',
    expectTimeText: '',
    contact: '',
    remark: '',

    submitting: false
  },

  onLoad(options) {
    const skillId = (options && options.skillId) || ''
    if (!skillId) {
      // ★ M4：不自动 navigateBack（页面栈只有 1 层时会失败并永远卡骨架屏）；改为明确错误态 + 回首页
      this.setData({ loading: false, paramError: true, loadError: false, loadErrorText: '' })
      util.toast('缺少技能参数')
      return
    }
    const app = getApp()
    const cfg = app.globalData.config || {}
    const user = app.globalData.userInfo || {}
    const creditScore = user.creditScore === undefined ? 100 : Number(user.creditScore)
    // ★ 用 `=== undefined` 而不是 `|| 60`：管理员可以把门槛设为 0（=关闭门槛），
  //   0 是合法值，用 || 会被顶成 60，造成「后端放行、前端拦住」。
  const minCredit = cfg.minCreditToOrder === undefined ? 60 : Number(cfg.minCreditToOrder)
    const def = defaultExpect()
    /*
     * B43 下单幂等键：同一次下单尝试（含网络超时后重试）复用同一个 clientToken。
     * 云端若已用该 token 建过单，会直接返回同一订单，不会重复冻结/重复下单。
     */
    this._clientToken = 'ct_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 10)
    this._submitting = false

    this.setData({
      skillId,
      minDate: todayText(),
      coins: user.coins === undefined ? 0 : Number(user.coins),
      frozenCoins: user.frozenCoins === undefined ? 0 : Number(user.frozenCoins),
      creditScore,
      minCredit,
      creditBlocked: creditScore < minCredit,
      expectDate: def.slice(0, 10),
      expectTime: def.slice(11),
      expectTimeText: def
    })
    this.loadSkill()
    this.refreshBalance()
    // B27：登录态/信用分可能是旧缓存，强制刷新一次（异步，不阻塞首屏）
    this.refreshUserState()
  },

  onShow() {
    // 从其它页面返回时刷新信用分/门槛（首次紧跟 onLoad，不重复）
    if (this._shownOnce) {
      this.refreshUserState()
      this.refreshBalance()
    }
    this._shownOnce = true
  },

  onUnload() {
    // ★ M2：清理下单成功后延时跳转（redirectTo 订单详情 / navigateBack）
    if (this._navTimer) {
      clearTimeout(this._navTimer)
      this._navTimer = null
    }
  },

  /** ★ B27：信用分与下单门槛以服务端最新用户态为准，不能只读 globalData 旧缓存 */
  async refreshUserState() {
    const app = getApp()
    let user = null
    try {
      user = await app.refreshUser()
    } catch (e) {
      user = app.globalData.userInfo || null
    }
    if (!user) return
    const cfg = app.globalData.config || {}
    const creditScore = user.creditScore === undefined ? 100 : Number(user.creditScore)
    const minCredit = cfg.minCreditToOrder === undefined ? 60 : Number(cfg.minCreditToOrder)
    this.setData({
      creditScore: creditScore,
      minCredit: minCredit,
      creditBlocked: this.data.isNeed ? false : creditScore < minCredit
    })
  },

  /* ================================================================
   * 数据
   * ================================================================ */
  async loadSkill() {
    this.setData({ loading: true, loadError: false, loadErrorText: '' })
    try {
      const res = await api.skill.detail({ id: this.data.skillId })
      const skill = (res && res.skill) || {}
      const isNeed = skill.type === 'need'
      const creditScore = Number(this.data.creditScore)
      const minCredit = Number(this.data.minCredit)
      this.setData({
        skill,
        author: (res && res.author) || {},
        isNeed,
        coverIcon: COVER_ICON[skill.categoryName] || '✨',
        durationText: DURATION_TEXT[skill.duration] || (skill.duration ? `${skill.duration} 分钟` : '未填写'),
        amount: Number(skill.price) || 0,
        // 求助帖的出币方是发布者，当前用户（帮忙者）不受下单信用分门槛限制
        creditBlocked: isNeed ? false : (isNaN(creditScore) ? 0 : creditScore) < (isNaN(minCredit) ? 0 : minCredit),
        loading: false,
        loadError: false,
        loadErrorText: ''
      })
      this.recalc()
    } catch (e) {
      // ★ F-11：进入错误态 + 重试；不再只把 loading 关掉让用户面对金额 0 的表单
      const msg = (e && (e.message || e.errMsg)) || '技能信息加载失败，请重试'
      this.setData({ loading: false, loadError: true, loadErrorText: msg, skill: {}, amount: 0 })
      util.toast(msg)
    }
  },

  /** 错误态「重新加载」（F-11） */
  onRetryLoad() {
    this.loadSkill()
    this.refreshBalance()
  },

  /** ★ M4：缺参错误态「回首页」 */
  onGoHome() {
    util.goHome()
  },

  /** 余额以钱包为准（可能刚有订单结算） */
  async refreshBalance() {
    try {
      const res = (await api.wallet.info({})) || {}
      const user = getApp().globalData.userInfo || {}
      /*
       * ★ B40：余额 0 是合法值 —— 不能用 `res.coins || user.coins` 兜底，
       *   否则钱包刚扣到 0 时页面会拿旧的 globalData 余额显示「充足」。
       *   只有接口没返回该字段（undefined/null）时才回退到登录态缓存。
       */
      const pick = (v, fallback) => {
        if (v === undefined || v === null) return fallback === undefined || fallback === null ? 0 : Number(fallback) || 0
        const n = Number(v)
        return isNaN(n) ? 0 : n
      }
      this.setData({
        coins: pick(res.coins, user.coins),
        frozenCoins: pick(res.frozenCoins, user.frozenCoins)
      })
      this.recalc()
    } catch (e) {
      // 拉取失败时用本地登录态兜底，不打断下单
      this.recalc()
    }
  },

  /** 重算「下单后余额」与余额是否充足 */
  recalc() {
    const coins = Number(this.data.coins) || 0
    const amount = Number(this.data.amount) || 0
    // 求助帖：当前用户是服务者/收款方，不检查自己的余额是否够付
    if (this.data.isNeed) {
      this.setData({ balanceAfter: coins, enough: true, shortfall: 0 })
      return
    }
    const after = coins - amount
    this.setData({
      balanceAfter: after,
      enough: after >= 0,
      shortfall: after < 0 ? -after : 0
    })
  },

  /* ================================================================
   * 表单一
   * ================================================================ */
  onDateChange(e) {
    this.setData({ expectDate: e.detail.value }, () => this.syncExpectText())
  },
  onTimeChange(e) {
    this.setData({ expectTime: e.detail.value }, () => this.syncExpectText())
  },
  syncExpectText() {
    const d = this.data.expectDate
    const t = this.data.expectTime
    this.setData({ expectTimeText: d && t ? `${d} ${t}` : (d || '') })
  },
  onContactInput(e) {
    this.setData({ contact: e.detail.value || '' })
  },
  onRemarkInput(e) {
    this.setData({ remark: e.detail.value || '' })
  },

  /* ================================================================
   * 提交
   * ================================================================ */
  async onSubmit() {
    // ★ F-11：技能信息没加载好（加载中 / 加载失败）绝不提交 —— 否则确认框显示冻结 0 枚，实际按服务端价格扣款
    if (this.data.loading || this.data.loadError || !this.data.skill || !this.data.skill._id) {
      return util.toast(this.data.loadError ? '技能信息加载失败，请先重新加载' : '技能信息加载中，请稍候')
    }
    // ★ B43：防重入口提前到 confirm 之前，并覆盖 600ms 跳转窗口 ——
    //   以前 submitting 在 confirm 之后才置 true、finally 又在跳转前复位，
    //   连点/慢网可能在跳转前再次提交成功，产生重复订单。
    if (this.data.submitting || this._submitting) return
    this._submitting = true
    let navigated = false
    const isNeed = !!this.data.isNeed
    try {
      // ★ B57：期望时间若为标准格式，不能早于当前（允许 1 分钟时钟误差）；自由文本不拦
      const expectMs = expectTimeMs(this.data.expectTimeText)
      if (expectMs !== null && expectMs < Date.now() - 60000) {
        return util.toast('期望时间不能早于当前时间，请重新选择')
      }
      if (!isNeed && this.data.creditBlocked) {
        const go = await util.confirm(
          `信用分低于 ${this.data.minCredit} 分时暂时不能下单，可通过按时完成服务与收到好评提升信用分。`,
          '暂时不能下单'
        )
        if (go) util.navTo('/pages/credit/detail/detail')
        return
      }
      if (!isNeed && !this.data.enough) {
        return util.toast(`时间币不足，还差 ${this.data.shortfall} 枚`)
      }

      const ok = await util.confirm(
        isNeed
          ? `确认接下这份求助吗？求助者将冻结 ${this.data.amount} 枚时间币；你完成服务、对方确认后，${this.data.amount} 枚将结算给你。`
          : `确认下单吗？将冻结 ${this.data.amount} 枚时间币，服务完成并由你确认后才会结算给服务者。`,
        isNeed ? '接单确认' : '下单确认'
      )
      if (!ok) return

      this.setData({ submitting: true })
      util.loading('提交中')
      try {
        const res = await api.order.create({
          skillId: this.data.skillId,
          remark: util.trimMultiline(this.data.remark),
          expectTime: this.data.expectTimeText,
          contact: util.trimAll(this.data.contact),
          // B43：同一次提交尝试的幂等键；服务端按 buyerId + clientToken 去重
          clientToken: this._clientToken
        })
        util.hideLoading()
        util.toastOk(isNeed ? '接单成功' : '下单成功')

        const app = getApp()
        app.emit('orderChange')
        app.refreshTabBadge()
        // 订阅消息授权：失败静默，不阻断主流程
        // （求助单是新订单的「服务者」，订阅模板 ORDER_CREATE 是发给服务者的，不适合这里）
        if (!isNeed) app.requestSubscribe(['ORDER_CREATE']).catch(() => {})

        const orderId = (res && res.orderId) || ''
        // 成功：保持锁定直到跳转，不在 finally 里提前解禁（B43）
        navigated = true
        // ★ M2：定时器存实例 + onUnload 清理 + 回调校验仍在本页（用户提前离开不再被强行 pull 去详情）
        this._navTimer = setTimeout(() => {
          this._navTimer = null
          if (getCurrentPages().pop() !== this) return
          if (orderId) {
            wx.redirectTo({ url: `/pages/order/detail/detail?orderId=${orderId}` })
          } else {
            wx.navigateBack({ delta: 1, fail: () => util.switchTab('/pages/square/square') })
          }
        }, 600)
      } catch (e) {
        util.hideLoading()
        util.toast(e.message)
      }
    } finally {
      // 只有未成功（取消确认 / 校验拦截 / 请求失败）才释放锁；成功后等页面跳转
      if (!navigated) {
        this._submitting = false
        this.setData({ submitting: false })
      }
    }
  }
})
