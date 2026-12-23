/**
 * 自定义 tabBar
 * ------------------------------------------------------------------
 * 4 个真实 tab（广场 / 订单 / 时间币 / 我的）+ 中间凸起的「发布」按钮。
 * 「发布」不是 tab 页，点击后 navigateTo 到 pages/publish/publish。
 *
 * 页面里要同步选中态：
 *   onShow() { const app = getApp(); app.selectTab(this, 0) }
 * ------------------------------------------------------------------
 */
const app = getApp()

Component({
  options: {
    addGlobalClass: true
  },

  data: {
    selected: 0,
    badge: {},          // { 1: 待办数, 3: 未读数 }
    list: [
      { index: 0, pagePath: '/pages/square/square', text: '广场', icon: '🔍' },
      { index: 1, pagePath: '/pages/order/list/list', text: '订单', icon: '📋' },
      { index: 2, pagePath: '/pages/wallet/wallet', text: '时间币', icon: '🪙' },
      { index: 3, pagePath: '/pages/mine/mine', text: '我的', icon: '👤' }
    ]
  },

  lifetimes: {
    attached() {
      // 挂载后拉一次角标（只拉一次，避免每个 tab 页都请求）
      const a = getApp()
      if (a && a.refreshTabBadge) a.refreshTabBadge()
    }
  },

  methods: {
    onTab(e) {
      const index = Number(e.currentTarget.dataset.index)
      const path = e.currentTarget.dataset.path
      if (index === this.data.selected) return
      wx.switchTab({
        url: path,
        success: () => this.setData({ selected: index })
      })
    },

    async onPublish() {
      /*
       * ★ B4：防重入锁 —— H2 的 await 守卫与页面跳转都有时间窗口，连点会多次 navigateTo，
       *   叠出多个发布页（每页各自生成 clientToken，幂等键拦不住跨页重复发布）。
       *   导航 complete（成功或失败）后释放，返回后可正常再次进入。
       */
      if (this._publishing) return
      this._publishing = true
      /*
       * ★ H2：入口先做一次资料 + 校园认证守卫，未认证时不闪进发布页；
       *   requireUser 会弹「去认证 / 去完善资料」引导，用户取消则留在原页。
       *   （直接搜索/扫码等深链进入发布页时，publish.onLoad 还有同一道守卫兜底。）
       */
      const a = getApp()
      if (a && typeof a.requireUser === 'function') {
        try {
          await a.requireUser({ profile: true, verified: true })
        } catch (e) {
          this._publishing = false
          return
        }
      }
      wx.navigateTo({
        url: '/pages/publish/publish',
        complete: () => { this._publishing = false },
        fail: err => {
          console.warn('[tabbar] 跳转发布页失败', err)
          wx.showToast({ title: '发布页打开失败', icon: 'none' })
        }
      })
    }
  }
})
