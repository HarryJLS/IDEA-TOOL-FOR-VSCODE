import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { parseJavaNav, parseXmlMapperNav } from "../src/codeNavParsers";
import { CodeNavIndex } from "../src/codeNavIndex";

test("Java interface/class implementations and overrides (including transitive hierarchy & arity)", () => {
  const index = new CodeNavIndex();
  const root = "/repo";

  const repoIface = `package com.demo.repo;
import java.util.List;
public interface BaseAdOperationLogRepository {
    void save(List<String> logEntity);
    List<String> listLog(String qry);
    void save(String single, int flag);
}`;

  const abstractRepo = `package com.demo.repo;
import java.util.List;
public abstract class AbstractLogRepository implements BaseAdOperationLogRepository {
    @Override
    public void save(List<String> logEntity) {}
    public void commonHelper() {}
}`;

  const concreteRepo = `package com.demo.repo.impl;
import com.demo.repo.AbstractLogRepository;
import java.util.List;
public class AdOperationLogRepositoryImpl extends AbstractLogRepository {
    @Override
    public List<String> listLog(String qry) { return List.of(); }
    @Override
    public void save(String single, int flag) {}
    @Override
    public void commonHelper() {}
    private void internalOnly() {}
}`;

  index.upsertFile("/repo/BaseAdOperationLogRepository.java", root, "1", repoIface);
  index.upsertFile("/repo/AbstractLogRepository.java", root, "1", abstractRepo);
  index.upsertFile("/repo/AdOperationLogRepositoryImpl.java", root, "1", concreteRepo);

  // Interface markers (line 2: interface, line 3: save(1), line 4: listLog(1), line 5: save(2))
  const ifaceMarkers = index.resolveFileMarkers("/repo/BaseAdOperationLogRepository.java");
  const ifaceLine = ifaceMarkers.find((m) => m.line === 2)!;
  assert.equal(ifaceLine.primaryKind, "implemented");
  assert.equal(ifaceLine.groups[0].targets.length, 2); // AbstractLogRepository + AdOperationLogRepositoryImpl

  const save1Line = ifaceMarkers.find((m) => m.line === 3)!;
  assert.equal(save1Line.primaryKind, "implemented");
  assert.equal(save1Line.groups[0].targets.length, 1);
  assert.equal(save1Line.groups[0].targets[0].label, "AbstractLogRepository.save()");

  const listLogLine = ifaceMarkers.find((m) => m.line === 4)!;
  assert.equal(listLogLine.primaryKind, "implemented");
  assert.equal(listLogLine.groups[0].targets.length, 1);
  assert.equal(listLogLine.groups[0].targets[0].label, "AdOperationLogRepositoryImpl.listLog()");

  const save2Line = ifaceMarkers.find((m) => m.line === 5)!;
  assert.equal(save2Line.primaryKind, "implemented");
  assert.equal(save2Line.groups[0].targets.length, 1);
  assert.equal(save2Line.groups[0].targets[0].label, "AdOperationLogRepositoryImpl.save()");

  // Concrete implementation markers: upward I↑ and O↑
  const implMarkers = index.resolveFileMarkers("/repo/AdOperationLogRepositoryImpl.java");
  const implClassLine = implMarkers.find((m) => m.line === 3)!;
  assert.equal(implClassLine.primaryKind, "overriding");
  assert.equal(implClassLine.groups[0].targets[0].label, "com.demo.repo.AbstractLogRepository");

  const implListLog = implMarkers.find((m) => m.line === 5)!;
  assert.equal(implListLog.primaryKind, "implementing");
  assert.equal(implListLog.groups[0].targets[0].label, "BaseAdOperationLogRepository.listLog()");

  const implHelper = implMarkers.find((m) => m.line === 9)!;
  assert.equal(implHelper.primaryKind, "overriding");
  assert.equal(implHelper.groups[0].targets[0].label, "AbstractLogRepository.commonHelper()");

  // Private method gets no markers
  assert.equal(implMarkers.find((m) => m.line === 10), undefined);
});

test("MyBatis 3 bidirectional navigation: Java Mapper <-> XML, inheritance, <include>, resultMap, CDATA/comments safety", () => {
  const index = new CodeNavIndex();
  const root = "/repo";

  const baseMapper = `package demo.mapper;
public interface BaseMapper<T> {
    T findById(Long id);
}`;

  const userMapper = `package demo.mapper;
public interface UserMapper extends BaseMapper<String> {
    int deleteById(Long id);
}`;

  const userXml = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE mapper PUBLIC "-//mybatis.org//DTD Mapper 3.0//EN" "https://mybatis.org/dtd/mybatis-3-mapper.dtd">
<mapper namespace="demo.mapper.UserMapper">
  <!-- <select id="fakeComment"/> -->
  <sql id="cols">id, name</sql>
  <resultMap id="baseUser" type="demo.User"/>
  <resultMap id="detailUser" type="demo.User" extends="baseUser"/>
  <select id="findById" resultMap="detailUser">
    select <include refid="cols"/> from users <![CDATA[ <select id="fakeCdata"/> ]]>
  </select>
  <delete id="deleteById">delete from users where id = #{id}</delete>
</mapper>`;

  const nonMapperXml = `<project><modelVersion>4.0.0</modelVersion></project>`;

  index.upsertFile("/repo/BaseMapper.java", root, "1", baseMapper);
  index.upsertFile("/repo/UserMapper.java", root, "1", userMapper);
  index.upsertFile("/repo/UserMapper.xml", root, "1", userXml);
  index.upsertFile("/repo/pom.xml", root, "1", nonMapperXml);

  // Non-mapper XML produces no xmlMapper data
  assert.equal(parseXmlMapperNav("/repo/pom.xml", nonMapperXml).xmlMapper, undefined);

  // Fake statements in comment and CDATA are ignored
  const parsedXml = parseXmlMapperNav("/repo/UserMapper.xml", userXml).xmlMapper!;
  assert.deepEqual(
    parsedXml.statements.map((s) => s.id),
    ["findById", "deleteById"],
  );

  // Java UserMapper -> XML
  const userMarkers = index.resolveFileMarkers("/repo/UserMapper.java");
  const ifaceMarker = userMarkers.find((m) => m.line === 1)!;
  assert.equal(ifaceMarker.primaryKind, "mybatis-xml");
  assert.equal(ifaceMarker.groups.find((g) => g.kind === "mybatis-xml")!.targets[0].file, "/repo/UserMapper.xml");

  const delMarker = userMarkers.find((m) => m.line === 2)!;
  assert.equal(delMarker.primaryKind, "mybatis-xml");
  assert.equal(delMarker.groups[0].targets[0].span.line, 10);

  // Inherited BaseMapper.findById -> UserMapper.xml#findById
  const baseMarkers = index.resolveFileMarkers("/repo/BaseMapper.java");
  const findMarker = baseMarkers.find((m) => m.line === 2)!;
  assert.equal(findMarker.primaryKind, "mybatis-xml");
  assert.equal(findMarker.groups[0].targets[0].file, "/repo/UserMapper.xml");
  assert.equal(findMarker.groups[0].targets[0].span.line, 7);

  // XML -> Java
  const xmlMarkers = index.resolveFileMarkers("/repo/UserMapper.xml");
  const nsMarker = xmlMarkers.find((m) => m.line === 2)!;
  assert.equal(nsMarker.primaryKind, "mybatis-java");
  assert.equal(nsMarker.groups[0].targets[0].file, "/repo/UserMapper.java");

  const xmlFindMarker = xmlMarkers.find((m) => m.line === 7)!;
  assert.equal(xmlFindMarker.primaryKind, "mybatis-java");
  assert.equal(xmlFindMarker.groups[0].targets[0].file, "/repo/BaseMapper.java");
  assert.equal(xmlFindMarker.groups[0].targets[0].label, "BaseMapper.findById()");

  const xmlDelMarker = xmlMarkers.find((m) => m.line === 10)!;
  assert.equal(xmlDelMarker.primaryKind, "mybatis-java");
  assert.equal(xmlDelMarker.groups[0].targets[0].file, "/repo/UserMapper.java");
  assert.equal(xmlDelMarker.groups[0].targets[0].label, "UserMapper.deleteById()");

  // XML internal Go-to-Definition: <include refid="cols"/> -> <sql id="cols">
  const includeLine = userXml.split("\n")[8];
  const colsCol = includeLine.indexOf("cols") + 1;
  const includeDefs = index.resolveDefinitionAt("/repo/UserMapper.xml", 8, colsCol);
  assert.equal(includeDefs.length, 1);
  assert.equal(includeDefs[0].span.line, 4);

  // XML internal Go-to-Definition: extends="baseUser" -> <resultMap id="baseUser">
  const extLine = userXml.split("\n")[6];
  const extCol = extLine.indexOf("baseUser") + 1;
  const extDefs = index.resolveDefinitionAt("/repo/UserMapper.xml", 6, extCol);
  assert.equal(extDefs.length, 1);
  assert.equal(extDefs[0].span.line, 5);
});

test("iBatis 2 bidirectional navigation: <sqlMap>, DAO class/interface, SqlMapClientTemplate string & NAMESPACE concat calls", () => {
  const index = new CodeNavIndex();
  const root = "/repo";

  const ibatisXml = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE sqlMap PUBLIC "-//ibatis.apache.org//DTD SQL Map 2.0//EN" "http://ibatis.apache.org/dtd/sql-map-2.dtd">
<sqlMap namespace="OrderDAO">
  <parameterMap id="orderParam" class="com.demo.Order"/>
  <select id="selectById" parameterMap="orderParam">select * from orders where id = #id#</select>
  <statement id="archiveOld">update orders set archived = 1</statement>
  <procedure id="spSyncOrder">{call sp_sync_order()}</procedure>
</sqlMap>`;

  const ibatisDao = `package com.demo.dao;
public class OrderDAO {
    private static final String NAMESPACE = "OrderDAO";

    public Object findOne(Long id) {
        return getSqlMapClientTemplate().queryForObject("OrderDAO.selectById", id);
    }

    public void runArchive() {
        sqlMapClient.update(NAMESPACE + ".archiveOld");
    }

    public void spSyncOrder() {}
}`;

  index.upsertFile("/repo/OrderDAO.xml", root, "1", ibatisXml);
  index.upsertFile("/repo/OrderDAO.java", root, "1", ibatisDao);

  // Java DAO markers: class -> sqlMap, line 5 queryForObject -> selectById, line 9 update -> archiveOld, line 12 method -> procedure
  const javaMarkers = index.resolveFileMarkers("/repo/OrderDAO.java");
  assert.equal(javaMarkers.find((m) => m.line === 1)!.primaryKind, "mybatis-xml");

  const queryCall = javaMarkers.find((m) => m.line === 5)!;
  assert.equal(queryCall.primaryKind, "mybatis-xml");
  assert.equal(queryCall.groups[0].targets[0].span.line, 4);

  const concatCall = javaMarkers.find((m) => m.line === 9)!;
  assert.equal(concatCall.primaryKind, "mybatis-xml");
  assert.equal(concatCall.groups[0].targets[0].span.line, 5);

  const procMethod = javaMarkers.find((m) => m.line === 12)!;
  assert.equal(procMethod.primaryKind, "mybatis-xml");
  assert.equal(procMethod.groups[0].targets[0].span.line, 6);

  // Java Cmd+Click definition on iBatis string literal "OrderDAO.selectById"
  const callLine = ibatisDao.split("\n")[5];
  const strCol = callLine.indexOf("OrderDAO.selectById") + 3;
  const defs = index.resolveDefinitionAt("/repo/OrderDAO.java", 5, strCol);
  assert.equal(defs.length, 1);
  assert.equal(defs[0].file, "/repo/OrderDAO.xml");
  assert.equal(defs[0].span.line, 4);

  // XML reverse jump back to Java call sites & DAO method
  const xmlMarkers = index.resolveFileMarkers("/repo/OrderDAO.xml");
  assert.equal(xmlMarkers.find((m) => m.line === 2)!.groups[0].targets[0].file, "/repo/OrderDAO.java");
  assert.equal(xmlMarkers.find((m) => m.line === 4)!.groups[0].targets[0].span.line, 5);
  assert.equal(xmlMarkers.find((m) => m.line === 5)!.groups[0].targets[0].span.line, 9);
  assert.equal(xmlMarkers.find((m) => m.line === 6)!.groups[0].targets[0].span.line, 12);

  // XML parameterMap ref -> parameterMap definition
  const selectLine = ibatisXml.split("\n")[4];
  const pmCol = selectLine.indexOf("orderParam") + 2;
  const pmDefs = index.resolveDefinitionAt("/repo/OrderDAO.xml", 4, pmCol);
  assert.equal(pmDefs.length, 1);
  assert.equal(pmDefs[0].span.line, 3);
});

test("Domain Event bidirectional jump: Spring @EventListener, @TransactionalEventListener, ApplicationListener, Guava @Subscribe, CDI @Observes, and event inheritance", () => {
  const index = new CodeNavIndex();
  const root = "/repo";

  const baseEvent = `package com.demo.event;
public class DomainEvent {}`;

  const orderEvent = `package com.demo.event;
public class OrderPaidEvent extends DomainEvent {
    public static OrderPaidEvent of(Long id) { return new OrderPaidEvent(); }
}`;

  const publisher = `package com.demo.service;
import com.demo.event.OrderPaidEvent;
public class OrderService {
    private ApplicationEventPublisher eventPublisher;
    private EventBus eventBus;
    private HttpClient httpClient;

    public void pay(Long id) {
        eventPublisher.publishEvent(new OrderPaidEvent());
        var evt = OrderPaidEvent.of(id);
        eventBus.post(evt);
        httpClient.post("https://example.com/api");
        for (OrderPaidEvent pending : java.util.List.<OrderPaidEvent>of()) {
            eventPublisher.publishEvent(pending);
        }
    }
}`;

  const listener = `package com.demo.listener;
import com.demo.event.DomainEvent;
import com.demo.event.OrderPaidEvent;
public class OrderEventHandler implements ApplicationListener<OrderPaidEvent> {
    @EventListener
    public void onPaid(OrderPaidEvent event) {}

    @TransactionalEventListener(classes = OrderPaidEvent.class)
    public void afterCommitNotify() {}

    @Subscribe
    public void onAudit(DomainEvent event) {}

    @Override
    public void onApplicationEvent(OrderPaidEvent event) {}
}`;

  index.upsertFile("/repo/DomainEvent.java", root, "1", baseEvent);
  index.upsertFile("/repo/OrderPaidEvent.java", root, "1", orderEvent);
  index.upsertFile("/repo/OrderService.java", root, "1", publisher);
  index.upsertFile("/repo/OrderEventHandler.java", root, "1", listener);

  // Publisher markers
  const pubMarkers = index.resolveFileMarkers("/repo/OrderService.java");
  const pub1 = pubMarkers.find((m) => m.line === 8)!;
  assert.equal(pub1.primaryKind, "event-pub");
  // Should match all 4 listeners: onPaid, afterCommitNotify, onAudit (via inheritance!), onApplicationEvent
  assert.equal(pub1.groups[0].targets.length, 4);

  const pub2 = pubMarkers.find((m) => m.line === 10)!;
  assert.equal(pub2.primaryKind, "event-pub");
  assert.equal(pub2.groups[0].targets.length, 4);

  // httpClient.post("https://...") has NO matching event listener -> zero false positives!
  assert.equal(pubMarkers.find((m) => m.line === 11), undefined);

  // Enhanced-for loop variable `for (OrderPaidEvent pending : ...)` also matches!
  const pub3 = pubMarkers.find((m) => m.line === 13)!;
  assert.equal(pub3.primaryKind, "event-pub");
  assert.equal(pub3.groups[0].targets.length, 4);

  // Listener reverse jump -> back to all 3 publish calls!
  const subMarkers = index.resolveFileMarkers("/repo/OrderEventHandler.java");
  const onPaid = subMarkers.find((m) => m.line === 5)!;
  assert.equal(onPaid.primaryKind, "event-sub");
  assert.equal(onPaid.groups[0].targets.length, 3);

  const afterCommit = subMarkers.find((m) => m.line === 8)!;
  assert.equal(afterCommit.primaryKind, "event-sub");
  assert.equal(afterCommit.groups[0].targets.length, 3);

  // Polymorphic DomainEvent listener also jumps back to OrderPaidEvent publishers!
  const onAudit = subMarkers.find((m) => m.line === 11)!;
  assert.equal(onAudit.primaryKind, "event-sub");
  assert.equal(onAudit.groups[0].targets.length, 3);

  // ApplicationListener<OrderPaidEvent>.onApplicationEvent jumps back too
  const onAppEvent = subMarkers.find((m) => m.line === 14)!;
  assert.equal(onAppEvent.primaryKind, "event-sub");
  assert.equal(onAppEvent.groups[0].targets.length, 3);
});

test("Rust trait <-> impl and TypeScript interface <-> class bidirectional navigation", () => {
  const index = new CodeNavIndex();
  const root = "/repo";

  const rustTrait = `pub trait TodoStore {
    fn create(&self, title: String);
    fn list(&self);
}`;
  const rustImpl = `pub struct SqliteTodoStore;
impl TodoStore for SqliteTodoStore {
    fn create(&self, title: String) {}
    fn list(&self) {}
}`;

  const tsIface = `export interface PaymentGateway {
  charge(amount: number): Promise<void>;
}`;
  const tsImpl = `export class StripeGateway implements PaymentGateway {
  async charge(amount: number): Promise<void> {}
}`;

  index.upsertFile("/repo/store.rs", root, "1", rustTrait);
  index.upsertFile("/repo/sqlite.rs", root, "1", rustImpl);
  index.upsertFile("/repo/gateway.ts", root, "1", tsIface);
  index.upsertFile("/repo/stripe.ts", root, "1", tsImpl);

  const traitMarkers = index.resolveFileMarkers("/repo/store.rs");
  assert.equal(traitMarkers.find((m) => m.line === 0)!.primaryKind, "implemented");
  assert.equal(traitMarkers.find((m) => m.line === 1)!.primaryKind, "implemented");
  assert.equal(traitMarkers.find((m) => m.line === 1)!.groups[0].targets[0].file, "/repo/sqlite.rs");

  const rustImplMarkers = index.resolveFileMarkers("/repo/sqlite.rs");
  assert.equal(rustImplMarkers.find((m) => m.line === 1)!.primaryKind, "implementing");
  assert.equal(rustImplMarkers.find((m) => m.line === 2)!.primaryKind, "implementing");

  const tsIfaceMarkers = index.resolveFileMarkers("/repo/gateway.ts");
  assert.equal(tsIfaceMarkers.find((m) => m.line === 0)!.primaryKind, "implemented");
  assert.equal(tsIfaceMarkers.find((m) => m.line === 1)!.primaryKind, "implemented");

  const tsImplMarkers = index.resolveFileMarkers("/repo/stripe.ts");
  assert.equal(tsImplMarkers.find((m) => m.line === 0)!.primaryKind, "implementing");
  assert.equal(tsImplMarkers.find((m) => m.line === 1)!.primaryKind, "implementing");
});

test("Kotlin interface/class and Spring event bidirectional navigation", () => {
  const index = new CodeNavIndex();
  const root = "/repo";

  const ktCode = `package demo.kt
class UserCreatedEvent(val id: Long)
interface Greeter {
    fun greet(name: String): String
}
class FriendlyGreeter : Greeter {
    override fun greet(name: String): String {
        publisher.publishEvent(UserCreatedEvent(1L))
        return name
    }
    @EventListener
    fun onUserCreated(event: UserCreatedEvent) {}
}`;

  index.upsertFile("/repo/Greeter.kt", root, "1", ktCode);
  const markers = index.resolveFileMarkers("/repo/Greeter.kt");
  assert.equal(markers.find((m) => m.line === 2)!.primaryKind, "implemented");
  assert.equal(markers.find((m) => m.line === 3)!.primaryKind, "implemented");
  assert.equal(markers.find((m) => m.line === 7)!.primaryKind, "event-pub");
  assert.equal(markers.find((m) => m.line === 11)!.primaryKind, "event-sub");
});

test("Workspace root isolation, incremental removal, and malformed file resilience", () => {
  const index = new CodeNavIndex();
  index.upsertFile("/rootA/A.java", "/rootA", "1", "package p; public interface Repo { void run(); }");
  index.upsertFile("/rootB/B.java", "/rootB", "1", "package p; public class RepoImpl implements Repo { public void run() {} }");

  // Isolated roots must not leak matches across projects
  assert.equal(index.resolveFileMarkers("/rootA/A.java").length, 0);

  // Add impl in same root, then remove it
  index.upsertFile("/rootA/Impl.java", "/rootA", "1", "package p; public class Impl implements Repo { public void run() {} }");
  assert.equal(index.resolveFileMarkers("/rootA/A.java").length, 1); // same line (line 0)
  index.removeFile("/rootA/Impl.java");
  assert.equal(index.resolveFileMarkers("/rootA/A.java").length, 0);

  // Malformed Java with unclosed braces/strings never throws
  const broken = parseJavaNav("/rootA/Broken.java", `package p; public interface Broken { void a("unclosed`);
  assert.equal(broken.language, "java");
});

test("all 8 navigation gutter SVG icons exist and are valid 16x16 SVGs", async () => {
  const icons = [
    "media/nav-implemented.svg",
    "media/nav-implementing.svg",
    "media/nav-overridden.svg",
    "media/nav-overriding.svg",
    "media/nav-mybatis-xml.svg",
    "media/nav-mybatis-java.svg",
    "media/nav-event-pub.svg",
    "media/nav-event-sub.svg",
  ];
  for (const rel of icons) {
    const content = await fs.readFile(path.resolve(rel), "utf8");
    assert.match(content, /^<svg\b[^>]*width="16"[^>]*height="16"/, `${rel} should be 16x16 SVG`);
    assert.match(content.trim(), /<\/svg>$/, `${rel} should end with </svg>`);
  }
});
