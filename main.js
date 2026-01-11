const { app, BrowserWindow, ipcMain, dialog } = require("electron");
const path = require("path");
const fs = require("fs");
const os = require("os");
const Database = require("better-sqlite3");
const pdfParse = require("pdf-parse");

const fetch = (...args) =>
  import("node-fetch").then(({ default: fetchFn }) => fetchFn(...args));

const APP_NAME = "Zotero Reviewer";
const CONFIG_FILE = "config.json";
const INDEX_DB_FILE = "index.sqlite";
const GEMINI_MODELS_URL =
  "https://generativelanguage.googleapis.com/v1beta/models";

let indexState = { running: false, cancelled: false };
let indexAbortController = null;
let apiAbortController = null;

function createWindow() {
  const win = new BrowserWindow({
    width: 1200,
    height: 800,
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  win.loadFile(path.join(__dirname, "renderer", "index.html"));
}

function getDefaultConfig() {
  const homeDir = os.homedir();
  const zoteroDataDir = path.join(homeDir, "Zotero");

  return {
    zoteroDataDir,
    modelId: "gemini-3-flash",
    embeddingModelId: "text-embedding-004",
    maxContextTokens: 128000,
    chunkSize: 1800,
    chunkOverlap: 200,
    tokenBudget: 1000000,
    tokenUsage: 0,
    costUsageUsd: 0,
    costPer1kGenerateUsd: 0,
    costPer1kEmbedUsd: 0,
    storeApiKey: false,
    geminiApiKey: "",
  };
}

function loadConfig() {
  const defaultConfig = getDefaultConfig();
  const configPath = path.join(app.getPath("userData"), CONFIG_FILE);

  let config = { ...defaultConfig };
  if (fs.existsSync(configPath)) {
    try {
      const raw = fs.readFileSync(configPath, "utf8");
      const parsed = JSON.parse(raw);
      config = { ...config, ...parsed };
    } catch (error) {
      console.warn("Failed to parse config, using defaults.", error);
    }
  }

  if (process.env.GEMINI_API_KEY) {
    config.geminiApiKey = process.env.GEMINI_API_KEY;
  }

  return config;
}

function saveConfig(config) {
  const configPath = path.join(app.getPath("userData"), CONFIG_FILE);
  const safeConfig = { ...config };
  if (!safeConfig.storeApiKey) {
    safeConfig.geminiApiKey = "";
  }
  fs.writeFileSync(configPath, JSON.stringify(safeConfig, null, 2));
}

function openZoteroDb(config) {
  const dbPath = path.join(config.zoteroDataDir, "zotero.sqlite");
  if (!fs.existsSync(dbPath)) {
    throw new Error(`zotero.sqlite not found at ${dbPath}`);
  }
  return new Database(dbPath, { readonly: true, fileMustExist: true });
}

function openIndexDb() {
  const dbPath = path.join(app.getPath("userData"), INDEX_DB_FILE);
  const db = new Database(dbPath);

  db.exec(`
    CREATE TABLE IF NOT EXISTS items (
      item_id INTEGER PRIMARY KEY,
      item_key TEXT,
      title TEXT,
      attachment_item_id INTEGER,
      attachment_key TEXT,
      attachment_path TEXT,
      file_path TEXT,
      updated_at INTEGER
    );

    CREATE TABLE IF NOT EXISTS chunks (
      chunk_id INTEGER PRIMARY KEY AUTOINCREMENT,
      item_id INTEGER,
      attachment_item_id INTEGER,
      chunk_index INTEGER,
      content TEXT,
      embedding_json TEXT,
      token_est INTEGER
    );

    CREATE INDEX IF NOT EXISTS idx_chunks_item_id ON chunks(item_id);
  `);

  return db;
}

function estimateTokenCount(text) {
  return Math.ceil(text.length / 4);
}

function chunkText(text, chunkSize, overlap) {
  const chunks = [];
  let start = 0;
  const length = text.length;

  while (start < length) {
    const end = Math.min(start + chunkSize, length);
    const chunk = text.slice(start, end).trim();
    if (chunk.length > 0) {
      chunks.push(chunk);
    }
    if (end === length) break;
    start = end - overlap;
  }

  return chunks;
}

function resolveAttachmentPath(zoteroDataDir, attachmentKey, attachmentPath) {
  if (!attachmentPath) return null;

  if (attachmentPath.startsWith("storage:")) {
    const fileName = attachmentPath.replace("storage:", "");
    return path.join(zoteroDataDir, "storage", attachmentKey, fileName);
  }

  if (path.isAbsolute(attachmentPath)) {
    return attachmentPath;
  }

  return null;
}

function getFieldTable(db) {
  const table = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
    .all()
    .map((row) => row.name);

  if (table.includes("itemDataFields")) return "itemDataFields";
  if (table.includes("fields")) return "fields";
  throw new Error("Could not determine Zotero schema (field table missing).");
}

function getTitleRows(db) {
  const fieldTable = getFieldTable(db);
  const query = db.prepare(`
    SELECT d.itemID AS itemId, v.value AS title
    FROM itemData d
    JOIN ${fieldTable} f ON f.fieldID = d.fieldID
    JOIN itemDataValues v ON v.valueID = d.valueID
    WHERE f.fieldName = 'title'
  `);

  return query.all();
}

function getAttachmentRows(db) {
  const useDeletedItems = hasTable(db, "deletedItems");
  const deletedJoin = useDeletedItems
    ? "LEFT JOIN deletedItems di ON di.itemID = a.itemID"
    : "";
  const deletedWhere = useDeletedItems ? "WHERE di.itemID IS NULL" : "";

  const query = db.prepare(`
    SELECT
      ia.parentItemID AS itemId,
      ia.path AS attachmentPath,
      ia.contentType AS contentType,
      ia.linkMode AS linkMode,
      a.itemID AS attachmentItemId,
      a.key AS attachmentKey
    FROM itemAttachments ia
    JOIN items a ON a.itemID = ia.itemID
    ${deletedJoin}
    ${deletedWhere}
      ${deletedWhere ? "AND" : "WHERE"} ia.linkMode = 0
  `);

  return query.all();
}

function getCollectionRows(db) {
  const query = db.prepare(`
    SELECT
      collectionID AS collectionId,
      parentCollectionID AS parentCollectionId,
      collectionName AS name
    FROM collections
  `);

  return query.all();
}

function getCollectionItemRows(db) {
  const query = db.prepare(`
    SELECT
      collectionID AS collectionId,
      itemID AS itemId
    FROM collectionItems
  `);

  return query.all();
}

function hasTable(db, tableName) {
  const row = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(tableName);
  return !!row;
}

function getCreatorRows(db) {
  const query = db.prepare(`
    SELECT
      creatorID AS creatorId,
      firstName,
      lastName,
      fieldMode
    FROM creators
  `);

  return query.all();
}

function getItemCreatorRows(db) {
  const query = db.prepare(`
    SELECT
      itemID AS itemId,
      creatorID AS creatorId
    FROM itemCreators
  `);

  return query.all();
}

function buildCreatorName(creator) {
  if (creator.fieldMode === 1 && creator.lastName) {
    return creator.lastName.trim();
  }

  const parts = [];
  if (creator.firstName) parts.push(creator.firstName.trim());
  if (creator.lastName) parts.push(creator.lastName.trim());
  return parts.join(" ").trim();
}

function getZoteroItems(db, config) {
  const useDeletedItems = hasTable(db, "deletedItems");
  const deletedJoin = useDeletedItems
    ? "LEFT JOIN deletedItems di ON di.itemID = i.itemID"
    : "";
  const deletedWhere = useDeletedItems ? "WHERE di.itemID IS NULL" : "";

  const itemRows = db
    .prepare(`
      SELECT i.itemID AS itemId, i.key AS itemKey
      FROM items i
      ${deletedJoin}
      ${deletedWhere}
    `)
    .all();

  const titles = getTitleRows(db);
  const attachments = getAttachmentRows(db);
  const collectionItems = getCollectionItemRows(db);
  const creators = getCreatorRows(db);
  const itemCreators = getItemCreatorRows(db);

  const titleMap = new Map(titles.map((row) => [row.itemId, row.title]));
  const attachmentMap = new Map();
  const collectionMap = new Map();
  const creatorMap = new Map();
  const itemCreatorMap = new Map();

  for (const creator of creators) {
    creatorMap.set(creator.creatorId, buildCreatorName(creator));
  }

  for (const attachment of attachments) {
    if (!attachmentMap.has(attachment.itemId)) {
      attachmentMap.set(attachment.itemId, []);
    }
    attachmentMap.get(attachment.itemId).push(attachment);
  }

  for (const row of collectionItems) {
    if (!collectionMap.has(row.itemId)) {
      collectionMap.set(row.itemId, []);
    }
    collectionMap.get(row.itemId).push(row.collectionId);
  }

  for (const row of itemCreators) {
    if (!itemCreatorMap.has(row.itemId)) {
      itemCreatorMap.set(row.itemId, []);
    }
    itemCreatorMap.get(row.itemId).push(row.creatorId);
  }

  return itemRows.map((row) => {
    const itemAttachments = attachmentMap.get(row.itemId) || [];
    const pdfAttachment = itemAttachments.find(
      (attachment) => attachment.contentType === "application/pdf",
    );
    const filePath = pdfAttachment
      ? resolveAttachmentPath(
          config.zoteroDataDir,
          pdfAttachment.attachmentKey,
          pdfAttachment.attachmentPath,
        )
      : null;
    const collectionIds = collectionMap.get(row.itemId) || [];
    const creatorIds = itemCreatorMap.get(row.itemId) || [];
    const authorNames = creatorIds
      .map((creatorId) => creatorMap.get(creatorId))
      .filter(Boolean);

    return {
      itemId: row.itemId,
      itemKey: row.itemKey,
      title: titleMap.get(row.itemId) || "",
      attachments: itemAttachments,
      pdfAttachment,
      filePath,
      collectionIds,
      authors: Array.from(new Set(authorNames)),
    };
  });
}

function getPdfAttachmentForItem(db, itemId) {
  const useDeletedItems = hasTable(db, "deletedItems");
  const deletedJoin = useDeletedItems
    ? "LEFT JOIN deletedItems di ON di.itemID = a.itemID"
    : "";
  const deletedWhere = useDeletedItems ? "AND di.itemID IS NULL" : "";

  const query = db.prepare(`
    SELECT
      ia.path AS attachmentPath,
      ia.contentType AS contentType,
      ia.linkMode AS linkMode,
      a.itemID AS attachmentItemId,
      a.key AS attachmentKey
    FROM itemAttachments ia
    JOIN items a ON a.itemID = ia.itemID
    ${deletedJoin}
    WHERE ia.parentItemID = ?
      AND ia.contentType = 'application/pdf'
      AND ia.linkMode = 0
      ${deletedWhere}
    LIMIT 1
  `);

  return query.get(itemId);
}

function getPdfFilePathForItem(itemId, config) {
  const zoteroDb = openZoteroDb(config);
  const attachment = getPdfAttachmentForItem(zoteroDb, itemId);
  zoteroDb.close();

  if (!attachment) return null;
  return resolveAttachmentPath(
    config.zoteroDataDir,
    attachment.attachmentKey,
    attachment.attachmentPath,
  );
}

async function extractPdfText(filePath) {
  const dataBuffer = fs.readFileSync(filePath);
  const data = await pdfParse(dataBuffer);
  return data.text || "";
}

function ensureBudget(config, estimatedTokens) {
  if (config.tokenUsage + estimatedTokens > config.tokenBudget) {
    throw new Error(
      `Token budget exceeded (${config.tokenUsage}/${config.tokenBudget}).`,
    );
  }
}

function updateTokenUsage(config, usedTokens, costPer1k) {
  if (!Number.isFinite(usedTokens)) return;
  config.tokenUsage += usedTokens;
  if (Number.isFinite(costPer1k) && costPer1k > 0) {
    config.costUsageUsd += (usedTokens / 1000) * costPer1k;
  }
  saveConfig(config);
}

function createApiAbortController() {
  if (apiAbortController) {
    apiAbortController.abort();
  }
  apiAbortController = new AbortController();
  return apiAbortController.signal;
}

function clearApiAbortController() {
  apiAbortController = null;
}

function createIndexAbortController() {
  if (indexAbortController) {
    indexAbortController.abort();
  }
  indexAbortController = new AbortController();
  return indexAbortController.signal;
}

function clearIndexAbortController() {
  indexAbortController = null;
}

function ensureIndexNotCancelled() {
  if (indexState.cancelled) {
    throw new Error("Indexing cancelled.");
  }
}

async function fetchGeminiModels(config) {
  const apiKey = config.geminiApiKey || process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error("Gemini API key not configured.");
  }

  const response = await fetch(`${GEMINI_MODELS_URL}?key=${apiKey}`, {
    method: "GET",
    headers: { "Content-Type": "application/json" },
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`Gemini API error: ${errorText}`);
  }

  const data = await response.json();
  const models = (data?.models || [])
    .map((model) => {
      const id = model.name.replace("models/", "");
      const methods = model.supportedGenerationMethods || [];
      return {
        id,
        name: model.displayName || id,
        inputTokenLimit: model.inputTokenLimit || null,
        outputTokenLimit: model.outputTokenLimit || null,
        supportsGenerate: methods.includes("generateContent"),
        supportsEmbed: methods.includes("embedContent"),
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name));

  return models;
}
async function callGeminiGenerate(config, prompt, content, signal) {
  const apiKey = config.geminiApiKey || process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error("Gemini API key not configured.");
  }

  const combinedText = content ? `${prompt}\n\n---\n\n${content}` : prompt;
  const estimate = estimateTokenCount(combinedText);
  ensureBudget(config, estimate);

  const url = `https://generativelanguage.googleapis.com/v1beta/models/${config.modelId}:generateContent?key=${apiKey}`;
  const requestBody = {
    contents: [
      {
        parts: [{ text: combinedText }],
      },
    ],
    generationConfig: {
      temperature: 0.2,
      topK: 40,
      topP: 0.95,
      maxOutputTokens: 2048,
    },
  };

  let response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(requestBody),
      signal,
    });
  } catch (error) {
    if (error.name === "AbortError") {
      throw new Error("Request cancelled.");
    }
    throw error;
  }

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`Gemini API error: ${errorText}`);
  }

  const data = await response.json();
  const text =
    data?.candidates?.[0]?.content?.parts?.map((p) => p.text).join("") || "";

  const totalTokens = data?.usageMetadata?.totalTokenCount;
  if (totalTokens) {
    updateTokenUsage(config, totalTokens, config.costPer1kGenerateUsd);
  }

  return text.trim();
}

async function callGeminiEmbed(config, text, taskType, signal) {
  const apiKey = config.geminiApiKey || process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error("Gemini API key not configured.");
  }

  const estimate = estimateTokenCount(text);
  ensureBudget(config, estimate);

  const url = `https://generativelanguage.googleapis.com/v1beta/models/${config.embeddingModelId}:embedContent?key=${apiKey}`;
  const requestBody = {
    content: { parts: [{ text }] },
    taskType,
  };

  let response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(requestBody),
      signal,
    });
  } catch (error) {
    if (error.name === "AbortError") {
      throw new Error("Request cancelled.");
    }
    throw error;
  }

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`Gemini embedding error: ${errorText}`);
  }

  const data = await response.json();
  const embedding = data?.embedding?.values || [];
  if (!Array.isArray(embedding) || embedding.length === 0) {
    throw new Error("Empty embedding response.");
  }

  const tokenCount = data?.embedding?.tokenCount;
  if (tokenCount) {
    updateTokenUsage(config, tokenCount, config.costPer1kEmbedUsd);
  }

  return embedding;
}

function cosineSimilarity(a, b) {
  if (a.length !== b.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i += 1) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  if (normA === 0 || normB === 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

function pickTopChunks(chunks, queryEmbedding, maxChunks, maxTokens) {
  const scored = chunks
    .map((chunk) => ({
      ...chunk,
      score: cosineSimilarity(queryEmbedding, chunk.embedding),
    }))
    .sort((a, b) => b.score - a.score);

  const selected = [];
  let tokenTotal = 0;
  for (const chunk of scored) {
    if (selected.length >= maxChunks) break;
    if (tokenTotal + chunk.tokenEst > maxTokens) break;
    selected.push(chunk);
    tokenTotal += chunk.tokenEst;
  }

  return selected;
}

function buildContextFromChunks(chunks) {
  return chunks
    .map(
      (chunk, index) =>
        `Chunk ${index + 1} (score ${chunk.score.toFixed(3)}):\n${chunk.content}`,
    )
    .join("\n\n---\n\n");
}

function ensureIndexForItem(db, itemId) {
  const row = db
    .prepare("SELECT COUNT(*) as count FROM chunks WHERE item_id = ?")
    .get(itemId);
  return row.count > 0;
}

async function summarizeItem(config, indexDb, itemId, title, content, signal) {
  const fullTokenCount = estimateTokenCount(content);
  if (fullTokenCount <= config.maxContextTokens) {
    const prompt = `Summarize the article titled "${title}". Provide a concise summary and 5 key takeaways.`;
    return callGeminiGenerate(config, prompt, content, signal);
  }

  const queryText = `Summary of ${title}`;
  const queryEmbedding = await callGeminiEmbed(
    config,
    queryText,
    "RETRIEVAL_QUERY",
    signal,
  );

  const chunkRows = indexDb
    .prepare("SELECT content, embedding_json, token_est FROM chunks WHERE item_id = ?")
    .all(itemId)
    .map((row) => ({
      content: row.content,
      embedding: JSON.parse(row.embedding_json),
      tokenEst: row.token_est,
    }));

  const chunks = pickTopChunks(
    chunkRows,
    queryEmbedding,
    10,
    Math.floor(config.maxContextTokens * 0.7),
  );

  const context = buildContextFromChunks(chunks);
  const prompt = `Summarize the article titled "${title}" using the provided excerpts. Provide a concise summary and 5 key takeaways.`;
  return callGeminiGenerate(config, prompt, context, signal);
}

async function answerQuestion(config, indexDb, itemId, title, question, content, signal) {
  const fullTokenCount = estimateTokenCount(content);
  if (fullTokenCount <= config.maxContextTokens) {
    const prompt = `Answer the question based on the article titled "${title}".\n\nQuestion: ${question}`;
    return callGeminiGenerate(config, prompt, content, signal);
  }

  const queryEmbedding = await callGeminiEmbed(
    config,
    question,
    "RETRIEVAL_QUERY",
    signal,
  );

  const chunkRows = indexDb
    .prepare("SELECT content, embedding_json, token_est FROM chunks WHERE item_id = ?")
    .all(itemId)
    .map((row) => ({
      content: row.content,
      embedding: JSON.parse(row.embedding_json),
      tokenEst: row.token_est,
    }));

  const chunks = pickTopChunks(
    chunkRows,
    queryEmbedding,
    12,
    Math.floor(config.maxContextTokens * 0.7),
  );

  const context = buildContextFromChunks(chunks);
  const prompt = `Answer the question based on the excerpts from the article titled "${title}".\n\nQuestion: ${question}`;
  return callGeminiGenerate(config, prompt, context, signal);
}

async function compareItems(config, indexDb, left, right, leftContent, rightContent, signal) {
  const combinedTokens = estimateTokenCount(leftContent + rightContent);
  if (combinedTokens <= config.maxContextTokens) {
    const prompt = `Compare and contrast the two articles. Focus on key claims, methods, and differences.\n\nArticle A: ${left.title}\nArticle B: ${right.title}`;
    const combined = `Article A:\n${leftContent}\n\n---\n\nArticle B:\n${rightContent}`;
    return callGeminiGenerate(config, prompt, combined, signal);
  }

  const queryText = `Compare ${left.title} and ${right.title}`;
  const queryEmbedding = await callGeminiEmbed(
    config,
    queryText,
    "RETRIEVAL_QUERY",
    signal,
  );

  const leftChunks = indexDb
    .prepare("SELECT content, embedding_json, token_est FROM chunks WHERE item_id = ?")
    .all(left.itemId)
    .map((row) => ({
      content: row.content,
      embedding: JSON.parse(row.embedding_json),
      tokenEst: row.token_est,
    }));

  const rightChunks = indexDb
    .prepare("SELECT content, embedding_json, token_est FROM chunks WHERE item_id = ?")
    .all(right.itemId)
    .map((row) => ({
      content: row.content,
      embedding: JSON.parse(row.embedding_json),
      tokenEst: row.token_est,
    }));

  const leftSelected = pickTopChunks(
    leftChunks,
    queryEmbedding,
    6,
    Math.floor(config.maxContextTokens * 0.35),
  );
  const rightSelected = pickTopChunks(
    rightChunks,
    queryEmbedding,
    6,
    Math.floor(config.maxContextTokens * 0.35),
  );

  const prompt = `Compare and contrast the two articles using the provided excerpts. Focus on key claims, methods, and differences.`;
  const context = `Article A: ${left.title}\n\n${buildContextFromChunks(leftSelected)}\n\n---\n\nArticle B: ${right.title}\n\n${buildContextFromChunks(rightSelected)}`;

  return callGeminiGenerate(config, prompt, context, signal);
}

app.whenReady().then(() => {
  let config = loadConfig();
  let indexDb = openIndexDb();

  createWindow();

  ipcMain.handle("config:get", async () => {
    const safeConfig = { ...config, geminiApiKey: "" };
    safeConfig.hasApiKey = !!(config.geminiApiKey || process.env.GEMINI_API_KEY);
    return safeConfig;
  });

  ipcMain.handle("config:set", async (_, updates) => {
    const nextConfig = { ...config, ...updates };
    if ("geminiApiKey" in updates && !updates.geminiApiKey) {
      nextConfig.geminiApiKey = config.geminiApiKey;
    }
    if (nextConfig.geminiApiKey && !nextConfig.storeApiKey) {
      nextConfig.storeApiKey = true;
    }
    config = nextConfig;
    saveConfig(config);
    return { ok: true };
  });

  ipcMain.handle("config:selectZoteroDir", async () => {
    const result = await dialog.showOpenDialog({
      properties: ["openDirectory"],
    });
    if (result.canceled || result.filePaths.length === 0) {
      return { canceled: true };
    }
    const selected = result.filePaths[0];
    config = { ...config, zoteroDataDir: selected };
    saveConfig(config);
    return { canceled: false, zoteroDataDir: selected };
  });

  ipcMain.handle("zotero:listItems", async (_, filters) => {
    const zoteroDb = openZoteroDb(config);
    const rows = getZoteroItems(zoteroDb, config);
    const collections = getCollectionRows(zoteroDb);
    zoteroDb.close();

    let filteredRows = rows.filter((row) => row.pdfAttachment);
    if (filters?.collectionId) {
      const collectionId = Number(filters.collectionId);
      filteredRows = filteredRows.filter((row) =>
        row.collectionIds.includes(collectionId),
      );
    }
    if (filters?.authorName) {
      const authorLower = String(filters.authorName).toLowerCase();
      filteredRows = filteredRows.filter((row) =>
        row.authors.some((author) => author.toLowerCase() === authorLower),
      );
    }

    const collectionMap = new Map(
      collections.map((collection) => [collection.collectionId, collection.name]),
    );

    return filteredRows.map((row) => ({
      itemId: row.itemId,
      itemKey: row.itemKey,
      title: row.title || "Untitled",
      attachmentCount: row.attachments.length,
      hasPdf: !!row.pdfAttachment,
      authors: row.authors,
      collections: row.collectionIds.map(
        (collectionId) => collectionMap.get(collectionId) || "Unknown",
      ),
    }));
  });

  ipcMain.handle("zotero:listCollections", async () => {
    const zoteroDb = openZoteroDb(config);
    const rows = getZoteroItems(zoteroDb, config).filter(
      (row) => row.pdfAttachment,
    );
    const collections = getCollectionRows(zoteroDb);
    zoteroDb.close();

    const collectionSet = new Set();
    rows.forEach((row) => {
      row.collectionIds.forEach((collectionId) => {
        collectionSet.add(collectionId);
      });
    });

    return collections.filter((collection) =>
      collectionSet.has(collection.collectionId),
    );
  });

  ipcMain.handle("zotero:listAuthors", async () => {
    const zoteroDb = openZoteroDb(config);
    const rows = getZoteroItems(zoteroDb, config).filter(
      (row) => row.pdfAttachment,
    );
    zoteroDb.close();

    const names = new Set();
    rows.forEach((row) => {
      row.authors.forEach((author) => names.add(author));
    });
    return Array.from(names).sort();
  });

  ipcMain.handle("gemini:listModels", async () => {
    return fetchGeminiModels(config);
  });

  ipcMain.handle("gemini:testKey", async () => {
    await fetchGeminiModels(config);
    return { ok: true };
  });

  ipcMain.handle("index:build", async (event, { itemIds, collectionId }) => {
    if (indexState.running) {
      throw new Error("Indexing already in progress.");
    }
    indexState.running = true;
    indexState.cancelled = false;
    const indexSignal = createIndexAbortController();
    const zoteroDb = openZoteroDb(config);
    const rows = getZoteroItems(zoteroDb, config);
    zoteroDb.close();

    let items = rows;
    if (itemIds && itemIds.length > 0) {
      items = items.filter((row) => itemIds.includes(row.itemId));
    }
    if (collectionId) {
      const collectionNum = Number(collectionId);
      items = items.filter((row) => row.collectionIds.includes(collectionNum));
    }

    const insertItem = indexDb.prepare(`
      INSERT OR REPLACE INTO items
      (item_id, item_key, title, attachment_item_id, attachment_key, attachment_path, file_path, updated_at)
      VALUES (@itemId, @itemKey, @title, @attachmentItemId, @attachmentKey, @attachmentPath, @filePath, @updatedAt)
    `);

    const insertChunk = indexDb.prepare(`
      INSERT INTO chunks (item_id, attachment_item_id, chunk_index, content, embedding_json, token_est)
      VALUES (?, ?, ?, ?, ?, ?)
    `);

    const deleteChunks = indexDb.prepare(
      "DELETE FROM chunks WHERE item_id = ?",
    );

    const results = [];
    const totals = {
      totalItems: items.length,
      processedItems: 0,
      apiChunksSent: 0,
      indexedItems: 0,
      skippedNoPdf: 0,
      skippedMissing: 0,
    };

    try {
      for (const row of items) {
        ensureIndexNotCancelled();
        if (!row.pdfAttachment) {
          results.push({
            itemId: row.itemId,
            title: row.title,
            status: "no-pdf",
          });
          totals.processedItems += 1;
          totals.skippedNoPdf += 1;
          event.sender.send("index:progress", { ...totals });
          continue;
        }

        const filePath = row.filePath;

        if (!filePath || !fs.existsSync(filePath)) {
          results.push({
            itemId: row.itemId,
            title: row.title,
            status: "missing",
          });
          totals.processedItems += 1;
          totals.skippedMissing += 1;
          event.sender.send("index:progress", { ...totals });
          continue;
        }

        ensureIndexNotCancelled();
        const text = await extractPdfText(filePath);
        const chunks = chunkText(text, config.chunkSize, config.chunkOverlap);

        deleteChunks.run(row.itemId);
        insertItem.run({
          itemId: row.itemId,
          itemKey: row.itemKey,
          title: row.title,
          attachmentItemId: row.pdfAttachment.attachmentItemId,
          attachmentKey: row.pdfAttachment.attachmentKey,
          attachmentPath: row.pdfAttachment.attachmentPath,
          filePath,
          updatedAt: Date.now(),
        });

        for (let i = 0; i < chunks.length; i += 1) {
          ensureIndexNotCancelled();
          const chunk = chunks[i];
          const embedding = await callGeminiEmbed(
            config,
            chunk,
            "RETRIEVAL_DOCUMENT",
            indexSignal,
          );
          totals.apiChunksSent += 1;
          insertChunk.run(
            row.itemId,
            row.attachmentItemId,
            i,
            chunk,
            JSON.stringify(embedding),
            estimateTokenCount(chunk),
          );
          event.sender.send("index:progress", { ...totals });
        }

        results.push({
          itemId: row.itemId,
          title: row.title,
          status: "indexed",
          chunks: chunks.length,
        });
        totals.processedItems += 1;
        totals.indexedItems += 1;
        event.sender.send("index:progress", { ...totals });
      }

      event.sender.send("index:progress", { ...totals, done: true });
      return results;
    } finally {
      indexState.running = false;
      indexState.cancelled = false;
      clearIndexAbortController();
    }
  });

  ipcMain.handle("item:summarize", async (_, { itemId, title }) => {
    const row = indexDb
      .prepare("SELECT file_path FROM items WHERE item_id = ?")
      .get(itemId);
    const filePath = row?.file_path || getPdfFilePathForItem(itemId, config);
    if (!filePath || !fs.existsSync(filePath)) {
      throw new Error("PDF file not found for selected item.");
    }

    const signal = createApiAbortController();
    const content = await extractPdfText(filePath);
    if (estimateTokenCount(content) <= config.maxContextTokens) {
      const prompt = `Summarize the article titled "${title}". Provide a concise summary and 5 key takeaways.`;
      try {
        return callGeminiGenerate(config, prompt, content, signal);
      } finally {
        clearApiAbortController();
      }
    }

    if (!ensureIndexForItem(indexDb, itemId)) {
      throw new Error("Item is not indexed yet for embedding retrieval.");
    }

    try {
      return summarizeItem(config, indexDb, itemId, title, content, signal);
    } finally {
      clearApiAbortController();
    }
  });

  ipcMain.handle("item:ask", async (_, { itemId, title, question }) => {
    const row = indexDb
      .prepare("SELECT file_path FROM items WHERE item_id = ?")
      .get(itemId);
    const filePath = row?.file_path || getPdfFilePathForItem(itemId, config);
    if (!filePath || !fs.existsSync(filePath)) {
      throw new Error("PDF file not found for selected item.");
    }

    const signal = createApiAbortController();
    const content = await extractPdfText(filePath);
    if (estimateTokenCount(content) <= config.maxContextTokens) {
      const prompt = `Answer the question based on the article titled "${title}".\n\nQuestion: ${question}`;
      try {
        return callGeminiGenerate(config, prompt, content, signal);
      } finally {
        clearApiAbortController();
      }
    }

    if (!ensureIndexForItem(indexDb, itemId)) {
      throw new Error("Item is not indexed yet for embedding retrieval.");
    }

    try {
      return answerQuestion(
        config,
        indexDb,
        itemId,
        title,
        question,
        content,
        signal,
      );
    } finally {
      clearApiAbortController();
    }
  });

  ipcMain.handle("item:compare", async (_, { left, right }) => {
    const leftRow = indexDb
      .prepare("SELECT file_path FROM items WHERE item_id = ?")
      .get(left.itemId);
    const rightRow = indexDb
      .prepare("SELECT file_path FROM items WHERE item_id = ?")
      .get(right.itemId);

    const leftFilePath =
      leftRow?.file_path || getPdfFilePathForItem(left.itemId, config);
    const rightFilePath =
      rightRow?.file_path || getPdfFilePathForItem(right.itemId, config);

    if (!leftFilePath || !fs.existsSync(leftFilePath)) {
      throw new Error("Left PDF file not found.");
    }
    if (!rightFilePath || !fs.existsSync(rightFilePath)) {
      throw new Error("Right PDF file not found.");
    }

    const signal = createApiAbortController();
    const leftContent = await extractPdfText(leftFilePath);
    const rightContent = await extractPdfText(rightFilePath);

    const combinedTokens = estimateTokenCount(leftContent + rightContent);
    if (combinedTokens > config.maxContextTokens) {
      if (!ensureIndexForItem(indexDb, left.itemId)) {
        throw new Error("Left item is not indexed yet for embedding retrieval.");
      }
      if (!ensureIndexForItem(indexDb, right.itemId)) {
        throw new Error("Right item is not indexed yet for embedding retrieval.");
      }
    }

    try {
      return compareItems(
        config,
        indexDb,
        left,
        right,
        leftContent,
        rightContent,
        signal,
      );
    } finally {
      clearApiAbortController();
    }
  });

  ipcMain.handle("index:cancel", async () => {
    indexState.cancelled = true;
    if (indexAbortController) {
      indexAbortController.abort();
    }
    return { ok: true };
  });

  ipcMain.handle("api:cancel", async () => {
    if (apiAbortController) {
      apiAbortController.abort();
    }
    return { ok: true };
  });

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") {
    app.quit();
  }
});
