// 区域截图裁剪几何边界收敛与 MV3 Service Worker OffscreenCanvas 裁剪助手。

/**
 * 将网页 CSS 像素选区按 devicePixelRatio 映射并收敛到实际截图自然像素边界内。
 *
 * @param {{ x: number, y: number, width: number, height: number, dpr?: number }} rect
 * @param {number} imageWidth
 * @param {number} imageHeight
 * @returns {{ x: number, y: number, width: number, height: number } | null}
 */
export function clampCropRect(rect, imageWidth, imageHeight) {
  if (!rect || !Number.isFinite(imageWidth) || !Number.isFinite(imageHeight)) return null;
  const maxW = Math.floor(imageWidth);
  const maxH = Math.floor(imageHeight);
  if (maxW <= 0 || maxH <= 0) return null;

  const dpr = Number.isFinite(rect.dpr) && rect.dpr > 0 ? rect.dpr : 1;
  const rawX = Number(rect.x);
  const rawY = Number(rect.y);
  const rawW = Number(rect.width);
  const rawH = Number(rect.height);
  if (![rawX, rawY, rawW, rawH].every(Number.isFinite)) return null;

  // 兼容从右下往左上反向拖拽产生的负宽高
  const normX = rawW < 0 ? rawX + rawW : rawX;
  const normY = rawY + (rawH < 0 ? rawH : 0);
  const normW = Math.abs(rawW);
  const normH = Math.abs(rawH);

  if (normW <= 0 || normH <= 0) return null;

  const left = Math.round(normX * dpr);
  const top = Math.round(normY * dpr);
  const right = Math.round((normX + normW) * dpr);
  const bottom = Math.round((normY + normH) * dpr);

  // 完全在画布外部则视为无效选区
  if (right <= 0 || bottom <= 0 || left >= maxW || top >= maxH) return null;

  const clampedLeft = Math.max(0, Math.min(maxW - 1, left));
  const clampedTop = Math.max(0, Math.min(maxH - 1, top));
  const clampedRight = Math.max(clampedLeft + 1, Math.min(maxW, right));
  const clampedBottom = Math.max(clampedTop + 1, Math.min(maxH, bottom));

  const width = clampedRight - clampedLeft;
  const height = clampedBottom - clampedTop;
  if (width <= 0 || height <= 0) return null;

  return {
    x: clampedLeft,
    y: clampedTop,
    width,
    height,
  };
}

/**
 * 将 data URL 转为 Blob（同时兼容浏览器与 Node 22）。
 */
export function dataUrlToBlob(dataUrl) {
  const match = /^data:([^;,]+)?(?:;base64)?,(.*)$/i.exec(String(dataUrl || ""));
  if (!match) {
    throw new Error("无效的图片 Data URL");
  }
  const mimeType = match[1] || "image/png";
  const raw = match[2];
  const isBase64 = /;base64,/i.test(dataUrl);
  let bytes;
  if (isBase64) {
    if (typeof atob === "function") {
      const binary = atob(raw);
      bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i += 1) {
        bytes[i] = binary.charCodeAt(i);
      }
    } else {
      bytes = new Uint8Array(Buffer.from(raw, "base64"));
    }
  } else {
    const decoded = decodeURIComponent(raw);
    bytes = new TextEncoder().encode(decoded);
  }
  return new Blob([bytes], { type: mimeType });
}

/**
 * 将 Blob 转为 base64 data URL（MV3 Service Worker 无 FileReader 时也可用）。
 */
export async function blobToDataUrl(blob) {
  const buffer = await blob.arrayBuffer();
  const bytes = new Uint8Array(buffer);
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  const base64 = typeof btoa === "function" ? btoa(binary) : Buffer.from(bytes).toString("base64");
  return `data:${blob.type || "image/png"};base64,${base64}`;
}

/**
 * 在 MV3 Service Worker 中通过 OffscreenCanvas + createImageBitmap 裁剪整页截图。
 */
export async function cropDataUrlWithOffscreenCanvas(fullDataUrl, rect) {
  if (typeof OffscreenCanvas !== "function" || typeof createImageBitmap !== "function") {
    throw new Error("当前运行环境不支持 OffscreenCanvas 图像裁剪");
  }
  const sourceBlob = dataUrlToBlob(fullDataUrl);
  const bitmap = await createImageBitmap(sourceBlob);
  try {
    const clamped = clampCropRect(rect, bitmap.width, bitmap.height);
    if (!clamped) {
      throw new Error("框选区域为空或超出当前视口范围");
    }
    const canvas = new OffscreenCanvas(clamped.width, clamped.height);
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      throw new Error("无法创建 OffscreenCanvas 2D 上下文");
    }
    ctx.drawImage(
      bitmap,
      clamped.x,
      clamped.y,
      clamped.width,
      clamped.height,
      0,
      0,
      clamped.width,
      clamped.height,
    );
    const croppedBlob = await canvas.convertToBlob({ type: "image/png" });
    const croppedDataUrl = await blobToDataUrl(croppedBlob);
    return {
      dataUrl: croppedDataUrl,
      width: clamped.width,
      height: clamped.height,
    };
  } finally {
    if (typeof bitmap.close === "function") bitmap.close();
  }
}
