/* global PathUtils, IOUtils */

const ComponentsRef = globalThis.Components || { classes: {}, interfaces: {} };
const { classes: Cc, interfaces: Ci } = ComponentsRef;
let AddonManager = null;
try {
  AddonManager = globalThis.ChromeUtils
    ?.importESModule?.("resource://gre/modules/AddonManager.sys.mjs")
    ?.AddonManager || null;
}
catch (e) {
  // Direct profile loading remains available if AddonManager moves in a future Zotero version.
}

const ADDON_ID = "globalnotebook8@anton.dev";
const NOTEBOOK_FILENAME = "Notebook.pdf";
const SCRATCHPAD_FILENAME = "Scratch Paper.pdf";
const NOTEBOOK_MARKER = "GlobalNotebook: true";
const SCRATCHPAD_MARKER = "GlobalNotebook: scratchpad";
const SCRATCHPAD_DATE_PREFIX = "GlobalNotebook-Date: ";
const MAX_INITIAL_PAGE_COUNT = 500;

const PREF_BRANCH = "extensions.globalnotebook.";
const PREF_DEFAULT_PAGE_COUNT = `${PREF_BRANCH}defaultPageCount`;
const PREF_PAUSE_SYNC_WHILE_OPEN = `${PREF_BRANCH}pauseSyncWhileOpen`;
const PREF_ASK_PAGE_COUNT_EVERY_TIME = `${PREF_BRANCH}askPageCountEveryTime`;
const PREF_NOTEBOOK_ITEM_ID = `${PREF_BRANCH}notebookItemID`;
const PREF_SCRATCHPAD_ITEM_ID = `${PREF_BRANCH}scratchpadItemID`;
const PREF_PAPER_STYLE = `${PREF_BRANCH}paperStyle`;

const PAPER_STYLES = ["blank", "lined", "grid", "dotted"];
const PAPER_STYLE_LABELS = {
  blank: "Blank",
  lined: "Lined",
  grid: "Grid",
  dotted: "Dotted"
};

const SYNC_PREFS = [
  "extensions.zotero.sync.autoSync",
  "extensions.zotero.sync.storage.enabled",
  "extensions.zotero.sync.storage.groups.enabled"
];

const state = {
  windows: new Set(),
  readerTabIDs: new Set(),
  syncSnapshot: null,
  syncPausedByPlugin: false,
  tabObserverID: null,
  itemObserverID: null,
  readerToolbarHandler: null,
  pdfLib: null,
  rootURI: null,
  chromeHandle: null,
  startupComplete: false,
  pageOperations: new Set(),
  scratchpadPromise: null,
  toolsMenuRegistered: false
};

const MENU_IDS = {
  tools: "global-notebook-tools-menu-api"
};

function log(message) {
  Services.console.logStringMessage(`[GlobalNotebook] ${message}`);
}

function runOptionalFeature(name, callback) {
  try {
    return callback() !== false;
  }
  catch (e) {
    let error = new Error(`[GlobalNotebook] ${name} is unavailable: ${e.message || String(e)}`);
    try {
      if (globalThis.Zotero?.logError) {
        Zotero.logError(error);
      }
      else {
        log(error.message);
      }
    }
    catch (logError) {
      // A diagnostic failure must not disable the rest of the extension.
    }
    return false;
  }
}

function setDefaultPrefs() {
  let defaults = Services.prefs.getDefaultBranch("");
  defaults.setIntPref(PREF_DEFAULT_PAGE_COUNT, 10);
  defaults.setBoolPref(PREF_PAUSE_SYNC_WHILE_OPEN, false);
  defaults.setBoolPref(PREF_ASK_PAGE_COUNT_EVERY_TIME, true);
  defaults.setStringPref(PREF_PAPER_STYLE, "blank");
}

function getUserLibraryID() {
  return Zotero.Libraries?.userLibraryID || 1;
}

function getNotebookItemIDPref() {
  return getIntPref(PREF_NOTEBOOK_ITEM_ID, 0);
}

function setNotebookItemIDPref(itemID) {
  Services.prefs.setIntPref(PREF_NOTEBOOK_ITEM_ID, itemID);
}

function clearNotebookItemIDPref() {
  try {
    Services.prefs.clearUserPref(PREF_NOTEBOOK_ITEM_ID);
  }
  catch (e) {
    // Ignore missing pref.
  }
}

function getScratchpadItemIDPref() {
  return getIntPref(PREF_SCRATCHPAD_ITEM_ID, 0);
}

function setScratchpadItemIDPref(itemID) {
  Services.prefs.setIntPref(PREF_SCRATCHPAD_ITEM_ID, itemID);
}

function clearScratchpadItemIDPref() {
  try {
    Services.prefs.clearUserPref(PREF_SCRATCHPAD_ITEM_ID);
  }
  catch (e) {
    // Ignore missing pref.
  }
}

function setPaperItemIDPref(itemID, scratchpad = false) {
  if (scratchpad) {
    setScratchpadItemIDPref(itemID);
  }
  else {
    setNotebookItemIDPref(itemID);
  }
}

function getLocalDateKey(date = new Date()) {
  let year = date.getFullYear();
  let month = String(date.getMonth() + 1).padStart(2, "0");
  let day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function getScratchpadTitle(dateKey) {
  return `Scratch Paper — ${dateKey}`;
}

function getNewScratchpadTitle(date = new Date()) {
  let hours = String(date.getHours()).padStart(2, "0");
  let minutes = String(date.getMinutes()).padStart(2, "0");
  let seconds = String(date.getSeconds()).padStart(2, "0");
  return `${getScratchpadTitle(getLocalDateKey(date))} — ${hours}.${minutes}.${seconds}`;
}

function getBoolPref(prefKey, fallback = false) {
  try {
    return Services.prefs.getBoolPref(prefKey);
  }
  catch (e) {
    return fallback;
  }
}

function getIntPref(prefKey, fallback) {
  try {
    return Services.prefs.getIntPref(prefKey);
  }
  catch (e) {
    return fallback;
  }
}

function getStringPref(prefKey, fallback = "") {
  try {
    return Services.prefs.getStringPref(prefKey);
  }
  catch (e) {
    return fallback;
  }
}

function normalizePaperStyle(style) {
  return PAPER_STYLES.includes(style) ? style : "blank";
}

function getPaperStylePref() {
  return normalizePaperStyle(getStringPref(PREF_PAPER_STYLE, "blank"));
}

function setPaperStylePref(style) {
  Services.prefs.setStringPref(PREF_PAPER_STYLE, normalizePaperStyle(style));
}

function openPromptWindow() {
  if (globalThis.Zotero && typeof Zotero.getMainWindow === "function") {
    let win = Zotero.getMainWindow();
    if (win) {
      return win;
    }
  }
  return Services.wm.getMostRecentWindow("navigator:browser") || null;
}

function promptYesNo(title, text) {
  let ps = Services.prompt;
  return ps.confirm(openPromptWindow(), title, text);
}

function promptPageCount(defaultValue) {
  let ps = Services.prompt;
  let input = { value: String(defaultValue) };
  let ok = ps.prompt(
    openPromptWindow(),
    "Global Notebook",
    "Page count:",
    input,
    null,
    {}
  );
  if (!ok) {
    return null;
  }
  let parsed = parseInt(String(input.value || "").trim(), 10);
  if (!Number.isFinite(parsed) || parsed <= 0 || parsed > MAX_INITIAL_PAGE_COUNT) {
    ps.alert(
      openPromptWindow(),
      "Global Notebook",
      `Page count must be between 1 and ${MAX_INITIAL_PAGE_COUNT}.`
    );
    return null;
  }
  return parsed;
}

function promptPaperTitle(defaultValue, promptText) {
  let ps = Services.prompt;
  let input = { value: String(defaultValue) };
  let ok = ps.prompt(
    openPromptWindow(),
    "Global Notebook",
    promptText,
    input,
    null,
    {}
  );
  if (!ok) {
    return null;
  }

  let title = String(input.value || "").trim();
  if (!title) {
    ps.alert(openPromptWindow(), "Global Notebook", "Title cannot be empty.");
    return null;
  }
  return title;
}

function promptNotebookTitle(defaultValue = "Global Notebook") {
  return promptPaperTitle(defaultValue, "Notebook title:");
}

function alertError(text) {
  Services.prompt.alert(openPromptWindow(), "Global Notebook", text);
}

function readZipEntryText(zipFile, entryPath) {
  let zr = Cc["@mozilla.org/libjar/zip-reader;1"].createInstance(Ci.nsIZipReader);
  zr.open(zipFile);
  try {
    if (!zr.hasEntry(entryPath)) {
      return null;
    }
    let stream = zr.getInputStream(entryPath);
    let sis = Cc["@mozilla.org/scriptableinputstream;1"]
      .createInstance(Ci.nsIScriptableInputStream);
    sis.init(stream);
    let chunks = "";
    let chunk;
    while ((chunk = sis.read(4096)) && chunk.length) {
      chunks += chunk;
    }
    sis.close();
    stream.close();
    return chunks;
  }
  finally {
    zr.close();
  }
}

function readTextFromFileURI(uriSpec) {
  let fileURL = Services.io.newURI(uriSpec).QueryInterface(Ci.nsIFileURL);
  return IOUtils.readUTF8(fileURL.file.path);
}

async function readTextFromAddonResourceURI(uriSpec) {
  if (!uriSpec || typeof uriSpec !== "string") {
    return null;
  }

  // jar:file:///.../addon.xpi!/vendor/pdf-lib.min.js
  if (uriSpec.startsWith("jar:")) {
    let bang = uriSpec.indexOf("!/");
    if (bang > 4) {
      let fileURISpec = uriSpec.slice(4, bang);
      let entryPath = uriSpec.slice(bang + 2);
      let fileURI = Services.io.newURI(fileURISpec).QueryInterface(Ci.nsIFileURL);
      return readZipEntryText(fileURI.file, entryPath);
    }
  }

  // file:///.../extensions/<id>/vendor/pdf-lib.min.js
  if (uriSpec.startsWith("file:")) {
    return readTextFromFileURI(uriSpec);
  }

  // Last resort for any other URI type.
  return Zotero.File.getContentsFromURL(uriSpec);
}

async function readBundledPDFLibText() {
  let errors = [];

  // 1) Resolve install location from AddonManager.
  try {
    if (typeof AddonManager?.getAddonByID !== "function") {
      throw new Error("AddonManager API is unavailable");
    }
    let addon = await AddonManager.getAddonByID(ADDON_ID);
    if (!addon) {
      errors.push("AddonManager did not return addon by ID");
    }
    let baseURI = addon?.getResourceURI("");
    let libURI = addon?.getResourceURI("vendor/pdf-lib.min.js");
    if (libURI?.spec) {
      try {
        let text = await readTextFromAddonResourceURI(libURI.spec);
        if (text) {
          return text;
        }
        errors.push(`resource URI was readable but empty: ${libURI.spec}`);
      }
      catch (e) {
        errors.push(`resource URI read failed: ${e.message || String(e)}`);
      }
    }
    else {
      errors.push("AddonManager returned no resource URI for vendor/pdf-lib.min.js");
    }

    if (baseURI?.scheme === "jar") {
      try {
        let jarSpec = baseURI.spec;
        let bang = jarSpec.indexOf("!/");
        if (jarSpec.startsWith("jar:") && bang > 4) {
          let fileURISpec = jarSpec.slice(4, bang);
          let fileURI = Services.io.newURI(fileURISpec).QueryInterface(Ci.nsIFileURL);
          let text = readZipEntryText(fileURI.file, "vendor/pdf-lib.min.js");
          if (text) {
            return text;
          }
        }
      }
      catch (e) {
        errors.push(`jar parse/read failed: ${e.message || String(e)}`);
      }
    }
  }
  catch (e) {
    errors.push(`AddonManager lookup failed: ${e.message || String(e)}`);
  }

  // 2) Directly from profile extensions as .xpi.
  try {
    let profD = Services.dirsvc.get("ProfD", Ci.nsIFile);
    let xpiFile = profD.clone();
    xpiFile.append("extensions");
    xpiFile.append(`${ADDON_ID}.xpi`);
    if (xpiFile.exists()) {
      let text = readZipEntryText(xpiFile, "vendor/pdf-lib.min.js");
      if (text) {
        return text;
      }
      errors.push("pdf-lib entry not found in addon XPI");
    }
    else {
      errors.push("addon XPI not found in profile/extensions");
    }
  }
  catch (e) {
    errors.push(`profile XPI read failed: ${e.message || String(e)}`);
  }

  // 3) Extracted extension directory fallback by addon ID and active version.
  try {
    let profD = Services.dirsvc.get("ProfD", Ci.nsIFile);
    let extRoot = PathUtils.join(profD.path, "extensions");
    let candidates = [
      PathUtils.join(extRoot, ADDON_ID, "vendor", "pdf-lib.min.js")
    ];
    let addon = typeof AddonManager?.getAddonByID === "function"
      ? await AddonManager.getAddonByID(ADDON_ID)
      : null;
    if (addon?.version) {
      candidates.push(PathUtils.join(extRoot, `${ADDON_ID}-${addon.version}`, "vendor", "pdf-lib.min.js"));
    }

    for (let libPath of candidates) {
      if (await IOUtils.exists(libPath)) {
        let text = await IOUtils.readUTF8(libPath);
        if (text) {
          return text;
        }
      }
    }
    errors.push("extracted extension vendor/pdf-lib.min.js not found in known extension dirs");
  }
  catch (e) {
    errors.push(`extracted extension read failed: ${e.message || String(e)}`);
  }

  throw new Error(`Failed to load bundled pdf-lib. ${errors.join("; ")}`);
}

async function loadPDFLib() {
  if (state.pdfLib) {
    return state.pdfLib;
  }

  if (globalThis.PDFLib) {
    state.pdfLib = globalThis.PDFLib;
    return state.pdfLib;
  }

  if (!state.rootURI) {
    throw new Error("Plugin rootURI is not set");
  }

  let scriptText = await readBundledPDFLibText();

  Services.scriptloader.loadSubScript(
    `data:application/javascript;charset=utf-8,${encodeURIComponent(String(scriptText))}`,
    globalThis
  );

  if (!globalThis.PDFLib) {
    throw new Error("pdf-lib did not initialize correctly");
  }

  state.pdfLib = globalThis.PDFLib;
  return state.pdfLib;
}

function applyPaperStyle(page, style, PDFLib) {
  style = normalizePaperStyle(style);
  if (style === "blank") {
    return page;
  }

  let { width, height } = page.getSize();
  let color = PDFLib.rgb(0.68, 0.71, 0.75);
  let margin = 38;
  let spacing = 24;
  if (style === "lined" || style === "grid") {
    for (let y = margin; y <= height - margin; y += spacing) {
      page.drawLine({
        start: { x: margin, y },
        end: { x: width - margin, y },
        thickness: 0.55,
        color,
        opacity: 0.48
      });
    }
  }
  if (style === "grid") {
    for (let x = margin; x <= width - margin; x += spacing) {
      page.drawLine({
        start: { x, y: margin },
        end: { x, y: height - margin },
        thickness: 0.55,
        color,
        opacity: 0.48
      });
    }
  }
  if (style === "dotted") {
    for (let y = margin; y <= height - margin; y += spacing) {
      for (let x = margin; x <= width - margin; x += spacing) {
        page.drawCircle({
          x,
          y,
          size: 0.85,
          color,
          opacity: 0.58,
          borderWidth: 0
        });
      }
    }
  }
  return page;
}

function insertStyledPage(pdfDoc, index, style, PDFLib) {
  let page = pdfDoc.insertPage(index, PDFLib.PageSizes.A4);
  return applyPaperStyle(page, style, PDFLib);
}

async function createNotebookPDF(pageCount, paperStyle = getPaperStylePref()) {
  try {
    let PDFLib = await loadPDFLib();
    let pdfDoc = await PDFLib.PDFDocument.create();
    for (let i = 0; i < pageCount; i++) {
      let page = pdfDoc.addPage(PDFLib.PageSizes.A4);
      applyPaperStyle(page, paperStyle, PDFLib);
    }
    return new Uint8Array(await pdfDoc.save({
      // Keep output conservative for Zotero's bundled PDF.js parser.
      useObjectStreams: false,
      addDefaultPage: false,
      updateFieldAppearances: false
    }));
  }
  catch (e) {
    throw new Error(`createNotebookPDF failed: ${e.message || String(e)}`);
  }
}

function getNotebookParent(item) {
  if (!item?.parentID) {
    return null;
  }
  return item.parentItem || Zotero.Items.get(item.parentID) || null;
}

function hasNotebookMarker(parentItem) {
  if (!parentItem || typeof parentItem.getField !== "function") {
    return false;
  }
  let extra = String(parentItem.getField("extra") || "");
  return extra.split(/\r?\n/).some((line) => line.trim() === NOTEBOOK_MARKER);
}

function hasScratchpadMarker(parentItem) {
  if (!parentItem || typeof parentItem.getField !== "function") {
    return false;
  }
  let extra = String(parentItem.getField("extra") || "");
  return extra.split(/\r?\n/).some((line) => line.trim() === SCRATCHPAD_MARKER);
}

function getScratchpadDateKey(parentItem) {
  if (!parentItem || typeof parentItem.getField !== "function") {
    return "";
  }
  let extra = String(parentItem.getField("extra") || "");
  let line = extra.split(/\r?\n/).find((value) => value.trim().startsWith(SCRATCHPAD_DATE_PREFIX));
  if (!line) {
    return "";
  }
  let dateKey = line.trim().slice(SCRATCHPAD_DATE_PREFIX.length).trim();
  return /^\d{4}-\d{2}-\d{2}$/.test(dateKey) ? dateKey : "";
}

function getItemDateKey(item) {
  let value = String(item?.dateAdded || "").trim();
  let match = value.match(/^(\d{4}-\d{2}-\d{2})/);
  return match ? match[1] : "";
}

async function ensureScratchpadDateMetadata(item) {
  let parentItem = getNotebookParent(item);
  if (!parentItem) {
    throw new Error("Scratch Paper PDF must have a parent Zotero item.");
  }

  let dateKey = getScratchpadDateKey(parentItem)
    || getItemDateKey(parentItem)
    || getLocalDateKey();
  let extra = String(parentItem.getField("extra") || "").trim();
  let parentChanged = false;
  if (!getScratchpadDateKey(parentItem)) {
    parentItem.setField(
      "extra",
      `${extra ? `${extra}\n` : ""}${SCRATCHPAD_DATE_PREFIX}${dateKey}`
    );
    parentChanged = true;
  }

  let title = String(parentItem.getField("title") || "").trim();
  if (!title || title === "Scratch Paper") {
    parentItem.setField("title", getScratchpadTitle(dateKey));
    parentChanged = true;
  }
  if (parentChanged) {
    await parentItem.saveTx();
  }

  let attachmentTitle = typeof item.getField === "function"
    ? String(item.getField("title") || "").trim()
    : "";
  if (attachmentTitle === SCRATCHPAD_FILENAME && typeof item.setField === "function") {
    item.setField("title", `${getScratchpadTitle(dateKey)}.pdf`);
    await item.saveTx();
  }
  return dateKey;
}

function isNotebookAttachment(item) {
  if (!item?.isPDFAttachment?.() || item.deleted) {
    return false;
  }
  let parentItem = getNotebookParent(item);
  if (!parentItem || parentItem.deleted) {
    return false;
  }
  if (hasScratchpadMarker(parentItem)) {
    return false;
  }
  if (item.id === getNotebookItemIDPref()) {
    return true;
  }
  if (hasNotebookMarker(parentItem)) {
    return true;
  }

  // Recognize notebooks made by earlier versions, which did not add a marker.
  let title = typeof item.getField === "function"
    ? String(item.getField("title") || "").trim()
    : "";
  return title === NOTEBOOK_FILENAME && !!item.parentID;
}

function isScratchpadAttachment(item) {
  if (!item?.isPDFAttachment?.() || item.deleted) {
    return false;
  }
  let parentItem = getNotebookParent(item);
  if (!parentItem || parentItem.deleted) {
    return false;
  }
  if (item.id === getScratchpadItemIDPref()) {
    return true;
  }
  return hasScratchpadMarker(parentItem);
}

function isPaperAttachment(item) {
  return isNotebookAttachment(item) || isScratchpadAttachment(item);
}

async function markAsNotebook(item) {
  if (!item?.isPDFAttachment?.()) {
    throw new Error("Only PDF attachments can be used as notebooks.");
  }
  let parentItem = getNotebookParent(item);
  if (!parentItem) {
    throw new Error("Notebook PDF must have a parent Zotero item.");
  }
  if (!hasNotebookMarker(parentItem)) {
    let extra = String(parentItem.getField("extra") || "").trim();
    parentItem.setField("extra", extra ? `${extra}\n${NOTEBOOK_MARKER}` : NOTEBOOK_MARKER);
    await parentItem.saveTx();
  }
  setNotebookItemIDPref(item.id);
  return item;
}

async function markAsScratchpad(item) {
  if (!item?.isPDFAttachment?.()) {
    throw new Error("Scratch Paper must be a PDF attachment.");
  }
  let parentItem = getNotebookParent(item);
  if (!parentItem) {
    throw new Error("Scratch Paper PDF must have a parent Zotero item.");
  }
  if (!hasScratchpadMarker(parentItem)) {
    let extra = String(parentItem.getField("extra") || "").trim();
    parentItem.setField("extra", extra ? `${extra}\n${SCRATCHPAD_MARKER}` : SCRATCHPAD_MARKER);
    await parentItem.saveTx();
  }
  await ensureScratchpadDateMetadata(item);
  if (getNotebookItemIDPref() === item.id) {
    clearNotebookItemIDPref();
  }
  setScratchpadItemIDPref(item.id);
  return item;
}

function getShiftedSortIndex(sortIndex, pageIndex) {
  let parts = String(sortIndex || "").split("|");
  if (parts.length !== 3) {
    return sortIndex;
  }
  parts[0] = String(pageIndex).padStart(5, "0");
  return parts.join("|");
}

function getAnnotationPageIndex(annotation) {
  let position;
  try {
    position = JSON.parse(annotation.annotationPosition || "{}");
  }
  catch (e) {
    throw new Error(`Annotation ${annotation.key || annotation.id} has an invalid position.`);
  }
  return Number.isInteger(position.pageIndex) ? position.pageIndex : null;
}

function setAnnotationPageIndex(annotation, newPageIndex) {
  let position;
  try {
    position = JSON.parse(annotation.annotationPosition || "{}");
  }
  catch (e) {
    throw new Error(`Annotation ${annotation.key || annotation.id} has an invalid position.`);
  }
  if (!Number.isInteger(position.pageIndex) || position.pageIndex === newPageIndex) {
    return false;
  }

  let oldPageIndex = position.pageIndex;
  position.pageIndex = newPageIndex;
  annotation.annotationPosition = JSON.stringify(position);
  annotation.annotationSortIndex = getShiftedSortIndex(
    annotation.annotationSortIndex,
    newPageIndex
  );

  let pageLabel = String(annotation.annotationPageLabel || "");
  if (/^\d+$/.test(pageLabel) && Number(pageLabel) === oldPageIndex + 1) {
    annotation.annotationPageLabel = String(newPageIndex + 1);
  }
  return true;
}

function shiftAnnotationAfterPageInsert(annotation, insertAt) {
  let pageIndex = getAnnotationPageIndex(annotation);
  return Number.isInteger(pageIndex) && pageIndex >= insertAt
    ? setAnnotationPageIndex(annotation, pageIndex + 1)
    : false;
}

async function writePDFAtomically(path, bytes) {
  let tmpPath = `${path}.globalnotebook.tmp`;
  await IOUtils.remove(tmpPath, { ignoreAbsent: true });
  await IOUtils.write(path, bytes, { tmpPath });
}

async function runPaperPageOperation(item, operation) {
  if (!isPaperAttachment(item)) {
    throw new Error("Page controls are available only for notebooks and Scratch Papers.");
  }
  if (state.pageOperations.has(item.id)) {
    throw new Error("A page operation is already in progress for this notebook.");
  }

  state.pageOperations.add(item.id);
  try {
    let paperPath = await item.getFilePathAsync();
    if (!paperPath || typeof paperPath !== "string") {
      throw new Error("Paper attachment has no local file path.");
    }
    let exists = await IOUtils.exists(paperPath);
    if (!exists) {
      throw new Error("Paper file does not exist yet.");
    }

    let PDFLib = await loadPDFLib();
    let rawBytes = await IOUtils.read(paperPath);
    let originalBytes = rawBytes instanceof Uint8Array ? rawBytes : new Uint8Array(rawBytes);
    let pdfDoc = await PDFLib.PDFDocument.load(originalBytes);
    return await operation({
      item,
      paperPath,
      originalBytes,
      pdfDoc,
      PDFLib,
      annotations: item.getAnnotations()
    });
  }
  finally {
    state.pageOperations.delete(item.id);
  }
}

async function commitPaperPageMutation({
  item,
  paperPath,
  originalBytes,
  pdfDoc,
  updatedAnnotations = [],
  newAnnotations = [],
  deletedAnnotations = []
}) {
  let newBytes = new Uint8Array(await pdfDoc.save({
    // Keep output conservative for Zotero's bundled PDF.js parser.
    useObjectStreams: false,
    addDefaultPage: false,
    updateFieldAppearances: false
  }));

  await writePDFAtomically(paperPath, newBytes);
  let notifierQueue = new Zotero.Notifier.Queue();
  try {
    await Zotero.DB.executeTransaction(async () => {
      for (let annotation of updatedAnnotations) {
        await annotation.save({ notifierQueue, skipSelect: true });
      }
      for (let annotation of newAnnotations) {
        await annotation.save({ notifierQueue, skipSelect: true });
      }
      for (let annotation of deletedAnnotations) {
        await annotation.erase({ notifierQueue });
      }
    });
  }
  catch (e) {
    await writePDFAtomically(paperPath, originalBytes);
    for (let annotation of [...updatedAnnotations, ...deletedAnnotations]) {
      try {
        await annotation.reload(["annotation", "annotationDeferred"], true);
      }
      catch (reloadError) {
        Zotero.logError(reloadError);
      }
    }
    throw e;
  }
  await Zotero.Notifier.commit(notifierQueue);

  if (Zotero.Sync?.Storage?.Local?.checkForUpdatedFiles) {
    await Zotero.Sync.Storage.Local.checkForUpdatedFiles(item.libraryID, [item.id]);
  }
}

async function getPaperPageCount(item) {
  if (!isPaperAttachment(item)) {
    return 0;
  }
  let paperPath = await item.getFilePathAsync();
  if (!paperPath || !(await IOUtils.exists(paperPath))) {
    return 0;
  }
  let PDFLib = await loadPDFLib();
  let rawBytes = await IOUtils.read(paperPath);
  let bytes = rawBytes instanceof Uint8Array ? rawBytes : new Uint8Array(rawBytes);
  let pdfDoc = await PDFLib.PDFDocument.load(bytes);
  return pdfDoc.getPageCount();
}

async function insertA4PageAfter(item, pageIndex = null, paperStyle = getPaperStylePref()) {
  return runPaperPageOperation(item, async (context) => {
    let { pdfDoc, PDFLib, annotations } = context;
    let pageCount = pdfDoc.getPageCount();
    let insertAt = pageCount;
    if (Number.isInteger(pageIndex) && pageIndex >= 0) {
      insertAt = Math.min(pageCount, pageIndex + 1);
    }
    insertStyledPage(pdfDoc, insertAt, paperStyle, PDFLib);
    let shiftedAnnotations = [];
    for (let annotation of annotations) {
      if (shiftAnnotationAfterPageInsert(annotation, insertAt)) {
        shiftedAnnotations.push(annotation);
      }
    }
    await commitPaperPageMutation({
      ...context,
      updatedAnnotations: shiftedAnnotations
    });
    return { insertAt, pageCount: pageCount + 1, shiftedAnnotationCount: shiftedAnnotations.length };
  });
}

async function duplicatePaperPage(item, pageIndex) {
  return runPaperPageOperation(item, async (context) => {
    let { pdfDoc, annotations } = context;
    let pageCount = pdfDoc.getPageCount();
    if (!Number.isInteger(pageIndex) || pageIndex < 0 || pageIndex >= pageCount) {
      throw new Error("The current page could not be identified.");
    }

    let insertAt = pageIndex + 1;
    let pageIndices = pdfDoc.getPages().slice(0, 1).map(() => pageIndex);
    let [pageCopy] = await pdfDoc.copyPages(pdfDoc, pageIndices);
    pdfDoc.insertPage(insertAt, pageCopy);

    let shiftedAnnotations = [];
    let newAnnotations = [];
    for (let annotation of annotations) {
      let annotationPageIndex = getAnnotationPageIndex(annotation);
      if (annotationPageIndex === pageIndex) {
        let clone = annotation.clone();
        clone.parentID = item.id;
        setAnnotationPageIndex(clone, insertAt);
        newAnnotations.push(clone);
      }
      else if (Number.isInteger(annotationPageIndex) && annotationPageIndex >= insertAt) {
        setAnnotationPageIndex(annotation, annotationPageIndex + 1);
        shiftedAnnotations.push(annotation);
      }
    }

    await commitPaperPageMutation({
      ...context,
      updatedAnnotations: shiftedAnnotations,
      newAnnotations
    });
    return {
      pageIndex: insertAt,
      pageCount: pageCount + 1,
      duplicatedAnnotationCount: newAnnotations.length
    };
  });
}

async function movePaperPage(item, fromIndex, toIndex) {
  return runPaperPageOperation(item, async (context) => {
    let { pdfDoc, annotations } = context;
    let pageCount = pdfDoc.getPageCount();
    if (
      !Number.isInteger(fromIndex)
      || !Number.isInteger(toIndex)
      || fromIndex < 0
      || fromIndex >= pageCount
      || toIndex < 0
      || toIndex >= pageCount
    ) {
      throw new Error("This page cannot be moved in that direction.");
    }
    if (fromIndex === toIndex) {
      return { pageIndex: fromIndex, pageCount, movedAnnotationCount: 0 };
    }

    let pageIndices = pdfDoc.getPages().slice(0, 1).map(() => fromIndex);
    let [pageCopy] = await pdfDoc.copyPages(pdfDoc, pageIndices);
    pdfDoc.removePage(fromIndex);
    pdfDoc.insertPage(toIndex, pageCopy);

    let updatedAnnotations = [];
    for (let annotation of annotations) {
      let annotationPageIndex = getAnnotationPageIndex(annotation);
      let newPageIndex = annotationPageIndex;
      if (annotationPageIndex === fromIndex) {
        newPageIndex = toIndex;
      }
      else if (fromIndex < toIndex && annotationPageIndex > fromIndex && annotationPageIndex <= toIndex) {
        newPageIndex = annotationPageIndex - 1;
      }
      else if (fromIndex > toIndex && annotationPageIndex >= toIndex && annotationPageIndex < fromIndex) {
        newPageIndex = annotationPageIndex + 1;
      }
      if (Number.isInteger(newPageIndex) && setAnnotationPageIndex(annotation, newPageIndex)) {
        updatedAnnotations.push(annotation);
      }
    }

    await commitPaperPageMutation({ ...context, updatedAnnotations });
    return { pageIndex: toIndex, pageCount, movedAnnotationCount: updatedAnnotations.length };
  });
}

async function deletePaperPage(item, pageIndex) {
  return runPaperPageOperation(item, async (context) => {
    let { pdfDoc, annotations } = context;
    let pageCount = pdfDoc.getPageCount();
    if (pageCount <= 1) {
      throw new Error("A notebook or Scratch Paper must keep at least one page.");
    }
    if (!Number.isInteger(pageIndex) || pageIndex < 0 || pageIndex >= pageCount) {
      throw new Error("The current page could not be identified.");
    }

    pdfDoc.removePage(pageIndex);
    let updatedAnnotations = [];
    let deletedAnnotations = [];
    for (let annotation of annotations) {
      let annotationPageIndex = getAnnotationPageIndex(annotation);
      if (annotationPageIndex === pageIndex) {
        deletedAnnotations.push(annotation);
      }
      else if (Number.isInteger(annotationPageIndex) && annotationPageIndex > pageIndex) {
        setAnnotationPageIndex(annotation, annotationPageIndex - 1);
        updatedAnnotations.push(annotation);
      }
    }

    await commitPaperPageMutation({
      ...context,
      updatedAnnotations,
      deletedAnnotations
    });
    return {
      pageIndex: Math.min(pageIndex, pageCount - 2),
      pageCount: pageCount - 1,
      deletedAnnotationCount: deletedAnnotations.length
    };
  });
}

async function getNotebookItemFromPref() {
  let itemID = getNotebookItemIDPref();
  if (!itemID) {
    return null;
  }
  try {
    let item = await Zotero.Items.getAsync(itemID);
    if (
      !item
      || item.deleted
      || !item.isPDFAttachment()
      || hasScratchpadMarker(getNotebookParent(item))
    ) {
      clearNotebookItemIDPref();
      return null;
    }
    return item;
  }
  catch (e) {
    clearNotebookItemIDPref();
    return null;
  }
}

async function getScratchpadItemFromPref() {
  let itemID = getScratchpadItemIDPref();
  if (!itemID) {
    return null;
  }
  try {
    let item = await Zotero.Items.getAsync(itemID);
    if (
      !item
      || item.deleted
      || !item.isPDFAttachment()
      || !hasScratchpadMarker(getNotebookParent(item))
    ) {
      clearScratchpadItemIDPref();
      return null;
    }
    return item;
  }
  catch (e) {
    clearScratchpadItemIDPref();
    return null;
  }
}

function getNotebookDisplayTitle(item) {
  let parentItem = getNotebookParent(item);
  let title = parentItem && typeof parentItem.getField === "function"
    ? String(parentItem.getField("title") || "").trim()
    : "";
  return title || `Notebook (${item.key || item.id})`;
}

function getScratchpadMenuLabel(item, today = getLocalDateKey()) {
  let title = getNotebookDisplayTitle(item);
  let prefix = "Scratch Paper — ";
  let detail = title.startsWith(prefix) ? title.slice(prefix.length) : title;
  if (detail === today) {
    return "Today";
  }
  if (detail.startsWith(`${today} — `)) {
    return `Today — ${detail.slice(today.length + 3)}`;
  }
  return detail;
}

async function getNotebookCandidates() {
  let items = await Zotero.Items.getAll(getUserLibraryID(), false, false);
  return items
    .filter((item) => isNotebookAttachment(item))
    .sort((a, b) => getNotebookDisplayTitle(a).localeCompare(getNotebookDisplayTitle(b)));
}

async function getScratchpadCandidate(dateKey = getLocalDateKey()) {
  let scratchpads = await getScratchpadCandidates();
  return scratchpads.find((item) => getScratchpadDateKey(getNotebookParent(item)) === dateKey)
    || null;
}

async function getScratchpadCandidates() {
  let items = await Zotero.Items.getAll(getUserLibraryID(), false, false);
  let scratchpads = [];
  for (let item of items) {
    if (!isScratchpadAttachment(item)) {
      continue;
    }
    await ensureScratchpadDateMetadata(item);
    scratchpads.push(item);
  }
  return scratchpads.sort((a, b) => {
    let aDate = getScratchpadDateKey(getNotebookParent(a));
    let bDate = getScratchpadDateKey(getNotebookParent(b));
    return bDate.localeCompare(aDate)
      || getNotebookDisplayTitle(b).localeCompare(getNotebookDisplayTitle(a));
  });
}

function promptSelectNotebook(items, promptText = "Choose a notebook:") {
  if (!items.length) {
    return null;
  }
  if (items.length === 1) {
    return items[0];
  }

  let labels = items.map((item) => `${getNotebookDisplayTitle(item)}  [${item.key}]`);
  let selected = { value: 0 };
  let ok = Services.prompt.select(
    openPromptWindow(),
    "Global Notebook",
    promptText,
    labels,
    selected
  );
  return ok ? items[selected.value] : null;
}

async function ensureAttachmentHasVisibleParent(attachment) {
  if (!attachment || !attachment.isPDFAttachment()) {
    return attachment;
  }
  if (attachment.parentID) {
    return attachment;
  }

  let parentType = Zotero.ItemTypes.getID("document") ? "document" : "report";
  let parentItem = new Zotero.Item(parentType);
  parentItem.libraryID = attachment.libraryID || getUserLibraryID();

  let attachmentTitle = typeof attachment.getField === "function"
    ? String(attachment.getField("title") || "").trim()
    : "";
  let parentTitle = attachmentTitle && attachmentTitle !== NOTEBOOK_FILENAME
    ? attachmentTitle
    : "Global Notebook";
  parentItem.setField("title", parentTitle);

  if (typeof attachment.getCollections === "function" && typeof parentItem.setCollections === "function") {
    let collections = attachment.getCollections();
    if (collections?.length) {
      parentItem.setCollections(collections);
    }
  }

  await parentItem.saveTx();
  attachment.parentID = parentItem.id;
  await attachment.saveTx();
  return attachment;
}

function getSelectedCollectionIDs() {
  let win = openPromptWindow();
  let pane = win?.ZoteroPane;
  if (!pane) {
    return [];
  }

  if (typeof pane.getSelectedCollections === "function") {
    let selected = pane.getSelectedCollections() || [];
    return selected
      .map((collection) => Number.isInteger(collection) ? collection : collection?.id)
      .filter(Number.isInteger);
  }

  if (typeof pane.getSelectedCollection !== "function") {
    return [];
  }

  let selected = pane.getSelectedCollection();
  if (Number.isInteger(selected)) {
    return [selected];
  }
  if (selected && typeof selected === "object" && Number.isInteger(selected.id)) {
    return [selected.id];
  }
  return [];
}

async function createPaperItem(pageCount, title, collectionIDs = [], paperOptions = {}) {
  let filename = paperOptions.filename || NOTEBOOK_FILENAME;
  let marker = paperOptions.marker || NOTEBOOK_MARKER;
  let bytes = await createNotebookPDF(pageCount, paperOptions.paperStyle);
  let tempPath = PathUtils.join(PathUtils.tempDir, `${Date.now()}-${filename}`);
  await IOUtils.write(tempPath, bytes);

  let file = Cc["@mozilla.org/file/local;1"].createInstance(Ci.nsIFile);
  file.initWithPath(tempPath);

  let paperTitle = title || "Global Notebook";
  let parentItem = null;

  try {
    let parentType = Zotero.ItemTypes.getID("document") ? "document" : "report";
    parentItem = new Zotero.Item(parentType);
    parentItem.libraryID = getUserLibraryID();
    parentItem.setField("title", paperTitle);
    parentItem.setField("extra", marker);
    if (collectionIDs.length && typeof parentItem.setCollections === "function") {
      parentItem.setCollections(collectionIDs);
    }
    await parentItem.saveTx();

    let importOptions = {
      file,
      libraryID: getUserLibraryID(),
      title: filename,
      parentItemID: parentItem.id
    };

    let attachment = await Zotero.Attachments.importFromFile(importOptions);
    let importedPath = await attachment.getFilePathAsync();
    if (!importedPath || !(await IOUtils.exists(importedPath))) {
      throw new Error("Paper attachment was created, but its file is missing from Zotero storage.");
    }
    setPaperItemIDPref(attachment.id, paperOptions.scratchpad);
    return attachment;
  }
  catch (e) {
    if (parentItem?.id) {
      try {
        await parentItem.eraseTx();
      }
      catch (cleanupError) {
        Zotero.logError(cleanupError);
      }
    }
    throw e;
  }
  finally {
    await IOUtils.remove(tempPath, { ignoreAbsent: true });
  }
}

function createNotebookItem(pageCount, title, collectionIDs = [], paperStyle = getPaperStylePref()) {
  return createPaperItem(pageCount, title, collectionIDs, { paperStyle });
}

function createScratchpadItem(date = new Date()) {
  let dateKey = getLocalDateKey(date);
  let title = getNewScratchpadTitle(date);
  let collectionIDs = getSelectedCollectionIDs();
  return createPaperItem(1, title, collectionIDs, {
    filename: `${title}.pdf`,
    marker: `${SCRATCHPAD_MARKER}\n${SCRATCHPAD_DATE_PREFIX}${dateKey}`,
    scratchpad: true
  });
}

async function ensureNotebookExists() {
  let existingItem = await getNotebookItemFromPref();
  if (existingItem) {
    let existingPath = await existingItem.getFilePathAsync();
    if (existingPath && await IOUtils.exists(existingPath)) {
      try {
        await ensureAttachmentHasVisibleParent(existingItem);
      }
      catch (e) {
        Zotero.logError(e);
      }
      return existingItem;
    }
    clearNotebookItemIDPref();
  }

  let candidates = await getNotebookCandidates();
  if (candidates.length) {
    let selected = promptSelectNotebook(candidates);
    if (!selected) {
      return false;
    }
    return markAsNotebook(selected);
  }

  let create = promptYesNo(
    "Global Notebook",
    "Create new global notebook?"
  );
  if (!create) {
    return false;
  }

  let defaultPages = getIntPref(PREF_DEFAULT_PAGE_COUNT, 10);
  let askEveryTime = getBoolPref(PREF_ASK_PAGE_COUNT_EVERY_TIME, true);
  let pageCount = defaultPages;
  if (askEveryTime) {
    let val = promptPageCount(defaultPages);
    if (val == null) {
      return false;
    }
    pageCount = val;
  }

  let title = promptNotebookTitle("Global Notebook");
  if (title == null) {
    return false;
  }

  let collectionIDs = getSelectedCollectionIDs();
  return createNotebookItem(pageCount, title, collectionIDs);
}

async function createNewNotebook() {
  let defaultPages = getIntPref(PREF_DEFAULT_PAGE_COUNT, 10);
  let askEveryTime = getBoolPref(PREF_ASK_PAGE_COUNT_EVERY_TIME, true);
  let pageCount = defaultPages;
  if (askEveryTime) {
    let val = promptPageCount(defaultPages);
    if (val == null) {
      return false;
    }
    pageCount = val;
  }

  let title = promptNotebookTitle("Global Notebook");
  if (title == null) {
    return false;
  }

  let collectionIDs = getSelectedCollectionIDs();
  return createNotebookItem(pageCount, title, collectionIDs);
}

async function revealNotebookInLibrary(item) {
  if (!item) {
    return;
  }

  let mainWindow = globalThis.Zotero && typeof Zotero.getMainWindow === "function"
    ? Zotero.getMainWindow()
    : null;
  let pane = mainWindow?.ZoteroPane;
  if (!pane || typeof pane.selectItem !== "function") {
    return;
  }

  let targetID = item.parentID || item.id;
  try {
    await pane.selectItem(targetID);
  }
  catch (e) {
    // Ignore select errors; open action still proceeds.
  }
}

async function openNotebookInReaderWindow(item) {
  return Zotero.Reader.open(item.id, null, {
    openInWindow: false,
    allowDuplicate: false
  });
}

function getReaderPageIndex(reader) {
  let viewStats = reader?._internalReader?._state?.primaryViewStats;
  if (Number.isInteger(viewStats?.pageIndex) && viewStats.pageIndex >= 0) {
    return viewStats.pageIndex;
  }

  let pageNumber = Number.parseInt(
    reader?._iframeWindow?.document?.getElementById?.("pageNumber")?.value,
    10
  );
  return Number.isInteger(pageNumber) && pageNumber > 0 ? pageNumber - 1 : 0;
}

async function addPageAfterCurrentPage(reader) {
  let item = reader?._item;
  if (!isPaperAttachment(item)) {
    throw new Error("Open a notebook or Scratch Paper before adding a page.");
  }
  let pageIndex = getReaderPageIndex(reader);
  let result = await insertA4PageAfter(item, pageIndex, getPaperStylePref());
  await reloadReaderAtPage(reader, result.insertAt);
}

async function reloadReaderAtPage(reader, pageIndex) {
  try {
    await reader.reload();
    await reader.navigate({ pageIndex });
  }
  catch (e) {
    // Ignore reload failures; file is already updated on disk.
  }
}

async function duplicateCurrentPaperPage(reader) {
  let item = reader?._item;
  let pageIndex = getReaderPageIndex(reader);
  let result = await duplicatePaperPage(item, pageIndex);
  await reloadReaderAtPage(reader, result.pageIndex);
}

async function moveCurrentPaperPage(reader, direction) {
  let item = reader?._item;
  let pageIndex = getReaderPageIndex(reader);
  let result = await movePaperPage(item, pageIndex, pageIndex + direction);
  await reloadReaderAtPage(reader, result.pageIndex);
}

async function deleteCurrentPaperPage(reader) {
  let item = reader?._item;
  let pageIndex = getReaderPageIndex(reader);
  let confirmed = promptYesNo(
    "Delete Page?",
    `Delete page ${pageIndex + 1}?\n\nHandwriting and annotations on this page will also be permanently deleted.`
  );
  if (!confirmed) {
    return false;
  }
  let result = await deletePaperPage(item, pageIndex);
  await reloadReaderAtPage(reader, result.pageIndex);
  return true;
}

function createReaderToolbarButton(doc, id, label, title, onClick) {
  let button = doc.createElement("button");
  button.id = id;
  button.type = "button";
  button.textContent = label;
  button.title = title;
  button.className = "global-notebook-reader-control global-notebook-reader-button";
  button.addEventListener("click", async (event) => {
    event.preventDefault();
    button.disabled = true;
    try {
      await onClick();
    }
    catch (e) {
      Zotero.logError(e);
      alertError(e.message || String(e));
    }
    finally {
      button.disabled = false;
    }
  });
  return button;
}

function createAddPageButton(doc, reader) {
  let button = createReaderToolbarButton(
    doc,
    "global-notebook-reader-toolbar-add-page",
    "+ Add page",
    "Add a page after the current page using the selected paper style",
    async () => {
      try {
        await addPageAfterCurrentPage(reader);
      }
      catch (e) {
        throw new Error(`Failed to add page: ${e.message || String(e)}`);
      }
    }
  );
  button.classList.add("global-notebook-reader-primary");
  return button;
}

function applyReaderControlStyle(element, width = "auto") {
  element.classList.add("global-notebook-reader-control");
  element.style.width = width;
  return element;
}

function ensureReaderToolbarStyles(doc) {
  if (doc.getElementById("global-notebook-reader-styles")) {
    return;
  }

  let style = doc.createElement("style");
  style.id = "global-notebook-reader-styles";
  style.textContent = `
    #global-notebook-reader-controls {
      display: flex;
      align-items: center;
      gap: 5px;
      min-width: 0;
      margin-inline-start: 8px;
      padding: 3px;
      border: 1px solid rgba(127, 127, 127, .24);
      border-radius: 9px;
      background: rgba(127, 127, 127, .10);
      box-shadow: inset 0 1px 0 rgba(255, 255, 255, .05);
    }
    #global-notebook-reader-controls .global-notebook-reader-badge {
      display: inline-flex;
      align-items: center;
      gap: 7px;
      min-width: 0;
      padding: 0 7px 0 5px;
      color: var(--fill-primary, currentColor);
      font-size: 12px;
      font-weight: 600;
      line-height: 28px;
      white-space: nowrap;
    }
    #global-notebook-reader-controls .global-notebook-reader-badge::before {
      width: 7px;
      height: 7px;
      flex: 0 0 7px;
      border-radius: 2px;
      background: var(--accent-blue, #4f7fe8);
      box-shadow: 0 0 0 2px rgba(79, 127, 232, .16);
      content: "";
    }
    #global-notebook-reader-controls .global-notebook-reader-badge[data-kind="scratch"]::before {
      background: #d98c3f;
      box-shadow: 0 0 0 2px rgba(217, 140, 63, .16);
    }
    #global-notebook-reader-controls .global-notebook-reader-control {
      box-sizing: border-box;
      height: 28px;
      padding: 0 9px;
      border: 1px solid rgba(127, 127, 127, .30);
      border-radius: 6px;
      background: rgba(127, 127, 127, .10);
      color: var(--fill-primary, currentColor);
      font: inherit;
      font-size: 12px;
      line-height: 26px;
      white-space: nowrap;
    }
    #global-notebook-reader-controls select.global-notebook-reader-control {
      padding-inline: 8px 24px;
      cursor: pointer;
    }
    #global-notebook-reader-controls button.global-notebook-reader-button {
      cursor: pointer;
      transition: background-color 90ms ease, border-color 90ms ease, opacity 90ms ease;
    }
    #global-notebook-reader-controls button.global-notebook-reader-button:hover:not(:disabled) {
      border-color: rgba(127, 127, 127, .48);
      background: rgba(127, 127, 127, .20);
    }
    #global-notebook-reader-controls button.global-notebook-reader-button:focus-visible,
    #global-notebook-reader-controls select.global-notebook-reader-control:focus-visible {
      outline: 2px solid var(--accent-blue, #4f7fe8);
      outline-offset: 1px;
    }
    #global-notebook-reader-controls button.global-notebook-reader-primary {
      border-color: transparent;
      background: var(--accent-blue, #4f7fe8);
      color: #fff;
      font-weight: 600;
    }
    #global-notebook-reader-controls button.global-notebook-reader-primary:hover:not(:disabled) {
      border-color: transparent;
      background: var(--accent-blue-hover, #5c8bf0);
    }
    #global-notebook-reader-controls .global-notebook-reader-control:disabled {
      cursor: default;
      opacity: .46;
    }
    #global-notebook-reader-page-menu {
      position: absolute;
      top: 34px;
      right: 0;
      z-index: 10000;
      display: none;
      flex-direction: column;
      gap: 2px;
      min-width: 208px;
      padding: 7px;
      border: 1px solid rgba(127, 127, 127, .30);
      border-radius: 10px;
      background: var(--material-background, Canvas);
      color: var(--fill-primary, CanvasText);
      box-shadow: 0 10px 30px rgba(0, 0, 0, .28);
    }
    #global-notebook-reader-page-menu .global-notebook-page-menu-status {
      padding: 5px 9px 7px;
      color: var(--fill-secondary, rgba(127, 127, 127, .95));
      font-size: 11px;
      font-weight: 600;
      letter-spacing: .02em;
    }
    #global-notebook-reader-page-menu .global-notebook-page-menu-action {
      display: flex;
      align-items: center;
      gap: 9px;
      width: 100%;
      height: 31px;
      padding: 0 9px;
      border: 0;
      border-radius: 6px;
      background: transparent;
      color: inherit;
      font: inherit;
      font-size: 12px;
      text-align: left;
      white-space: nowrap;
      cursor: pointer;
    }
    #global-notebook-reader-page-menu .global-notebook-page-menu-action:hover:not(:disabled) {
      background: rgba(127, 127, 127, .18);
    }
    #global-notebook-reader-page-menu .global-notebook-page-menu-action:disabled {
      cursor: default;
      opacity: .40;
    }
    #global-notebook-reader-page-menu .global-notebook-page-menu-action[data-danger="true"] {
      color: #df5656;
    }
    #global-notebook-reader-page-menu .global-notebook-page-menu-icon {
      width: 16px;
      color: var(--fill-secondary, currentColor);
      font-size: 14px;
      text-align: center;
    }
    #global-notebook-reader-page-menu .global-notebook-page-menu-divider {
      height: 1px;
      margin: 4px 5px;
      background: rgba(127, 127, 127, .24);
    }
  `;
  (doc.head || doc.documentElement).appendChild(style);
}

function createPaperStyleSelect(doc) {
  let select = doc.createElement("select");
  select.id = "global-notebook-reader-paper-style";
  select.title = "Paper style for new pages";
  select.setAttribute("aria-label", "Paper style for new pages");
  applyReaderControlStyle(select, "82px");
  for (let style of PAPER_STYLES) {
    let option = doc.createElement("option");
    option.value = style;
    option.textContent = PAPER_STYLE_LABELS[style];
    select.appendChild(option);
  }
  select.value = getPaperStylePref();
  select.addEventListener("change", () => {
    setPaperStylePref(select.value);
  });
  select.style.cursor = "pointer";
  return select;
}

function createPageActionsControl(doc, reader) {
  let wrapper = doc.createElement("div");
  wrapper.style.cssText = "position:relative;display:flex;align-items:center";

  let menu = doc.createElement("div");
  menu.id = "global-notebook-reader-page-menu";
  menu.setAttribute("role", "menu");
  menu.style.display = "none";

  let status = doc.createElement("div");
  status.className = "global-notebook-page-menu-status";
  status.textContent = "Current page";
  menu.appendChild(status);

  let actionButtons = [];
  function appendAction(label, handler, options = {}) {
    let button = doc.createElement("button");
    button.type = "button";
    button.setAttribute("role", "menuitem");
    button.className = "global-notebook-page-menu-action";
    if (options.danger) {
      button.dataset.danger = "true";
    }
    let icon = doc.createElement("span");
    icon.className = "global-notebook-page-menu-icon";
    icon.setAttribute("aria-hidden", "true");
    icon.textContent = options.icon || "";
    let text = doc.createElement("span");
    text.textContent = label;
    button.appendChild(icon);
    button.appendChild(text);
    button.addEventListener("click", async (event) => {
      event.preventDefault();
      event.stopPropagation();
      setMenuOpen(false);
      for (let actionButton of actionButtons) {
        actionButton.disabled = true;
      }
      try {
        await handler();
      }
      catch (e) {
        Zotero.logError(e);
        alertError(e.message || String(e));
      }
      finally {
        for (let actionButton of actionButtons) {
          actionButton.disabled = false;
        }
      }
    });
    actionButtons.push(button);
    menu.appendChild(button);
    return button;
  }

  let duplicateButton = appendAction("Duplicate page", () => {
    return duplicateCurrentPaperPage(reader);
  }, { icon: "⧉" });
  let earlierButton = appendAction("Move page earlier", () => {
    return moveCurrentPaperPage(reader, -1);
  }, { icon: "↑" });
  let laterButton = appendAction("Move page later", () => {
    return moveCurrentPaperPage(reader, 1);
  }, { icon: "↓" });
  let divider = doc.createElement("div");
  divider.className = "global-notebook-page-menu-divider";
  menu.appendChild(divider);
  let deleteButton = appendAction("Delete page…", () => {
    return deleteCurrentPaperPage(reader);
  }, { danger: true, icon: "−" });

  async function refreshPageStatus() {
    let pageIndex = getReaderPageIndex(reader);
    let pageCount = await getPaperPageCount(reader?._item);
    status.textContent = `Page ${pageIndex + 1} of ${pageCount}`;
    menuButton.textContent = `Page ${pageIndex + 1} of ${pageCount} ▾`;
    duplicateButton.disabled = pageCount < 1;
    earlierButton.disabled = pageIndex <= 0;
    laterButton.disabled = pageIndex >= pageCount - 1;
    deleteButton.disabled = pageCount <= 1;
  }

  function setMenuOpen(open) {
    menu.style.display = open ? "flex" : "none";
    menuButton.setAttribute("aria-expanded", open ? "true" : "false");
  }

  let menuButton = createReaderToolbarButton(
    doc,
    "global-notebook-reader-toolbar-pages",
    "Page ▾",
    "Manage the current page",
    async () => {
      let opening = menu.style.display === "none";
      setMenuOpen(opening);
      if (!opening) {
        return;
      }
      await refreshPageStatus();
    }
  );
  menuButton.setAttribute("aria-haspopup", "menu");
  menuButton.setAttribute("aria-expanded", "false");
  doc.addEventListener?.("click", (event) => {
    if (!wrapper.contains?.(event.target)) {
      setMenuOpen(false);
    }
  });
  doc.addEventListener?.("keydown", (event) => {
    if (event.key === "Escape") {
      setMenuOpen(false);
    }
  });

  wrapper.appendChild(menuButton);
  wrapper.appendChild(menu);
  void refreshPageStatus().catch((e) => Zotero.logError(e));
  return wrapper;
}

async function populateNotebookSelect(select, currentItem) {
  let notebooks = await getNotebookCandidates();
  let titleCounts = new Map();
  for (let notebook of notebooks) {
    let title = getNotebookDisplayTitle(notebook);
    titleCounts.set(title, (titleCounts.get(title) || 0) + 1);
  }

  while (select.firstChild) {
    select.removeChild(select.firstChild);
  }
  select._globalNotebookItems = new Map();
  for (let notebook of notebooks) {
    let title = getNotebookDisplayTitle(notebook);
    let option = select.ownerDocument.createElement("option");
    option.value = String(notebook.id);
    option.textContent = titleCounts.get(title) > 1 ? `${title} · ${notebook.key}` : title;
    select.appendChild(option);
    select._globalNotebookItems.set(String(notebook.id), notebook);
  }
  let newOption = select.ownerDocument.createElement("option");
  newOption.value = "new-notebook";
  newOption.textContent = "＋ New Notebook…";
  select.appendChild(newOption);
  select.value = String(currentItem.id);
  select.disabled = false;
}

async function renderReaderToolbar(event) {
  let { reader, doc, append } = event;
  if (!doc || !append || doc.getElementById("global-notebook-reader-controls")) {
    return;
  }

  let item = reader?._item;
  let scratchpad = isScratchpadAttachment(item);
  let notebook = isNotebookAttachment(item);
  if (!scratchpad && !notebook) {
    return;
  }

  ensureReaderToolbarStyles(doc);

  let controls = doc.createElement("div");
  controls.id = "global-notebook-reader-controls";

  let badge = doc.createElement("span");
  badge.className = "global-notebook-reader-badge";
  badge.dataset.kind = scratchpad ? "scratch" : "notebook";
  controls.appendChild(badge);

  if (scratchpad) {
    let dateKey = getScratchpadDateKey(getNotebookParent(item)) || getLocalDateKey();
    badge.textContent = `Scratch · ${dateKey}`;
    badge.title = getNotebookDisplayTitle(item);
    controls.appendChild(createPaperStyleSelect(doc));
    controls.appendChild(createAddPageButton(doc, reader));
    controls.appendChild(createPageActionsControl(doc, reader));
    append(controls);
    return;
  }

  badge.textContent = "Notebook";
  badge.title = getNotebookDisplayTitle(item);
  if (reader.tabID) {
    state.readerTabIDs.add(String(reader.tabID));
    applySyncPausePolicy();
  }

  let select = doc.createElement("select");
  select.id = "global-notebook-reader-select";
  select.title = "Switch notebook";
  select.setAttribute("aria-label", "Switch notebook");
  applyReaderControlStyle(select, "140px");
  select.style.maxWidth = "18vw";
  select.style.minWidth = "90px";
  let loadingOption = doc.createElement("option");
  loadingOption.textContent = "Loading notebooks…";
  select.appendChild(loadingOption);
  select.disabled = true;
  select.addEventListener("focus", () => {
    void populateNotebookSelect(select, item).catch((e) => Zotero.logError(e));
  });
  select.addEventListener("change", async () => {
    if (select.value === "new-notebook") {
      select.value = String(item.id);
      await handleCreateNewNotebook();
      return;
    }
    let selected = select._globalNotebookItems?.get(select.value);
    if (selected && selected.id !== item.id) {
      await openNotebookItem(selected);
    }
  });
  controls.appendChild(select);

  controls.appendChild(createPaperStyleSelect(doc));
  controls.appendChild(createAddPageButton(doc, reader));
  controls.appendChild(createPageActionsControl(doc, reader));

  append(controls);
  await populateNotebookSelect(select, item);
}

async function injectExistingReaderToolbar(reader) {
  if (typeof reader?._waitForReader === "function") {
    await reader._waitForReader();
  }
  let doc = reader?._iframeWindow?.document;
  if (!doc || doc.getElementById("global-notebook-reader-controls")) {
    return;
  }

  let customSections = doc.querySelector(".toolbar .end > .custom-sections");
  if (!customSections) {
    return;
  }
  let section = doc.createElement("div");
  section.className = "section";
  customSections.appendChild(section);
  await renderReaderToolbar({
    reader,
    doc,
    append(...nodes) {
      section.append(...nodes);
    }
  });
  if (!section.firstChild) {
    section.remove();
  }
}

async function injectExistingReaderToolbars() {
  let readers = Zotero.Reader?._readers;
  if (!Array.isArray(readers)) {
    return;
  }
  for (let reader of readers) {
    try {
      await injectExistingReaderToolbar(reader);
    }
    catch (e) {
      Zotero.logError(e);
    }
  }
}

function removeReaderToolbarControls() {
  let readers = Zotero.Reader?._readers;
  if (!Array.isArray(readers)) {
    return;
  }
  for (let reader of readers) {
    let controls = reader?._iframeWindow?.document
      ?.getElementById("global-notebook-reader-controls");
    let section = controls?.closest?.(".section");
    if (section) {
      section.remove();
    }
    else {
      controls?.remove?.();
    }
  }
}

function registerReaderToolbarButton() {
  if (state.readerToolbarHandler) {
    return true;
  }
  if (typeof Zotero.Reader?.registerEventListener !== "function") {
    return false;
  }

  state.readerToolbarHandler = async (event) => {
    try {
      await renderReaderToolbar(event);
    }
    catch (e) {
      Zotero.logError(e);
    }
  };

  Zotero.Reader.registerEventListener(
    "renderToolbar",
    state.readerToolbarHandler,
    ADDON_ID
  );
  void injectExistingReaderToolbars();
  return true;
}

function unregisterReaderToolbarButton() {
  if (!state.readerToolbarHandler) {
    return;
  }
  try {
    Zotero.Reader?.unregisterEventListener?.("renderToolbar", state.readerToolbarHandler);
  }
  catch (e) {
    // Ignore.
  }
  removeReaderToolbarControls();
  state.readerToolbarHandler = null;
}

function snapshotAndPauseSync() {
  if (state.syncPausedByPlugin) {
    return;
  }

  state.syncSnapshot = {};
  for (let pref of SYNC_PREFS) {
    state.syncSnapshot[pref] = {
      hadUserValue: Services.prefs.prefHasUserValue(pref),
      value: getBoolPref(pref, false)
    };
    Services.prefs.setBoolPref(pref, false);
  }
  state.syncPausedByPlugin = true;
  updateSyncPausedIndicators();
}

function restoreSyncFromSnapshot() {
  if (!state.syncPausedByPlugin || !state.syncSnapshot) {
    return;
  }

  for (let pref of SYNC_PREFS) {
    let snap = state.syncSnapshot[pref];
    if (!snap) {
      continue;
    }
    if (snap.hadUserValue) {
      Services.prefs.setBoolPref(pref, snap.value);
    }
    else {
      try {
        Services.prefs.clearUserPref(pref);
      }
      catch (e) {
        Services.prefs.setBoolPref(pref, snap.value);
      }
    }
  }

  state.syncSnapshot = null;
  state.syncPausedByPlugin = false;
  updateSyncPausedIndicators();
}

function isReaderTabMeta(meta) {
  if (!meta || typeof meta !== "object") {
    return false;
  }
  return meta.type === "reader"
    || meta.tabType === "reader"
    || meta.state?.type === "reader"
    || meta.data?.type === "reader";
}

function applySyncPausePolicy() {
  let pauseEnabled = getBoolPref(PREF_PAUSE_SYNC_WHILE_OPEN, false);
  if (!pauseEnabled) {
    restoreSyncFromSnapshot();
    return;
  }

  if (state.readerTabIDs.size > 0) {
    snapshotAndPauseSync();
  }
  else {
    restoreSyncFromSnapshot();
  }
}

function handleTabNotify(event, type, ids, extraData) {
  if (type !== "tab" || !Array.isArray(ids)) {
    return;
  }

  let changed = false;
  for (let id of ids) {
    let tabID = String(id);
    let meta = extraData?.[id] || extraData?.[tabID] || null;
    if (event === "add" && isReaderTabMeta(meta)) {
      let itemID = Number(meta?.itemID);
      let item = Number.isInteger(itemID) ? Zotero.Items.get(itemID) : null;
      if (isNotebookAttachment(item) && !state.readerTabIDs.has(tabID)) {
        state.readerTabIDs.add(tabID);
        changed = true;
      }
      continue;
    }
    if (event === "close" && state.readerTabIDs.has(tabID)) {
      state.readerTabIDs.delete(tabID);
      changed = true;
    }
  }

  if (changed) {
    applySyncPausePolicy();
  }
}

function registerTabObserver() {
  if (state.tabObserverID) {
    return true;
  }
  if (typeof Zotero.Notifier?.registerObserver !== "function") {
    return false;
  }

  for (let reader of Zotero.Reader?._readers || []) {
    if (reader.tabID && isNotebookAttachment(reader._item)) {
      state.readerTabIDs.add(String(reader.tabID));
    }
  }
  applySyncPausePolicy();

  state.tabObserverID = Zotero.Notifier.registerObserver({
    notify(event, type, ids, extraData) {
      try {
        handleTabNotify(event, type, ids, extraData);
      }
      catch (e) {
        Zotero.logError(e);
      }
    }
  }, ["tab"], "global-notebook-tab-observer");
  return true;
}

function unregisterTabObserver() {
  if (!state.tabObserverID) {
    return;
  }
  try {
    Zotero.Notifier.unregisterObserver(state.tabObserverID);
  }
  catch (e) {
    // Ignore.
  }
  state.tabObserverID = null;
}

function refreshVisibleNotebookLibraryPanels() {
  for (let win of state.windows) {
    let panel = win?.document?.getElementById("global-notebook-library-panel");
    if (!panel || !["open", "showing"].includes(panel.state)) {
      continue;
    }
    void refreshNotebookLibraryPanel(win.document, panel).catch((e) => Zotero.logError(e));
  }
}

function registerItemObserver() {
  if (state.itemObserverID) {
    return true;
  }
  if (typeof Zotero.Notifier?.registerObserver !== "function") {
    return false;
  }
  state.itemObserverID = Zotero.Notifier.registerObserver({
    async notify(event, type, ids) {
      if (type !== "item" || !Array.isArray(ids)) {
        return;
      }
      if (["delete", "trash"].includes(event)) {
        for (let trackedItem of [
          { id: getNotebookItemIDPref(), clear: clearNotebookItemIDPref },
          { id: getScratchpadItemIDPref(), clear: clearScratchpadItemIDPref }
        ]) {
          if (!trackedItem.id) {
            continue;
          }
          if (ids.includes(trackedItem.id)) {
            trackedItem.clear();
            continue;
          }

          try {
            let current = await Zotero.Items.getAsync(trackedItem.id);
            if (!current || current.deleted) {
              trackedItem.clear();
              continue;
            }
            if (current.parentID && ids.includes(current.parentID)) {
              trackedItem.clear();
            }
          }
          catch (e) {
            trackedItem.clear();
          }
        }
      }
      refreshVisibleNotebookLibraryPanels();
    }
  }, ["item"], "global-notebook-item-observer");
  return true;
}

function unregisterItemObserver() {
  if (!state.itemObserverID) {
    return;
  }
  try {
    Zotero.Notifier.unregisterObserver(state.itemObserverID);
  }
  catch (e) {
    // Ignore.
  }
  state.itemObserverID = null;
}

function showStatusInWindow(win) {
  let indicator = win.document.getElementById("global-notebook-sync-indicator");
  if (!indicator) {
    return;
  }

  let shouldShow = state.syncPausedByPlugin;
  indicator.hidden = !shouldShow;
  indicator.textContent = "Sync paused (notebook open)";
}

function updateSyncPausedIndicators() {
  for (let win of state.windows) {
    if (!win.closed) {
      showStatusInWindow(win);
    }
  }
}

async function handleOpenScratchpad() {
  if (state.scratchpadPromise) {
    return state.scratchpadPromise;
  }

  state.scratchpadPromise = (async () => {
    let item;
    try {
      item = await createScratchpadItem();
    }
    catch (e) {
      Zotero.logError(e);
      alertError(`Failed to create Scratch Paper: ${e.message || String(e)}`);
      return;
    }

    if (item) {
      await openScratchpadItem(item);
    }
  })();
  try {
    return await state.scratchpadPromise;
  }
  finally {
    state.scratchpadPromise = null;
  }
}

async function openScratchpadItem(item) {
  try {
    await markAsScratchpad(item);
    await revealNotebookInLibrary(item);
    await openNotebookInReaderWindow(item);
  }
  catch (e) {
    Zotero.logError(e);
    alertError(`Failed to open Scratch Paper: ${e.message || String(e)}`);
  }
}

async function handleOpenNotebook() {
  let item;
  try {
    item = await ensureNotebookExists();
  }
  catch (e) {
    Zotero.logError(e);
    alertError(`Failed to find notebook: ${e.message || String(e)}`);
    return;
  }

  if (item) {
    await openNotebookItem(item);
  }
}

async function openNotebookItem(item) {
  try {
    await markAsNotebook(item);
    await revealNotebookInLibrary(item);
    await openNotebookInReaderWindow(item);
  }
  catch (e) {
    Zotero.logError(e);
    alertError(`Failed to open notebook: ${e.message || String(e)}`);
  }
}

async function renamePaperItem(item, itemLabel) {
  let parentItem = getNotebookParent(item);
  if (!parentItem) {
    throw new Error(`${itemLabel} PDF must have a parent Zotero item.`);
  }

  let title = promptPaperTitle(getNotebookDisplayTitle(item), `${itemLabel} title:`);
  if (title == null) {
    return false;
  }
  parentItem.setField("title", title);
  await parentItem.saveTx();
  return true;
}

function renameNotebookItem(item) {
  return renamePaperItem(item, "Notebook");
}

async function movePaperToSelectedCollection(item, itemLabel) {
  let parentItem = getNotebookParent(item);
  if (!parentItem) {
    throw new Error(`${itemLabel} PDF must have a parent Zotero item.`);
  }

  let collectionIDs = getSelectedCollectionIDs();
  if (!collectionIDs.length) {
    alertError("Select a Zotero collection first, then choose this command again.");
    return false;
  }
  if (typeof parentItem.setCollections !== "function") {
    throw new Error(`This Zotero version cannot move the ${itemLabel.toLowerCase()} between collections.`);
  }
  parentItem.setCollections(collectionIDs);
  await parentItem.saveTx();
  return true;
}

function moveNotebookToSelectedCollection(item) {
  return movePaperToSelectedCollection(item, "Notebook");
}

async function movePaperItemToTrash(item, displayTitle) {
  let parentItem = getNotebookParent(item);
  let targetItem = parentItem || item;
  let title = String(displayTitle || getNotebookDisplayTitle(item)).trim() || "this item";
  let confirmed = promptYesNo(
    "Move to Zotero Trash?",
    `Move “${title}” and its PDF to Zotero Trash?\n\nYou can restore it from Trash.`
  );
  if (!confirmed) {
    return false;
  }

  if (typeof Zotero.Items.trashTx === "function") {
    await Zotero.Items.trashTx([targetItem.id]);
  }
  else {
    targetItem.deleted = true;
    await targetItem.saveTx();
  }

  if (item.id === getNotebookItemIDPref()) {
    clearNotebookItemIDPref();
  }
  if (item.id === getScratchpadItemIDPref()) {
    clearScratchpadItemIDPref();
  }
  return true;
}

async function handleRenameNotebook(item) {
  try {
    return await renameNotebookItem(item);
  }
  catch (e) {
    Zotero.logError(e);
    alertError(`Failed to rename notebook: ${e.message || String(e)}`);
    return false;
  }
}

async function handleMoveNotebook(item) {
  try {
    return await moveNotebookToSelectedCollection(item);
  }
  catch (e) {
    Zotero.logError(e);
    alertError(`Failed to move notebook: ${e.message || String(e)}`);
    return false;
  }
}

async function handleRenameScratchpad(item) {
  try {
    return await renamePaperItem(item, "Scratch Paper");
  }
  catch (e) {
    Zotero.logError(e);
    alertError(`Failed to rename Scratch Paper: ${e.message || String(e)}`);
    return false;
  }
}

async function handleMoveScratchpad(item) {
  try {
    return await movePaperToSelectedCollection(item, "Scratch Paper");
  }
  catch (e) {
    Zotero.logError(e);
    alertError(`Failed to move Scratch Paper: ${e.message || String(e)}`);
    return false;
  }
}

async function handleMovePaperToTrash(item, displayTitle) {
  try {
    return await movePaperItemToTrash(item, displayTitle);
  }
  catch (e) {
    Zotero.logError(e);
    alertError(`Failed to move item to Trash: ${e.message || String(e)}`);
    return false;
  }
}

async function handleCreateNewNotebook() {
  let item;
  try {
    item = await createNewNotebook();
  }
  catch (e) {
    Zotero.logError(e);
    alertError(`Failed to create notebook: ${e.message || String(e)}`);
    return;
  }

  if (!item) {
    return;
  }

  await openNotebookItem(item);
}

async function handleChooseNotebook() {
  let item;
  try {
    item = promptSelectNotebook(
      await getNotebookCandidates(),
      "Choose a notebook to open:"
    );
  }
  catch (e) {
    Zotero.logError(e);
    alertError(`Failed to list notebooks: ${e.message || String(e)}`);
    return;
  }

  if (!item) {
    return;
  }
  await openNotebookItem(item);
}

async function handleAddPage() {
  try {
    let win = openPromptWindow();
    let tabID = win?.Zotero_Tabs?.selectedID;
    let reader = tabID ? Zotero.Reader.getByTabID(tabID) : null;
    if (!reader) {
      alertError("Open a Global Notebook first.");
      return;
    }
    await addPageAfterCurrentPage(reader);
  }
  catch (e) {
    Zotero.logError(e);
    alertError(`Failed to add page: ${e.message || String(e)}`);
  }
}

function handlePreferences() {
  let defaultCount = getIntPref(PREF_DEFAULT_PAGE_COUNT, 10);
  let count = promptPageCount(defaultCount);
  if (count != null) {
    Services.prefs.setIntPref(PREF_DEFAULT_PAGE_COUNT, count);
  }

  let pauseSync = promptYesNo(
    "Global Notebook",
    "Pause sync while a Global Notebook is open?"
  );
  Services.prefs.setBoolPref(PREF_PAUSE_SYNC_WHILE_OPEN, pauseSync);
  applySyncPausePolicy();

  let askEveryTime = promptYesNo(
    "Global Notebook",
    "Ask for page count every time a new notebook is created?"
  );
  Services.prefs.setBoolPref(PREF_ASK_PAGE_COUNT_EVERY_TIME, askEveryTime);
}

function createUIElement(doc, name) {
  if (typeof doc.createXULElement === "function") {
    return doc.createXULElement(name);
  }
  return doc.createElement(name);
}

function getIconURI(filename) {
  return state.rootURI ? `${state.rootURI}icons/${filename}` : "";
}

function appendMenuItem(doc, popup, label, onCommand, options = {}) {
  let item = createUIElement(doc, "menuitem");
  item.setAttribute("label", label);
  if (options.id) {
    item.id = options.id;
  }
  if (options.disabled) {
    item.setAttribute("disabled", "true");
  }
  if (options.type) {
    item.setAttribute("type", options.type);
  }
  if (options.name) {
    item.setAttribute("name", options.name);
  }
  if (options.checked) {
    item.setAttribute("checked", "true");
  }
  if (options.tooltip) {
    item.setAttribute("tooltiptext", options.tooltip);
  }
  if (options.image) {
    item.setAttribute("image", options.image);
    item.classList?.add?.("menuitem-iconic");
  }
  if (onCommand) {
    item.addEventListener("command", onCommand);
  }
  popup.appendChild(item);
  return item;
}

function appendSubmenu(doc, popup, label, options = {}) {
  let menu = createUIElement(doc, "menu");
  menu.setAttribute("label", label);
  if (options.tooltip) {
    menu.setAttribute("tooltiptext", options.tooltip);
  }
  if (options.image) {
    menu.setAttribute("image", options.image);
    menu.classList?.add?.("menu-iconic");
  }
  let submenu = createUIElement(doc, "menupopup");
  menu.appendChild(submenu);
  popup.appendChild(menu);
  return { menu, popup: submenu };
}

function clearMenu(popup) {
  while (popup.firstChild) {
    popup.removeChild(popup.firstChild);
  }
}

function createHTMLElement(doc, name, className = "", text = "") {
  let element = doc.createElementNS("http://www.w3.org/1999/xhtml", name);
  if (className) {
    element.className = className;
  }
  if (text) {
    element.textContent = text;
  }
  return element;
}

function getCollectionPathLabel(collectionID) {
  let parts = [];
  let seen = new Set();
  let collection = Zotero.Collections?.get?.(collectionID) || null;
  while (collection && !seen.has(collection.id)) {
    seen.add(collection.id);
    parts.unshift(collection.name || "Untitled Collection");
    collection = collection.parentID
      ? Zotero.Collections?.get?.(collection.parentID) || null
      : null;
  }
  return parts.join(" › ");
}

function getPaperLocationLabel(item) {
  let parentItem = getNotebookParent(item);
  let collectionIDs = typeof parentItem?.getCollections === "function"
    ? parentItem.getCollections()
    : [];
  if (!collectionIDs.length) {
    return "My Library";
  }
  let labels = collectionIDs.map(getCollectionPathLabel).filter(Boolean);
  if (!labels.length) {
    return "My Library";
  }
  return labels.length > 1 ? `${labels[0]} +${labels.length - 1}` : labels[0];
}

function getSelectedCollectionLabel() {
  let collectionIDs = getSelectedCollectionIDs();
  if (!collectionIDs.length) {
    return "My Library";
  }
  let labels = collectionIDs.map(getCollectionPathLabel).filter(Boolean);
  return labels.length > 1 ? `${labels[0]} +${labels.length - 1}` : labels[0] || "My Library";
}

function getPaperModifiedLabel(item) {
  let parentItem = getNotebookParent(item);
  let value = parentItem?.dateModified || item?.dateModified || "";
  if (!value) {
    return "";
  }
  let date = null;
  try {
    date = typeof Zotero.Date?.sqlToDate === "function"
      ? Zotero.Date.sqlToDate(value, true)
      : new Date(String(value).replace(" ", "T") + "Z");
  }
  catch (e) {
    return "";
  }
  if (!date || typeof date.getTime !== "function" || Number.isNaN(date.getTime())) {
    return "";
  }
  return date.toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
}

async function loadNotebookLibraryMetadata(items) {
  let targets = new Map();
  for (let item of items) {
    for (let target of [item, getNotebookParent(item)]) {
      if (target?.id && typeof target.loadPrimaryData === "function") {
        targets.set(target.id, target);
      }
    }
  }
  await Promise.all(Array.from(targets.values()).map((target) => target.loadPrimaryData()));
}

function ensureNotebookLibraryStyles(doc) {
  if (doc.getElementById("global-notebook-library-styles")) {
    return;
  }

  let style = createHTMLElement(doc, "style");
  style.id = "global-notebook-library-styles";
  style.textContent = `
    #global-notebook-library-panel {
      --panel-padding: 0;
    }
    #global-notebook-library-panel .global-notebook-library {
      box-sizing: border-box;
      width: 610px;
      max-width: calc(100vw - 32px);
      overflow: hidden;
      border-radius: 12px;
      background: var(--material-background, Canvas);
      color: var(--fill-primary, CanvasText);
      font: menu;
      box-shadow: 0 18px 50px rgba(0, 0, 0, .30);
    }
    #global-notebook-library-panel [hidden] {
      display: none !important;
    }
    #global-notebook-library-panel .global-notebook-library-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 18px 18px 12px;
    }
    #global-notebook-library-panel .global-notebook-library-title {
      margin: 0;
      font-size: 18px;
      font-weight: 700;
      line-height: 1.2;
    }
    #global-notebook-library-panel .global-notebook-library-subtitle {
      margin-top: 4px;
      color: var(--fill-secondary, rgba(127, 127, 127, .95));
      font-size: 11px;
    }
    #global-notebook-library-panel .global-notebook-library-close,
    #global-notebook-library-panel .global-notebook-library-icon-button {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 29px;
      height: 29px;
      padding: 0;
      border: 0;
      border-radius: 7px;
      background: transparent;
      color: inherit;
      font: inherit;
      font-size: 18px;
      cursor: pointer;
    }
    #global-notebook-library-panel .global-notebook-library-close:hover,
    #global-notebook-library-panel .global-notebook-library-icon-button:hover {
      background: rgba(127, 127, 127, .16);
    }
    #global-notebook-library-panel .global-notebook-library-tools {
      display: flex;
      gap: 8px;
      padding: 0 18px 14px;
    }
    #global-notebook-library-panel .global-notebook-library-search,
    #global-notebook-library-panel .global-notebook-create-input,
    #global-notebook-library-panel .global-notebook-create-select {
      box-sizing: border-box;
      height: 32px;
      border: 1px solid rgba(127, 127, 127, .34);
      border-radius: 7px;
      background: rgba(127, 127, 127, .08);
      color: inherit;
      font: inherit;
      font-size: 12px;
      outline: none;
    }
    #global-notebook-library-panel .global-notebook-library-search {
      width: 100%;
      padding: 0 10px;
    }
    #global-notebook-library-panel .global-notebook-library-search:focus,
    #global-notebook-library-panel .global-notebook-create-input:focus,
    #global-notebook-library-panel .global-notebook-create-select:focus {
      border-color: var(--accent-blue, #4f7fe8);
      box-shadow: 0 0 0 2px rgba(79, 127, 232, .18);
    }
    #global-notebook-library-panel .global-notebook-library-scroll {
      max-height: 410px;
      overflow-y: auto;
      padding: 0 10px 8px;
    }
    #global-notebook-library-panel .global-notebook-library-section {
      padding: 0 8px 12px;
    }
    #global-notebook-library-panel .global-notebook-library-section-heading {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 7px 2px;
      color: var(--fill-secondary, rgba(127, 127, 127, .95));
      font-size: 11px;
      font-weight: 700;
      letter-spacing: .02em;
      text-transform: uppercase;
    }
    #global-notebook-library-panel .global-notebook-library-row {
      display: grid;
      grid-template-columns: minmax(0, 1fr) auto;
      align-items: center;
      gap: 10px;
      min-height: 52px;
      margin: 3px 0;
      padding: 5px 7px 5px 5px;
      border: 1px solid transparent;
      border-radius: 9px;
    }
    #global-notebook-library-panel .global-notebook-library-row:hover {
      border-color: rgba(127, 127, 127, .18);
      background: rgba(127, 127, 127, .07);
    }
    #global-notebook-library-panel .global-notebook-library-main {
      display: grid;
      grid-template-columns: 34px minmax(0, 1fr);
      align-items: center;
      gap: 9px;
      min-width: 0;
      padding: 0;
      border: 0;
      background: transparent;
      color: inherit;
      font: inherit;
      text-align: left;
      cursor: pointer;
    }
    #global-notebook-library-panel .global-notebook-library-paper-icon {
      display: flex;
      align-items: center;
      justify-content: center;
      width: 32px;
      height: 38px;
      border: 1px solid rgba(127, 127, 127, .26);
      border-radius: 6px;
      background: rgba(79, 127, 232, .12);
    }
    #global-notebook-library-panel .global-notebook-library-paper-icon[data-kind="scratch"] {
      background: rgba(217, 140, 63, .13);
    }
    #global-notebook-library-panel .global-notebook-library-paper-icon img {
      width: 19px;
      height: 19px;
    }
    #global-notebook-library-panel .global-notebook-library-copy {
      min-width: 0;
    }
    #global-notebook-library-panel .global-notebook-library-name {
      display: flex;
      align-items: center;
      gap: 7px;
      min-width: 0;
      font-size: 13px;
      font-weight: 600;
    }
    #global-notebook-library-panel .global-notebook-library-name-text {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    #global-notebook-library-panel .global-notebook-library-active {
      flex: 0 0 auto;
      padding: 2px 6px;
      border-radius: 999px;
      background: rgba(79, 127, 232, .15);
      color: var(--accent-blue, #4f7fe8);
      font-size: 9px;
      font-weight: 700;
      text-transform: uppercase;
    }
    #global-notebook-library-panel .global-notebook-library-meta {
      overflow: hidden;
      margin-top: 4px;
      color: var(--fill-secondary, rgba(127, 127, 127, .95));
      font-size: 10px;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    #global-notebook-library-panel .global-notebook-library-actions {
      display: flex;
      align-items: center;
      gap: 3px;
    }
    #global-notebook-library-panel .global-notebook-library-action {
      height: 27px;
      padding: 0 7px;
      border: 1px solid transparent;
      border-radius: 6px;
      background: transparent;
      color: var(--fill-secondary, currentColor);
      font: inherit;
      font-size: 10px;
      cursor: pointer;
    }
    #global-notebook-library-panel .global-notebook-library-action:hover:not(:disabled) {
      border-color: rgba(127, 127, 127, .22);
      background: rgba(127, 127, 127, .13);
      color: var(--fill-primary, currentColor);
    }
    #global-notebook-library-panel .global-notebook-library-action[data-danger="true"]:hover:not(:disabled) {
      border-color: rgba(220, 70, 70, .24);
      background: rgba(220, 70, 70, .12);
      color: #df5656;
    }
    #global-notebook-library-panel .global-notebook-library-action:disabled {
      opacity: .45;
      cursor: default;
    }
    #global-notebook-library-panel .global-notebook-library-empty {
      padding: 16px 8px;
      color: var(--fill-secondary, rgba(127, 127, 127, .95));
      font-size: 12px;
      text-align: center;
    }
    #global-notebook-library-panel .global-notebook-library-footer {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 12px 18px 16px;
      border-top: 1px solid rgba(127, 127, 127, .18);
    }
    #global-notebook-library-panel .global-notebook-library-footer > .global-notebook-library-subtitle {
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    #global-notebook-library-panel .global-notebook-library-button {
      height: 31px;
      padding: 0 11px;
      border: 1px solid rgba(127, 127, 127, .28);
      border-radius: 7px;
      background: rgba(127, 127, 127, .10);
      color: inherit;
      font: inherit;
      font-size: 11px;
      font-weight: 600;
      white-space: nowrap;
      cursor: pointer;
    }
    #global-notebook-library-panel .global-notebook-library-button:hover:not(:disabled) {
      background: rgba(127, 127, 127, .18);
    }
    #global-notebook-library-panel .global-notebook-library-button[data-primary="true"] {
      border-color: transparent;
      background: var(--accent-blue, #4f7fe8);
      color: #fff;
    }
    #global-notebook-library-panel .global-notebook-library-button[data-primary="true"]:hover:not(:disabled) {
      background: var(--accent-blue-hover, #5c8bf0);
    }
    #global-notebook-library-panel .global-notebook-create-view {
      padding: 0 18px 18px;
    }
    #global-notebook-library-panel .global-notebook-create-card {
      padding: 15px;
      border: 1px solid rgba(127, 127, 127, .22);
      border-radius: 10px;
      background: rgba(127, 127, 127, .06);
    }
    #global-notebook-library-panel .global-notebook-create-label {
      display: block;
      margin-bottom: 6px;
      color: var(--fill-secondary, currentColor);
      font-size: 10px;
      font-weight: 700;
      text-transform: uppercase;
    }
    #global-notebook-library-panel .global-notebook-create-input,
    #global-notebook-library-panel .global-notebook-create-select {
      width: 100%;
      padding: 0 9px;
    }
    #global-notebook-library-panel .global-notebook-create-grid {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 10px;
      margin-top: 12px;
    }
    #global-notebook-library-panel .global-notebook-create-location {
      margin-top: 13px;
      color: var(--fill-secondary, rgba(127, 127, 127, .95));
      font-size: 11px;
    }
    #global-notebook-library-panel .global-notebook-create-actions {
      display: flex;
      justify-content: flex-end;
      gap: 7px;
      margin-top: 15px;
    }
  `;
  (doc.head || doc.documentElement).appendChild(style);
}

function setNotebookCreateView(panel, visible) {
  let root = panel?._globalNotebookRoot;
  if (!root) {
    return;
  }
  root._libraryView.hidden = visible;
  root._createView.hidden = !visible;
  root._subtitle.textContent = visible ? "Create a notebook" : "All notebook pages remain inside Zotero";
  if (visible) {
    root._createTitle.value = "Global Notebook";
    root._createPages.value = String(getIntPref(PREF_DEFAULT_PAGE_COUNT, 10));
    root._createStyle.value = getPaperStylePref();
    root._createLocation.textContent = `Save in: ${getSelectedCollectionLabel()}`;
    root._createTitle.focus();
    root._createTitle.select();
  }
}

function filterNotebookLibraryPanel(panel) {
  let root = panel?._globalNotebookRoot;
  if (!root) {
    return;
  }
  let query = String(root._search.value || "").trim().toLocaleLowerCase();
  for (let section of root._list.querySelectorAll(".global-notebook-library-section")) {
    let visibleCount = 0;
    for (let row of section.querySelectorAll(".global-notebook-library-row")) {
      row.hidden = !!query && !row.dataset.search.includes(query);
      if (!row.hidden) {
        visibleCount++;
      }
    }
    let empty = section.querySelector(".global-notebook-library-empty");
    if (empty) {
      empty.hidden = visibleCount > 0;
      empty.textContent = query ? "No matching items" : empty.dataset.defaultText;
    }
  }
}

function createNotebookLibraryAction(doc, label, title, handler, options = {}) {
  let button = createHTMLElement(doc, "button", "global-notebook-library-action", label);
  button.type = "button";
  button.title = title;
  if (options.danger) {
    button.dataset.danger = "true";
  }
  button.addEventListener("click", async (event) => {
    event.preventDefault();
    event.stopPropagation();
    button.disabled = true;
    try {
      await handler();
    }
    catch (e) {
      Zotero.logError(e);
      alertError(e.message || String(e));
    }
    finally {
      button.disabled = false;
    }
  });
  return button;
}

function appendNotebookLibrarySection(doc, panel, list, heading, items, options = {}) {
  let section = createHTMLElement(doc, "section", "global-notebook-library-section");
  let headingRow = createHTMLElement(doc, "div", "global-notebook-library-section-heading");
  headingRow.appendChild(createHTMLElement(doc, "span", "", heading));
  headingRow.appendChild(createHTMLElement(doc, "span", "", String(items.length)));
  section.appendChild(headingRow);

  for (let item of items) {
    let title = getNotebookDisplayTitle(item);
    let location = getPaperLocationLabel(item);
    let modified = getPaperModifiedLabel(item);
    let row = createHTMLElement(doc, "div", "global-notebook-library-row");
    row.dataset.search = `${title} ${location}`.toLocaleLowerCase();

    let main = createHTMLElement(doc, "button", "global-notebook-library-main");
    main.type = "button";
    main.title = `Open ${title}`;
    main.addEventListener("click", () => {
      panel.hidePopup?.();
      void (options.scratchpad ? openScratchpadItem(item) : openNotebookItem(item));
    });

    let icon = createHTMLElement(doc, "span", "global-notebook-library-paper-icon");
    icon.dataset.kind = options.scratchpad ? "scratch" : "notebook";
    let image = createHTMLElement(doc, "img");
    image.src = getIconURI(options.scratchpad ? "paper.svg" : "notebook.svg");
    image.alt = "";
    icon.appendChild(image);
    main.appendChild(icon);

    let copy = createHTMLElement(doc, "span", "global-notebook-library-copy");
    let name = createHTMLElement(doc, "span", "global-notebook-library-name");
    name.appendChild(createHTMLElement(doc, "span", "global-notebook-library-name-text", title));
    if (!options.scratchpad && item.id === getNotebookItemIDPref()) {
      name.appendChild(createHTMLElement(doc, "span", "global-notebook-library-active", "Active"));
    }
    copy.appendChild(name);
    let metaParts = [];
    if (modified) {
      metaParts.push(`Updated ${modified}`);
    }
    metaParts.push(location);
    copy.appendChild(createHTMLElement(doc, "span", "global-notebook-library-meta", metaParts.join(" · ")));
    main.appendChild(copy);
    row.appendChild(main);

    let actions = createHTMLElement(doc, "div", "global-notebook-library-actions");
    actions.appendChild(createNotebookLibraryAction(doc, "Rename", `Rename ${title}`, async () => {
      let changed = options.scratchpad
        ? await handleRenameScratchpad(item)
        : await handleRenameNotebook(item);
      if (changed) {
        await refreshNotebookLibraryPanel(doc, panel);
      }
    }));
    actions.appendChild(createNotebookLibraryAction(doc, "Move", `Move ${title} to the selected collection`, async () => {
      let changed = options.scratchpad
        ? await handleMoveScratchpad(item)
        : await handleMoveNotebook(item);
      if (changed) {
        await refreshNotebookLibraryPanel(doc, panel);
      }
    }));
    actions.appendChild(createNotebookLibraryAction(doc, "Trash", `Move ${title} to Zotero Trash`, async () => {
      let changed = await handleMovePaperToTrash(item, title);
      if (changed) {
        await refreshNotebookLibraryPanel(doc, panel);
      }
    }, { danger: true }));
    row.appendChild(actions);
    section.appendChild(row);
  }

  let empty = createHTMLElement(doc, "div", "global-notebook-library-empty");
  empty.dataset.defaultText = options.emptyText || "No items yet";
  empty.textContent = empty.dataset.defaultText;
  empty.hidden = items.length > 0;
  section.appendChild(empty);
  list.appendChild(section);
}

async function refreshNotebookLibraryPanel(doc, panel) {
  let root = panel?._globalNotebookRoot;
  if (!root) {
    return;
  }
  let refreshToken = (panel._globalNotebookRefreshToken || 0) + 1;
  panel._globalNotebookRefreshToken = refreshToken;
  root._list.replaceChildren(createHTMLElement(doc, "div", "global-notebook-library-empty", "Loading notebooks…"));
  root._location.textContent = `New notebooks save in ${getSelectedCollectionLabel()}`;

  let notebooks;
  let scratchpads;
  try {
    [notebooks, scratchpads] = await Promise.all([
      getNotebookCandidates(),
      getScratchpadCandidates()
    ]);
    await loadNotebookLibraryMetadata([...notebooks, ...scratchpads]);
  }
  catch (e) {
    if (panel._globalNotebookRefreshToken === refreshToken) {
      root._list.replaceChildren(createHTMLElement(doc, "div", "global-notebook-library-empty", "Notebooks could not be loaded"));
    }
    throw e;
  }
  if (panel._globalNotebookRefreshToken !== refreshToken) {
    return;
  }

  root._list.replaceChildren();
  appendNotebookLibrarySection(doc, panel, root._list, "Notebooks", notebooks, {
    emptyText: "No notebooks yet"
  });
  appendNotebookLibrarySection(doc, panel, root._list, "Scratch Papers", scratchpads, {
    scratchpad: true,
    emptyText: "No Scratch Papers yet"
  });
  filterNotebookLibraryPanel(panel);
}

function createNotebookLibraryPanel(doc, anchor) {
  let existing = doc.getElementById("global-notebook-library-panel");
  if (existing) {
    return existing;
  }
  ensureNotebookLibraryStyles(doc);

  let panel = createUIElement(doc, "panel");
  panel.id = "global-notebook-library-panel";
  panel.setAttribute("type", "arrow");
  panel.setAttribute("noautofocus", "true");
  panel.setAttribute("consumeoutsideclicks", "false");

  let root = createHTMLElement(doc, "div", "global-notebook-library");
  panel._globalNotebookRoot = root;

  let header = createHTMLElement(doc, "header", "global-notebook-library-header");
  let headingCopy = createHTMLElement(doc, "div");
  headingCopy.appendChild(createHTMLElement(doc, "h2", "global-notebook-library-title", "Notebooks"));
  root._subtitle = createHTMLElement(doc, "div", "global-notebook-library-subtitle", "All notebook pages remain inside Zotero");
  headingCopy.appendChild(root._subtitle);
  header.appendChild(headingCopy);
  let closeButton = createHTMLElement(doc, "button", "global-notebook-library-close", "×");
  closeButton.type = "button";
  closeButton.title = "Close";
  closeButton.setAttribute("aria-label", "Close notebook library");
  closeButton.addEventListener("click", () => panel.hidePopup?.());
  header.appendChild(closeButton);
  root.appendChild(header);

  root._libraryView = createHTMLElement(doc, "div");
  let tools = createHTMLElement(doc, "div", "global-notebook-library-tools");
  root._search = createHTMLElement(doc, "input", "global-notebook-library-search");
  root._search.type = "search";
  root._search.placeholder = "Search notebooks and Scratch Papers";
  root._search.setAttribute("aria-label", "Search notebooks and Scratch Papers");
  root._search.addEventListener("input", () => filterNotebookLibraryPanel(panel));
  tools.appendChild(root._search);
  root._libraryView.appendChild(tools);

  root._list = createHTMLElement(doc, "div", "global-notebook-library-scroll");
  root._libraryView.appendChild(root._list);

  let footer = createHTMLElement(doc, "footer", "global-notebook-library-footer");
  root._location = createHTMLElement(doc, "span", "global-notebook-library-subtitle");
  footer.appendChild(root._location);
  let footerActions = createHTMLElement(doc, "div", "global-notebook-library-actions");
  let preferencesButton = createHTMLElement(doc, "button", "global-notebook-library-button", "Preferences");
  preferencesButton.type = "button";
  preferencesButton.addEventListener("click", () => {
    panel.hidePopup?.();
    handlePreferences();
  });
  footerActions.appendChild(preferencesButton);
  let newButton = createHTMLElement(doc, "button", "global-notebook-library-button", "+ New notebook");
  newButton.type = "button";
  newButton.dataset.primary = "true";
  newButton.addEventListener("click", () => setNotebookCreateView(panel, true));
  footerActions.appendChild(newButton);
  footer.appendChild(footerActions);
  root._libraryView.appendChild(footer);
  root.appendChild(root._libraryView);

  root._createView = createHTMLElement(doc, "div", "global-notebook-create-view");
  root._createView.hidden = true;
  let createCard = createHTMLElement(doc, "div", "global-notebook-create-card");
  let titleLabel = createHTMLElement(doc, "label");
  titleLabel.appendChild(createHTMLElement(doc, "span", "global-notebook-create-label", "Title"));
  root._createTitle = createHTMLElement(doc, "input", "global-notebook-create-input");
  root._createTitle.type = "text";
  root._createTitle.maxLength = 250;
  titleLabel.appendChild(root._createTitle);
  createCard.appendChild(titleLabel);

  let createGrid = createHTMLElement(doc, "div", "global-notebook-create-grid");
  let pagesLabel = createHTMLElement(doc, "label");
  pagesLabel.appendChild(createHTMLElement(doc, "span", "global-notebook-create-label", "Pages"));
  root._createPages = createHTMLElement(doc, "input", "global-notebook-create-input");
  root._createPages.type = "number";
  root._createPages.min = "1";
  root._createPages.max = String(MAX_INITIAL_PAGE_COUNT);
  pagesLabel.appendChild(root._createPages);
  createGrid.appendChild(pagesLabel);

  let styleLabel = createHTMLElement(doc, "label");
  styleLabel.appendChild(createHTMLElement(doc, "span", "global-notebook-create-label", "Paper"));
  root._createStyle = createHTMLElement(doc, "select", "global-notebook-create-select");
  for (let paperStyle of PAPER_STYLES) {
    let option = createHTMLElement(doc, "option", "", PAPER_STYLE_LABELS[paperStyle]);
    option.value = paperStyle;
    root._createStyle.appendChild(option);
  }
  styleLabel.appendChild(root._createStyle);
  createGrid.appendChild(styleLabel);
  createCard.appendChild(createGrid);

  root._createLocation = createHTMLElement(doc, "div", "global-notebook-create-location");
  createCard.appendChild(root._createLocation);
  let createActions = createHTMLElement(doc, "div", "global-notebook-create-actions");
  let cancelButton = createHTMLElement(doc, "button", "global-notebook-library-button", "Cancel");
  cancelButton.type = "button";
  cancelButton.addEventListener("click", () => setNotebookCreateView(panel, false));
  createActions.appendChild(cancelButton);
  let createButton = createHTMLElement(doc, "button", "global-notebook-library-button", "Create notebook");
  createButton.type = "button";
  createButton.dataset.primary = "true";
  createButton.addEventListener("click", async () => {
    let title = String(root._createTitle.value || "").trim();
    let pageCount = Number.parseInt(root._createPages.value, 10);
    if (!title) {
      root._createTitle.focus();
      return;
    }
    if (!Number.isInteger(pageCount) || pageCount < 1 || pageCount > MAX_INITIAL_PAGE_COUNT) {
      alertError(`Page count must be between 1 and ${MAX_INITIAL_PAGE_COUNT}.`);
      root._createPages.focus();
      return;
    }
    createButton.disabled = true;
    try {
      let paperStyle = normalizePaperStyle(root._createStyle.value);
      setPaperStylePref(paperStyle);
      let item = await createNotebookItem(
        pageCount,
        title,
        getSelectedCollectionIDs(),
        paperStyle
      );
      panel.hidePopup?.();
      await openNotebookItem(item);
    }
    catch (e) {
      Zotero.logError(e);
      alertError(`Failed to create notebook: ${e.message || String(e)}`);
    }
    finally {
      createButton.disabled = false;
    }
  });
  createActions.appendChild(createButton);
  createCard.appendChild(createActions);
  root._createView.appendChild(createCard);
  root.appendChild(root._createView);

  panel.appendChild(root);
  let popupSet = doc.getElementById("mainPopupSet") || doc.documentElement;
  popupSet.appendChild(panel);
  panel.addEventListener("popupshowing", () => {
    setNotebookCreateView(panel, false);
    void refreshNotebookLibraryPanel(doc, panel).catch((e) => {
      Zotero.logError(e);
      alertError(`Failed to load notebooks: ${e.message || String(e)}`);
    });
  });
  anchor._globalNotebookPanel = panel;
  return panel;
}

async function refreshToolbarNotebookMenu(doc, popup) {
  let refreshToken = (popup._globalNotebookRefreshToken || 0) + 1;
  popup._globalNotebookRefreshToken = refreshToken;
  clearMenu(popup);
  appendMenuItem(doc, popup, "Loading notebooks…", null, { disabled: true });

  let notebooks;
  let scratchpads;
  try {
    [notebooks, scratchpads] = await Promise.all([
      getNotebookCandidates(),
      getScratchpadCandidates()
    ]);
  }
  catch (e) {
    if (popup._globalNotebookRefreshToken !== refreshToken) {
      return;
    }
    clearMenu(popup);
    appendMenuItem(doc, popup, "Notebooks could not be loaded", null, {
      disabled: true,
      tooltip: e.message || String(e)
    });
    return;
  }
  if (popup._globalNotebookRefreshToken !== refreshToken) {
    return;
  }

  clearMenu(popup);
  let activeID = getNotebookItemIDPref();
  let titleCounts = new Map();
  for (let notebook of notebooks) {
    let title = getNotebookDisplayTitle(notebook);
    titleCounts.set(title, (titleCounts.get(title) || 0) + 1);
  }

  if (!notebooks.length) {
    appendMenuItem(doc, popup, "No notebooks yet", null, { disabled: true });
  }
  for (let notebook of notebooks) {
    let title = getNotebookDisplayTitle(notebook);
    let label = titleCounts.get(title) > 1 ? `${title}  ·  ${notebook.key}` : title;
    let active = notebook.id === activeID;
    let notebookMenu = appendSubmenu(doc, popup, active ? `✓ ${label}` : label, {
      tooltip: active ? "Active notebook" : "Notebook actions",
      image: getIconURI("notebook.svg")
    });
    appendMenuItem(doc, notebookMenu.popup, active ? "Open (Active)" : "Open", () => {
      void openNotebookItem(notebook);
    });
    notebookMenu.popup.appendChild(createUIElement(doc, "menuseparator"));
    appendMenuItem(doc, notebookMenu.popup, "Rename…", () => {
      void handleRenameNotebook(notebook);
    });
    appendMenuItem(doc, notebookMenu.popup, "Move to Selected Collection", () => {
      void handleMoveNotebook(notebook);
    });
    notebookMenu.popup.appendChild(createUIElement(doc, "menuseparator"));
    appendMenuItem(doc, notebookMenu.popup, "Move to Trash…", () => {
      void handleMovePaperToTrash(notebook, title);
    });
  }

  if (scratchpads.length) {
    popup.appendChild(createUIElement(doc, "menuseparator"));
    let scratchMenu = appendSubmenu(doc, popup, "Scratch Papers", {
      image: getIconURI("paper.svg")
    });
    let today = getLocalDateKey();
    for (let scratchpad of scratchpads) {
      let title = getNotebookDisplayTitle(scratchpad);
      let label = getScratchpadMenuLabel(scratchpad, today);
      let paperMenu = appendSubmenu(doc, scratchMenu.popup, label);
      appendMenuItem(doc, paperMenu.popup, "Open", () => {
        void openScratchpadItem(scratchpad);
      });
      paperMenu.popup.appendChild(createUIElement(doc, "menuseparator"));
      appendMenuItem(doc, paperMenu.popup, "Rename…", () => {
        void handleRenameScratchpad(scratchpad);
      });
      appendMenuItem(doc, paperMenu.popup, "Move to Selected Collection", () => {
        void handleMoveScratchpad(scratchpad);
      });
      paperMenu.popup.appendChild(createUIElement(doc, "menuseparator"));
      appendMenuItem(doc, paperMenu.popup, "Move to Trash…", () => {
        void handleMovePaperToTrash(scratchpad, title);
      });
    }
  }

  popup.appendChild(createUIElement(doc, "menuseparator"));
  appendMenuItem(doc, popup, "New Notebook in Selected Collection…", () => {
    void handleCreateNewNotebook();
  });
  popup.appendChild(createUIElement(doc, "menuseparator"));
  appendMenuItem(doc, popup, "Notebook Preferences…", () => {
    handlePreferences();
  });
}

function createToolbarButton(doc) {
  let existing = doc.getElementById("global-notebook-toolbar-button");
  if (existing) {
    return existing;
  }

  let toolbar = doc.getElementById("zotero-items-toolbar");
  if (!toolbar) {
    return null;
  }

  let paperButton = createUIElement(doc, "toolbarbutton");
  paperButton.id = "global-notebook-toolbar-button";
  paperButton.className = "zotero-tb-button";
  paperButton.setAttribute("tabindex", "-1");
  paperButton.setAttribute("label", "Scratch Paper");
  paperButton.setAttribute("tooltiptext", "Create a new time-stamped Scratch Paper");
  let paperIconURI = getIconURI("paper.svg");
  if (paperIconURI) {
    paperButton.setAttribute("image", paperIconURI);
  }
  paperButton.addEventListener("command", () => {
    void handleOpenScratchpad();
  });

  let notebooksButton = createUIElement(doc, "toolbarbutton");
  notebooksButton.id = "global-notebook-toolbar-notebooks";
  notebooksButton.className = "zotero-tb-button";
  notebooksButton.setAttribute("tabindex", "0");
  notebooksButton.setAttribute("label", "Notebooks");
  notebooksButton.setAttribute("tooltiptext", "Open or manage notebooks and Scratch Papers");
  let notebookIconURI = getIconURI("notebook.svg");
  if (notebookIconURI) {
    notebooksButton.setAttribute("image", notebookIconURI);
  }
  let panel = createNotebookLibraryPanel(doc, notebooksButton);
  notebooksButton.addEventListener("command", () => {
    if (["open", "showing"].includes(panel.state)) {
      panel.hidePopup?.();
      return;
    }
    panel.openPopup?.(notebooksButton, "after_start", 0, 5, false, false);
  });

  let anchor = doc.getElementById("zotero-tb-note-add");
  if (anchor && anchor.parentNode === toolbar) {
    toolbar.insertBefore(paperButton, anchor.nextSibling);
    toolbar.insertBefore(notebooksButton, paperButton.nextSibling);
  }
  else {
    toolbar.appendChild(paperButton);
    toolbar.appendChild(notebooksButton);
  }

  return paperButton;
}

function createToolsMenu(doc) {
  if (doc.getElementById("global-notebook-tools-menu")) {
    return;
  }

  let toolsPopup = doc.getElementById("menu_ToolsPopup");
  if (!toolsPopup) {
    return;
  }

  let menu = createUIElement(doc, "menu");
  menu.id = "global-notebook-tools-menu";
  menu.setAttribute("label", "Global Notebook");

  let popup = createUIElement(doc, "menupopup");

  let scratchpadItem = createUIElement(doc, "menuitem");
  scratchpadItem.id = "global-notebook-open-scratchpad";
  scratchpadItem.setAttribute("label", "New Scratch Paper");
  scratchpadItem.addEventListener("command", () => {
    void handleOpenScratchpad();
  });

  let openItem = createUIElement(doc, "menuitem");
  openItem.id = "global-notebook-open";
  openItem.setAttribute("label", "Open Notebook");
  openItem.addEventListener("command", () => {
    void handleOpenNotebook();
  });

  let chooseItem = createUIElement(doc, "menuitem");
  chooseItem.id = "global-notebook-choose";
  chooseItem.setAttribute("label", "Choose Notebook...");
  chooseItem.addEventListener("command", () => {
    void handleChooseNotebook();
  });

  let newItem = createUIElement(doc, "menuitem");
  newItem.id = "global-notebook-new";
  newItem.setAttribute("label", "New Notebook in Selected Collection...");
  newItem.addEventListener("command", () => {
    void handleCreateNewNotebook();
  });

  let addItem = createUIElement(doc, "menuitem");
  addItem.id = "global-notebook-add-page";
  addItem.setAttribute("label", "Add Page After Current");
  addItem.addEventListener("command", () => {
    void handleAddPage();
  });

  let prefsItem = createUIElement(doc, "menuitem");
  prefsItem.id = "global-notebook-preferences";
  prefsItem.setAttribute("label", "Preferences...");
  prefsItem.addEventListener("command", () => {
    handlePreferences();
  });

  popup.appendChild(scratchpadItem);
  popup.appendChild(createUIElement(doc, "menuseparator"));
  popup.appendChild(openItem);
  popup.appendChild(chooseItem);
  popup.appendChild(newItem);
  popup.appendChild(createUIElement(doc, "menuseparator"));
  popup.appendChild(addItem);
  popup.appendChild(createUIElement(doc, "menuseparator"));
  popup.appendChild(prefsItem);

  menu.appendChild(popup);
  toolsPopup.appendChild(menu);
}

function registerToolsMenuAPI() {
  if (typeof Zotero.MenuManager?.registerMenu !== "function") {
    return false;
  }

  // Register menu entries using Zotero's plugin API (same mechanism used by Better Notes).
  Zotero.MenuManager.registerMenu({
    menuID: MENU_IDS.tools,
    pluginID: ADDON_ID,
    target: "main/menubar/tools",
    menus: [
      {
        menuType: "separator"
      },
      {
        menuType: "submenu",
        icon: getIconURI("notebook.svg"),
        onShowing(_ev, ctx) {
          if (ctx?.menuElem) {
            ctx.menuElem.setAttribute("label", "Global Notebook");
          }
        },
        menus: [
          {
            menuType: "menuitem",
            icon: getIconURI("paper.svg"),
            onShowing(_ev, ctx) {
              if (ctx?.menuElem) {
                ctx.menuElem.setAttribute("label", "New Scratch Paper");
              }
            },
            onCommand() {
              void handleOpenScratchpad();
            }
          },
          {
            menuType: "separator"
          },
          {
            menuType: "menuitem",
            onShowing(_ev, ctx) {
              if (ctx?.menuElem) {
                ctx.menuElem.setAttribute("label", "Open Active Notebook");
              }
            },
            onCommand() {
              void handleOpenNotebook();
            }
          },
          {
            menuType: "menuitem",
            onShowing(_ev, ctx) {
              if (ctx?.menuElem) {
                ctx.menuElem.setAttribute("label", "Choose Notebook…");
              }
            },
            onCommand() {
              void handleChooseNotebook();
            }
          },
          {
            menuType: "menuitem",
            onShowing(_ev, ctx) {
              if (ctx?.menuElem) {
                ctx.menuElem.setAttribute("label", "New Notebook in Selected Collection…");
              }
            },
            onCommand() {
              void handleCreateNewNotebook();
            }
          },
          {
            menuType: "separator"
          },
          {
            menuType: "menuitem",
            onShowing(_ev, ctx) {
              if (ctx?.menuElem) {
                ctx.menuElem.setAttribute("label", "Add Page After Current");
              }
            },
            onCommand() {
              void handleAddPage();
            }
          },
          {
            menuType: "menuitem",
            onShowing(_ev, ctx) {
              if (ctx?.menuElem) {
                ctx.menuElem.setAttribute("label", "Preferences…");
              }
            },
            onCommand() {
              handlePreferences();
            }
          }
        ]
      }
    ]
  });
  return true;
}

function unregisterToolsMenuAPI() {
  if (!globalThis.Zotero || !Zotero.MenuManager) {
    return;
  }
  try {
    Zotero.MenuManager.unregisterMenu(MENU_IDS.tools);
  }
  catch (e) {
    // Ignore if missing/unregistered.
  }
}

function createSyncIndicator(doc) {
  if (doc.getElementById("global-notebook-sync-indicator")) {
    return;
  }

  let toolbar = doc.getElementById("zotero-items-toolbar");
  if (!toolbar) {
    return;
  }

  let spacer = createUIElement(doc, "spacer");
  spacer.setAttribute("flex", "1");
  spacer.id = "global-notebook-sync-indicator-spacer";

  let label = createUIElement(doc, "label");
  label.id = "global-notebook-sync-indicator";
  label.hidden = true;
  label.style.cssText = "margin-inline-start: 10px; font-size: 11px; color: var(--accent-orange, #d97706);";

  toolbar.appendChild(spacer);
  toolbar.appendChild(label);
}

function injectWindowUI(win) {
  if (!win || !win.document) {
    return;
  }

  let doc = win.document;
  if (doc.getElementById("zotero-items-toolbar")) {
    createToolbarButton(doc);
    createSyncIndicator(doc);
    showStatusInWindow(win);
  }

  if (!state.toolsMenuRegistered) {
    createToolsMenu(doc);
  }

  state.windows.add(win);
}

function cleanupWindowUI(win) {
  if (!win || !win.document) {
    return;
  }
  let doc = win.document;

  for (let id of [
    "global-notebook-toolbar-button",
    "global-notebook-toolbar-notebooks",
    "global-notebook-library-panel",
    "global-notebook-library-styles",
    "global-notebook-tools-menu",
    "global-notebook-sync-indicator",
    "global-notebook-sync-indicator-spacer"
  ]) {
    let el = doc.getElementById(id);
    if (el && el.parentNode) {
      el.parentNode.removeChild(el);
    }
  }

  state.windows.delete(win);
}

function maybeInjectOnWindowLoad(win) {
  let tryInjectWithRetry = () => {
    let attempts = 0;
    let maxAttempts = 25;
    let timer = win.setInterval(() => {
      attempts++;
      try {
        injectWindowUI(win);
      }
      catch (e) {
        Zotero.logError(e);
      }
      if (
        win.document.getElementById("global-notebook-toolbar-button")
        || win.document.getElementById("global-notebook-tools-menu")
        || attempts >= maxAttempts
      ) {
        win.clearInterval(timer);
      }
    }, 200);
  };

  let onLoad = () => {
    win.removeEventListener("load", onLoad, false);
    tryInjectWithRetry();
  };

  if (win.document && win.document.readyState === "complete") {
    onLoad();
  }
  else {
    win.addEventListener("load", onLoad, false);
  }
}

function restoreSyncOnShutdown() {
  unregisterTabObserver();
  unregisterItemObserver();
  restoreSyncFromSnapshot();
  state.readerTabIDs.clear();
}

function registerChromeRoot() {
  if (state.chromeHandle || !state.rootURI) {
    return !!state.chromeHandle;
  }
  let aomStartup = Cc[
    "@mozilla.org/addons/addon-manager-startup;1"
  ]?.getService?.(Ci.amIAddonManagerStartup);
  if (!aomStartup?.registerChrome) {
    return false;
  }
  let manifestURI = Services.io.newURI(`${state.rootURI}manifest.json`);
  state.chromeHandle = aomStartup.registerChrome(manifestURI, [
    ["content", "globalnotebook", `${state.rootURI}vendor/`]
  ]);
  return true;
}

function unregisterChromeRoot() {
  if (state.chromeHandle) {
    try {
      state.chromeHandle.destruct();
    }
    catch (e) {
      // Ignore.
    }
    state.chromeHandle = null;
  }
}

async function startup(data, reason) {
  try {
    if (globalThis.Zotero && Zotero.initializationPromise) {
      await Zotero.initializationPromise;
    }
    state.rootURI = data.rootURI || null;
    setDefaultPrefs();
    runOptionalFeature("Chrome resource registration", registerChromeRoot);
    runOptionalFeature("tab observer", registerTabObserver);
    runOptionalFeature("item observer", registerItemObserver);
    runOptionalFeature("reader page button", registerReaderToolbarButton);
    state.toolsMenuRegistered = runOptionalFeature("Tools menu", registerToolsMenuAPI);
    let mainWindow = globalThis.Zotero && typeof Zotero.getMainWindow === "function"
      ? Zotero.getMainWindow()
      : null;
    if (mainWindow) {
      runOptionalFeature("main toolbar", () => maybeInjectOnWindowLoad(mainWindow));
    }
    state.startupComplete = true;
    log(`Started (${reason})`);
  }
  catch (e) {
    Zotero.logError(e);
    throw e;
  }
}

function shutdown(data, reason) {
  if (!state.startupComplete) {
    return;
  }

  for (let win of [...state.windows]) {
    runOptionalFeature("window cleanup", () => cleanupWindowUI(win));
  }

  runOptionalFeature("Tools menu cleanup", unregisterToolsMenuAPI);
  runOptionalFeature("reader page button cleanup", unregisterReaderToolbarButton);
  runOptionalFeature("Chrome resource cleanup", unregisterChromeRoot);
  runOptionalFeature("observer cleanup", restoreSyncOnShutdown);
  state.windows.clear();
  state.toolsMenuRegistered = false;
  state.startupComplete = false;
  log(`Stopped (${reason})`);
}

function onMainWindowLoad({ window }) {
  runOptionalFeature("window toolbar", () => maybeInjectOnWindowLoad(window));
}

function onMainWindowUnload({ window }) {
  runOptionalFeature("window cleanup", () => cleanupWindowUI(window));
}

function install() {}
function uninstall() {}
