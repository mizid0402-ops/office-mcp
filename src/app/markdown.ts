import { marked, type MarkedToken, type Token, type Tokens } from "marked";

type MarkdownChild = Node | string;
type ElementFactory = <K extends keyof HTMLElementTagNameMap>(tag: K, cls: string,
  ...children: (MarkdownChild | MarkdownChild[])[]) => HTMLElementTagNameMap[K];

const headings = ["h1", "h2", "h3", "h4", "h5", "h6"] as const;

/** A text shorter than this is shown as it is. */
const LONG = 800;
export interface Outline { /** The introduction and, when needed, the first section. */ first: Token[]; rest: { title: Tokens.Heading; body: Token[] }[] }

/** Takes a long text apart at its own headings, if it has several of one level. `known` is a heading the page already carries, left out where the text begins with it. */
export function outline(tokens: Token[], known?: string): Outline | undefined {
  const titles = tokens.filter((token): token is Tokens.Heading => token.type === "heading");
  const depth = [2, 3].find(depth => titles.filter(title => title.depth === depth).length > 1);
  if (!depth || tokens.reduce((sum, { raw }) => sum + raw.length, 0) < LONG) return undefined;
  const heading = titles.find(title => title.depth === depth)!;
  const at = tokens.indexOf(heading), intro = tokens.slice(0, at);
  const length = intro.reduce((sum, token) => sum + (token.type === "paragraph" ? (token as Tokens.Paragraph).text.trim().length : 0), 0);
  const start = length >= 40 && !/结论|总结|摘要/.test(heading.text) ? at : at + 1;
  const first = tokens.slice(0, start), rest: Outline["rest"] = [];
  for (const token of tokens.slice(start)) {
    const title = titles.find(title => title === token && title.depth <= depth);
    if (title) rest.push({ title, body: [] });
    else (rest.at(-1)?.body ?? first).push(token);
  }
  // Only now: taken away earlier, the second part would pass for the first.
  if (known && titles[0] === first[0] && titles[0].text === known) {
    first.shift();
    while (first[0]?.type === "space") first.shift();
  }
  return { first, rest };
}

/** The blank lines under a heading are no content. */
export const hasContent = (body: Token[]) => body.some(token => token.type !== "space");

/** Keep the preview before the first block that needs its own space. */
export function opening(tokens: Token[]): { head: Token[]; stopped?: "table" | "code"; rows?: number; truncated: boolean } {
  for (const [index, token] of tokens.entries()) {
    const blocks: (Tokens.Table | Tokens.Code)[] = [];
    marked.walkTokens([token], child => {
      if (child.type === "table" || child.type === "code") blocks.push(child as Tokens.Table | Tokens.Code);
    });
    const [block] = blocks;
    if (block) return { head: tokens.slice(0, index), stopped: block.type, ...(block.type === "table" ? { rows: block.rows.length } : {}), truncated: true };
  }
  return { head: tokens, truncated: false };
}

export function summaryHint(tokens: Token[]): string {
  let tables = 0;
  marked.walkTokens(tokens, token => { if (token.type === "table") tables++; });
  const sections = tokens.filter(token => token.type === "heading").length;
  const counts = [tables && `${tables} 张表格`, sections && `${sections} 个小节`].filter(Boolean);
  return counts.length ? `含 ${counts.join(" · ")}` : "";
}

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
        if (/^(?:\/?[a-z]:[\\/]|file:)/i.test(t.href)) {
          const local = h("span", "", label);
          local.title = t.href;
          return [local];
        }
        const plain = label.map(child => typeof child === "string" ? child : child.textContent).join("");
        return t.href === plain ? label : [...label, `（${t.href}）`];
      }
      case "image": return [t.text];
      case "text": return t.tokens ? render(t.tokens) : [t.text];
      default: return [token.raw];
    }
  });
}
