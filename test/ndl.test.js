const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { test } = require("node:test");
const vm = require("node:vm");

const source = readFileSync(require.resolve("../kindle_book_from_gmail.js"), "utf8");
const unknown = "To be update";
const novel = {
  title: "コンビニ人間",
  volume: "",
  credit: "村田, 沙耶香, 1979-,村田沙耶香 著",
  creators: ["村田, 沙耶香, 1979-"],
};
const comic = {
  title: "葬送のフリーレン",
  volume: "VOL.1",
  credit: "山田, 鐘人,アベ, ツカサ,山田鐘人 原作,アベツカサ 作画",
  creators: ["山田, 鐘人", "アベ, ツカサ"],
};

// Model the namespaced XmlService methods used by the GAS script.
function rss(records, total = records.length) {
  const dc = "http://purl.org/dc/elements/1.1/";
  const ndl = "http://ndl.go.jp/dcndl/terms/";
  const search = "http://a9.com/-/spec/opensearchrss/1.0/";
  const channel = {
    getChildText: (key, ns) => key === "totalResults" && ns === search ? String(total) : null,
    getChildren: (key) => key !== "item" ? [] : records.map((r) => ({
      getChildText(key, ns) {
        if (key === "title" && ns === dc) return r.title;
        if (key === "volume" && ns === ndl) return r.volume;
        if (key === "author" && !ns) return r.credit;
        return null;
      },
      getChildren: (key, ns) => key === "creator" && ns === dc
        ? r.creators.map((name) => ({ getText: () => name })) : [],
    })),
  };
  return { getRootElement: () => ({ getChild: (key) => key === "channel" && channel }) };
}

function setup(...responses) {
  const requests = [];
  const writes = [];
  const existing = Array.from({ length: 8 }, (_, i) => [`Book ${i}`, "Author", "Kindle"]);
  const sheet = {
    getLastRow: () => existing.length,
    getRange: (...range) => ({
      getValues: () => existing,
      setValues: (rows) => writes.push({ range, rows: structuredClone(rows) }),
    }),
  };
  const context = vm.createContext({
    Logger: { log() {} },
    PropertiesService: { getScriptProperties: () => ({
      getProperty: (key) => ({ SPREADSHEET_ID: "id", SHEET_ID: "1" })[key],
    }) },
    SpreadsheetApp: { openById: () => ({ getSheetById: () => sheet }), flush() {} },
    LockService: { getScriptLock: () => ({ waitLock() {}, releaseLock() {} }) },
    XmlService: {
      getNamespace: (uri) => uri,
      parse(doc) {
        if (!doc?.getRootElement) throw new Error("Malformed XML");
        return doc;
      },
    },
    UrlFetchApp: {
      fetch(url) {
        requests.push(url);
        const response = responses.shift();
        if (response instanceof Error) throw response;
        return {
          getResponseCode: () => typeof response === "number" ? response : 200,
          getContentText: () => response,
        };
      },
    },
  });
  vm.runInContext(source, context);
  return { context, requests, writes, lookup: context.fetchAuthorFromNdl };
}

test("uses only sheet properties and accepts consistent editions", () => {
  const { lookup, requests } = setup(rss([novel, novel]));
  assert.equal(lookup("コンビニ 人間"), "村田沙耶香");
  assert.equal(new URL(requests[0]).searchParams.get("title"), "コンビニ 人間");
});

test("matches the specific volume and preserves both creators", () => {
  const { lookup, requests } = setup(rss([{ ...comic, volume: "VOL.2" }, comic]));
  assert.equal(lookup("葬送のフリーレン（１）"), "山田鐘人, アベツカサ");
  assert.equal(new URL(requests[0]).searchParams.get("title"), comic.title);
});

test("removes the label before matching the volume but writes the original title", () => {
  const title = "葬送のフリーレン（１） (少年サンデーコミックス)";
  const { context, requests, writes } = setup(rss([{ ...comic, volume: "2" }, comic]));
  context.appendToSpreadsheet([{ title }]);
  assert.equal(new URL(requests[0]).searchParams.get("title"), comic.title);
  assert.deepEqual(writes[0].rows, [[title, "山田鐘人, アベツカサ", "Kindle"]]);
});

test("only strips known trailing labels", () => {
  const suffixes = ["（上）", "（増補改訂版）", "（副題）", "（未知の文庫）"];
  const { lookup, requests } = setup(rss([novel]), ...suffixes.map(() => rss([novel])));
  assert.equal(lookup("コンビニ人間（文春文庫）"), "村田沙耶香");
  for (const suffix of suffixes) {
    const title = novel.title + suffix;
    assert.equal(lookup(title), unknown);
    assert.equal(new URL(requests.at(-1)).searchParams.get("title"), title.normalize("NFKC"));
  }
});

for (const role of ["共訳", "編訳", "[訳]", "訳・解説", "編著", "［監訳］", "共編"]) {
  test("skips ambiguous contributor role " + role, () => {
    const record = { ...novel, credit: "A 著,B " + role, creators: ["A", "B"] };
    assert.equal(setup(rss([record])).lookup(novel.title), unknown);
  });
}

for (const [creator, expected] of [
  ["ミラー, 太郎", "ミラー太郎"],
  ["宮﨑, 駿", "宮﨑駿"],
  ["オーウェル, ジョージ, 1903-1950", "オーウェル・ジョージ"],
  ["Orwell, George", "Orwell, George"],
]) {
  test("formats " + creator, () => {
    const record = { ...novel, creators: [creator], credit: creator + " 著" };
    assert.equal(setup(rss([record])).lookup(novel.title), expected);
  });
}

for (const [reason, doc] of [
  ["conflicting author", rss([novel, { ...novel, creators: ["別人"] }])],
  ["same name with different dates", rss([novel, { ...novel, creators: ["村田, 沙耶香, 1900-"] }])],
  ["partial title", rss([{ ...novel, title: "コンビニ人間の研究" }])],
  ["different volume", rss([{ ...novel, volume: "2" }])],
  ["no results", rss([])],
  ["missing creator", rss([{ ...novel, creators: [] }])],
  ["translator included", rss([{ ...novel, credit: "A 著,B 訳", creators: ["A", "B"] }])],
  ["truncated results", rss([novel], 201)],
]) {
  test("skips " + reason, () => assert.equal(setup(doc).lookup(novel.title), unknown));
}

test("disabled lookup never contacts NDL", () => {
  const { context, lookup, requests } = setup();
  vm.runInContext("CONFIG.FETCH_AUTHOR = false", context);
  assert.equal(lookup(novel.title), unknown);
  assert.equal(requests.length, 0);
});

test("only requests NDL data for new Kindle titles", () => {
  const { context, requests, writes } = setup(rss([novel]));
  context.appendToSpreadsheet([{ title: "Book 0" }, { title: novel.title }]);
  assert.equal(requests.length, 1);
  assert.equal(new URL(requests[0]).searchParams.get("title"), novel.title);
  assert.deepEqual(writes[0].rows, [[novel.title, "村田沙耶香", "Kindle"]]);
});

test("appends after existing rows and continues after individual failures", () => {
  const { context, writes } = setup(new Error("offline"), 503, "bad XML", rss([novel]));
  const titles = ["A", "B", "C", novel.title];
  const result = context.appendToSpreadsheet(titles.map((title) => ({ title })));
  assert.equal(result.booksAdded, 4);
  assert.deepEqual(writes, [{
    range: [9, 1, 4, 3],
    rows: titles.map((title, i) => [title, i === 3 ? "村田沙耶香" : unknown, "Kindle"]),
  }]);
});
