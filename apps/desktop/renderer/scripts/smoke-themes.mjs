#!/usr/bin/env node
import assert from "node:assert/strict";
import path from "node:path";
import { testDesktop } from "./_theme-browser.mjs";

const out = process.env.NEXUSCORE_THEME_EVIDENCE;
await testDesktop(async ({ browser: b, cli, restart }) => {
  assert.deepEqual(cli("theme", "list").packs.map((p) => p.id), ["nexus-theme-ember", "nexus-theme-plain", "nexus-theme-abyss"]);
  assert.equal(cli("theme", "current").active.id, "nexus-theme-ember");
  console.log("PASS  CLI list / current, new profile opens Ember");
  if (await b.eval("!!document.querySelector('.theme-boot')")) await b.key("Escape");
  await b.wait("!document.querySelector('.theme-boot')");
  const sandbox = await b.eval("document.querySelector('iframe').sandbox.value");
  assert.equal(sandbox, "allow-scripts allow-forms allow-popups allow-modals");
  assert.equal(await b.frame("window.origin"), "null");
  assert.deepEqual(await b.frame("NexusUI.getContext().pack.capabilities"), []);
  assert.equal(await b.frame("(()=>{try {parent.document;return false;} catch {return true;}})()"), true);
  console.log("PASS  opaque origin, no implicit permissions, parent inaccessible");
  const origin = await b.eval("performance.timeOrigin");
  await b.click('[data-ws="settings"]');
  await b.click("#m5-tab-ui-pack");
  await b.wait("document.querySelectorAll('[data-theme-id]').length === 3");
  await b.eval("window.workbenchBefore = document.querySelector('.app-shell'); true");
  for (const name of ["plain", "abyss", "ember", "plain"]) {
    const id = "nexus-theme-" + name;
    const start = performance.now();
    await b.click(`[data-theme-id="${id}"]`);
    await b.wait(`document.querySelector('.host-root[data-pack="${id}"][data-bridge-status=ready]') && document.querySelector('[data-theme-id="${id}"][aria-pressed=true]')`);
    await b.settle();
    const elapsed = Math.round(performance.now() - start);
    assert.equal(await b.frame("NexusUI.getContext().pack.id"), id);
    assert.equal(await b.eval("window.workbenchBefore === document.querySelector('.app-shell')"), true);
    assert.equal(await b.eval("performance.timeOrigin"), origin);
    assert.ok(elapsed < 1500, `${name}: ${elapsed}ms`);
    console.log(`PASS  click → ${name} ready + two frames ${elapsed} ms, workbench preserved`);
    if (out) await b.shot(path.join(out, name + ".png"));
  }
  assert.equal(cli("theme", "set", "abyss").active.id, "nexus-theme-abyss");
  await b.wait('document.querySelector(\'.host-root[data-pack="nexus-theme-abyss"][data-bridge-status=ready]\')', 3000);
  assert.equal(await b.eval("performance.timeOrigin"), origin);
  assert.deepEqual(b.errors, []);
  console.log("PASS  CLI set → live desktop");
  const after = await restart();
  assert.equal(await after.frame("NexusUI.getContext().pack.id"), "nexus-theme-abyss");
  assert.deepEqual(after.errors, []);
  console.log("PASS  gateway + server + browser restart retains Abyss");
});
