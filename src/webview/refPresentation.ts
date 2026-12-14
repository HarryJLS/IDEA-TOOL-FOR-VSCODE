import type { BranchRef } from '../types';

export interface RefIndex {
  byName: Map<string, boolean>;
  remotePrefixes: Set<string>;
}

/** 预先建立分支名与远程前缀索引，避免在虚拟列表滚动渲染时反复线性扫描全部分支 */
export function createRefIndex(branches: readonly BranchRef[]): RefIndex {
  const byName = new Map<string, boolean>();
  const remotePrefixes = new Set<string>();
  for (const branch of branches) {
    if (!byName.has(branch.name)) {
      byName.set(branch.name, branch.isRemote);
    }
    if (branch.isRemote) {
      const slash = branch.name.indexOf('/');
      remotePrefixes.add(slash >= 0 ? branch.name.slice(0, slash) : branch.name);
    }
  }
  return { byName, remotePrefixes };
}

/** O(1) 版本的分支标签样式分类，供高频渲染的虚拟列表使用 */
export function refPresentationFromIndex(ref: string, index: RefIndex): { text: string; kind: string } {
  if (ref === 'HEAD' || ref.startsWith('HEAD -> ')) return { text: 'HEAD', kind: 'head' };
  if (ref.startsWith('tag: ')) return { text: ref.slice(5), kind: 'tag' };
  const known = index.byName.get(ref);
  if (known !== undefined) {
    return { text: ref, kind: known ? 'remote' : 'branch' };
  }
  const slash = ref.indexOf('/');
  const isRemote = slash > 0 && index.remotePrefixes.has(ref.slice(0, slash));
  return { text: ref, kind: isRemote ? 'remote' : 'branch' };
}

/** JetBrains Log：HEAD 黄色、本地绿色、远程紫色。名称中的斜杠不代表远程分支。 */
export function refPresentation(ref: string, branches: BranchRef[]): { text: string; kind: string } {
  return refPresentationFromIndex(ref, createRefIndex(branches));
}
