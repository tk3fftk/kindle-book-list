const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");

const source = fs.readFileSync(require.resolve("../kindle_book_from_gmail.js"), "utf8");

function setup(rows = [], onLock = () => {}, failAt) {
  const events = [];
  const logs = [];
  const sheet = {
    getLastRow: () => rows.length,
    getRange(start, column, count, width) {
      assert.equal(column, 1);
      assert.equal(width, 3);
      assert.ok(count > 0);
      return {
        getValues: () => rows.slice(start - 1, start - 1 + count),
        setValues(values) {
          assert.equal(start, rows.length + 1);
          assert.equal(values.length, count);
          events.push("write");
          if (failAt === "write") throw new Error("write failed");
          rows.push(...values.map(row => Array.from(row)));
        },
      };
    },
  };
  const context = {
    PropertiesService: { getScriptProperties: () => ({ getProperty: () => "test" }) },
    Logger: { log: message => logs.push(message) },
    SpreadsheetApp: {
      openById: () => ({ getSheetById: () => sheet }),
      flush() {
        events.push("flush");
        if (failAt === "flush") throw new Error("flush failed");
      },
    },
    LockService: {
      getScriptLock: () => ({
        waitLock() {
          events.push("lock");
          onLock(rows);
        },
        releaseLock: () => events.push("release"),
      }),
    },
  };
  vm.runInNewContext(source, context);
  context.fetchAuthorFromNdl = title => {
    events.push("lookup " + title);
    return "Author";
  };
  function run(...titles) {
    const books = context.removeDuplicates(titles.map(title => ({ title })));
    return { ...context.appendToSpreadsheet(books) };
  }
  return { rows, events, logs, run, append: context.appendToSpreadsheet };
}

test("first import deduplicates titles and a repeat skips author lookup", () => {
  const { run, rows, events } = setup();
  assert.deepEqual(run("Book", " book "), { success: true, booksAdded: 1 });
  assert.deepEqual(run(" BOOK"), { success: true, booksAdded: 0 });
  assert.deepEqual(rows, [["Book", "Author", "Kindle"]]);
  assert.deepEqual(events, ["lookup Book", "lock", "write", "flush", "release"]);
});

test("preserves duplicate rows and adds other volumes and paper-only titles", () => {
  const original = [
    ["Book 1", "A", " Kindle "],
    ["Book 1", "B", "KINDLE"],
    ["別の本", "C", "紙"],
  ];
  const { run, rows } = setup(original.slice());
  assert.deepEqual(run("book 1", "Book 2", "別の本"), { success: true, booksAdded: 2 });
  assert.deepEqual(rows, [
    ...original,
    ["Book 2", "Author", "Kindle"],
    ["別の本", "Author", "Kindle"],
  ]);
});

test("rechecks after a competing import and releases the lock without writing", () => {
  const { run, rows, events } = setup([], data => data.push(["Book", "A", "Kindle"]));
  assert.deepEqual(run("Book"), { success: true, booksAdded: 0 });
  assert.deepEqual(rows, [["Book", "A", "Kindle"]]);
  assert.deepEqual(events, ["lookup Book", "lock", "release"]);
});

test("lock timeout reports failure without writing", () => {
  const { run, rows } = setup([], () => { throw new Error("timeout"); });
  assert.deepEqual(run("Book"), { success: false, booksAdded: 0, error: "timeout" });
  assert.deepEqual(rows, []);
});

test("direct append deduplicates the batch before author lookup", () => {
  const { append, rows, events, logs } = setup();
  const result = append([{ title: "Book" }, { title: " book " }]);
  assert.deepEqual({ ...result }, { success: true, booksAdded: 1 });
  assert.deepEqual(rows, [["Book", "Author", "Kindle"]]);
  assert.deepEqual(events, ["lookup Book", "lock", "write", "flush", "release"]);
  assert.match(logs[0], /added=1, duplicates=1, concurrent=0/);
});

test("partial conflict only appends the remaining title", () => {
  const { run, rows, logs } = setup([], data => data.push(["Book", "A", "Kindle"]));
  assert.deepEqual(run("Book", "Book 2"), { success: true, booksAdded: 1 });
  assert.deepEqual(rows, [["Book", "A", "Kindle"], ["Book 2", "Author", "Kindle"]]);
  assert.match(logs[0], /added=1, duplicates=0, concurrent=1/);
});

for (const stage of ["write", "flush"]) {
  test(`releases the lock if ${stage} fails`, () => {
    const { run, events } = setup([], undefined, stage);
    assert.deepEqual(run("Book"), {
      success: false,
      error: `${stage} failed`,
      booksAdded: 0,
    });
    assert.equal(events.at(-1), "release");
  });
}
