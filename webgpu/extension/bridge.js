// Content script injected ONLY on http://127.0.0.1/* and http://localhost/*.
// Activates strictly when the page opts in via <meta name="local-llm-webgpu" content="1">.
(() => {
  const marker = document.querySelector('meta[name="local-llm-webgpu"][content="1"]');
  if (!marker) return;

  const announce = () => {
    try {
      if (!chrome.runtime?.id) return;
      const version = chrome.runtime.getManifest?.().version || "0.1.0";
      window.postMessage({ channel: "local-llm-ext-ready", version }, "*");
    } catch {
      // Extension context was invalidated after reload; page should be refreshed.
    }
  };

  window.addEventListener("message", (event) => {
    if (event.source !== window || !event.data) return;
    if (event.data.channel === "local-llm-ext-ping") {
      announce();
      return;
    }
    if (event.data.channel !== "local-llm-ext-req") return;

    const { id, action, args } = event.data;
    if (!chrome.runtime?.id) {
      window.postMessage({ channel: "local-llm-ext-res", id, ok: false, error: "Extension was reloaded — refresh this tab to reconnect." }, "*");
      return;
    }
    try {
      chrome.runtime.sendMessage({ type: "rpc", action, args }, (resp) => {
        const err = chrome.runtime.lastError;
        if (err) {
          window.postMessage({ channel: "local-llm-ext-res", id, ok: false, error: err.message }, "*");
          return;
        }
        if (resp && resp.ok) {
          window.postMessage({ channel: "local-llm-ext-res", id, ok: true, result: resp.result }, "*");
        } else {
          window.postMessage({ channel: "local-llm-ext-res", id, ok: false, error: resp?.error || "Unknown extension error" }, "*");
        }
      });
    } catch (err) {
      window.postMessage({ channel: "local-llm-ext-res", id, ok: false, error: `${err?.message || err} (refresh this tab to reconnect)` }, "*");
    }
  });

  announce();
})();
