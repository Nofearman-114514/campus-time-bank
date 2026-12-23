/**
 * 举报
 * ------------------------------------------------------------------
 * onLoad 参数：targetType / targetId / targetTitle / targetUserId
 * 表单：举报对象 → 举报原因（单选卡片）→ 补充说明（≤200 字）→ 凭证图片（≤3 张）
 * 提交：util.confirm 二次确认 → api.skill.report → toastOk → navigateBack
 *
 * 图片：util.chooseImage 选取，util.uploadFile(..., 'report') 上传云存储。
 *       MOCK 模式没有云存储，**跳过上传**，直接把本地临时路径作为凭证带给接口。
 * ------------------------------------------------------------------
 */
const api = require('../../utils/api')
const util = require('../../utils/util')
const constants = require('../../utils/constants')

const MAX_IMAGES = 3
const MAX_REMARK = 200

/**
 * 微信 API 失败对象常是 { errMsg }（没有 message）；直接 e.message 会 toast(undefined) 静默失败（B30）。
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
    /* 被举报对象 */
    targetType: 'skill',
    targetTypeText: '技能',
    targetId: '',
    targetTitle: '',
    targetUserId: '',

    /* 表单 */
    reasons: constants.REPORT_REASONS,
    reasonIndex: -1,
    reason: '',
    remark: '',
    remarkLen: 0,
    images: [],
    maxImages: MAX_IMAGES,

    /* 状态 */
    submitting: false,
    mockMode: false
  },

  onLoad(options) {
    const opt = options || {}
    const targetType = safeDecode(opt.targetType || 'skill')

    this.setData({
      targetType: targetType,
      targetTypeText: constants.REPORT_TARGET[targetType] || '内容',
      targetId: safeDecode(opt.targetId || ''),
      targetTitle: safeDecode(opt.targetTitle || ''),
      targetUserId: safeDecode(opt.targetUserId || ''),
      mockMode: !!getApp().globalData.MOCK
    })
  },

  onUnload() {
    // ★ M2：清理提交成功后延时返回定时器
    if (this._navTimer) {
      clearTimeout(this._navTimer)
      this._navTimer = null
    }
  },

  /* ================================================================
   * 表单交互
   * ================================================================ */
  /** 举报原因单选 */
  onPickReason(e) {
    const idx = Number(e.currentTarget.dataset.index)
    this.setData({
      reasonIndex: idx,
      reason: this.data.reasons[idx] || ''
    })
  },

  /** 补充说明 */
  onRemark(e) {
    const v = String(e.detail.value || '').slice(0, MAX_REMARK)
    this.setData({ remark: v, remarkLen: v.length })
  },

  /** 选凭证图片（最多 3 张） */
  async onAddImage() {
    const left = MAX_IMAGES - this.data.images.length
    if (left <= 0) {
      util.toast(`最多上传 ${MAX_IMAGES} 张凭证`)
      return
    }
    try {
      const paths = await util.chooseImage(left)
      if (!paths || !paths.length) return
      this.setData({ images: this.data.images.concat(paths).slice(0, MAX_IMAGES) })
    } catch (e) {
      // ★ B30：取消（chooseImage 已消化为 []）不报错；权限/系统失败给出明确提示
      const msg = errText(e, '')
      if (/cancel/i.test(msg)) return
      util.toast(msg || '选择图片失败，请重试')
    }
  },

  /** 删除某张凭证 */
  onRemoveImage(e) {
    const idx = Number(e.currentTarget.dataset.index)
    const images = this.data.images.slice()
    images.splice(idx, 1)
    this.setData({ images: images })
  },

  /** 预览凭证 */
  onPreview(e) {
    util.previewImage(this.data.images, e.currentTarget.dataset.url)
  },

  /* ================================================================
   * 提交
   * ================================================================ */
  async onSubmit() {
    // ★ B51：入口锁覆盖 confirm / 上传 / 提交 / 900ms 跳转窗口，连点只会提交一次
    if (this.data.submitting || this._submitting) return
    this._submitting = true
    let navigated = false
    try {
      if (this.data.reasonIndex < 0) {
        util.toast('请选择举报原因')
        return
      }
      if (!this.data.targetId) {
        util.toast('缺少举报对象，请返回重试')
        return
      }

      const ok = await util.confirm('确认提交举报吗？我们会尽快核实处理', '提交确认')
      if (!ok) return

      this.setData({ submitting: true })
      const app = getApp()
      let phase = 'submit'
      try {
        /* 1. 上传凭证（MOCK 模式跳过） */
        let images = []
        if (this.data.images.length) {
          if (app.globalData.MOCK) {
            images = this.data.images.slice()
          } else {
            phase = 'upload'
            util.loading('上传凭证中')
            images = []
            for (let i = 0; i < this.data.images.length; i++) {
              images.push(await util.uploadFile(this.data.images[i], 'report'))
            }
            util.hideLoading()
            phase = 'submit'
          }
        }

        /* 2. 提交举报 */
        await api.skill.report({
          targetType: this.data.targetType,
          targetId: this.data.targetId,
          targetTitle: this.data.targetTitle,
          targetUserId: this.data.targetUserId,
          reason: this.data.reason,
          remark: util.trimMultiline(this.data.remark),
          images: images
        })

        util.toastOk('举报已提交')
        // 成功：保持锁定到返回上一页
        navigated = true
        // ★ M2：定时器存实例 + onUnload 清理 + 回调校验仍在本页
        this._navTimer = setTimeout(() => {
          this._navTimer = null
          if (getCurrentPages().pop() !== this) return
          wx.navigateBack({ delta: 1, fail: () => util.switchTab('/pages/square/square') })
        }, 900)
      } catch (e) {
        util.hideLoading()
        /*
         * ★ L2：云端对「同一用户 + 同一对象 + 待处理举报」有去重（409「你已举报过该内容…」）。
         *   若首次请求实际已成功但响应超时，cloud.call 重试会命中这条 409 —— 实际已提交成功，按成功返回。
         */
        if (phase === 'submit' && e && e.code === 409 && /已举报/.test(e.message || '')) {
          util.toastOk('举报已提交')
          navigated = true
          this._navTimer = setTimeout(() => {
            this._navTimer = null
            if (getCurrentPages().pop() !== this) return
            wx.navigateBack({ delta: 1, fail: () => util.switchTab('/pages/square/square') })
          }, 900)
          return
        }
        // ★ B30：图片上传失败给「图片上传失败，请重试」；其它错误也兜底到 errMsg
        util.toast(errText(e, phase === 'upload' ? '图片上传失败，请重试' : '提交失败，请重试'))
      }
    } finally {
      if (!navigated) {
        this._submitting = false
        this.setData({ submitting: false })
      }
    }
  }
})
