// One theme choice for every page: تلقائي (follows the device) / نهاري / ليلي. Stored under "alfa-theme".
// The lecturer's control room stays dark by design (projector-friendly); everything else follows the choice.
(() => {
  const KEY = "alfa-theme";
  const read = () => { try { const v = localStorage.getItem(KEY); return v === "light" || v === "dark" ? v : "auto"; } catch { return "auto"; } };
  const apply = (v) => { if (v === "auto") document.documentElement.removeAttribute("data-theme"); else document.documentElement.setAttribute("data-theme", v); };
  apply(read());
  window.alfaThemePicker = (host) => {
    if (!host || host.querySelector(".theme-picker")) return;
    const box = Object.assign(document.createElement("div"), { className: "theme-picker" });
    box.setAttribute("role", "group"); box.setAttribute("aria-label", "المظهر");
    const sync = () => { for (const b of box.children) b.setAttribute("aria-pressed", String(b.dataset.t === read())); };
    for (const [t, label] of [["auto", "تلقائي"], ["light", "نهاري"], ["dark", "ليلي"]]) {
      const b = Object.assign(document.createElement("button"), { type: "button", textContent: label });
      b.dataset.t = t;
      b.addEventListener("click", () => { try { t === "auto" ? localStorage.removeItem(KEY) : localStorage.setItem(KEY, t); } catch {} apply(t); sync(); });
      box.append(b);
    }
    sync(); host.append(box);
  };
  addEventListener("DOMContentLoaded", () => window.alfaThemePicker(document.getElementById("theme-slot")));
})();
