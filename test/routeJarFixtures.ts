import { deflateRawSync } from "node:zlib";

/**
 * 测试用的最小 .class / jar 构造器：避免依赖 JDK 或外部工具，保证 CI 可复现。
 */

class ConstantPool {
  private readonly entries: Buffer[] = [];
  private readonly utf8Indexes = new Map<string, number>();
  private next = 1;

  utf8(value: string): number {
    const cached = this.utf8Indexes.get(value);
    if (cached !== undefined) return cached;
    const bytes = Buffer.from(value, "utf8");
    const entry = Buffer.alloc(3 + bytes.length);
    entry.writeUInt8(1, 0);
    entry.writeUInt16BE(bytes.length, 1);
    bytes.copy(entry, 3);
    this.entries.push(entry);
    const index = this.next++;
    this.utf8Indexes.set(value, index);
    return index;
  }

  classRef(nameIndex: number): number {
    const entry = Buffer.alloc(3);
    entry.writeUInt8(7, 0);
    entry.writeUInt16BE(nameIndex, 1);
    this.entries.push(entry);
    return this.next++;
  }

  stringRef(utf8Index: number): number {
    const entry = Buffer.alloc(3);
    entry.writeUInt8(8, 0);
    entry.writeUInt16BE(utf8Index, 1);
    this.entries.push(entry);
    return this.next++;
  }

  get count(): number {
    return this.next;
  }

  toBuffer(): Buffer {
    return Buffer.concat(this.entries);
  }
}

/** 构造只含 `static final String` 字段的最小 class 文件。 */
export function buildClassFile(internalName: string, fields: Array<[string, string]>): Buffer {
  const pool = new ConstantPool();
  const thisClassIndex = pool.classRef(pool.utf8(internalName));
  const descriptorIndex = pool.utf8("Ljava/lang/String;");
  const constantValueAttributeIndex = pool.utf8("ConstantValue");

  const fieldBuffers = fields.map(([name, value]) => {
    const nameIndex = pool.utf8(name);
    const valueIndex = pool.stringRef(pool.utf8(value));
    const field = Buffer.alloc(8 + 2 + 4 + 2);
    field.writeUInt16BE(0x0019, 0); // public static final
    field.writeUInt16BE(nameIndex, 2);
    field.writeUInt16BE(descriptorIndex, 4);
    field.writeUInt16BE(1, 6); // attribute_count
    field.writeUInt16BE(constantValueAttributeIndex, 8);
    field.writeUInt32BE(2, 10); // attribute_length
    field.writeUInt16BE(valueIndex, 14);
    return field;
  });

  const header = Buffer.alloc(8);
  header.writeUInt32BE(0xcafebabe, 0);
  header.writeUInt16BE(0, 4);
  header.writeUInt16BE(52, 6);

  const poolCount = Buffer.alloc(2);
  poolCount.writeUInt16BE(pool.count, 0);

  const body = Buffer.alloc(10);
  body.writeUInt16BE(0x0021, 0); // access_flags
  body.writeUInt16BE(thisClassIndex, 2);
  body.writeUInt16BE(0, 4); // super_class
  body.writeUInt16BE(0, 6); // interfaces_count
  body.writeUInt16BE(fields.length, 8);

  const tail = Buffer.alloc(4);
  tail.writeUInt16BE(0, 0); // methods_count
  tail.writeUInt16BE(0, 2); // attributes_count

  return Buffer.concat([header, poolCount, pool.toBuffer(), body, ...fieldBuffers, tail]);
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let value = i;
    for (let bit = 0; bit < 8; bit++) {
      value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    }
    table[i] = value >>> 0;
  }
  return table;
})();

function crc32(buffer: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

export interface JarEntryFixture {
  name: string;
  data: Buffer;
  deflate?: boolean;
}

/** 构造最小 jar（zip）：支持 stored 与 deflate 两种条目，可选 EOCD 注释。 */
export function buildJar(
  entries: readonly JarEntryFixture[],
  options: { comment?: string } = {},
): Buffer {
  const chunks: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBytes = Buffer.from(entry.name, "utf8");
    const stored = entry.deflate ? deflateRawSync(entry.data) : entry.data;
    const method = entry.deflate ? 8 : 0;
    const checksum = crc32(entry.data);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(stored.length, 18);
    local.writeUInt32LE(entry.data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    local.writeUInt16LE(0, 28);
    chunks.push(local, nameBytes, stored);

    const centralEntry = Buffer.alloc(46);
    centralEntry.writeUInt32LE(0x02014b50, 0);
    centralEntry.writeUInt16LE(20, 4);
    centralEntry.writeUInt16LE(20, 6);
    centralEntry.writeUInt16LE(0, 8);
    centralEntry.writeUInt16LE(method, 10);
    centralEntry.writeUInt32LE(checksum, 16);
    centralEntry.writeUInt32LE(stored.length, 20);
    centralEntry.writeUInt32LE(entry.data.length, 24);
    centralEntry.writeUInt16LE(nameBytes.length, 28);
    centralEntry.writeUInt16LE(0, 30);
    centralEntry.writeUInt16LE(0, 32);
    centralEntry.writeUInt16LE(0, 34);
    centralEntry.writeUInt16LE(0, 36);
    centralEntry.writeUInt32LE(0, 38);
    centralEntry.writeUInt32LE(offset, 42);
    central.push(centralEntry, nameBytes);

    offset += local.length + nameBytes.length + stored.length;
  }

  const directory = Buffer.concat(central);
  const comment = Buffer.from(options.comment ?? "", "utf8");
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(directory.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(comment.length, 20);
  return Buffer.concat([...chunks, directory, eocd, comment]);
}
