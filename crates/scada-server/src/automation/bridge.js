// No host globals. All data crossing the boundary is checked again by Rust.
(host, event) => {
  "use strict";
  const call = (op, id = "", value = null) => {
    const [error, result] = JSON.parse(host(op, String(id), JSON.stringify(value)));
    if (error) throw new Error(error);
    return result;
  };
  const readTag = id => call("read", id);
  const writeTag = (id, value) => call("write", id, value);
  return Object.freeze({
    event,
    log: (...args) => call("log", "", args.map(x => typeof x === "string" ? x : JSON.stringify(x)).join(" ")),
    readTag,
    readTags: ids => Object.fromEntries(ids.map(id => [id, readTag(id)])),
    writeTag,
    writeTags: entries => Object.entries(entries).forEach(([id, value]) => writeTag(id, value)),
    queryHistory: (id, minutes = 15) => call("history", id, minutes),
    queryAudits: (limit = 20) => call("audits", "", limit),
  });
}
