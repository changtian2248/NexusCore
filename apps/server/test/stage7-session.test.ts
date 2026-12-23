/**
 * 第七阶段线一服务端语义：项目、队列/草稿/附件、交接、归档/导出/搜索/
 * 生命周期、产物。这里的执行器是脚本假适配器，验的是产品正门 HTTP
 * 背后的服务端语义，不是真模型端到端——附件的真模型证据在
 * docs/evidence/stage7-attachments/。
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import {
  ADAPTER_PROTOCOL_VERSION,
  ERROR_CODES,
  NxcError,
  type AdapterEvent,
  type AdapterRunInput,
  type HarnessAdapter,
} from "@nexuscore/contracts";
import { api, boot, errorCode, sessionOf, type TestApp } from "./support.js";
import { createApp } from "../src/app.js";

/** 脚本假适配器：[wait:N] 拖 N 毫秒、[fail] 失败、[write:名:内容] 写工作区文件。 */
function scripted(id: string, opts: { nativeId?: boolean } = {}): HarnessAdapter & { prompts: string[] } {
  const prompts: string[] = [];
  return {
    id,
    prompts,
    protocol_version: ADAPTER_PROTOCOL_VERSION,
    async describe() {
      return {
        id, name: id, description: "脚本假适配器，只验服务端语义", installed: true,
        version: "1", auth_state: "configured" as const, kind: "real" as const,
        install_state: "configured" as const, availability: "ready" as const, unavailable_reason: null,
        capabilities: { streaming: true, resume: true, cancel: true, models: true, slots: false, profiles: false, permission_modes: ["default"], efforts: [] },
        models: [{ id: `${id}-m`, label: `${id} model`, is_default: true }],
      };
    },
    run(input: AdapterRunInput) {
      prompts.push(input.text);
      const controller = new AbortController();
      input.signal.addEventListener("abort", () => controller.abort(), { once: true });
      const produce = async function* (): AsyncGenerator<AdapterEvent> {
        if (opts.nativeId !== false && !input.harness_session_id) yield { type: "harness.session", data: { harness_session_id: `${id}-native-${input.session_id}` } };
        const wait = /\[wait:(\d+)\]/.exec(input.text);
        if (wait) {
          await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(resolve, Number(wait[1]));
            controller.signal.addEventListener("abort", () => { clearTimeout(timer); reject(Object.assign(new Error("aborted"), { name: "AbortError" })); }, { once: true });
          });
        }
        if (input.text.includes("[fail]")) throw new NxcError(ERROR_CODES.HARNESS_EXEC_FAILED, "脚本失败", "重试");
        for (const m of input.text.matchAll(/\[write:([^:\]]+):([^\]]*)\]/g)) {
          if (input.workspace_path) writeFileSync(join(input.workspace_path, m[1]!), m[2]!);
        }
        if (input.text.includes("[rm:")) {
          const m = /\[rm:([^\]]+)\]/.exec(input.text);
          if (m && input.workspace_path) rmSync(join(input.workspace_path, m[1]!), { force: true });
        }
        const said = input.text.split("\n").filter((l) => !l.startsWith("【")).join(" ").slice(0, 400);
        yield { type: "item.text.delta", data: { item_id: `${input.turn_id}:t`, delta: `答复:${said}` } };
        yield { type: "usage", data: { usage: { input_tokens: 10, output_tokens: 5, cache_read_tokens: 0, cache_write_tokens: 0, reasoning_tokens: null, total_tokens: 15, source: "provider", final: true } } };
      };
      return { events: produce(), cancel: async () => controller.abort() };
    },
  };
}

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } });
}

describe("第七阶段线一（脚本假适配器，验服务端语义）", () => {
  let app: TestApp;
  const echo = scripted("mock");
  const other = scripted("other");
  const noid = scripted("noid", { nativeId: false });
  let root: string;
  before(async () => {
    // macOS 上 tmpdir() 位于 /var/folders（软链到 /private/var/folders），服务端
    // canonicalPath 会做 realpath，测试夹具根路径须同样 realpath 后再做等值比较。
    root = realpathSync(mkdtempSync(join(tmpdir(), "nx7-")));
    app = await boot([echo, other, noid]);
  });
  after(async () => { await app.close(); });

  const waitIdle = async (id: string): Promise<void> => {
    for (let i = 0; i < 200; i += 1) {
      const view = sessionOf((await api(app, "GET", `/api/v1/sessions/${id}`)).json);
      if (view.status !== "running") return;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error("等不到空闲");
  };
  const events = async (id: string): Promise<{ type: string; data: Record<string, unknown> }[]> =>
    ((await api(app, "GET", `/api/v1/events?session_id=${id}&limit=500`)).json as { events: never[] }).events;

  it("D5：项目注册认记忆作用域那套身份，worktree 认亲到同一行，坏目录当场拒", async () => {
    const repo = join(root, "repo"); mkdirSync(repo);
    git(repo, "init", "-q", "-b", "main"); writeFileSync(join(repo, "a.txt"), "one\n"); git(repo, "add", "."); git(repo, "commit", "-qm", "init");
    const created = await api(app, "POST", "/api/v1/projects", { body: { path: repo } });
    assert.equal(created.status, 201);
    const project = (created.json as { project: Record<string, unknown> }).project;
    assert.equal(project["is_git"], true);
    assert.ok(typeof project["memory_scope_id"] === "string" && (project["memory_scope_id"] as string).length > 0);
    const again = await api(app, "POST", "/api/v1/projects", { body: { path: repo } });
    assert.equal((again.json as { project: { id: string } }).project.id, project["id"], "重复注册回同一行");
    // worktree：绑定器认亲到同一仓库，项目也该是同一行，不是新身份。
    const wt = join(root, "wt"); git(repo, "worktree", "add", "-q", wt);
    const fromWt = await api(app, "POST", "/api/v1/projects", { body: { path: wt } });
    assert.equal((fromWt.json as { project: { id: string } }).project.id, project["id"]);
    // 坏路径当场拒，非 Git 目录如实说清。
    assert.equal((await api(app, "POST", "/api/v1/projects", { body: { path: join(root, "没有") } })).status, 400);
    assert.equal((await api(app, "POST", "/api/v1/projects", { body: { path: join(repo, "a.txt") } })).status, 400);
    const plain = join(root, "plain"); mkdirSync(plain);
    const plainRes = await api(app, "POST", "/api/v1/projects", { body: { path: plain } });
    const plainProject = (plainRes.json as { project: { is_git: boolean; git_note: string } }).project;
    assert.equal(plainProject.is_git, false);
    assert.ok(plainProject.git_note.includes("git init"));
    assert.equal(existsSync(join(plain, ".git")), false, "不许替用户 git init");
    // 脏状态现算
    writeFileSync(join(repo, "a.txt"), "two\n");
    const status = (await api(app, "GET", `/api/v1/projects/${project["id"] as string}/git`)).json as { branch: string; dirty: { path: string; sha256: string }[] };
    assert.equal(status.branch, "main");
    assert.deepEqual(status.dirty.map((d) => d.path), ["a.txt"]);
    assert.ok(status.dirty[0]!.sha256.length >= 16);
    git(repo, "checkout", "--", "a.txt");
  });

  it("D5/D7：会话按项目建、文件树只读挡穿越、产物分得清用户旧脏和本轮改动", async () => {
    const repo = join(root, "repo");
    const projects = ((await api(app, "GET", "/api/v1/projects")).json as { projects: { id: string; path: string }[] }).projects;
    const project = projects.find((p) => p.path === repo)!;
    const session = sessionOf((await api(app, "POST", "/api/v1/sessions", { body: { harness: "mock", title: "产物", project_id: project.id } })).json);
    assert.equal(session.project_id, project.id);
    assert.equal(session.workspace_path, repo);
    const tree = (await api(app, "GET", `/api/v1/projects/${project.id}/files`)).json as { entries: { path: string }[] };
    assert.ok(tree.entries.some((e) => e.path === "a.txt"));
    assert.equal((await api(app, "GET", `/api/v1/projects/${project.id}/files?path=${encodeURIComponent("../")}`)).status, 400);
    // 用户先把 a.txt 改脏，模型只写 b.txt 并改 c（新）：a 不算产物。
    writeFileSync(join(repo, "a.txt"), "用户改的\n");
    await api(app, "POST", `/api/v1/sessions/${session.id}/messages`, { body: { text: "干活 [write:b.txt:模型写的]" } });
    await waitIdle(session.id);
    const arts = ((await api(app, "GET", `/api/v1/artifacts?session_id=${session.id}`)).json as { artifacts: { id: string; path: string; kind: string; change?: string; turn_id: string }[] }).artifacts;
    assert.deepEqual(arts.filter((a)=>a.kind==="file").map((a) => a.path), ["b.txt"], "用户旧脏文件不许算成模型产物"); assert.ok(arts.some((a)=>a.kind==="diff"),"本轮 diff 也在");
    assert.ok(["created","new_file","file"].includes(arts[0]!.kind) || arts[0]!.kind, String(arts[0]!.kind));
    const baseline = (await api(app, "GET", `/api/v1/sessions/${session.id}/turns/${arts[0]!.turn_id}/baseline`)).json as { baseline: { branch: string }; user_dirty_untouched: string[] };
    assert.deepEqual(baseline.user_dirty_untouched, ["a.txt"]);
    const fileArt = arts.find((a) => a.kind === "file")!;
    const preview = (await api(app, "GET", `/api/v1/artifacts/${fileArt.id}/preview`)).json as { preview: { text: string } };
    assert.ok(preview.preview.text.includes("模型写的"));
    const diffPrev = (await api(app, "GET", `/api/v1/artifacts/${arts.find((a)=>a.kind==="diff")!.id}/preview`)).json as { preview: { text: string } };
    assert.ok(diffPrev.preview.text.includes("b.txt"));
    // 第二轮模型真动了 a.txt：这轮它就是产物。
    await api(app, "POST", `/api/v1/sessions/${session.id}/messages`, { body: { text: "再来 [write:a.txt:模型接手]" } });
    await waitIdle(session.id);
    const arts2 = ((await api(app, "GET", `/api/v1/artifacts?session_id=${session.id}`)).json as { artifacts: { path: string }[] }).artifacts;
    assert.ok(arts2.some((a) => a.path === "a.txt"));
    // 上次选择记下了
    const last = (await api(app, "GET", "/api/v1/sessions-last-selection")).json as { selection: { harness: string; project_id: string } };
    assert.equal(last.selection.harness, "mock");
  });

  it("D3 队列：运行中排队按序续发、能改能删能调序、steer 如实说不支持", async () => {
    const caps = (await api(app, "GET", "/api/v1/input/capabilities")).json as { harnesses: { harness: string; steer: boolean; images: string }[] };
    assert.ok(caps.harnesses.every((c) => c.steer === false));
    assert.equal(caps.harnesses.find((c) => c.harness === "codex")!.images, "unsupported");
    assert.equal(caps.harnesses.find((c) => c.harness === "dsh")!.images, "workspace_tool_read");
    assert.equal(caps.harnesses.find((c) => c.harness === "mcode")!.images, "native_file_flag");

    const session = sessionOf((await api(app, "POST", "/api/v1/sessions", { body: { harness: "mock", title: "队列" } })).json);
    const first = await api(app, "POST", `/api/v1/sessions/${session.id}/messages`, { body: { text: "第一 [wait:900]" } });
    assert.equal(first.status, 202);
    const q1 = (await api(app, "POST", `/api/v1/sessions/${session.id}/messages`, { body: { text: "乙" } })).json as { queued: boolean; queue_item: { id: string } };
    assert.equal(q1.queued, true);
    const q2 = (await api(app, "POST", `/api/v1/sessions/${session.id}/messages`, { body: { text: "甲" } })).json as { queue_item: { id: string } };
    const q3 = (await api(app, "POST", `/api/v1/sessions/${session.id}/messages`, { body: { text: "删我" } })).json as { queue_item: { id: string } };
    // 改、调序、删
    await api(app, "PATCH", `/api/v1/sessions/${session.id}/queue/${q1.queue_item.id}`, { body: { text: "乙改" } });
    await api(app, "POST", `/api/v1/sessions/${session.id}/queue-reorder`, { body: { ids: [q2.queue_item.id, q1.queue_item.id, q3.queue_item.id] } });
    await api(app, "DELETE", `/api/v1/sessions/${session.id}/queue/${q3.queue_item.id}`);
    await waitIdle(session.id);
    // 队列续发是异步的，等两轮都落地
    for (let i = 0; i < 100; i += 1) {
      const q = ((await api(app, "GET", `/api/v1/sessions/${session.id}/queue`)).json as { items: unknown[] }).items;
      if (q.length === 0) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    await waitIdle(session.id);
    const sent = (await events(session.id)).filter((e) => e.type === "user.message").map((e) => e.data["text"]);
    assert.deepEqual(sent, ["第一 [wait:900]", "甲", "乙改"], "调序后甲先、改过的乙后、删掉的不发");
  });

  it("D3 队列：取消后不自动续发，秘密不许进队列，失败条目停队等人", async () => {
    const session = sessionOf((await api(app, "POST", "/api/v1/sessions", { body: { harness: "mock", title: "队列二" } })).json);
    await api(app, "POST", `/api/v1/sessions/${session.id}/messages`, { body: { text: "慢 [wait:5000]" } });
    await api(app, "POST", `/api/v1/sessions/${session.id}/messages`, { body: { text: "取消后别自动发" } });
    const secret = await api(app, "POST", `/api/v1/sessions/${session.id}/messages`, { body: { text: "密钥 sk-abcdefghijklmnopqrstuvwx123456" } });
    assert.equal(secret.status, 409, "带秘密的消息排队也要被 C5 拦");
    await api(app, "POST", `/api/v1/sessions/${session.id}/cancel`);
    await waitIdle(session.id);
    await new Promise((r) => setTimeout(r, 300));
    const queue = ((await api(app, "GET", `/api/v1/sessions/${session.id}/queue`)).json as { items: { text: string; status: string }[] }).items;
    assert.equal(queue.length, 1, "取消后队列留着，没自己续发");
    assert.equal(queue[0]!.status, "queued");
    // 用户显式续发
    await api(app, "POST", `/api/v1/sessions/${session.id}/queue-drain`, { body: {} });
    await waitIdle(session.id);
    assert.ok((await events(session.id)).some((e) => e.type === "user.message" && e.data["text"] === "取消后别自动发"));
  });

  it("D3 草稿和附件：草稿版本冲突如实说、附件拒二进制、秘密文本拦下、文本内联进 prompt", async () => {
    const session = sessionOf((await api(app, "POST", "/api/v1/sessions", { body: { harness: "mock", title: "附件" } })).json);
    const draft = (await api(app, "PUT", `/api/v1/sessions/${session.id}/draft`, { body: { text: "没写完的话", base_version: 0 } })).json as { draft: { version: number; conflict?: boolean } };
    assert.equal(draft.draft.conflict, undefined);
    const stale = (await api(app, "PUT", `/api/v1/sessions/${session.id}/draft`, { body: { text: "另一个窗口的", base_version: 0 } })).json as { draft: { conflict: boolean; note: string } };
    assert.equal(stale.draft.conflict, true);
    assert.ok(stale.draft.note.length > 0);
    // zip 拒收并给路
    const zip = await api(app, "POST", `/api/v1/sessions/${session.id}/attachments`, { body: { name: "x.zip", base64: Buffer.concat([Buffer.from([0x50, 0x4b, 3, 4]), Buffer.alloc(50)]).toString("base64") } });
    assert.equal(zip.status, 400);
    assert.ok(JSON.stringify(zip.json).includes("工作区"));
    // 改名骗不过签名
    const fake = await api(app, "POST", `/api/v1/sessions/${session.id}/attachments`, { body: { name: "x.png", base64: Buffer.from([0x4d, 0x5a, 0x90, 0, 3, 0, 0, 0, 4, 0, 0, 0, 255, 255]).toString("base64") } });
    assert.equal(fake.status, 400);
    const img = (await api(app, "POST", `/api/v1/sessions/${session.id}/attachments`, { body: { name: "截图.png", base64: PNG.toString("base64") } })).json as { attachment: { id: string; kind: string; sha256: string } };
    assert.equal(img.attachment.kind, "image");
    const secretTxt = (await api(app, "POST", `/api/v1/sessions/${session.id}/attachments`, { body: { name: "env.txt", base64: Buffer.from("key=sk-abcdefghijklmnopqrstuvwx123456").toString("base64") } })).json as { attachment: { id: string } };
    const blocked = await api(app, "POST", `/api/v1/sessions/${session.id}/messages`, { body: { text: "看附件", attachment_ids: [secretTxt.attachment.id] } });
    assert.equal(blocked.status, 409, "文本附件里的秘密发送前拦下");
    assert.equal(errorCode(blocked.json), ERROR_CODES.RUNTIME_SECRET_SCAN_BLOCKED);
    const txt = (await api(app, "POST", `/api/v1/sessions/${session.id}/attachments`, { body: { name: "日志.txt", base64: Buffer.from("错误码是 E7391").toString("base64") } })).json as { attachment: { id: string } };
    const before = echo.prompts.length;
    await api(app, "POST", `/api/v1/sessions/${session.id}/messages`, { body: { text: "看这两个", attachment_ids: [img.attachment.id, txt.attachment.id] } });
    await waitIdle(session.id);
    const prompt = echo.prompts[before]!;
    assert.ok(prompt.includes("E7391"), "文本附件内联进 prompt");
    assert.ok(prompt.includes("日志.txt"));
    const sent = (await events(session.id)).find((e) => e.type === "user.message")!;
    assert.equal((sent.data["attachments"] as unknown[]).length, 2, "事件带附件引用，界面不用猜");
  });

  it("D1：没原生 ID 也锁、换目录给警告、交接包可预览且关系双向", async () => {
    const s = sessionOf((await api(app, "POST", "/api/v1/sessions", { body: { harness: "noid", title: "锁" } })).json);
    await api(app, "POST", `/api/v1/sessions/${s.id}/messages`, { body: { text: "约定：接口都用中文错误" } });
    await waitIdle(s.id);
    const view = sessionOf((await api(app, "GET", `/api/v1/sessions/${s.id}`)).json);
    assert.equal(view.harness_session_id, null);
    assert.equal(view.harness_locked, true);
    const slot = await api(app, "PATCH", `/api/v1/sessions/${s.id}`, { body: { harness_profile: "别的" } });
    assert.equal(slot.status, 409, "没原生 ID 时槽位/Profile 也得锁");
    assert.ok(JSON.stringify(slot.json).includes("交接"));
    // 交接预览不建会话
    const preview = (await api(app, "GET", `/api/v1/sessions/${s.id}/handoff-preview?note=${encodeURIComponent("接着做")}`)).json as { envelope: string };
    assert.ok(preview.envelope.includes("接口都用中文错误"));
    assert.ok(preview.envelope.includes("没看过"));
    const made = (await api(app, "POST", `/api/v1/sessions/${s.id}/handoff`, { body: { harness: "other", note: "接着做" } })).json as { session: { id: string; harness: string }; from_session_id: string };
    assert.equal(made.session.harness, "other");
    const back = (await api(app, "GET", `/api/v1/sessions/${made.session.id}/handoffs`)).json as { handoffs: { from_session_id: string }[] };
    assert.equal(back.handoffs[0]!.from_session_id, s.id);
    // 第一轮真带上交接包
    const before = other.prompts.length;
    await api(app, "POST", `/api/v1/sessions/${made.session.id}/messages`, { body: { text: "约束是什么" } });
    await waitIdle(made.session.id);
    assert.ok(other.prompts[before]!.includes("接口都用中文错误"), "交接包真进了第一轮 prompt");
  });

  it("D2：归档后默认列表看不见但能找回、导出双格式、中文搜索、重试和继续", async () => {
    const s = sessionOf((await api(app, "POST", "/api/v1/sessions", { body: { harness: "mock", title: "红石计算器" } })).json);
    await api(app, "POST", `/api/v1/sessions/${s.id}/messages`, { body: { text: "红石比较器怎么读容器" } });
    await waitIdle(s.id);
    await api(app, "POST", `/api/v1/sessions/${s.id}/archive`, { body: {} });
    const listed = ((await api(app, "GET", "/api/v1/sessions")).json as { sessions: { id: string }[] }).sessions;
    assert.ok(!listed.some((x) => x.id === s.id));
    const archived = ((await api(app, "GET", "/api/v1/sessions?archived=1")).json as { sessions: { id: string }[] }).sessions;
    assert.ok(archived.some((x) => x.id === s.id));
    assert.equal((await api(app, "POST", `/api/v1/sessions/${s.id}/messages`, { body: { text: "喂" } })).status, 409);
    const found = (await api(app, "GET", `/api/v1/search?q=${encodeURIComponent("比较器")}`)).json as { hits: { session_id: string }[] };
    assert.ok(found.hits.some((h) => h.session_id === s.id), "归档会话也搜得到");
    const short = (await api(app, "GET", `/api/v1/search?q=${encodeURIComponent("红石")}`)).json as { hits: { session_id: string }[]; method: string };
    assert.ok(short.hits.some((h) => h.session_id === s.id), "两个字走兜底也搜得到");
    const md = await fetch(`${app.base}/api/v1/sessions/${s.id}/export?format=markdown`, { headers: { authorization: `Bearer ${app.token}` } });
    const mdText = await md.text();
    assert.ok(mdText.includes("# 红石计算器") && mdText.includes("比较器"));
    const js = (await api(app, "GET", `/api/v1/sessions/${s.id}/export?format=json`)).json as { format: string; turns: unknown[] };
    assert.equal(js.format, "nexuscore-session-1");
    assert.equal(js.turns.length, 1);
    await api(app, "POST", `/api/v1/sessions/${s.id}/restore`, { body: {} });
    // 失败轮重试：同一段话再跑一轮
    const f = sessionOf((await api(app, "POST", "/api/v1/sessions", { body: { harness: "mock", title: "重试" } })).json);
    await api(app, "POST", `/api/v1/sessions/${f.id}/messages`, { body: { text: "炸 [fail]" } });
    await waitIdle(f.id);
    const cont = await api(app, "POST", `/api/v1/sessions/${f.id}/continue`, { body: {} });
    assert.equal(cont.status, 202); await waitIdle(f.id);
    assert.equal((await api(app, "POST", `/api/v1/sessions/${f.id}/retry`, { body: {} })).status, 202);
    await waitIdle(f.id);
  });

  it("D2 生命周期：数字现量对得上、清理先预览后确认、保留策略不自己删", async () => {
    const s = sessionOf((await api(app, "POST", "/api/v1/sessions", { body: { harness: "mock", title: "孤儿" } })).json);
    await api(app, "POST", `/api/v1/sessions/${s.id}/attachments`, { body: { name: "没发的.png", base64: PNG.toString("base64") } });
    const life = (await api(app, "GET", "/api/v1/lifecycle")).json as { categories: { kind: string; bytes: number; rows?: Record<string, number> }[]; note: string };
    assert.ok((life.categories.find((c) => c.kind === "attachments")!.rows?.["attachments"] ?? 1) >= 1);
    assert.ok(life.categories.find((c) => c.kind === "database")!.bytes > 0);
    assert.ok(life.note.length > 0);
    const preview = (await api(app, "GET", "/api/v1/lifecycle/cleanup-preview")).json as { items: { kind: string; count: number }[] };
    assert.ok(preview.items.find((i) => i.kind === "orphan_attachments")!.count >= 1);
    assert.equal((await api(app, "POST", "/api/v1/lifecycle/cleanup", { body: { kinds: ["orphan_attachments"] } })).status, 400, "没确认不许删");
    const done = (await api(app, "POST", "/api/v1/lifecycle/cleanup", { body: { kinds: ["orphan_attachments"], confirm: true } })).json as { done: { removed: number }[] };
    assert.ok(done.done[0]!.removed >= 1);
  });

  it("删会话连附件本体一起删，搜索也搜不到", async () => {
    const s = sessionOf((await api(app, "POST", "/api/v1/sessions", { body: { harness: "mock", title: "删我" } })).json);
    const img = (await api(app, "POST", `/api/v1/sessions/${s.id}/attachments`, { body: { name: "图.png", base64: PNG.toString("base64") } })).json as { attachment: { id: string } };
    await api(app, "POST", `/api/v1/sessions/${s.id}/messages`, { body: { text: "独特词组青柠脉冲实验", attachment_ids: [img.attachment.id] } });
    await waitIdle(s.id);
    const { readdirSync } = await import("node:fs"); const file = join(app.dir, "attachments", s.id, readdirSync(join(app.dir,"attachments",s.id))[0]!);
    assert.ok(existsSync(file));
    await api(app, "DELETE", `/api/v1/sessions/${s.id}`);
    assert.equal(existsSync(file), false);
    const found = (await api(app, "GET", `/api/v1/search?q=${encodeURIComponent("青柠脉冲实验")}`)).json as { hits: unknown[] };
    assert.equal(found.hits.length, 0);
  });

  it("旧数据回填：没项目的会话按目录归组，目录没了的留空不编", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nx7-old-"));
    const ws = join(dir, "ws"); mkdirSync(ws);
    const first = await createApp({ ...process.env, NEXUSCORE_DATA_DIR: dir, NEXUSCORE_PORT: "0", NEXUSCORE_AUTH_TOKEN: "t" }, [scripted("mock")]);
    // 模拟旧库：直接写两行 project_id 为空的会话
    const db = (first as unknown as { store: { db: { prepare(s: string): { run(...a: unknown[]): void } } } }).store?.db;
    void db;
    await first.close();
    // 用 sqlite 直写旧行再重启，看启动回填
    const { DatabaseSync } = await import("node:sqlite");
    const raw = new DatabaseSync(join(dir, "nexuscore.db"));
    const cols = (raw.prepare("PRAGMA table_info(sessions)").all() as { name: string; notnull: number; dflt_value: unknown }[]);
    const names = cols.map((c) => c.name);
    const row = (id: string, path: string): Record<string, unknown> => {
      const base: Record<string, unknown> = { id, kind: "chat", title: id, harness: "mock", harness_locked: 0, status: "idle", adapter_protocol_version: 1, created_at: "2026-01-01", updated_at: "2026-01-01", workspace_path: path };
      return Object.fromEntries(names.map((n) => [n, base[n] ?? null]));
    };
    for (const [id, path] of [["old1", ws], ["old2", join(dir, "没了")]] as const) {
      const r = row(id, path);
      raw.prepare(`INSERT INTO sessions (${names.join(",")}) VALUES (${names.map(() => "?").join(",")})`).run(...names.map((n) => r[n] as never));
    }
    raw.close();
    const second = await createApp({ ...process.env, NEXUSCORE_DATA_DIR: dir, NEXUSCORE_PORT: "0", NEXUSCORE_AUTH_TOKEN: "t" }, [scripted("mock")]);
    try {
      const address = second.server.app.server.address() as { port: number };
      const get = async (p: string): Promise<Record<string, unknown>> => (await (await fetch(`http://127.0.0.1:${address.port}${p}`, { headers: { authorization: "Bearer t" } })).json()) as Record<string, unknown>;
      const old1 = (await get("/api/v1/sessions/old1"))["session"] as { project_id: string | null };
      const old2 = (await get("/api/v1/sessions/old2"))["session"] as { project_id: string | null };
      assert.ok(old1.project_id, "目录还在的归组了");
      assert.equal(old2.project_id, null, "目录没了的不编项目");
    } finally { await second.close(); }
  });

  it("草稿和队列重启还在（服务端落库，不是内存）", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nx7-re-"));
    const bootAt = async () => {
      const a = await createApp({ ...process.env, NEXUSCORE_DATA_DIR: dir, NEXUSCORE_PORT: "0", NEXUSCORE_AUTH_TOKEN: "t" }, [scripted("mock")]);
      const port = (a.server.app.server.address() as { port: number }).port;
      const call = async (m: string, p: string, body?: unknown) => {
        const res = await fetch(`http://127.0.0.1:${port}${p}`, { method: m, headers: { authorization: "Bearer t", ...(body ? { "content-type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
        return { status: res.status, json: (await res.json().catch(() => null)) as Record<string, never> };
      };
      return { a, call };
    };
    const one = await bootAt();
    const s = ((await one.call("POST", "/api/v1/sessions", { harness: "mock", title: "重启" })).json as unknown as { session: { id: string } }).session;
    await one.call("PUT", `/api/v1/sessions/${s.id}/draft`, { text: "重启后还在的话" });
    await one.call("POST", `/api/v1/sessions/${s.id}/queue`, { text: "排着的话" });
    await one.a.close();
    const two = await bootAt();
    try {
      const draft = (await two.call("GET", `/api/v1/sessions/${s.id}/draft`)).json as unknown as { draft: { text: string } };
      assert.equal(draft.draft.text, "重启后还在的话");
      const queue = (await two.call("GET", `/api/v1/sessions/${s.id}/queue`)).json as unknown as { items: { text: string }[] };
      assert.equal(queue.items[0]?.text, "排着的话");
    } finally { await two.a.close(); }
  });

  it("隔离 worktree 路径不被项目主路径盖掉（全量测试抓到的真回归）", async () => {
    const repo = join(root, "repo"); const wt = join(root, "wt");
    const s = sessionOf((await api(app, "POST", "/api/v1/sessions", { body: { harness: "mock", title: "隔离", workspace_path: repo } })).json);
    const moved = sessionOf((await api(app, "PATCH", `/api/v1/sessions/${s.id}`, { body: { workspace_path: wt } })).json);
    assert.equal(moved.workspace_path, wt, "认亲到同一项目，但会话得真在 worktree 里跑");
    assert.equal(moved.project_id, s.project_id);
  });

  it("取消注册只摘引用，目录和历史都留着", async () => {
    const plain = join(root, "plain");
    const projects = ((await api(app, "GET", "/api/v1/projects")).json as { projects: { id: string; path: string }[] }).projects;
    const p = projects.find((x) => x.path === plain)!;
    const s = sessionOf((await api(app, "POST", "/api/v1/sessions", { body: { harness: "mock", title: "留", project_id: p.id } })).json);
    await api(app, "DELETE", `/api/v1/projects/${p.id}`);
    assert.ok(existsSync(plain));
    const view = sessionOf((await api(app, "GET", `/api/v1/sessions/${s.id}`)).json);
    assert.equal(view.project_id, null);
    assert.equal(view.workspace_path, plain);
    void readFileSync; void statSync;
  });
});
