// Small client for the assistant: POST /ask for answers, and the MCP endpoint for search/browse.
// Everything coming back from the server is rendered with textContent, never as HTML.

const $ = (id) => document.getElementById(id);

const EXAMPLES = [
  "How many days of annual leave do employees get?",
  "What are the office hours?",
  "How much is the home office stipend?",
  "What is the salary range for Band C?",
  "What is the dress code?",
];

let apiKey = ""; // kept in memory only
let rpcId = 0;

// ---------------------------------------------------------------- helpers
function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === "class") node.className = v;
    else if (k === "text") node.textContent = v;
    else if (k.startsWith("on")) node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, v);
  }
  for (const c of children) if (c) node.append(c);
  return node;
}

function setStatus(message, kind) {
  const box = $("status");
  box.replaceChildren();
  if (message) box.append(el("span", { class: `pill ${kind}`, text: message }));
}

function busy(button, on, label) {
  button.disabled = on;
  button.replaceChildren();
  if (on) button.append(el("span", { class: "spinner", "aria-hidden": "true" }));
  button.append(label);
}

class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function errorMessage(status, fallback) {
  if (status === 401) return "That key wasn't accepted.";
  if (status === 429) return "Too many requests - wait a moment and try again.";
  if (status === 503) return "The language model isn't available right now. Search still works.";
  if (status === 422) return "Please check the question (1-1000 characters).";
  return fallback || `Request failed (${status}).`;
}

async function ask(question) {
  const r = await fetch("/ask", {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": apiKey },
    body: JSON.stringify({ question }),
  });
  const body = await r.json().catch(() => ({}));
  if (!r.ok) throw new ApiError(r.status, errorMessage(r.status));
  return body;
}

async function callTool(name, args = {}) {
  const r = await fetch("/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "x-api-key": apiKey },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method: "tools/call", params: { name, arguments: args } }),
  });
  const body = await r.json().catch(() => ({}));
  if (!r.ok) throw new ApiError(r.status, errorMessage(r.status));
  if (body.error || body.result?.isError) throw new ApiError(400, "The search request was rejected.");
  return body.result.structuredContent ?? JSON.parse(body.result.content[0].text);
}

// ---------------------------------------------------------------- connect
function setConnected(on) {
  $("ask-btn").disabled = !on;
  $("search-btn").disabled = !on;
  $("api-key").disabled = on;
  $("connect-btn").hidden = on;
  $("disconnect-btn").hidden = !on;
}

function renderSources(docs) {
  const list = $("sources");
  list.replaceChildren();
  $("sources-empty").hidden = docs.length > 0;
  for (const d of docs) {
    list.append(el("li", {},
      el("div", { class: "doc-title", text: d.title }),
      el("div", { class: "doc-meta", text: `v${d.version} · ${d.date} · ${d.sections.length} sections` })));
  }
}

$("key-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const candidate = $("api-key").value.trim();
  if (!candidate) return;
  apiKey = candidate;
  busy($("connect-btn"), true, "Connecting");
  try {
    const { documents } = await callTool("list_sources");
    renderSources(documents);
    setConnected(true);
    setStatus(`Connected - this key can read ${documents.length} documents.`, "ok");
  } catch (err) {
    apiKey = "";
    renderSources([]);
    setStatus(err.message, "err");
  } finally {
    busy($("connect-btn"), false, "Connect");
    $("connect-btn").disabled = false;
  }
});

$("disconnect-btn").addEventListener("click", () => {
  apiKey = "";
  $("api-key").value = "";
  setConnected(false);
  renderSources([]);
  $("answer").hidden = true;
  $("results").replaceChildren();
  $("section-view").hidden = true;
  setStatus("", "");
});

// ---------------------------------------------------------------- tabs
for (const tab of document.querySelectorAll(".tab")) {
  tab.addEventListener("click", () => {
    for (const t of document.querySelectorAll(".tab")) {
      const active = t === tab;
      t.classList.toggle("active", active);
      t.setAttribute("aria-selected", String(active));
      $(`panel-${t.dataset.tab}`).hidden = !active;
    }
  });
}

// ---------------------------------------------------------------- ask
for (const q of EXAMPLES) {
  $("examples").append(el("button", { type: "button", class: "chip", text: q, onclick: () => { $("question").value = q; } }));
}

function citationLabel(c) {
  return `${c.title} (v${c.version}) › ${c.section}`;
}

$("ask-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const question = $("question").value.trim();
  if (!question || !apiKey) return;
  const box = $("answer");
  busy($("ask-btn"), true, "Asking");
  try {
    const res = await ask(question);
    box.className = `result ${res.answered ? "answered" : "refused"}`;
    box.replaceChildren(
      el("div", { class: "label", text: res.answered ? "Answer" : "No answer found" }),
      el("p", { class: "answer-text", text: res.answer }),
    );
    if (res.citations.length) {
      box.append(el("div", { class: "label", text: "Sources" }),
        el("ul", { class: "citations" }, ...res.citations.map((c) => el("li", { text: citationLabel(c) }))));
    }
    box.append(el("div", { class: "meta", text: `request ${res.request_id}` }));
  } catch (err) {
    box.className = "result error";
    box.replaceChildren(el("div", { text: err.message }));
  } finally {
    box.hidden = false;
    busy($("ask-btn"), false, "Ask");
  }
});

// ---------------------------------------------------------------- search
async function openSection(docId, sectionId) {
  const view = $("section-view");
  view.className = "result";
  view.hidden = false;
  view.replaceChildren(el("span", { class: "spinner", "aria-hidden": "true" }), "Loading section");
  try {
    const res = await callTool("get_document_section", { doc_id: docId, section: sectionId });
    if (!res.found) {
      view.replaceChildren(el("div", { text: res.message }));
      return;
    }
    view.replaceChildren(el("div", { class: "label", text: `${res.title} (v${res.version})` }),
      ...res.sections.map((s) => el("div", { class: "section-block" },
        el("h3", { text: s.section_title }),
        el("p", { class: "section-text", text: s.text }))));
    view.scrollIntoView({ behavior: "smooth", block: "nearest" });
  } catch (err) {
    view.className = "result error";
    view.replaceChildren(el("div", { text: err.message }));
  }
}

$("search-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const query = $("query").value.trim();
  if (!query || !apiKey) return;
  const list = $("results");
  $("section-view").hidden = true;
  busy($("search-btn"), true, "Searching");
  try {
    const res = await callTool("search_knowledge", { query, top_k: Number($("top-k").value) });
    list.replaceChildren();
    if (!res.results.length) {
      list.append(el("div", { class: "result refused" }, el("div", { text: res.message })));
      return;
    }
    for (const h of res.results) {
      list.append(el("article", { class: "hit" },
        el("div", { class: "hit-head" },
          el("span", { class: "hit-title", text: `${h.title} (v${h.version})` }),
          el("span", { class: "score", text: `score ${h.score.toFixed(2)}` })),
        el("div", { class: "hit-path", text: h.section_title }),
        el("p", { class: "hit-text", text: h.text }),
        el("div", { class: "hit-actions" },
          el("button", { type: "button", class: "btn btn-small", text: "Open section", onclick: () => openSection(h.doc_id, h.section_id) }))));
    }
  } catch (err) {
    list.replaceChildren(el("div", { class: "result error" }, el("div", { text: err.message })));
  } finally {
    busy($("search-btn"), false, "Search");
  }
});
