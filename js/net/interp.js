// net/interp.js — 快照位置插值（唯一实现）
//
// 视图实体约定字段：
//   px / py   上一个权威点（快照到达时的起点）
//   tx / ty   当前权威点（本段的目标）
//   bt        本段已用时间（秒）
//   bdur      本段总时长（缺省用 defaultDur）
//
// 语义：按【时间】从上一个权威点线性走到当前权威点。
//   kMax = 1     -> 到点即停，不外推（花瓣用这个）
//   kMax = 1.6   -> 允许少量外推补帧，快照迟到时不至于停住（远端玩家 / 投射物）
// 返回实际使用的 k，调用方需要时可用于别的插值（如朝向）。
//
// 注意：不要用 performance.now() 当基准 —— 同一渲染帧里连跑 2~3 步时它完全相同，
// 插值不前进，表现为"一半步数 0 位移、下一帧补两步"。这里用累加的 dt。
function interpSnap(view, dt, defaultDur, kMax) {
  if (!view) return 0;
  const dur = (view.bdur > 0) ? view.bdur : ((defaultDur > 0) ? defaultDur : SNAP_DT);
  view.bt = (view.bt || 0) + dt;
  let k = view.bt / dur;
  const cap = (kMax > 0) ? kMax : 1;
  if (k > cap) k = cap;
  view.blend = k;
  view.x = view.px + (view.tx - view.px) * k;
  view.y = view.py + (view.ty - view.py) * k;
  return k;
}

// 压入一个新的权威点：起点 = 上一条权威点（不是当前渲染位置 —— 否则形成反馈环，会绕着抖）。
// 返回 view。
function interpPush(view, x, y, dur) {
  if (!view) return view;
  view.px = (view.tx == null) ? x : view.tx;
  view.py = (view.ty == null) ? y : view.ty;
  view.tx = x; view.ty = y;
  view.bt = 0;
  view.bdur = (dur > 0) ? dur : SNAP_DT;
  return view;
}
