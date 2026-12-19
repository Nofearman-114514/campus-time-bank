/**
 * 案例组 1-4：下单冻结 / 校验错误码 / ★ 并发防超卖 / 信用等级并发上限
 */
module.exports = async function (t) {
  /* ==================================================================
   * 组 1：create —— 下单冻结时间币
   * ================================================================== */
  t.group('组 1 · create 下单冻结：coins 减、frozenCoins 加、写 freeze 流水')
  t.seed()
  let r = await t.call('order', 'o_buy', 'create', { skillId: 'sk1', remark: '想学《晴天》', expectTime: '周六 15:00' })
  t.eq(r.code, 0, '下单成功返回 code=0')
  t.ok(r.data && r.data.orderId && /^TB\d{18}$/.test(r.data.orderNo), '返回 { orderId, orderNo }，orderNo=TB+14位时间+4位随机', JSON.stringify(r.data))
  const id1 = r.data.orderId

  t.eq(t.user('o_buy').coins, 7, '买家可用余额 10 - 3 = 7')
  t.eq(t.user('o_buy').frozenCoins, 3, '买家冻结额 0 + 3 = 3')
  t.eq(t.user('o_buy').coins + t.user('o_buy').frozenCoins, 10, '冻结只是「换口袋」：coins+frozenCoins 守恒 = 10')
  t.eq(t.user('o_sel').coins, 0, '下单时钱不会到卖家账上')

  const o1 = t.order(id1)
  t.eq(o1.status, 'waiting', '订单初始状态 waiting')
  t.eq(o1.amount, 3, '订单金额 = 技能价格 3')
  t.eq(o1._openid, 'o_buy', '订单写入 _openid（买家）')
  t.eq(o1.buyerId, 'o_buy', 'buyerId = 买家 openid')
  t.eq(o1.sellerId, 'o_sel', 'sellerId = 技能作者 openid')
  t.eq(o1.remark, '想学《晴天》', '买家留言落库')
  t.eq(o1.expectTime, '周六 15:00', '期望时间落库')
  t.eq(o1.cancelBy, '', 'cancelBy 初始为空')
  t.eq(o1.isRatedBuyer, false, 'isRatedBuyer 初始 false')

  const snap = o1.skillSnapshot || {}
  t.eq(snap.title, '吉他入门一对一', 'skillSnapshot.title 快照')
  t.eq(snap.price, 3, 'skillSnapshot.price 快照')
  t.eq(snap.duration, 60, 'skillSnapshot.duration 快照')
  t.eq(snap.categoryName, '技能教学', 'skillSnapshot.categoryName 快照')
  t.ok(Array.isArray(snap.images), 'skillSnapshot.images 是数组')
  t.eq(snap.type, 'offer', 'skillSnapshot.type 快照')

  t.eq(o1.timeline.length, 1, 'timeline 只有首条')
  t.eq(o1.timeline[0].status, 'waiting', 'timeline[0].status=waiting')
  t.eq(o1.timeline[0].remark, '买家下单，时间币已冻结', 'timeline[0].remark 文案')
  t.eq(o1.timeline[0].operator, 'o_buy', 'timeline[0].operator=买家')
  t.ok(Math.abs(new Date(o1.expireTime) - Date.now() - 24 * t.HOUR) < 60000, 'expireTime = 下单时间 + 24h（config.orderExpireHours）', o1.expireTime)

  t.eq(t.skill().orderCount, 1, '技能 orderCount 累加 1')

  const fz = t.logs('o_buy', 'freeze')
  t.eq(fz.length, 1, '写入 1 条 freeze 流水')
  t.eq(fz[0].amount, -3, 'freeze 流水金额 -3（对买家视角是出账）')
  t.eq(fz[0].balance, 7, 'freeze 流水 balance=变动后可用余额 7')
  t.eq(fz[0].frozen, 3, 'freeze 流水 frozen=变动后冻结额 3')
  t.eq(fz[0].orderId, id1, 'freeze 流水关联订单')
  t.ok(/下单冻结/.test(fz[0].remark), 'freeze 流水备注含「下单冻结」', fz[0].remark)

  t.eq(t.notices('o_sel').length, 1, '给卖家写 1 条站内通知')
  t.eq(t.notices('o_sel')[0].title, '收到新订单', '卖家通知标题')
  t.eq(t.notices('o_sel')[0].orderId, id1, '卖家通知关联订单')

  t.seed({ subscribe: { ORDER_CREATE: 'TMPL_ORDER_CREATE' } })
  await t.call('order', 'o_buy', 'create', { skillId: 'sk1' })
  t.eq(t.fake.__stats.subscribeSends, 1, 'config 配了模板 ID 时会调用订阅消息一次')
  t.seed()
  await t.call('order', 'o_buy', 'create', { skillId: 'sk1' })
  t.eq(t.fake.__stats.subscribeSends, 0, '模板 ID 为空时自动降级为站内通知，不调用订阅消息（不阻断主流程）')

  /* ==================================================================
   * 组 2：下单校验的错误码
   * ================================================================== */
  t.group('组 2 · create 校验：余额不足 409 / 信用分不足 403 / 自购 409 / 未认证 403 / 404 / 401 / 400')

  t.seed({ buyCoins: 2, buyScore: 130 })
  r = await t.call('order', 'o_buy', 'create', { skillId: 'sk1' })
  t.eq(r.code, 409, '余额 2 < 3 → 409')
  t.ok(/时间币不足/.test(r.msg), '409 文案提示时间币不足', r.msg)
  t.eq(t.user('o_buy').coins, 2, '失败后余额未变（事务回滚）')
  t.eq(t.orders().length, 0, '失败后没有留下订单')
  t.eq(t.logs('o_buy').length, 0, '失败后没有留下流水')

  t.seed({ buyScore: 50 })
  r = await t.call('order', 'o_buy', 'create', { skillId: 'sk1' })
  t.eq(r.code, 403, '信用分 50 < minCreditToOrder 60 → 403')
  t.ok(/信用分低于/.test(r.msg), '403 文案提示信用分不足', r.msg)

  /* ★ 回归：门槛必须跟随配置，不能被 `|| 60` 顶成固定值。
     原实现写的是 `config.minCreditToOrder || 60`，0 是假值会被顶成 60 ——
     管理员把门槛调高调低都不生效，报错文案永远写 60。
     注意：这里用 80 分（「良好」等级，并发上限 > 0）来隔离变量 ——
     信用分 0 属于「受限」等级、并发上限为 0，本来就不能下单，那是另一条规则。 */
  t.seed({ buyScore: 80, buyCoins: 100 })
  r = await t.call('order', 'o_buy', 'create', { skillId: 'sk1' })
  t.eq(r.code, 0, '前置：80 分 + 默认门槛 60 → 可下单')

  t.seed({ buyScore: 80, buyCoins: 100 })
  t.store().config[0].minCreditToOrder = 90
  r = await t.call('order', 'o_buy', 'create', { skillId: 'sk1' })
  t.eq(r.code, 403, '★ 门槛调到 90 时 80 分被拦（门槛确实是可配的）')
  t.ok(/信用分低于 90/.test(r.msg), '★ 文案里的数字跟随配置，不是写死的 60', r.msg)

  t.seed({ buyScore: 80, buyCoins: 100 })
  t.store().config[0].minCreditToOrder = 0
  r = await t.call('order', 'o_buy', 'create', { skillId: 'sk1' })
  t.eq(r.code, 0, '★ 门槛=0 时不再因信用分被拦（管理员能真正关掉门槛）')

  t.seed()
  r = await t.call('order', 'o_sel', 'create', { skillId: 'sk1' })
  t.eq(r.code, 409, '购买自己发布的技能 → 409')
  t.ok(/不能购买自己发布的服务/.test(r.msg), '自购文案', r.msg)

  t.seed({ buyAuth: 0 })
  r = await t.call('order', 'o_buy', 'create', { skillId: 'sk1' })
  t.eq(r.code, 403, '未通过校园认证 → 403')
  t.ok(/校园认证/.test(r.msg), '未认证文案', r.msg)

  t.seed()
  t.eq((await t.call('order', 'o_buy', 'create', { skillId: 'sk_nope' })).code, 404, '技能不存在 → 404')
  t.seed({ skillStatus: 0 })
  r = await t.call('order', 'o_buy', 'create', { skillId: 'sk1' })
  t.eq(r.code, 409, '技能已下架 → 409')
  t.ok(/已下架/.test(r.msg), '下架文案', r.msg)

  t.seed()
  t.eq((await t.call('order', 'o_ghost', 'create', { skillId: 'sk1' })).code, 401, '用户不存在 → 401')
  t.eq((await t.call('order', 'o_buy', 'create', {})).code, 400, '缺少 skillId → 400')
  t.eq((await t.call('order', 'o_buy', 'nope')).code, 400, '未知 action → 400')

  /* ==================================================================
   * 组 3：★ 并发防超卖（答辩重点）
   * ================================================================== */
  t.group('组 3 · ★ 并发防超卖：4 个并发 create 只成功 3 单，coins+frozenCoins 守恒')

  t.seed({ buyScore: 130 })          // 信用 130 → 上限 5，不会先撞上限
  const rs = await Promise.all([
    t.call('order', 'o_buy', 'create', { skillId: 'sk1' }),
    t.call('order', 'o_buy', 'create', { skillId: 'sk1' }),
    t.call('order', 'o_buy', 'create', { skillId: 'sk1' }),
    t.call('order', 'o_buy', 'create', { skillId: 'sk1' })
  ])
  const okN = rs.filter(x => x.code === 0).length
  const conflictN = rs.filter(x => x.code === 409).length
  t.eq(okN, 3, '4 个并发请求只成功 3 单（10 枚 / 每单 3 枚）')
  t.eq(conflictN, 1, '被挡下的那 1 次返回 409（余额不足），而不是静默超卖')
  t.isTrue(t.fake.__stats.retries > 0, '事务确实发生了写冲突重试（证明快照隔离生效，不是顺序执行')
  t.eq(t.user('o_buy').coins, 1, '最终可用余额 1')
  t.eq(t.user('o_buy').frozenCoins, 9, '最终冻结额 9')
  t.eq(t.user('o_buy').coins + t.user('o_buy').frozenCoins, 10, '★ coins + frozenCoins 守恒 = 10（没有凭空多出时间币）')
  t.eq(t.orders().filter(o => o.buyerId === 'o_buy').length, 3, '库里只生成 3 张订单')
  t.eq(t.skill().orderCount, 3, '技能 orderCount = 3（绝对值回写不丢计数）')
  t.eq(t.logs('o_buy', 'freeze').length, 3, 'freeze 流水条数与成功订单数一致')
  const frozenSum = t.orders().reduce((n, o) => n + o.amount, 0)
  t.eq(frozenSum, t.user('o_buy').frozenCoins, '★ 所有订单金额之和 = 买家冻结额（账实一致）')

  t.seed({ buyScore: 130 })
  const seq = []
  for (let i = 0; i < 4; i++) seq.push(await t.call('order', 'o_buy', 'create', { skillId: 'sk1' }))
  t.eq(seq.filter(x => x.code === 0).length, 3, '顺序下单同样是 3 单（并发与顺序结果一致）')
  t.eq(t.user('o_buy').coins + t.user('o_buy').frozenCoins, 10, '顺序下单同样守恒')

  /* ==================================================================
   * 组 4：信用等级并发上限 5 / 3 / 2 / 1 / 0
   * ================================================================== */
  t.group('组 4 · 信用等级并发上限（ARCHITECTURE §6.2）：5 / 3 / 2 / 1 / 0')

  const unit = [
    [130, 5], [120, 5], [119, 3], [110, 3], [100, 3], [99, 2], [90, 2],
    [80, 2], [79, 1], [70, 1], [60, 1], [59, 0], [50, 0], [0, 0], [150, 5]
  ]
  unit.forEach(([score, expect]) => {
    t.eq(t.shared.orderLimitOf(score), expect, `共享层 orderLimitOf(${score}) = ${expect}`)
  })
  ;[['excellent', 5], ['good', 3], ['normal', 2], ['weak', 1], ['limited', 0]].forEach(([key, expect]) => {
    t.eq(t.shared.orderLimitOf(key), expect, `orderLimitOf 传等级 key '${key}' = ${expect}`)
  })

  const behavior = [[130, 5], [110, 3], [90, 2], [70, 1]]
  for (const [score, limit] of behavior) {
    t.seed({ buyScore: score, price: 1 })   // 单价 1、余额 10，保证不会先撞余额
    let okc = 0
    let lastCode = 0
    for (let i = 0; i < limit + 1; i++) {
      const res = await t.call('order', 'o_buy', 'create', { skillId: 'sk1' })
      if (res.code === 0) okc++
      else { lastCode = res.code; r = res }
    }
    t.eq(okc, limit, `信用 ${score}（${t.shared.creditLevelOf(score)}，上限 ${limit}）能下 ${limit} 单`)
    t.eq(lastCode, 409, `信用 ${score} 超出上限的第 ${limit + 1} 单 → 409`)
    if (lastCode === 409) {
      t.ok(new RegExp(`最多同时进行 ${limit} 单`).test(r.msg), `信用 ${score} 的 409 文案给出上限提示`, r.msg)
    }
  }

  t.seed({ buyScore: 50, price: 1 })
  r = await t.call('order', 'o_buy', 'create', { skillId: 'sk1' })
  t.eq(r.code, 403, '信用 50（limited，上限 0）连第 1 单都下不了 → 403')
  t.ok(/信用分低于/.test(r.msg), '受限等级给出信用分提示文案', r.msg)

  /* ==================================================================
   * 组 4b：求助帖（type=need）方向 —— 作者是买家/出币方，点「我能帮忙」的人是服务者/收款方
   * ================================================================== */
  t.group('组 4b · 求助帖 need：作者=买家（出币），点「我能帮忙」的人=服务者（收款），直接 ongoing')

  const needSkill = () => ({
    _id: 'need1', _openid: 'o_buy', authorId: 'o_buy',
    authorInfo: { nickName: '买家小明', avatarUrl: '', creditScore: 100, creditLevel: 'good', authStatus: 2 },
    type: 'need', title: '求一位同学帮忙搬书', categoryId: 'c8', categoryName: '生活服务',
    price: 4, duration: 60, images: [], status: 1, orderCount: 0, createTime: new Date()
  })

  t.seed()
  t.store().skills.push(needSkill())
  // 自接：求助帖作者不能接自己的求助
  let rn = await t.call('order', 'o_buy', 'create', { skillId: 'need1' })
  t.eq(rn.code, 409, '求助作者接自己的求助 → 409')
  t.ok(/不能接自己发布的求助/.test(rn.msg), '自接文案正确', rn.msg)
  // 未认证的帮忙者 → 403
  t.user('o_sel').authStatus = 0
  rn = await t.call('order', 'o_sel', 'create', { skillId: 'need1' })
  t.eq(rn.code, 403, '未完成校园认证的帮忙者 → 403')
  t.ok(/请先完成校园认证/.test(rn.msg), '未认证文案正确', rn.msg)
  t.user('o_sel').authStatus = 2

  // 成功：o_sel 点「我能帮忙」
  rn = await t.call('order', 'o_sel', 'create', { skillId: 'need1', remark: '我今晚有空，可以帮你', expectTime: '今晚 8 点' })
  t.eq(rn.code, 0, 'o_sel 接求助成功')
  const nid = rn.data.orderId
  const no = t.order(nid)
  t.eq(no.status, 'ongoing', '求助单创建即 ongoing（点「我能帮忙」= 帮忙者已接单，无需再点一次接单）')
  t.eq(no.buyerId, 'o_buy', 'buyerId = 求助帖作者（出币方）')
  t.eq(no.sellerId, 'o_sel', 'sellerId = 点「我能帮忙」的当前用户（服务者）')
  t.eq(no._openid, 'o_buy', '_openid = 买家（与 offer 口径一致）')
  t.eq(no.amount, 4, '订单金额 = 求助帖悬赏 4')
  t.eq(no.buyerInfo.nickName, '买家小明', 'buyerInfo = 求助者快照')
  t.eq(no.sellerInfo.nickName, '卖家思远', 'sellerInfo = 帮忙者快照')
  t.eq(no.skillSnapshot.type, 'need', 'skillSnapshot.type = need')
  t.eq(no.skillSnapshot.title, '求一位同学帮忙搬书', 'skillSnapshot.title 快照')
  t.ok(!!no.acceptTime, 'acceptTime 已写入（= 创建时间）')
  t.eq(no.expireTime, null, '求助单已是 ongoing，无待接单超时（expireTime=null）')
  t.eq(no.timeline.length, 1, 'timeline 只有 1 条')
  t.eq(no.timeline[0].status, 'ongoing', 'timeline[0].status=ongoing')
  t.eq(no.timeline[0].operator, 'o_sel', 'timeline[0].operator=帮忙者')
  t.ok(/帮忙者已接单/.test(no.timeline[0].remark), 'timeline 文案说明帮忙者已接单/时间币已冻结', no.timeline[0].remark)
  t.eq(no.remark, '我今晚有空，可以帮你', '帮忙者留言落库')
  t.eq(no.expectTime, '今晚 8 点', '期望时间落库')

  // 资金：冻结作者的钱，帮忙者此时还没到账
  t.eq(t.user('o_buy').coins, 6, '★ 出币方（求助者）可用余额 10 - 4 = 6')
  t.eq(t.user('o_buy').frozenCoins, 4, '★ 出币方冻结额 0 + 4 = 4')
  t.eq(t.user('o_sel').coins, 0, '帮忙者此时未到账（服务完成确认后才结算）')
  t.eq(t.user('o_buy').coins + t.user('o_buy').frozenCoins + t.user('o_sel').coins, 10, '★ 总时间币守恒 = 10')
  const nfz = t.logs('o_buy', 'freeze')
  t.eq(nfz.length, 1, '给求助者写 1 条 freeze 流水')
  t.eq(nfz[0].amount, -4, 'freeze 流水 -4')
  t.ok(/求助冻结/.test(nfz[0].remark), 'freeze 备注写明「求助冻结」', nfz[0].remark)
  t.eq(t.logs('o_sel').length, 0, '帮忙者名下没有冻结流水（不是他出币）')
  t.eq(t.notices('o_buy').filter(n => n.title === '有人愿意帮忙').length, 1, '通知求助者「有人愿意帮忙」')
  t.ok(/卖家思远/.test(t.notices('o_buy').find(n => n.title === '有人愿意帮忙').content), '通知里是帮忙者昵称')
  t.eq(t.notices('o_sel').length, 0, '不误给帮忙者发「收到新订单」')
  t.eq(t.skill('need1').orderCount, 1, '求助帖 orderCount 累加 1')

  // 角色视图：帮忙者看到「我接的单」，求助者看到「我买到的」
  const nsl = await t.call('order', 'o_sel', 'list', { role: 'seller', status: 'ongoing' })
  t.eq(nsl.data.total, 1, '帮忙者在「我接的单」里看到这张求助单')
  t.eq(nsl.data.list[0].role, 'seller', '帮忙者视角 role=seller')
  t.eq(nsl.data.list[0].counterpartId, 'o_buy', '帮忙者视角 counterpartId=求助者')
  const nbl = await t.call('order', 'o_buy', 'list', { role: 'buyer', status: 'ongoing' })
  t.eq(nbl.data.total, 1, '求助者在「我买到的」里看到这张求助单')
  t.eq(nbl.data.list[0].role, 'buyer', '求助者视角 role=buyer')

  // 流转：帮忙者标记完成 → 求助者确认 → 结算给帮忙者
  // 把创建/接单时间回拨 2 小时：否则即时完成会被「可疑快单」防刷单规则命中（双方不加信用分）
  t.order(nid).createTime = Date.now() - 2 * t.HOUR
  t.order(nid).acceptTime = Date.now() - 2 * t.HOUR
  t.eq((await t.call('order', 'o_buy', 'finish', { orderId: nid })).code, 403, '求助者不能替帮忙者标记完成（买家不是服务者）')
  let rnf = await t.call('order', 'o_sel', 'finish', { orderId: nid })
  t.eq(rnf.code, 0, '帮忙者（seller）标记完成成功')
  t.eq(t.order(nid).status, 'confirming', '状态 ongoing → confirming')
  t.ok(t.notices('o_buy').some(n => n.title === '服务已完成，请确认'), '通知求助者确认完成')
  rnf = await t.call('order', 'o_sel', 'confirm', { orderId: nid })
  t.eq(rnf.code, 403, '帮忙者不能替求助者确认（只有买家可确认）')
  let rnc = await t.call('order', 'o_buy', 'confirm', { orderId: nid })
  t.eq(rnc.code, 0, '求助者（buyer）确认完成成功')
  t.eq(t.order(nid).status, 'finished', '状态 confirming → finished')
  t.eq(t.user('o_buy').coins, 6, '求助者可用余额仍为 6')
  t.eq(t.user('o_buy').frozenCoins, 0, '★ 求助者冻结额解除 = 0')
  t.eq(t.user('o_sel').coins, 4, '★ 帮忙者到账 +4')
  t.eq(t.user('o_sel').totalEarned, 4, '帮忙者累计收入 +4')
  t.eq(t.user('o_buy').totalSpent, 4, '求助者累计支出 +4')
  t.eq(t.user('o_sel').stats.serveCount, 1, '帮忙者服务单数 +1')
  t.eq(t.user('o_buy').stats.buyCount, 1, '求助者购买/下单数 +1')
  t.eq(t.user('o_buy').creditScore, 102, '求助者信用分 +2')
  t.eq(t.user('o_sel').creditScore, 112, '帮忙者信用分 +2')
  t.eq(t.logs('o_buy', 'expense').length, 1, '求助者写 1 条 expense 结算流水')
  t.eq(t.logs('o_sel', 'income').length, 1, '帮忙者写 1 条 income 结算流水')
  t.eq(t.user('o_buy').coins + t.user('o_sel').coins, 10, '★ 结算后总时间币仍守恒 = 10')

  // 校验边界：发布者余额不足 / 信用分不足 / 求助已下架
  t.seed({ buyCoins: 3 })
  t.store().skills.push(needSkill())
  rn = await t.call('order', 'o_sel', 'create', { skillId: 'need1' })
  t.eq(rn.code, 409, '求助者余额 3 < 悬赏 4 → 409')
  t.ok(/求助发布者时间币不足/.test(rn.msg), '余额不足文案指明求助发布者', rn.msg)
  t.eq(t.orders().length, 0, '失败后没有留下求助订单')
  t.eq(t.user('o_buy').coins, 3, '失败后求助者余额未变')
  t.eq(t.user('o_sel').coins, 0, '失败后帮忙者余额未变')

  t.seed({ buyScore: 50 })
  t.store().skills.push(needSkill())
  rn = await t.call('order', 'o_sel', 'create', { skillId: 'need1' })
  t.eq(rn.code, 403, '求助者信用分 50 < 60 → 403')
  t.ok(/求助发布者信用分低于 60/.test(rn.msg), '信用分不足文案指明求助发布者', rn.msg)

  t.seed()
  const offNeed = Object.assign(needSkill(), { status: 0 })
  t.store().skills.push(offNeed)
  rn = await t.call('order', 'o_sel', 'create', { skillId: 'need1' })
  t.eq(rn.code, 409, '已下架的求助 → 409')
  t.ok(/该求助已下架/.test(rn.msg), '下架求助文案正确', rn.msg)

  /* ==================================================================
   * 组 4c：封禁用户（B07）—— 技能列表 / 详情 / 收藏 / 下单全部拦截；解封后恢复
   * ================================================================== */
  t.group('组 4c · 封禁用户（B07）：技能列表/详情/收藏/下单全部拦截，解封后自动恢复')

  t.seed()
  t.user('o_sel').status = 0
  let rban = await t.call('skill', 'o_buy', 'list', { page: 1, size: 10 })
  t.eq(rban.code, 0, '封禁后 skill.list 仍可调用')
  t.eq(rban.data.total, 0, '★ 封禁作者的技能不出现在广场（total=0）')
  t.eq(rban.data.list.length, 0, '★ 封禁作者的技能不出现在广场（list 为空）')
  rban = await t.call('skill', 'o_buy', 'detail', { id: 'sk1' })
  t.eq(rban.code, 409, '封禁作者的技能详情直链不可查看 → 409')
  t.ok(/封禁/.test(rban.msg), '详情文案说明账号已被封禁', rban.msg)
  rban = await t.call('skill', 'o_buy', 'collect', { id: 'sk1' })
  t.eq(rban.code, 409, '封禁作者的技能不可收藏 → 409')
  rban = await t.call('order', 'o_buy', 'create', { skillId: 'sk1' })
  t.eq(rban.code, 409, '封禁作者的技能不可下单 → 409')
  t.ok(/封禁/.test(rban.msg), '下单文案说明发布者已被封禁', rban.msg)
  t.eq(t.orders().length, 0, '被拦截后没有留下订单')
  t.eq(t.user('o_buy').coins, 10, '被拦截后买家余额未变')

  t.user('o_sel').status = 1
  rban = await t.call('skill', 'o_buy', 'list', { page: 1, size: 10 })
  t.eq(rban.data.total, 1, '★ 解封后技能自动恢复展示（不靠改技能数据）')
  t.eq(rban.data.list[0]._id, 'sk1', '恢复展示的是原技能')
  t.eq((await t.call('skill', 'o_buy', 'detail', { id: 'sk1' })).code, 0, '解封后详情可访问')
  rban = await t.call('order', 'o_buy', 'create', { skillId: 'sk1' })
  t.eq(rban.code, 0, '解封后可正常下单')

  // 封禁用户作为求助帖作者：不可被帮忙
  t.seed()
  t.store().skills.push(needSkill())
  t.user('o_buy').status = 0
  rban = await t.call('order', 'o_sel', 'create', { skillId: 'need1' })
  t.eq(rban.code, 409, '求助帖作者被封禁 → 不能接 TA 的求助（409）')
  t.ok(/封禁/.test(rban.msg), '求助封禁文案正确', rban.msg)
  t.eq(t.user('o_sel').coins, 0, '被拦截后帮忙者未扣款')

  /* ==================================================================
   * 组 4d：下单幂等键 clientToken（B43）—— 同一次提交重试不重复下单/扣款
   * ================================================================== */
  t.group('组 4d · 下单幂等键 clientToken（B43）：重试返回同一订单，不重复冻结/计数/通知')

  t.seed()
  let r1 = await t.call('order', 'o_buy', 'create', { skillId: 'sk1', clientToken: 'tok-order-1', remark: '第一次提交' })
  t.eq(r1.code, 0, '带 clientToken 首次下单成功')
  let r2 = await t.call('order', 'o_buy', 'create', { skillId: 'sk1', clientToken: 'tok-order-1', remark: '第一次提交' })
  t.eq(r2.code, 0, '同一 clientToken 重试仍返回成功（不是 409/500）')
  t.eq(r2.data.orderId, r1.data.orderId, '★ 重试返回同一 orderId（幂等）')
  t.eq(r2.data.duplicate, true, '重试响应标记 duplicate=true')
  t.eq(t.orders().length, 1, '★ 库里只生成 1 张订单')
  t.eq(t.user('o_buy').coins, 7, '★ 只扣一次款：可用余额 10 - 3 = 7')
  t.eq(t.user('o_buy').frozenCoins, 3, '★ 只冻结一次：3')
  t.eq(t.logs('o_buy', 'freeze').length, 1, '只写 1 条 freeze 流水')
  t.eq(t.notices('o_sel').length, 1, '只给卖家发 1 条「收到新订单」通知')
  t.eq(t.skill().orderCount, 1, '技能 orderCount 只 +1')
  const idemOrder = t.order(r1.data.orderId)
  t.eq(idemOrder.clientToken, 'tok-order-1', '订单落库 clientToken（便于追溯/去重）')
  t.eq(idemOrder.remark, '第一次提交', '重试不改写原订单备注')

  // 不同 token = 不同一次提交 → 正常再下一单
  const r3 = await t.call('order', 'o_buy', 'create', { skillId: 'sk1', clientToken: 'tok-order-2' })
  t.eq(r3.code, 0, '不同 clientToken 可正常再下单')
  t.ok(r3.data.orderId !== r1.data.orderId, '不同 token 生成不同订单')
  t.eq(t.orders().length, 2, '现在库里有 2 张订单')
  t.eq(t.user('o_buy').coins, 4, '第二次下单后余额 4')
  t.eq(t.user('o_buy').frozenCoins, 6, '第二次下单后冻结 6')
  t.eq(t.skill().orderCount, 2, '技能 orderCount = 2')

  // 不带 clientToken 的旧客户端：保持原行为（每次都是新单）
  const r4 = await t.call('order', 'o_buy', 'create', { skillId: 'sk1' })
  t.eq(r4.code, 0, '不带 clientToken 仍可下单（向后兼容）')
  t.eq(t.orders().length, 3, '旧客户端不幂等，生成第 3 张订单')
  t.eq(t.order(r4.data.orderId).clientToken, '', '旧客户端订单 clientToken 为空串')

  // 边界：首单刚好花光余额 → 同 token 重试不能被「余额不足」误拦
  t.seed({ buyCoins: 3 })
  r1 = await t.call('order', 'o_buy', 'create', { skillId: 'sk1', clientToken: 'tok-exact-balance' })
  t.eq(r1.code, 0, '余额刚好 3 枚时首单成功（余额扣到 0）')
  t.eq(t.user('o_buy').coins, 0, '首单后可用余额 0')
  r2 = await t.call('order', 'o_buy', 'create', { skillId: 'sk1', clientToken: 'tok-exact-balance' })
  t.eq(r2.code, 0, '★ 余额已为 0 时同 token 重试仍成功（幂等判断在余额校验之前）')
  t.eq(r2.data.orderId, r1.data.orderId, '★ 仍返回同一订单，而不是 409 时间币不足')
  t.eq(t.orders().length, 1, '仍只有 1 张订单')
  t.eq(t.user('o_buy').frozenCoins, 3, '冻结额仍为 3（没有重复冻结）')

  // 求助帖也支持幂等键：帮忙者同 token 重试不重复冻结求助者
  t.seed()
  t.store().skills.push(needSkill())
  const n1 = await t.call('order', 'o_sel', 'create', { skillId: 'need1', clientToken: 'tok-need-1' })
  const n2 = await t.call('order', 'o_sel', 'create', { skillId: 'need1', clientToken: 'tok-need-1' })
  t.eq(n1.code, 0, '求助单带 clientToken 首次接单成功')
  t.eq(n2.code, 0, '求助单同 token 重试成功')
  t.eq(n2.data.orderId, n1.data.orderId, '★ 求助单重试返回同一订单')
  t.eq(t.orders().length, 1, '★ 求助者只被冻结一次')
  t.eq(t.user('o_buy').coins, 6, '求助者余额只扣一次 10 - 4 = 6')
  t.eq(t.user('o_buy').frozenCoins, 4, '求助者冻结额只 +4')
  t.eq(t.logs('o_buy', 'freeze').length, 1, '只写 1 条求助冻结流水')
  t.eq(t.notices('o_buy').filter(n => n.title === '有人愿意帮忙').length, 1, '只发 1 条「有人愿意帮忙」通知')

  /* ==================================================================
   * 组 4e · B57：期望时间不能早于当前（标准格式校验；自由文本保持兼容）
   * ================================================================== */
  t.group('组 4e · B57 期望时间边界：过去时间 400 / 未来时间通过 / 自由文本兼容')

  t.seed()
  r = await t.call('order', 'o_buy', 'create', { skillId: 'sk1', expectTime: '2020-01-01 10:00' })
  t.eq(r.code, 400, '★ 标准格式的过去期望时间 → 400')
  t.ok(/不能早于当前时间/.test(r.msg), '文案提示期望时间不能早于当前', r.msg)
  t.eq(t.orders().length, 0, '过去期望时间没有建单、没有冻结')
  t.eq(t.user('o_buy').coins, 10, '买家余额未变')

  // 生成一个未来 1 天的北京时间 'YYYY-MM-DD HH:mm'
  const fd = new Date(Date.now() + 86400000 + 8 * 3600000)
  const fp = n => (n < 10 ? '0' + n : '' + n)
  const future = `${fd.getUTCFullYear()}-${fp(fd.getUTCMonth() + 1)}-${fp(fd.getUTCDate())} ${fp(fd.getUTCHours())}:${fp(fd.getUTCMinutes())}`
  r = await t.call('order', 'o_buy', 'create', { skillId: 'sk1', expectTime: future })
  t.eq(r.code, 0, '未来标准格式期望时间正常下单')
  t.eq(t.orders()[0].expectTime, future, 'expectTime 原样落库')

  t.seed()
  r = await t.call('order', 'o_buy', 'create', { skillId: 'sk1', expectTime: '周六 15:00' })
  t.eq(r.code, 0, '★ 非标准自由文本期望时间（旧调用「周六 15:00」）仍兼容放行')
}
