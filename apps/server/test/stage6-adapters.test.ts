import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { AdapterRunInput, ToolChannelHandle } from "@nexuscore/contracts";
import { buildDshPatch } from "../src/adapters/dsh.js";
import { findHermesInstallHome, linkHermesInstallDeps } from "../src/adapters/hermes.js";
import { ensureMcodeNativeMemoryOff, syncMcodeToolBridge } from "../src/adapters/mcode.js";
import { configHash } from "../src/providers/service.js";

const channel: ToolChannelHandle = { transport:"mcp_stdio", server_name:"nexuscore", mcp_config_file:"/t/mcp.json", bridge_config_file:"/t/bridge.json", shim_path:"/t/shim.js", cli_path:"/t/cli.js", node_path:"/usr/bin/node", tools:["nexus_status.session"], expires:"turn_end" };
function input(over: Partial<AdapterRunInput> = {}): AdapterRunInput { return { session_id:"s",turn_id:"t",ordinal:1,text:"hi",harness_session_id:null,model:"M1",effort:"high",permission_mode:null,workspace_path:"/ws",harness_slot:null,harness_profile:null,signal:new AbortController().signal,...over }; }

describe("第六阶段适配器真形状", () => {
  it("DSH patch：密钥只写变量名，MCP 走 insert，官方路由只钉模型", () => {
    const patch = buildDshPatch(input({ tool_channel:channel, instance_run:{ instance_id:"i",provider_id:"p",provider_protocol:"anthropic_compat",home_path:null,env:{NEXUSCORE_DSH_API_KEY:"SECRET-VALUE"},model:"M1",config_files:[],notes:[],provider_run:{provider_id:"p",name:"x",protocol:"anthropic_compat",base_url:"https://api.minimaxi.com/anthropic",official:false,native_id:"nexuscore-x",models:[{id:"M1",label:"M1",source:"user_entered",context_tokens:512000,max_output_tokens:8192,multimodal:true,efforts:["low","high"]}]} } }), "/ws")!;
    assert.match(patch,/apiKeyEnv: NEXUSCORE_DSH_API_KEY/); assert.equal(patch.includes("SECRET-VALUE"),false);
    assert.match(patch,/- insert:/); assert.match(patch,/dsh-mcp-client/); assert.match(patch,/NEXUSCORE_TOOL_BRIDGE_CONFIG/);
    assert.match(patch,/reasoning: high/); assert.match(patch,/input: \[text, image\]/);
    const official = buildDshPatch(input({ instance_run:{ instance_id:"i",provider_id:"p",provider_protocol:"openai_compat",home_path:null,env:{},model:"deepseek-x",config_files:[],notes:[],provider_run:{provider_id:"p",name:"d",protocol:"openai_compat",base_url:null,official:false,native_id:"nexuscore-d",models:[]} } }), "/ws")!;
    assert.match(official,/deepseek-official/); assert.equal(official.includes("llm-pi-ai"),false);
    assert.equal(buildDshPatch(input({model:null}),"/ws"),null);
  });
  it("mcode 原生记忆四键关上且不抹别的块；mcp.json 保留别人的 server", () => {
    const dir=mkdtempSync(join(tmpdir(),"stage6-mcode-"));
    writeFileSync(join(dir,"config.yaml"),"minimaxModelSource: minimax_api_key\nmemory:\n  enabled: true\n  v2_enabled: true\n  v2:\n    writeEnabled: true\n    recallEnabled: true\nmyOwn: keep\n");
    ensureMcodeNativeMemoryOff(dir); const yaml=readFileSync(join(dir,"config.yaml"),"utf8");
    assert.equal((yaml.match(/false/g)??[]).length>=4,true); assert.match(yaml,/myOwn: keep/);
    writeFileSync(join(dir,"mcp.json"),JSON.stringify({mcpServers:{mine:{command:"x"}}}));
    syncMcodeToolBridge(dir,channel); let mcp=JSON.parse(readFileSync(join(dir,"mcp.json"),"utf8"));
    assert.ok(mcp.mcpServers.mine); assert.deepEqual(mcp.mcpServers.nexuscore,{command:"/usr/bin/node",args:["/t/shim.js"]});
    assert.equal(JSON.stringify(mcp).includes("bridge.json"),false,"capability 路径不进静态文件");
    syncMcodeToolBridge(dir,null); mcp=JSON.parse(readFileSync(join(dir,"mcp.json"),"utf8"));
    assert.ok(mcp.mcpServers.mine); assert.equal(mcp.mcpServers.nexuscore,undefined);
    writeFileSync(join(dir,"mcp.json"),"{坏"); assert.throws(()=>syncMcodeToolBridge(dir,channel),/合法 JSON/);
  });
  it("Hermes 安装 home 从 shim 链解析，依赖软链不覆盖已有目录", () => {
    const dir=mkdtempSync(join(tmpdir(),"stage6-hermes-"));
    const install=join(dir,"install-home"); mkdirSync(join(install,"tools"),{recursive:true}); mkdirSync(join(install,"installs"),{recursive:true});
    const inner=join(dir,"agent/bin/hermes"); mkdirSync(join(dir,"agent/bin"),{recursive:true});
    writeFileSync(inner,`#!/bin/sh\nexec ${install}/tools/python-3.14-linux/bin/python3 -I -c x\n`);
    const exe=join(dir,"hermes"); writeFileSync(exe,`#!/bin/sh\nexec ${inner} "$@"\n`);
    assert.equal(findHermesInstallHome(exe,""),install);
    const home=join(dir,"instance"); mkdirSync(join(home,"tools"),{recursive:true});
    assert.deepEqual(linkHermesInstallDeps(home,install,process.platform),["installs"]);
    assert.ok(existsSync(join(home,"installs")));
  });
  it("Hermes 自己播种 plugins 不算漂移，用户改模型照算", () => {
    const base="model:\n  default: M1\n";
    assert.equal(configHash("hermes",base),configHash("hermes",`${base}plugins:\n  enabled:\n    - google\n_default_plugins_installed:\n  - google\n`));
    assert.notEqual(configHash("hermes",base),configHash("hermes","model:\n  default: M2\n"));
  });
});
