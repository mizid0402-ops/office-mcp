import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { marked } from "marked";
import { renderMarkdown } from "../src/app/markdown.ts";

test("Markdown 通过节点工厂渲染表格、列表、代码和引用，原始标签仅作为文本", () => {
  const tokens = marked.lexer([
    "**加粗**、*斜体* 与 `变量`", "", "3. 第三项", "", "- 无序项", "",
    "| 键 | 值 |", "| --- | --- |", "| A | B |", "",
    "~~~js", "const n = 1", "~~~", "", "> 一段引用", "", "<img src=x onerror=alert(1)>",
  ].join("\n"));
  const h = (tag, cls, ...children) => ({ tag, cls, children: children.flat(Infinity) });
  const [paragraph, ordered, unordered, table, pre, quote, raw] = renderMarkdown(tokens, h);
  assert.deepEqual(paragraph.children.filter(c => typeof c !== "string").map(n => n.tag), ["strong", "em", "code"]);
  assert.equal(ordered.tag, "ol");
  assert.equal(ordered.start, 3);
  assert.deepEqual([ordered.children[0].tag, unordered.tag, unordered.children[0].tag], ["li", "ul", "li"]);
  assert.equal(table.cls, "md-table");
  assert.deepEqual(table.children[0].children.map(n => n.tag), ["thead", "tbody"]);
  assert.deepEqual(pre, h("pre", "", h("code", "", "const n = 1")));
  assert.equal(quote.tag, "blockquote");
  assert.match(raw, /^<img /);
  assert.doesNotMatch(readFileSync("src/app/markdown.ts", "utf8"), /\b(?:innerHTML|outerHTML|insertAdjacentHTML)\b/);
});

test("Markdown 转义保留字面字符，链接只在地址与可见文字不同时补地址", () => {
  const tokens = marked.lexer([
    String.raw`\*原样\*`,
    "[**手册**](https://example.com/guide)",
    "<https://example.com>",
    "[**https://example.com**](https://example.com)",
  ].join("\n\n"));
  const h = (_tag, _cls, ...children) => ({ textContent: children.flat(Infinity)
    .map(child => typeof child === "string" ? child : child.textContent).join("") });
  assert.deepEqual(renderMarkdown(tokens, h).map(node => node.textContent), [
    "*原样*", "手册（https://example.com/guide）", "https://example.com", "https://example.com",
  ]);
});
