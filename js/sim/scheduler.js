// sim/scheduler.js — 固定步长累加器（全引擎唯一实现）
//
// 浏览器主循环、Node 服务器循环、单机回放全部走这里。
// 规则只有一条：**溢出丢弃，只保留不足一步的余量**。
// （旧版服务端 `steps===3` 时把 acc 清零、客户端保留一步，卡顿后两端会错拍。）
//
//   const s = createScheduler({ hz: 60, maxSteps: 3, maxDt: 0.25, onStep: (dt) => ... });
//   s.advance(nowSeconds);   // 每帧调用一次；返回本次推进的步数
//
// maxDt：单次真实间隔的封顶（切后台/掉帧）。maxSteps：单帧最多补几步。
function createScheduler(opts) {
  const o = opts || {};
  const dt = 1 / (o.hz || 60);
  const maxSteps = o.maxSteps || 3;
  const maxDt = o.maxDt || 0.25;
  const onStep = o.onStep || function () {};
  let acc = 0;
  let last = null;

  const api = {
    step: dt,
    lastDt: 0,            // 上一次 advance 实际吃进的时间（已按 maxDt 夹过），给帧率统计用
    reset() { acc = 0; last = null; },
    // nowSec：单调递增的秒。首次调用只记时间、不推进。
    // over = { maxSteps, maxDt } 可单次放宽（后台兜底一次只被叫醒一次，要把欠的时间补回来）。
    advance(nowSec, over) {
      const ms = (over && over.maxSteps) || maxSteps;
      const md = (over && over.maxDt) || maxDt;
      if (last == null) { last = nowSec; return 0; }
      let d = nowSec - last;
      last = nowSec;
      if (!(d > 0)) return 0;
      if (d > md) d = md;
      api.lastDt = d;
      acc += d;
      let n = 0;
      while (acc >= dt - 1e-9 && n < ms) {
        onStep(dt);
        acc -= dt;
        n++;
      }
      // 溢出丢弃：卡顿后不追赶，避免"螺旋补偿"；保留 <1 步余量，下一帧不会整段丢掉
      if (n >= ms) acc = Math.min(acc, dt * 0.999);
      return n;
    }
  };
  return api;
}
