#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
生成首页轮播图（3 张）
=====================================================================
· 纯代码绘制：渐变 + 几何装饰 + 文字，**零外部素材、零版权争议**
· 尺寸：1372×480（对应 686×240rpx 的 2 倍图）
· 配色直接取自 styles/theme.wxss：
    b1 绿  --g-primary  #12B98A → #0B8A66
    b2 橙  --g-wallet   #FFB067 → #F2701F
    b3 蓝  --g-credit   #4FA8FF → #3B82F6
· ★ 踩过的坑：Pillow 在 RGBA 图上直接用 alpha<255 的颜色画，
      转 RGB 时 alpha 会被丢掉（白底白字）。所以**所有半透明元素
      一律画在独立 RGBA 图层上，再 alpha_composite 回底图**。
· 跑法：python tools/make_banners.py
=====================================================================
"""
import os
from PIL import Image, ImageDraw, ImageFont

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(HERE, '..', 'Campus Time Bank', 'images')
os.makedirs(OUT, exist_ok=True)

W, H = 1372, 480
FONT_DIR = r'C:\Windows\Fonts'
F_BOLD = os.path.join(FONT_DIR, 'Dengb.ttf')   # 等线 Bold
F_REG = os.path.join(FONT_DIR, 'Deng.ttf')     # 等线


def hex2rgb(h):
    h = h.lstrip('#')
    return tuple(int(h[i:i + 2], 16) for i in (0, 2, 4))


def lerp(a, b, t):
    return tuple(int(round(a[i] + (b[i] - a[i]) * t)) for i in range(3))


def gradient(stops, w=W, h=H):
    """斜向渐变（左上 → 右下）"""
    img = Image.new('RGB', (w, h))
    px = img.load()
    for y in range(h):
        for x in range(w):
            t = (x / w * 0.72 + y / h * 0.28) * (len(stops) - 1)
            i = min(int(t), len(stops) - 2)
            px[x, y] = lerp(stops[i], stops[i + 1], t - i)
    return img


def overlay(base, fn):
    """在独立 RGBA 图层上画，再合成回底图 —— 保证半透明真的生效"""
    layer = Image.new('RGBA', (W, H), (0, 0, 0, 0))
    fn(ImageDraw.Draw(layer))
    return Image.alpha_composite(base, layer)


def draw_banner(idx, stops, kicker, lines, big_char, title_size=68):
    base = gradient(stops).convert('RGBA')

    # ---- 右侧：同心圆装饰（全部走图层）----
    cx, cy = W - 250, H // 2

    def rings(d):
        for r, a in ((260, 18), (206, 26), (152, 34)):
            d.ellipse([cx - r, cy - r, cx + r, cy + r], fill=(255, 255, 255, a))
    base = overlay(base, rings)

    def inner(d):
        # 内圆压暗（不是白色）—— 这样白字才看得见
        r = 104
        d.ellipse([cx - r, cy - r, cx + r, cy + r], fill=(0, 0, 0, 55))
        d.ellipse([cx - r, cy - r, cx + r, cy + r], outline=(255, 255, 255, 120), width=4)
    base = overlay(base, inner)

    d = ImageDraw.Draw(base)
    f_char = ImageFont.truetype(F_BOLD, 118)
    bb = d.textbbox((0, 0), big_char, font=f_char)
    d.text((cx - (bb[2] - bb[0]) / 2 - bb[0], cy - (bb[3] - bb[1]) / 2 - bb[1]),
           big_char, font=f_char, fill=(255, 255, 255, 255))

    # ---- 左上角 pill：底色走图层，文字直接画 ----
    f_k = ImageFont.truetype(F_BOLD, 28)
    tw = d.textlength(kicker, font=f_k)
    pw = int(tw) + 52

    def pill(d2):
        d2.rounded_rectangle([72, 62, 72 + pw, 62 + 52], radius=26, fill=(255, 255, 255, 58))
    base = overlay(base, pill)
    d = ImageDraw.Draw(base)
    d.text((72 + 26, 62 + 10), kicker, font=f_k, fill=(255, 255, 255, 255))

    # ---- 主标题（两行）----
    f_t = ImageFont.truetype(F_BOLD, title_size)
    y = 150
    step = int(title_size * 1.3)
    for ln in lines:
        d.text((72, y), ln, font=f_t, fill=(255, 255, 255, 255))
        y += step

    # ---- 细线 + 副标题 ----
    def bar(d2):
        d2.rounded_rectangle([72, y + 14, 136, y + 20], radius=3, fill=(255, 255, 255, 190))
    base = overlay(base, bar)
    d = ImageDraw.Draw(base)
    f_s = ImageFont.truetype(F_REG, 30)
    d.text((72, y + 40), '校内时间积分平台 · 用技能换时间币', font=f_s, fill=(255, 255, 255, 230))

    out = os.path.join(OUT, f'banner-{idx}.png')
    base.convert('RGB').save(out, 'PNG', optimize=True)
    print('  [ok] banner-%d.png  %d bytes' % (idx, os.path.getsize(out)))


def main():
    for f in (F_BOLD, F_REG):
        if not os.path.exists(f):
            raise SystemExit('  找不到字体: ' + f)

    draw_banner(
        1,
        [hex2rgb('#8B6CFF'), hex2rgb('#7050F0'), hex2rgb('#5B3FD9')],   # 靛紫（原为绿色，会和渐变头部同色糊在一起）
        '校园技能互助',
        ['广职院技能互助', '山上山下都能约到帮手'],
        '技',
    )
    draw_banner(
        2,
        [hex2rgb('#FFB067'), hex2rgb('#FF8B3D'), hex2rgb('#F2701F')],
        '时间币',
        ['不可充值 · 不可提现', '只能靠帮助他人获得'],
        '币',
    )
    draw_banner(
        3,
        [hex2rgb('#4FA8FF'), hex2rgb('#3B82F6')],
        '校园认证',
        ['完成校园认证', '解锁全部功能，约在公共场所更安心'],
        '认',
        title_size=56,
    )


if __name__ == '__main__':
    main()
