import assert from "node:assert/strict";
import test from "node:test";
import { atEnd, endShown, follow } from "../src/app/reading.ts";

const wait = ms => new Promise(done => setTimeout(done, ms));

test("展开、收起引起的滚动只记位置，不算看完；用户自己滚到底才算", async t => {
  globalThis.window = { setTimeout, clearTimeout };
  t.after(() => { delete globalThis.window; });
  let scrolled;
  const scroll = { scrollTop: 0, clientHeight: 100, scrollHeight: 1000, addEventListener: (_name, action) => { scrolled = action; } }, saved = [];
  const place = follow(scroll, () => ({ at: 0.5, done: atEnd(scroll) }), position => { saved.push(position.done); });
  place.settle();

  // Folding has made the page so short that it stands at its end.
  Object.assign(scroll, { scrollHeight: 300, scrollTop: 200 });
  place.pressed();
  scrolled();
  await wait(450);
  assert.deepEqual(saved, [false]);

  scroll.scrollTop = 150;
  place.still();
  scrolled();
  await wait(450);
  assert.deepEqual(saved, [false]);

  scroll.scrollTop = 200;
  scrolled();
  await wait(20);
  assert.deepEqual(saved, [false, true]);
});

test("结论的底边在可视区内才算看到；滚过去了、还没滚到、收起了都不算", () => {
  // Between 140, where the heading of the step ends, and 500.
  assert.equal(endShown(-200, 140, 500), false);
  assert.equal(endShown(120, 140, 500), false);
  assert.equal(endShown(300, 140, 500), true);
  assert.equal(endShown(503, 140, 500), true);
  assert.equal(endShown(600, 140, 500), false);
  assert.equal(endShown(undefined, 140, 500), false);
});
