const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const source = fs.readFileSync(
  path.resolve(__dirname, "../apps/bot/src/modules/embedActions.ts"),
  "utf8"
);

test("legacy server embeds still show guild author by default", () => {
  assert.match(source, /payload\.showServerAuthor !== false/);
  assert.match(source, /embed\.setAuthor\(/);
  assert.match(source, /name: guild\.name/);
});

test("the option only controls server embed presentation", () => {
  assert.match(source, /deliveryMode === "user"/);
  assert.match(source, /\} else if \(payload\.showServerAuthor !== false\) \{/);
  assert.doesNotMatch(source, /showServerAuthor.*license|showServerAuthor.*permission/i);
});
