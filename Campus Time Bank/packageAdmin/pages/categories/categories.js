/**
 * 技能分类管理
 * ==================================================================
 * 接口：api.admin.categories / saveCategory / deleteCategory
 * 排序用「上下箭头」交换 sort（简单可靠，避免拖拽在小程序里的兼容坑）。
 * 删除时后端若有技能引用会返回 409，这里捕获后直接展示 e.message。
 * ==================================================================
 */
const api = require('../../../utils/api')
const util = require('../../../utils/util')
const guard = require('../../utils/guard')

const EMPTY_FORM = { visible: false, id: '', name: '', icon: '✨', sort: '99', status: 1 }

Page({
  data: {
    list: [],
    loading: true,
    /** ★ B7：分类列表加载失败时的错误态（与「还没有技能分类」区分，带重试） */
    loadError: '',
    skillCountReady: false,
    form: Object.assign({}, EMPTY_FORM)
  },

  onLoad() {
    this._boot()
  },

  async _boot() {
    const ok = await guard.requireAdmin(this)
    if (!ok) return
    this.loadList()
  },

  onPullDownRefresh() {
    if (!this._isAdmin) return wx.stopPullDownRefresh()
    this.loadList().then(() => wx.stopPullDownRefresh()).catch(() => wx.stopPullDownRefresh())
  },

  /* ================================================================
   * 数据
   * ================================================================ */
  async loadList() {
    this.setData({ loading: true, loadError: '' })
    try {
      const res = (await api.admin.categories({})) || {}
      const list = (res.list || []).map(c => ({
        _id: c._id,
        name: c.name || '未命名分类',
        icon: c.icon || '✨',
        // ★ B31：0 是合法排序号，不能被 || 0 吞成别的值
        sort: c.sort === undefined || c.sort === null || c.sort === '' ? 0 : Number(c.sort),
        status: Number(c.status === undefined ? 1 : c.status),
        statusText: Number(c.status === undefined ? 1 : c.status) ? '启用' : '停用',
        // ★ B35：后端 admin.categories 逐分类精确统计返回 skillCount（不再只数前 50 条技能）
        skillCount: c.skillCount === undefined || c.skillCount === null ? null : Number(c.skillCount)
      })).sort((a, b) => a.sort - b.sort)

      const ready = list.every(c => c.skillCount !== null)
      this.setData({ list, loading: false, skillCountReady: ready, loadError: '' })
      // 兼容未返回 skillCount 的旧后端：分页拉全量兜底统计
      if (!ready) this.loadSkillCounts()
    } catch (e) {
      // ★ B7：加载失败 → 错误态 + 重试，不再误显示「还没有技能分类」
      this.setData({ loading: false, list: [], skillCountReady: false, loadError: (e && (e.message || e.errMsg)) || '加载失败，请重试' })
    }
  },

  /** ★ B7：错误态「重新加载」 */
  onRetry() {
    this.loadList()
  },

  /** 统计各分类下的技能数（失败不影响主流程，仅不展示数量） */
  async loadSkillCounts() {
    try {
      // ★ B35：旧实现只拉一页（被截到 50 条），这里改为分页拉全量再统计
      let all = []
      let page = 1
      let hasMore = true
      while (hasMore && page <= 50) {
        const res = (await api.admin.skills({ page, size: 50 })) || {}
        all = all.concat(res.list || [])
        hasMore = !!res.hasMore
        page += 1
      }
      const map = {}
      all.forEach(s => {
        const k = s.categoryId || 'unknown'
        map[k] = (map[k] || 0) + 1
      })
      const list = this.data.list.map(c => Object.assign({}, c, { skillCount: map[c._id] || 0 }))
      this.setData({ list, skillCountReady: true })
    } catch (e) {
      this.setData({ skillCountReady: false })
    }
  },

  /* ================================================================
   * 排序（上下箭头交换 sort）
   * ================================================================ */
  async onMove(e) {
    const id = e.currentTarget.dataset.id
    const dir = Number(e.currentTarget.dataset.dir) // -1 上移 / 1 下移
    const list = this.data.list
    const i = list.findIndex(c => c._id === id)
    const j = i + dir
    if (i < 0) return
    // ★ L4：首行上移 / 末行下移以前静默 return，按钮变灰但仍可点 → 给明确反馈
    if (j < 0) return util.toast('已经是第一个了')
    if (j >= list.length) return util.toast('已经是最后一个了')
    if (this._moving) return
    this._moving = true

    const a = list[i]
    const b = list[j]
    // 交换 sort 值（若两者 sort 相同，用序号兜底，保证确实换位）
    const sa = a.sort === b.sort ? j + 1 : b.sort
    const sb = a.sort === b.sort ? i + 1 : a.sort

    util.loading('调整中')
    try {
      await api.admin.saveCategory({ _id: a._id, name: a.name, icon: a.icon, sort: sa, status: a.status })
      await api.admin.saveCategory({ _id: b._id, name: b.name, icon: b.icon, sort: sb, status: b.status })
      util.hideLoading()
      util.toastOk('排序已更新')
      this.loadList()
    } catch (err) {
      util.hideLoading()
      util.toast(err.message)
    } finally {
      this._moving = false
    }
  },

  /* ================================================================
   * 新增 / 编辑弹层
   * ================================================================ */
  onAdd() {
    this.setData({ form: Object.assign({}, EMPTY_FORM, { visible: true, sort: String((this.data.list.length + 1)) }) })
  },

  onEdit(e) {
    const id = e.currentTarget.dataset.id
    const c = this.data.list.find(x => x._id === id)
    if (!c) return
    this.setData({
      form: { visible: true, id: c._id, name: c.name, icon: c.icon, sort: String(c.sort), status: c.status }
    })
  },

  closeForm() {
    this.setData({ form: Object.assign({}, EMPTY_FORM) })
  },

  onFormName(e) { this.setData({ 'form.name': e.detail.value }) },
  onFormIcon(e) { this.setData({ 'form.icon': e.detail.value }) },
  onFormSort(e) { this.setData({ 'form.sort': e.detail.value }) },
  onFormStatus(e) { this.setData({ 'form.status': e.detail.value ? 1 : 0 }) },
  noop() { /* 阻止弹层点击穿透 */ },

  async submitForm() {
    // ★ F-15：提交锁，连点只发一次，避免重复新增分类
    if (this._formBusy) return
    const f = this.data.form
    const name = util.trimAll(f.name)
    const icon = util.trimAll(f.icon) || '✨'
    if (!name) return util.toast('请填写分类名称')
    if (name.length > 8) return util.toast('分类名称建议不超过 8 个字')
    if (!/^\d+$/.test(String(f.sort))) return util.toast('排序号请填写非负整数')

    const params = { name, icon, sort: Number(f.sort), status: f.status }
    if (f.id) params._id = f.id

    this._formBusy = true
    util.loading('保存中')
    try {
      await api.admin.saveCategory(params)
      util.hideLoading()
      util.toastOk(f.id ? '已保存' : '已新增分类')
      this.closeForm()
      this.loadList()
    } catch (e) {
      util.hideLoading()
      util.toast(e.message)
    } finally {
      this._formBusy = false
    }
  },

  async onDelete(e) {
    if (this._deleteBusy) return
    const id = e.currentTarget.dataset.id
    const c = this.data.list.find(x => x._id === id)
    if (!c) return
    const extra = c.skillCount ? `\n该分类下已有 ${c.skillCount} 个技能，删除会被服务端拒绝。` : ''
    this._deleteBusy = true
    try {
      const ok = await util.confirm(`确认删除分类「${c.name}」？删除后不可恢复。${extra}`, '删除分类')
      if (!ok) return
      util.loading('删除中')
      try {
        await api.admin.deleteCategory({ _id: c._id })
        util.hideLoading()
        util.toastOk('已删除')
        this.loadList()
      } catch (err) {
        util.hideLoading()
        // 409：该分类下还有技能（后端返回的中文提示直接展示）
        util.toast(err.message)
      }
    } finally {
      this._deleteBusy = false
    }
  }
})
