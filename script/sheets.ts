/**
 * Google Spreadsheet に行を追記する
 *
 * サービスアカウントの credential JSON で認証し、Sheets API v4 の values.append を呼ぶ。
 * 事前に、対象スプレッドシートを credential JSON の client_email に「編集者」で共有しておくこと。
 */

import { GoogleAuth } from "google-auth-library";

const SCOPES = ["https://www.googleapis.com/auth/spreadsheets"];

export interface SheetsConfig {
  /** サービスアカウントの credential JSON のパス */
  credentialsPath: string;
  /** スプレッドシート ID (URL の /d/<ID>/edit の部分) */
  spreadsheetId: string;
  /** 追記先のシート名 (省略時は先頭のシート) */
  sheetName?: string;
}

export class SheetsAppender {
  private readonly auth: GoogleAuth;

  constructor(private readonly config: SheetsConfig) {
    this.auth = new GoogleAuth({ keyFile: config.credentialsPath, scopes: SCOPES });
  }

  /**
   * シートの末尾に行を追記する。
   * 値は RAW で書き込む (OCR 結果が "=" などで始まっても数式として解釈させない)
   */
  async append(rows: string[][]): Promise<void> {
    if (rows.length === 0) return;
    const client = await this.auth.getClient();
    const { sheetName } = this.config;
    const range = encodeURIComponent(sheetName ? `'${sheetName.replace(/'/g, "''")}'!A1` : "A1");
    const url =
      `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(this.config.spreadsheetId)}` +
      `/values/${range}:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`;
    await client.request({ url, method: "POST", data: { values: rows } });
  }
}
