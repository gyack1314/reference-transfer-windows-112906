// 每个管理机/排程各自独立的确定性 ID 生成器（避免跨场景测试时编号互相污染）。
export function createIdGen(width = 4) {
  let n = 0;
  return (prefix) => `${prefix}-${String(++n).padStart(width, '0')}`;
}
