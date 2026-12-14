import type { Commit, GraphInfo, GraphLine } from '../types';

/** 色板长度，必须与 Webview 前端 PALETTE 数组长度一致 */
export const GRAPH_COLOR_COUNT = 8;

/**
 * 提交图谱（lane）布局算法。
 *
 * 设计要点：
 * - 有状态：每加载一页都从上一页的 lane 状态继续，保证分页后连线不中断；
 * - 依赖 git log 的顺序性质：父提交必然出现在子提交之后（由 --date-order 保证），
 *   因此只需维护「每条 lane 正在等待哪个 hash」即可增量推进；
 * - 纯计算、无 IO，单页 200 条的开销在亚毫秒级。
 */
export class GraphLayout {
  /** 每条 lane 期待的提交 hash，null 表示空闲 */
  private lanes: Array<string | null> = [];
  /** 每条 lane 的颜色索引 */
  private colors: number[] = [];
  /** 颜色分配游标，保证相邻分支颜色尽量不同 */
  private colorSeq = 0;

  /** 切换分支/刷新时重置，否则新旧历史会串线 */
  reset(): void {
    this.lanes = [];
    this.colors = [];
    this.colorSeq = 0;
  }

  /**
   * 计算一行 graph 并推进内部状态。
   * 必须严格按 git log 返回顺序依次调用。
   */
  add(commit: Commit): GraphInfo {
    // 本行开始时的 lane 快照：绘制「从上方进入本行」的线必须基于快照，
    // 因为下面的逻辑会就地修改 lanes。
    const startLanes = this.lanes.slice();
    const startColors = this.colors.slice();
    const lines: GraphLine[] = [];

    // 1. 定位本提交节点所在 lane。
    //    找不到说明它是新出现的线头（分支头，或本页的第一条）。
    let nodeLane = startLanes.indexOf(commit.hash);
    if (nodeLane === -1) {
      nodeLane = this.firstFreeLane();
      this.colors[nodeLane] = this.colorSeq++ % GRAPH_COLOR_COUNT;
    }

    // 2. 绘制从上边界进入本行的线。
    //    若某条 lane 也在等待本提交，说明它是合并进来的一支，画斜线汇入节点。
    for (let i = 0; i < startLanes.length; i++) {
      const hash = startLanes[i];
      if (hash === null || i === nodeLane) continue;
      if (hash === commit.hash) {
        lines.push({ lane: i, color: startColors[i], fromY: 0, toLane: nodeLane, toY: 0.5 });
      } else {
        // 与本次提交无关的分支，竖直穿过本行
        lines.push({ lane: i, color: startColors[i], fromY: 0, toLane: i, toY: 1 });
      }
    }

    // 3. 汇入的 lane 到此结束，释放掉
    for (let i = 0; i < startLanes.length; i++) {
      if (i !== nodeLane && startLanes[i] === commit.hash) {
        this.lanes[i] = null;
      }
    }

    const nodeColor = this.colors[nodeLane];
    const parents = commit.parents;

    // 4. 处理父提交：决定从这个节点往下要连出几条线
    if (parents.length === 0) {
      // 根提交，lane 终止
      this.lanes[nodeLane] = null;
    } else {
      // 第一个父提交优先继承当前 lane，避免线条无谓地拐弯
      const firstLane = this.lanes.indexOf(parents[0]);
      if (firstLane === -1) {
        // 父提交尚未被任何 lane 等待，当前 lane 继续向下等它
        this.lanes[nodeLane] = parents[0];
        lines.push({ lane: nodeLane, color: nodeColor, fromY: 0.5, toLane: nodeLane, toY: 1 });
      } else if (firstLane === nodeLane) {
        lines.push({ lane: nodeLane, color: nodeColor, fromY: 0.5, toLane: nodeLane, toY: 1 });
      } else {
        // 父提交已在别的 lane 上，当前 lane 画斜线并合并过去
        lines.push({ lane: nodeLane, color: nodeColor, fromY: 0.5, toLane: firstLane, toY: 1 });
        this.lanes[nodeLane] = null;
      }

      // 其余父提交（合并提交）：每个额外父各占一条 lane
      for (let k = 1; k < parents.length; k++) {
        let lane = this.lanes.indexOf(parents[k]);
        if (lane === -1) {
          lane = this.firstFreeLane();
          this.lanes[lane] = parents[k];
          this.colors[lane] = this.colorSeq++ % GRAPH_COLOR_COUNT;
        }
        lines.push({ lane: nodeLane, color: this.colors[lane], fromY: 0.5, toLane: lane, toY: 1 });
      }
    }

    // 本行渲染宽度要在裁剪空 lane 之前统计，否则尾部的线会被截断
    let laneCount = Math.max(this.lanes.length, nodeLane + 1);
    for (const l of lines) {
      laneCount = Math.max(laneCount, l.lane + 1, l.toLane + 1);
    }

    this.trim();

    return { nodeLane, nodeColor, laneCount, lines };
  }

  /** 取第一个空闲 lane，没有就扩展一条 */
  private firstFreeLane(): number {
    const idx = this.lanes.indexOf(null);
    if (idx !== -1) {
      this.colors[idx] = 0;
      return idx;
    }
    this.lanes.push(null);
    this.colors.push(0);
    return this.lanes.length - 1;
  }

  /** 裁掉尾部连续的空 lane，避免列表被历史残留的空白撑宽 */
  private trim(): void {
    while (this.lanes.length > 0 && this.lanes[this.lanes.length - 1] === null) {
      this.lanes.pop();
      this.colors.pop();
    }
  }
}
