const state = {
  items: [],
  filteredItems: [],
  selectedItem: null,
  compareItemId: null,
  config: null,
};

const elements = {
  apiStatus: document.getElementById("api-status"),
  tokenStatus: document.getElementById("token-status"),
  itemList: document.getElementById("item-list"),
  search: document.getElementById("search"),
  refresh: document.getElementById("refresh-items"),
  indexAll: document.getElementById("index-all"),
  indexSelected: document.getElementById("index-selected"),
  indexCollection: document.getElementById("index-collection"),
  cancelIndex: document.getElementById("cancel-index"),
  indexStats: document.getElementById("index-stats"),
  indexBar: document.getElementById("index-bar"),
  collectionFilter: document.getElementById("collection-filter"),
  authorFilter: document.getElementById("author-filter"),
  selectedTitle: document.getElementById("selected-title"),
  selectionStatus: document.getElementById("selection-status"),
  compareSelect: document.getElementById("compare-select"),
  summarize: document.getElementById("summarize"),
  question: document.getElementById("question"),
  ask: document.getElementById("ask"),
  cancelApi: document.getElementById("cancel-api"),
  compare: document.getElementById("compare"),
  response: document.getElementById("response"),
  copyResponse: document.getElementById("copy-response"),
  zoteroDir: document.getElementById("zotero-dir"),
  chooseZotero: document.getElementById("choose-zotero"),
  modelId: document.getElementById("model-id"),
  embeddingId: document.getElementById("embedding-id"),
  maxContext: document.getElementById("max-context"),
  tokenBudget: document.getElementById("token-budget"),
  costGenerate: document.getElementById("cost-generate"),
  costEmbed: document.getElementById("cost-embed"),
  storeKey: document.getElementById("store-key"),
  apiKey: document.getElementById("api-key"),
  saveConfig: document.getElementById("save-config"),
  refreshModels: document.getElementById("refresh-models"),
  modelsStatus: document.getElementById("models-status"),
  testApi: document.getElementById("test-api"),
  apiStatusSettings: document.getElementById("api-status-settings"),
  costStatus: document.getElementById("cost-status"),
};

function setResponse(text) {
  elements.response.textContent = text || "";
}

function updateIndexProgress(payload) {
  if (!payload) return;
  const {
    totalItems,
    processedItems,
    apiChunksSent,
    indexedItems,
    skippedNoPdf,
    skippedMissing,
  } = payload;

  if (!Number.isFinite(totalItems) || totalItems === 0) {
    elements.indexStats.textContent = "No indexing running.";
    elements.indexBar.style.width = "0%";
    return;
  }

  const percent = Math.min(
    100,
    Math.round((processedItems / totalItems) * 100),
  );
  elements.indexBar.style.width = `${percent}%`;
  elements.indexStats.textContent = `Items: ${processedItems}/${totalItems} | Indexed: ${indexedItems} | Sent to API: ${apiChunksSent} | No PDF: ${skippedNoPdf} | Missing: ${skippedMissing}`;
}

function setStatus(message, isError = false) {
  elements.selectionStatus.textContent = message;
  elements.selectionStatus.style.color = isError ? "#b53b2f" : "#2f4d3a";
}

function setModelsStatus(message, isError = false) {
  elements.modelsStatus.textContent = message;
  elements.modelsStatus.style.color = isError ? "#b53b2f" : "#2f4d3a";
}

function setApiStatus(message, isError = false) {
  elements.apiStatusSettings.textContent = message;
  elements.apiStatusSettings.style.color = isError ? "#b53b2f" : "#2f4d3a";
}

function updateHeaderStatus() {
  const hasKey = state.config?.hasApiKey;
  elements.apiStatus.textContent = `API: ${hasKey ? "ready" : "missing"}`;
  elements.tokenStatus.textContent = `Tokens: ${state.config?.tokenUsage || 0} / ${state.config?.tokenBudget || 0}`;
  const cost = state.config?.costUsageUsd || 0;
  elements.costStatus.textContent = `Cost: $${cost.toFixed(4)}`;
}

function renderItems() {
  elements.itemList.innerHTML = "";

  state.filteredItems.forEach((item) => {
    const div = document.createElement("div");
    div.className = "item";
    if (state.selectedItem?.itemId === item.itemId) {
      div.classList.add("active");
    }
    const title = item.title || "Untitled";
    const suffix = item.hasPdf ? " • PDF" : "";
    div.textContent = `${title}${suffix}`;
    div.title = `${title}${suffix}`;
    div.addEventListener("click", () => {
      state.selectedItem = item;
      renderItems();
      updateSelection();
    });
    elements.itemList.appendChild(div);
  });
}

function updateSelection() {
  if (!state.selectedItem) {
    elements.selectedTitle.textContent = "No item selected";
    setStatus("Waiting for selection");
    return;
  }
  elements.selectedTitle.textContent = state.selectedItem.title || "Untitled";
  if (!state.selectedItem.hasPdf) {
    setStatus("Selected item has no PDF attachment", true);
  } else {
    setStatus("Ready");
  }
}

function populateCompareSelect() {
  elements.compareSelect.innerHTML = "";
  const defaultOption = document.createElement("option");
  defaultOption.value = "";
  defaultOption.textContent = "Select another item";
  elements.compareSelect.appendChild(defaultOption);

  state.items.forEach((item) => {
    const option = document.createElement("option");
    option.value = item.itemId;
    option.textContent = item.title || "Untitled";
    elements.compareSelect.appendChild(option);
  });
}

function filterItems() {
  const query = elements.search.value.toLowerCase();
  state.filteredItems = state.items.filter((item) =>
    (item.title || "").toLowerCase().includes(query),
  );
  renderItems();
}

async function loadCollections() {
  const collections = await window.zoteroReviewer.listCollections();
  elements.collectionFilter.innerHTML = "<option value=\"\">All collections</option>";

  collections.forEach((collection) => {
    const option = document.createElement("option");
    option.value = collection.collectionId;
    option.textContent = collection.name;
    elements.collectionFilter.appendChild(option);
  });
}

async function loadAuthors() {
  const authors = await window.zoteroReviewer.listAuthors();
  elements.authorFilter.innerHTML = "<option value=\"\">All authors</option>";

  authors.forEach((author) => {
    const option = document.createElement("option");
    option.value = author;
    option.textContent = author;
    elements.authorFilter.appendChild(option);
  });
}

async function loadConfig() {
  state.config = await window.zoteroReviewer.getConfig();
  elements.zoteroDir.value = state.config.zoteroDataDir;
  elements.maxContext.value = state.config.maxContextTokens;
  elements.tokenBudget.value = state.config.tokenBudget;
  elements.costGenerate.value = state.config.costPer1kGenerateUsd;
  elements.costEmbed.value = state.config.costPer1kEmbedUsd;
  elements.storeKey.checked = !!state.config.storeApiKey;
  setApiStatus(state.config.hasApiKey ? "Key configured" : "Missing key", !state.config.hasApiKey);
  updateHeaderStatus();
}

function populateModelSelect(selectEl, models, selectedId) {
  selectEl.innerHTML = "";
  models.forEach((model) => {
    const option = document.createElement("option");
    option.value = model.id;
    option.textContent = model.name;
    if (model.id === selectedId) {
      option.selected = true;
    }
    selectEl.appendChild(option);
  });
}

async function loadGeminiModels() {
  try {
    setModelsStatus("Loading...");
    const models = await window.zoteroReviewer.listGeminiModels();
    const generationModels = models.filter((model) => model.supportsGenerate);
    const embeddingModels = models.filter((model) => model.supportsEmbed);

    if (!generationModels.find((model) => model.id === state.config.modelId)) {
      state.config.modelId = generationModels[0]?.id || state.config.modelId;
    }
    if (
      !embeddingModels.find(
        (model) => model.id === state.config.embeddingModelId,
      )
    ) {
      state.config.embeddingModelId =
        embeddingModels[0]?.id || state.config.embeddingModelId;
    }

    populateModelSelect(elements.modelId, generationModels, state.config.modelId);
    populateModelSelect(
      elements.embeddingId,
      embeddingModels,
      state.config.embeddingModelId,
    );
    setModelsStatus(
      `Loaded ${generationModels.length} generate / ${embeddingModels.length} embed models`,
    );
    setApiStatus("Key valid");
  } catch (error) {
    setModelsStatus(error.message || "Failed to load Gemini models.", true);
    setApiStatus("Key invalid or missing", true);
  }
}

async function refreshConfig() {
  state.config = await window.zoteroReviewer.getConfig();
  updateHeaderStatus();
}

async function loadItems() {
  setStatus("Loading items...");
  const collectionId = elements.collectionFilter?.value || "";
  const authorName = elements.authorFilter?.value || "";
  const items = await window.zoteroReviewer.listItemsFiltered({
    collectionId,
    authorName,
  });
  state.items = items;
  state.filteredItems = items;
  renderItems();
  populateCompareSelect();
  setStatus(`Loaded ${items.length} items`);
}

async function buildIndex(itemIds, collectionId) {
  if (!state.config?.hasApiKey) {
    setResponse("Gemini API key is not configured. Save a key in Settings first.");
    return;
  }
  setResponse("Indexing in progress...\nThis can take a while for large libraries.");
  try {
    const results = await window.zoteroReviewer.buildIndex(
      itemIds,
      collectionId,
    );
    const summary = results
      .map((result) => `${result.title}: ${result.status}`)
      .join("\n");
    setResponse(summary || "Indexing complete.");
    await refreshConfig();
  } catch (error) {
    setResponse(error.message || "Indexing failed.");
  }
}

async function summarizeSelected() {
  if (!state.selectedItem) {
    setResponse("Select an item first.");
    return;
  }
  if (!state.config?.hasApiKey) {
    setResponse("Gemini API key is not configured. Save a key in Settings first.");
    return;
  }
  setResponse("Summarizing...");
  try {
    const response = await window.zoteroReviewer.summarizeItem(
      state.selectedItem.itemId,
      state.selectedItem.title,
    );
    setResponse(response);
    await refreshConfig();
  } catch (error) {
    setResponse(error.message || "Summarization failed.");
  }
}

async function askQuestion() {
  if (!state.selectedItem) {
    setResponse("Select an item first.");
    return;
  }
  if (!state.config?.hasApiKey) {
    setResponse("Gemini API key is not configured. Save a key in Settings first.");
    return;
  }
  const question = elements.question.value.trim();
  if (!question) {
    setResponse("Enter a question first.");
    return;
  }
  setResponse("Thinking...");
  try {
    const response = await window.zoteroReviewer.askQuestion(
      state.selectedItem.itemId,
      state.selectedItem.title,
      question,
    );
    setResponse(response);
    await refreshConfig();
  } catch (error) {
    setResponse(error.message || "Question failed.");
  }
}

async function compareItems() {
  if (!state.selectedItem) {
    setResponse("Select a primary item first.");
    return;
  }
  if (!state.config?.hasApiKey) {
    setResponse("Gemini API key is not configured. Save a key in Settings first.");
    return;
  }
  const compareId = Number(elements.compareSelect.value);
  if (!compareId) {
    setResponse("Select a comparison item.");
    return;
  }
  const compareItem = state.items.find((item) => item.itemId === compareId);
  if (!compareItem) {
    setResponse("Comparison item not found.");
    return;
  }

  setResponse("Comparing...");
  try {
    const response = await window.zoteroReviewer.compareItems(
      {
        itemId: state.selectedItem.itemId,
        title: state.selectedItem.title,
      },
      { itemId: compareItem.itemId, title: compareItem.title },
    );
    setResponse(response);
    await refreshConfig();
  } catch (error) {
    setResponse(error.message || "Comparison failed.");
  }
}

async function saveConfig() {
  const updates = {
    zoteroDataDir: elements.zoteroDir.value,
    modelId: elements.modelId.value,
    embeddingModelId: elements.embeddingId.value,
    maxContextTokens: Number(elements.maxContext.value),
    tokenBudget: Number(elements.tokenBudget.value),
    costPer1kGenerateUsd: Number(elements.costGenerate.value),
    costPer1kEmbedUsd: Number(elements.costEmbed.value),
    storeApiKey: elements.storeKey.checked,
  };
  const apiKey = elements.apiKey.value.trim();
  if (apiKey.length > 0) {
    updates.geminiApiKey = apiKey;
  }
  await window.zoteroReviewer.setConfig(updates);
  state.config = await window.zoteroReviewer.getConfig();
  elements.apiKey.value = "";
  setApiStatus(state.config.hasApiKey ? "Key configured" : "Missing key", !state.config.hasApiKey);
  updateHeaderStatus();
  setResponse("Settings saved.");
}

elements.search.addEventListener("input", filterItems);
elements.collectionFilter.addEventListener("change", loadItems);
elements.authorFilter.addEventListener("change", loadItems);

elements.refresh.addEventListener("click", loadItems);

elements.indexAll.addEventListener("click", () => buildIndex());

elements.indexSelected.addEventListener("click", () => {
  if (!state.selectedItem) {
    setResponse("Select an item to index.");
    return;
  }
  buildIndex([state.selectedItem.itemId]);
});

elements.indexCollection.addEventListener("click", () => {
  const collectionId = elements.collectionFilter.value;
  if (!collectionId) {
    setResponse("Choose a collection filter first.");
    return;
  }
  buildIndex(null, collectionId);
});

elements.summarize.addEventListener("click", summarizeSelected);

elements.ask.addEventListener("click", askQuestion);

elements.compare.addEventListener("click", compareItems);

elements.cancelIndex.addEventListener("click", async () => {
  await window.zoteroReviewer.cancelIndex();
  setResponse("Indexing cancelled.");
});

elements.cancelApi.addEventListener("click", async () => {
  await window.zoteroReviewer.cancelApi();
  setResponse("Request cancelled.");
});

elements.chooseZotero.addEventListener("click", async () => {
  const result = await window.zoteroReviewer.selectZoteroDir();
  if (!result.canceled) {
    elements.zoteroDir.value = result.zoteroDataDir;
  }
});

elements.saveConfig.addEventListener("click", saveConfig);
elements.refreshModels.addEventListener("click", loadGeminiModels);
elements.testApi.addEventListener("click", async () => {
  try {
    setApiStatus("Testing...");
    await window.zoteroReviewer.testGeminiKey();
    setApiStatus("Key valid");
  } catch (error) {
    setApiStatus(error.message || "Key invalid", true);
  }
});

elements.copyResponse.addEventListener("click", async () => {
  const text = elements.response.textContent;
  if (text) {
    await navigator.clipboard.writeText(text);
    setStatus("Response copied to clipboard.");
  }
});

document.addEventListener("DOMContentLoaded", async () => {
  await loadConfig();
  await loadGeminiModels();
  await loadCollections();
  await loadAuthors();
  await loadItems();
  updateSelection();
});

window.zoteroReviewer.onIndexProgress((_, payload) => {
  updateIndexProgress(payload);
});
