/**
 * Kindle Book Extractor from Gmail
 * Extracts Kindle book titles from Amazon.co.jp order confirmation emails
 * It runs on Google Apps Script that relates to Gmail and Google Sheets
 */

/**
 * Main entry point for Google Apps Script execution
 * Execute this function to extract Kindle books from Gmail
 */
function main() {
  return extractKindleBooksFromGmail();
}

function getFromScriptProperties(key) {
  const value = PropertiesService.getScriptProperties().getProperty(key);
  if (!value) {
    throw new Error(`Missing configuration for key: ${key}`);
  }
  return value;
}

// Configuration
const CONFIG = {
  // Search queries for Amazon emails
  SEARCH_QUERIES: [
    'from:no-reply@amazon.co.jp subject:"ご注文" Kindle',
    'from:order-update@amazon.co.jp subject:"ご注文" Kindle',
    'from:no-reply@amazon.co.jp subject:"ご注文" 電子書籍',
    "from:digital-no-reply@amazon.co.jp",
  ],

  // Date range (days back from today)
  DAYS_BACK: 30,

  // Processing options
  PROCESS_ONLY_UNREAD: false,
  MARK_AS_READ: false,

  // Spreadsheet settings
  SPREADSHEET_ID: getFromScriptProperties("SPREADSHEET_ID"),
  SHEET_ID: getFromScriptProperties("SHEET_ID"),

  // Send new book titles to NDL Search to look up authors.
  FETCH_AUTHOR: true,
};

const UNKNOWN_AUTHOR = "To be update";

// Remove at most one imprint, and only for NDL lookup.
const KINDLE_IMPRINTS = new Set([
  "少年サンデーコミックス", "ジャンプコミックス", "週刊少年マガジンコミックス",
  "角川文庫", "新潮文庫", "文春文庫", "講談社文庫", "岩波文庫", "岩波新書",
]);

// NDL stores volume numbers separately, e.g. "VOL.1" for "（１）".
function splitBookTitle(title) {
  const spacedLabel = / \([^()（）]+\)$/.test(title.trim());
  const text = title.normalize("NFKC").trim();
  const label = text.match(/\(([^()]+)\)$/);
  if (label && label.index) {
    const name = label[1].trim();
    // A related work or edition can itself end in an imprint-like suffix.
    const relatedWork = /外伝|番外編|ガイド|ファンブック|アンソロジー|画集|小説/;
    const editionMarker = /(?:^|[^出])版|語(?:$|コミックス|文庫|新書|ブックス|\s*(?:COMICS|COMIX|BOOKS)$)|^(?:改|新装|完全)|\b(?:edition|english|japanese)\b/i;
    if (relatedWork.test(name) || editionMarker.test(name)) return splitVolume(text);

    const base = text.slice(0, label.index).trim();
    const imprint = /(?:文庫(?:\s*(?:JA|SF|NF|NV|nex))?|新書|(?:コミックス|COMICS)(?:[\s・]*(?:DIGITAL|NEXT|エース|エイジ))?|COMIX|BOOKS|ブックス)$/i;
    if (KINDLE_IMPRINTS.has(name) || imprint.test(name)) return splitVolume(base);

    // Never discard volume markers on retry.
    const volumeMarker = /[\d巻]|^(?:第|vol\.?|前編|後編)|^[上中下・、,\/一二三四五六七八九十百\s〜~-]+$/i;
    if (spacedLabel && name && !volumeMarker.test(name)) {
      return { ...splitVolume(text), retry: splitVolume(base) };
    }
  }
  return splitVolume(text);
}

function splitVolume(text) {
  const match = text.match(/(?:\((\d+)\)|第?(\d+)巻|\s+(?:vol\.?\s*)?(\d+))$/i);
  if (!match || !match.index) return { title: text, volume: "" };
  return {
    title: text.slice(0, match.index).trim(),
    volume: match[1] || match[2] || match[3],
  };
}

function normalizeNdlAuthor(name, credit) {
  // Authority headings include dates and a comma between Japanese name parts.
  const display = name.normalize("NFKC").trim()
    .replace(/,\s*\d{4}\s*[-–]\s*\d{0,4}$/, "");
  const parts = display.split(/,\s*/);
  const japanese = /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}ー・]+$/u;
  if (parts.length !== 2 || !parts.every((part) => japanese.test(part))) return display;
  const katakana = parts.every((part) => /^[\p{Script=Katakana}ー・]+$/u.test(part));
  // Prefer an explicit spelling such as "アベツカサ 作画" in the credit.
  const joined = parts.join("");
  if (!katakana || credit.includes(joined)) return joined;
  return parts.join("・");
}

function hasNonAuthorCredit(credit) {
  const roles = credit.split(/[\s,、;・\/\[\]()【】]+/);
  return roles.some((role) =>
    /^(?:翻訳|共訳|編訳|監訳|訳|編|共編|編著|編集|監修|解説)$/.test(role)
  );
}

function selectNdlAuthor(book, records) {
  const compact = (s) => s.replace(/\s+/g, "");
  const candidates = new Map();
  for (const record of records) {
    const parsed = splitBookTitle(record.title);
    const volume = record.volume.normalize("NFKC").trim()
      .replace(/^(?:vol\.?\s*|第)?(\d+)巻?$/i, "$1");
    if (compact(parsed.title) !== compact(book.title)) continue;
    if ((volume || parsed.volume) !== book.volume) continue;
    if (volume && parsed.volume && volume !== parsed.volume) continue;

    // dc:creator also includes contributors. Avoid crediting translators/editors.
    const credit = record.credit.normalize("NFKC");
    if (hasNonAuthorCredit(credit)) {
      return UNKNOWN_AUTHOR;
    }
    const names = record.creators.map((name) => normalizeNdlAuthor(name, credit));
    if (!names.length || names.some((name) => !name || name.startsWith("="))) {
      return UNKNOWN_AUTHOR;
    }
    // Keep authority dates for disambiguation, but omit them in the sheet.
    const identity = record.creators.map((name) => name.normalize("NFKC").trim());
    candidates.set(JSON.stringify(identity), names.join(", "));
  }
  // Only a complete result with no matching title and volume permits a retry.
  if (!candidates.size) return null;
  return candidates.size === 1 ? candidates.values().next().value : UNKNOWN_AUTHOR;
}

const AUTHOR_BUDGET_MS = 270000;

function ndlSruUrl(book) {
  const title = book.title.replace(/["\\]/g, "\\$&");
  const query = `title="${title}" AND dpid="iss-ndl-opac" AND mediatype="books"`;
  return "https://ndlsearch.ndl.go.jp/api/sru?operation=searchRetrieve&version=1.2" +
    "&recordPacking=xml&recordSchema=dcndl&maximumRecords=200&query=" + encodeURIComponent(query);
}

function parseSruRecords(xml) {
  const ns = XmlService.getNamespace("http://www.loc.gov/zing/srw/");
  const rdf = XmlService.getNamespace("http://www.w3.org/1999/02/22-rdf-syntax-ns#");
  const dc = XmlService.getNamespace("http://purl.org/dc/elements/1.1/");
  const terms = XmlService.getNamespace("http://purl.org/dc/terms/");
  const ndl = XmlService.getNamespace("http://ndl.go.jp/dcndl/terms/");
  const foaf = XmlService.getNamespace("http://xmlns.com/foaf/0.1/");
  const root = XmlService.parse(xml).getRootElement();
  const diagnostics = root.getChild("diagnostics", ns);
  if (diagnostics) throw new Error(diagnostics.getValue().slice(0, 300));
  const total = (root.getChildText("numberOfRecords", ns) || "").trim();
  const records = root.getChild("records", ns)?.getChildren("record", ns) || [];
  if (!/^\d+$/.test(total) || Number(total) !== records.length || records.length > 200) {
    throw new Error("Incomplete SRU results");
  }
  return records.map(record => {
    const bib = record.getChild("recordData", ns)?.getChild("RDF", rdf)?.getChild("BibResource", ndl);
    const title = bib?.getChild("title", dc)?.getChild("Description", rdf)?.getChildText("value", rdf);
    if (!title) throw new Error("Missing SRU title");
    return {
      title,
      volume: bib.getChild("volume", ndl)?.getChild("Description", rdf)?.getChildText("value", rdf) || "",
      credit: bib.getChildren("creator", dc).map(node => node.getText()).join(","),
      creators: bib.getChildren("creator", terms).map(node =>
        node.getChild("Agent", foaf)?.getChildText("name", foaf) || ""),
    };
  });
}

function parseNdlRecords(xml) {
  const dc = XmlService.getNamespace("http://purl.org/dc/elements/1.1/");
  const ndl = XmlService.getNamespace("http://ndl.go.jp/dcndl/terms/");
  const search = XmlService.getNamespace("http://a9.com/-/spec/opensearchrss/1.0/");
  const channel = XmlService.parse(xml).getRootElement().getChild("channel");
  const items = channel.getChildren("item");
  // A truncated result could hide a conflicting author.
  const total = (channel.getChildText("totalResults", search) || "").trim();
  if (!/^\d+$/.test(total) || Number(total) !== items.length || items.length > 200) {
    throw new Error("Incomplete NDL results");
  }
  return items.map((item) => ({
    title: item.getChildText("title", dc) || item.getChildText("title") || "",
    volume: item.getChildText("volume", ndl) || "",
    credit: item.getChildText("author") || "",
    creators: item.getChildren("creator", dc).map((node) => node.getText()),
  }));
}

function ndlSearchUrl(book) {
  return "https://ndlsearch.ndl.go.jp/api/opensearch" +
    "?dpid=iss-ndl-opac&mediatype=books&cnt=200&title=" + encodeURIComponent(book.title);
}

// Manual probe with a fixed title. Never read mail or modify the sheet.
function debugNdlSearch() {
  runNdlProbe_(false);
}

function debugNdlSru() {
  runNdlProbe_(true);
}

function runNdlProbe_(sru) {
  if (!CONFIG.FETCH_AUTHOR) {
    Logger.log("NDL Search disabled");
    return;
  }
  const book = splitBookTitle("もやしもん＋（２） (アフタヌーンコミックス)");
  const url = sru ? ndlSruUrl(book) : ndlSearchUrl(book);
  const start = Date.now();
  Logger.log(new Date(start).toISOString() + " GET " + url);
  const response = UrlFetchApp.fetch(url, { muteHttpExceptions: true });
  const status = response.getResponseCode();
  const headers = response.getHeaders();
  const details = {};
  for (const key of Object.keys(headers)) {
    if (/^(content-type|date|server|retry-after|via|x-cache|x-amz-cf-pop|x-request-id|cf-ray)$/i.test(key)) {
      details[key] = headers[key];
    }
  }
  Logger.log("NDL Search HTTP " + status + " (" + (Date.now() - start) + "ms) " + JSON.stringify(details));
  const body = response.getContentText();
  if (status === 200) {
    try {
      const records = sru ? parseSruRecords(body) : parseNdlRecords(body);
      Logger.log("records=" + records.length + " author=" + (selectNdlAuthor(book, records) || UNKNOWN_AUTHOR));
      return;
    } catch (error) {
      Logger.log("NDL response processing failed: " + error.message);
    }
  }
  Logger.log("Body preview: " + body.slice(0, 4096).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 500));
}

function lookupNdlAuthor(book, deadline) {
  const url = ndlSruUrl(book);
  function fetchResults() {
    const timeoutSeconds = Math.floor((deadline - Date.now()) / 1000);
    if (timeoutSeconds < 1) return null;
    return UrlFetchApp.fetch(url, { muteHttpExceptions: true, timeoutSeconds });
  }
  let response = fetchResults();
  if (!response) return UNKNOWN_AUTHOR;
  if (response.getResponseCode() === 503) {
    const headers = response.getHeaders();
    const retryAfter = Object.keys(headers).find((key) => key.toLowerCase() === "retry-after");
    // Avoid long waits in Apps Script and never retry before the server permits.
    if (deadline - Date.now() >= 3000 && (!retryAfter || Number(headers[retryAfter]) <= 2)) {
      Logger.log("NDL Search HTTP 503, retrying once in 2s");
      Utilities.sleep(2000);
      response = fetchResults();
      if (!response) return UNKNOWN_AUTHOR;
    }
  }
  if (response.getResponseCode() !== 200) {
    Logger.log("NDL Search HTTP " + response.getResponseCode());
    return UNKNOWN_AUTHOR;
  }
  return selectNdlAuthor(book, parseSruRecords(response.getContentText()));
}

function fetchAuthorFromNdl(bookTitle, deadline = Date.now() + AUTHOR_BUDGET_MS) {
  if (!CONFIG.FETCH_AUTHOR || Date.now() >= deadline) return UNKNOWN_AUTHOR;
  try {
    const book = splitBookTitle(bookTitle);
    if (!book.title) return UNKNOWN_AUTHOR;
    const author = lookupNdlAuthor(book, deadline);
    if (author !== null) return author;
    const retry = book.retry;
    if (!retry || !retry.title || retry.title === book.title) return UNKNOWN_AUTHOR;
    return lookupNdlAuthor(retry, deadline) || UNKNOWN_AUTHOR;
  } catch (error) {
    Logger.log("NDL Search lookup failed: " + error.name);
    return UNKNOWN_AUTHOR;
  }
}

/**
 * Main function to extract Kindle books from Gmail
 */
function extractKindleBooksFromGmail() {
  const startTime = new Date();
  Logger.log("🚀 Starting Kindle book extraction from Gmail...");
  Logger.log(`📅 Search period: Past ${CONFIG.DAYS_BACK} days`);

  const result = {
    success: false,
    summary: {
      totalBooksFound: 0,
      uniqueBooks: 0,
      emailsProcessed: 0,
      duplicatesRemoved: 0,
      timeRange: `Past ${CONFIG.DAYS_BACK} days`,
      executionTime: 0,
    },
    books: [],
    csv: "",
    processedEmails: [],
    debugInfo: {
      searchQueries: CONFIG.SEARCH_QUERIES,
      errors: [],
      queryResults: {},
    },
  };

  try {
    const allBooks = [];

    // Search for emails using different queries
    Logger.log(
      `🔍 Processing ${CONFIG.SEARCH_QUERIES.length} search queries...`
    );

    for (let i = 0; i < CONFIG.SEARCH_QUERIES.length; i++) {
      const query = CONFIG.SEARCH_QUERIES[i];
      Logger.log(
        `\n📧 Query ${i + 1}/${CONFIG.SEARCH_QUERIES.length}: ${query}`
      );

      try {
        const queryResult = searchAndProcessEmails(query);
        allBooks.push(...queryResult.books);

        result.debugInfo.queryResults[query] = {
          booksFound: queryResult.books.length,
          threadsProcessed: queryResult.threadsProcessed,
          messagesProcessed: queryResult.messagesProcessed,
        };

        result.summary.emailsProcessed += queryResult.messagesProcessed;
        result.processedEmails.push(...queryResult.processedEmails);

        Logger.log(
          `✅ Query complete: ${queryResult.threadsProcessed} threads, ${queryResult.messagesProcessed} messages, ${queryResult.books.length} books`
        );
      } catch (queryError) {
        Logger.log(`❌ Query failed: ${queryError.message}`);
        result.debugInfo.errors.push(`Query "${query}": ${queryError.message}`);
      }
    }

    result.summary.totalBooksFound = allBooks.length;

    Logger.log(
      `\n📊 Total books found (including duplicates): ${allBooks.length}`
    );

    if (allBooks.length === 0) {
      Logger.log("ℹ️ No Kindle books found in recent emails");
      result.message = "No Kindle books found in recent emails";
      result.success = true;
      result.summary.executionTime = `${(new Date() - startTime) / 1000}s`;
      return result;
    }

    // Remove duplicates
    Logger.log("🔄 Removing duplicates...");
    const uniqueBooks = removeDuplicates(allBooks);
    result.summary.uniqueBooks = uniqueBooks.length;
    result.summary.duplicatesRemoved = allBooks.length - uniqueBooks.length;
    result.books = uniqueBooks;

    Logger.log(`🧹 Removed ${result.summary.duplicatesRemoved} duplicates`);
    Logger.log(`📚 Final unique books: ${uniqueBooks.length}`);

    // Log extracted books summary
    Logger.log("\n📖 Extracted Kindle Books:");
    uniqueBooks.forEach((book, index) => {
      Logger.log(
        `${index + 1}. "${book.title}" (${book.orderDate.toLocaleDateString()})`
      );
    });

    // Generate CSV
    result.csv = exportAsCSV(uniqueBooks);

    // Append to spreadsheet
    Logger.log("\n📊 Appending books to Google Spreadsheet...");
    const spreadsheetResult = appendToSpreadsheet(uniqueBooks, startTime.getTime() + AUTHOR_BUDGET_MS);
    result.spreadsheet = spreadsheetResult;

    // Calculate execution time
    result.summary.executionTime = `${(new Date() - startTime) / 1000}s`;

    result.success = true;
    result.message = `Successfully extracted ${
      uniqueBooks.length
    } unique Kindle books${
      spreadsheetResult.success
        ? ` and added ${spreadsheetResult.booksAdded} to spreadsheet`
        : ` (spreadsheet update failed: ${spreadsheetResult.error})`
    }`;

    Logger.log(`\n✅ Extraction complete in ${result.summary.executionTime}`);

    return result;
  } catch (error) {
    result.debugInfo.errors.push(`Main execution error: ${error.message}`);
    result.message = `Error: ${error.message}`;
    result.summary.executionTime = `${(new Date() - startTime) / 1000}s`;
    return result;
  }
}

/**
 * Search Gmail and process emails with the given query
 */
function searchAndProcessEmails(query) {
  const books = [];
  const processedEmails = [];
  let threadsProcessed = 0;
  let messagesProcessed = 0;

  try {
    // Add date range to query if specified
    let searchQuery = query;
    if (CONFIG.DAYS_BACK > 0) {
      const startDate = new Date();
      startDate.setDate(startDate.getDate() - CONFIG.DAYS_BACK);
      const dateStr = Utilities.formatDate(
        startDate,
        Session.getScriptTimeZone(),
        "yyyy/MM/dd"
      );
      searchQuery += ` after:${dateStr}`;
    }

    // Add unread filter if specified
    if (CONFIG.PROCESS_ONLY_UNREAD) {
      searchQuery += " is:unread";
    }

    Logger.log(`🔎 Final search query: ${searchQuery}`);
    const threads = GmailApp.search(searchQuery, 0, 50); // Limit to 50 threads
    threadsProcessed = threads.length;

    Logger.log(`📧 Found ${threads.length} email threads`);

    if (threads.length === 0) {
      Logger.log("   No threads found for this query");
    }

    for (let i = 0; i < threads.length; i++) {
      const thread = threads[i];
      const messages = thread.getMessages();

      Logger.log(
        `   Thread ${i + 1}/${threads.length}: ${messages.length} messages`
      );

      for (let j = 0; j < messages.length; j++) {
        const message = messages[j];
        messagesProcessed++;

        const subject = message.getSubject();
        const date = message.getDate();

        Logger.log(
          `      Message ${j + 1}: "${subject}" (${date.toLocaleDateString()})`
        );

        const extractedBooks = parseAmazonEmail(message);
        books.push(...extractedBooks);

        processedEmails.push({
          subject: subject,
          date: date,
          booksExtracted: extractedBooks.length,
          bookTitles: extractedBooks.map((book) => book.title),
        });

        if (extractedBooks.length > 0) {
          Logger.log(
            `         📚 Extracted ${
              extractedBooks.length
            } books: ${extractedBooks.map((b) => `"${b.title}"`).join(", ")}`
          );
        } else {
          Logger.log(`         ⏭️ No Kindle books found in this message`);
        }

        // Mark as read if configured
        if (CONFIG.MARK_AS_READ) {
          message.markRead();
        }
      }
    }
  } catch (error) {
    throw new Error(
      `Error searching emails with query "${query}": ${error.message}`
    );
  }

  return {
    books: books,
    threadsProcessed: threadsProcessed,
    messagesProcessed: messagesProcessed,
    processedEmails: processedEmails,
  };
}

/**
 * Parse an Amazon email to extract Kindle book information
 */
function parseAmazonEmail(message) {
  const books = [];

  try {
    const subject = message.getSubject();
    const body = message.getBody();
    const rawContent = message.getRawContent();
    const date = message.getDate();

    // Try to extract from raw MIME content first (Base64 decoded)
    const decodedContent = extractFromRawMIME(rawContent);
    let kindleBooks = [];

    if (decodedContent) {
      kindleBooks = extractKindleBooks(decodedContent);
    }

    // If no books found from decoded content, try HTML parsing
    if (kindleBooks.length === 0) {
      kindleBooks = extractKindleBooks(body);
    }

    for (const book of kindleBooks) {
      books.push({
        title: book.title,
        orderDate: date,
        emailSubject: subject,
        format: "Kindle",
      });
    }
  } catch (error) {
    Logger.log(
      `         ⚠️ Error parsing email "${message.getSubject()}": ${
        error.message
      }`
    );
    return books;
  }

  return books;
}

/**
 * Extract plain text content from raw MIME email by decoding Base64 parts
 */
function extractFromRawMIME(rawContent) {
  try {
    // Look for text/plain parts with base64 encoding (improved boundary detection)
    const mimePartPattern =
      /Content-Type:\s*text\/plain[^]*?Content-Transfer-Encoding:\s*base64\s*[\r\n]+\s*([\s\S]*?)(?:[\r\n]+-+[=_]|$)/gi;
    let match = mimePartPattern.exec(rawContent);

    if (match && match[1]) {
      // Clean up the base64 content (remove line breaks and whitespace)
      const base64Content = match[1].replace(/[\r\n\s]/g, "");

      if (base64Content.length > 100) {
        try {
          // Decode Base64 content
          const decodedBytes = Utilities.base64Decode(base64Content);
          const decodedText =
            Utilities.newBlob(decodedBytes).getDataAsString("utf-8");

          Logger.log(
            `         ✅ Successfully decoded Base64 content (${decodedText.length} chars)`
          );
          return decodedText;
        } catch (decodeError) {
          Logger.log(`         ⚠️ Base64 decode error: ${decodeError.message}`);
        }
      }
    }

    // Fallback: try to find all base64 encoded sections
    const allBase64Matches = [
      ...rawContent.matchAll(
        /Content-Transfer-Encoding:\s*base64\s*[\r\n]+\s*([\s\S]*?)(?:[\r\n]+-+[=_]|$)/gi
      ),
    ];

    for (let i = 0; i < allBase64Matches.length; i++) {
      const base64Content = allBase64Matches[i][1].replace(/[\r\n\s]/g, "");
      if (base64Content.length > 100) {
        // Only try substantial content
        try {
          const decodedBytes = Utilities.base64Decode(base64Content);
          const decodedText =
            Utilities.newBlob(decodedBytes).getDataAsString("utf-8");

          if (
            decodedText.includes("Amazon") ||
            decodedText.includes("Kindle") ||
            decodedText.includes("注文") ||
            decodedText.includes("My alt")
          ) {
            Logger.log(
              `         ✅ Found Amazon content in Base64 part ${i} (${decodedText.length} chars)`
            );
            return decodedText;
          }
        } catch (decodeError) {
          continue; // Try next part
        }
      }
    }
  } catch (error) {
    Logger.log(`         ⚠️ MIME parsing error: ${error.message}`);
  }

  return null;
}

/**
 * Extract Kindle book information from email body
 */
function extractKindleBooks(body) {
  // Extract from plain text (Base64 decoded content)
  return extractFromPlainText(body);
}

/**
 * Extract books from plain text content (Base64 decoded)
 */
function extractFromPlainText(body) {
  const books = [];

  try {
    const lines = body.split("\n");

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();

      // Look for "My alt" pattern
      if (line.startsWith("My alt (")) {
        // The book title should be 2 lines after "My alt"
        // Structure: "My alt (URL)", empty line, book title
        const titleIndex = i + 2;

        if (titleIndex < lines.length) {
          const title = lines[titleIndex].trim();

          // Ensure it's not empty and not a seller line
          if (title && !title.startsWith("販売者")) {
            // Simple duplicate check
            if (
              !books.some(
                (book) => book.title.toLowerCase() === title.toLowerCase()
              )
            ) {
              Logger.log(`         📖 Plain text extraction: "${title}"`);
              books.push({
                title: title,
              });
            }
          }
        }
      }
    }
  } catch (error) {
    Logger.log(`Plain text extraction error: ${error.message}`);
  }

  return books;
}

function normalizeBookKey(value) {
  return String(value).trim().toLowerCase();
}

function removeDuplicates(books, seen = new Set()) {
  const uniqueBooks = [];

  for (const book of books) {
    const key = normalizeBookKey(book.title);

    if (!seen.has(key)) {
      seen.add(key);
      uniqueBooks.push(book);
    }
  }

  return uniqueBooks;
}

function getKindleTitles(sheet) {
  const titles = new Set();
  const lastRow = sheet.getLastRow();
  if (!lastRow) return titles;

  // Headerless sheets can contain a book in row 1. A format header won't match Kindle.
  const rows = sheet.getRange(1, 1, lastRow, 3).getValues();
  for (const [title, , format] of rows) {
    if (normalizeBookKey(format) === "kindle") {
      titles.add(normalizeBookKey(title));
    }
  }
  return titles;
}

/**
 * Append books to Google Spreadsheet
 */
function appendToSpreadsheet(books, deadline = Date.now() + AUTHOR_BUDGET_MS) {
  if (!books || books.length === 0) {
    Logger.log("📊 No books to append to spreadsheet");
    return { success: true, booksAdded: 0 };
  }

  try {
    const spreadsheet = SpreadsheetApp.openById(CONFIG.SPREADSHEET_ID);
    const sheet = spreadsheet.getSheetById(CONFIG.SHEET_ID);

    if (!sheet) {
      throw new Error(`Sheet with ID ${CONFIG.SHEET_ID} not found`);
    }

    // Keep author lookups outside the lock.
    const candidates = removeDuplicates(books, getKindleTitles(sheet)).map(
      ({ title }) => [title, fetchAuthorFromNdl(title, deadline), "Kindle"]
    );
    function summary(booksAdded) {
      Logger.log(
        `Spreadsheet: added=${booksAdded}, duplicates=${books.length - candidates.length}, ` +
        `concurrent=${candidates.length - booksAdded}`
      );
      return { success: true, booksAdded };
    }
    if (!candidates.length) return summary(0);

    const lock = LockService.getScriptLock();
    lock.waitLock(30000);
    try {
      // Another execution may have added books during the lookups.
      const latest = getKindleTitles(sheet);
      const rows = candidates.filter(
        ([title]) => !latest.has(normalizeBookKey(title))
      );
      if (rows.length) {
        sheet.getRange(sheet.getLastRow() + 1, 1, rows.length, 3).setValues(rows);
        SpreadsheetApp.flush();
      }
      return summary(rows.length);
    } finally {
      lock.releaseLock();
    }
  } catch (error) {
    Logger.log(`❌ Error appending to spreadsheet: ${error.message}`);
    return { success: false, error: error.message, booksAdded: 0 };
  }
}

/**
 * Export books data as CSV string
 */
function exportAsCSV(books) {
  if (!books || books.length === 0) {
    return "Title,Format\n";
  }

  const csvRows = ["Title,Format"]; // Simple headers

  for (const book of books) {
    const row = [
      `"${book.title.replace(/"/g, '""')}"`,
      `"${book.format}"`,
    ].join(",");
    csvRows.push(row);
  }

  return csvRows.join("\n");
}
