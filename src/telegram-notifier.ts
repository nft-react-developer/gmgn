import { HttpRequestError, type RetryPolicy, withRetry } from "./retry.js";

export type TelegramUpdate = {
  update_id: number;
  message?: {
    text?: string;
    chat: {
      id: number | string;
    };
  };
  callback_query?: {
    id: string;
    data?: string;
    message?: {
      chat: {
        id: number | string;
      };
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

export type TelegramInlineButton = {
  text: string;
  callback_data: string;
};

export type TelegramMessage = {
  text: string;
  entities?: TelegramMessageEntity[];
  reply_markup?: {
    inline_keyboard: TelegramInlineButton[][];
  };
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

  async answerCallbackQuery(callbackQueryId: string): Promise<void> {
    const url = new URL(`/bot${this.botToken}/answerCallbackQuery`, this.apiBaseUrl);

    await withRetry(async () => {
      const response = await fetch(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
        },
        body: JSON.stringify({
          callback_query_id: callbackQueryId,
        }),
      });

      if (!response.ok) {
        throw new HttpRequestError("Telegram", response.status, "answerCallbackQuery");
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
          allowed_updates: ["message", "callback_query"],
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

export function buildCodeMessage(text: string, values: string[]): TelegramMessage {
  const entities = findCodeEntities(text, values);

  return {
    text,
    ...(entities.length === 0 ? {} : { entities }),
  };
}

export function buildAddressCodeMessage(text: string, addresses: string[]): TelegramMessage {
  const entities = findAddressLineCodeEntities(text, addresses);

  return {
    text,
    ...(entities.length === 0 ? {} : { entities }),
  };
}

function findAddressLineCodeEntities(text: string, addresses: string[]): TelegramMessageEntity[] {
  const entities: TelegramMessageEntity[] = [];

  for (const address of [...new Set(addresses.filter((item) => item.length > 0))]) {
    const addressLine = `Address: ${address}`;
    let lineOffset = text.indexOf(addressLine);

    while (lineOffset !== -1) {
      entities.push({
        type: "code",
        offset: lineOffset + "Address: ".length,
        length: address.length,
      });

      lineOffset = text.indexOf(addressLine, lineOffset + addressLine.length);
    }
  }

  return entities.sort((left, right) => left.offset - right.offset);
}

function findCodeEntities(text: string, values: string[]): TelegramMessageEntity[] {
  const entities: TelegramMessageEntity[] = [];

  for (const value of [...new Set(values.filter((item) => item.length > 0))]) {
    let offset = text.indexOf(value);

    while (offset !== -1) {
      entities.push({
        type: "code",
        offset,
        length: value.length,
      });

      offset = text.indexOf(value, offset + value.length);
    }
  }

  return entities.sort((left, right) => left.offset - right.offset);
}
