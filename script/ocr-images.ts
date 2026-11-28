/**
 * 未処理メッセージの画像を OCR してコンソールに出力する単独スクリプト
 *
 * src/ には依存しない。init-processor.ts と同じ方法で未処理メッセージ
 * (✅ がついている最新メッセージより新しいもの) を決定し、古い順に
 *   1. 👀 を追加
 *   2. 画像をダウンロード
 *   3. 画像下半分の白いカードを検出し、アイコン除去・二値化して日本語で OCR (card-ocr.ts)
 *   4. OCR 結果と displayName を出力
 *   5. OCR 結果を Google Spreadsheet に追記 (sheets.ts)
 *   6. ✅ を追加 (👀 は外す)
 *   7. カードを検出できなかった画像があれば、何枚目かをリプライで知らせる
 * を実行し、最後に検出できなかった画像の一覧を出力して終了する。
 *
 * 使い方:
 *   npx tsx script/ocr-images.ts <チャンネル名> [--config .env.yaml] [--all-users] [--force]
 *
 * --force を付けると ✅ を無視し、取得できた履歴 (最大 400 件) をすべて処理する。
 * (スプレッドシートには重複して追記される)
 *
 * トークンは .env.yaml の discord.token (環境変数 DISCORD があれば優先)。
 * 対象ユーザーは discord.user。--all-users を付けると bot 以外の全ユーザー。
 *
 * スプレッドシートの設定は環境変数 (dotenvx の .env) で行う:
 *   GOOGLE_CREDENTIALS  サービスアカウントの credential JSON のパス
 *                       (未設定なら GOOGLE_APPLICATION_CREDENTIALS)
 *   SPREADSHEET_ID      スプレッドシート ID
 *   SHEET_NAME          追記先のシート名 (省略時は先頭のシート)
 * スプレッドシートは credential JSON の client_email に編集者として共有しておくこと。
 * 列は チャンネル名 / 投稿日時 / ユーザー / スキル / 画像-カード番号 / メッセージ URL。
 */

import { Client, GatewayIntentBits, TextChannel, type Attachment, type Message } from "discord.js";
import { createWorker, type Worker } from "tesseract.js";
import { ocrCards } from "./card-ocr.js";
import { SheetsAppender, type SheetsConfig } from "./sheets.js";

/** botのユーザーID */
const USER_ID = "898084778123853864";

/** 履歴取得の最大試行回数 (最大 400 件まで遡る) */
const MAX_HISTORY_ATTEMPTS = 4;
/** 1 回の履歴取得件数 */
const HISTORY_BATCH_SIZE = 100;

interface Options {
  channelName: string;
  configPath: string;
  allUsers: boolean;
  /** ✅ がついているメッセージも処理する */
  force: boolean;
}

function parseArgs(argv: string[]): Options {
  let channelName: string | undefined;
  let configPath = ".env.yaml";
  let allUsers = false;
  let force = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--config") {
      configPath = argv[++i];
    } else if (arg === "--all-users") {
      allUsers = true;
    } else if (arg === "--force") {
      force = true;
    } else if (!channelName) {
      channelName = arg;
    }
  }
  if (!channelName || !configPath) {
    console.error("Usage: tsx script/ocr-images.ts <channel-name> [--config .env.yaml] [--all-users] [--force]");
    process.exit(1);
  }
  return { channelName, configPath, allUsers, force };
}

function loadDiscordConfig(path: string): { token: string; user: string } {
  const token = process.env.DISCORD;
  const user = USER_ID;
  if (!token) throw new Error("discord token is required");
  if (!user) throw new Error("discord user is required");
  return { token, user: String(user) };
}

function loadSheetsConfig(): SheetsConfig {
  const credentialsPath = "credentials.json";
  const spreadsheetId = process.env.SPREADSHEET_ID;
  if (!credentialsPath) throw new Error("GOOGLE_CREDENTIALS (credential JSON path) is required");
  if (!spreadsheetId) throw new Error("SPREADSHEET_ID is required");
  return { credentialsPath, spreadsheetId, sheetName: process.env.SHEET_NAME || undefined };
}

/** スプレッドシートに書く日時 (日本時間, yyyy/MM/dd HH:mm:ss) */
function formatDate(date: Date): string {
  return date.toLocaleString("ja-JP", {
    timeZone: "Asia/Tokyo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

// ---------------------------------------------------------------------------
// 履歴取得 (command-executor.ts の executeHistoryRaw 相当)
// ---------------------------------------------------------------------------

/**
 * @returns 対象ユーザーのメッセージ (新しい順)
 */
async function fetchHistory(
  channel: TextChannel,
  count: number,
  offset: number,
  allowedUserId: string | undefined,
): Promise<Message[]> {
  let beforeId: string | undefined;

  // offset 件スキップしてアンカーを決める
  let skipped = 0;
  while (skipped < offset) {
    const batch = Math.min(offset - skipped, 100);
    const msgs = await channel.messages.fetch({ limit: batch, ...(beforeId ? { before: beforeId } : {}) });
    if (msgs.size === 0) break;
    beforeId = msgs.lastKey();
    skipped += msgs.size;
  }

  const result: Message[] = [];
  let remaining = count;
  while (remaining > 0) {
    const msgs = await channel.messages.fetch({ limit: 100, ...(beforeId ? { before: beforeId } : {}) });
    if (msgs.size === 0) break;
    for (const msg of msgs.values()) {
      if (remaining <= 0) break;
      if (allowedUserId ? msg.author.id !== allowedUserId : msg.author.bot) continue;
      result.push(msg);
      remaining--;
    }
    beforeId = msgs.lastKey();
    if (msgs.size < 100) break;
  }
  return result;
}

// ---------------------------------------------------------------------------
// 未処理メッセージ決定 (init-processor.ts 相当)
// ---------------------------------------------------------------------------

function hasReaction(msg: Message, emoji: string): boolean {
  return msg.reactions.cache.some((r) => (r.emoji.name ?? r.emoji.toString()) === emoji);
}

/**
 * @param messages - 新しい順
 * @param force - true なら ✅ を無視し、すべて未処理として扱う
 * @returns 未処理メッセージ (古い順) と、さらに履歴が必要か
 */
function determineUnprocessedMessages(
  messages: Message[],
  hasMore: boolean,
  force: boolean,
): { unprocessedMessages: Message[]; needMoreHistory: boolean } {
  if (messages.length === 0) return { unprocessedMessages: [], needMoreHistory: false };

  const latestProcessedIndex = force ? -1 : messages.findIndex((msg) => hasReaction(msg, "✅"));
  if (latestProcessedIndex === -1) {
    if (hasMore) return { unprocessedMessages: [], needMoreHistory: true };
    return { unprocessedMessages: messages.slice().reverse(), needMoreHistory: false };
  }
  return { unprocessedMessages: messages.slice(0, latestProcessedIndex).reverse(), needMoreHistory: false };
}

async function fetchUnprocessedMessages(
  channel: TextChannel,
  allowedUserId: string | undefined,
  force: boolean,
): Promise<Message[]> {
  const allMessages: Message[] = [];
  for (let attempt = 0; attempt < MAX_HISTORY_ATTEMPTS; attempt++) {
    const messages = await fetchHistory(channel, HISTORY_BATCH_SIZE, attempt * HISTORY_BATCH_SIZE, allowedUserId);
    allMessages.push(...messages);
    const hasMore = messages.length === HISTORY_BATCH_SIZE;
    const result = determineUnprocessedMessages(allMessages, hasMore, force);
    if (!result.needMoreHistory) return result.unprocessedMessages;
  }
  console.warn(`[ocr] Reached max history attempts (${MAX_HISTORY_ATTEMPTS}), processing available messages`);
  return determineUnprocessedMessages(allMessages, false, force).unprocessedMessages;
}

// ---------------------------------------------------------------------------
// OCR
// ---------------------------------------------------------------------------

function isImage(attachment: Attachment): boolean {
  if (attachment.contentType?.startsWith("image/")) return true;
  return /\.(png|jpe?g|gif|webp|bmp)$/i.test(attachment.name);
}

async function downloadImage(url: string): Promise<Buffer> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Failed to download ${url}: ${res.status} ${res.statusText}`);
  return Buffer.from(await res.arrayBuffer());
}

/** 白いカードを検出できなかった画像のメモ */
interface UndetectedImage {
  message: Message;
  displayName: string;
  /** メッセージ内の画像の何枚目か (1 始まり) */
  index: number;
  attachment: Attachment;
}

/**
 * @returns 白いカードを検出できなかった画像
 */
/**
 * サーバープロフィールの表示名を取得する。
 * 履歴 API で取得したメッセージには member 情報が含まれず message.member が null になるため、
 * メンバーを個別に取得する (1 人分の取得は REST なので GuildMembers インテント不要。結果はキャッシュされる)
 */
async function getDisplayName(message: Message): Promise<string> {
  const member =
    message.member ?? (await message.guild?.members.fetch(message.author.id).catch(() => null));
  return member?.displayName ?? message.author.displayName;
}

/** OCR 結果中の「〇〇のメインスキル!」 (全角の ！ も許容) */
const MAIN_SKILL_PATTERN = /のメインスキル[!！]/;

/**
 * OCR 結果から「〇〇のメインスキル!」より後ろの効果を取り出し、改行を半角スペースにする
 * @returns 見つからない、または効果が空なら undefined (読み取り失敗)
 */
function extractSkillEffect(text: string): string | undefined {
  const match = MAIN_SKILL_PATTERN.exec(text);
  if (!match) return undefined;
  const effect = text
    .slice(match.index + match[0].length)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "")
    .join(" ");
  return effect === "" ? undefined : effect;
}

async function processMessage(
  worker: Worker,
  sheets: SheetsAppender,
  message: Message,
): Promise<UndetectedImage[]> {
  const displayName = await getDisplayName(message);
  const undetected: UndetectedImage[] = [];
  const rows: string[][] = [];

  // 1. 👀
  const eyes = await message.react("👀");

  const images = [...message.attachments.values()].filter(isImage);
  if (images.length === 0) {
    console.log(`[${displayName}] (画像なし) message ${message.id}`);
  }

  /** リプライに載せる各スキルの効果 */
  const effects: string[] = [];
  for (const [i, attachment] of images.entries()) {
    // 2. ダウンロード
    const buffer = await downloadImage(attachment.url);

    // 3. 下半分の白いカードを検出し、アイコン除去・二値化してから OCR
    const texts = await ocrCards(worker, buffer);

    // 4. 出力 (カードが見つからない、または効果を読み取れないカードがあれば読み取り失敗)
    console.log(`----- ${displayName} (${attachment.name}) -----`);
    let failed = texts.length === 0;
    if (failed) {
      console.log("(白いカードが見つかりません)");
    }
    for (const [j, text] of texts.entries()) {
      const index = `${i + 1}-${j + 1}`;
      const effect = extractSkillEffect(text);
      if (effect === undefined) {
        console.log(`${index}: (スキルを読み取れません) ${text}`);
        failed = true;
        continue;
      }
      effects.push(effect);
      console.log(`${index}: ${text}`);
      const channelName = ("name" in message.channel ? message.channel.name : null) ?? message.channelId;
      rows.push([channelName, displayName, formatDate(message.createdAt), index, text, message.url]);
    }
    if (failed) {
      undetected.push({ message, displayName, index: i + 1, attachment });
    }
  }

  // 5. スプレッドシートに追記 (失敗したら例外で抜け、✅ はつけない)
  await sheets.append(rows);

  // 6. ✅ (処理中の 👀 は外す)
  await message.react("✅");
  await eyes.users.remove();

  // 7. 記録したカード数と、検出できなかった画像を返信
  const lines: string[] = [];
  if (undetected.length > 0) {
    const indices = undetected.map((u) => u.index).join("、");
    lines.push(`⚠️${indices}枚目の画像は自動検出できませんでした。`);
    lines.push("");
  }
  if (effects.length > 0) {
    lines.push(`ℹ️${effects.length}件のスキルを記録しました。`);
    lines.push(...effects.map((effect) => `* ${effect}`));
  }
  if (lines.length > 0) {
    await message.reply(lines.join("\n"));
  }

  return undetected;
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  const { token, user } = loadDiscordConfig(opts.configPath);
  const sheets = new SheetsAppender(loadSheetsConfig());

  const client = new Client({
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.MessageContent,
      GatewayIntentBits.GuildMessageReactions,
    ],
  });

  const ready = new Promise<void>((resolve) => client.once("clientReady", () => resolve()));
  await client.login(token);
  await ready;
  console.log(`[ocr] Logged in as ${client.user?.tag}`);

  let worker: Worker | undefined;
  try {
    const channel = client.channels.cache.find(
      (ch) => ch instanceof TextChannel && ch.name === opts.channelName,
    ) as TextChannel | undefined;
    if (!channel) throw new Error(`Channel "${opts.channelName}" not found`);

    const messages = await fetchUnprocessedMessages(channel, opts.allUsers ? undefined : user, opts.force);
    console.log(
      `[ocr] Found ${messages.length} ${opts.force ? "" : "unprocessed "}message(s) in #${channel.name}` +
        (opts.force ? " (force)" : ""),
    );
    if (messages.length === 0) return;

    worker = await createWorker("jpn");
    const undetected: UndetectedImage[] = [];
    for (const message of messages) {
      try {
        undetected.push(...(await processMessage(worker, sheets, message)));
      } catch (err) {
        console.error(`[ocr] Error processing message ${message.id}:`, err);
      }
    }

    // 検出できなかった画像のメモ
    if (undetected.length > 0) {
      console.log(`===== 白いカードを検出できなかった画像 (${undetected.length} 枚) =====`);
      for (const u of undetected) {
        console.log(`${u.displayName} ${u.index}枚目 ${u.message.url} ${u.attachment.url}`);
      }
    }
  } finally {
    await worker?.terminate();
    await client.destroy();
  }
}

main().then(
  () => process.exit(0),
  (err) => {
    console.error(err);
    process.exit(1);
  },
);
