/**
 * 地图选点
 * ------------------------------------------------------------------
 * 1) <map> 铺满屏幕，markers 显示当前定位
 * 2) 支持「用微信地图选点」→ wx.chooseLocation()，也可点地图 / 拖动地图微调
 * 3) 确认后：写 wx.setStorageSync('pickedLocation') + navigateBack，
 *    同时通过 getOpenerEventChannel().emit('pickedLocation') 回传（发布页优先用事件通道）
 * ------------------------------------------------------------------
 */
const util = require('../../../utils/util')
const campus = require('../../../utils/campus')

/** 安全解码 query 参数（个别环境会自动解码一次，避免二次 decode 抛错） */
function safeDecode(v) {
  const s = v === undefined || v === null ? '' : String(v)
  try { return decodeURIComponent(s) } catch (e) { return s }
}

Page({
  data: {
    // ★ 默认中心 = 校园中心（1 栋），不再写死北京。
    //   定位失败时地图也不会飘到别的城市，用户一眼能认出这是学校。
    latitude: campus.CENTER.lat,
    longitude: campus.CENTER.lng,
    // 校园跨度约 600 米，16 级能一眼看到大半
    scale: 16,
    markers: [],
    mapHeight: 0,

    /** 校内常用地点：点一下直接选中，用户不必跟经纬度打交道 */
    spots: campus.SPOTS,

    /* 当前选中地点 */
    picked: null,          // { name, address, latitude, longitude }
    nearText: '',          // 「最近：山下饭堂 约 76 米」
    rejectText: '',        // 选到校外时的红字说明
    denied: false,         // 用户拒绝授权定位
    locating: false
  },

  /* ================================================================
   * 生命周期
   * ================================================================ */
  onLoad(options) {
    // 打开本页的页面事件通道（发布页用它接收选点结果）
    try {
      this._channel = this.getOpenerEventChannel && this.getOpenerEventChannel()
    } catch (e) {
      this._channel = null
    }

    this.setData({ mapHeight: this._screenHeight() })

    /*
     * ★ 回显只用发布页传来的**当前地点**（编辑旧技能 / 已选点），不再读全局 storage。
     *   以前读 storage：清除了旧点再进来又回填、编辑技能 B 却显示上次缓存 A（B13）。
     *   顺手清掉可能残留的旧缓存：本页取消返回时，发布页 onShow 就不会误把旧 A 覆盖回来。
     */
    try { wx.removeStorageSync('pickedLocation') } catch (e) { /* ignore */ }
    const opt = options || {}
    // ★ 是否是用户「明确选点」（地图点击 / 常用地点 / 选点页 / 我的位置 / 编辑回显）。
    //   初始自动定位出的「当前位置」不算明确选点：用户拖动地图后应能改选中心点（F-03）。
    this._manualPick = false
    const lat = Number(opt.latitude)
    const lng = Number(opt.longitude)
    if (lat && lng) {
      this._manualPick = true
      const name = safeDecode(opt.name) || '已选地点'
      const address = safeDecode(opt.address) || ''
      this.setData({
        latitude: lat,
        longitude: lng,
        picked: { name: name, address: address, latitude: lat, longitude: lng },
        markers: this.markerOf(lat, lng, name)
      })
    }

    this.locate(true)
  },

  /** 地图高度：整屏（px），底部卡片浮在其上 */
  _screenHeight() {
    const app = getApp()
    const info = (app && app.globalData && app.globalData.systemInfo) || {}
    const h = Number(info.windowHeight) || 0
    if (h) return h
    try {
      const w = wx.getWindowInfo ? wx.getWindowInfo() : wx.getSystemInfoSync()
      return Number(w.windowHeight) || 600
    } catch (e) {
      return 600
    }
  },

  /* ================================================================
   * 定位
   * ================================================================ */
  async locate(force, selectMe) {
    if (this.data.locating) return
    this.setData({ locating: true })
    const app = getApp()
    let loc = null
    try {
      loc = await app.getLocation(!!force)
    } catch (e) {
      loc = null
    }
    this.setData({ locating: false })

    if (!loc) {
      // 拒绝授权：不再反复弹窗，改为给出「去设置」引导
      // ★ F-04：已有选点时保留 marker（如编辑旧技能），不能把卡片上的已选地点从地图上抹掉
      this.setData({ denied: true, markers: this.data.picked ? this.data.markers : [] })
      util.toast('未获取到定位，可手动选点或去设置开启')
      return
    }

    const near = campus.nearest(loc.latitude, loc.longitude)
    const close = near && near.distance <= 300
    this.setData({ denied: false })

    // ★ 只有用户**确实在校园范围内**才把地图挪过去。
    //   校园 App 的绝大多数地点都在校内；如果此刻人在校外（在家 / 在路上），
    //   跟着实际定位走会让地图直接离开校园，用户反而找不到要选的地方。
    const toCampus = campus.distanceMeters(
      campus.CENTER.lat, campus.CENTER.lng, loc.latitude, loc.longitude
    )

    // ★ 用户明确点了「我的位置」（selectMe）：必须把地图中心与选中点挪回当前位置（B12）
    if (selectMe) {
      if (toCampus > 3000) {
        util.toast('你当前不在校园范围内，已停留在校园地图')
        this.setData({ markers: this._withMyMarker(loc) })
        return
      }
      this.showPoint(
        loc.latitude,
        loc.longitude,
        app.globalData.locationName || (close ? near.spot.locationName : '我的位置'),
        close ? `${near.spot.address}（约 ${near.distance} 米）` : '',
        near ? `最近：${near.spot.name} 约 ${near.distance} 米` : ''
      )
      return
    }

    if (this.data.picked) {
      // 首次进入已有选点（如编辑旧技能）：只补一个「我的位置」标记，不覆盖也不挪图；同时避免重复叠加 id=2
      this.setData({ markers: this._withMyMarker(loc) })
      return
    }

    if (toCampus > 3000) {
      // 人在校外：停在校园地图上，并说明原因
      util.toast('你当前不在校园范围内，已停留在校园地图')
      this.setData({ markers: this.markerOf(loc.latitude, loc.longitude, '我的位置', 2) })
      return
    }

    this.showPoint(
      loc.latitude,
      loc.longitude,
      app.globalData.locationName || (close ? near.spot.locationName : '我的位置'),
      close ? `${near.spot.address}（约 ${near.distance} 米）` : '',
      near ? `最近：${near.spot.name} 约 ${near.distance} 米` : '',
      false   // 自动定位出的当前位置：允许用户拖动地图改选，不算明确选点
    )
  },

  /** 造一个标记对象（无图片资源，用 callout 承载文字）。id 用于区分「选点」与「我的位置」 */
  markerOf(lat, lng, text, id) {
    return [{
      id: id || 1,
      latitude: lat,
      longitude: lng,
      width: 32,
      height: 32,
      callout: {
        content: text || '已选地点',
        color: '#1A1D1F',
        fontSize: 12,
        borderRadius: 8,
        borderWidth: 0,
        bgColor: '#FFFFFF',
        padding: 6,
        display: 'ALWAYS',
        textAlign: 'center'
      }
    }]
  },

  /** 保留已选点标记，只替换成最新的一条「我的位置」标记（id=2），避免重复叠加 */
  _withMyMarker(loc) {
    const rest = (this.data.markers || []).filter(m => m.id !== 2)
    return rest.concat(this.markerOf(loc.latitude, loc.longitude, '我的位置', 2))
  },

  /**
   * 统一的选点展示：落 marker + 更新底部卡片 + 最近地点提示。
   *
   * ★ 这一层是「让人看得懂」的关键：
   *   历史上有过「点地图只改底部坐标、地图上不落标记」的写法，用户根本不知道选到了哪。
   */
  showPoint(lat, lng, name, address, nearText, manual) {
    // manual !== false：用户明确选点；false：自动定位 / 拖动产生的可被再次改选的点
    this._manualPick = manual !== false
    this.setData({
      latitude: lat,
      longitude: lng,
      nearText: nearText || '',
      picked: { name: name || '地图选点', address: address || '', latitude: lat, longitude: lng },
      markers: this.markerOf(lat, lng, name)
    })
  },

  /**
   * ★ 安全策略关卡：坐标必须在校内。
   *   校外的地点一旦出现纠纷或意外，校方无法及时处理 —— 所以直接拦下，
   *   并把「为什么」显示在卡片上，而不是默默不响应（那样用户只会以为卡了）。
   * @returns {Boolean} true = 校内，可继续
   */
  checkInside(lat, lng, silent) {
    const chk = campus.isInside(lat, lng)
    if (chk.inside) {
      if (this.data.rejectText) this.setData({ rejectText: '' })
      return true
    }
    const km = chk.distance >= 1000
      ? (chk.distance / 1000).toFixed(1) + ' 公里'
      : chk.distance + ' 米'
    this.setData({
      rejectText: `这里在校外（距校园约 ${km}），不能选。校内任务出了问题校方能及时处理，校外处理不了。`
    })
    // ★ M-03：拖动地图过程中只显示卡片红字 rejectText，不每次拖动结束都弹 toast；点选/确认/选点页才 toast
    if (!silent) util.toast('只能选择校内的地点')
    return false
  },

  /**
   * 点击地图 → 设为选中地点，并**就近推断中文名**。
   *
   * 300 米内认为是「在某个校内地点」，直接用它的中文名；
   * 否则退回坐标，但仍然把「最近的地点 + 距离」告诉用户 —— 比一串裸数字好懂得多。
   */
  onMapTap(e) {
    const lat = Number(e.detail && e.detail.latitude)
    const lng = Number(e.detail && e.detail.longitude)
    if (!lat || !lng) return
    if (!this.checkInside(lat, lng)) return

    const near = campus.nearest(lat, lng)
    const close = near && near.distance <= 300
    this.showPoint(
      lat, lng,
      close ? near.spot.locationName : '地图选点',
      close ? `${near.spot.address}（约 ${near.distance} 米）` : '',
      near ? `最近：${near.spot.name} 约 ${near.distance} 米` : ''
    )
  },

  /** 点「校内常用地点」按钮 → 精确选中该地点（不需要任何坐标知识） */
  onPickSpot(e) {
    const p = campus.byKey(e.currentTarget.dataset.key)
    if (!p) return
    const d = campus.distanceMeters(campus.CENTER.lat, campus.CENTER.lng, p.lat, p.lng)
    this.showPoint(p.lat, p.lng, p.locationName, p.address, `距 1 栋（山下）约 ${d} 米`)
  },

  /** 拖动地图结束 → 以地图中心为选中地点 */
  onRegionChange(e) {
    if (!e.detail || e.type !== 'end') return
    // 程序设置中心点触发的 regionchange 不算用户拖动
    if (e.detail.causedBy === 'update') return
    const c = e.detail.centerLocation
    if (!c) return
    const lat = Number(c.latitude)
    const lng = Number(c.longitude)
    if (!isFinite(lat) || !isFinite(lng) || (!lat && !lng)) return
    // ★ F-03：只有用户「明确选过」的点才不被拖动覆盖；自动定位点 / 上一次拖动点都允许继续拖动改选
    if (this.data.picked && this._manualPick) return
    const prev = this.data.picked
    if (prev && Math.abs(Number(prev.latitude) - lat) < 1e-9 && Math.abs(Number(prev.longitude) - lng) < 1e-9) return

    if (!this.checkInside(lat, lng, true)) {
      /*
       * ★ M-03 边角：自动定位 / 上一次拖动得到的非明确选点（_manualPick=false）拖到校外时，
       *   清掉旧 picked、marker 与旧 nearText —— 否则地图中心在校外，卡片与「确认选择」仍会提交旧点（虽在校内但容易误导）。
       *   用户明确选点（地图点击 / 常用地点 / 选点页 / 我的位置 / 回显）_manualPick=true，在上方已早退，不受影响。
       */
      if (!this._manualPick && (this.data.picked || (this.data.markers || []).length || this.data.nearText)) {
        this.setData({ picked: null, markers: [], nearText: '' })
      }
      return
    }
    const near = campus.nearest(lat, lng)
    const close = near && near.distance <= 300
    this.showPoint(
      lat, lng,
      close ? near.spot.locationName : '地图选点',
      close ? `${near.spot.address}（约 ${near.distance} 米）` : '',
      near ? `最近：${near.spot.name} 约 ${near.distance} 米` : '',
      false   // 拖动出来的点：再次拖动仍可改选
    )
  },

  /* ================================================================
   * 微信地图选点
   * ================================================================ */
  async onChooseInMap() {
    try {
      const res = await util.chooseLocation()
      if (!res) return    // 用户取消
      // ★ 微信地图选点也可能选到校外，同样要拦
      if (!this.checkInside(Number(res.latitude), Number(res.longitude))) return
      this.setData({
        latitude: res.latitude,
        longitude: res.longitude,
        picked: {
          name: res.name || '未命名地点',
          address: res.address || '',
          latitude: res.latitude,
          longitude: res.longitude
        },
        markers: [{
          id: 1,
          latitude: res.latitude,
          longitude: res.longitude,
          width: 32,
          height: 32,
          callout: {
            content: res.name || '已选地点',
            color: '#1A1D1F',
            fontSize: 12,
            borderRadius: 8,
            borderWidth: 0,
            bgColor: '#FFFFFF',
            padding: 6,
            display: 'ALWAYS',
            textAlign: 'center'
          }
        }]
      })
      this._manualPick = true
    } catch (e) {
      util.toast('选点失败，请检查位置权限')
    }
  },

  /** 回到我的位置 */
  async onBackToMe() {
    await this.locate(true, true)
  },

  /** 去设置页开启位置权限 */
  onOpenSetting() {
    wx.openSetting({
      success: res => {
        const ok = !!(res && res.authSetting && res.authSetting['scope.userLocation'])
        if (ok) this.locate(true, true)
        else util.toast('仍未开启位置权限')
      },
      fail: () => util.toast('打开设置失败')
    })
  },

  /* ================================================================
   * 确认选择
   * ================================================================ */
  onConfirm() {
    // ★ M1：确认锁 —— 连点两次会注册两个 400ms 延时返回，第一次回发布页、第二次把发布页也退掉
    if (this._confirming) return
    const p = this.data.picked
    if (!p || !p.latitude || !p.longitude) {
      return util.toast('请先在地图上选择地点')
    }
    // ★ 最后一道客户端关卡（云端 skill.create 还会再校验一次）
    if (!this.checkInside(Number(p.latitude), Number(p.longitude))) return
    this._confirming = true
    const payload = {
      name: p.name || '',
      address: p.address || '',
      latitude: p.latitude,
      longitude: p.longitude
    }
    /*
     * ★ B10 残留：单页栈（深链直达）没有发布页会来消费本地缓存 —— 若仍写 pickedLocation，
     *   下次正常进入发布页 onShow 会把这次历史选点自动填上。单页栈不写缓存，并在卸载时兜底清掉。
     */
    const standalone = getCurrentPages().length <= 1
    this._standalone = standalone

    // 方式一：事件通道回传（发布页优先使用）
    if (this._channel && typeof this._channel.emit === 'function') {
      try {
        this._channel.emit('pickedLocation', payload)
      } catch (e) { /* 通道不可用时忽略 */ }
    }

    // 方式二：本地存储兜底
    if (!standalone) {
      try {
        wx.setStorageSync('pickedLocation', payload)
      } catch (e) { /* 存储失败不影响返回 */ }
    }

    util.toastOk('地点已选择')
    // ★ M1/M2：定时器挂到页面实例，onUnload 时清理，避免用户提前返回后又被多退一层
    this._navTimer = setTimeout(() => {
      this._navTimer = null
      /*
       * ★ B10：单页栈（深链直达选点页）时 navigateBack 必失败，以前没有兜底：
       *   _confirming 永远为 true、取消也无反应，整页卡住。
       *   改走 backOrHome（有上一页→返回；单页栈→回首页）；若仍失败则释放确认锁。
       */
      util.backOrHome()
      this._releaseTimer = setTimeout(() => {
        this._releaseTimer = null
        if (getCurrentPages().pop() === this) this._confirming = false
      }, 350)
    }, 400)
  },

  onUnload() {
    if (this._navTimer) {
      clearTimeout(this._navTimer)
      this._navTimer = null
    }
    if (this._releaseTimer) {
      clearTimeout(this._releaseTimer)
      this._releaseTimer = null
    }
    // ★ B10 残留：单页栈确认产生的缓存（若历史遗留）一并清掉，避免污染下一次发布页
    if (this._standalone) {
      try { wx.removeStorageSync('pickedLocation') } catch (e) { /* ignore */ }
    }
  },

  /** 复制当前选中点的经纬度（方便把腾讯地图的真实坐标抄下来） */
  onCopyCoord() {
    const p = this.data.picked
    if (!p || !p.latitude) return
    const text = `${p.name || '未命名'}  ${Number(p.longitude).toFixed(6)},${Number(p.latitude).toFixed(6)}`
    wx.setClipboardData({
      data: text,
      success: () => util.toastOk('已复制经纬度'),
      fail: () => util.toast('复制失败')
    })
  },

  /** 取消 */
  onCancel() {
    // ★ B10：单页栈取消也要能退出（回首页），并释放确认锁
    this._confirming = false
    util.backOrHome()
  }
})
