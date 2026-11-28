/**
 * スクリーンショット下半分の白いカードを検出し、アイコンを除いて OCR する
 *
 *   1. 白い四角 (カード) を検出
 *   2. 左側のアイコン部分を除去
 *   3. 緑・黒の文字を黒、背景を白に二値化
 *   4. OCR
 *   5. 空白・空行を除去
 */

import sharp from "sharp";
import type { Worker } from "tesseract.js";

/** 白とみなす画素: RGB の最小値がこれ以上 */
const WHITE_MIN = 240;
/** 白とみなす画素: RGB の最大値と最小値の差がこれ以下 (ベージュの背景を除外) */
const WHITE_MAX_SPREAD = 12;
/** 行の何割以上が白ならカードの行とみなすか */
const ROW_WHITE_RATIO = 0.4;
/** 列 (カード行の範囲内) の何割以上が白ならカードの列とみなすか */
const COL_WHITE_RATIO = 0.5;
/** カードの最小の高さ (画像幅に対する比) */
const MIN_CARD_HEIGHT_RATIO = 0.08;
/** カードの最小の幅 (画像幅に対する比) */
const MIN_CARD_WIDTH_RATIO = 0.5;
/** この行数以内の非カード行は同じカードとしてつなぐ */
const MAX_GAP_ROWS = 4;
/** カード左端から除去するアイコン部分の割合 */
const ICON_CUT_RATIO = 0.2;
/** カードの縁 (影・角丸) を避けるために内側へ削る割合 */
const EDGE_INSET_RATIO = 0.03;
/**
 * 二値化: RGB の最小値がこれ未満なら文字 (緑の文字は R/B が低いため拾える)。
 * 高すぎると太字が潰れて誤認識が増える (200 で「かけら」→「かがけら」)
 */
const INK_THRESHOLD = 120;

export interface Rect {
  left: number;
  top: number;
  width: number;
  height: number;
}

interface RawImage {
  data: Buffer;
  width: number;
  height: number;
  channels: number;
}

async function loadRaw(image: Buffer): Promise<RawImage> {
  const { data, info } = await sharp(image).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  return { data, width: info.width, height: info.height, channels: info.channels };
}

function isWhite(img: RawImage, x: number, y: number): boolean {
  const i = (y * img.width + x) * img.channels;
  const r = img.data[i], g = img.data[i + 1], b = img.data[i + 2];
  const min = Math.min(r, g, b);
  const max = Math.max(r, g, b);
  return min >= WHITE_MIN && max - min <= WHITE_MAX_SPREAD;
}

/**
 * 画像内のカードごとに OCR 結果を返す (上から順)
 * @param debugDir - 指定すると二値化した画像を保存する
 */
export async function ocrCards(worker: Worker, image: Buffer, debugDir?: string): Promise<string[]> {
  const img = await loadRaw(image);
  const cards = detectCards(img);
  const results: string[] = [];
  for (const [i, card] of cards.entries()) {
    const png = await binarizeCard(img, card);
    if (debugDir) {
      await sharp(png).toFile(`${debugDir}/card-${i}.png`);
    }
    const { data } = await worker.recognize(png);
    results.push(cleanText(data.text));
  }
  return results;
}

/** 1. 画像の下半分から白いカードを上から順に検出する */
export function detectCards(img: RawImage): Rect[] {
  const startY = Math.floor(img.height / 2);
  const minHeight = img.width * MIN_CARD_HEIGHT_RATIO;
  const minWidth = img.width * MIN_CARD_WIDTH_RATIO;

  // 白の多い行をまとめて縦方向のバンドにする
  const bands: { top: number; bottom: number }[] = [];
  let current: { top: number; bottom: number } | undefined;
  for (let y = startY; y < img.height; y++) {
    let white = 0;
    for (let x = 0; x < img.width; x++) if (isWhite(img, x, y)) white++;
    if (white / img.width >= ROW_WHITE_RATIO) {
      if (current && y - current.bottom <= MAX_GAP_ROWS + 1) {
        current.bottom = y;
      } else {
        current = { top: y, bottom: y };
        bands.push(current);
      }
    }
  }

  const cards: Rect[] = [];
  for (const band of bands) {
    const height = band.bottom - band.top + 1;
    if (height < minHeight) continue;

    // バンド内で白の多い列の範囲を左右の端とする
    let left = -1, right = -1;
    for (let x = 0; x < img.width; x++) {
      let white = 0;
      for (let y = band.top; y <= band.bottom; y++) if (isWhite(img, x, y)) white++;
      if (white / height >= COL_WHITE_RATIO) {
        if (left === -1) left = x;
        right = x;
      }
    }
    if (left === -1 || right - left + 1 < minWidth) continue;
    cards.push({ left, top: band.top, width: right - left + 1, height });
  }
  return cards;
}

/** 2-3. アイコンと縁を除いた領域を切り出し、二値化した PNG を返す */
async function binarizeCard(img: RawImage, card: Rect): Promise<Buffer> {
  const insetX = Math.round(card.width * EDGE_INSET_RATIO);
  const insetY = Math.round(card.height * EDGE_INSET_RATIO);
  const left = card.left + Math.round(card.width * ICON_CUT_RATIO);
  const right = card.left + card.width - insetX;
  const top = card.top + insetY;
  const bottom = card.top + card.height - insetY;
  const width = right - left;
  const height = bottom - top;

  const out = Buffer.alloc(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = ((top + y) * img.width + (left + x)) * img.channels;
      const min = Math.min(img.data[i], img.data[i + 1], img.data[i + 2]);
      out[y * width + x] = min < INK_THRESHOLD ? 0 : 255;
    }
  }
  return sharp(out, { raw: { width, height, channels: 1 } }).png().toBuffer();
}

/** 5. 空白と空行を除去する */
export function cleanText(text: string): string {
  return text
    .split(/\r?\n/)
    .map((line) => line.replace(/[\s　]+/g, ""))
    .filter((line) => line !== "")
    .join("\n");
}
