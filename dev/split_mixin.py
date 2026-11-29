#!/usr/bin/env python3
"""dev/split_mixin.py — 把 LocalServer 的一批方法搬到独立文件（mixin 形式）。

用法：
  python dev/split_mixin.py --src js/net/server.js --out js/net/session.js \
      --obj SessionSystem --title "会话与事件投递" --desc "..." \
      method_a method_b ...

做的事：
  1) 按名字找 `^  name(`，向上吞掉紧邻的 // 注释，花括号配平找结束；
  2) 块按原顺序拼成 `const X = { ... };`，去掉两格缩进、按"深度回 0 且行尾是 }"补逗号；
  3) 从 server.js 里从后往前删掉这些块（保持下标有效）；
  4) 在文件末尾挂 `Object.assign(LocalServer.prototype, X)`。

限制：方法必须位于类体内、且互不重叠；脚本会断言这两点。
"""
import argparse
import io
import re
import sys


def find_block(lines, name):
    idx = None
    pat = re.compile(r'^  ' + re.escape(name) + r'\(')
    for i, l in enumerate(lines):
        if pat.match(l):
            idx = i
            break
    if idx is None:
        raise SystemExit('未找到方法: ' + name)
    s = idx
    while s > 0 and lines[s - 1].strip().startswith('//'):
        s -= 1
    depth = 0
    k = idx
    while True:
        depth += lines[k].count('{') - lines[k].count('}')
        # 单行方法（`foo() { ... }`）：花括号在同一行就闭合，直接以本行为结尾
        if depth == 0 and (k > idx or ('{' in lines[k] and '}' in lines[k])):
            break
        k += 1
        if k >= len(lines):
            raise SystemExit('括号不配平: ' + name)
    return s, k


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--src', required=True)
    ap.add_argument('--out', required=True)
    ap.add_argument('--obj', required=True)
    ap.add_argument('--title', required=True)
    ap.add_argument('--desc', default='')
    ap.add_argument('--target', default='LocalServer.prototype',
                    help="挂载目标，默认 LocalServer.prototype；客户端用 Game.prototype / UI")
    ap.add_argument('names', nargs='+')
    a = ap.parse_args()

    lines = io.open(a.src, encoding='utf-8').read().split('\n')
    meta = []
    for n in a.names:
        s, k = find_block(lines, n)
        meta.append((s, k, n))
    meta.sort()
    for x, y in zip(meta, meta[1:]):
        if x[1] >= y[0]:
            raise SystemExit('方法块重叠: %s / %s' % (x[2], y[2]))

    body = []
    for s, k, _n in meta:
        depth = 0
        for l in lines[s:k + 1]:
            line = l[2:] if l.startswith('  ') else l
            depth += line.count('{') - line.count('}')
            if depth == 0 and line.rstrip().endswith('}') and line.strip():
                line = line.rstrip() + ','
            body.append(line)
        body.append('')

    head = '// %s — %s（LocalServer 的 mixin）\n//\n' % (a.out.split('/')[-1], a.title)
    if a.desc:
        head += '\n'.join('// ' + x for x in a.desc.split('\n')) + '\n'
    head += '// 挂到 LocalServer.prototype 上，方法体里的 this 仍然是服务器实例（逐行等价搬迁）。\n\n'
    txt = head + 'const %s = {\n' % a.obj + '\n'.join(body).rstrip('\n')
    if not txt.endswith(','):
        raise SystemExit('末尾没有逗号，检查方法块是否完整')
    txt = txt[:-1] + '};\n\nObject.assign(%s, %s);\n' % (a.target, a.obj)
    io.open(a.out, 'w', encoding='utf-8').write(txt)

    for s, k, _n in sorted(meta, key=lambda x: -x[0]):
        del lines[s:k + 1]
    io.open(a.src, 'w', encoding='utf-8').write('\n'.join(lines))

    print('%s: %d 个方法, %d 行; %s 剩 %d 行' % (
        a.out, len(meta), txt.count('\n') + 1, a.src, len(lines)))


if __name__ == '__main__':
    main()
