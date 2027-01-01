const PLUGIN_ID = "text-annotation-defaults@local.zotero";
const TEXT_COLOR = "#000000";
const TEXT_SIZE = 8;

let active = false;
let appliedReaders = new WeakSet();
let pendingReaders = new WeakSet();
let originalSettings = new Map();

function log(message) {
  Zotero.debug(`Text Annotation Defaults: ${message}`);
}

function applyDefaults(reader) {
  if (!active || !reader || appliedReaders.has(reader)) {
    return true;
  }

  const textTool = reader._internalReader?._tools?.text;
  if (!textTool) {
    return false;
  }

  originalSettings.set(reader, {
    color: textTool.color,
    size: textTool.size,
  });
  textTool.color = TEXT_COLOR;
  textTool.size = TEXT_SIZE;
  appliedReaders.add(reader);
  return true;
}

async function applyDefaultsWhenReady(reader) {
  if (!reader || pendingReaders.has(reader) || appliedReaders.has(reader)) {
    return;
  }

  pendingReaders.add(reader);
  try {
    for (let attempt = 0; active && attempt < 40; attempt++) {
      if (applyDefaults(reader)) {
        return;
      }
      await Zotero.Promise.delay(50);
    }
    log("Could not initialize a reader instance");
  }
  finally {
    pendingReaders.delete(reader);
  }
}

function handleReaderEvent({ reader }) {
  void applyDefaultsWhenReady(reader);
}

function install() {
  log("Installed");
}

function startup() {
  active = true;
  Zotero.Reader.registerEventListener("renderToolbar", handleReaderEvent, PLUGIN_ID);
  Zotero.Reader.registerEventListener("createColorContextMenu", handleReaderEvent, PLUGIN_ID);

  for (const reader of Zotero.Reader._readers) {
    void applyDefaultsWhenReady(reader);
  }
  log("Started");
}

function shutdown(_data, reason) {
  active = false;
  Zotero.Reader.unregisterEventListener("renderToolbar", handleReaderEvent);
  Zotero.Reader.unregisterEventListener("createColorContextMenu", handleReaderEvent);

  if (reason !== APP_SHUTDOWN) {
    for (const [reader, settings] of originalSettings) {
      const textTool = reader._internalReader?._tools?.text;
      if (textTool) {
        textTool.color = settings.color;
        textTool.size = settings.size;
      }
    }
  }

  originalSettings.clear();
  appliedReaders = new WeakSet();
  pendingReaders = new WeakSet();
  log("Stopped");
}

function uninstall() {
  log("Uninstalled");
}
