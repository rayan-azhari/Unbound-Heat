/**
 * Unbound Heat v3.0.0 (Pillar 8): Zero-Dependency Matter QR Pairing Scanner
 *
 * Uses native browser BarcodeDetector API when available, with strict Matter payload
 * extraction (MT:... QR or 11/21-digit pairing code) and clean media-track teardown.
 */

export function isBarcodeDetectorSupported(win = typeof window !== "undefined" ? window : null) {
  return Boolean(
    win &&
    typeof win.BarcodeDetector === "function" &&
    win.navigator?.mediaDevices &&
    typeof win.navigator.mediaDevices.getUserMedia === "function"
  );
}

/**
 * Validate and extract a Matter QR payload (`MT:...`) or 11/21-digit manual setup code.
 */
export function extractMatterPairingPayload(rawValue) {
  const txt = String(rawValue || "").trim();
  if (!txt) return null;
  if (/^MT:[A-Z0-9.\-+]{10,120}$/i.test(txt)) {
    return txt.toUpperCase();
  }
  const digits = txt.replace(/[\s-]+/g, "");
  if (/^\d{11}$/.test(digits) || /^\d{21}$/.test(digits)) {
    return digits;
  }
  return null;
}

/**
 * Start live rear-camera QR scanning into a <video> element.
 * Returns a stop() handle that cleanly releases the camera stream.
 */
export async function startMatterQrScanner({
  videoEl,
  onDetected,
  onError,
  win = typeof window !== "undefined" ? window : null,
} = {}) {
  if (!isBarcodeDetectorSupported(win)) {
    onError?.("Camera QR scanning is unavailable on this browser. Enter the 11-digit Matter code manually.");
    return { stop() {} };
  }

  let stopped = false;
  let stream = null;
  let timer = null;

  const stop = () => {
    stopped = true;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (stream) {
      for (const track of stream.getTracks()) {
        try { track.stop(); } catch {}
      }
      stream = null;
    }
    if (videoEl) {
      try { videoEl.srcObject = null; } catch {}
    }
  };

  try {
    const detector = new win.BarcodeDetector({ formats: ["qr_code"] });
    stream = await win.navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: "environment" } },
      audio: false,
    });
    if (stopped) {
      stop();
      return { stop };
    }
    if (videoEl) {
      videoEl.srcObject = stream;
      await videoEl.play?.();
    }

    const scanTick = async () => {
      if (stopped) return;
      try {
        if (videoEl && videoEl.readyState >= 2) {
          const codes = await detector.detect(videoEl);
          for (const c of (codes || [])) {
            const payload = extractMatterPairingPayload(c.rawValue);
            if (payload) {
              stop();
              onDetected?.(payload);
              return;
            }
          }
        }
      } catch {}
      if (!stopped) timer = setTimeout(scanTick, 250);
    };
    timer = setTimeout(scanTick, 250);
  } catch (err) {
    stop();
    onError?.(err?.message || "Camera permission denied. Enter the Matter code manually.");
  }

  return { stop };
}
