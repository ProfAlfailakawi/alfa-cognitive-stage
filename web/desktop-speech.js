// Gives the Mac app's native listener the shape of the browser's SpeechRecognition, so the director works unchanged.
export function desktopRecognition(bridge) {
  let sessions = 0;
  let live = null;
  bridge.onEvent((event) => {
    const r = live;
    if (!r || event?.session !== r.session) return;
    if (event.type === "interim" || event.type === "final") {
      const result = Object.assign([{ transcript: event.text }], { isFinal: event.type === "final" });
      r.onresult?.({ resultIndex: 0, results: [result] });
    } else if (event.type === "error") r.onerror?.({ error: event.error });
    else if (event.type === "end") { live = null; r.onend?.(); }
  });
  return class DesktopRecognition {
    static async available() { return "available"; }
    start() {
      this.session = ++sessions;
      live = this;
      bridge.start(this.session, this.lang).then((reply) => {
        if (reply?.ok || live !== this) return;
        live = null; this.onerror?.({ error: "service-not-allowed" }); this.onend?.();
      });
    }
    stop() {
      if (live !== this) return;
      live = null;
      bridge.stop();
      setTimeout(() => this.onend?.(), 0);
    }
  };
}
