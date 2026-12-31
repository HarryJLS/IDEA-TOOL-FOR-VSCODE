import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  classTargetsForRef,
  collectPreferredVersions,
  compareVersions,
  ExternalConstantResolver,
  parseMavenPom,
} from "../src/routeExternalConstants";
import { parseFileRoutes } from "../src/routeParsers";
import { collectConstantReferences, resolveWorkspaceRoutes } from "../src/routeSearch";
import { buildClassFile, buildJar } from "./routeJarFixtures";

const CLASS_PATH = "com/zhongan/demo/brain/constants/Constants$ServiceMappingPath";
const FIELD = "SALE_ACTIVITY_CONFIG_SERVICE";

/** 在临时目录里搭一个 Maven 布局的仓库，返回仓库根目录。 */
async function createRepository(
  t: { after: (fn: () => unknown) => void },
  versions: Array<{ version: string; value: string }>,
): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "route-jars-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  for (const { version, value } of versions) {
    const dir = path.join(root, "com", "zhongan", "demo-share", version);
    await fs.mkdir(dir, { recursive: true });
    const jar = buildJar([
      {
        name: `${CLASS_PATH}.class`,
        data: buildClassFile(CLASS_PATH, [[FIELD, value]]),
        deflate: true,
      },
    ]);
    await fs.writeFile(path.join(dir, `demo-share-${version}.jar`), jar);
  }
  return root;
}

test("reference expansion covers imports, static imports, qualified names and same-package classes", () => {
  assert.deepEqual(
    classTargetsForRef("Constants.ServiceMappingPath.SALE", {
      Constants: "com.zhongan.demo.brain.constants.Constants",
    }),
    [
      {
        internalClassName: "com/zhongan/demo/brain/constants/Constants$ServiceMappingPath",
        field: "SALE",
      },
    ],
  );
  // import static com.foo.Constants.*;
  assert.deepEqual(classTargetsForRef("SALE", { "*": "com.foo.Constants.*" }), [
    { internalClassName: "com/foo/Constants", field: "SALE" },
  ]);
  // import static com.foo.Constants.SALE;
  assert.deepEqual(classTargetsForRef("SALE", { SALE: "com.foo.Constants.SALE" }), [
    { internalClassName: "com/foo/Constants", field: "SALE" },
  ]);
  // 代码里直接写全限定名
  assert.deepEqual(classTargetsForRef("com.foo.Constants.SALE"), [
    { internalClassName: "com/foo/Constants", field: "SALE" },
  ]);
  // 同包内未导入的常量类
  assert.deepEqual(classTargetsForRef("Constants.SALE", undefined, "com.foo"), [
    { internalClassName: "com/foo/Constants", field: "SALE" },
  ]);
  // 没有导入也没有包名时不做猜测，避免错配到仓库里同名的其他类
  assert.deepEqual(classTargetsForRef("Constants.ServiceMappingPath.SALE"), []);
});

test("pom parsing interpolates properties and skips test scoped dependencies", () => {
  const pom = parseMavenPom(`<project>
  <properties><share.version>1.0.110</share.version></properties>
  <dependencies>
    <dependency>
      <groupId>com.zhongan</groupId>
      <artifactId>demo-share</artifactId>
      <version>\${share.version}</version>
    </dependency>
    <dependency>
      <groupId>junit</groupId>
      <artifactId>junit</artifactId>
      <version>4.13</version>
      <scope>test</scope>
    </dependency>
  </dependencies>
</project>`);
  assert.deepEqual(pom.dependencies.map((d) => d.artifactId), ["demo-share"]);
  const preferred = collectPreferredVersions([pom]);
  assert.equal(preferred.get("demo-share"), "1.0.110");
  assert.equal(preferred.has("junit"), false);
});

test("version comparison orders numeric segments naturally", () => {
  assert.ok(compareVersions("1.0.110", "1.0.9") > 0);
  assert.ok(compareVersions("1.0.9", "1.0.110") < 0);
  assert.equal(compareVersions("1.2.3", "1.2.3"), 0);
});

test("resolver prefers the version declared in the project pom", async (t) => {
  const root = await createRepository(t, [
    { version: "1.0.9", value: "/old/sale" },
    { version: "1.0.110", value: "/api/v1/saleActivityConfigService" },
  ]);
  const resolver = new ExternalConstantResolver({ repositories: [root], autoDiscover: false });
  resolver.setPreferredVersions(new Map([["demo-share", "1.0.110"]]));

  const result = await resolver.resolve([
    {
      ref: `Constants.ServiceMappingPath.${FIELD}`,
      aliases: { Constants: "com.zhongan.demo.brain.constants.Constants" },
    },
  ]);
  assert.equal(result[`Constants.ServiceMappingPath.${FIELD}`], "/api/v1/saleActivityConfigService");
  // 逐级后缀与全限定名同样登记，检索与复制走的是同一张表
  assert.equal(result[`ServiceMappingPath.${FIELD}`], "/api/v1/saleActivityConfigService");
  assert.equal(
    result[`com.zhongan.demo.brain.constants.Constants.ServiceMappingPath.${FIELD}`],
    "/api/v1/saleActivityConfigService",
  );
});

test("resolver falls back to the highest available version", async (t) => {
  const root = await createRepository(t, [
    { version: "1.0.9", value: "/old/sale" },
    { version: "1.0.110", value: "/new/sale" },
  ]);
  const resolver = new ExternalConstantResolver({ repositories: [root], autoDiscover: false });
  const result = await resolver.resolve([
    { ref: `Constants.ServiceMappingPath.${FIELD}`, aliases: { Constants: "com.zhongan.demo.brain.constants.Constants" } },
  ]);
  assert.equal(result[`Constants.ServiceMappingPath.${FIELD}`], "/new/sale");
});

test("resolver keeps unresolvable references untouched", async (t) => {
  const root = await createRepository(t, [{ version: "1.0.1", value: "/api" }]);
  const resolver = new ExternalConstantResolver({ repositories: [root], autoDiscover: false });
  // 没有导入信息时无法定位类，直接放弃解析
  assert.deepEqual(await resolver.resolve([{ ref: "Constants.ServiceMappingPath.SALE" }]), {});
  // 类存在但字段不存在
  assert.deepEqual(
    await resolver.resolve([
      { ref: "Constants.ServiceMappingPath.MISSING", aliases: { Constants: "com.zhongan.demo.brain.constants.Constants" } },
    ]),
    {},
  );
});

test("jar constants complete a Spring route declared with a dependency constant", async (t) => {
  const root = await createRepository(t, [
    { version: "1.0.110", value: "/api/v1/za-castle-archer-ms/saleActivityConfigService" },
  ]);
  const controller = `package com.zhongan.demo.controller;

import com.zhongan.demo.brain.constants.Constants;

@RestController
public class SaleActivityController {
    @RequestMapping(value = Constants.ServiceMappingPath.${FIELD} + "/queryCampaignById", method = RequestMethod.GET)
    public String queryCampaignById() { return ""; }
}`;
  const analysis = parseFileRoutes("/project/SaleActivityController.java", controller);
  const resolver = new ExternalConstantResolver({ repositories: [root], autoDiscover: false });

  // 没有外部常量时保留占位符
  const partial = resolveWorkspaceRoutes([analysis]);
  assert.equal(partial[0].fullPath, `/{${FIELD}}/queryCampaignById`);
  assert.equal(partial[0].partial, true);

  // 补齐 jar 常量后得到完整路径
  const external = await resolver.resolve(collectConstantReferences([analysis]));
  const routes = resolveWorkspaceRoutes([analysis], external);
  assert.equal(routes.length, 1);
  assert.equal(
    routes[0].fullPath,
    "/api/v1/za-castle-archer-ms/saleActivityConfigService/queryCampaignById",
  );
  assert.equal(routes[0].partial, undefined);
  assert.equal(routes[0].method, "GET");
});

/** 往仓库里塞若干与目标无关的 jar，模拟真实本地仓库的规模。 */
async function addNoiseJars(root: string, groupPath: string, count: number): Promise<void> {
  for (let i = 0; i < count; i++) {
    const directory = path.join(root, ...groupPath.split("/"), `noise-${i}`, "1.0.0");
    await fs.mkdir(directory, { recursive: true });
    const jar = buildJar([
      { name: `noise/Noise${i}.class`, data: buildClassFile(`noise/Noise${i}`, [["X", "/noise"]]) },
    ]);
    await fs.writeFile(path.join(directory, `noise-${i}-1.0.0.jar`), jar);
  }
}

const ALIAS_REQUEST = {
  ref: `Constants.ServiceMappingPath.${FIELD}`,
  aliases: { Constants: "com.zhongan.demo.brain.constants.Constants" },
};

test("resolver opens declared dependency jars first and skips scanning the whole repository", async (t) => {
  const root = await createRepository(t, [{ version: "1.0.110", value: "/api/v1/saleActivityConfigService" }]);
  await addNoiseJars(root, "org/noise", 30);
  const scanned: string[] = [];
  const resolver = new ExternalConstantResolver({
    repositories: [root],
    autoDiscover: false,
    onScanJar: (jar) => scanned.push(jar),
  });
  resolver.setPreferredDependencies([
    { groupId: "com.zhongan", artifactId: "demo-share", version: "1.0.110" },
  ]);

  const result = await resolver.resolve([ALIAS_REQUEST]);
  assert.equal(result[`Constants.ServiceMappingPath.${FIELD}`], "/api/v1/saleActivityConfigService");
  // 声明依赖的 jar 直接命中，不应再遍历仓库里的其他 jar
  assert.equal(scanned.length, 1);
  assert.match(scanned[0], /demo-share-1\.0\.110\.jar$/);
});

test("resolver scans the declared dependency directory when the version is managed by the parent pom", async (t) => {
  const root = await createRepository(t, [{ version: "1.0.110", value: "/api/managed" }]);
  await addNoiseJars(root, "org/noise", 30);
  const scanned: string[] = [];
  const resolver = new ExternalConstantResolver({
    repositories: [root],
    autoDiscover: false,
    onScanJar: (jar) => scanned.push(jar),
  });
  resolver.setPreferredDependencies([{ groupId: "com.zhongan", artifactId: "demo-share" }]);

  const result = await resolver.resolve([ALIAS_REQUEST]);
  assert.equal(result[`Constants.ServiceMappingPath.${FIELD}`], "/api/managed");
  assert.equal(scanned.length, 1);
});

test("resolver narrows scanning to the package prefix directory when no dependency is declared", async (t) => {
  const root = await createRepository(t, [{ version: "1.0.110", value: "/api/prefix" }]);
  await addNoiseJars(root, "org/noise", 30);
  const scanned: string[] = [];
  const resolver = new ExternalConstantResolver({
    repositories: [root],
    autoDiscover: false,
    onScanJar: (jar) => scanned.push(jar),
  });

  const result = await resolver.resolve([ALIAS_REQUEST]);
  assert.equal(result[`Constants.ServiceMappingPath.${FIELD}`], "/api/prefix");
  // 只应扫描与包名前缀一致的 groupId 目录（com/zhongan），不触碰 org/**
  assert.ok(
    scanned.every((jar) => jar.includes(`${path.sep}com${path.sep}zhongan${path.sep}`)),
    scanned.join("\n"),
  );
});

test("resolver falls back to a full scan when the class lives outside the package prefix", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "route-jars-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const directory = path.join(root, "legacy", "legacy-share", "1.0.0");
  await fs.mkdir(directory, { recursive: true });
  await fs.writeFile(
    path.join(directory, "legacy-share-1.0.0.jar"),
    buildJar([
      { name: `${CLASS_PATH}.class`, data: buildClassFile(CLASS_PATH, [[FIELD, "/api/legacy"]]), deflate: true },
    ]),
  );
  const scanned: string[] = [];
  const resolver = new ExternalConstantResolver({
    repositories: [root],
    autoDiscover: false,
    onScanJar: (jar) => scanned.push(jar),
  });

  const result = await resolver.resolve([ALIAS_REQUEST]);
  assert.equal(result[`Constants.ServiceMappingPath.${FIELD}`], "/api/legacy");
  assert.ok(scanned.some((jar) => jar.endsWith("legacy-share-1.0.0.jar")));
});

/** 创建独立的缓存目录，避免与仓库目录混在一起。 */
async function createCacheFile(t: { after: (fn: () => unknown) => void }): Promise<string> {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "route-cache-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return path.join(directory, "route-jar-index.json");
}

test("resolver reuses the persisted index in a new session without opening jars", async (t) => {
  const root = await createRepository(t, [{ version: "1.0.110", value: "/api/persisted" }]);
  const cacheFile = await createCacheFile(t);

  const firstSession: string[] = [];
  const resolverA = new ExternalConstantResolver({
    repositories: [root],
    autoDiscover: false,
    cacheFile,
    onScanJar: (jar) => firstSession.push(jar),
  });
  const first = await resolverA.resolve([ALIAS_REQUEST]);
  assert.equal(first[`Constants.ServiceMappingPath.${FIELD}`], "/api/persisted");
  assert.ok(firstSession.length > 0, "首次会话需要扫描仓库");

  const secondSession: string[] = [];
  const resolverB = new ExternalConstantResolver({
    repositories: [root],
    autoDiscover: false,
    cacheFile,
    onScanJar: (jar) => secondSession.push(jar),
  });
  const second = await resolverB.resolve([ALIAS_REQUEST]);
  assert.equal(second[`Constants.ServiceMappingPath.${FIELD}`], "/api/persisted");
  assert.equal(secondSession.length, 0, "新会话应直接复用落盘索引");
});

test("resolver rescans after invalidate and ignores an expired persisted index", async (t) => {
  const root = await createRepository(t, [{ version: "1.0.110", value: "/api/persisted" }]);
  const cacheFile = await createCacheFile(t);
  const opened: string[] = [];
  const resolver = new ExternalConstantResolver({
    repositories: [root],
    autoDiscover: false,
    cacheFile,
    onScanJar: (jar) => opened.push(jar),
  });
  await resolver.resolve([ALIAS_REQUEST]);
  assert.ok(opened.length > 0);

  resolver.invalidate();
  opened.length = 0;
  await resolver.resolve([ALIAS_REQUEST]);
  assert.ok(opened.length > 0, "invalidate 后应重新扫描仓库");

  const expired: string[] = [];
  const staleResolver = new ExternalConstantResolver({
    repositories: [root],
    autoDiscover: false,
    cacheFile,
    persistedTtlMs: 0,
    onScanJar: (jar) => expired.push(jar),
  });
  await staleResolver.resolve([ALIAS_REQUEST]);
  assert.ok(expired.length > 0, "过期缓存不应被复用");
});
