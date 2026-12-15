/** Run after node apps/desktop/mascot-review.mjs. Synthetic data, no agent runs. */
const { app, BrowserWindow } = require("electron");
const fs = require("node:fs/promises");
const assert = require("node:assert/strict");
app.setPath("userData", "/tmp/openorc-fast-effects-profile");
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let win;
const errors = [],
  requests = [],
  checks = [];
const read = (code) => win.webContents.executeJavaScript(code);
const effort = ".picker-effort-trigger";
const fast = '.picker-speed input[role="switch"]';
const selected = '.composer-effort-popup button[aria-pressed="true"]';
async function until(code) {
  for (let i = 0; i < 100; i++) {
    if (await read(code)) return;
    await pause(80);
  }
  throw Error("Timed out: " + code + "\n" + errors.join("\n"));
}
async function click(selector) {
  await read(`document.querySelector(${JSON.stringify(selector)}).click()`);
  await pause(100);
}
async function selectModel(label) {
  await click(".composer-model-trigger");
  await until(`document.querySelector('input[aria-label="Search models"]')`);
  await read(
    `(()=>{const e=document.querySelector('input[aria-label="Search models"]');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(e,${JSON.stringify(label)});e.dispatchEvent(new Event('input',{bubbles:true}));})()`,
  );
  await until(`Array.from(document.querySelectorAll('[data-model-row]')).some(e=>e.textContent.includes(${JSON.stringify(label)}))`);
  await read(`Array.from(document.querySelectorAll('[data-model-row]')).find(e=>e.textContent.includes(${JSON.stringify(label)})).click()`);
  await until(`!document.querySelector('.model-picker-popup')`);
}
async function openEffort() {
  await click(effort);
  await until(`document.querySelector('${selected}')`);
}
async function key(keyCode) {
  win.webContents.sendInputEvent({ type: "keyDown", keyCode });
  if (keyCode === "Return") win.webContents.sendInputEvent({ type: "char", keyCode: "\r" });
  win.webContents.sendInputEvent({ type: "keyUp", keyCode });
  await pause(100);
}
async function capture(name) {
  const rect = await read(
    `(()=>{const r=document.querySelector('.picker-compact').getBoundingClientRect();return {x:Math.max(0,Math.floor(r.x)-6),y:Math.max(0,Math.floor(r.y)-6),width:Math.ceil(r.width)+12,height:Math.ceil(r.height)+12}})()`,
  );
  await fs.writeFile("/tmp/openorc-fast-" + name + ".png", (await win.webContents.capturePage(rect)).toPNG());
}
(async () => {
  await app.whenReady();
  await fs.writeFile(
    "/tmp/fast-effects-preload.cjs",
    `const {contextBridge}=require('electron');contextBridge.exposeInMainWorld('openorc',{platform:'darwin',onFullscreen:()=>()=>{},isFullscreen:async()=>false,syncWindowChrome:async()=>1,openExternal:()=>{}});`,
  );
  win = new BrowserWindow({ width: 1000, height: 850, show: false, webPreferences: { preload: "/tmp/fast-effects-preload.cjs", backgroundThrottling: false, partition: "fast-effects" } });
  win.webContents.on("console-message", (event) => {
    if (event.level === "error") errors.push(event.message);
  });
  win.webContents.session.webRequest.onBeforeRequest((details, callback) => {
    requests.push(details.url);
    callback({ cancel: /^https?:/.test(details.url) });
  });
  await win.loadFile("/tmp/openorc-mascot-review-dist/mascot-review.html");
  await until(`document.querySelector('${effort}')?.textContent.includes('Medium')`);
  await read(`mascotReview.theme.getState().set('dark');mascotReview.theme.getState().setPreset('linear')`);
  await click(".composer-model-trigger");
  await until(`document.querySelector('[data-model-row]')`);
  assert.equal(await read(`document.querySelector('.model-picker-rail, input[type=range], .picker-speed')`), null);
  assert.ok(await read(`(()=>{const e=document.querySelector('.model-picker-popup');return e.scrollHeight<=e.clientHeight&&e.clientWidth===224})()`));
  assert.ok(await read(`document.querySelector('.model-picker-search input') !== document.activeElement`));
  await click(".picker-provider-trigger");
  await until(`document.querySelector('.picker-flyout')`);
  await pause(250);
  const position = await read(`(()=>{
    const model=document.querySelector('.model-picker-popup').getBoundingClientRect();
    const provider=document.querySelector('.picker-flyout').getBoundingClientRect();
    const header=document.querySelector('.picker-provider-trigger').getBoundingClientRect();
    const search=document.querySelector('.model-picker-search').getBoundingClientRect();
    const first=document.querySelector('[data-model-row]').getBoundingClientRect();
    return {right:provider.left>=model.right, search:search.top>=header.bottom && search.bottom<=first.top};
  })()`);
  assert.deepEqual(position, { right: true, search: true });
  const usageFits = await read(`[...document.querySelectorAll('.picker-usage')].map(e =>
    e.textContent.includes('100%') && e.scrollWidth <= e.clientWidth && e.clientHeight <= parseFloat(getComputedStyle(e).lineHeight))`);
  assert.ok(usageFits.length >= 2 && usageFits.every(Boolean), "Full usage percentages fit on one line in both menus");
  win.setSize(420, 680);
  await pause(300);
  const narrow = await read(`(()=>{const e=document.querySelector('.picker-flyout');const r=e.getBoundingClientRect();return {width:r.width,left:r.left,right:r.right,viewport:innerWidth}})()`);
  assert.ok(narrow.width === 224 && narrow.left >= 0 && narrow.right <= narrow.viewport, JSON.stringify(narrow));
  win.setSize(1000, 850);
  await pause(300);
  await key("Escape");
  await until(`!document.querySelector('.picker-flyout')`);
  assert.ok(await read(`Boolean(document.querySelector('.model-picker-popup'))`));
  checks.push("Provider list opens beside the model picker, with search between the header and first model.");
  await click(".picker-provider-trigger");
  await read(`[...document.querySelectorAll('.picker-flyout button')].find(e=>e.textContent.includes('Claude Code')).click()`);
  await until(`document.querySelector('[data-more-models]')`);
  await pause(250);
  const mainHeight = await read(`document.querySelector('.model-picker-popup').clientHeight`);
  await click("[data-more-models]");
  await until(`document.querySelectorAll('.picker-flyout [data-model-row]').length===10`);
  await pause(200);
  assert.equal(await read(`document.querySelectorAll('.model-picker-popup [data-model-row]').length`), 5);
  assert.equal(await read(`document.querySelector('.model-picker-popup').clientHeight`), mainHeight);
  assert.ok(await read(`document.querySelector('.picker-flyout').getBoundingClientRect().left>=document.querySelector('.model-picker-popup').getBoundingClientRect().right`));
  await key("Escape");
  await until(`!document.querySelector('.picker-flyout')`);
  assert.ok(await read(`Boolean(document.querySelector('.model-picker-popup'))`));
  checks.push("Older models open beside the five families without resizing the main picker.");
  await key("Escape");
  await until(`!document.querySelector('.model-picker-popup')`);
  await openEffort();
  assert.equal(await read(`document.querySelectorAll('.composer-effort-popup .model-picker-row-name').length`), 7);
  assert.equal(await read(`document.querySelector('${fast}').checked`), false);
  await click(fast);
  await until(`document.querySelector('${effort} .composer-fast-indicator')`);
  assert.equal(await read(`document.querySelector('${fast}').checked`), true);
  await capture("enabled");
  await read(`document.querySelector('${selected}').focus()`);
  await key("End");
  assert.equal(await read(`document.activeElement.textContent`), "Ultra");
  await key("Up");
  assert.equal(await read(`document.activeElement.textContent`), "Max");
  await key("End");
  await key("Return");
  await until(`!document.querySelector('.composer-effort-popup')`);
  assert.equal(await read(`document.querySelector('${effort}').textContent`), "Ultra");
  await openEffort();
  checks.push("Model and effort open independently. All named efforts are keyboard accessible.");
  for (const mode of ["light", "dark"])
    for (const palette of ["codex", "linear", "cursor", "claude", "github"]) {
      await read(`mascotReview.theme.getState().set('${mode}');mascotReview.theme.getState().setPreset('${palette}')`);
      await pause(300);
      assert.equal(await read(`document.querySelector('${selected}').textContent`), "Ultra");
      assert.equal(await read(`document.querySelector('${fast}').checked`), true);
      if (palette === "linear") await capture("max-" + mode);
    }
  checks.push("Selected effort and Fast mode persist across all ten appearance combinations");
  await click('[aria-label="Reset effort to model default"]');
  await until(`!document.querySelector('.composer-effort-popup')`);
  assert.equal(await read(`document.querySelector('${effort}').textContent`), "Medium");
  await openEffort();
  assert.equal(await read(`document.querySelector('${fast}').checked`), true);
  await click(fast);
  await until(`!document.querySelector('.composer-fast-indicator')`);
  await key("Escape");
  await until(`!document.querySelector('.composer-effort-popup')`);
  await selectModel("Model with High maximum");
  await openEffort();
  assert.equal(await read(`document.querySelectorAll('.composer-effort-popup .model-picker-row-name').length`), 2);
  assert.equal(await read(`Boolean(document.querySelector('${fast}'))`), false);
  await click('.composer-effort-popup [role="group"] button:last-child');
  await until(`!document.querySelector('.composer-effort-popup')`);
  assert.equal(await read(`document.querySelector('${effort}').textContent`), "High");
  checks.push("Reset keeps Fast. A different model offers only supported efforts and hides unavailable Fast.");
  await selectModel("GPT-6-Astra");
  await openEffort();
  await click(fast);
  win.webContents.debugger.attach("1.3");
  await win.webContents.debugger.sendCommand("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
  win.setSize(540, 650);
  await pause(300);
  await capture("narrow-reduced");
  const fits = await read(`(()=>{const r=document.querySelector('.composer-effort-popup').getBoundingClientRect();return r.left>=0&&r.right<=innerWidth&&r.top>=0&&r.bottom<=innerHeight})()`);
  assert.ok(fits, "popup fits small window");
  await key("Escape");
  await until(`!document.querySelector('.composer-effort-popup')`);
  await openEffort();
  assert.equal(await read(`document.querySelector('${fast}').checked`), true);
  checks.push("Narrow layout fits and reopening preserves Fast");
  await read(`mascotReview.blockFast("Usage credits are off for this account.")`);
  await until(`document.querySelector('.composer-fast-indicator[data-blocked]')`);
  assert.equal(await read(`document.querySelector('.composer-fast-indicator').getAttribute('aria-label')`), "Fast mode can't run");
  const warns = (selector) =>
    read(
      `(()=>{const probe=document.createElement('span');probe.style.color='var(--warn)';document.body.append(probe);const same=getComputedStyle(document.querySelector(${JSON.stringify(selector)})).color===getComputedStyle(probe).color;probe.remove();return same})()`,
    );
  assert.equal(await warns(".composer-fast-indicator"), true, "the composer icon turns to the warning color");
  assert.equal(await warns(".picker-speed label"), true, "the pressed toggle warns instead of using the accent");
  assert.equal(await read(`document.getElementById(document.querySelector('${fast}').getAttribute('aria-describedby')).textContent`), "Fast can't run. Usage credits are off for this account.");
  assert.equal(
    await read(`Array.from(document.querySelectorAll('.model-picker-effort-hint')).some(e=>e.textContent==="Fast can't run. Usage credits are off for this account.")`),
    true,
    "the reason is visible",
  );
  assert.equal(await read(`document.querySelector('${fast}').disabled`), false, "a request that cannot run can still be turned off");
  await click(fast);
  await until(`!document.querySelector('.composer-fast-indicator')`);
  assert.equal(await read(`!document.querySelector('${fast}')`), true, "and cannot be turned back on");
  checks.push("an account without Fast marks the saved request as unable to run, and still lets it be turned off");
  assert.deepEqual(errors, []);
  assert.equal(
    requests.some((u) => /^https?:/.test(u)),
    false,
  );
  await fs.writeFile("/tmp/openorc-fast-effects-checks.json", JSON.stringify({ checks, errors }, null, 2));
  console.log(JSON.stringify({ checks, errors }));
  app.quit();
})().catch(async (error) => {
  console.error(error);
  if (win) console.error(await read("document.body.innerText"));
  app.exit(1);
});
