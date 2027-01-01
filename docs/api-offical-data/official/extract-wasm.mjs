// extract-wasm.mjs — 从 florr.io 官方 client.wasm 直接导出数值数据（零依赖 Node 22+）
//
// 原理：官方客户端把花瓣/怪物/天赋数据编译进了 wasm，并在导出表里暴露了工具函数
// （client.js 会把它们挂到 Module._Util_GetPetals / _Util_GetMobs / _Util_GetTalents /
//  _Util_GetAssemblerMatrix 上）。这些函数的混淆名每个 build 都会变，所以本脚本先从
// client.js 源码里按 `._Util_GetPetals=e.$a` 这类绑定反查出真正的 wasm 导出名，
// 再用最小桩导入实例化 wasm（不跑浏览器、不联网、不启动游戏），调用构造函数与导出函数，
// 读取它们返回的 NUL 结尾 UTF-8 字符串。
//
// 返回值都是 JSON Lines（一行一个 JSON 对象），原样保留官方字段；派生字段在 sync.mjs 里做。
//
// 用法（一般由 sync.mjs 调用）：
//   import { extractOfficialData } from './extract-wasm.mjs';

const utf8 = new TextDecoder('utf8');

function readLeb(bytes, state) {
  let value = 0, shift = 0;
  for (;;) {
    const byte = bytes[state.p++];
    value += (byte & 127) * 2 ** shift;
    if (!(byte & 128)) return value;
    shift += 7;
    if (shift > 35) throw new Error('wasm: 非法 LEB128');
  }
}

function sectionMap(bytes) {
  const p = { p: 8 };
  const secs = {};
  while (p.p < bytes.length) {
    const id = bytes[p.p++];
    const size = readLeb(bytes, p);
    secs[id] = { start: p.p, end: p.p + size };
    p.p += size;
  }
  return secs;
}

// 只解析导入函数的签名（判断返回值是不是 i64，i64 桩函数必须返回 BigInt）
export function parseWasmImports(bytes) {
  const secs = sectionMap(bytes);
  const p = { p: secs[1].start };
  const typeCount = readLeb(bytes, p);
  const types = [];
  for (let i = 0; i < typeCount; i++) {
    const form = bytes[p.p++];
    if (form !== 0x60) throw new Error('wasm: 未知类型段');
    const np = readLeb(bytes, p);
    const params = [];
    for (let j = 0; j < np; j++) params.push(bytes[p.p++]);
    const nr = readLeb(bytes, p);
    const results = [];
    for (let j = 0; j < nr; j++) results.push(bytes[p.p++]);
    types.push({ params, results });
  }
  const q = { p: secs[2].start };
  const n = readLeb(bytes, q);
  const imports = [];
  for (let i = 0; i < n; i++) {
    const ml = readLeb(bytes, q);
    const module = utf8.decode(bytes.subarray(q.p, q.p + ml)); q.p += ml;
    const nl = readLeb(bytes, q);
    const name = utf8.decode(bytes.subarray(q.p, q.p + nl)); q.p += nl;
    const kind = bytes[q.p++];
    if (kind === 0) {
      const ti = readLeb(bytes, q);
      const t = types[ti];
      imports.push({ module, name, kind: 'func', params: t.params, results: t.results });
    } else if (kind === 1) {
      q.p++;
      const flags = readLeb(bytes, q);
      if (flags & 1) { const mn = readLeb(bytes, q); q.p += mn * 16; } else readLeb(bytes, q);
    } else if (kind === 2) {
      const flags = readLeb(bytes, q);
      if (flags & 1) { const mn = readLeb(bytes, q); q.p += mn * 16; } else readLeb(bytes, q);
    } else if (kind === 3) {
      q.p += 2;
    } else if (kind === 4) {
      readLeb(bytes, q); readLeb(bytes, q);
    } else {
      throw new Error('wasm: 未知导入类型 ' + kind);
    }
  }
  return imports;
}

// 从 client.js 源码里反查 wasm 导出名（每个 build 的混淆名不同，不能写死）
export function resolveExports(jsText) {
  const grab = (util) => {
    const re = new RegExp('\\._Util_' + util + '\\s*=\\s*[A-Za-z0-9_$]+\\s*\\.\\s*([A-Za-z0-9_$]+)');
    const m = re.exec(jsText);
    if (!m) throw new Error('client.js 里找不到 _Util_' + util + ' 的导出绑定');
    return m[1];
  };
  // 初始化：client.js 里是 `va||(fb.Ra(),cd(a))`，Ra 就是 wasm 构造函数入口
  let ctor = null;
  const cm = /fb\.([A-Za-z0-9_$]+)\(\)\s*,\s*cd\(/.exec(jsText)
    || /va\s*\|\|\s*\(\s*fb\.([A-Za-z0-9_$]+)\(\)/.exec(jsText);
  if (cm) ctor = cm[1];
  return {
    ctor,
    getPetals: grab('GetPetals'),
    getMobs: grab('GetMobs'),
    getTalents: grab('GetTalents'),
    getAssemblerMatrix: grab('GetAssemblerMatrix'),
    calculateDropChance: (() => {
      try { return grab('CalculateDropChance'); } catch (e) { return null; }
    })(),
  };
}

function readCString(memory, ptr) {
  if (!ptr) throw new Error('wasm 导出函数返回了空指针');
  const u8 = new Uint8Array(memory.buffer);
  if (ptr < 0 || ptr >= u8.length) throw new Error('wasm 返回指针越界: ' + ptr);
  let end = ptr;
  while (end < u8.length && u8[end] !== 0) end++;
  if (end >= u8.length) throw new Error('wasm 返回的字符串没有 NUL 结尾');
  return utf8.decode(u8.subarray(ptr, end));
}

async function extractOnce(wasmModule, exportsMap, imports, memoryName, verbose) {
  const importObj = {};
  const called = new Map();
  for (const imp of imports) {
    if (!importObj[imp.module]) importObj[imp.module] = {};
    const isI64 = imp.results.length === 1 && imp.results[0] === 0x7e;
    importObj[imp.module][imp.name] = (...args) => {
      called.set(imp.name, (called.get(imp.name) || 0) + 1);
      if (verbose && called.get(imp.name) <= 2) {
        console.log('[import]', imp.module + '.' + imp.name, '(' + imp.params.map((x) => ({ 0x7f: 'i32', 0x7e: 'i64', 0x7d: 'f32', 0x7c: 'f64' }[x] || x)).join(',') + ')', args.join(','));
      }
      // 运行时只用到少量与本地化/环境/日志相关的导入；数值导出不依赖它们，返回 0 即可。
      return isI64 ? 0n : 0;
    };
  }
  const instance = await WebAssembly.instantiate(wasmModule, importObj);
  const ex = instance.exports;
  if (exportsMap.ctor) {
    if (typeof ex[exportsMap.ctor] !== 'function') throw new Error('wasm 里没有构造函数导出: ' + exportsMap.ctor);
    ex[exportsMap.ctor]();
  }
  const call = (name) => {
    if (!ex[name]) throw new Error('wasm 里没有导出: ' + name);
    const ptr = ex[name]();
    if (typeof ptr !== 'number') throw new Error('导出 ' + name + ' 没返回指针');
    return readCString(ex[memoryName], ptr);
  };
  const out = {
    petals: call(exportsMap.getPetals),
    mobs: call(exportsMap.getMobs),
    talents: call(exportsMap.getTalents),
    assembler: call(exportsMap.getAssemblerMatrix),
  };
  return { out, called };
}

// 把一行一个 JSON 对象的文本解析成数组，同时校验每一行都能 parse
export function parseJsonl(text, label) {
  const lines = String(text).replace(/^\uFEFF/, '').split(/\r?\n/).filter((l) => l.trim().length > 0);
  return lines.map((line, i) => {
    try { return JSON.parse(line); }
    catch (e) { throw new Error(label + ' 第 ' + (i + 1) + ' 行不是合法 JSON: ' + e.message); }
  });
}

/**
 * @param {object} opts
 * @param {Uint8Array} opts.wasmBytes
 * @param {string} opts.jsText      client.js 源码（用来反查导出名）
 * @param {boolean} [opts.verifyTwice=true] 跑两遍要求逐字节一致
 * @param {boolean} [opts.verbose]
 */
export async function extractOfficialData(opts) {
  const { wasmBytes, jsText, verifyTwice = true, verbose = false } = opts;
  const imports = parseWasmImports(wasmBytes);
  const exportsMap = resolveExports(jsText);
  const wasmModule = await WebAssembly.compile(wasmBytes);
  // 内存导出的混淆名也每个 build 不同，按 kind 找
  const memExp = WebAssembly.Module.exports(wasmModule).find((e) => e.kind === 'memory');
  if (!memExp) throw new Error('wasm 没有导出 memory');
  const memoryName = memExp.name;
  const first = await extractOnce(wasmModule, exportsMap, imports, memoryName, verbose);
  if (verifyTwice) {
    const second = await extractOnce(wasmModule, exportsMap, imports, memoryName, false);
    for (const key of ['petals', 'mobs', 'talents', 'assembler']) {
      if (first.out[key] !== second.out[key]) throw new Error('两次提取结果不一致（' + key + '），已中止');
    }
  }
  const parsed = {
    petals: parseJsonl(first.out.petals, 'petals'),
    mobs: parseJsonl(first.out.mobs, 'mobs'),
    talents: parseJsonl(first.out.talents, 'talents'),
  };
  let assembler = null;
  try { assembler = JSON.parse(first.out.assembler); } catch (e) { assembler = first.out.assembler; }
  return {
    raw: first.out,
    parsed,
    assembler,
    meta: {
      exports: exportsMap,
      memoryExport: memoryName,
      imports: imports.map((i) => i.module + '.' + i.name),
      importsCalled: Object.fromEntries(first.called),
    },
  };
}
