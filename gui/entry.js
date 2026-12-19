(async () => {
  const status = document.querySelector("#state");
  try {
    if (typeof magpie.onAction === "function") magpie.onAction(() => {});
    await magpie.ready;
    const options = await magpie.options.get();
    const port = Number(options?.port) || 37987;
    if (!Number.isSafeInteger(port) || port < 1 || port > 65535) throw new Error("插件端口不合法");
    const base = magpie.service || ("http://127.0.0.1:" + port + "/");
    const target = new URL("ui", base);
    if (target.protocol !== "http:" && target.protocol !== "https:") throw new Error("本地服务地址无效");
    setTimeout(() => {
      const stillHere = document.querySelector("#state");
      if (!stillHere) return;
      stillHere.textContent = "本地号池服务尚未连接，请确认插件已启用后重试。";
      if (!document.querySelector("#retry")) {
        const retry = document.createElement("button");
        retry.id = "retry";
        retry.type = "button";
        retry.textContent = "重新连接";
        retry.addEventListener("click", () => location.reload());
        stillHere.parentNode.appendChild(retry);
      }
    }, 6000);
    location.replace(target.href);
  } catch {
    status.textContent = "无法连接导入服务。请确认插件已启用，并检查本地端口是否被占用。";
  }
})();
