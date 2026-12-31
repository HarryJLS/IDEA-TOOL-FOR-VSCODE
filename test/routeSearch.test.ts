import test from "node:test";
import assert from "node:assert/strict";
import { parseFileRoutes } from "../src/routeParsers";
import { joinRoutePaths, matchRoutes, parseRouteQuery, resolveWorkspaceRoutes, RouteEntry } from "../src/routeSearch";

function index(files: Record<string, string>) {
  return resolveWorkspaceRoutes(Object.entries(files).map(([file, text]) => parseFileRoutes(`/project/${file}`, text)));
}

test("Spring joins controller, method, cross-file constant and service context paths", () => {
  const routes = index({
    "src/main/resources/application.yml": "server:\n  servlet:\n    context-path: /service\n",
    "ApiPaths.java": 'class ApiPaths { static final String ROOT = "/api/v1"; }',
    "UserController.java": `@RestController
@RequestMapping(ApiPaths.ROOT + "/users")
public class UserController {
  @GetMapping("/{id}")
  public User getUser() { return null; }
  @RequestMapping(path = {"/create", "/new"}, method = {RequestMethod.POST, RequestMethod.PUT})
  public void create() {}
}`,
  });
  assert.equal(routes.length, 5);
  const get = routes.find((r) => r.method === "GET")!;
  assert.equal(get.fullPath, "/service/api/v1/users/{id}");
  assert.equal(get.handler, "getUser");
  assert.equal(get.line, 3);
  assert.equal(matchRoutes(routes, "GET https://localhost:8080/service/api/v1/users/42?name=test#fragment")[0].route, get);
  assert.equal(matchRoutes(routes, "/api/v1/users/42")[0].route, get);
});

test("Spring preserves every class path alternative when one uses a cross-file constant", () => {
  const routes = index({
    "Paths.java": 'class Paths { static final String API = "/api"; }',
    "Controller.java": '@RequestMapping({"/local", Paths.API}) class Controller { @GetMapping("/users") public void users() {} }',
  });
  assert.deepEqual(routes.map((r) => r.path), ["/api/users", "/local/users"]);
});

test("Kotlin, Feign and JAX-RS extract combined paths and inherited class prefixes", () => {
  const routes = index({
    "Base.java": '@RequestMapping("/base") class Base {}',
    "Child.java": 'class Child extends Base { @GetMapping("/child") public void child() {} }',
    "Client.java": '@FeignClient(name="users", path="/remote") interface Client { @PostMapping("/users") void create(); }',
    "Resource.java": '@Path("/rest") class Resource { @GET @Path("/{id}") public void get() {} }',
    "Controller.kt": '@RequestMapping("/kotlin") class Controller { @GetMapping("/users") fun users(): String = "ok" }',
  });
  assert(routes.some((r) => r.path === "/base/child"));
  assert(routes.some((r) => r.path === "/remote/users" && r.framework === "Feign"));
  assert(routes.some((r) => r.path === "/rest/{id}" && r.framework === "JAX-RS"));
  assert(routes.some((r) => r.path === "/kotlin/users"));
});

test("Go joins nested groups and cross-file registration function prefixes", () => {
  const routes = index({
    "main.go": `package main
func main() {
 r := gin.Default()
 api := r.Group("/api")
 v1 := api.Group("/v1")
 RegisterUsers(v1)
}`,
    "users.go": `package main
func RegisterUsers(r *gin.RouterGroup) {
 r.GET("/users/:id", GetUser)
 r.POST("/users", CreateUser)
}`,
  });
  assert.deepEqual(routes.map((r) => `${r.method} ${r.path}`), ["POST /api/v1/users", "GET /api/v1/users/:id"]);
});

test("Express composes multi-hop default imports without partial mount results", () => {
  const routes = index({
    "main.ts": "import api from './api.js'; app.use('/api', api);",
    "api.ts": "import users from './users.js'; const router = express.Router(); router.use('/v1', users); export default router;",
    "users.ts": "const router = express.Router(); router.get('/users/:id', getUser); export default router;",
  });
  assert.deepEqual(routes.map((r) => r.path), ["/api/v1/users/:id"]);
});

test("TypeScript Fastify generic route calls retain every method and declaration line", () => {
  const routes = index({
    "routes.ts": `import type { FastifyInstance } from 'fastify';
export function registerUsers(app: FastifyInstance) {
 app.get<{ Params: { id: number } }>('/users/:id', {}, getUser);
 app.post<{ Body: { name: string } }>('/users', {}, createUser);
 app.patch<{ Params: { id: number }; Body: { name: string } }>('/users/:id', {}, updateUser);
 app.delete<{ Params: { id: number } }>('/users/:id', {}, removeUser);
}`,
  });
  assert.equal(routes.length, 4);
  assert(routes.every((r) => r.framework === "Fastify"));
  assert.equal(routes.find((r) => r.method === "GET")?.line, 2);
});

test("Fastify plugin imports compose prefixes and do not mount unrelated local routers", () => {
  const routes = index({
    "main.ts": "import users from './users'; fastify.register(users, { prefix: '/api' });",
    "users.ts": "export default async function users(app: FastifyInstance) { app.get('/users/:id', getUser); }",
  });
  assert.deepEqual(routes.map((r) => r.path), ["/api/users/:id"]);
  const multiple = index({
    "main.js": "import users from './routers'; app.use('/api', users);",
    "routers.js": "const users = express.Router(); const other = express.Router(); users.get('/users', handler); other.get('/health', handler); export default users;",
  });
  assert.deepEqual(multiple.map((r) => r.path), ["/api/users", "/health"]);
});

test("NestJS composes global and controller prefixes, including array method paths", () => {
  const routes = index({
    "src/main.ts": "app.setGlobalPrefix('api/v1');",
    "src/users.ts": "@Controller('users') export class Users { @Get([':id', 'detail/:id']) async getUser() {} }",
  });
  assert.deepEqual(routes.map((r) => r.fullPath), ["/api/v1/users/:id", "/api/v1/users/detail/:id"]);
});

test("FastAPI resolves settings defaults and chained include_router prefixes across files", () => {
  const routes = index({
    "main.py": `from app.api.v1 import api_router as v1_router
from app.core import settings
app = FastAPI()
app.include_router(v1_router, prefix=settings.API_V1_PREFIX)`,
    "app/core/config.py": 'class Settings(BaseSettings):\n    API_V1_PREFIX: str = "/api/v1"\nsettings = Settings()',
    "app/api/v1/__init__.py": 'from . import todos\napi_router = APIRouter()\napi_router.include_router(todos.router)',
    "app/api/v1/todos.py": 'router = APIRouter(prefix="/todos")\n@router.get("/{id}")\nasync def get_todo(id: int):\n    pass',
  });
  assert.deepEqual(routes.map((r) => r.path), ["/api/v1/todos/{id}"]);
  assert.equal(routes[0].line, 1);
});

test("Flask and Django resolve cross-file prefixes and variable routes", () => {
  const flask = index({
    "app.py": 'from .users import bp\napp.register_blueprint(bp, url_prefix="/api")',
    "users.py": 'bp = Blueprint("users", __name__, url_prefix="/users")\n@bp.route("/<int:id>", methods=["GET", "DELETE"])\ndef user(id):\n    pass',
  });
  assert.equal(flask.length, 2);
  assert(flask.every((r) => r.path === "/api/<int:id>"));
  const django = index({
    "urls.py": 'from django.urls import path, include\nurlpatterns = [path("api/", include("users.urls"))]',
    "users/urls.py": 'from django.urls import path\nurlpatterns = [path("users/<int:id>", views.user)]',
  });
  assert.equal(django[0].path, "/api/users/<int:id>");
});

test("Axum nests cross-file router factories and supports nested factory chains", () => {
  const routes = index({
    "lib.rs": 'pub fn app() -> Router { Router::new().route("/health", get(health)).nest("/api", v1_routes()) }',
    "v1.rs": 'pub fn v1_routes() -> Router { Router::new().nest("/v1", todo_routes()) }',
    "todo.rs": 'pub fn todo_routes() -> Router { Router::new().route("/todos/:id", get(get_todo).delete(delete_todo)) }',
  });
  assert.deepEqual(routes.map((r) => `${r.method} ${r.path}`), ["DELETE /api/v1/todos/:id", "GET /api/v1/todos/:id", "GET /health"]);
});

test("Actix and Rocket mount attribute-declared handlers", () => {
  const actix = index({
    "main.rs": 'web::scope("/api").service(get_user)',
    "user.rs": '#[get("/users/{id}")] async fn get_user() {}',
  });
  assert.equal(actix[0].path, "/api/users/{id}");
  const rocket = index({
    "main.rs": 'rocket::build().mount("/api", routes![get_user])',
    "user.rs": '#[get("/users/<id>")] fn get_user() {}',
  });
  assert.equal(rocket[0].path, "/api/users/<id>");
});

test("file based Next.js and Nuxt APIs extract dynamic paths", () => {
  const routes = index({
    "app/api/users/[id]/route.ts": 'export async function GET() {}',
    "server/api/users/[id].get.ts": 'export default defineEventHandler(() => {})',
  });
  assert.equal(routes.length, 2);
  assert(routes.every((r) => r.path.includes("users")));
});

test("multiple mounts produce alternatives and cyclic mounts terminate", () => {
  const routes = index({
    "main.js": "import users from './users'; app.use('/api', users); app.use('/legacy', users);",
    "users.js": "const router = express.Router(); router.get('/users', handler); export default router;",
  });
  assert.deepEqual(routes.map((r) => r.path), ["/api/users", "/legacy/users"]);
  const cyclic = index({
    "a.ts": "import other from './b'; const router = express.Router(); router.use('/a', other); router.get('/leaf', handler); export default router;",
    "b.ts": "import other from './a'; const router = express.Router(); router.use('/b', other); export default router;",
  });
  assert(cyclic.length <= 1);
});

test("local Express mount alternatives and nested prefixes remain independent", () => {
  assert.deepEqual(index({
    "app.js": "const router = express.Router(); app.use('/api', router); app.use('/legacy', router); router.get('/users', handler);",
  }).map((route) => route.path), ["/api/users", "/legacy/users"]);
  assert.deepEqual(index({
    "app.js": "const router = express.Router(); const sub = express.Router(); app.use('/api', router); router.use('/v1', sub); sub.get('/users', handler);",
  }).map((route) => route.path), ["/api/v1/users"]);
  assert.deepEqual(index({
    "main.ts": "import api from './api'; app.use('/api', api);",
    "api.ts": "const router = express.Router(); const sub = express.Router(); router.use('/v1', sub); sub.get('/users', handler); export default router;",
  }).map((route) => route.path), ["/api/v1/users"]);
  assert.deepEqual(index({
    "app.ts": "import users from './users'; const router = express.Router(); app.use('/api', router); router.use('/v1', users);",
    "users.ts": "const router = express.Router(); router.get('/users', handler); export default router;",
  }).map((route) => route.path), ["/api/v1/users"]);
});

test("same-name constants and base classes are scoped to their source module", () => {
  const routes = index(Object.fromEntries(["one", "two"].flatMap((module) => [
    [`${module}/Paths.java`, `class Paths { static final String API="/${module}"; }`],
    [`${module}/Base.java`, `@RequestMapping("/${module}/base") class Base {}`],
    [`${module}/Controller.java`, '@RequestMapping(Paths.API) class Controller { @GetMapping("/users") void get(){} }'],
    [`${module}/Child.java`, 'class Child extends Base { @GetMapping("/child") void get(){} }'],
  ])));
  assert.deepEqual(routes.map((route) => route.path), ["/one/base/child", "/one/users", "/two/base/child", "/two/users"]);
});

test("fully qualified JVM imports resolve the intended constant and parent class", () => {
  const routes = index({
    "one/Paths.java": 'package one; class Paths { static final String API="/one"; }',
    "two/Paths.java": 'package two; class Paths { static final String API="/two"; }',
    "one/Base.java": 'package one; @RequestMapping("/one") class Base {}',
    "two/Base.java": 'package two; @RequestMapping("/two") class Base {}',
    "one/Controller.java": 'package one;\nimport two.Paths;\n@RequestMapping(Paths.API) class Controller { @GetMapping("/users") void get(){} }',
    "one/Static.java": 'package one;\nimport static two.Paths.API;\n@RequestMapping(API) class Static { @GetMapping("/static") void get(){} }',
    "one/Child.java": 'package one;\nimport two.Base;\nclass Child extends Base { @GetMapping("/child") void get(){} }',
  });
  assert.deepEqual(routes.map((route) => route.path), ["/two/child", "/two/static", "/two/users"]);
});

test("ambiguous constants keep a placeholder while dynamic expressions stay dropped", () => {
  const routes = index({
    "one/Paths.java": 'class Paths { static final String API="/one"; }',
    "two/Paths.java": 'class Paths { static final String API="/two"; }',
    "controller/Controller.java": '@RequestMapping(Paths.API) class Controller { @GetMapping("/users") void get(){} }',
    "app.ts": "app.get(runtimePrefix(), handler); app.get(BASE + '/users', handler);",
  });
  // 无法判定的常量只保留 {常量名} 占位符，不会拼出错误的真实路径
  assert.deepEqual(routes.map((route) => route.path), ["/{API}/users", "/{BASE}/users"]);
  assert.ok(routes.every((route) => route.partial === true));
  assert.deepEqual(routes.map((route) => route.unresolvedRefs), [["Paths.API"], ["BASE"]]);
  // 函数调用等动态表达式无法用占位符表达，仍然整体丢弃
  assert.ok(!routes.some((route) => route.path === "/"));
  assert.deepEqual(index({
    "paths.ts": "export const BASE = '/api';",
    "app.ts": "app.get(BASE + '/users', handler);",
  }).map((route) => route.path), ["/api/users"]);
});

test("nested class constants and chained constant values resolve across files", () => {
  const routes = index({
    "constants/Constants.java": `package com.demo;
public class Constants {
    public static final String BASE_PATH = "/api/v1/za-castle-archer-ms/";
    public class ServiceMappingPath {
        public static final String SALE_ACTIVITY_CONFIG_SERVICE = BASE_PATH + "saleActivityConfigService";
    }
}`,
    "controller/SaleActivityController.java": `package com.demo.controller;
import com.demo.Constants;
public class SaleActivityController {
    @RequestMapping(value = Constants.ServiceMappingPath.SALE_ACTIVITY_CONFIG_SERVICE + "/queryPlanCode", method = RequestMethod.POST)
    public ResultBase queryPlanCode() { return null; }
}`,
  });
  assert.deepEqual(routes.map((route) => `${route.method} ${route.path}`), [
    "POST /api/v1/za-castle-archer-ms/saleActivityConfigService/queryPlanCode",
  ]);
  assert.equal(routes[0].partial, undefined);
  assert.equal(routes[0].handler, "queryPlanCode");
});

test("constants outside the workspace keep a placeholder route that full URLs still match", () => {
  const routes = index({
    "SaleActivityController.java": `public class SaleActivityController {
    @RequestMapping(value = Constants.ServiceMappingPath.SALE_ACTIVITY_CONFIG_SERVICE + "/queryPlanCode", method = RequestMethod.POST)
    public ResultBase queryPlanCode() { return null; }
}`,
  });
  assert.deepEqual(routes.map((route) => route.path), ["/{SALE_ACTIVITY_CONFIG_SERVICE}/queryPlanCode"]);
  assert.equal(routes[0].partial, true);
  assert.deepEqual(routes[0].unresolvedRefs, ["Constants.ServiceMappingPath.SALE_ACTIVITY_CONFIG_SERVICE"]);
  // 完整 URL、常量名与处理函数名都能检索到这条占位路由
  assert.equal(
    matchRoutes(routes, "POST /api/v1/za-castle-archer-ms/saleActivityConfigService/queryPlanCode")[0]?.route,
    routes[0],
  );
  assert.equal(matchRoutes(routes, "SALE_ACTIVITY_CONFIG_SERVICE")[0]?.route, routes[0]);
  assert.equal(matchRoutes(routes, "queryPlanCode")[0]?.route, routes[0]);
});

test("resolved routes outrank placeholder routes sharing the same suffix", () => {
  const routes = index({
    "Constants.java": 'class Constants { static final String PREFIX = "/api/sale"; }',
    "Resolved.java": '@RequestMapping(Constants.PREFIX) class Resolved { @GetMapping("/query") void q(){} }',
    "External.java": '@RequestMapping(External.PREFIX) class External2 { @GetMapping("/query") void q(){} }',
  });
  const best = matchRoutes(routes, "/api/sale/query")[0].route;
  assert.equal(best.file, "/project/Resolved.java");
  assert.equal(best.partial, undefined);
});

test("HTTP clients and code samples inside literals are not service endpoints", () => {
  const routes = index({
    "client.ts": "import http from 'axios'; http.get('/client', {}); axios.post('/client', {}); const sample = \"app.get('/fake', handler)\"; const prefixSample = \"app.setGlobalPrefix('wrong')\"; app.get('/real', handler);",
    "decorators.ts": 'const sample = "@Controller(\'fake\') class Fake { @Get(\'route\') get(){} }";',
    "sample.py": 'sample = """\n@router.get("/fake-python")\nasync def fake(): pass\n"""',
    "sample.rs": 'let sample = ".route(\"/fake-rust\", get(fake))";',
  });
  assert.deepEqual(routes.map((route) => route.path), ["/real"]);
});

test("quoted JS routes preserve comments and unmatched delimiter characters inside strings", () => {
  assert.deepEqual(index({
    "app.js": "app.get('/api//users', handler); app.get('/literal/(open', handler);",
  }).map((route) => route.path), ["/api/users", "/literal/(open"]);
});

test("optional route segments preserve suffixes and match an omitted parameter", () => {
  const routes = index({ "app.js": "app.get('/users/:id?/profile', handler);" });
  assert.equal(routes[0].path, "/users/:id?/profile");
  assert.equal(matchRoutes(routes, "/users/42/profile")[0]?.route, routes[0]);
  assert.equal(matchRoutes(routes, "/users/profile")[0]?.route, routes[0]);
});

test("named router export aliases resolve to their local owner", () => {
  assert.deepEqual(index({
    "app.ts": "import { publicRouter } from './routes'; app.use('/api', publicRouter);",
    "routes.ts": "const router = express.Router(); router.get('/users', handler); export { router as publicRouter };",
  }).map((route) => route.path), ["/api/users"]);
});

test("Flask registration replaces blueprint defaults, including nested registrations", () => {
  assert.equal(index({
    "main.py": 'from .users import bp\napp.register_blueprint(bp)',
    "users.py": 'bp = Blueprint("users", __name__, url_prefix="/users")\n@bp.route("/<id>")\ndef get(id): pass',
  })[0].path, "/users/<id>");
  assert.equal(index({
    "main.py": 'from .parent import bp\napp.register_blueprint(bp, url_prefix="/api")',
    "parent.py": 'from .users import users\nbp = Blueprint("parent", __name__, url_prefix="/parent")\nbp.register_blueprint(users, url_prefix="/nested")',
    "users.py": 'users = Blueprint("users", __name__, url_prefix="/users")\n@users.route("/<id>")\ndef get(id): pass',
  })[0].path, "/api/nested/<id>");
});

test("route search ranks exact literals ahead of parameters, filters methods and matches keywords", () => {
  const routes: RouteEntry[] = [
    { method: "GET", path: "/users/{id}", fullPath: "/users/{id}", file: "/project/UserController.java", line: 1, framework: "Spring", container: "UserController", handler: "getUser" },
    { method: "GET", path: "/users/current", fullPath: "/users/current", file: "/project/UserController.java", line: 2, framework: "Spring" },
    { method: "POST", path: "/users", fullPath: "/users", file: "/project/UserController.java", line: 3, framework: "Spring" },
    { method: "GET", path: "/files/**", fullPath: "/files/**", file: "/project/files.ts", line: 4, framework: "Express/Koa" },
  ];
  assert.equal(matchRoutes(routes, "GET /users/current")[0].route.line, 2);
  assert.equal(matchRoutes(routes, "/users/42")[0].route.line, 1);
  assert.equal(matchRoutes(routes, "POST /users").length, 1);
  assert.equal(matchRoutes(routes, "UserController getUser")[0].route.line, 1);
  assert.equal(matchRoutes(routes, "/files/a/b/c")[0].route.line, 4);
  assert.equal(matchRoutes(routes, "unrelated").length, 0);
  assert.equal(matchRoutes(routes, "").length, routes.length);
  assert.equal(joinRoutePaths("/api//", "/", "/users/"), "/api/users");
  assert.equal(parseRouteQuery("get localhost:8080/api/users?x=1").query, "/api/users");
});

test("static wildcard imports become constant aliases for external resolution", () => {
  const analysis = parseFileRoutes(
    "/project/Controller.java",
    `package p;
import static com.foo.Paths.*;
public class Controller {
  @GetMapping(PREFIX + "/users")
  public void users() {}
}`,
  );
  assert.equal(analysis.constantAliases?.["*"], "com.foo.Paths.*");
  const routes = resolveWorkspaceRoutes([analysis], { PREFIX: "/api" });
  assert.deepEqual(routes.map((route) => route.fullPath), ["/api/users"]);
  assert.equal(routes[0].partial, undefined);
});

test("external constants resolve nested class references without shadowing workspace constants", () => {
  const files = {
    "Constants.java": `package share;
public class Constants {
  public class ServiceMappingPath { public static final String SALE = "/workspace/sale"; }
}`,
    "SaleController.java": `package app;
import share.Constants;
public class SaleController {
  @RequestMapping(value = Constants.ServiceMappingPath.SALE + "/queryCampaignById", method = RequestMethod.GET)
  public void queryCampaignById() {}
}`,
  };
  const analyses = Object.entries(files).map(([file, text]) => parseFileRoutes(`/project/${file}`, text));
  const external = { "Constants.ServiceMappingPath.SALE": "/jar/sale" };

  // 工作区内已有定义时，外部常量只作为兜底
  const workspaceRoutes = resolveWorkspaceRoutes(analyses, external);
  assert.deepEqual(workspaceRoutes.map((route) => route.fullPath), ["/workspace/sale/queryCampaignById"]);

  // 工作区内没有定义时使用外部常量
  const jarOnly = resolveWorkspaceRoutes(analyses.slice(1), external);
  assert.deepEqual(jarOnly.map((route) => route.fullPath), ["/jar/sale/queryCampaignById"]);
  assert.equal(jarOnly[0].partial, undefined);
});
