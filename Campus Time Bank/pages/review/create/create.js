/**
 * 发表评价
 * ------------------------------------------------------------------
 * 入口：/pages/review/create/create?orderId=xxx
 * 规则（与 cloudfunctions/user.reviewCreate 一致）：
 *   · 订单必须已完成，且「我」还没评过（前端先友好拦截，后端也会拦）
 *   · 评分 1-5，标签随分数在好评/差评两套里切换
 *   · 选中的标签可直接作为评价内容（快捷输入）
 * ------------------------------------------------------------------
 */
const api = require('../../../utils/api')
const util = require('../../../utils/util')
const constants = require('../../../utils/constants')

/** 分数 → 文案 */
const SCORE_TEXT = {
  1: '很不满意',
  2: '不太满意',
  3: '一般',
  4: '满意',
  5: '非常满意'
}

const CONTENT_MAX = 200

/** ★ F-05：把标签字符串数组转成带 on 状态的模板对象数组（WXML 不支持 indexOf 调用） */
function tagItems(list, selected) {
  const picked = selected || []
  return (list || []).map(t => ({ text: t, on: picked.indexOf(t) > -1 }))
}

Page({
  data: {
    orderId: '',
    loading: true,
    /** ★ M4：深链缺 orderId 时的缺参错误态 */
    paramError: false,
    order: {},
    role: 'buyer',

    /* 被评价人 */
    target: {},
    targetTitle: '',
    skillTitle: '',

    /* 评分 */
    score: 5,
    scoreText: SCORE_TEXT[5],

    /* 标签 */
    // ★ F-05：WXML 不支持 selectedTags.indexOf(item) 这类函数调用 → 标签改为对象数组，选中态由 on 布尔驱动
    tags: tagItems(constants.REVIEW_TAGS_GOOD, []),
    selectedTags: [],

    /* 内容与匿名 */
    content: '',
    anonymous: false,

    CONTENT_MAX,
    /** switch 组件的 color 属性只接受色值、不支持 CSS 变量，取值同 token --c-primary */
    switchColor: '#0EA47A',
    submitting: false,
    /** ★ B7：订单加载失败时的错误态（不再展示默认 5 星表单并允许提交） */
    loadError: ''
  },

  onLoad(options) {
    this._tagAppends = {}
    const orderId = (options && options.orderId) || ''
    if (!orderId) {
      // ★ M4：不再靠 navigateBack 自动返回（单页栈会失败、loading 永远 true）；显示错误态 + 回首页
      this.setData({ loading: false, paramError: true })
      util.toast('缺少订单参数')
      return
    }
    this.setData({ orderId })
    this.loadOrder()
  },

  onUnload() {
    // ★ M2：清理成功后 / 不满足条件时的延时返回定时器
    if (this._navTimer) {
      clearTimeout(this._navTimer)
      this._navTimer = null
    }
  },

  /** ★ M4：缺参错误态「回首页」 */
  onGoHome() {
    util.goHome()
  },

  /** ★ M2：延时返回（存实例 + 回调校验仍在本页），用户提前返回不会再多退一层 */
  _delayedBack(ms) {
    if (this._navTimer) clearTimeout(this._navTimer)
    this._navTimer = setTimeout(() => {
      this._navTimer = null
      if (getCurrentPages().pop() !== this) return
      wx.navigateBack({ delta: 1, fail: () => util.switchTab('/pages/square/square') })
    }, ms)
  },

  /* ================================================================
   * 数据加载
   * ================================================================ */
  async loadOrder() {
    this.setData({ loadError: '' })
    try {
      const res = await api.order.detail({ orderId: this.data.orderId })
      const order = (res && res.order) || {}
      const role = (res && res.role) || order.role || 'buyer'
      const isBuyer = role === 'buyer'

      // 订单必须已完成
      if (order.status !== 'finished') {
        this.setData({ loading: false })
        util.toast('订单完成后才能评价')
        return this._delayedBack(900)
      }
      // 已评价过：友好拦截（后端也会拦）
      const rated = isBuyer ? !!order.isRatedBuyer : !!order.isRatedSeller
      if (rated) {
        this.setData({ loading: false })
        util.toast('你已经评价过这一单啦')
        return this._delayedBack(900)
      }

      this.setData({
        loading: false,
        loadError: '',
        order,
        role,
        target: (isBuyer ? order.sellerInfo : order.buyerInfo) || {},
        targetTitle: isBuyer ? '服务者' : '买家',
        skillTitle: (order.skillSnapshot && order.skillSnapshot.title) || ''
      })
    } catch (e) {
      // ★ B7：订单加载失败 → 错误态 + 重试；不渲染默认 5 星表单
      this.setData({ loading: false, loadError: (e && (e.message || e.errMsg)) || '订单加载失败，请重试' })
    }
  },

  /** ★ B7：错误态「重新加载」 */
  onRetry() {
    this.setData({ loading: true, loadError: '' })
    this.loadOrder()
  },

  /* ================================================================
   * 评分
   * ================================================================ */
  onRate(e) {
    const score = Number((e.detail && e.detail.value) || 5)
    this.applyScore(score)
  },

  /** 切分：联动文案与标签池 */
  applyScore(score) {
    const s = Math.min(Math.max(Number(score) || 5, 1), 5)
    const tags = s >= 4 ? constants.REVIEW_TAGS_GOOD : constants.REVIEW_TAGS_BAD
    /*
     * ★ M6：切换星级时旧标签池已经失效 —— 只清 selectedTags 不够：
     *   之前写入 content 的旧标签文字会残留（tags 为空但正文还有好评词）。
     *   这里按 _tagAppends 记录逐段移除「标签自身追加的文字」，保留用户手打内容。
     */
    const selected = this.data.selectedTags || []
    let content = this.data.content || ''
    for (let i = selected.length - 1; i >= 0; i--) {
      content = this._stripTagAppend(content, selected[i])
    }
    this._tagAppends = {}
    this.setData({
      score: s,
      scoreText: SCORE_TEXT[s],
      tags: tagItems(tags, []),
      selectedTags: [],
      content: content
    })
  },

  /* ================================================================
   * 标签（点选即写入评价内容，作为快捷输入）
   * ================================================================ */
  onToggleTag(e) {
    const tag = e.currentTarget.dataset.tag
    if (!tag) return
    const selected = this.data.selectedTags.slice()
    const idx = selected.indexOf(tag)
    const content = this.data.content || ''
    const pool = (this.data.tags || []).map(t => t.text || t)

    if (idx > -1) {
      // ★ M6：取消时只移除「该标签自己追加的那一段」，不能按 '，' 拆分全删（会误删用户手打的相同文字）
      selected.splice(idx, 1)
      const next = this._stripTagAppend(content, tag)
      this.setData({ selectedTags: selected, tags: tagItems(pool, selected), content: next })
      return
    }

    selected.push(tag)
    const before = content
    const merged = (before ? `${before}，${tag}` : tag).slice(0, CONTENT_MAX)
    // 记录本次真正追加到末尾的片段（content 接近上限时可能被截断；取消/切星只移除这一段）
    if (!this._tagAppends) this._tagAppends = {}
    const appended = merged.slice(before.length)
    if (appended) this._tagAppends[tag] = appended
    else delete this._tagAppends[tag]
    this.setData({ selectedTags: selected, tags: tagItems(pool, selected), content: merged.slice(0, CONTENT_MAX) })
  },

  /**
   * ★ M6：移除某个已选标签追加到正文末尾的片段。
   * 优先移除末尾那一段；若用户编辑过正文导致不在末尾，再退化为移除最后一次出现（只移除一次）。
   */
  _stripTagAppend(content, tag) {
    let next = String(content || '')
    const piece = (this._tagAppends && this._tagAppends[tag]) || ''
    if (piece && next.length >= piece.length) {
      if (next.slice(-piece.length) === piece) {
        next = next.slice(0, -piece.length)
      } else {
        const pos = next.lastIndexOf(piece)
        if (pos > -1) next = next.slice(0, pos) + next.slice(pos + piece.length)
      }
    }
    if (this._tagAppends) delete this._tagAppends[tag]
    return next
  },

  /* ================================================================
   * 文字与匿名
   * ================================================================ */
  onContentInput(e) {
    this.setData({ content: e.detail.value || '' })
  },
  onAnonymousChange(e) {
    this.setData({ anonymous: !!(e.detail && e.detail.value) })
  },

  /* ================================================================
   * 提交
   * ================================================================ */
  async onSubmit() {
    // ★ B43：防重入口提前到 confirm 之前，并保持锁定到跳转完成
    if (this.data.submitting || this._submitting) return
    // ★ B7：订单信息没加载成功（缺参 / 加载失败 / 未回填）时禁止提交，防止对着空订单填一份评价
    if (this.data.paramError || this.data.loadError || !this.data.order || !this.data.order._id) {
      return util.toast('订单信息还未加载成功，请先重新加载')
    }
    if (!this.data.score) return util.toast('请先给出评分')
    this._submitting = true
    let navigated = false
    try {
      const ok = await util.confirm(
        this.data.anonymous
          ? '确认提交这条匿名评价吗？提交后对方看不到你的昵称和头像，且不可修改。'
          : '确认提交这条评价吗？提交后不可修改，并会影响对方的信用分。',
        '提交评价'
      )
      if (!ok) return

      this.setData({ submitting: true })
      util.loading('提交中')
      try {
        await api.user.reviewCreate({
          orderId: this.data.orderId,
          score: this.data.score,
          tags: this.data.selectedTags,
          content: util.trimMultiline(this.data.content),
          anonymous: this.data.anonymous
        })
        util.hideLoading()
        util.toastOk('评价成功')
        getApp().emit('reviewChange')
        // 成功：保持锁定直到返回上一页
        navigated = true
        this._delayedBack(700)
      } catch (e) {
        util.hideLoading()
        /*
         * ★ L2：reviewCreate 用原子抢占防重复；若首次请求实际已成功但响应超时，cloud.call 重试会收到
         *   409「你已经评价过了」。这时评价其实已经提交成功 —— 按成功返回，不要让用户以为失败再点一次。
         */
        if (e && e.code === 409 && /已经评价过/.test(e.message || '')) {
          util.toastOk('评价已提交')
          getApp().emit('reviewChange')
          navigated = true
          this._delayedBack(700)
          return
        }
        util.toast(e.message)
      }
    } finally {
      if (!navigated) {
        this._submitting = false
        this.setData({ submitting: false })
      }
    }
  }
})
