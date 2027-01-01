import type { ProviderView } from "../server/providers.js";
import { modelName } from "../server/talk.js";
import type { MenuItem } from "./menu.js";
import { maker } from "./work-panel.js";

type Child = Node | string | null | undefined | false | Child[];
type Provider = ProviderView["providers"][number];
type Entry = { id: string; name: string; host?: string; models: string[]; skip: string | null };

interface Tools {
  h<K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, ...children: Child[]): HTMLElementTagNameMap[K];
  btn(text: string, cls: string, action: () => unknown, key: string): HTMLButtonElement;
  call<T>(name: string, args?: Record<string, unknown>): Promise<T>;
  notice(text: string): void;
  openMenu(anchor: HTMLElement, items: MenuItem[], note?: string): void;
  chevron(): Node;
  link(text: string, url: string): Node;
  /** A page whose back button leads to `back`. */
  openPage(name: string, draw: (body: HTMLElement) => void, back: () => void): void;
  /** Draws the page that is open again. */
  redraw(): void;
  /** The library, where these pages begin. */
  library(): void;
  toggle(name: string, on: boolean, action: () => unknown, key: string): HTMLButtonElement;
}

const yuan = (value: number) => `¥${value.toFixed(2)}`, most = (value: number) => `¥${Number(value.toFixed(2))}`;

/** The providers beside the three makers, and the pages that lead on from there. */
export function providerPanel({ h, btn, call, notice, openMenu, chevron, link, openPage, redraw, library, toggle }: Tools) {
  let view: ProviderView | undefined, entries: Entry[] | undefined, chosen = new Set<string>();
  /** What is being changed: the limit of a provider, the list of its models, and what is under way. */
  let limiting = false, picking = false, busy = "", waiting = 0;
  const own = { name: "", base_url: "" };

  /** The maker's name stands before the first model only: "GLM-5.4、5.3-Flash". */
  const names = (provider: { id: string }, ids: string[]) => ids.map(model => modelName({ provider: provider.id, model }))
    .map((name, i, [first]) => i && name.startsWith(first.slice(0, first.indexOf("-") + 1)) ? name.slice(first.indexOf("-") + 1) : name).join("、");
  const label = (text: string) => h("h2", "section-label later", text);
  const fact = (name: string, value: Child, ...aside: Child[]) => h("div", "fact", h("span", "", name), h("span", "fact-value", value), aside);
  const logo = (name: string) => {
    const mark = h("span", "pool-logo", [...name][0]);
    mark.style.background = maker({ provider: name, model: "" }).tint;
    mark.style.color = "white";
    return mark;
  };
  function row(key: string, mark: Child, name: string, note: Child, action: () => unknown) {
    const line = btn("", "pool-entry", action, key);
    line.append(h("span", "row-text", h("span", "row-title", name), !!note && h("span", "row-sub", note)), chevron());
    if (mark) line.prepend(mark as Node);
    return line;
  }
  function take(next: ProviderView) {
    view = next;
    redraw();
    if ((next.asking || next.opencode.installing) && !waiting) waiting = window.setTimeout(async () => {
      try {
        const later = await call<ProviderView>("ui_providers");
        waiting = 0;
        take(later);
      } catch {
        waiting = 0;
      }
    }, 1000);
  }
  /** One thing at a time: what is pressed meanwhile would act on what is about to change. */
  async function doing(what: string, name: string, args: Record<string, unknown>, done = "") {
    if (busy) return;
    busy = what;
    redraw();
    try {
      const next = await call<ProviderView>(name, args);
      busy = "";
      take(next);
      if (done) notice(done);
      return next;
    } catch (error) {
      busy = "";
      await load().catch(() => {});
      throw error;
    } finally {
      redraw();
    }
  }
  const load = async () => take(await call<ProviderView>("ui_providers"));

  const standing = (provider: Provider): [boolean, string] => {
    const { key, use, models, spent, limit, problem } = provider;
    if (!use) return [false, "已关闭"];
    const on = models.filter(model => model.on).map(({ id }) => id);
    if (!key) return [false, "未填写 API Key"];
    if (problem) return [false, problem];
    if (spent >= limit) return [false, "已达每日上限"];
    return [on.length > 0, `${names(provider, on) || "未选择模型"} · 今日 ${yuan(spent)} / ${most(limit)}`];
  };

  function askKey(id: string) {
    return doing("key", "ui_provider_key", { id });
  }

  function openProvider(id: string) {
    limiting = picking = false;
    const name = view!.providers.find(provider => provider.id === id)!.name;
    openPage(name, body => {
      const provider = view!.providers.find(provider => provider.id === id);
      // No key was filled in, so nothing was added.
      if (!provider) return openAdd();
      const { key, limit, spent, problem, models } = provider, asking = view!.asking === id;
      const on = models.filter(model => model.on).map(model => model.id);
      let cap: HTMLInputElement | undefined;
      const save = async () => {
        const value = Number(cap!.value);
        if (!(value >= 1 && value <= 10_000)) return notice("请输入 1 至 10000 之间的金额");
        await doing("limit", "ui_provider_limit", { id, yuan: value });
        limiting = false;
        redraw();
      };
      if (limiting) {
        cap = h("input", "fact-input");
        cap.type = "number";
        cap.min = "1";
        cap.max = "10000";
        cap.value = String(limit);
        cap.dataset.key = "provider-cap";
        cap.setAttribute("aria-label", "每日上限");
        cap.onkeydown = event => { if (event.key === "Enter" && !event.isComposing) void save().catch((error: Error) => notice(error.message)); };
      }
      const pick = btn("", "select", () => { picking = !picking; redraw(); }, "provider-models");
      pick.append(h("span", "", names(provider, on) || "选择模型"), chevron());
      pick.setAttribute("aria-expanded", String(picking));
      const remove = btn("移除供应商", "text-btn danger", () => openMenu(remove, [{ label: "取消" }, { label: "移除", danger: true, run: async () => {
        await doing("remove", "ui_provider_remove", { id }, `已移除${name}`);
        library();
      } }], `移除${name}？已保存的 Key 将一并删除`), "provider-remove");
      body.replaceChildren(h("section", "card facts",
        fact("API Key", asking ? "请在弹出的窗口中填写" : key ? "已保存" : "未填写", !asking && btn(key ? "更换" : "填写", "text-btn primary", () => askKey(id), "provider-key")),
        fact("每日上限", cap ? ["¥ ", cap] : most(limit), limiting ? btn("保存", "text-btn primary", save, "provider-cap-save")
          : btn("修改", "text-btn primary", () => { limiting = true; redraw(); document.querySelector<HTMLInputElement>('[data-key="provider-cap"]')?.select(); }, "provider-cap-edit")),
        fact("今日已用", yuan(spent)),
        key && fact("连接", busy === "test" ? "正在测试" : problem ? h("span", "pool-bad", problem) : "正常",
          busy !== "test" && (models.length ? btn("测试", "text-btn primary", () => doing("test", "ui_provider_test", { id }, "连接正常"), "provider-test")
            : btn("重试", "text-btn primary", () => doing("test", "ui_provider_refresh", { id }), "provider-retry")))),
      ...models.length ? [label("模型"), pick, picking && h("div", "options", models.map(model => {
        const option = btn("", "pop-item", () => doing("models", "ui_provider_models", { id, models: models.filter(other => other.id === model.id ? !other.on : other.on).map(other => other.id) }), `provider-model-${model.id}`);
        option.append(h("span", "", modelName({ provider: id, model: model.id })), h("span", "option-tick", model.on ? "✓" : ""));
        option.setAttribute("role", "checkbox");
        option.setAttribute("aria-checked", String(model.on));
        return option;
      })) || ""] : [],
      h("div", "provider-end", remove));
    }, library);
  }

  async function add(args: Record<string, unknown>) {
    const next = await doing("add", "ui_provider_add", args) as (ProviderView & { id: string }) | undefined;
    if (!next) return;
    openProvider(next.id);
    await askKey(next.id);
  }

  function openAdd() {
    openPage("添加供应商", body => body.replaceChildren(
      row("provider-import", null, "从 CC Switch 导入", null, openImports),
      ...view!.offered.length ? [label("API Key"), ...view!.offered.map(({ id, name }) => row(`provider-add-${id}`, logo(name), name, null, () => add({ source: id })))] : [],
      label("其他"), row("provider-own", null, "自定义地址", null, openOwn)), library);
  }

  function openOwn() {
    openPage("自定义地址", body => {
      const field = (name: string, key: keyof typeof own, hint: string) => {
        const input = h("input", "fact-input wide");
        input.value = own[key];
        input.placeholder = hint;
        input.dataset.key = `own-${key}`;
        input.oninput = () => { own[key] = input.value.trim(); };
        return h("label", "fact", h("span", "", name), input);
      };
      body.replaceChildren(h("section", "card facts", field("名称", "name", ""), field("地址", "base_url", "https://")),
        h("div", "provider-end acts", h("span", "grow"), btn("填写 API Key", "text-btn primary", async () => {
          if (!own.name || !URL.canParse(own.base_url)) return notice("请填写名称和有效的地址");
          await add({ ...own });
          own.name = own.base_url = "";
        }, "own-add")));
    }, openAdd);
  }

  function openImports() {
    entries = undefined;
    chosen = new Set();
    openPage("从 CC Switch 导入", body => {
      if (!entries) return body.replaceChildren(h("p", "quiet", "正在读取"));
      if (!entries.length) return body.replaceChildren(h("p", "quiet", "CC Switch 中没有供应商"));
      body.replaceChildren(...entries.map(({ id, name, host, models, skip }) => {
        const line = h("label", `pool-entry${skip ? " off" : ""}`), box = h("input", "");
        box.type = "checkbox";
        box.disabled = !!skip;
        box.checked = chosen.has(id);
        box.dataset.key = `import-${id}`;
        box.onchange = () => { if (!chosen.delete(id)) chosen.add(id); redraw(); };
        line.append(h("span", "row-text", h("span", "row-title", name), h("span", "row-sub", skip ?? (models.join("、") || host || ""))), box);
        return line;
      }), h("div", "provider-end acts", h("span", "grow"), chosen.size > 0 && btn(busy === "import" ? "正在导入" : `导入 ${chosen.size} 个`, "text-btn primary", async () => {
        if (await doing("import", "ui_provider_import", { ids: [...chosen] }, "已导入")) library();
      }, "import-go")));
    }, openAdd);
    return call<{ entries: Entry[] }>("ui_provider_imports").then(next => { entries = next.entries; redraw(); });
  }

  /** OpenCode: putting it there, and whether it is used. Switched off, the program of the tool that hands out the work takes over. */
  function runner({ opencode: { installed, on, version, npm, installing, problem }, others }: ProviderView) {
    const dot = (ok: boolean, text: string) => [h("i", `pool-dot ${ok ? "ok" : "none"}`), text], bad = (text: string) => h("span", "pool-bad", text);
    const seconds = installing ? Math.max(0, Math.floor((Date.now() - Date.parse(installing.started)) / 1000)) : 0;
    const note = installing ? [`已用 ${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`, h("code", "install-line", installing.line)]
      : on ? dot(true, version ?? "已安装") : problem && !installed ? bad(`安装失败：${problem}`) : !npm && !installed ? bad("未找到 npm")
      : !others.length ? bad(installed ? "已关闭，没有其他可用程序" : "未检测到，供应商模型无法运行") : dot(false, installed ? `已关闭 · 使用 ${others.join("、")}` : "未检测到");
    const get = btn(problem ? "重试" : "安装", "install-btn", () => doing("install", "ui_opencode_install", {}), "opencode-install");
    if (installing) {
      get.disabled = true;
      get.textContent = "安装";
      get.prepend(h("i", "spin"));
    }
    const use = toggle("OpenCode", on, () => doing("use", "ui_opencode_use", { on: !on }), "opencode-use");
    use.disabled = !installed || !!installing;
    return h("div", "pool-entry", logo("OpenCode"), h("span", "row-text", h("span", "row-title", "OpenCode"), h("span", "row-sub", note)),
      !installed && (npm || installing ? get : link("下载 Node.js", "https://nodejs.org/")), use);
  }

  return {
    load,
    add: () => btn("添加", "bar-btn pool-add", () => { if (view) openAdd(); }, "provider-add"),
    /** Each provider and whether it can be used now, for the line at the foot of the first page. */
    brief: () => (view?.providers ?? []).map(provider => ({ name: provider.name, ok: standing(provider)[0] })),
    /** What the library shows below the three makers. */
    section(): Node[] {
      if (!view) return [];
      const { providers } = view;
      return [
        ...providers.length ? [label("供应商"), ...providers.map(provider => {
          const [ok, note] = standing(provider), { id, name, use } = provider;
          const open = btn("", "pool-open", () => openProvider(id), `provider-${id}`);
          open.append(logo(name), h("span", "row-text", h("span", "row-title", name), h("span", "row-sub", h("i", `pool-dot ${ok ? "ok" : "none"}`), note)));
          return h("div", "pool-entry", open, toggle(name, use, () => doing("use", "ui_provider_use", { id, on: !use }), `provider-use-${id}`));
        })] : [],
        label("运行程序"),
        runner(view),
      ];
    },
  };
}
