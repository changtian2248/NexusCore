import assert from "node:assert/strict";
import path from "node:path";
import { testDesktop } from "./_theme-browser.mjs";
import { setTimeout as wait } from "node:timers/promises";
await testDesktop(
  async ({ browser: b, cli }) => {
    if (await b.eval("!!document.querySelector('.theme-boot')")) await b.key("Escape");
    await b.wait("!document.querySelector('.theme-boot')");
    await b.wait("document.querySelector('[data-testid=m5-onboarding]')");
    await b.settle();
    assert.equal(
      await b.eval("document.querySelector('.m5-modal-foot').getBoundingClientRect().bottom <= innerHeight"),
      true,
    );
    await b.shot(path.resolve(process.env.NEXUSCORE_THEME_EVIDENCE, "first-run.png"));
    await b.click("[data-testid=m5-onboarding] summary");
    await b.wait("document.querySelector('[data-testid=m5-onboarding] details[open] .a5-list .a5-group')");
    await b.settle();
    await b.shot(path.resolve(process.env.NEXUSCORE_THEME_EVIDENCE, "sign-in.png"));
    await b.click("[data-testid=m5-onboarding] .m5-icon-btn");
    await b.wait("!document.querySelector('.m5-steps')");
    const post = async (path, data) => {
      const r = await b.eval(
        `fetch('/api/v1/${path}',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(${JSON.stringify(data)})}).then(async r=>r.ok?await r.json():{failure:r.status})`,
      );
      if (r.failure) throw Error(path + " " + r.failure);
      return r;
    };
    const { session } = await post("sessions", { harness: "mock", title: "界面验收 · 模拟会话" });
    await post("teams", {
      name: "版本评审组",
      parent_session_id: session.id,
      lead: { name: "协调员", harness_id: "mock" },
      members: [{ name: "评审员", harness_id: "mock" }],
    });
    await post("quota-center/windows", {
      provider_id: "demo",
      label: "开发池 · 主账户",
      source: "manual",
      window_kind: "five_hours",
      unit: "tokens",
      limit: 80000,
      used: 18500,
    });
    await post("quota-center/windows", {
      provider_id: "review",
      label: "评审池",
      source: "estimated",
      window_kind: "week",
      unit: "requests",
      limit: 120,
      used: 76,
    });
    await post("quota-center/cooldowns", {
      harness: "codex",
      duration_seconds: 3600,
      reason: "测试窗口达到限额",
    });
    await post("dispatch/rules", {
      name: "核心模块变更评审",
      task_kind: "review",
      path_globs: ["src/**"],
      target_harness_id: "codex",
      target_model: "gpt-5",
      priority: 90,
    });
    for (const name of ["ember", "plain", "abyss"]) {
      if (name !== "ember") cli("theme", "set", name);
      await b.wait(
        `document.querySelector('.host-root[data-pack="nexus-theme-${name}"][data-bridge-status=ready]')`,
      );
      const shot = async (id) => {
        await wait(470);
        await b.settle();
        await b.shot(path.resolve(process.env.NEXUSCORE_THEME_EVIDENCE, name + "-" + id + ".png"));
      };
      await b.click("[data-ws=desk]");
      await b.click("[data-desk=budget]");
      await b.wait("document.body.innerText.includes('开发池')");
      await shot("quota");
      await b.click("[data-desk=dispatch]");
      await b.wait("document.querySelector('input[name=paths]')");
      await b.eval(
        "document.querySelector('input[name=task_kind]').value='review';document.querySelector('input[name=paths]').value='src/main.ts';document.querySelector('input[name=paths]').form.requestSubmit()",
      );
      await b.wait("document.body.innerText.includes('命中 ·')");
      await shot("rules");
      await b.click(".nc-control article button");
      await b.wait("document.querySelector('input[name=priority]')");
      await b.eval(
        "var field=document.querySelector('input[name=priority]');field.value='" +
          (91 + ["ember", "plain", "abyss"].indexOf(name)) +
          "';field.form.requestSubmit()",
      );
      await b.wait("!document.querySelector('input[name=priority]')");

      await b.click("[data-ws=settings]");
      for (const tab of ["diagnostics", "security", "ui-pack"]) {
        await b.click("#m5-tab-" + tab);
        if (tab === "ui-pack") await b.wait("document.querySelector('option[value=hide_to_tray]')");
        await shot(tab);
        if (tab === "ui-pack") {
          assert.equal(
            await b.eval("document.querySelector('.nc-control input[type=checkbox]').checked"),
            false,
          );
          for (const pref of ["quit", "hide_to_tray"]) {
            await b.eval(
              `(()=>{const s=document.querySelector('.nc-control select');s.value='${pref}';s.dispatchEvent(new Event("change",{bubbles:true}))})()`,
            );
            await b.wait(`document.querySelector('.nc-control select:enabled')?.value==='${pref}'`);
          }
        }
      }
      await b.viewport(390, 844);
      await b.wait("document.querySelector('.nc-mobile') && document.body.innerText.includes('开发池')");
      console.log(
        name,
        await b.eval(
          "[document.querySelector('.nc-mobile').scrollWidth,document.body.scrollWidth,document.querySelectorAll('.nc-mobile button').length]",
        ),
      );
      assert.equal(
        await b.eval(
          "document.querySelectorAll('.nc-mobile button,.nc-mobile input,.nc-mobile select').length",
        ),
        0,
      );
      assert.equal(await b.eval("document.body.innerText.includes('null')"), false);
      await shot("mobile");
      await b.viewport(1440, 960);
      await wait(450);
      await b.eval("window.dispatchEvent(new Event('nexuscore:open-onboarding'))");
      await b.wait("document.querySelectorAll('.m5-step').length>=2");
      await b.eval("document.querySelectorAll('.m5-step')[1].click()");
      await shot("wizard");
      await b.click("[data-testid=m5-onboarding] .m5-icon-btn");
      await b.wait("!document.querySelector('.m5-steps')");
      await wait(250);
      await b.click(".team-item");
      await b.wait("document.querySelector('[data-testid=team-tab-panel-members] .nc-control code')");
      await shot("identity");
    }
    assert.deepEqual(b.errors, []);
  },
  { firstRun: true },
);
