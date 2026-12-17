import type { ChangeStatus, FileNode } from '../types';
import type { IGitService } from './gitService';

/** 一条文件变更记录 */
export interface FileChange {
  status: ChangeStatus;
  path: string;
  oldPath?: string;
}

/**
 * 读取某个提交相对其第一父提交的文件变更。
 *
 * 合并提交只比较第一父（与 JetBrains 行为一致）：如果对每个父都展开，
 * 合并点会出现大量重复文件，反而干扰阅读。
 */
export async function listChangedFiles(
  git: IGitService,
  hash: string,
  parents: string[],
): Promise<FileChange[]> {
  const args =
    parents.length === 0
      ? // 根提交没有父，用 --root 让它与空树比较
        ['diff-tree', '--root', '--no-commit-id', '-r', '--name-status', '-z', hash]
      : ['diff-tree', '--no-commit-id', '-r', '--name-status', '-z', parents[0], hash];

  const out = await git.run(args);
  return parseNameStatus(out);
}

/**
 * 解析 --name-status -z 的输出。
 * NUL 分隔可以正确处理带空格、中文、引号的路径；
 * 记录形如 "A\0path\0" 或重命名的 "R100\0old\0new\0"。
 */
function parseNameStatus(out: string): FileChange[] {
  const tokens = out.split('\0');
  const changes: FileChange[] = [];
  let i = 0;

  while (i < tokens.length) {
    const status = tokens[i++];
    if (!status) continue;

    const code = status[0] as ChangeStatus;
    if (code === 'R' || code === 'C') {
      const oldPath = tokens[i++];
      const newPath = tokens[i++];
      if (!newPath) break;
      changes.push({ status: code, path: newPath, oldPath });
    } else {
      const path = tokens[i++];
      if (!path) break;
      changes.push({ status: code, path });
    }
  }

  return changes;
}

/** 把扁平变更列表构建成可渲染的目录树 */
export function buildFileTree(changes: FileChange[]): FileNode[] {
  const root: FileNode = { name: '', path: '', type: 'dir', children: [] };
  const dirIndex = new Map<FileNode, Map<string, FileNode>>();

  for (const change of changes) {
    const parts = change.path.split('/');
    let cursor = root;

    for (let i = 0; i < parts.length; i++) {
      const isLeaf = i === parts.length - 1;
      const name = parts[i];

      if (isLeaf) {
        cursor.children!.push({
          name,
          path: change.path,
          type: 'file',
          status: change.status,
          oldPath: change.oldPath,
        });
      } else {
        let subMap = dirIndex.get(cursor);
        if (!subMap) {
          subMap = new Map();
          dirIndex.set(cursor, subMap);
        }
        let dir = subMap.get(name);
        if (!dir) {
          const dirPath = parts.slice(0, i + 1).join('/');
          dir = { name, path: dirPath, type: 'dir', children: [] };
          cursor.children!.push(dir);
          subMap.set(name, dir);
        }
        cursor = dir;
      }
    }
  }

  return sortNodes(root.children!).map(foldSingleChain);
}

/**
 * 折叠只有一个子目录的链路（src → main → java → com），
 * 复刻 JetBrains 文件树的紧凑显示，减少无意义的层级占位。
 */
function foldSingleChain(node: FileNode): FileNode {
  if (node.type !== 'dir' || !node.children) return node;

  let name = node.name;
  let currentPath = node.path;
  let children = sortNodes(node.children).map(foldSingleChain);

  while (children.length === 1 && children[0].type === 'dir') {
    const only = children[0];
    name = `${name}/${only.name}`;
    currentPath = only.path;
    children = only.children ?? [];
  }

  return { name, path: currentPath, type: 'dir', children };
}

const COLLATOR = new Intl.Collator();

/** 目录在前、文件在后，同类按名称排序 */
function sortNodes(nodes: FileNode[]): FileNode[] {
  return nodes.slice().sort((a, b) => {
    if (a.type !== b.type) return a.type === 'dir' ? -1 : 1;
    return COLLATOR.compare(a.name, b.name);
  });
}
