"use strict";

// Only audience-safe counts and fixed status labels enter the system menu.
function statusView(showing, projectorVisible, status) {
  if (!showing) return null;
  if (!projectorVisible || !status?.alfa || !status.viewers?.audience) {
    return { title: "العرض غير متصل", compact: "◌", state: "offline" };
  }
  if (!Number.isFinite(status.ackAgeMs) || status.ackAgeMs > 6000) {
    return { title: "جارٍ التحقق من اتصال العرض", compact: "◌", state: "syncing" };
  }
  if (!Number.isSafeInteger(status.slideIndex) || status.slideIndex < 1 ||
      !Number.isSafeInteger(status.version) || !Number.isSafeInteger(status.ackedVersion) ||
      status.ackedVersion !== status.version) {
    return { title: "جارٍ مزامنة العرض", compact: "◌", state: "syncing" };
  }
  if (status.blackout) return { title: "شاشة الطلبة سوداء", compact: "◉", state: "blackout" };
  return { title: "الشريحة " + status.slideIndex + " · العرض متزامن",
    compact: "◉ " + status.slideIndex, state: "live" };
}

// A small monochrome screen glyph. macOS applies its own menu-bar tint.
function statusIcon(nativeImage, mac) {
  const size = 16;
  const pixels = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const frame = x >= 1 && x <= 14 && y >= 3 && y <= 12 && (x === 1 || x === 14 || y === 3 || y === 12);
    const play = x >= 6 && x <= 10 && Math.abs(y - 7.5) <= (10 - x) * 0.7;
    if (!frame && !play) continue;
    const i = (y * size + x) * 4;
    pixels[i] = mac ? 0 : 0x5f; pixels[i + 1] = mac ? 0 : 0xd0;
    pixels[i + 2] = mac ? 0 : 0xb4; pixels[i + 3] = 255;
  }
  const icon = nativeImage.createFromBitmap(pixels, { width: size, height: size, scaleFactor: 1 });
  if (mac) icon.setTemplateImage(true);
  return icon;
}

module.exports = { statusView, statusIcon };
