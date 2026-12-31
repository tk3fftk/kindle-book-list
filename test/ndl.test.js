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
function sru(records, total = records.length) {
  const ns = "http://www.loc.gov/zing/srw/";
  const dc = "http://purl.org/dc/elements/1.1/";
  const terms = "http://purl.org/dc/terms/";
  const ndl = "http://ndl.go.jp/dcndl/terms/";
  const rdf = "http://www.w3.org/1999/02/22-rdf-syntax-ns#";
  const foaf = "http://xmlns.com/foaf/0.1/";
  function element(namespace, key, value) {
    const children = Array.isArray(value) ? value : [];
    return {
      namespace, key,
      getText: () => value,
      getChildren: (k, n) => children.filter(c => c.key === k && c.namespace === n),
      getChild(k, n) { return this.getChildren(k, n)[0] || null; },
      getChildText(k, n) { return this.getChild(k, n)?.getText() ?? null; },
    };
  }
  const items = records.map(r => {
    const bib = element(ndl, "BibResource", [
      element(dc, "title", [element(rdf, "Description", [element(rdf, "value", r.title)])]),
      element(ndl, "volume", [element(rdf, "Description", [element(rdf, "value", r.volume)])]),
      element(dc, "creator", r.credit),
      ...r.creators.map(name => element(terms, "creator", [
        element(foaf, "Agent", [element(foaf, "name", name)]),
      ])),
    ]);
    return element(ns, "record", [element(ns, "recordData", [element(rdf, "RDF", [bib])])]);
  });
  return { getRootElement: () => element(ns, "searchRetrieveResponse", [
    element(ns, "numberOfRecords", total === null ? null : String(total)),
    element(ns, "records", items),
  ]) };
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
    Utilities: { sleep() {} },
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
          getResponseCode: () => typeof response === "number" ? response : response?.status ?? 200,
          getHeaders: () => response?.headers ?? {},
          getContentText: () => response?.body ?? response,
        };
      },
    },
  });
  vm.runInContext(source, context);
  return { context, requests, writes, lookup: context.fetchAuthorFromNdl };
}

test("escapes CQL quotes and backslashes inside titles", () => {
  const { context } = setup();
  const url = context.ndlSruUrl({ title: 'A"B\\C' });
  assert.equal(new URL(url).searchParams.get("query"),
    'title="A\\"B\\\\C" AND dpid="iss-ndl-opac" AND mediatype="books"');
});

test("uses only sheet properties and accepts consistent editions", () => {
  const { lookup, requests } = setup(sru([novel, novel]));
  assert.equal(lookup("コンビニ 人間"), "村田沙耶香");
  assert.equal(queries(requests)[0], "コンビニ 人間");
});

test("matches the specific volume and preserves both creators", () => {
  const { lookup, requests } = setup(sru([{ ...comic, volume: "VOL.2" }, comic]));
  assert.equal(lookup("葬送のフリーレン（１）"), "山田鐘人, アベツカサ");
  assert.equal(queries(requests)[0], comic.title);
});

test("removes the label before matching the volume but writes the original title", () => {
  const title = "葬送のフリーレン（１） (少年サンデーコミックス)";
  const { context, requests, writes } = setup(sru([{ ...comic, volume: "2" }, comic]));
  context.appendToSpreadsheet([{ title }]);
  assert.equal(queries(requests)[0], comic.title);
  assert.deepEqual(writes[0].rows, [[title, "山田鐘人, アベツカサ", "Kindle"]]);
});

test("only strips known trailing labels", () => {
  const suffixes = ["（上）", "（増補改訂版）", "（副題）", "（未知の名称）"];
  const { lookup, requests } = setup(sru([novel]), ...suffixes.map(() => sru([novel])));
  assert.equal(lookup("コンビニ人間（文春文庫）"), "村田沙耶香");
  for (const suffix of suffixes) {
    const title = novel.title + suffix;
    assert.equal(lookup(title), unknown);
    assert.equal(queries(requests).at(-1), title.normalize("NFKC"));
  }
});

for (const role of ["共訳", "編訳", "[訳]", "訳・解説", "編著", "［監訳］", "共編"]) {
  test("skips ambiguous contributor role " + role, () => {
    const record = { ...novel, credit: "A 著,B " + role, creators: ["A", "B"] };
    assert.equal(setup(sru([record])).lookup(novel.title), unknown);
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
    assert.equal(setup(sru([record])).lookup(novel.title), expected);
  });
}

for (const [reason, doc] of [
  ["conflicting author", sru([novel, { ...novel, creators: ["別人"] }])],
  ["same name with different dates", sru([novel, { ...novel, creators: ["村田, 沙耶香, 1900-"] }])],
  ["partial title", sru([{ ...novel, title: "コンビニ人間の研究" }])],
  ["different volume", sru([{ ...novel, volume: "2" }])],
  ["no results", sru([])],
  ["missing creator", sru([{ ...novel, creators: [] }])],
  ["translator included", sru([{ ...novel, credit: "A 著,B 訳", creators: ["A", "B"] }])],
  ["truncated results", sru([novel], 201)],
]) {
  test("skips " + reason, () => assert.equal(setup(doc).lookup(novel.title), unknown));
}

test("encodes plus and writes the original title with the second volume's author", () => {
  const title = "もやしもん＋（２） (アフタヌーンコミックス)";
  const record = { title: "もやしもん+", volume: "2", creators: ["石川, 雅之"], credit: "石川雅之 著" };
  const { context, requests, writes } = setup(sru([{ ...record, volume: "1", creators: ["別人"] }, record]));
  context.appendToSpreadsheet([{ title }]);
  assert.equal(requests.length, 1);
  assert.ok(requests[0].includes(encodeURIComponent(record.title)));
  assert.deepEqual(writes[0].rows, [[title, "石川雅之", "Kindle"]]);
});

function queries(requests) {
  return requests.map(url => {
    const params = new URL(url).searchParams;
    return params.get("title") ?? params.get("query").match(/^title="(.*)" AND dpid=/)[1];
  });
}

test("recognizes imprint suffixes with or without spaces", () => {
  for (const name of ["未知の文庫", "文庫JA", "文庫SF", "文庫NF", "文庫NV", "文庫nex", "新書",
    "コミックス DIGITAL", "コミックスNEXT", "コミックス・エース", "コミックスエイジ", "COMICS", "COMIX", "BOOKS", "ブックス"]) {
    const { lookup, requests } = setup(sru([novel]));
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
    const { context, requests, writes } = setup(sru([novel]), sru(records));
    const title = "作品（２） (未知の名称)";
    context.appendToSpreadsheet([{ title }]);
    assert.deepEqual(queries(requests), ["作品(2) (未知の名称)", "作品"]);
    assert.deepEqual(writes[0].rows, [[title, expected, "Kindle"]]);
  }
});

test("only removes one trailing label", () => {
  const { lookup, requests } = setup(sru([]), sru([]));
  assert.equal(lookup("作品 (副題) (未知の名称)"), unknown);
  assert.deepEqual(queries(requests), ["作品 (副題) (未知の名称)", "作品 (副題)"]);
});

test("never assigns the main work's author to related works or special editions", () => {
  const main = { ...novel, title: "作品" };
  for (const name of ["外伝", "番外編", "公式ガイドブック", "ファンブック", "アンソロジーコミックス",
    "画集", "小説", "愛蔵版コミックス", "English COMICS", "日本語版BOOKS"]) {
    const title = "作品 (" + name + ")";
    const { context, requests, writes } = setup(sru([main]), sru([main]));
    context.appendToSpreadsheet([{ title }]);
    assert.deepEqual(queries(requests), [title]);
    assert.deepEqual(writes[0].rows, [[title, unknown, "Kindle"]]);
  }
});

test("matches 14巻 only to volume 14 after removing the imprint", () => {
  const title = "ダンジョン飯 14巻 (HARTA COMIX)";
  const record = { title: "ダンジョン飯", volume: "14", creators: ["九井, 諒子"], credit: "九井諒子 著" };
  const other = { ...record, volume: "4", creators: ["別人"] };
  const { context, requests, writes } = setup(sru([other, record]));
  context.appendToSpreadsheet([{ title }]);
  assert.deepEqual(queries(requests), [record.title]);
  assert.deepEqual(writes[0].rows, [[title, "九井諒子", "Kindle"]]);
  assert.equal(setup(sru([other])).lookup(title), unknown);
});

test("protects subtitles, editions and volumes", () => {
  for (const suffix of ["（副題）", "(副題)", "　(副題)", " （副題）", " (上・下)", " (1-4)",
    " (改)", " (改訂)", " (新装)", " (完全版)", " (改訂版)", " (English Edition)", " (第２巻)"]) {
    const { lookup, requests } = setup(sru([]));
    assert.equal(lookup("作品" + suffix), unknown);
    assert.deepEqual(queries(requests), [("作品" + suffix).normalize("NFKC")]);
  }
});

test("keeps first match and never retries inconclusive results", () => {
  const title = "作品 (未知の名称)";
  const match = { ...novel, title };
  const first = sru([match]);
  for (const response of [first, sru([match, { ...match, creators: ["別人"] }]),
    sru([{ ...match, creators: [] }]), sru([{ ...match, credit: "A 著,B 訳" }]),
    sru([], 1), sru([], ""), sru([], null), sru(Array(201).fill(novel)),
    new Error("offline"), 404, { status: 503, headers: { "retry-after": "60" } }, "bad XML"]) {
    const { lookup, requests } = setup(response);
    assert.equal(lookup(title), response === first ? "村田沙耶香" : unknown);
    assert.deepEqual(queries(requests), [title]);
  }
});

test("manual probe reports a 503 without retries, cookies or sheet writes", () => {
  const { context, requests, writes } = setup({ status: 503,
    headers: { "Retry-After": "30", "Set-Cookie": "secret" },
    body: "<h1>Service unavailable</h1>" });
  const logs = [];
  context.Logger.log = line => logs.push(line);
  context.debugNdlSearch();
  assert.deepEqual(queries(requests), ["もやしもん+"]);
  assert.deepEqual(writes, []);
  assert.match(logs.join(" "), /HTTP 503.*Retry-After.*30.*Service unavailable/);
  assert.doesNotMatch(logs.join(" "), /secret/);
});

test("SRU probe uses production matching without updating the sheet", () => {
  const { context, requests, writes } = setup(sru([
    { title: "もやしもん+", volume: "2", creators: ["石川, 雅之"], credit: "石川雅之 著" },
  ]));
  const logs = [];
  context.Logger.log = line => logs.push(line);
  context.debugNdlSru();
  assert.equal(requests.length, 1);
  const url = new URL(requests[0]);
  assert.equal(url.pathname, "/api/sru");
  assert.equal(url.searchParams.get("query"), 'title="もやしもん+" AND dpid="iss-ndl-opac" AND mediatype="books"');
  assert.match(logs.join(" "), /records=1.*author=石川雅之/);
  assert.deepEqual(writes, []);
});

test("retries the same URL once after a temporary 503", () => {
  const { context, lookup, requests } = setup(503, sru([novel]));
  const waits = [];
  context.Utilities.sleep = ms => waits.push(ms);
  assert.equal(lookup(novel.title), "村田沙耶香");
  assert.deepEqual(waits, [2000]);
  assert.deepEqual(requests, [requests[0], requests[0]]);
});

test("limits SRU timeout and appends remaining books when the shared budget expires", () => {
  const { context, requests, writes } = setup(sru([novel]));
  let now = 0;
  context.Date = { now: () => now };
  const fetch = context.UrlFetchApp.fetch;
  context.UrlFetchApp.fetch = (url, options) => {
    assert.equal(options.timeoutSeconds, 270);
    now = 270000;
    return fetch(url);
  };
  context.appendToSpreadsheet([{ title: novel.title }, { title: "次の本" }]);
  assert.equal(requests.length, 1);
  assert.equal(new URL(requests[0]).pathname, "/api/sru");
  assert.deepEqual(writes[0].rows, [[novel.title, "村田沙耶香", "Kindle"], ["次の本", unknown, "Kindle"]]);
});

test("no retry or sleep when only two seconds remain", () => {
  const { context, requests, lookup } = setup(503);
  context.Date = { now: () => 268000 };
  const waits = [];
  context.Utilities.sleep = ms => waits.push(ms);
  assert.equal(lookup(novel.title, 270000), unknown);
  assert.deepEqual(waits, []);
  assert.equal(requests.length, 1);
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
  const { context, requests, writes } = setup(sru([novel]));
  context.appendToSpreadsheet([{ title: "Book 0" }, { title: novel.title }]);
  assert.equal(requests.length, 1);
  assert.equal(queries(requests)[0], novel.title);
  assert.deepEqual(writes[0].rows, [[novel.title, "村田沙耶香", "Kindle"]]);
});

test("appends after existing rows and continues after individual failures", () => {
  const { context, writes } = setup(new Error("offline"), 503, 503, "bad XML", sru([novel]));
  const titles = ["A", "B", "C", novel.title];
  const result = context.appendToSpreadsheet(titles.map((title) => ({ title })));
  assert.equal(result.booksAdded, 4);
  assert.deepEqual(writes, [{
    range: [9, 1, 4, 3],
    rows: titles.map((title, i) => [title, i === 3 ? "村田沙耶香" : unknown, "Kindle"]),
  }]);
});
