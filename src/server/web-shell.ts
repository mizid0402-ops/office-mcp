const light = {
  "color-background-primary": "#FFFFFF", "color-background-secondary": "#F5F4ED", "color-background-tertiary": "#EFEDE4",
  "color-text-primary": "#141413", "color-text-secondary": "#3D3D3A", "color-text-tertiary": "#73726C",
  "color-text-inverse": "#FFFFFF", "color-text-info": "#3266AD", "color-text-danger": "#7F2C28",
  "color-text-success": "#2E8B57", "color-text-warning": "#D99A00",
  "color-border-primary": "#1F1E1D66", "color-border-secondary": "#1F1E1D4D", "color-ring-primary": "#141413B3",
};
const dark = {
  "color-background-primary": "#262624", "color-background-secondary": "#30302E", "color-background-tertiary": "#3A3A37",
  "color-text-primary": "#FAF9F5", "color-text-secondary": "#C2C0B6", "color-text-tertiary": "#9C9A92",
  "color-text-inverse": "#141413", "color-text-info": "#80AADD", "color-text-danger": "#EE8884",
  "color-text-success": "#5DB583", "color-text-warning": "#E0B040",
  "color-border-primary": "#DEDCD166", "color-border-secondary": "#DEDCD14D", "color-ring-primary": "#FAF9F5B3",
};

// Plays the part of the host for the panel, which runs unchanged in the frame.
const script = `
const themes = ${JSON.stringify({ light, dark })};
const frame = document.querySelector("iframe");
const media = matchMedia("(prefers-color-scheme: dark)");
const context = () => {
  const theme = media.matches ? "dark" : "light";
  return { theme, styles: { variables: Object.fromEntries(Object.entries(themes[theme]).map(([name, value]) => ["--" + name, value])) } };
};
const post = message => frame.contentWindow.postMessage({ jsonrpc: "2.0", ...message }, location.origin);
media.onchange = () => post({ method: "ui/notifications/host-context-changed", params: context() });
addEventListener("message", async ({ source, data }) => {
  if (source !== frame.contentWindow || data?.jsonrpc !== "2.0" || !data.method || data.id === undefined) return;
  if (data.method === "ui/initialize") {
    return post({ id: data.id, result: { protocolVersion: data.params.protocolVersion,
      hostInfo: { name: "office-web", version: "0.1.0" }, hostCapabilities: { serverTools: {} }, hostContext: context() } });
  }
  if (data.method !== "tools/call") return post({ id: data.id, result: {} });
  try {
    const response = await fetch("/call", { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify(data.params) });
    const result = await response.json();
    post({ id: data.id, result });
  } catch {
    post({ id: data.id, error: { code: -32000, message: "没连上办公室" } });
  }
});
frame.src = "/app.html";
`;

export const shellHtml = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<meta name="color-scheme" content="light dark"><title>办公室</title><link rel="icon" href="data:,">
<style>html,body{margin:0;height:100%}iframe{display:block;width:100%;height:100%;border:0}</style>
</head><body><iframe title="办公室" allow="clipboard-write"></iframe><script>${script}</script></body></html>`;
