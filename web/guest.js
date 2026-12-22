// Guest mode (?guest=1): nothing is written to this browser's storage. A guest lecturer can present with the
// same files without reading or leaving behind the host's memory, taste, session logs or recordings.
// Loaded before the app (and before the voting console inside it). Every request says it comes from a guest's page, so the
// server answers with the guest's own votes, scenes and library, and with lectures that carry no notes of the host.
// Once entered, the mode stays with this tab (opening another lecture keeps it) until ?guest=0.
(() => {
  const MARK = "alfa-guest";
  const url = new URL(location.href), asked = url.searchParams.get("guest");
  let guest = asked === "1";
  try {
    if (asked === "1") sessionStorage.setItem(MARK, "1");
    else if (asked === "0") sessionStorage.removeItem(MARK);
    guest = sessionStorage.getItem(MARK) === "1";
  } catch { /* storage blocked: the link alone decides */ }
  if (asked === "0") { url.searchParams.delete("guest"); history.replaceState(null, "", url); }
  if (!guest) return;
  const makeMemory = () => {
    const map = new Map();
    return {
      get length() { return map.size; }, key: (i) => [...map.keys()][i] ?? null,
      getItem: (k) => (map.has(String(k)) ? map.get(String(k)) : null),
      setItem: (k, v) => { map.set(String(k), String(v)); }, removeItem: (k) => { map.delete(String(k)); }, clear: () => map.clear(),
    };
  };
  for (const name of ["localStorage", "sessionStorage"]) {
    try { Object.defineProperty(window, name, { value: makeMemory(), configurable: true }); } catch {}
  }
  const send = window.fetch.bind(window);
  window.fetch = (input, init = {}) => {
    const headers = new Headers(init.headers);
    headers.set("X-Alfa-Guest", "1");
    return send(input, { ...init, headers });
  };
  window.__alfaGuest = true;
})();
