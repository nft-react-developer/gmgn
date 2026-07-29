import { HttpRequestError, type RetryPolicy, withRetry } from "./retry.js";

export type TelegramUpdate = {
  update_id: number;
  message?: {
    text?: string;
    chat: {
      id: number | string;
    };
  };
};

export type TelegramBotCommand = {
  command: string;
  description: string;
};

export type TelegramMessageEntity = {
  type: "code";
  offset: number;
  length: number;
};

export type TelegramMessage = {
  text: string;
  entities?: TelegramMessageEntity[];
};

type TelegramApiResponse<TResult> = {
  ok: boolean;
  result?: TResult;
  description?: string;
};

export class TelegramNotifier {
  constructor(
    private readonly botToken: string,
    private readonly chatId: string,
    private readonly apiBaseUrl: string,
    private readonly retryPolicy: RetryPolicy,
  ) {}

  async sendMessage(message: string | TelegramMessage): Promise<void> {
    await this.sendMessageToChat(this.chatId, message);
  }

  async setMyCommands(commands: TelegramBotCommand[]): Promise<void> {
    const url = new URL(`/bot${this.botToken}/setMyCommands`, this.apiBaseUrl);

    await withRetry(async () => {
      const response = await fetch(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
        },
        body: JSON.stringify({
          commands,
        }),
      });

      if (!response.ok) {
        throw new HttpRequestError("Telegram", response.status, "setMyCommands");
      }

      const body = (await response.json()) as TelegramApiResponse<boolean>;

      if (!body.ok) {
        throw new Error(`Telegram setMyCommands failed: ${body.description ?? "unknown error"}`);
      }

      return undefined;
    }, this.retryPolicy);
  }

  async sendMessageToChat(chatId: string, message: string | TelegramMessage): Promise<void> {
    const url = new URL(`/bot${this.botToken}/sendMessage`, this.apiBaseUrl);
    const payload = typeof message === "string" ? { text: message } : message;

    await withRetry(async () => {
      const response = await fetch(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
        },
        body: JSON.stringify({
          chat_id: chatId,
          ...payload,
          disable_web_page_preview: true,
        }),
      });

      if (!response.ok) {
        throw new HttpRequestError("Telegram", response.status, "sendMessage");
      }

      return undefined;
    }, this.retryPolicy);
  }

  async getUpdates(offset?: number): Promise<TelegramUpdate[]> {
    const url = new URL(`/bot${this.botToken}/getUpdates`, this.apiBaseUrl);

    const body = await withRetry(async () => {
      const response = await fetch(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
        },
        body: JSON.stringify({
          offset,
          timeout: 0,
          allowed_updates: ["message"],
        }),
      });

      if (!response.ok) {
        throw new HttpRequestError("Telegram", response.status, "getUpdates");
      }

      return (await response.json()) as TelegramApiResponse<TelegramUpdate[]>;
    }, this.retryPolicy);

    if (!body.ok || body.result === undefined) {
      throw new Error(`Telegram getUpdates failed: ${body.description ?? "unknown error"}`);
    }

    return body.result;
  }
}
