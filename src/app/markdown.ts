import type { MarkedToken, Token } from "marked";

type MarkdownChild = Node | string;
type ElementFactory = <K extends keyof HTMLElementTagNameMap>(tag: K, cls: string,
  ...children: (MarkdownChild | MarkdownChild[])[]) => HTMLElementTagNameMap[K];

const headings = ["h1", "h2", "h3", "h4", "h5", "h6"] as const;

export function renderMarkdown(tokens: Token[], h: ElementFactory): MarkdownChild[] {
  const render = (children: Token[]) => renderMarkdown(children, h);
  return tokens.flatMap((token): MarkdownChild[] => {
    const t = token as MarkedToken;
    switch (t.type) {
      case "space": return [];
      case "paragraph": return [h("p", "", render(t.tokens))];
      case "heading": return [h(headings[t.depth - 1], "", render(t.tokens))];
      case "strong": return [h("strong", "", render(t.tokens))];
      case "em": return [h("em", "", render(t.tokens))];
      case "del": return [h("del", "", render(t.tokens))];
      case "codespan": return [h("code", "", t.text)];
      case "code": return [h("pre", "", h("code", "", t.text))];
      case "blockquote": return [h("blockquote", "", render(t.tokens))];
      case "br": return [h("br", "")];
      case "hr": return [h("hr", "")];
      case "list": {
        const items = t.items.map(item => h("li", "", render(item.tokens)));
        if (!t.ordered) return [h("ul", "", items)];
        const list = h("ol", "", items);
        list.start = Number(t.start);
        return [list];
      }
      case "table": {
        const head = h("thead", "", h("tr", "", t.header.map(cell => h("th", "", render(cell.tokens)))));
        const body = h("tbody", "", t.rows.map(row => h("tr", "", row.map(cell => h("td", "", render(cell.tokens))))));
        return [h("div", "md-table", h("table", "", head, body))];
      }
      case "escape": return [t.text];
      case "link": {
        const label = render(t.tokens);
        const plain = label.map(child => typeof child === "string" ? child : child.textContent).join("");
        return t.href === plain ? label : [...label, `（${t.href}）`];
      }
      case "image": return [t.text];
      case "text": return t.tokens ? render(t.tokens) : [t.text];
      default: return [token.raw];
    }
  });
}
