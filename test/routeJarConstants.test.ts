import test from "node:test";
import assert from "node:assert/strict";
import {
  bufferSource,
  listZipEntries,
  parseClassConstants,
  readZipEntryData,
} from "../src/routeJarConstants";
import { buildClassFile, buildJar } from "./routeJarFixtures";

test("class parser reads inlined static final String constants", () => {
  const classFile = buildClassFile("com/zhongan/demo/Constants$ServiceMappingPath", [
    ["SALE_ACTIVITY_CONFIG_SERVICE", "/api/v1/za-castle-archer-ms/saleActivityConfigService"],
    ["BASE_PATH", "/api/v1/za-castle-archer-ms/"],
  ]);
  const parsed = parseClassConstants(classFile);
  assert.equal(parsed?.internalName, "com/zhongan/demo/Constants$ServiceMappingPath");
  assert.equal(
    parsed?.fields.get("SALE_ACTIVITY_CONFIG_SERVICE"),
    "/api/v1/za-castle-archer-ms/saleActivityConfigService",
  );
  assert.equal(parsed?.fields.size, 2);
});

test("class parser rejects files that are not class files", () => {
  assert.equal(parseClassConstants(Buffer.from("not a class file at all")), undefined);
  assert.equal(parseClassConstants(Buffer.alloc(0)), undefined);
  assert.equal(parseClassConstants(buildClassFile("a/B", [["X", "y"]]).subarray(0, 40)), undefined);
});

test("zip reader lists and inflates stored and deflated jar entries", async () => {
  const classFile = buildClassFile("com/demo/Paths", [["API", "/api/v1"]]);
  const jar = buildJar([
    { name: "META-INF/MANIFEST.MF", data: Buffer.from("Manifest-Version: 1.0\n") },
    { name: "com/demo/Paths.class", data: classFile, deflate: true },
    { name: "notes.txt", data: Buffer.from("plain stored entry") },
  ]);

  const source = bufferSource(jar);
  const entries = await listZipEntries(source);
  assert.equal(entries?.size, 3);
  assert.ok(entries?.has("com/demo/Paths.class"));

  // 读取 deflate 条目并解析出 class 常量
  const classEntry = entries!.get("com/demo/Paths.class")!;
  assert.equal(classEntry.method, 8);
  const data = await readZipEntryData(source, classEntry);
  assert.equal(parseClassConstants(data!)?.fields.get("API"), "/api/v1");

  // 读取 stored 条目
  const notes = await readZipEntryData(source, entries!.get("notes.txt")!);
  assert.equal(notes?.toString("utf8"), "plain stored entry");
});

test("zip reader returns undefined for truncated archives", async () => {
  const jar = buildJar([{ name: "a.txt", data: Buffer.from("hello") }]);
  assert.equal(await listZipEntries(bufferSource(jar.subarray(0, jar.length - 30))), undefined);
  assert.equal(await listZipEntries(bufferSource(Buffer.alloc(4))), undefined);
});

test("zip reader falls back to the full tail when the archive carries a long comment", async () => {
  const jar = buildJar([{ name: "a.txt", data: Buffer.from("hello") }], { comment: "x".repeat(20_000) });
  const entries = await listZipEntries(bufferSource(jar));
  assert.ok(entries?.has("a.txt"));
  const data = await readZipEntryData(bufferSource(jar), entries!.get("a.txt")!);
  assert.equal(data?.toString("utf8"), "hello");
});
