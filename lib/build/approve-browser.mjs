// Human-like headful Chromium approval for xAI's device consent page.
// Run under xvfb-run by approveWithBrowser(); reads one JSON object on stdin
// and prints one JSON result line on stdout. Never prints the SSO token.
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const require = createRequire(import.meta.url);
const { chromium } = require(join(dirname(fileURLToPath(import.meta.url)), "../../vendor/playwright-core"));

const UA =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36";

function readStdin() {
  return new Promise((resolve) => {
    let data = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (c) => (data += c));
    process.stdin.on("end", () => resolve(data));
    process.stdin.on("error", () => resolve(data));
  });
}

function output(obj) {
  process.stdout.write(JSON.stringify(obj) + "\n");
}

function systemTimezone() {
  try {
    const t = readFileSync("/etc/timezone", "utf8").trim();
    if (t) return t;
  } catch {}
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

async function main() {
  const raw = await readStdin();
  let input;
  try {
    input = JSON.parse(raw);
  } catch {
    output({ ok: false, code: "error", error: "bad helper input" });
    return;
  }
  const { userCode, sso } = input || {};
  if (!userCode || !sso) {
    output({ ok: false, code: "error", error: "missing userCode or sso" });
    return;
  }
  const timezoneId = input.timezone || systemTimezone();
  let browser;
  try {
    const executablePath = input.chrome || "/usr/bin/chromium";
    browser = await chromium.launch({
      executablePath,
      headless: false,
      ignoreDefaultArgs: ["--enable-automation"],
      args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-blink-features=AutomationControlled", "--lang=en-US"],
    });
    const ctxOptions = {
      userAgent: UA,
      locale: "en-US",
      timezoneId,
      viewport: { width: 1366, height: 900 },
      screen: { width: 1366, height: 900 },
    };
    if (input.proxy) ctxOptions.proxy = { server: String(input.proxy) };
    const ctx = await browser.newContext(ctxOptions);
    await ctx.addInitScript(() => {
      try {
        Object.defineProperty(navigator, "webdriver", { get: () => undefined });
        Object.defineProperty(navigator, "languages", { get: () => ["en-US", "en"] });
        window.chrome = window.chrome || { runtime: {} };
      } catch {}
    });
    await ctx.addCookies([
      { name: "sso", value: sso, domain: ".x.ai", path: "/" },
      { name: "sso-rw", value: sso, domain: ".x.ai", path: "/" },
    ]);
    const page = await ctx.newPage();
    const url = `https://accounts.x.ai/oauth2/device/consent?user_code=${encodeURIComponent(userCode)}`;
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30000 });
    await page.waitForTimeout(2500);
    let path = "";
    try {
      path = new URL(page.url()).pathname;
    } catch {}
    if (path.includes("/sign-in") || path.includes("/sign-up")) {
      output({ ok: false, code: "unauthorized", error: "SSO token landed on sign-in" });
      return;
    }
    const allow = page.getByRole("button", { name: "Allow", exact: true }).first();
    let visible = false;
    try {
      await allow.waitFor({ state: "visible", timeout: 12000 });
      visible = true;
    } catch {}
    if (!visible) {
      let curPath = "";
      try {
        curPath = new URL(page.url()).pathname;
      } catch {}
      if (curPath.includes("/sign-in") || curPath.includes("/sign-up")) {
        output({ ok: false, code: "unauthorized", error: "SSO token landed on sign-in" });
        return;
      }
      const body = (await page.locator("body").innerText().catch(() => "")).replace(/\s+/g, " ");
      if (/sign in/i.test(body) && !/authorize/i.test(body)) {
        output({ ok: false, code: "unauthorized", error: "SSO token landed on sign-in" });
        return;
      }
      output({ ok: false, code: "error", error: `consent page showed no Allow button (${page.url()})` });
      return;
    }
    for (const name of ["Reject All", "Close"]) {
      const b = page.getByRole("button", { name }).first();
      if (await b.isVisible().catch(() => false)) {
        await b.click({ timeout: 1500 }).catch(() => {});
        await page.waitForTimeout(250);
      }
    }
    try {
      await page.waitForTimeout(1200 + Math.floor(Math.random() * 1800));
      const box = await allow.boundingBox().catch(() => null);
      if (box) {
        await page.mouse.move(box.x + 5 + Math.random() * Math.max(1, box.width - 10), box.y + 5 + Math.random() * Math.max(1, box.height - 10), { steps: 8 }).catch(() => {});
      }
      await allow.click({ timeout: 8000 });
    } catch {
      await allow.evaluate((el) => el.click()).catch(() => {});
    }
    const deadline = Date.now() + 25000;
    while (Date.now() < deadline) {
      await page.waitForTimeout(500);
      let curPath = "";
      try {
        curPath = new URL(page.url()).pathname;
      } catch {}
      if (curPath.endsWith("/oauth2/device/done")) {
        output({ ok: true });
        return;
      }
      if (curPath.includes("/oauth2/device/approve")) break;
    }
    const body = (await page.locator("body").innerText().catch(() => "")).replace(/\s+/g, " ");
    const lower = body.toLowerCase();
    if (lower.includes("could not verify this browser") || lower.includes("request could not be verified")) {
      output({ ok: false, code: "browser_verification", error: "xAI requires interactive browser verification" });
      return;
    }
    output({ ok: false, code: "error", error: `approval did not finish: ${page.url()}` });
  } catch (err) {
    const msg = String(err?.message || err).split("\n")[0].slice(0, 240);
    output({ ok: false, code: "error", error: `browser approval failed: ${msg}` });
  } finally {
    if (browser) await browser.close().catch(() => {});
  }
}

main();
