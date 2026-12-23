/**
 * 校园时间银行 · 订单域云函数（★ 时间币事务核心）
 * ==================================================================
 * 【时间币为什么要冻结】时间币是平台唯一的「货币」，下单时若直接打给服务方，一旦对方拒单、
 * 爽约或超时未接单，钱已经在别人账上，平台没有任何强制手段追回。所以下单只把款项从可用余额
 * coins 划入冻结额 frozenCoins（钱仍属买家、只是被锁住不能再花），确认完成才真正结算给服务方，
 * 取消 / 拒单 / 超时一律解冻原路退回。任何时刻平台时间币总量恒等于 Σ(coins + frozenCoins)，账实对得上。
 * 【confirm 为什么要用事务】结算是「一笔记账、多处改写」：买家减冻结、卖家加余额、订单置完成、
 * 双方统计同时更新，必须同生共死，否则会出现「钱扣了订单没完成」这类无法靠对账修复的脏账。
 * 事务内统一「先 get 读出 → 在 JS 里算绝对值 → update 写绝对值」，不用 _.inc() 等更新指令，
 * 避免事务内更新指令语义不确定而算错余额。
 * 【并发下单如何避免超卖】余额校验与扣减在同一事务、同一份快照内完成：两个请求同时下单时，
 * 后提交的事务检测到写冲突会自动重试，重试后读到的是对方已扣减的新余额，不足即抛 409 回滚 ——
 * 「够不够」和「扣没扣」是一个原子判断，不会出现两边都读到 10 枚、各扣 6 枚的超卖。
 * ==================================================================
 */
const {
  db, _, C,
  wrap, bizError, assert,
  now, hoursLater, genOrderNo, parsePage, paginateQuery,
  getOpenId, getUser, requireUser, getConfig,
  creditLevelOf, orderLimitOf, changeCredit, addWalletLog, addNotice, sendSubscribe,
  partySnapshot, canOrderSkill,
  isAdminUser, checkText, SEC_SCENE,
  orderCreditFactor, scaleCredit, isSuspiciouslyFast, cleanText
} = require('./shared')

/* ============================ 本地常量 ============================ */
/** 进行中（占用买家「同时进行订单数」额度）的状态 */
const ACTIVE_STATUS = ['waiting', 'ongoing', 'confirming']
/** 可取消的状态 */
const CANCELABLE_STATUS = ['waiting', 'ongoing']

/**
 * 信用等级的「可同时进行订单数」不再在本文件定义：
 * 唯一权威定义在共享层 CREDIT_LEVELS.limit（ARCHITECTURE §6.2），通过 orderLimitOf() 取。
 */
const LEVEL_TEXT = {
  excellent: '极佳', good: '优秀', normal: '良好', weak: '一般', limited: '受限'
}

/** 订阅消息模板 ID：留空或 config 未配置时 sendSubscribe 内部会跳过，不阻断主流程 */
const SUB_TEMPLATES = {
  ORDER_CREATE: '',
  ORDER_ACCEPT: '',
  ORDER_FINISH: '',
  ORDER_CONFIRM: ''
}

/* ============================ 本地工具 ============================ */
function levelTextOf(score) {
  return LEVEL_TEXT[creditLevelOf(score)] || '良好'
}

/**
 * 把前端期望时间 'YYYY-MM-DD HH:mm' 按北京时间（UTC+8）转成毫秒时间戳（B57）。
 * 不是该格式的自由文本（如历史调用里的「周六 15:00」）返回 null → 不做未来校验，保持兼容。
 */
function beijingTimeMs(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})$/.exec(String(s == null ? '' : s).trim())
  if (!m) return null
  const ms = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]) - 8, Number(m[5]))
  return isNaN(ms) ? null : ms
}

/** 订单补上「对我而言的角色」，与 utils/mock.js 的 withRole 保持一致 */
function withRole(o, openid) {
  const order = Object.assign({}, o)
  if (o.buyerId === openid) order.role = 'buyer'
  else if (o.sellerId === openid) order.role = 'seller'
  else order.role = 'admin'                       // 管理员旁观，非参与方
  order.roleText = order.role === 'buyer' ? '我买到的' : (order.role === 'seller' ? '我接的单' : '订单详情')
  order.counterpart = order.role === 'buyer' ? (o.sellerInfo || {}) : (o.buyerInfo || {})
  order.counterpartId = order.role === 'buyer' ? o.sellerId : o.buyerId
  return order
}

/** 按 _id 或 orderNo 找订单 */
async function findOrder(key) {
  assert(key, '缺少订单参数 orderId')
  const res = await db.collection(C.ORDERS)
    .where(_.or([{ _id: key }, { orderNo: key }]))
    .limit(1)
    .get()
  return (res.data && res.data[0]) || null
}

/** 事务外的补偿写入：失败只记日志，绝不让「已经成功的订单」变成客户端眼中的失败 */
async function bestEffort(label, fn) {
  try {
    return await fn()
  } catch (e) {
    console.error(`[order] 事务外补写失败（${label}）：`, (e && e.message) || e)
    return null
  }
}

function tplId(config, key) {
  const fromConfig = (config && config.subscribeTemplates && config.subscribeTemplates[key]) || ''
  return fromConfig || SUB_TEMPLATES[key] || ''
}

/**
 * 订阅消息数据（字段名需与公众平台所选模板一致，换模板时同步改这里）
 * 模板 ID 未配置时 sendSubscribe 会直接跳过，因此这里不会影响主流程。
 */
function subPayload(order, statusText) {
  return {
    thing1: { value: String((order.skillSnapshot && order.skillSnapshot.title) || '校园技能服务').slice(0, 20) },
    thing2: { value: String(statusText || '订单状态更新').slice(0, 20) },
    character_string3: { value: String(order.orderNo || '') },
    amount4: { value: String(order.amount || 0) }
  }
}

/** 给用户补发徽章（去重后整体回写 badges 数组） */
async function awardBadges(openid, ids) {
  const want = (ids || []).filter(Boolean)
  if (!want.length) return []
  const u = await getUser(openid)
  if (!u) return []
  const owned = (u.badges || []).slice()
  const add = want.filter(id => owned.indexOf(id) < 0)
  if (!add.length) return []
  await db.collection(C.USERS).doc(u._id).update({
    data: { badges: owned.concat(add), updateTime: now() }
  })
  console.log(`[order] 补发徽章 ${openid} → ${add.join(',')}`)
  return add
}

/** ★ B13：超时小时数必须是正数；0 / 负数 / 非数字回退默认值（与保存校验口径一致） */
function hoursOf(v, dft) {
  const n = Number(v)
  return isFinite(n) && n > 0 ? n : dft
}

/** 连续按时完成记录清零（接单后取消 / 爽约） */
async function resetStreak(openid) {
  const u = await getUser(openid)
  if (!u) return
  const stats = Object.assign({}, u.stats || {})
  if (!stats.ontimeStreak) return
  stats.ontimeStreak = 0
  await db.collection(C.USERS).doc(u._id).update({ data: { stats, updateTime: now() } })
}

/* ==================================================================
 * 核心：关闭订单并解冻退回买家时间币（reject / cancel / 超时共用）
 * 金额变动一律走事务 + 绝对值写，避免「订单关了钱没退」。
 * ================================================================== */
async function closeAndRefund(order, by, status, reason, remark, operator) {
  const buyerDoc = await getUser(order.buyerId)
  assert(buyerDoc, '买家不存在', 404)
  const t = now()

  const r = await db.runTransaction(async tx => {
    const oRes = await tx.collection(C.ORDERS).doc(order._id).get()
    const o = oRes.data
    assert(o, '订单不存在', 404)
    assert(CANCELABLE_STATUS.indexOf(o.status) > -1, '当前状态不能取消或关闭', 409)

    const bRes = await tx.collection(C.USERS).doc(buyerDoc._id).get()
    const b = bRes.data
    assert(b, '买家不存在', 404)

    const amount = Math.round(Number(o.amount) || 0)
    // 绝对值写法：解冻 = 可用余额加回、冻结额减掉
    const coins = (b.coins || 0) + amount
    const frozenCoins = Math.max(0, (b.frozenCoins || 0) - amount)

    await tx.collection(C.USERS).doc(buyerDoc._id).update({
      data: { coins, frozenCoins, updateTime: t }
    })
    await tx.collection(C.ORDERS).doc(o._id).update({
      data: {
        status,
        cancelBy: by,
        cancelReason: reason,
        cancelTime: t,
        timeline: (o.timeline || []).concat([{ status, time: t, remark, operator }])
      }
    })
    return { order: o, amount, coins, frozenCoins }
  })

  // —— 事务外补写 ——
  await bestEffort('close.walletLog', () => addWalletLog({
    openid: order.buyerId,
    type: 'unfreeze',
    amount: r.amount,
    balance: r.coins,
    frozen: r.frozenCoins,
    orderId: order._id,
    orderNo: order.orderNo,
    remark: '订单取消，时间币退回'
  }))
  return r
}

/* ==================================================================
 * action: create —— 下单 / 接求助（冻结买家时间币）
 * ------------------------------------------------------------------
 * 两种技能类型的方向不同：
 *   · offer（我能提供）：作者是服务者（卖家），点「立即预约」的人是买家 → 冻结点击者；
 *   · need （我要求助）：作者是求助者（买家，出时间币），点「我能帮忙」的人是服务者 →
 *     冻结求助帖作者，订单直接进入 ongoing（帮忙者已经确认接单）。
 * 两种都只冻结买家时间币，等服务完成并由买家确认后才结算给服务者。
 * ================================================================== */

/**
 * 求助类（need）订单的前置校验
 * 不能复用 canOrderSkill：它会以「买家 == 技能作者」为由拒绝求助帖作者自己。
 */
function canFulfillNeed(skill, helper, buyer, config) {
  if (!skill) throw bizError(404, '求助不存在或已被删除')
  if (skill.status !== 1) throw bizError(409, '该求助已下架，暂时无法接单')
  if (skill.authorId === helper._openid) throw bizError(409, '不能接自己发布的求助')
  if (helper.authStatus !== 2) throw bizError(403, '请先完成校园认证')
  if (!buyer) throw bizError(404, '求助发布者不存在')
  if (Number(buyer.status) === 0) throw bizError(409, '求助发布者账号已被封禁，暂时无法接单')
  if (buyer.authStatus !== 2) throw bizError(403, '求助发布者尚未完成校园认证，暂不能接单')
  const minCredit = Number.isFinite(config && config.minCreditToOrder) ? config.minCreditToOrder : 60
  if ((buyer.creditScore || 0) < minCredit) {
    throw bizError(403, `求助发布者信用分低于 ${minCredit}，暂不能接单`)
  }
  const price = Math.round(Number(skill.price) || 0)
  if ((buyer.coins || 0) < price) {
    throw bizError(409, `求助发布者时间币不足，还差 ${price - (buyer.coins || 0)} 枚，暂不能接单`)
  }
  return true
}

async function actionCreate(event, openid) {
  const skillId = event.skillId || event.id
  assert(skillId, '缺少技能参数 skillId')

  const config = await getConfig()
  const caller = await requireUser(openid)

  // ① 事务外快路径预检：只为尽早抛出友好错误，真正的判定仍在事务内
  let skill = null
  try {
    const res = await db.collection(C.SKILLS).doc(skillId).get()
    skill = res.data || null
  } catch (e) {
    skill = null
  }
  const isNeed = !!(skill && skill.type === 'need')
  // offer：caller=买家，作者=服务者；need：作者=买家（出币），caller=服务者（帮忙/收款）
  let buyer = caller
  let seller = null
  if (isNeed) buyer = await getUser(skill.authorId)

  /*
   * 下单幂等：同一买家复用同一 clientToken 时直接返回原订单，不重复冻结/计数/通知/写流水。
   * 必须放在余额/信用分/同时进行订单数校验之前 —— 重试时首单已扣款占额度，再走校验会误判为余额不足/超限。
   */
  const clientToken = String(event.clientToken || '').trim().slice(0, 80)
  if (clientToken && buyer) {
    try {
      const dup = await db.collection(C.ORDERS)
        .where({ buyerId: buyer._openid, clientToken })
        .limit(1)
        .get()
      const existed = (dup.data || [])[0]
      if (existed) {
        return { orderId: existed._id, orderNo: existed.orderNo, duplicate: true }
      }
    } catch (e) {
      // 幂等查询失败不阻断正常下单；前端仍有提交锁兜底
      console.warn('[order.create] clientToken 幂等查询失败，继续正常下单：', (e && e.message) || e)
    }
  }

  if (isNeed) {
    seller = caller
    canFulfillNeed(skill, caller, buyer, config)
  } else {
    canOrderSkill(skill, caller, config)
    seller = await getUser(skill.authorId)
    // 封禁用户的作品不可下单（B07）
    if (seller && Number(seller.status) === 0) throw bizError(409, '发布者账号已被封禁，暂时无法下单')
  }

  // ② 同时进行中订单数上限（ARCHITECTURE §6.2 信用等级权益）—— 限制的是出币的买家
  const limit = orderLimitOf(buyer.creditScore)
  const activeRes = await db.collection(C.ORDERS)
    .where({ buyerId: buyer._openid, status: _.in(ACTIVE_STATUS) })
    .count()
  const active = activeRes.total || 0
  if (active >= limit) {
    if (isNeed) {
      throw bizError(409, `求助发布者当前的信用等级「${levelTextOf(buyer.creditScore)}」最多同时进行 ${limit} 单，现有 ${active} 单还没结束，暂时不能接单`)
    }
    throw bizError(409, `你当前的信用等级「${levelTextOf(buyer.creditScore)}」最多同时进行 ${limit} 单，现有 ${active} 单还没结束，先处理完再来下单吧～`)
  }

  const orderNo = genOrderNo()
  const createTime = now()
  const expireTime = hoursLater(hoursOf(config.orderExpireHours, 24))
  const remark = cleanText(event.remark == null ? '' : event.remark).trim().slice(0, 200)
  const expectTime = cleanText(event.expectTime == null ? '' : event.expectTime).trim().slice(0, 50)
  const contact = cleanText(event.contact == null ? '' : event.contact).trim().slice(0, 50)

  // ★ B57：标准格式的期望时间不能早于当前（允许 1 分钟时钟误差）；自由文本不拦
  const expectMs = beijingTimeMs(expectTime)
  if (expectMs !== null && expectMs < Date.now() - 60000) {
    throw bizError(400, '期望时间不能早于当前时间，请重新选择')
  }

  // ★ 内容安全：留言会被对方看到（空内容 checkText 会直接跳过，不白调接口）
  await checkText(remark, { scene: SEC_SCENE.COMMENT, openid: caller._openid, label: '留言' })
  const sellerInfo = seller
    ? partySnapshot(seller)
    : partySnapshot({
      nickName: (skill.authorInfo && skill.authorInfo.nickName) || '匿名同学',
      avatarUrl: (skill.authorInfo && skill.authorInfo.avatarUrl) || '',
      creditScore: (skill.authorInfo && skill.authorInfo.creditScore) || 100
    })

  const r = await db.runTransaction(async tx => {
    // 事务内重读技能与买家：价格、上架状态、余额都以同一份快照为准
    const sRes = await tx.collection(C.SKILLS).doc(skillId).get()
    const txSkill = sRes.data
    assert(txSkill, '技能不存在或已被删除', 404)
    const txIsNeed = txSkill.type === 'need'
    // offer：买家是调用者；need：买家是求助帖作者（出币人）
    const bRes = await tx.collection(C.USERS).doc(txIsNeed ? buyer._id : caller._id).get()
    const txBuyer = bRes.data
    assert(txBuyer, '用户不存在，请重新登录', 401)
    if (txIsNeed) {
      canFulfillNeed(txSkill, caller, txBuyer, config)
    } else {
      canOrderSkill(txSkill, txBuyer, config)   // 上架中 / 不能买自己的 / 已认证 / 信用分 / 余额
      if (Number(txBuyer.status) === 0) throw bizError(409, '账号已被封禁，暂时无法下单')
    }

    const amount = Math.round(Number(txSkill.price) || 0)
    assert(amount >= 1, '技能时间币价格异常，暂时无法下单')

    // ★ 绝对值写法：先算出结果再写，不用 _.inc()
    const coins = (txBuyer.coins || 0) - amount
    const frozenCoins = (txBuyer.frozenCoins || 0) + amount
    const orderCount = (txSkill.orderCount || 0) + 1

    await tx.collection(C.USERS).doc(txBuyer._id).update({
      data: { coins, frozenCoins, updateTime: createTime }
    })

    const addRes = await tx.collection(C.ORDERS).add({
      data: {
        _openid: txBuyer._openid,               // 买家即订单的记账主体
        orderNo,
        clientToken,                            // B43 幂等键（旧客户端不传则为 ''）
        skillId,
        skillSnapshot: {                        // §3.4 严格快照
          title: txSkill.title || '',
          price: amount,
          duration: txSkill.duration || 60,
          categoryName: txSkill.categoryName || '其他',
          images: txSkill.images || [],
          type: txSkill.type || 'offer'
        },
        buyerId: txBuyer._openid,
        buyerInfo: partySnapshot(txBuyer),
        sellerId: txIsNeed ? caller._openid : txSkill.authorId,
        sellerInfo: txIsNeed ? partySnapshot(caller) : sellerInfo,
        amount,
        // 求助：点「我能帮忙」即视为帮忙者已接单，直接进入 ongoing；
        // 提供：保持 waiting，等作者（服务者）确认接单。
        status: txIsNeed ? 'ongoing' : 'waiting',
        remark,
        expectTime,
        contact,
        timeline: [txIsNeed
          ? { status: 'ongoing', time: createTime, remark: '帮忙者已接单，求助者时间币已冻结', operator: caller._openid }
          : { status: 'waiting', time: createTime, remark: '买家下单，时间币已冻结', operator: caller._openid }
        ],
        cancelBy: '',
        cancelReason: '',
        isRatedBuyer: false,
        isRatedSeller: false,
        buyerScore: 0,
        sellerScore: 0,
        createTime,
        acceptTime: txIsNeed ? createTime : null,
        finishTime: null,
        confirmTime: null,
        cancelTime: null,
        expireTime: txIsNeed ? null : expireTime
      }
    })

    await tx.collection(C.SKILLS).doc(skillId).update({
      data: { orderCount, updateTime: createTime }
    })

    return {
      orderId: addRes._id,
      orderNo,
      amount,
      coins,
      frozenCoins,
      title: txSkill.title || '校园技能服务',
      sellerId: txIsNeed ? caller._openid : txSkill.authorId,
      buyerId: txBuyer._openid,
      isNeed: txIsNeed
    }
  })

  // —— 事务外补写（失败不阻断，订单已成立）——
  await bestEffort('create.walletLog', () => addWalletLog({
    openid: r.buyerId,
    type: 'freeze',
    amount: -r.amount,
    balance: r.coins,
    frozen: r.frozenCoins,
    orderId: r.orderId,
    orderNo: r.orderNo,
    remark: `${r.isNeed ? '求助冻结' : '下单冻结'}：${r.title}`
  }))
  if (isNeed) {
    // 求助：帮忙者（caller）主动接单，通知求助帖作者（买家）
    await bestEffort('create.notice', () => addNotice({
      openid: r.buyerId,
      type: 'order',
      title: '有人愿意帮忙',
      content: `${caller.nickName || '一位同学'} 愿意帮你「${r.title}」，快去聊聊具体时间吧。`,
      orderId: r.orderId
    }))
  } else {
    await bestEffort('create.notice', () => addNotice({
      openid: r.sellerId,
      type: 'order',
      title: '收到新订单',
      content: `${caller.nickName || '有同学'} 想要你的「${r.title}」，快去看看吧。`,
      orderId: r.orderId
    }))
    const orderLite = { orderNo: r.orderNo, amount: r.amount, skillSnapshot: { title: r.title } }
    await bestEffort('create.subscribe', () => sendSubscribe({
      openid: r.sellerId,
      templateId: tplId(config, 'ORDER_CREATE'),
      page: `pages/order/detail/detail?orderId=${r.orderId}`,
      data: subPayload(orderLite, '有新的订单待接单')
    }))
  }

  return { orderId: r.orderId, orderNo: r.orderNo }
}

/* ==================================================================
 * action: accept —— 卖家接单（waiting → ongoing）
 * ================================================================== */
async function actionAccept(event, openid) {
  const me = await requireUser(openid)
  const order = await findOrder(event.orderId)
  assert(order, '订单不存在', 404)
  if (order.sellerId !== openid && !isAdminUser(me)) throw bizError(403, '只有服务者可以接单')

  const config = await getConfig()
  const t = now()
  // 条件更新 = 原子抢占：并发的两个接单请求只有一个能改到 waiting 的文档
  const res = await db.collection(C.ORDERS)
    .where({ _id: order._id, status: 'waiting' })
    .update({
      data: {
        status: 'ongoing',
        acceptTime: t,
        timeline: _.push([{
          status: 'ongoing',
          time: t,
          remark: '服务者已接单',
          operator: openid
        }])
      }
    })
  if (!res.stats || res.stats.updated !== 1) throw bizError(409, '该订单已被处理')

  const title = (order.skillSnapshot && order.skillSnapshot.title) || '校园技能服务'
  const sellerName = (order.sellerInfo && order.sellerInfo.nickName) || '服务者'
  await bestEffort('accept.notice', () => addNotice({
    openid: order.buyerId,
    type: 'order',
    title: '有人接单啦',
    content: `${sellerName} 已接下你的「${title}」，快去聊聊具体时间吧。`,
    orderId: order._id
  }))
  await bestEffort('accept.subscribe', () => sendSubscribe({
    openid: order.buyerId,
    templateId: tplId(config, 'ORDER_ACCEPT'),
    page: `pages/order/detail/detail?orderId=${order._id}`,
    data: subPayload(order, '服务者已接单')
  }))
  return { ok: true }
}

/* ==================================================================
 * action: reject —— 卖家拒单（waiting → closed，解冻退回买家）
 * ================================================================== */
async function actionReject(event, openid) {
  const me = await requireUser(openid)
  const order = await findOrder(event.orderId)
  assert(order, '订单不存在', 404)
  if (order.sellerId !== openid && !isAdminUser(me)) throw bizError(403, '只有服务者可以拒单')
  assert(order.status === 'waiting', '该订单已被处理', 409)

  const reason = String(event.reason || '').trim() || '服务者暂时无法接单'
  const title = (order.skillSnapshot && order.skillSnapshot.title) || '校园技能服务'
  const r = await closeAndRefund(order, 'seller', 'closed', reason, `服务者拒绝接单：${reason}`, openid)

  await bestEffort('reject.notice', () => addNotice({
    openid: order.buyerId,
    type: 'order',
    title: '订单被拒绝',
    content: `「${title}」服务者未能接单：${reason}。${r.amount} 枚时间币已退回你的账户。`,
    orderId: order._id
  }))
  return { ok: true }
}

/* ==================================================================
 * action: cancel —— 买卖双方在 waiting / ongoing 取消（解冻退回）
 * ongoing 取消 = 已接单后取消 / 爽约，取消方扣 5 分信用分
 * ================================================================== */
async function actionCancel(event, openid) {
  await requireUser(openid)
  const order = await findOrder(event.orderId)
  assert(order, '订单不存在', 404)
  const isBuyer = order.buyerId === openid
  const isSeller = order.sellerId === openid
  if (!isBuyer && !isSeller) throw bizError(403, '无权操作该订单')
  assert(CANCELABLE_STATUS.indexOf(order.status) > -1, '当前状态不能取消', 409)

  const by = isBuyer ? 'buyer' : 'seller'
  const wasOngoing = order.status === 'ongoing'
  const reason = String(event.reason || '').trim() || '用户取消'
  const byText = by === 'buyer' ? '买家' : '服务者'
  const title = (order.skillSnapshot && order.skillSnapshot.title) || '校园技能服务'

  const r = await closeAndRefund(order, by, 'canceled', reason, `${byText}取消：${reason}`, openid)

  const otherId = isBuyer ? order.sellerId : order.buyerId
  await bestEffort('cancel.notice', () => addNotice({
    openid: otherId,
    type: 'order',
    title: '订单已取消',
    content: `「${title}」已被${byText}取消（${reason}）。${r.amount} 枚时间币已退回买家。`,
    orderId: order._id
  }))

  // 已接单后取消 = 爽约：取消方扣 5 分信用分，连续按时完成记录清零
  if (wasOngoing) {
    await bestEffort('cancel.credit', () => changeCredit(
      openid, -5, 'cancel_after_accept', '接单后取消 / 爽约', order._id
    ))
    await bestEffort('cancel.streak', () => resetStreak(openid))
  }
  return { ok: true }
}

/* ==================================================================
 * action: finish —— 卖家标记服务完成（ongoing → confirming）
 * ================================================================== */
async function actionFinish(event, openid) {
  const me = await requireUser(openid)
  const order = await findOrder(event.orderId)
  assert(order, '订单不存在', 404)
  if (order.sellerId !== openid && !isAdminUser(me)) throw bizError(403, '只有服务者可以标记完成')

  const config = await getConfig()
  const t = now()
  const res = await db.collection(C.ORDERS)
    .where({ _id: order._id, status: 'ongoing' })
    .update({
      data: {
        status: 'confirming',
        finishTime: t,
        timeline: _.push([{
          status: 'confirming',
          time: t,
          remark: '服务者标记服务完成，等待买家确认',
          operator: openid
        }])
      }
    })
  if (!res.stats || res.stats.updated !== 1) throw bizError(409, '当前状态不能标记完成')

  const title = (order.skillSnapshot && order.skillSnapshot.title) || '校园技能服务'
  const sellerName = (order.sellerInfo && order.sellerInfo.nickName) || '服务者'
  await bestEffort('finish.notice', () => addNotice({
    openid: order.buyerId,
    type: 'order',
    title: '服务已完成，请确认',
    content: `${sellerName} 已标记「${title}」服务完成，确认后时间币将结算给 TA。`,
    orderId: order._id
  }))
  await bestEffort('finish.subscribe', () => sendSubscribe({
    openid: order.buyerId,
    templateId: tplId(config, 'ORDER_FINISH'),
    page: `pages/order/detail/detail?orderId=${order._id}`,
    data: subPayload(order, '服务已完成，待你确认')
  }))
  return { ok: true }
}

/* ==================================================================
 * ★★ 结算核心：confirming → finished，冻结额真正扣除并打给服务方
 *    买家手动 confirm 与「超时自动确认」共用本函数（auto = true）
 * ================================================================== */
async function settleOrder(orderId, opt) {
  const o = opt || {}
  const auto = !!o.auto

  const order0 = await findOrder(orderId)
  assert(order0, '订单不存在', 404)
  assert(order0.status === 'confirming', '当前状态不能确认', 409)
  if (!auto) assert(order0.buyerId === o.operator, '只有买家可以确认完成', 403)

  const config = await getConfig()
  const buyerDoc = await getUser(order0.buyerId)
  const sellerDoc = await getUser(order0.sellerId)
  assert(buyerDoc && sellerDoc, '订单参与方不存在', 404)

  const t = now()
  const actor = auto ? 'system' : order0.buyerId

  const r = await db.runTransaction(async tx => {
    const oRes = await tx.collection(C.ORDERS).doc(order0._id).get()
    const txOrder = oRes.data
    assert(txOrder, '订单不存在', 404)
    assert(txOrder.status === 'confirming', '当前状态不能确认', 409)

    const bRes = await tx.collection(C.USERS).doc(buyerDoc._id).get()
    const sRes = await tx.collection(C.USERS).doc(sellerDoc._id).get()
    const b = bRes.data
    const s = sRes.data
    assert(b && s, '订单参与方不存在', 404)

    const amount = Math.round(Number(txOrder.amount) || 0)

    // 买家：冻结额释放并真正扣除（下单时已从 coins 扣走，此处只减冻结）
    const bFrozen = Math.max(0, (b.frozenCoins || 0) - amount)
    const bSpent = (b.totalSpent || 0) + amount
    const bStats = Object.assign({}, b.stats || {})
    bStats.buyCount = (bStats.buyCount || 0) + 1

    // 卖家：到账 + 完成单数 + 连续按时完成
    const sCoins = (s.coins || 0) + amount
    const sEarned = (s.totalEarned || 0) + amount
    const sStats = Object.assign({}, s.stats || {})
    sStats.serveCount = (sStats.serveCount || 0) + 1
    const broken = !!txOrder.cancelTime || !!txOrder.cancelBy   // 这单被取消过 → streak 归零
    sStats.ontimeStreak = broken ? 0 : (sStats.ontimeStreak || 0) + 1

    // ★ 全部写绝对值，不使用 _.inc()
    await tx.collection(C.USERS).doc(buyerDoc._id).update({
      data: { frozenCoins: bFrozen, totalSpent: bSpent, stats: bStats, updateTime: t }
    })
    await tx.collection(C.USERS).doc(sellerDoc._id).update({
      data: { coins: sCoins, totalEarned: sEarned, stats: sStats, updateTime: t }
    })
    await tx.collection(C.ORDERS).doc(txOrder._id).update({
      data: {
        status: 'finished',
        confirmTime: t,
        timeline: (txOrder.timeline || []).concat([{
          status: 'finished',
          time: t,
          remark: auto ? '买家超时未确认，系统自动结算给服务者' : '买家确认完成，时间币已结算',
          operator: actor
        }])
      }
    })

    return {
      order: txOrder,
      amount,
      buyerBalance: b.coins || 0,
      buyerFrozen: bFrozen,
      buyerCreditBefore: b.creditScore === undefined ? 100 : b.creditScore,
      sellerBalance: sCoins,
      sellerFrozen: Math.max(0, s.frozenCoins || 0),
      sellerCreditBefore: s.creditScore === undefined ? 100 : s.creditScore,
      sellerStats: sStats,
      buyerStats: bStats
    }
  })

  const title = (r.order.skillSnapshot && r.order.skillSnapshot.title) || '校园技能服务'

  // —— 事务外补写 ①：买卖双方各一条时间币流水 ——
  await bestEffort('settle.expenseLog', () => addWalletLog({
    openid: r.order.buyerId,
    type: 'expense',
    amount: -r.amount,
    balance: r.buyerBalance,
    frozen: r.buyerFrozen,
    orderId: r.order._id,
    orderNo: r.order.orderNo,
    remark: `完成结算：${title}`
  }))
  await bestEffort('settle.incomeLog', () => addWalletLog({
    openid: r.order.sellerId,
    type: 'income',
    amount: r.amount,
    balance: r.sellerBalance,
    frozen: r.sellerFrozen,
    orderId: r.order._id,
    orderNo: r.order.orderNo,
    remark: `服务收入：${title}`
  }))

  /*
   * —— 事务外补写 ②：双方 +2 信用分（订单顺利完成）——
   *
   * ★ 防刷单：按「滚动 24 小时内已完成单数」递减收益。
   *   真实用户一天碰不到上限；刷子刷再多也只有这么多。
   *   时间币**不受影响**，照常结算（见 _shared 里的说明）。
   */
  /*
   * ★ 防刷单 ②：可疑快单 —— 判据见 _shared 的 isSuspiciouslyFast。
   *   命中则**双方都不给信用分**（币照常结算），并给订单打标记便于人工复查。
   */
  const fast = isSuspiciouslyFast(r.order, (r.order.skillSnapshot || {}).duration)

  // 给订单打标记：将来管理端可以直接查「可疑快单」，不用全表扫
  if (fast.fast) {
    await bestEffort('settle.markSuspect', () => db.collection(C.ORDERS).doc(r.order._id).update({
      data: { suspectFast: true, suspectMinutes: fast.minutes, suspectTime: now() }
    }))
  }

  const bFactor = await orderCreditFactor(r.order.buyerId)
  const sFactor = await orderCreditFactor(r.order.sellerId)
  const bGain = fast.fast ? 0 : scaleCredit(2, bFactor.factor)
  const sGain = fast.fast ? 0 : scaleCredit(2, sFactor.factor)

  let buyerCredit = Math.min(150, r.buyerCreditBefore + bGain)
  let sellerCredit = Math.min(150, r.sellerCreditBefore + sGain)

  if (bGain > 0) {
    const bc = await bestEffort('settle.buyerCredit', () => changeCredit(
      r.order.buyerId, bGain, 'order_finish', '订单顺利完成', r.order._id
    ))
    if (typeof bc === 'number') buyerCredit = bc
  } else {
    await bestEffort('settle.buyerCreditCapped', () => addNoCreditLog(
      r.order.buyerId, fast, bFactor.done
    ))
  }

  if (sGain > 0) {
    const sc = await bestEffort('settle.sellerCredit', () => changeCredit(
      r.order.sellerId, sGain, 'order_finish', '订单顺利完成', r.order._id
    ))
    if (typeof sc === 'number') sellerCredit = sc
  } else {
    await bestEffort('settle.sellerCreditCapped', () => addNoCreditLog(
      r.order.sellerId, fast, sFactor.done
    ))
  }

  // —— 事务外补写 ③：连续 5 单按时完成奖励（同样受日上限约束）——
  const streak = (r.sellerStats && r.sellerStats.ontimeStreak) || 0
  if (streak > 0 && streak % 5 === 0) {
    const gain = fast.fast ? 0 : scaleCredit(3, sFactor.factor)
    // 里程碑奖励也走同一档位 —— 否则刷子可以靠「每 5 单 +3」持续拿分
    if (gain > 0) {
      await bestEffort('settle.streakBonus', () => changeCredit(
        r.order.sellerId, gain, 'ontime_streak', '连续 5 单按时完成', r.order._id
      ))
    }
  }

  // —— 事务外补写 ④：徽章补发（去重写入卖家 badges 数组）——
  const sellerBadges = []
  const stats = r.sellerStats || {}
  if ((stats.serveCount || 0) + (stats.buyCount || 0) >= 1) sellerBadges.push('newbie')
  if ((stats.serveCount || 0) >= 10) sellerBadges.push('warm')
  if (streak >= 5) sellerBadges.push('ontime')
  if (sellerCredit >= 120) sellerBadges.push('trust')
  if ((stats.avgRating || 0) >= 4.5) {
    const cat = (r.order.skillSnapshot && r.order.skillSnapshot.categoryName) || ''
    if (cat) {
      const cnt = await bestEffort('settle.expertCount', () => db.collection(C.ORDERS)
        .where({ sellerId: r.order.sellerId, status: 'finished', 'skillSnapshot.categoryName': cat })
        .count())
      if (cnt && (cnt.total || 0) >= 5) sellerBadges.push('expert')
    }
  }
  await bestEffort('settle.badges', () => awardBadges(r.order.sellerId, sellerBadges))

  const buyerBadges = []
  if ((r.buyerStats.buyCount || 0) >= 1) buyerBadges.push('newbie')
  if (buyerCredit >= 120) buyerBadges.push('trust')
  await bestEffort('settle.buyerBadges', () => awardBadges(r.order.buyerId, buyerBadges))

  // —— 事务外补写 ⑤：通知 + 订阅消息 ——
  await bestEffort('settle.notice', () => addNotice({
    openid: r.order.sellerId,
    type: 'order',
    title: '时间币已到账',
    content: `「${title}」已完成，${r.amount} 枚时间币已到账。记得和对方互评哦～`,
    orderId: r.order._id
  }))
  await bestEffort('settle.subscribe', () => sendSubscribe({
    openid: r.order.sellerId,
    templateId: tplId(config, 'ORDER_CONFIRM'),
    page: `pages/order/detail/detail?orderId=${r.order._id}`,
    data: subPayload(r.order, '时间币已到账')
  }))

  return { ok: true }
}

/* ==================================================================
 * action: confirm —— ★ 买家确认完成（结算）
 * ================================================================== */
async function actionConfirm(event, openid) {
  await requireUser(openid)
  assert(event.orderId, '缺少订单参数 orderId')
  const order = await findOrder(event.orderId)
  assert(order, '订单不存在', 404)
  assert(order.buyerId === openid, '只有买家可以确认完成', 403)
  return settleOrder(order._id, { operator: openid })
}

/* ==================================================================
 * 超时兜底处理（两种触发方式共用本函数）
 *   ① waiting 且 expireTime < now        → 系统自动关闭并解冻退回买家
 *   ② confirming 且 finishTime + confirmExpireHours < now → 系统自动结算给服务者
 *
 * 【为什么是「定时触发器 + 惰性检查」双保险】
 * 云开发的定时触发器最小粒度是分钟级，且不保证精确准点（高峰期会有延迟、函数也可能因
 * 发布/冷启动错过一次触发）；如果只靠定时任务，用户完全可能在这段空窗里看到一条早已过期
 * 却还显示「待接单」的订单。反过来，如果只靠惰性检查（用户请求顺带处理），没人访问的订单
 * 就永远躺在那里，买家的时间币会被无限期冻结。两者互补：定时任务兜住「没人访问」的订单，
 * 惰性检查兜住「定时任务没跑/跑晚了」的窗口 —— 任一条路径都能让钱和状态最终一致。
 * 两条路径都调用同一组内部函数（closeAndRefund / settleOrder），且内部都有状态断言，
 * 因此重复执行是幂等的（第二次会因状态不符直接跳过），不会重复退款或重复结算。
 * ================================================================== */
async function handleTimeouts(opt) {
  const o = opt || {}
  const batch = Math.max(1, Number(o.batch) || 20)   // 单批上限，防止云函数超时
  const config = await getConfig()
  // ★ B13：配置保存时已禁止 0/非正整数；历史遗留的 0 在这里也按默认值兜底
  const expireHours = hoursOf(config.orderExpireHours, 24)
  const confirmHours = hoursOf(config.confirmExpireHours, 72)
  const t = now()
  let closed = 0
  let settled = 0

  // ① 待接单超时 → 系统自动关闭并解冻退回
  try {
    const res = await db.collection(C.ORDERS)
      .where({ status: 'waiting', expireTime: _.lt(t) })
      .limit(batch)
      .get()
    for (const od of (res.data || [])) {
      try {
        const title = (od.skillSnapshot && od.skillSnapshot.title) || '校园技能服务'
        const r = await closeAndRefund(
          od, 'system', 'closed', '超时未接单，系统自动取消',
          `超过 ${expireHours} 小时无人接单，系统自动关闭并退回时间币`, 'system'
        )
        closed += 1
        await bestEffort('timeout.notice', () => addNotice({
          openid: od.buyerId,
          type: 'order',
          title: '订单超时已关闭',
          content: `「${title}」超过 ${expireHours} 小时无人接单，已自动关闭，${r.amount} 枚时间币已退回。`,
          orderId: od._id
        }))
      } catch (e) {
        console.error('[order] 自动关闭订单失败：', od._id, (e && e.message) || e)
      }
    }
  } catch (e) {
    console.error('[order] 扫描超时待接单失败：', (e && e.message) || e)
  }

  // ② 待确认超时 → 系统自动结算给服务者
  try {
    const threshold = new Date(Date.now() - confirmHours * 3600000)
    const res = await db.collection(C.ORDERS)
      .where({ status: 'confirming', finishTime: _.lt(threshold) })
      .limit(batch)
      .get()
    for (const od of (res.data || [])) {
      try {
        await settleOrder(od._id, { auto: true, operator: 'system' })
        settled += 1
      } catch (e) {
        console.error('[order] 自动确认订单失败：', od._id, (e && e.message) || e)
      }
    }
  } catch (e) {
    console.error('[order] 扫描超时待确认失败：', (e && e.message) || e)
  }

  return { closed, settled }
}

/* ==================================================================
 * action: autoTask —— 定时触发器兜底（无登录态）
 * 由 config.json 的 orderAutoTask（每 10 分钟）触发，
 * 定时触发时 event 形如 { Type: 'Timer', TriggerName: 'orderAutoTask' }，没有 OPENID，
 * 因此本分支**不调用 requireUser()**，只做全库的超时订单处理。
 * ================================================================== */
async function actionAutoTask() {
  const r = await handleTimeouts({ batch: 50 })
  console.log(`[order] autoTask 完成：关闭 ${r.closed} 单，自动结算 ${r.settled} 单`)
  return { closed: r.closed, settled: r.settled }
}

/* ==================================================================
 * action: list —— 我的订单（买到的 / 我接的）
 * ================================================================== */
async function actionList(event, openid) {
  await requireUser(openid)
  const role = event.role === 'seller' ? 'seller' : 'buyer'
  const { page, size } = parsePage(event)

  const where = role === 'buyer' ? { buyerId: openid } : { sellerId: openid }
  const status = event.status
  if (status && status !== 'all') {
    where.status = status === 'canceled' ? _.in(['canceled', 'closed']) : status
  }

  const res = await paginateQuery(db.collection(C.ORDERS).where(where), {
    page,
    size,
    orderBy: [['createTime', 'desc']]
  })
  res.list = (res.list || []).map(o => withRole(o, openid))
  return res
}

/* ==================================================================
 * action: detail —— 仅参与方或管理员可看
 * ================================================================== */
async function actionDetail(event, openid) {
  const me = await requireUser(openid)
  const order = await findOrder(event.orderId)
  assert(order, '订单不存在', 404)
  const isParty = order.buyerId === openid || order.sellerId === openid
  if (!isParty && !isAdminUser(me)) throw bizError(403, '无权查看该订单')
  const view = withRole(order, openid)
  return { order: view, role: view.role }
}

/* ==================================================================
 * action: counts —— 买卖双方合并的各状态数量（closed 计入 canceled）
 * ================================================================== */
async function actionCounts(event, openid) {
  await requireUser(openid)
  // 惰性超时处理（双保险的另一半）：用户来看数量时顺手清一遍自己/全库的超时单，
  // 保证列表和角标立刻是最新的；真正的兜底交给 autoTask 定时触发器。
  await handleTimeouts({ batch: 20 })

  // ★ 可按角色统计：role='buyer' 只算「我买到的」，role='seller' 只算「我接的单」；
  //   不传则保持旧口径（买卖双方合并）。「我的接单」顶部统计必须传 seller，
  //   否则会把我作为买家的订单也数进去（2026-12-19 排查 B14）。
  const role = event && event.role
  const onlyBuyer = role === 'buyer'
  const onlySeller = role === 'seller'
  const mine = extra => onlyBuyer
    ? Object.assign({ buyerId: openid }, extra)
    : (onlySeller
      ? Object.assign({ sellerId: openid }, extra)
      : _.or([
        Object.assign({ buyerId: openid }, extra),
        Object.assign({ sellerId: openid }, extra)
      ]))
  const countOf = extra => db.collection(C.ORDERS).where(mine(extra)).count()

  const [waiting, ongoing, confirming, finished, canceled] = await Promise.all([
    countOf({ status: 'waiting' }),
    countOf({ status: 'ongoing' }),
    countOf({ status: 'confirming' }),
    countOf({ status: 'finished' }),
    countOf({ status: _.in(['canceled', 'closed']) })
  ])

  return {
    waiting: waiting.total || 0,
    ongoing: ongoing.total || 0,
    confirming: confirming.total || 0,
    finished: finished.total || 0,
    canceled: canceled.total || 0
  }
}

/**
 * 封顶时写一条**说明性流水**（change = 0）。
 *
 * ★ 为什么不静默跳过：用户完成订单却发现信用分没涨，会以为是 bug。
 *   写一条 0 分流水把原因说清楚，他查信用分明细时就能看到。
 * ★ reason 刻意用 order_finish_capped（**不是** order_finish）——
 *   否则这条 0 分记录会被计入「24 小时已完成单数」，计数只增不减，
 *   用户一旦封顶就永远拿不到信用分了。
 */
async function addNoCreditLog(openid, fast, done) {
  /*
   * ★ 用 order_finish_suspect / order_finish_capped，**绝不能用 order_finish** ——
   *   否则这些 0 分记录会被计入「24 小时已完成单数」，计数只增不减，
   *   用户一旦封顶就永远拿不到信用分了。
   */
  const suspect = !!(fast && fast.fast)
  await db.collection(C.CREDIT_LOGS).add({
    data: {
      _openid: openid,
      change: 0,
      score: (await getUser(openid) || {}).creditScore || 100,
      reason: suspect ? 'order_finish_suspect' : 'order_finish_capped',
      reasonText: suspect
        ? '本单完成过快（约 ' + fast.minutes + ' 分钟），暂不计信用分。如有疑问可发起申诉'
        : '本单信用分已达今日上限（24 小时内已完成 ' + done + ' 单）',
      orderId: '',
      createTime: now()
    }
  })
}

/* ============================ 入口 ============================ */
exports.main = wrap(async (event, context) => {
  // 定时触发器（无登录态）：event 带 Type='Timer' 或显式调用 autoTask 时走兜底分支
  if (event.action === 'autoTask' || event.Type === 'Timer') {
    return actionAutoTask()
  }
  const openid = getOpenId()
  switch (event.action) {
    case 'create': return actionCreate(event, openid)
    case 'accept': return actionAccept(event, openid)
    case 'reject': return actionReject(event, openid)
    case 'cancel': return actionCancel(event, openid)
    case 'finish': return actionFinish(event, openid)
    case 'confirm': return actionConfirm(event, openid)
    case 'list': return actionList(event, openid)
    case 'detail': return actionDetail(event, openid)
    case 'counts': return actionCounts(event, openid)
    default: throw bizError(400, `未知 action: ${event.action}`)
  }
})
