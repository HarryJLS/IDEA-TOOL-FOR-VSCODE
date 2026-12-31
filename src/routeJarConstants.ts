import { inflateRawSync } from "node:zlib";
import type { FileHandle } from "node:fs/promises";

/**
 * 读取 jar（zip）条目与 .class 常量池的最小实现。
 *
 * 路由里的常量经常定义在工作区之外的 jar 依赖中（例如 `Constants.ServiceMappingPath.X`），
 * 只有编译产物里保留了 javac 内联后的字符串常量，因此这里直接解析 class 文件的
 * 常量池与字段 `ConstantValue` 属性，避免依赖 JDK 或反编译工具。
 *
 * 本模块不引用 `vscode`，只依赖 Node 内置的 `zlib` 与文件句柄，便于单元测试。
 */

const EOCD_SIGNATURE = 0x06054b50;
const ZIP64_EOCD_SIGNATURE = 0x06064b50;
const ZIP64_LOCATOR_SIGNATURE = 0x07064b50;
const CENTRAL_ENTRY_SIGNATURE = 0x02014b50;
const LOCAL_HEADER_SIGNATURE = 0x04034b50;
const CLASS_FILE_MAGIC = 0xcafebabe;

/** EOCD 注释最长 64KB，再留出 zip64 定位器与记录头的余量。 */
const MAX_TAIL_BYTES = 65_557 + 128;
/** 绝大多数 jar 的 EOCD 注释为空，先只读尾部 8KB 探测即可定位，找不到再退回完整尾部。 */
const TAIL_PROBE_BYTES = 8 * 1024;
/** 中央目录与单个条目的大小上限，避免异常 jar 触发超大内存分配。 */
const MAX_CENTRAL_DIRECTORY_BYTES = 64 * 1024 * 1024;
const MAX_ENTRY_BYTES = 16 * 1024 * 1024;

const CONSTANT_UTF8 = 1;
const CONSTANT_STRING = 8;

/** 随机读取的字节来源：磁盘文件句柄或内存 Buffer。 */
export interface ByteSource {
  readonly size: number;
  read(offset: number, length: number): Promise<Buffer>;
}

export interface ZipEntry {
  name: string;
  method: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
}

export interface ParsedClassConstants {
  /** 内部类名，例如 `com/zhongan/.../Constants$ServiceMappingPath`。 */
  internalName: string;
  /** 编译期可确定的 `static final String` 字段。 */
  fields: Map<string, string>;
}

/** 把内存 Buffer 包装成可随机读取的来源，测试与缓存场景使用。 */
export function bufferSource(buffer: Buffer): ByteSource {
  return {
    size: buffer.length,
    read: async (offset, length) => buffer.subarray(offset, Math.min(offset + length, buffer.length)),
  };
}

/** 把已打开的文件句柄包装成可随机读取的来源，扫描本地仓库时使用。 */
export function fileSource(handle: FileHandle, size: number): ByteSource {
  return {
    size,
    read: async (offset, length) => {
      const buffer = Buffer.alloc(length);
      const { bytesRead } = await handle.read(buffer, 0, length, offset);
      return bytesRead === length ? buffer : buffer.subarray(0, bytesRead);
    },
  };
}

/** 从尾部缓冲区中反向查找最后一个指定签名，兼容带注释的 EOCD。 */
function findLastSignature(tail: Buffer, signature: number): number {
  for (let i = tail.length - 4; i >= 0; i--) {
    if (tail.readUInt32LE(i) === signature) return i;
  }
  return -1;
}

/** zip64 场景下从 zip64 EOCD 记录中读取真实的条目数与中央目录位置。 */
async function readZip64DirectoryInfo(
  source: ByteSource,
  tail: Buffer,
  eocdIndex: number,
): Promise<{ totalEntries: number; directorySize: number; directoryOffset: number } | undefined> {
  const locatorIndex = eocdIndex - 20;
  if (locatorIndex < 0 || tail.readUInt32LE(locatorIndex) !== ZIP64_LOCATOR_SIGNATURE) return undefined;
  const recordOffset = Number(tail.readBigUInt64LE(locatorIndex + 8));
  if (!Number.isFinite(recordOffset) || recordOffset < 0 || recordOffset + 56 > source.size) return undefined;
  // 读取 zip64 EOCD 记录，取出条目总数与中央目录的偏移、长度
  const record = await source.read(recordOffset, 56);
  if (record.length < 56 || record.readUInt32LE(0) !== ZIP64_EOCD_SIGNATURE) return undefined;
  return {
    totalEntries: Number(record.readBigUInt64LE(32)),
    directorySize: Number(record.readBigUInt64LE(40)),
    directoryOffset: Number(record.readBigUInt64LE(48)),
  };
}

/** 解析中央目录，必要时从 extra 字段补齐 zip64 的尺寸与偏移。 */
function parseCentralDirectory(directory: Buffer): Map<string, ZipEntry> {
  const entries = new Map<string, ZipEntry>();
  let pos = 0;
  while (pos + 46 <= directory.length && directory.readUInt32LE(pos) === CENTRAL_ENTRY_SIGNATURE) {
    const method = directory.readUInt16LE(pos + 10);
    let compressedSize = directory.readUInt32LE(pos + 20);
    let uncompressedSize = directory.readUInt32LE(pos + 24);
    const nameLength = directory.readUInt16LE(pos + 28);
    const extraLength = directory.readUInt16LE(pos + 30);
    const commentLength = directory.readUInt16LE(pos + 32);
    let localHeaderOffset = directory.readUInt32LE(pos + 42);
    const nameStart = pos + 46;
    const name = directory.toString("utf8", nameStart, nameStart + nameLength);
    const extraStart = nameStart + nameLength;

    if (
      compressedSize === 0xffffffff ||
      uncompressedSize === 0xffffffff ||
      localHeaderOffset === 0xffffffff
    ) {
      // zip64 扩展字段按「未压缩大小、压缩大小、本地头偏移」的顺序覆盖 0xffffffff 占位值
      let cursor = extraStart;
      const extraEnd = extraStart + extraLength;
      while (cursor + 4 <= extraEnd) {
        const headerId = directory.readUInt16LE(cursor);
        const dataSize = directory.readUInt16LE(cursor + 2);
        let field = cursor + 4;
        if (headerId === 0x0001) {
          if (uncompressedSize === 0xffffffff && field + 8 <= extraEnd) {
            uncompressedSize = Number(directory.readBigUInt64LE(field));
            field += 8;
          }
          if (compressedSize === 0xffffffff && field + 8 <= extraEnd) {
            compressedSize = Number(directory.readBigUInt64LE(field));
            field += 8;
          }
          if (localHeaderOffset === 0xffffffff && field + 8 <= extraEnd) {
            localHeaderOffset = Number(directory.readBigUInt64LE(field));
            field += 8;
          }
          break;
        }
        cursor += 4 + dataSize;
      }
    }

    entries.set(name, { name, method, compressedSize, uncompressedSize, localHeaderOffset });
    pos = nameStart + nameLength + extraLength + commentLength;
  }
  return entries;
}

/** 列出 zip（jar）中的全部条目；文件损坏或格式不支持时返回 undefined。 */
export async function listZipEntries(source: ByteSource): Promise<Map<string, ZipEntry> | undefined> {
  if (source.size < 22) return undefined;
  // 只读取文件尾部定位 EOCD，避免为了找类把整个 jar 读进内存
  let tailLength = Math.min(source.size, TAIL_PROBE_BYTES);
  let tail = await source.read(source.size - tailLength, tailLength);
  let eocdIndex = findLastSignature(tail, EOCD_SIGNATURE);
  if (eocdIndex < 0 && tailLength < Math.min(source.size, MAX_TAIL_BYTES)) {
    // 带长注释的 jar：退回完整尾部再找一次
    tailLength = Math.min(source.size, MAX_TAIL_BYTES);
    tail = await source.read(source.size - tailLength, tailLength);
    eocdIndex = findLastSignature(tail, EOCD_SIGNATURE);
  }
  if (eocdIndex < 0) return undefined;

  let totalEntries = tail.readUInt16LE(eocdIndex + 10);
  let directorySize = tail.readUInt32LE(eocdIndex + 12);
  let directoryOffset = tail.readUInt32LE(eocdIndex + 16);
  if (totalEntries === 0xffff || directorySize === 0xffffffff || directoryOffset === 0xffffffff) {
    const zip64 = await readZip64DirectoryInfo(source, tail, eocdIndex);
    if (!zip64) return undefined;
    totalEntries = zip64.totalEntries;
    directorySize = zip64.directorySize;
    directoryOffset = zip64.directoryOffset;
  }
  if (
    directorySize <= 0 ||
    directorySize > MAX_CENTRAL_DIRECTORY_BYTES ||
    directoryOffset < 0 ||
    directoryOffset + directorySize > source.size
  ) {
    return undefined;
  }

  // 中央目录已经完全落在尾部缓冲里时直接解析，避免对同一个区域重复读盘
  const tailStart = source.size - tailLength;
  const directoryStartInTail = directoryOffset - tailStart;
  const directory =
    directoryStartInTail >= 0 && directoryStartInTail + directorySize <= tail.length
      ? tail.subarray(directoryStartInTail, directoryStartInTail + directorySize)
      : await source.read(directoryOffset, directorySize);
  const entries = parseCentralDirectory(directory);
  return entries.size ? entries : undefined;
}

/** 读取单个条目的解压后内容；不支持的压缩方式或数据损坏时返回 undefined。 */
export async function readZipEntryData(source: ByteSource, entry: ZipEntry): Promise<Buffer | undefined> {
  if (entry.compressedSize < 0 || entry.compressedSize > MAX_ENTRY_BYTES) return undefined;
  if (entry.localHeaderOffset < 0 || entry.localHeaderOffset + 30 > source.size) return undefined;
  // 本地文件头里的文件名与扩展字段长度可能与中央目录不同，必须重新读取
  const header = await source.read(entry.localHeaderOffset, 30);
  if (header.length < 30 || header.readUInt32LE(0) !== LOCAL_HEADER_SIGNATURE) return undefined;
  const nameLength = header.readUInt16LE(26);
  const extraLength = header.readUInt16LE(28);
  const dataOffset = entry.localHeaderOffset + 30 + nameLength + extraLength;
  if (dataOffset + entry.compressedSize > source.size) return undefined;
  const raw = await source.read(dataOffset, entry.compressedSize);
  if (raw.length < entry.compressedSize) return undefined;
  if (entry.method === 0) return raw;
  if (entry.method === 8) {
    try {
      return inflateRawSync(raw);
    } catch {
      return undefined;
    }
  }
  return undefined;
}

/** 解码 class 文件使用的 modified UTF-8（`0xC0 0x80` 表示 NUL）。 */
function decodeModifiedUtf8(buffer: Buffer, start: number, length: number): string {
  const end = start + length;
  if (end > buffer.length) return "";
  for (let i = start; i < end - 1; i++) {
    if (buffer[i] === 0xc0 && buffer[i + 1] === 0x80) {
      // 极少出现的 NUL 编码：复制一份去掉双字节序列再按 UTF-8 解码
      const filtered = Buffer.concat([buffer.subarray(start, i), buffer.subarray(i + 2, end)]);
      return filtered.toString("utf8");
    }
  }
  return buffer.toString("utf8", start, end);
}

interface ConstantPoolEntry {
  tag: number;
  utf8?: string;
  index?: number;
}

/**
 * 解析 .class 文件，提取编译期已确定的字符串常量字段。
 *
 * javac 会把 `BASE_PATH + "saleActivityConfigService"` 这类常量表达式内联进字段的
 * `ConstantValue` 属性，因此常量在 jar 里仍然是可直接读取的完整路径。
 */
export function parseClassConstants(buffer: Buffer): ParsedClassConstants | undefined {
  if (buffer.length < 24 || buffer.readUInt32BE(0) !== CLASS_FILE_MAGIC) return undefined;
  try {
    let pos = 8;
    const poolCount = buffer.readUInt16BE(pos);
    pos += 2;
    const pool: Array<ConstantPoolEntry | undefined> = new Array(poolCount);
    for (let i = 1; i < poolCount; i++) {
      const tag = buffer[pos++];
      switch (tag) {
        case CONSTANT_UTF8: {
          const length = buffer.readUInt16BE(pos);
          pos += 2;
          pool[i] = { tag, utf8: decodeModifiedUtf8(buffer, pos, length) };
          pos += length;
          break;
        }
        case 7:
        case CONSTANT_STRING:
        case 16:
        case 19:
        case 20:
          pool[i] = { tag, index: buffer.readUInt16BE(pos) };
          pos += 2;
          break;
        case 15:
          pool[i] = { tag };
          pos += 3;
          break;
        case 3:
        case 4:
        case 9:
        case 10:
        case 11:
        case 12:
        case 17:
        case 18:
          pool[i] = { tag };
          pos += 4;
          break;
        case 5:
        case 6:
          // long / double 占用两个常量池槽位
          pool[i] = { tag };
          pos += 8;
          i++;
          break;
        default:
          return undefined;
      }
    }

    pos += 2; // access_flags
    const thisClassIndex = buffer.readUInt16BE(pos);
    pos += 2;
    pos += 2; // super_class
    const interfaceCount = buffer.readUInt16BE(pos);
    pos += 2 + interfaceCount * 2;
    const fieldCount = buffer.readUInt16BE(pos);
    pos += 2;

    const fields = new Map<string, string>();
    for (let f = 0; f < fieldCount; f++) {
      pos += 2; // field access_flags
      const nameIndex = buffer.readUInt16BE(pos);
      pos += 2;
      const descriptorIndex = buffer.readUInt16BE(pos);
      pos += 2;
      const attributeCount = buffer.readUInt16BE(pos);
      pos += 2;
      let constantValueIndex = -1;
      for (let a = 0; a < attributeCount; a++) {
        const attributeNameIndex = buffer.readUInt16BE(pos);
        pos += 2;
        const attributeLength = buffer.readUInt32BE(pos);
        pos += 4;
        if (pool[attributeNameIndex]?.utf8 === "ConstantValue" && attributeLength === 2) {
          constantValueIndex = buffer.readUInt16BE(pos);
        }
        pos += attributeLength;
      }
      const descriptor = pool[descriptorIndex]?.utf8;
      const fieldName = pool[nameIndex]?.utf8;
      if (descriptor !== "Ljava/lang/String;" || !fieldName || constantValueIndex <= 0) continue;
      const constantValue = pool[constantValueIndex];
      if (constantValue?.tag !== CONSTANT_STRING || constantValue.index === undefined) continue;
      const value = pool[constantValue.index]?.utf8;
      if (value !== undefined) fields.set(fieldName, value);
    }

    const thisClass = pool[thisClassIndex];
    const internalName = thisClass?.index !== undefined ? pool[thisClass.index]?.utf8 : undefined;
    if (!internalName) return undefined;
    return { internalName, fields };
  } catch {
    // 截断或非标准 class 文件：按「无外部常量」处理，不影响工作区内的路由解析
    return undefined;
  }
}
