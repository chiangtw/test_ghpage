// Results Table Browser (single master: gene_id files + row-array encoding)
let manifest = null;
let columnsSpec = null;
let table = null;
let fuseSym = null;
let symKeys = [];      // union of eGene + eLncRNA gene_symbol keys (UPPER)
let idKeysAll = [];    // union of eGene gene_id + eLncRNA gene_id keys

// last loaded query (used for download filename)
let lastQueryType = null; // 'gene_symbol' | 'gene_id'
let lastQueryKey = null;  // normalized key

// cache fetched eGene gene_id payloads to avoid re-downloading when a query matches many files
const geneCache = new Map();

// suggestions state (for keyboard navigation)
let suggItems = [];
let suggActive = -1;

// table filters (apply to currently loaded gene rows)
let leafFields = []; // [{key,label,type}]
let activeFilters = []; // [{id,field,op,type,v1,v2,label}]
let nextFilterId = 1;

const el = (id) => document.getElementById(id);

function setStatus(msg){ el("status").textContent = msg || ""; }

function sanitizeFilename(s){
  return String(s || "")
    .replace(/[\\/:*?\"<>|]+/g, "_")
    .replace(/\s+/g, "_")
    .replace(/[^\w\-\.]+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_+|_+$/g, "");
}

function currentDownloadBase(){
  if (!lastQueryType || !lastQueryKey) return "results";
  const base = `${lastQueryType}-${lastQueryKey}`;
  return sanitizeFilename(base) || "results";
}

function buildTabulatorColumns(tree){
  // Convert generic {title, children} / {title, key} tree to Tabulator column defs
  return tree.map(node => {
    if (node.children){
      return { title: node.title || " ", columns: buildTabulatorColumns(node.children) };
    }
    // leaf
    const key = node.key;
    const t = columnsSpec.types?.[key] || "string";
    const col = {
      title: node.title,
      field: key,
      headerSort: true,
      hozAlign: (t === "number" ? "right" : "left"),
      // Keep blank cells truly blank in downloads (especially XLSX), instead of exporting the string "null"
      accessorDownload: (value) => (value === null || value === undefined ? "" : value),
    };
    // simple formatting for p-values
    if (key.endsWith("__pv")) {
      col.formatter = (cell) => {
        const v = cell.getValue();
        if (v === null || v === undefined || v === "") return "";
        const num = Number(v);
        if (!Number.isFinite(num)) return String(v);
        // show scientific for small numbers
        return (num !== 0 && Math.abs(num) < 0.0001) ? num.toExponential(2) : num.toString();
      };
    }
    return col;
  });
}

function decodeRows(rows){
  const order = columnsSpec.order;
  return rows.map(arr => {
    const obj = {};
    for (let i=0;i<order.length;i++){
      obj[order[i]] = arr[i];
    }
    return obj;
  });
}

// ---- Filtering UI ----
function flattenLeafFields(tree, path = []){
  const out = [];
  for (const node of (tree || [])){
    if (node.children){
      out.push(...flattenLeafFields(node.children, path.concat(node.title || "")));
    } else {
      const key = node.key;
      const type = columnsSpec.types?.[key] || "string";
      const label = path.concat(node.title || key).filter(Boolean).join(" / ");
      out.push({ key, label, type });
    }
  }
  return out;
}

function opsForType(type){
  if (type === "number"){
    return [
      { value: "eq", text: "=" },
      { value: "gt", text: ">" },
      { value: "gte", text: ">=" },
      { value: "lt", text: "<" },
      { value: "lte", text: "<=" },
      { value: "between", text: "Between" },
      { value: "empty", text: "Is empty" },
    ];
  }
  return [
    { value: "contains", text: "Contains" },
    { value: "eq", text: "Equals" },
    { value: "starts", text: "Starts with" },
    { value: "ends", text: "Ends with" },
    { value: "empty", text: "Is empty" },
  ];
}

function initFilterUI(){
  const fieldSel = el("filterField");
  const opSel = el("filterOp");
  const v1 = el("filterVal1");
  const v2 = el("filterVal2");
  if (!fieldSel || !opSel || !v1 || !v2) return;

  leafFields = flattenLeafFields(columnsSpec.tree);
  // Sort by label for easier find
  leafFields.sort((a,b) => a.label.localeCompare(b.label));

  fieldSel.innerHTML = "";
  for (const f of leafFields){
    const opt = document.createElement("option");
    opt.value = f.key;
    opt.textContent = f.label;
    fieldSel.appendChild(opt);
  }

  const updateOpUI = () => {
    const f = leafFields.find(x => x.key === fieldSel.value) || leafFields[0];
    const type = f?.type || "string";
    const ops = opsForType(type);
    opSel.innerHTML = "";
    for (const op of ops){
      const opt = document.createElement("option");
      opt.value = op.value;
      opt.textContent = op.text;
      opSel.appendChild(opt);
    }
    // set input types
    if (type === "number"){
      v1.type = "number";
      v1.step = "any";
      v2.type = "number";
      v2.step = "any";
      v1.placeholder = "Number";
      v2.placeholder = "to";
    } else {
      v1.type = "text";
      v2.type = "text";
      v1.placeholder = "Value";
      v2.placeholder = "to";
    }
    updateBetweenUI();
  };

  const updateBetweenUI = () => {
    const op = opSel.value;
    const isBetween = (op === "between");
    v2.classList.toggle("hidden", !isBetween);
    v2.value = isBetween ? v2.value : "";
    // if empty operator, no values needed
    const isEmpty = (op === "empty");
    v1.disabled = isEmpty;
    v2.disabled = isEmpty;
    if (isEmpty){
      v1.value = "";
      v2.value = "";
    }
  };

  fieldSel.addEventListener("change", updateOpUI);
  opSel.addEventListener("change", updateBetweenUI);

  el("addFilterBtn")?.addEventListener("click", () => {
    addFilterRule();
  });
  el("clearFiltersBtn")?.addEventListener("click", () => {
    activeFilters = [];
    renderActiveFilters();
    applyActiveFilters();
  });

  // Enter in value box adds filter
  v1.addEventListener("keydown", (e) => {
    if (e.key === "Enter"){
      e.preventDefault();
      addFilterRule();
    }
  });
  v2.addEventListener("keydown", (e) => {
    if (e.key === "Enter"){
      e.preventDefault();
      addFilterRule();
    }
  });

  updateOpUI();
  renderActiveFilters();
}

function addFilterRule(){
  const fieldSel = el("filterField");
  const opSel = el("filterOp");
  const v1El = el("filterVal1");
  const v2El = el("filterVal2");
  if (!fieldSel || !opSel || !v1El || !v2El) return;

  const field = fieldSel.value;
  const meta = leafFields.find(x => x.key === field);
  const type = meta?.type || "string";
  const op = opSel.value;
  const labelField = meta?.label || field;

  let v1 = v1El.value.trim();
  let v2 = v2El.value.trim();

  if (op !== "empty"){
    if (!v1 && op !== "between"){
      setStatus("Please enter a filter value.");
      return;
    }
    if (op === "between" && (!v1 || !v2)){
      setStatus("Please enter both bounds for the range filter.");
      return;
    }
  }

  if (type === "number"){
    if (op !== "empty"){
      const n1 = Number(v1);
      if (!Number.isFinite(n1)){
        setStatus("Numeric fields require a number.");
        return;
      }
      v1 = n1;
      if (op === "between"){
        const n2 = Number(v2);
        if (!Number.isFinite(n2)){
          setStatus("Numeric fields require a number.");
          return;
        }
        v2 = n2;
      } else {
        v2 = null;
      }
    } else {
      v1 = null;
      v2 = null;
    }
  } else {
    // string normalize
    if (op !== "empty"){
      v1 = v1;
      v2 = op === "between" ? v2 : null;
    } else {
      v1 = null;
      v2 = null;
    }
  }

  const opLabel = (opsForType(type).find(x => x.value === op)?.text) || op;
  const label = (op === "empty")
    ? `${labelField} ${opLabel}`
    : (op === "between")
      ? `${labelField} ${opLabel} ${String(v1)} ~ ${String(v2)}`
      : `${labelField} ${opLabel} ${String(v1)}`;

  activeFilters.push({
    id: nextFilterId++,
    field,
    type,
    op,
    v1,
    v2,
    label,
  });

  // clear input for next rule
  v1El.value = "";
  v2El.value = "";
  renderActiveFilters();
  applyActiveFilters();
  setStatus("Filters applied.");
}

function renderActiveFilters(){
  const box = el("activeFilters");
  if (!box) return;
  box.innerHTML = "";
  if (!activeFilters || activeFilters.length === 0){
    const empty = document.createElement("div");
    empty.className = "status";
    empty.textContent = "No active filters.";
    box.appendChild(empty);
    return;
  }
  for (const r of activeFilters){
    const chip = document.createElement("span");
    chip.className = "chip";
    chip.textContent = r.label;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.setAttribute("aria-label", "remove filter");
    btn.textContent = "×";
    btn.addEventListener("click", () => {
      activeFilters = activeFilters.filter(x => x.id !== r.id);
      renderActiveFilters();
      applyActiveFilters();
    });
    chip.appendChild(btn);
    box.appendChild(chip);
  }
}

function checkRule(data, r){
  const raw = data?.[r.field];
  if (r.op === "empty"){
    return raw === null || raw === undefined || raw === "";
  }
  if (r.type === "number"){
    const n = Number(raw);
    if (!Number.isFinite(n)) return false;
    const v1 = Number(r.v1);
    switch (r.op){
      case "eq": return n === v1;
      case "gt": return n > v1;
      case "gte": return n >= v1;
      case "lt": return n < v1;
      case "lte": return n <= v1;
      case "between": {
        const a = Number(r.v1);
        const b = Number(r.v2);
        const lo = Math.min(a,b);
        const hi = Math.max(a,b);
        return n >= lo && n <= hi;
      }
      default: return true;
    }
  }
  // string
  const s = (raw === null || raw === undefined) ? "" : String(raw);
  const q = String(r.v1 ?? "");
  const S = s.toUpperCase();
  const Q = q.toUpperCase();
  switch (r.op){
    case "contains": return S.includes(Q);
    case "eq": return S === Q;
    case "starts": return S.startsWith(Q);
    case "ends": return S.endsWith(Q);
    default: return true;
  }
}

function applyActiveFilters(){
  if (!table) return;
  if (!activeFilters || activeFilters.length === 0){
    table.clearFilter(true);
    return;
  }
  // Use a custom filter fn so we can support mixed operator sets consistently
  table.setFilter((data, params) => {
    const rules = params?.rules || [];
    for (const r of rules){
      if (!checkRule(data, r)) return false;
    }
    return true;
  }, { rules: activeFilters });
}

// ---- Download current table ----
// For CSV/TSV we use a custom formatter so we can keep the multi-row (grouped) headers.
// (Tabulator's built-in CSV downloader does not support grouped column headers.)
function delimitedExportFormatter(list, options, setFileContents){
  const delimiter = (options && typeof options.delimiter === "string") ? options.delimiter : ",";
  const bom = !!options?.bom;
  const mimeType = options?.mimeType || "text/csv";

  const scrub = (v) => {
    if (v === null || v === undefined) return "";
    let s = String(v);
    // User requested no quoting. To keep the file parseable, strip delimiter and line breaks.
    s = s.replace(/\r\n|\r|\n/g, " ");
    if (delimiter === "\t"){
      s = s.replace(/\t/g, " ");
    }
    // replace delimiter occurrences with spaces
    const esc = delimiter.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    s = s.replace(new RegExp(esc, "g"), " ");
    return s;
  };

  const lines = [];
  for (const row of (list || [])){
    // include header rows and data rows; grouped headers will appear as multiple "header" rows
    if (row.type !== "header" && row.type !== "row") continue;
    const cells = (row.columns || []).map(col => {
      if (!col) return ""; // nulls are placeholders for colspan/rowspan alignment
      return scrub(col.value);
    });
    lines.push(cells.join(delimiter));
  }

  const content = (bom ? "\ufeff" : "") + lines.join("\n");
  setFileContents(content, mimeType);
}

function downloadCurrent(){
  if (!table){
    setStatus("The table is not initialized yet.");
    return;
  }
  const btn = el("downloadBtn");
  if (btn && btn.disabled){
    setStatus("Load data before downloading.");
    return;
  }

  const fmt = (el("dlFormat")?.value || "csv").toLowerCase();
  const base = currentDownloadBase();
  const fileMap = { csv: "csv", tsv: "tsv", xlsx: "xlsx", pdf: "pdf" };
  const ext = fileMap[fmt] || "csv";
  const filename = `${base}.${ext}`;

  try {
    if (fmt === "xlsx"){
      table.download("xlsx", filename, { sheetName: "Results" });
    } else if (fmt === "pdf"){
      // open/download the PDF (depends on browser settings)
      table.download("pdf", filename, {
        orientation: "landscape",
        title: base,
        // Make the page wider to reduce cramped columns.
        // Tabulator passes this object into the jsPDF constructor.
        jsPDF: {
          unit: "pt",
          format: "a4",
        },
        // Use slightly tighter table styling so more columns fit.
        // This object is passed through to jsPDF-AutoTable.
        autoTable: {
          margin: { left: 18, right: 18, top: 28, bottom: 18 },
          styles: { fontSize: 8, cellPadding: 2 },
        },
      });
    } else if (fmt === "tsv"){
      // Custom delimited export to preserve multi-row/group headers.
      table.download(delimitedExportFormatter, filename, { delimiter: "\t", bom: true, mimeType: "text/tab-separated-values" });
    } else {
      // Default CSV download (custom formatter so we can keep grouped headers)
      table.download(delimitedExportFormatter, filename, { delimiter: ",", bom: true, mimeType: "text/csv" });
    }
    setStatus(`Download started: ${filename}`);
  } catch (e){
    console.error(e);
    setStatus("Download failed: check XLSX/PDF dependencies or see the console.");
  }
}

function showSuggestions(items){
  const box = el("suggestions");
  if (!box) return;
  if (!items || items.length === 0){
    suggItems = [];
    suggActive = -1;
    el("query")?.removeAttribute("aria-activedescendant");
    el("query")?.setAttribute("aria-expanded", "false");
    box.classList.add("hidden");
    box.innerHTML = "";
    return;
  }

  suggItems = items;
  suggActive = -1;
  el("query")?.setAttribute("aria-expanded", "true");
  box.classList.remove("hidden");
  box.innerHTML = "";

  for (let i = 0; i < items.length; i++){
    const it = items[i];
    const div = document.createElement("div");
    div.className = "suggestion-item";
    div.setAttribute("role", "option");
    div.id = `sugg-${i}`;
    div.dataset.idx = String(i);
    div.textContent = it.label;
    if (it.muted){
      const span = document.createElement("span");
      span.className = "suggestion-muted";
      span.textContent = it.muted;
      div.appendChild(span);
    }
    div.addEventListener("click", () => {
      el("query").value = it.value;
      showSuggestions([]);
      loadQuery();
    });

    // mouse hover should follow keyboard highlight behavior
    div.addEventListener("mousemove", () => setActiveSuggestion(i));
    div.addEventListener("mouseenter", () => setActiveSuggestion(i));

    box.appendChild(div);
  }
}

function suggestionsOpen(){
  const box = el("suggestions");
  return box && !box.classList.contains("hidden") && box.children.length > 0;
}

function setActiveSuggestion(idx){
  const box = el("suggestions");
  if (!box) return;
  if (!suggItems || suggItems.length === 0) return;
  const next = Math.max(0, Math.min(idx, suggItems.length - 1));
  suggActive = next;

  for (let i = 0; i < box.children.length; i++){
    const node = box.children[i];
    const on = (i === suggActive);
    node.classList.toggle("active", on);
    node.setAttribute("aria-selected", on ? "true" : "false");
  }

  const input = el("query");
  if (input) input.setAttribute("aria-activedescendant", `sugg-${suggActive}`);

  // keep highlighted item visible
  const activeEl = el(`sugg-${suggActive}`);
  if (activeEl) activeEl.scrollIntoView({ block: "nearest" });
}

function chooseActiveSuggestion(){
  if (!suggItems || suggItems.length === 0) return false;
  const idx = suggActive >= 0 ? suggActive : 0;
  const it = suggItems[idx];
  if (!it) return false;
  el("query").value = it.value;
  showSuggestions([]);
  loadQuery();
  return true;
}

function suggest(){
  if (!manifest) return;
  const type = el("keyType").value;
  const qRaw = el("query").value.trim();
  if (!qRaw){
    showSuggestions([]);
    return;
  }

  // gene_id: simple substring suggestions (fuzzy isn't very helpful for ENSG IDs)
  if (type === "gene_id"){
    const q = qRaw.toUpperCase();
    if (q.length < 4){
      showSuggestions([]);
      return;
    }
    const matches = idKeysAll.filter(k => k.toUpperCase().includes(q)).slice(0, 12);
    showSuggestions(matches.map(id => {
      const isEgene = !!manifest.gene_id?.[id];
      const isElinc = !!manifest.elinc_gene_id?.[id];
      const muted = isEgene && isElinc ? "(eGene+eLncRNA)" : (isEgene ? "(eGene)" : "(eLncRNA)");
      return { value: id, label: id, muted };
    }));
    return;
  }

  // gene_symbol: fuzzy suggestions via Fuse.js
  const sym = normalizeGeneSymbol(qRaw);
  if (sym.length < 2){
    showSuggestions([]);
    return;
  }

  // 1) exact hit: still show the option (avoid confusing with "no results")
  if (manifest.gene_symbol?.[sym] || manifest.elinc_gene_symbol?.[sym]){
    const hasE = (manifest.gene_symbol?.[sym] || []).length > 0;
    const hasL = (manifest.elinc_gene_symbol?.[sym] || []).length > 0;
    const muted = hasE && hasL ? "(eGene+eLncRNA)" : (hasE ? "(eGene)" : "(eLncRNA)");
    showSuggestions([{ value: sym, label: sym, muted }]);
    return;
  }

  // 2) cheap prefix matches first (better UX for short queries)
  const prefix = symKeys.filter(s => s.startsWith(sym)).slice(0, 12);
  if (prefix.length > 0){
    showSuggestions(prefix.map(s => {
      const hasE = (manifest.gene_symbol?.[s] || []).length > 0;
      const hasL = (manifest.elinc_gene_symbol?.[s] || []).length > 0;
      const muted = hasE && hasL ? "(eGene+eLncRNA)" : (hasE ? "(eGene)" : "(eLncRNA)");
      return { value: s, label: s, muted };
    }));
    return;
  }

  if (!fuseSym){
    showSuggestions([]);
    return;
  }

  // 3) fuzzy matches
  const results = fuseSym.search(sym, { limit: 12 });
  const items = results.map(r => {
    const s = r.item;
    const hasE = (manifest.gene_symbol?.[s] || []).length > 0;
    const hasL = (manifest.elinc_gene_symbol?.[s] || []).length > 0;
    const muted = hasE && hasL ? "(eGene+eLncRNA)" : (hasE ? "(eGene)" : "(eLncRNA)");
    return { value: s, label: s, muted };
  });
  showSuggestions(items);
}

async function init(){
  setStatus("Loading schema and index...");
  const [m, c] = await Promise.all([
    fetch("data/manifest.json").then(r => r.json()),
    fetch("data/columns.json").then(r => r.json()),
  ]);
  manifest = m;
  columnsSpec = c;

  // Prepare suggestion data
  // gene_symbol suggestions are union of eGene + eLncRNA symbols
  const symSet = new Set([
    ...Object.keys(manifest.gene_symbol || {}),
    ...Object.keys(manifest.elinc_gene_symbol || {}),
  ].map(s => String(s).toUpperCase()));
  symKeys = Array.from(symSet);
  symKeys.sort();

  // gene_id suggestions are union of eGene gene_id + eLncRNA gene_id
  const idSet = new Set([
    ...Object.keys(manifest.gene_id || {}),
    ...Object.keys(manifest.elinc_gene_id || {}),
  ]);
  idKeysAll = Array.from(idSet);
  idKeysAll.sort();
  if (window.Fuse){
    // Fuzzy options tuned for short gene symbols
    // See: https://www.fusejs.io/api/options.html
    fuseSym = new Fuse(symKeys, {
      threshold: 0.35,
      ignoreLocation: true,
      minMatchCharLength: 2,
    });
  }

  const columns = buildTabulatorColumns(columnsSpec.tree);

  table = new Tabulator("#table", {
    height: "78vh",
    layout: "fitDataFill",
    placeholder: "Enter a gene_symbol or gene_id, then click Load.",
    columns,
    // Preserve grouped (multi-row) headers in export for formats that support it.
    downloadConfig: {
      columnGroups: true,
      rowGroups: false,
      columnCalcs: false,
      dataTree: false,
    },
    downloadRowRange: "active",
    // Remove double-quote wrapping in CSV/TSV downloads (both are produced by the CSV downloader)
    // NOTE: If any field contains delimiter/newline characters, removing quotes can make the file ambiguous.
    downloadEncoder: function(fileContents, mimeType){
      if (mimeType && String(mimeType).startsWith("text/csv")){
        const cleaned = String(fileContents).replace(/"/g, "");
        return new Blob([cleaned], {type: mimeType});
      }

      // Pass-through for other download types
      if (fileContents instanceof Blob) return fileContents;
      return new Blob([fileContents], {type: mimeType || "application/octet-stream"});
    },
    pagination: true,
    paginationSize: 50,
    paginationSizeSelector: [25, 50, 100, 200],
    movableColumns: true,
  });

  // filters UI (works on current gene rows)
  initFilterUI();

  // download button binding is done in initUI()

  // enter key
  el("query").addEventListener("keydown", (e) => {
    // Keyboard navigation for suggestion list
    if (e.key === "ArrowDown"){
      e.preventDefault();
      if (!suggestionsOpen()){
        suggest();
      }
      if (suggestionsOpen()){
        setActiveSuggestion((suggActive < 0) ? 0 : Math.min(suggActive + 1, suggItems.length - 1));
      }
      return;
    }
    if (e.key === "ArrowUp"){
      if (!suggestionsOpen()) return;
      e.preventDefault();
      setActiveSuggestion((suggActive < 0) ? suggItems.length - 1 : Math.max(suggActive - 1, 0));
      return;
    }
    if (e.key === "Enter"){
      if (suggestionsOpen()){
        e.preventDefault();
        if (!chooseActiveSuggestion()){
          showSuggestions([]);
          loadQuery();
        }
        return;
      }
      showSuggestions([]);
      loadQuery();
      return;
    }
    if (e.key === "Escape"){
      if (suggestionsOpen()){
        e.preventDefault();
        showSuggestions([]);
      }
      return;
    }
  });

  // live suggestions
  el("query").addEventListener("input", suggest);
  el("keyType").addEventListener("change", () => {
    showSuggestions([]);
    suggest();
  });

  // click outside to close suggestions
  document.addEventListener("click", (e) => {
    const wrap = el("querywrap");
    if (wrap && !wrap.contains(e.target)) showSuggestions([]);
  });
  el("loadBtn").addEventListener("click", loadQuery);

  // download current table
  el("downloadBtn")?.addEventListener("click", downloadCurrent);

  setStatus("Ready");
}

function normalizeGeneSymbol(s){
  return String(s || "").trim().toUpperCase();
}

async function loadQuery(){
  showSuggestions([]);
  // disable download while loading
  const dlBtn = el("downloadBtn");
  if (dlBtn) dlBtn.disabled = true;

  const type = el("keyType").value;
  const qRaw = el("query").value.trim();
  if (!qRaw){
    setStatus("Please enter a query.");
    return;
  }

  // We store only master files by eGene gene_id. For queries by eLncRNA, we load the
  // impacted master files and then filter rows.
  const fullFileIds = new Set();   // include full file (query matches eGene)
  const filtFileIds = new Set();   // include only matching rows (query matches eLncRNA)

  let queryLabel = "";
  let filterFn = null;

  if (type === "gene_id"){
    const qId = qRaw;
    lastQueryType = "gene_id";
    lastQueryKey = qId;
    const isEgene = !!manifest.gene_id?.[qId];
    const isElinc = !!manifest.elinc_gene_id?.[qId];
    if (!isEgene && !isElinc){
      setStatus("No matching gene_id found (neither eGene nor eLncRNA index)." );
      return;
    }
    if (isEgene) fullFileIds.add(qId);
    if (isElinc){
      for (const egId of (manifest.elinc_gene_id?.[qId] || [])) filtFileIds.add(egId);
      filterFn = (row) => String(row?.elinc_gene_id || "") === String(qId);
    }
    queryLabel = `gene_id: ${qId}`;
  } else {
    const sym = normalizeGeneSymbol(qRaw);
    lastQueryType = "gene_symbol";
    lastQueryKey = sym;
    const idsE = manifest.gene_symbol?.[sym] || [];
    const idsL = manifest.elinc_gene_symbol?.[sym] || [];
    if (idsE.length === 0 && idsL.length === 0){
      setStatus("No matching gene_symbol found (neither eGene nor eLncRNA index)." );
      return;
    }
    for (const egId of idsE) fullFileIds.add(egId);
    for (const egId of idsL) filtFileIds.add(egId);
    if (idsL.length > 0){
      filterFn = (row) => String(row?.elinc_gene_symbol || "").toUpperCase() === sym;
    }
    queryLabel = `gene_symbol: ${sym}`;
  }

  // full file takes precedence over filtered inclusion
  for (const id of fullFileIds) filtFileIds.delete(id);

  const allIds = Array.from(new Set([...fullFileIds, ...filtFileIds]));
  if (allIds.length === 0){
    setStatus("No data files to load.");
    return;
  }

  // cache of fetched master files (eGene gene_id -> payload)
  const cache = geneCache;

  setStatus(`Loading data: ${queryLabel} (${allIds.length} master file(s))...`);

  let combined = [];
  let loadedFiles = 0;
  for (let i = 0; i < allIds.length; i++){
    const geneId = allIds[i];
    const path = manifest.gene_id?.[geneId];
    if (!path){
      // should never happen: elinc maps should point to valid master gene_id
      continue;
    }

    setStatus(`Loading ${i+1}/${allIds.length}: ${geneId}`);

    let payload = cache.get(geneId);
    if (!payload){
      payload = await fetch(path).then(r => r.json());
      cache.set(geneId, payload);
    }

    const decoded = decodeRows(payload.rows || []);
    if (fullFileIds.has(geneId)){
      combined.push(...decoded);
    } else if (filterFn){
      combined.push(...decoded.filter(filterFn));
    }
    loadedFiles++;
  }

  table.replaceData(combined);
  // keep any active filters when switching genes
  applyActiveFilters();

  // enable download now that table has data
  if (dlBtn) dlBtn.disabled = false;

  // enable download now that data is ready
  if (dlBtn) dlBtn.disabled = false;

  el("meta").textContent = `${queryLabel}   |   master files: ${loadedFiles}   |   rows: ${combined.length}`;
  setStatus("Done.");
}

init().catch(err => {
  console.error(err);
  setStatus("Initialization failed. See the console for details.");
});
