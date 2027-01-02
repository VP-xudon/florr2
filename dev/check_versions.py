#!/usr/bin/env python3
"""静态一致性检查（零依赖）：拆分/重构后最容易踩的几类坑。

1. index.html 引用的脚本/样式是否都存在、是否有重复引用；
2. 跨文件顶层声明是否重名 —— 经典脚本共享全局词法环境，
   两个文件都写 `const X` 会直接 SyntaxError（`function X` 则是静默覆盖）；
3. 跨文件契约：FX_FIELDS 单一声明、客户端按表回填、25Hz 与红闪时长只有一个来源；
4. index.html 的 ?v= 与 js/util.js 的 ASSET_VER 是否被改动（配合 git status 提示）。

用法:
    python dev/check_versions.py
    python dev/check_versions.py --strict   # 把 warning 也当失败
"""

from __future__ import annotations

import argparse
import io
import re
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SCRIPT_RE = re.compile(r'<script[^>]+src="([^"?]+)(?:\?v=(\d+))?"', re.I)
LINK_RE = re.compile(r'<link[^>]+href="([^"?]+)(?:\?v=(\d+))?"', re.I)
# 只认行首声明：IIFE / 方法体内的缩进行为不算全局
TOP_DECL_RE = re.compile(r'^(const|let|class|function)\s+([A-Za-z_$][\w$]*)', re.M)

errors: list[str] = []
warns: list[str] = []


def err(msg: str) -> None:
    errors.append(msg)


def warn(msg: str) -> None:
    warns.append(msg)


def read(path: Path) -> str:
    with io.open(path, "r", encoding="utf-8", newline="") as f:
        return f.read()


def check_index() -> list[Path]:
    index = ROOT / "index.html"
    html = read(index)
    refs: list[tuple[str, str | None]] = SCRIPT_RE.findall(html) + LINK_RE.findall(html)
    seen: dict[str, int] = {}
    scripts: list[Path] = []
    for ref, ver in refs:
        if ref.startswith(("http://", "https://", "//")):
            continue
        p = (ROOT / ref).resolve()
        if not p.is_file():
            err(f"index.html 引用了不存在的文件: {ref}")
            continue
        if ref.endswith(".js"):
            scripts.append(p)
        seen[ref] = seen.get(ref, 0) + 1
        if not ver:
            warn(f"{ref} 没有 ?v= 缓存版本号")
    for ref, n in seen.items():
        if n > 1:
            err(f"index.html 重复引用: {ref}（{n} 次）")
    return scripts


def check_globals(scripts: list[Path]) -> None:
    lexical: dict[str, str] = {}     # const/let/class -> 文件
    funcs: dict[str, str] = {}
    for path in scripts:
        rel = path.relative_to(ROOT).as_posix()
        text = read(path)
        # 去掉块注释，避免注释里的 "function xxx" 误判
        text = re.sub(r"/\*.*?\*/", "", text, flags=re.S)
        for kind, name in TOP_DECL_RE.findall(text):
            if kind == "function":
                if name in funcs and funcs[name] != rel:
                    warn(f"全局函数重名（后者静默覆盖前者）: {name}  [{funcs[name]} -> {rel}]")
                funcs[name] = rel
            else:
                if name in lexical and lexical[name] != rel:
                    err(f"顶层 {kind} 重名（会直接 SyntaxError）: {name}  [{lexical[name]} 与 {rel}]")
                lexical[name] = rel


def i18n_keys() -> set[str]:
    """语言包【直接读官方 .txt 原文件】（运行时由 js/i18n-load.js 同步 XHR 读取），
    加上项目自建增量包 js/i18n-extra.js 的键。解析规则与 i18n-load.js 保持一致：
    key=value，跳过空行与 # 注释，key 里没有 '/' 的用文件名当命名空间。"""
    keys: set[str] = set()
    for f in sorted((ROOT / "assets" / "static" / "i18n" / "en_US").glob("*.txt")):
        ns = f.stem
        if ns == "changelog":
            continue                       # 不是 key=value 格式，不属于语言包
        for line in read(f).replace("\r", "").split("\n"):
            s = line.strip()
            if not s or s.startswith("#") or "=" not in s:
                continue
            k = s.split("=", 1)[0].strip()
            if k:
                keys.add(k if "/" in k else f"{ns}/{k}")
    extra = ROOT / "js" / "i18n-extra.js"
    if extra.is_file():
        # i18n-extra.js 里既有 'Key': 也有 "Key":（迁移过来的块用双引号）
        keys.update(re.findall(r'^\s*[\'"]([^\'"]+)[\'"]\s*:', read(extra), re.M))
    return keys


def check_i18n(scripts: list[Path]) -> None:
    keys = i18n_keys()
    if not keys:
        warn("未找到语言包，跳过 i18n key 检查")
        return
    used: dict[str, str] = {}
    for path in scripts:
        rel = path.relative_to(ROOT).as_posix()
        text = read(path)
        for key in re.findall(r"I18N\.(?:t|tf|opt)\(\s*'([^']+)'", text):
            if key.endswith("/"):
                continue      # 运行时拼接的前缀（'Petals/' + slug），无法静态校验
            used.setdefault(key, rel)
    missing = [k for k in used if k not in keys]
    # UI 里存在少量"运行时拼接"的键，这里只提示不报错
    for k in missing[:20]:
        warn(f"i18n 键未在语言包中找到: {k}  ({used[k]})")
    if len(missing) > 20:
        warn(f"...另有 {len(missing) - 20} 个未匹配的 i18n 键")


def check_contracts(scripts: list[Path]) -> None:
    """跨文件契约检查（重构后最容易"只改一半"的四处）。"""
    js_dir = ROOT / "js"
    # 1) 表现字段表只能有一份声明：net/protocol.js 的 FX_FIELDS
    decl: list[str] = []
    for path in scripts:
        if re.search(r"^const\s+FX_FIELDS\b", read(path), re.M):
            decl.append(path.relative_to(ROOT).as_posix())
    if len(decl) != 1:
        err(f"FX_FIELDS 必须且只能声明一次，实际: {decl or '未找到'}")
    elif decl[0] != "js/net/protocol.js":
        err(f"FX_FIELDS 应声明在 js/net/protocol.js，实际: {decl[0]}")

    # 2) 客户端不得绕过表直接读快照字段（e.fx.xxx / fx.k），否则加字段又会漏一处
    game = js_dir / "game.js"
    if game.is_file():
        for ln, line in enumerate(read(game).splitlines(), 1):
            if re.search(r"\.fx\.\w+", line.split("//")[0]):
                err(f"js/game.js:{ln} 直接读了 fx 字段，必须走 FX_FIELDS 表: {line.strip()}")

    # 3) 模拟节奏只能有一份：SNAP_HZ / SNAP_DT 定义在 sim/constants.js，
    #    其它文件不许再写 `1 / 25` 字面量。
    for path in scripts:
        rel = path.relative_to(ROOT).as_posix()
        if rel == "js/sim/constants.js":
            continue
        for ln, line in enumerate(read(path).splitlines(), 1):
            code = line.split("//")[0]
            if re.search(r"1\s*/\s*25\b", code):
                err(f"{rel}:{ln} 硬编码 25Hz，请引用 SNAP_DT: {line.strip()}")

    # 4) 红闪时长只有一个入口：EntityFX.hurt，不许再写 hurtT = 0.3
    for path in scripts:
        rel = path.relative_to(ROOT).as_posix()
        for ln, line in enumerate(read(path).splitlines(), 1):
            if re.search(r"hurtT\s*=\s*0\.3\b", line.split("//")[0]):
                err(f"{rel}:{ln} 直接写死红闪时长，请用 EntityFX.hurt(...): {line.strip()}")


def _strip_comments(text: str) -> str:
    """把 // 与 /* */ 注释替换成等长空白（保留换行，行号不变）。"""
    out: list[str] = []
    i, n = 0, len(text)
    in_line = in_block = False
    while i < n:
        c = text[i]
        nxt = text[i + 1] if i + 1 < n else ""
        if in_line:
            if c == "\n":
                in_line = False
                out.append(c)
            else:
                out.append(" ")
            i += 1
            continue
        if in_block:
            if c == "*" and nxt == "/":
                in_block = False
                out.append("  ")
                i += 2
                continue
            out.append("\n" if c == "\n" else " ")
            i += 1
            continue
        if c == "/" and nxt == "*":
            in_block = True
            out.append("  ")
            i += 2
            continue
        if c == "/" and nxt == "/":
            in_line = True
            out.append("  ")
            i += 2
            continue
        out.append(c)
        i += 1
    return "".join(out)


def check_engine_rules(scripts: list[Path]) -> None:
    """引擎硬规则（docs/REFACTOR_PLAN_2026-11-29.md 里定下的、必须一直成立的约束）。"""
    js_dir = ROOT / "js"

    # 1) 禁止同步 RPC：单机/联机只允许 request()（Promise）
    for path in list(scripts) + [ROOT / "server.js"]:
        if not path.is_file():
            continue
        rel = path.relative_to(ROOT).as_posix()
        for ln, line in enumerate(read(path).splitlines(), 1):
            if re.search(r"\.requestSync\s*\(", line.split("//")[0]):
                err(f"{rel}:{ln} 用了 requestSync（已废弃，单机/联机必须同一条路径）: {line.strip()}")

    # 2) 固定步长只允许一处：1/60 只能在 sim/scheduler.js
    for path in list(scripts) + [ROOT / "server.js"]:
        if not path.is_file():
            continue
        rel = path.relative_to(ROOT).as_posix()
        if rel == "js/sim/scheduler.js":
            continue
        for ln, line in enumerate(read(path).splitlines(), 1):
            if re.search(r"1\s*/\s*60\b", line.split("//")[0]):
                err(f"{rel}:{ln} 硬编码 60Hz，请用 createScheduler/this.sched.step: {line.strip()}")

    # 3) 美术只用纯色：禁止任何渐变
    targets = list((ROOT / "css").glob("*.css")) + list(js_dir.rglob("*.js"))
    for path in targets:
        rel = path.relative_to(ROOT).as_posix()
        raw = read(path).splitlines()
        for ln, code in enumerate(_strip_comments(read(path)).splitlines(), 1):
            if re.search(r"(linear|radial)-gradient|create(Linear|Radial)Gradient", code):
                err(f"{rel}:{ln} 使用了渐变（项目规则：一律纯色）: {raw[ln-1].strip()}")

    # 4) 服务端脚本清单必须是浏览器清单的子集（漏一处就是运行时 ReferenceError）
    srv = ROOT / "server.js"
    idx = ROOT / "index.html"
    if srv.is_file() and idx.is_file():
        m = re.search(r"const WORLD_SCRIPTS = \[(.*?)\];", read(srv), re.S)
        if m:
            world = re.findall(r"'([^']+\.js)'", m.group(1))
            html = read(idx)
            for w in world:
                if not (ROOT / w).is_file():
                    err(f"WORLD_SCRIPTS 里的 {w} 不存在")
                elif w not in html:
                    err(f"WORLD_SCRIPTS 里的 {w} 没有在 index.html 里加载")
            # 反向：sim/ 下被浏览器加载、却不在 WORLD_SCRIPTS 的（除显式客户端专用）
            client_only = {"js/sim/drops.js"}
            for w in world:
                pass
            for path in sorted((js_dir / "sim").glob("*.js")):
                rel = path.relative_to(ROOT).as_posix()
                if rel in client_only:
                    continue
                if rel not in world:
                    warn(f"{rel} 是 sim 脚本但不在 WORLD_SCRIPTS（服务端不加载会 ReferenceError）")

    # 5) 物种特判：只报告数量（目标 0，逐步清理）
    hits = 0
    for path in scripts:
        rel = path.relative_to(ROOT).as_posix()
        if rel in ("js/data.js",):
            continue
        for line in read(path).splitlines():
            if re.search(r"slug\s*===\s*['\"]", line.split("//")[0]):
                hits += 1
    if hits:
        warn(f"物种特判仍有 {hits} 处（目标 0，见计划 C1）")

    # 6) 外推上限只有一个常量：interpSnap 的 kMax 必须传 KMAX，不能写字面量。
    #    以前花瓣写死 1.5、远端玩家/投射物写 1.6，同屏两种实体被拉到不同提前量，
    #    高移速下就是"花瓣被服务端往回拽"的观感差异。改这个值 = 改所有实体的跟手程度。
    for path in list(scripts) + [ROOT / "server.js"]:
        if not path.is_file():
            continue
        rel = path.relative_to(ROOT).as_posix()
        if rel == "js/net/interp.js":      # KMAX 自己的定义处
            continue
        for ln, line in enumerate(read(path).splitlines(), 1):
            code = line.split("//")[0]
            if re.search(r"interpSnap\s*\([^)]*,\s*\d+(?:\.\d+)?\s*\)", code):
                err(f"{rel}:{ln} interpSnap 的 kMax 用了字面量，请传 KMAX: {line.strip()}")
            if re.search(r"k\s*>\s*1\.\d+", code) and "KMAX" not in code:
                warn(f"{rel}:{ln} 手写了外推上限，请改用 KMAX: {line.strip()}")


def check_world_scripts() -> None:
    """服务端 WORLD_SCRIPTS 必须覆盖所有给 LocalServer.prototype 挂方法的模块。

    少一行 = 客户端正常、服务端首个玩家入服第一步就
    `TypeError: this._xxx is not a function` 整服崩（2026-12-27 js/net/ocean.js 事故）。
    """
    srv = ROOT / "server.js"
    if not srv.is_file():
        return
    text = read(srv)
    m = re.search(r"const WORLD_SCRIPTS\s*=\s*\[(.*?)\];", text, re.S)
    if not m:
        return
    listed = set(re.findall(r"'([^']+)'", m.group(1)))
    html = read(ROOT / "index.html")
    for sm in re.finditer(r'src="(js/[^"?]+)(?:\?v=[^"]*)?', html):
        rel = sm.group(1)
        p = ROOT / rel
        if not p.is_file():
            continue
        src = read(p)
        if "Object.assign(LocalServer.prototype" in src and rel not in listed:
            err(f"server.js WORLD_SCRIPTS 漏了 {rel}（它给 LocalServer.prototype 挂方法，服务端不加载会崩）")


def check_asset_ver() -> None:
    util = ROOT / "js" / "util.js"
    if not util.is_file():
        return
    m = re.search(r"ASSET_VER\s*=\s*(\d+)", read(util))
    if m:
        print(f"[info] ASSET_VER = {m.group(1)}")


def check_git() -> None:
    """提醒：改过的 js/css 是否同时改了 index.html 的版本号。"""
    try:
        out = subprocess.run(
            ["git", "status", "--porcelain"], cwd=str(ROOT),
            capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=15
        ).stdout
    except Exception:
        return
    # 只有【index.html 真的引用了的】js/css 才需要 bump ?v=。
    # server.js / server/*.js 这类 Node 端文件也在仓库根下、也是 .js，但它们从不被页面加载，
    # 以前会把它们算进来 -> 每次只改服务端都误报一条 warning。
    html = read(ROOT / "index.html")
    referenced = set()
    for m in re.finditer(r'(?:src|href)="([^"]+?)(?:\?v=[^"]*)?"', html):
        p = m.group(1)
        if p.endswith((".js", ".css")):
            referenced.add(p)
    changed = []
    for line in out.splitlines():
        path = line[3:].strip().strip('"')
        if path.endswith((".js", ".css")) and not path.startswith("dev/"):
            if path != "index.html" and path in referenced:
                changed.append(path)
    if changed and "index.html" not in out:
        warn("有页面引用的 js/css 改动但 index.html 未改动，确认是否漏 bump ?v=: " + ", ".join(changed))


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--strict", action="store_true", help="warning 也视为失败")
    args = ap.parse_args()

    scripts = check_index()
    check_globals(scripts)
    check_i18n(scripts)
    check_contracts(scripts)
    check_engine_rules(scripts)
    check_world_scripts()
    check_asset_ver()
    check_git()

    for w in warns:
        print("[WARN] " + w)
    for e in errors:
        print("[FAIL] " + e)
    print(f"\n检查完成: {len(scripts)} 个脚本，{len(errors)} 个错误，{len(warns)} 个警告")
    if errors:
        return 1
    return 1 if (args.strict and warns) else 0


if __name__ == "__main__":
    sys.exit(main())
