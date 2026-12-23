// 零外部依赖构建脚本：产出可直接加载的 dist/chrome、dist/edge 与 dist/firefox 解压目录，
// 并纯 Node 生成品牌 SVG 与标准 RGBA PNG 图标（16 / 32 / 48 / 128）。

import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { deflateSync } from "node:zlib";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pkgRoot = path.resolve(__dirname, "..");
const srcDir = path.join(pkgRoot, "src");
const manifestsDir = path.join(pkgRoot, "manifests");
const distDir = path.join(pkgRoot, "dist");

// --- 纯 Node 标准 PNG 编码器（无外部依赖） ---

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makePngChunk(type, data) {
  const typeBytes = Buffer.from(type, "ascii");
  const lenBytes = Buffer.alloc(4);
  lenBytes.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([typeBytes, data]);
  const crcBytes = Buffer.alloc(4);
  crcBytes.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([lenBytes, body, crcBytes]);
}

function encodeRgbaPng(width, height, rgba) {
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y += 1) {
    raw[y * (stride + 1)] = 0; // filter type 0 (None)
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const compressed = deflateSync(raw, { level: 9 });
  return Buffer.concat([
    signature,
    makePngChunk("IHDR", ihdr),
    makePngChunk("IDAT", compressed),
    makePngChunk("IEND", Buffer.alloc(0)),
  ]);
}

/**
 * 绘制同砚印章风格品牌图标（朱砂红底 + 宣纸白内框 + 墨砚/取景角标）。
 */
function renderInkmateIconPng(size) {
  const rgba = Buffer.alloc(size * size * 4);
  const radius = size * 0.22;
  const pad = Math.max(1, Math.round(size * 0.04));

  const setPixel = (x, y, r, g, b, a = 255) => {
    if (x < 0 || y < 0 || x >= size || y >= size) return;
    const idx = (y * size + x) * 4;
    const alpha = a / 255;
    const inv = 1 - alpha;
    rgba[idx] = Math.round(r * alpha + rgba[idx] * inv);
    rgba[idx + 1] = Math.round(g * alpha + rgba[idx + 1] * inv);
    rgba[idx + 2] = Math.round(b * alpha + rgba[idx + 2] * inv);
    rgba[idx + 3] = Math.min(255, Math.round(a + rgba[idx + 3] * inv));
  };

  const inRoundedRect = (x, y, left, top, right, bottom, r) => {
    const cx = Math.max(left + r, Math.min(right - r, x));
    const cy = Math.max(top + r, Math.min(bottom - r, y));
    const dx = x - cx;
    const dy = y - cy;
    return dx * dx + dy * dy <= r * r;
  };

  const left = pad;
  const top = pad;
  const right = size - pad - 1;
  const bottom = size - pad - 1;

  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      if (!inRoundedRect(x, y, left, top, right, bottom, radius)) continue;

      // 朱砂渐变底色（左上亮红 → 右下深朱砂）
      const t = (x + y) / (2 * size);
      const bgR = Math.round(196 - 24 * t);
      const bgG = Math.round(67 - 16 * t);
      const bgB = Math.round(49 - 12 * t);
      setPixel(x, y, bgR, bgG, bgB, 255);

      // 归一化坐标 [0, 1]
      const u = x / size;
      const v = y / size;

      // 宣纸白印章内框
      const borderNear =
        u >= 0.16 &&
        u <= 0.84 &&
        v >= 0.16 &&
        v <= 0.84 &&
        (u <= 0.21 || u >= 0.79 || v <= 0.21 || v >= 0.79);
      if (borderNear) {
        setPixel(x, y, 250, 247, 242, 230);
      }

      // 中心简化「砚 / 剪框」几何符号（横梁 + 池槽 + 取景角）
      const topBar = u >= 0.29 && u <= 0.71 && v >= 0.30 && v <= 0.38;
      const leftPillar = u >= 0.31 && u <= 0.40 && v >= 0.38 && v <= 0.69;
      const rightPillar = u >= 0.60 && u <= 0.69 && v >= 0.38 && v <= 0.69;
      const bottomBar = u >= 0.31 && u <= 0.69 && v >= 0.61 && v <= 0.69;
      const inkDot = u >= 0.46 && u <= 0.54 && v >= 0.46 && v <= 0.54;
      if (topBar || leftPillar || rightPillar || bottomBar || inkDot) {
        setPixel(x, y, 250, 247, 242, 255);
      }
    }
  }

  return encodeRgbaPng(size, size, rgba);
}

const BRAND_ICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128">
  <defs>
    <linearGradient id="sealBg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#c64533"/>
      <stop offset="100%" stop-color="#9e2f20"/>
    </linearGradient>
  </defs>
  <rect x="6" y="6" width="116" height="116" rx="26" fill="url(#sealBg)"/>
  <rect x="20" y="20" width="88" height="88" rx="14" fill="none" stroke="#faf7f2" stroke-width="6" opacity="0.9"/>
  <path d="M38 40h52v10H38zm2 10h11v34H40zm37 0h11v34H77zM40 74h48v10H40z" fill="#faf7f2"/>
  <rect x="58" y="57" width="12" height="12" rx="2" fill="#faf7f2"/>
</svg>
`;

function validateManifestReferences(targetDir, manifest) {
  if (manifest.manifest_version !== 3) {
    throw new Error(`${targetDir}: manifest_version 必须为 3`);
  }
  const pathsToCheck = [
    ...Object.values(manifest.icons || {}),
    ...Object.values(manifest.action?.default_icon || {}),
    manifest.side_panel?.default_path,
    manifest.sidebar_action?.default_panel,
    manifest.options_ui?.page,
    manifest.background?.service_worker,
    ...(manifest.background?.scripts || []),
  ].filter(Boolean);

  for (const rel of pathsToCheck) {
    const abs = path.join(targetDir, rel);
    if (!existsSync(abs)) {
      throw new Error(`${targetDir}: manifest 引用的文件不存在 -> ${rel}`);
    }
  }
}

function buildTarget(targetName, manifestFilename) {
  const outDir = path.join(distDir, targetName);
  mkdirSync(outDir, { recursive: true });

  // 复制 src/
  cpSync(srcDir, path.join(outDir, "src"), { recursive: true });

  // 生成图标
  const iconsDir = path.join(outDir, "icons");
  mkdirSync(iconsDir, { recursive: true });
  writeFileSync(path.join(iconsDir, "icon.svg"), BRAND_ICON_SVG, "utf8");
  for (const size of [16, 32, 48, 128]) {
    writeFileSync(path.join(iconsDir, `icon${size}.png`), renderInkmateIconPng(size));
  }

  // 写入并校验 manifest.json
  const manifestRaw = readFileSync(path.join(manifestsDir, manifestFilename), "utf8");
  const manifest = JSON.parse(manifestRaw);
  writeFileSync(path.join(outDir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  validateManifestReferences(outDir, manifest);
  return outDir;
}

rmSync(distDir, { recursive: true, force: true });
mkdirSync(distDir, { recursive: true });

const targets = [
  ["chrome", "chrome.manifest.json"],
  ["edge", "chrome.manifest.json"],
  ["firefox", "firefox.manifest.json"],
];

const built = targets.map(([name, mf]) => buildTarget(name, mf));
console.log("[browser-extension] 构建成功，已生成 3 端解压即用扩展目录：");
for (const dir of built) {
  console.log(`  - ${path.relative(pkgRoot, dir)}`);
}
