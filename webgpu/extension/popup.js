const call = (action, args = {}) => new Promise((resolve, reject) => {
  chrome.runtime.sendMessage({ type: "popup_rpc", action, args }, (res) => {
    const err = chrome.runtime.lastError;
    if (err) return reject(new Error(err.message));
    if (res?.ok) resolve(res.result);
    else reject(new Error(res?.error || "Failed"));
  });
});

let allowed = new Set();
let tabs = [];
const list = document.getElementById("list");
const msg = document.getElementById("msg");

const esc = (s) => String(s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

async function refresh() {
  try {
    const res = await call("tab_list_raw");
    tabs = res.tabs || [];
    allowed = new Set(res.allowed || []);
    if (!tabs.length) {
      list.innerHTML = '<div class="row">No open tabs</div>';
      return;
    }
    list.innerHTML = tabs.map((t) => {
      const dis = t.restricted ? " disabled" : "";
      const tag = t.debuggerAttached ? '<span class="tag cdp">CDP</span>' : (t.restricted ? '<span class="tag">blocked</span>' : "");
      return `<label class="row"><input type="checkbox" data-tab="${t.id}"${allowed.has(t.id) ? " checked" : ""}${dis}><span class="title" title="${esc(t.url)}">${esc(t.title || t.url)}</span>${tag}</label>`;
    }).join("");
    msg.textContent = `${allowed.size} tab(s) allowed.`;
  } catch (err) {
    msg.textContent = "Error: " + err.message;
  }
}

list.addEventListener("change", async (e) => {
  const id = Number(e.target.dataset.tab);
  if (!id) return;
  if (e.target.checked) allowed.add(id);
  else allowed.delete(id);
  await call("set_allowed_tabs", { tab_ids: [...allowed] });
  msg.textContent = `${allowed.size} tab(s) allowed.`;
});

document.getElementById("allowActive").onclick = async () => {
  const active = tabs.find((t) => t.active && !t.restricted);
  if (!active) { msg.textContent = "Active tab cannot be scripted."; return; }
  allowed.add(active.id);
  await call("set_allowed_tabs", { tab_ids: [...allowed] });
  await refresh();
};

document.getElementById("clearAll").onclick = async () => {
  allowed.clear();
  await call("set_allowed_tabs", { tab_ids: [] });
  await refresh();
};

document.getElementById("reloadExt").onclick = async () => {
  msg.textContent = "Reloading extension…";
  await call("reload_extension").catch(() => {});
  window.close();
};

document.getElementById("detach").onclick = async () => {
  await call("debugger_detach_all");
  msg.textContent = "Detached all debugger sessions.";
  await refresh();
};

refresh();
