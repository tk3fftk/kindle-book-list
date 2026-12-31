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
    getChildText: (key, ns) => key === "totalResults" && ns === search && total !== null ? String(total) : null,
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
  return { context, requests, writes, sheet, lookup: context.fetchAuthorFromNdl };
}

function retrySetup(rows, ...responses) {
  const fixture = setup(...responses);
  const properties = new Map();
  fixture.context.PropertiesService.getScriptProperties = () => ({
    getProperty: key => properties.get(key),
    setProperty: (key, value) => properties.set(key, value),
    deleteProperty: key => properties.delete(key),
  });
  fixture.sheet.getLastRow = () => rows.length;
  fixture.sheet.getRange = (row, column, count) => ({
    getValues: () => rows.slice(row - 1, row - 1 + count).map(r => r.slice(0, 3)),
    getFormulas: () => rows.slice(row - 1, row - 1 + count).map(r => ["", r[3] || "", ""]),
    setValue(value) {
      fixture.writes.push([row, column, value]);
      rows[row - 1][column - 1] = value;
    },
  });
  return fixture;
}

test("retries only literal Kindle placeholders, sharing lookups across duplicate rows", () => {
  const { context, requests, writes } = retrySetup([
    [novel.title, unknown, "Kindle"],
    ["Other", unknown, "Paper"],
    ["Manual", "Author", "Kindle"],
    ["Blank", "", "Kindle"],
    ["  ", unknown, "Kindle"],
    ["Formula", unknown, "Kindle", "=A1"],
    [novel.title, unknown, " kindle "],
  ], rss([novel]));
  assert.equal(context.retryMissingAuthors(), 2);
  assert.equal(context.retryMissingAuthors(), 0);
  assert.equal(requests.length, 1);
  assert.deepEqual(writes, [[1, 2, "村田沙耶香"], [7, 2, "村田沙耶香"]]);
});

test("keeps failed lookups for later and continues with the next title", () => {
  const { context, writes } = retrySetup([
    ["Missing", unknown, "Kindle"], [novel.title, unknown, "Kindle"],
  ], 503, rss([novel]));
  assert.equal(context.retryMissingAuthors(), 1);
  assert.deepEqual(writes, [[2, 2, "村田沙耶香"]]);
});

test("resumes after an unresolved title, handles numeric titles and resets at the end", () => {
  const { context, writes, requests } = retrySetup([
    ["Missing", unknown, "Kindle"], [1984, unknown, "Kindle"],
  ], rss([]), rss([{ ...novel, title: "1984" }]), rss([]));
  let now = 0;
  context.Date = { now: () => now };
  const fetch = context.UrlFetchApp.fetch;
  context.UrlFetchApp.fetch = url => {
    now += 300000;
    return fetch(url);
  };
  assert.equal(context.retryMissingAuthors(), 0);
  assert.equal(requests.length, 1);
  assert.equal(context.retryMissingAuthors(), 1);
  assert.deepEqual(writes, [[2, 2, "村田沙耶香"]]);
  assert.equal(context.retryMissingAuthors(), 0);
  assert.deepEqual(queries(requests), ["Missing", "1984", "Missing"]);
});

test("preserves edits made while looking up an author", () => {
  const rows = [[novel.title, unknown, "Kindle"]];
  const { context, writes } = retrySetup(rows, rss([novel]));
  const fetch = context.UrlFetchApp.fetch;
  context.UrlFetchApp.fetch = url => {
    rows[0][1] = "Manual";
    return fetch(url);
  };
  assert.equal(context.retryMissingAuthors(), 0);
  assert.deepEqual(writes, []);
});

test("skips retries on empty sheets or when lookup is disabled", () => {
  const rows = [];
  const { context, requests, writes } = retrySetup(rows);
  assert.equal(context.retryMissingAuthors(), 0);
  rows.push([novel.title, unknown, "Kindle"]);
  vm.runInContext("CONFIG.FETCH_AUTHOR = false", context);
  assert.equal(context.retryMissingAuthors(), 0);
  assert.deepEqual(requests, []);
  assert.deepEqual(writes, []);
});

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
  const suffixes = ["（上）", "（増補改訂版）", "（副題）", "（未知の名称）"];
  const { lookup, requests } = setup(rss([novel]), ...suffixes.map(() => rss([novel])));
  assert.equal(lookup("コンビニ人間（文春文庫）"), "村田沙耶香");
  for (const suffix of suffixes) {
    const title = novel.title + suffix;
    assert.equal(lookup(title), unknown);
    assert.equal(new URL(requests.at(-1)).searchParams.get("title"), title.normalize("NFKC"));
  }
});

for (const role of ["共訳", "編訳", "[訳]", "訳・解説", "編著", "［監訳］", "共編", "訳者", "編者", "B訳", "B編著"]) {
  test("skips ambiguous contributor role " + role, () => {
    const record = { ...novel, credit: "A 著," + (role.startsWith("B") ? role : "B " + role), creators: ["A", "B"] };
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

test("encodes plus and writes the original title with the second volume's author", () => {
  const title = "もやしもん＋（２） (アフタヌーンコミックス)";
  const record = { title: "もやしもん+", volume: "2", creators: ["石川, 雅之"], credit: "石川雅之 著" };
  const { context, requests, writes } = setup(rss([{ ...record, volume: "1", creators: ["別人"] }, record]));
  context.appendToSpreadsheet([{ title }]);
  assert.equal(requests.length, 1);
  assert.ok(requests[0].endsWith(encodeURIComponent(record.title)));
  assert.deepEqual(writes[0].rows, [[title, "石川雅之", "Kindle"]]);
});

function queries(requests) {
  return requests.map(url => new URL(url).searchParams.get("title"));
}

test("recognizes imprint suffixes with or without spaces", () => {
  for (const name of ["未知の文庫", "文庫JA", "文庫SF", "文庫NF", "文庫NV", "文庫nex", "新書",
    "コミックス DIGITAL", "コミックスNEXT", "コミックス・エース", "コミックスエイジ", "COMICS", "COMIX", "BOOKS", "ブックス"]) {
    const { lookup, requests } = setup(rss([novel]));
    assert.equal(lookup(novel.title + "（" + name + "）"), "村田沙耶香", name);
    assert.deepEqual(queries(requests), [novel.title]);
  }
});

test("retries once and checks the recovered volume and credits", () => {
  const second = { ...novel, title: "作品", volume: "VOL.2" };
  for (const [records, expected] of [
    [[second], "村田沙耶香"], [[{ ...second, volume: "1" }], unknown],
    [[{ ...second, credit: "A 訳" }], unknown], [[], unknown],
  ]) {
    const { context, requests, writes } = setup(rss([novel]), rss(records));
    const title = "作品（２） (未知の名称)";
    context.appendToSpreadsheet([{ title }]);
    assert.deepEqual(queries(requests), ["作品(2) (未知の名称)", "作品"]);
    assert.deepEqual(writes[0].rows, [[title, expected, "Kindle"]]);
  }
});

test("only removes one trailing label", () => {
  const { lookup, requests } = setup(rss([]), rss([]));
  assert.equal(lookup("作品 (副題) (未知の名称)"), unknown);
  assert.deepEqual(queries(requests), ["作品 (副題) (未知の名称)", "作品 (副題)"]);
});

test("never assigns the main work's author to related works or special editions", () => {
  const main = { ...novel, title: "作品" };
  for (const name of ["外伝", "番外編", "公式ガイドブック", "ファンブック", "アンソロジーコミックス",
    "画集", "小説", "スピンオフ", "短編集", "愛蔵版コミックス", "English COMICS", "日本語版BOOKS"]) {
    const title = "作品 (" + name + ")";
    const { context, requests, writes } = setup(rss([main]), rss([main]));
    context.appendToSpreadsheet([{ title }]);
    assert.deepEqual(queries(requests), [title]);
    assert.deepEqual(writes[0].rows, [[title, unknown, "Kindle"]]);
  }
});

test("matches 14巻 only to volume 14 after removing the imprint", () => {
  const title = "ダンジョン飯 14巻 (HARTA COMIX)";
  const record = { title: "ダンジョン飯", volume: "14", creators: ["九井, 諒子"], credit: "九井諒子 著" };
  const other = { ...record, volume: "4", creators: ["別人"] };
  const { context, requests, writes } = setup(rss([other, record]));
  context.appendToSpreadsheet([{ title }]);
  assert.deepEqual(queries(requests), [record.title]);
  assert.deepEqual(writes[0].rows, [[title, "九井諒子", "Kindle"]]);
  assert.equal(setup(rss([other])).lookup(title), unknown);
});

test("protects subtitles, editions and volumes", () => {
  for (const suffix of ["（副題）", "(副題)", "　(副題)", " （副題）", " (上・下)", " (1-4)",
    " (改)", " (改訂)", " (新装)", " (完全版)", " (改訂版)", " (English Edition)", " (第２巻)"]) {
    const { lookup, requests } = setup(rss([]));
    assert.equal(lookup("作品" + suffix), unknown);
    assert.deepEqual(queries(requests), [("作品" + suffix).normalize("NFKC")]);
  }
});

test("keeps first match and never retries inconclusive results", () => {
  const title = "作品 (未知の名称)";
  const match = { ...novel, title };
  const first = rss([match]);
  for (const response of [first, rss([match, { ...match, creators: ["別人"] }]),
    rss([{ ...match, creators: [] }]), rss([{ ...match, credit: "A 著,B 訳" }]),
    rss([], 1), rss([], ""), rss([], null), rss(Array(201).fill(novel)),
    new Error("offline"), 503, "bad XML"]) {
    const { lookup, requests } = setup(response);
    assert.equal(lookup(title), response === first ? "村田沙耶香" : unknown);
    assert.deepEqual(queries(requests), [title]);
  }
});

test("disabled lookup never contacts NDL", () => {
  const { context, lookup, requests, writes } = setup();
  vm.runInContext("CONFIG.FETCH_AUTHOR = false", context);
  assert.equal(lookup(novel.title), unknown);
  context.appendToSpreadsheet([{ title: novel.title }]);
  assert.deepEqual(writes[0].rows, [[novel.title, unknown, "Kindle"]]);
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
