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
