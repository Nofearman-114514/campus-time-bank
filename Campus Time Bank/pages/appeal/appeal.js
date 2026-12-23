/**
 * 申诉
 * ------------------------------------------------------------------
 * 平台在此之前是**单向**的：只有举报（指控别人），没有申辩渠道。
 * 被扣信用分、被下架技能的人只收到一条通知，没有任何表达异议的地方。
 *
 * onLoad 参数：type（credit / skill）+ targetId + targetTitle（可选）
 *   · 带 targetId：针对该处置提交申诉（入口参数指定，不可改选）；
 *   · 不带参数（「我的 → 我的申诉」）：自动列出自己近 7 天内可申诉的处置
 *     （被扣信用分 / 被违规下架技能），让用户点选后再提交。
 *     ★ 2026-12-19 修复：之前这个入口不带 targetId，页面也没有选择控件，
 *       提交必然被云端以「缺少申诉对象」/「信用分记录不存在」拒绝。
 * 本页同时承担「提交申诉」和「查看我的申诉（含处理结果）」两件事 ——
 * 用户提交完最想知道的就是「什么时候有结果」。
 * ------------------------------------------------------------------
 */
const api = require('../../utils/api')
const util = require('../../utils/util')

const MAX_IMAGES = 3
const TYPE_TEXT = { credit: '信用分被扣', skill: '技能被下架' }
/** 可申诉窗口：与云端 appealCreate 的 7×24 小时（168 小时）一致 */
const APPEAL_WINDOW_DAYS = 7

/**
 * 微信 API 抛出的往往是 { errMsg } 而不是 Error（没有 message）；直接 e.message 会得到
 * undefined → util.toast(undefined) 静默吞掉（B30）。统一取可读文案。
 */
function errText(e, fallback) {
  if (!e) return fallback || ''
  if (typeof e === 'string') return e
  return e.message || e.errMsg || e.msg || fallback || ''
}

/** 安全解码 URL 参数（F-02 加固）：已解码 / 畸形 % 深链不抛 URIError */
function safeDecode(v) {
  const s = v === undefined || v === null ? '' : String(v)
  if (s.indexOf('%') < 0) return s
  try { return decodeURIComponent(s) } catch (e) { return s }
}

Page({
  data: {
    type: 'credit',
    typeText: '信用分被扣',
    targetId: '',
    targetTitle: '',
    /* 申诉对象选择（无参数进入「我的申诉」时） */
    fixedTarget: false,
    targets: [],
    targetsLoading: false,
    /** ★ B7：可申诉对象加载失败（与「暂无可申诉的处置」区分，带重试） */
    targetsError: '',
    selectedKey: '',

    reason: '',
    reasonLen: 0,
    images: [],
    maxImages: MAX_IMAGES,

    /* 我的申诉 */
    list: [],
    loading: true,
    /** ★ B7：我的申诉加载失败（与「还没有提交过申诉」区分，带重试） */
    listError: '',
    submitting: false,
    mockMode: false
  },

  onLoad(options) {
    this._destroyed = false
    const opt = options || {}
    const type = safeDecode(opt.type || 'credit')
    const targetId = safeDecode(opt.targetId || '')
    const targetTitle = safeDecode(opt.targetTitle || '')
    this.setData({
      type: type,
      typeText: TYPE_TEXT[type] || '处置',
      targetId: targetId,
      targetTitle: targetTitle,
      fixedTarget: !!targetId,
      selectedKey: targetId ? (type + ':' + targetId) : '',
      mockMode: !!(getApp().globalData && getApp().globalData.MOCK)
    })
  },

  onShow() {
    this.loadList()
    if (!this.data.fixedTarget) this.loadTargets()
  },

  onUnload() {
    // ★ M2 延伸：清理提交成功后的延时刷新，避免页面卸载后仍 setData
    this._destroyed = true
    if (this._refreshTimer) {
      clearTimeout(this._refreshTimer)
      this._refreshTimer = null
    }
  },

  async loadList() {
    this.setData({ loading: true, listError: '' })
    try {
      const res = (await api.user.appealList({ page: 1, size: 20 })) || {}
      const STATUS = { 0: '待处理', 1: '已成立', 2: '未成立' }
      const TONE = { 0: 'warn', 1: 'success', 2: 'outline' }
      const list = (res.list || []).map(it => Object.assign({}, it, {
        statusText: STATUS[Number(it.status === undefined ? 0 : it.status)] || '未知',
        statusTone: TONE[Number(it.status === undefined ? 0 : it.status)] || 'outline',
        typeText: TYPE_TEXT[it.type] || '处置',
        // ★ M-01：formatTime 第二参是布尔 withSecond；原传格式串会误带秒
        timeText: util.formatTime(it.createTime)
      }))
      this.setData({ list: list, loading: false, listError: '' })
    } catch (e) {
      this.setData({ loading: false, listError: (e && (e.message || e.errMsg)) || '加载失败，请重试' })
    }
  },

  /** ★ B7：我的申诉加载失败后重试 */
  onRetryList() { this.loadList() },

  /* ---------------- 表单 ---------------- */
  /**
   * 加载「可申诉的处置」候选：
   *   · 信用分：近 7 天内、change < 0 的我的 credit_logs
   *   · 技能：status = 3（违规下架）且近 7 天内的我的技能
   * 已经有一条「待处理」申诉的对象不再重复列出（云端也会 409 拦截）。
   * 只复用已有的三个接口，不新增后端 action。
   */
  async loadTargets() {
    const seq = (this._targetSeq = (this._targetSeq || 0) + 1)
    this.setData({ targetsLoading: true, targetsError: '' })
    try {
      const wrap = p => p.then(v => ({ ok: true, v })).catch(e => ({ ok: false, e }))
      const [cr, sr, ar] = await Promise.all([
        wrap(api.user.creditLogs({ page: 1, size: 50 })),
        wrap(api.skill.myList({ page: 1, size: 50 })),
        wrap(api.user.appealList({ page: 1, size: 50 }))
      ])
      if (seq !== this._targetSeq) return
      // ★ B7：三个来源全失败 → 明确错误态 + 重试，不再伪装成「暂无可申诉的处置」
      if (!cr.ok && !sr.ok && !ar.ok) {
        const e0 = cr.e || sr.e || ar.e || {}
        this.setData({ targets: [], targetsLoading: false, targetsError: e0.message || e0.errMsg || '可申诉对象加载失败，请重试' })
        return
      }
      const credits = cr.ok ? (cr.v || { list: [] }) : { list: [] }
      const skills = sr.ok ? (sr.v || { list: [] }) : { list: [] }
      const appeals = ar.ok ? (ar.v || { list: [] }) : { list: [] }

      const pending = {}
      ;((appeals && appeals.list) || []).forEach(a => {
        if (a && Number(a.status) === 0) pending[a.type + ':' + a.targetId] = true
      })

      const now = Date.now()
      // 与云端同一个窗口口径：Math.floor((now - createTime) / 1 天) <= 7
      const inWindow = (v) => {
        const d = util.toDate(v)
        if (!d || isNaN(d.getTime())) return true // 无时间字段时云端不卡窗口
        // ★ B55：按毫秒差严格 7×24 小时，不再用 floor(天数)<=7 多放近 24 小时
        return now - d.getTime() <= APPEAL_WINDOW_DAYS * 86400000
      }

      const rows = []
      ;((credits && credits.list) || []).forEach(l => {
        if (!l || !l._id) return
        if (!(Number(l.change) < 0)) return
        if (!inWindow(l.createTime)) return
        const key = 'credit:' + l._id
        if (pending[key]) return
        rows.push({
          key: key, type: 'credit', typeText: TYPE_TEXT.credit,
          targetId: l._id,
          targetTitle: ((l.reasonText || '信用分变动') + ' ' + Number(l.change)).trim(),
          createTime: l.createTime,
          ts: (util.toDate(l.createTime) || { getTime: () => 0 }).getTime()
        })
      })
      ;((skills && skills.list) || []).forEach(s => {
        if (!s || !s._id) return
        if (Number(s.status) !== 3) return
        const t = s.updateTime || s.createTime
        if (!inWindow(t)) return
        const key = 'skill:' + s._id
        if (pending[key]) return
        rows.push({
          key: key, type: 'skill', typeText: TYPE_TEXT.skill,
          targetId: s._id,
          targetTitle: String(s.title || '').slice(0, 60),
          createTime: t,
          ts: (util.toDate(t) || { getTime: () => 0 }).getTime()
        })
      })
      rows.sort((a, b) => b.ts - a.ts)
      rows.forEach(r => { r.timeText = util.formatShort(r.createTime) || '' })

      const patch = { targets: rows, targetsLoading: false, targetsError: '' }
      // 之前选中的处置若已不在候选里（刚提交过 / 过期），清掉选择避免提交到失效对象
      if (this.data.selectedKey && !this.data.fixedTarget && !rows.some(r => r.key === this.data.selectedKey)) {
        patch.selectedKey = ''
        patch.targetId = ''
        patch.targetTitle = ''
      }
      this.setData(patch)
    } catch (e) {
      if (seq !== this._targetSeq) return
      this.setData({ targets: [], targetsLoading: false, targetsError: (e && (e.message || e.errMsg)) || '可申诉对象加载失败，请重试' })
    }
  },

  /** ★ B7：可申诉对象加载失败后重试 */
  onRetryTargets() { this.loadTargets() },

  /** 点选一条可申诉的处置 */
  onPickTarget(e) {
    const key = (e.currentTarget && e.currentTarget.dataset && e.currentTarget.dataset.key) || ''
    const item = (this.data.targets || []).find(x => x.key === key)
    if (!item) return
    this.setData({
      selectedKey: item.key,
      type: item.type,
      typeText: item.typeText,
      targetId: item.targetId,
      targetTitle: item.targetTitle
    })
  },

  onReasonInput(e) {
    const v = (e.detail && e.detail.value) || ''
    this.setData({ reason: v, reasonLen: v.length })
  },

  onPickImage() {
    const left = MAX_IMAGES - this.data.images.length
    if (left <= 0) return util.toast('最多 ' + MAX_IMAGES + ' 张')
    util.chooseImage(left).then(paths => {
      if (!paths || !paths.length) return
      this.setData({ images: this.data.images.concat(paths).slice(0, MAX_IMAGES) })
    }).catch(e => {
      // ★ B30：取消已由 util.chooseImage 消化为 []；其余失败（权限/系统错误）必须给出提示
      const msg = errText(e, '')
      if (/cancel/i.test(msg)) return
      util.toast(msg || '选择图片失败，请重试')
    })
  },

  /** 点图预览（B29）：以前整块绑了删除，点图即误删 */
  onPreviewImage(e) {
    const i = Number(e.currentTarget.dataset.index)
    const images = this.data.images || []
    if (!images[i]) return
    util.previewImage(images, images[i])
  },

  /** 删除凭证：独立 × 按钮 + 二次确认（B29） */
  async onRemoveImage(e) {
    const i = Number(e.currentTarget.dataset.index)
    const arr = this.data.images.slice()
    if (i < 0 || i >= arr.length) return
    const ok = await util.confirm('确认删除这张凭证图片吗？删除后需要重新选择。', '删除凭证')
    if (!ok) return
    arr.splice(i, 1)
    this.setData({ images: arr })
  },

  async onSubmit() {
    if (this.data.submitting) return
    if (!this.data.targetId) return util.toast('请先选择要申诉的处置')
    // ★ B52：用 trimAll 清洗零宽字符后再判空
    const reason = util.trimMultiline(this.data.reason)
    if (!reason) return util.toast('请填写申诉理由')

    const ok = await util.confirm(
      '申诉会提交给管理员人工复核。请如实说明情况，恶意申诉可能影响你的信用评价。',
      '确认提交申诉'
    )
    if (!ok) return

    this.setData({ submitting: true })
    let phase = 'submit'
    try {
      /*
       * 图片：MOCK 模式没有云存储，跳过上传直接带本地临时路径 ——
       * 与举报页同一套处理方式。
       */
      let images = this.data.images || []
      if (images.length && !this.data.mockMode) {
        phase = 'upload'
        const up = []
        for (let i = 0; i < images.length; i++) {
          up.push(await util.uploadFile(images[i], 'appeal'))
        }
        images = up
        phase = 'submit'
      }

      await api.user.appealCreate({
        type: this.data.type,
        targetId: this.data.targetId,
        reason: reason,
        images: images
      })
      util.toastOk('已提交，请等待处理')
      const reset = { reason: '', reasonLen: 0, images: [], submitting: false }
      // 无参数进入时，提交完清掉本次选择并刷新候选（刚申诉的处置会进入「待处理」而被过滤）
      if (!this.data.fixedTarget) {
        reset.targetId = ''
        reset.targetTitle = ''
        reset.selectedKey = ''
        reset.type = 'credit'
        reset.typeText = TYPE_TEXT.credit
      }
      this.setData(reset)
      this._refreshTimer = setTimeout(() => {
        this._refreshTimer = null
        if (this._destroyed) return
        this.loadList()
        if (!this.data.fixedTarget) this.loadTargets()
      }, 600)
    } catch (e) {
      this.setData({ submitting: false })
      // ★ B30：上传失败与提交失败分开给兜底文案；errMsg 对象也不会再 toast(undefined)
      util.toast(errText(e, phase === 'upload' ? '图片上传失败，请重试' : '提交失败，请重试'))
    }
  },

  onShareAppMessage() {
    return { title: '校园时间银行 · 让每一份时间都被认真对待', path: '/pages/square/square' }
  }
})
