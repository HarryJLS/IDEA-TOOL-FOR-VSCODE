import test from "node:test";
import assert from "node:assert/strict";
import { combineRouteExcludes, RouteIndex, RouteIndexSource, ROUTE_EXCLUDE_GLOBS, RouteScanCancelled } from "../src/routeIndex";

test("route exclusions flatten brace alternatives for older VS Code file search", () => {
  const excludes = combineRouteExcludes([...ROUTE_EXCLUDE_GLOBS, "**/{cache,generated}/**", "**/{web,api}/{build,out}/**"]);
  assert.ok(excludes.includes("**/node_modules/**"));
  assert.ok(excludes.includes("**/cache/**"));
  assert.ok(excludes.includes("**/generated/**"));
  assert.ok(excludes.includes("**/web/build/**"));
  assert.ok(excludes.includes("**/api/out/**"));
  assert.ok(!excludes.slice(1, -1).includes("{"));
  assert.equal(combineRouteExcludes(["**/{a,b{c,d}}/**"]), "{**/bd/**,**/a/**,**/bc/**}");
});

test("index refreshes changes, reuses cached parses and removes deleted files", async () => {
  const index = new RouteIndex();
  const files = new Map([
    ["/project/a.js", { version: "1", text: "app.get('/a', handler);" }],
    ["/project/b.js", { version: "1", text: "app.post('/b', handler);" }],
  ]);
  let reused = 0;
  const source: RouteIndexSource = {
    listFiles: async () => [...files.keys()].map((file) => ({ file, root: "/project" })),
    readFile: async (file, version) => {
      const data = files.get(file)!;
      if (data.version === version) { reused++; return { version }; }
      return data;
    },
  };
  const token = { isCancellationRequested: false };
  assert.equal((await index.scan(source, token)).routes.length, 2);
  assert.equal((await index.scan(source, token)).routes.length, 2);
  assert.equal(reused, 2);
  files.set("/project/a.js", { version: "2", text: "app.get('/changed', handler);" });
  files.delete("/project/b.js");
  assert.deepEqual((await index.scan(source, token)).routes.map((r) => r.path), ["/changed"]);
  index.clear();
  assert.equal((await index.scan(source, token)).routes.length, 1);
  assert.equal(reused, 2);
});

test("index isolates constants and service contexts across workspace roots", async () => {
  const data = new Map([
    ["/one/Paths.java", 'class Paths { static final String API = "/one"; }'],
    ["/two/Paths.java", 'class Paths { static final String API = "/two"; }'],
    ...["one", "two"].map((root) => [`/${root}/Controller.java`, '@RequestMapping(Paths.API) class Controller { @GetMapping("/users") public void users() {} }']),
  ]);
  const result = await new RouteIndex().scan({
    listFiles: async () => [...data.keys()].map((file) => ({ file, root: file.split("/")[1] })),
    readFile: async (file) => ({ version: "1", text: data.get(file)! }),
  }, { isCancellationRequested: false });
  assert.deepEqual(result.routes.map((r) => r.path).sort(), ["/one/users", "/two/users"]);
});

test("index upgrades placeholder routes with constants from another workspace root", async () => {
  const data = new Map([
    ["/share/Constants.java", 'package share; public class Constants { public class ServiceMappingPath { public static final String SALE = "/api/sale"; } }'],
    ["/app/SaleController.java", 'package app; public class SaleController { @RequestMapping(value = Constants.ServiceMappingPath.SALE + "/queryPlanCode", method = RequestMethod.POST) public void queryPlanCode() {} }'],
  ]);
  const result = await new RouteIndex().scan({
    listFiles: async () => [...data.keys()].map((file) => ({ file, root: file.split("/")[1] })),
    readFile: async (file) => ({ version: "1", text: data.get(file)! }),
  }, { isCancellationRequested: false });
  assert.deepEqual(result.routes.map((route) => `${route.method} ${route.path}`), ["POST /api/sale/queryPlanCode"]);
  assert.equal(result.routes[0].partial, undefined);
});

test("index reports bounded scans and skips unreadable files", async () => {
  const result = await new RouteIndex().scan({
    listFiles: async (limit) => {
      assert.equal(limit, 3);
      return ["a", "b", "c"].map((name) => ({ file: `/project/${name}.js`, root: "/project" }));
    },
    readFile: async (file) => {
      if (file.endsWith("b.js")) throw new Error("deleted during scan");
      return { version: "1", text: "app.get('/a', handler);" };
    },
  }, { isCancellationRequested: false }, 2);
  assert.equal(result.fileCount, 1);
  assert.equal(result.skippedCount, 1);
  assert.equal(result.limited, true);
  assert.equal(result.routes.length, 1);
});

test("cancelled scans cannot publish partial data or poison the cache", async () => {
  const index = new RouteIndex();
  const token = { isCancellationRequested: false };
  const source: RouteIndexSource = {
    listFiles: async () => [{ file: "/project/a.js", root: "/project" }],
    readFile: async () => {
      token.isCancellationRequested = true;
      return { version: "1", text: "app.get('/stale', handler);" };
    },
  };
  await assert.rejects(index.scan(source, token), RouteScanCancelled);
  const result = await index.scan({
    ...source,
    readFile: async (_file, cachedVersion) => {
      assert.equal(cachedVersion, undefined);
      return { version: "1", text: "app.get('/fresh', handler);" };
    },
  }, { isCancellationRequested: false });
  assert.equal(result.routes[0].path, "/fresh");
});
