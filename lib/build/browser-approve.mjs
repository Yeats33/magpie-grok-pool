// Runs approve-browser.mjs under xvfb-run and turns its JSON result into an object.
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const HELPER = join(dirname(fileURLToPath(import.meta.url)), "approve-browser.mjs");

function runtimePath() {
  const candidates = [
    process.execPath,
    "/root/.nvm/versions/node/v24.19.0/bin/node",
    "/usr/local/bin/node",
    "/usr/bin/node",
  ];
  for (const p of candidates) {
    try {
      if (p && existsSync(p)) return p;
    } catch {}
  }
  return process.execPath;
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

export function approveWithBrowser(userCode, sso, { timeoutMs = 60000, proxy = "", timezone = "" } = {}) {
  return new Promise((resolve) => {
    const payload = JSON.stringify({
      userCode,
      sso,
      timezone: timezone || systemTimezone(),
      proxy: proxy || "",
      chrome: process.env.GROK_BATCH_CHROME || "/usr/bin/chromium",
    });
    const args = [
      "-a",
      "-s",
      "-screen 0 1366x900x24",
      runtimePath(),
      HELPER,
    ];
    const child = spawn("xvfb-run", args, { stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    let err = "";
    let done = false;
    const finish = (result) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try {
        child.kill("SIGKILL");
      } catch {}
      resolve(result);
    };
    const timer = setTimeout(
      () => finish({ ok: false, code: "error", error: "browser approval timed out" }),
      Math.max(15000, timeoutMs)
    );
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("error", (e) => finish({ ok: false, code: "error", error: `xvfb-run failed: ${e?.message || e}` }));
    child.on("close", () => {
      const lines = out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).reverse();
      for (const line of lines) {
        if (!line.startsWith("{")) continue;
        try {
          const parsed = JSON.parse(line);
          if (parsed && typeof parsed === "object" && "ok" in parsed) {
            finish(parsed);
            return;
          }
        } catch {}
      }
      const detail = (err || out || "no output").trim().split(/\r?\n/).slice(-1)[0].slice(0, 240);
      finish({ ok: false, code: "error", error: `browser approval failed: ${detail}` });
    });
    try {
      child.stdin.write(payload);
      child.stdin.end();
    } catch {}
  });
}
