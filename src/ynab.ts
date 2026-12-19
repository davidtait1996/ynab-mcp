// Minimal read-only client for the YNAB API (https://api.ynab.com/v1).
// YNAB calls budgets "plans" in its API; the tools still say "budget" for clarity.

const BASE_URL = "https://api.ynab.com/v1";

export class YnabError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

export class YnabClient {
  constructor(private readonly token: string) {}

  async get<T>(path: string, query: Record<string, string | undefined> = {}): Promise<T> {
    const url = new URL(BASE_URL + path);
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined) url.searchParams.set(key, value);
    }

    let response: Response;
    try {
      response = await fetch(url, {
        headers: { Authorization: `Bearer ${this.token}`, Accept: "application/json" },
        signal: AbortSignal.timeout(30_000),
      });
    } catch (err) {
      throw new YnabError(`Could not reach the YNAB API: ${(err as Error).message}`, 0);
    }

    if (!response.ok) {
      let detail = response.statusText;
      try {
        const body = (await response.json()) as { error?: { name?: string; detail?: string } };
        detail = body.error?.detail ?? body.error?.name ?? detail;
      } catch {
        /* body was not JSON */
      }
      const hints: Record<number, string> = {
        401: " Check YNAB_ACCESS_TOKEN in your .env file.",
        404: " Check the budget, account, category or transaction id.",
        429: " YNAB allows 200 requests per hour per token; try again later.",
      };
      throw new YnabError(`YNAB API error ${response.status}: ${detail}.${hints[response.status] ?? ""}`, response.status);
    }

    const body = (await response.json()) as { data: T };
    return body.data;
  }
}

/** Converts YNAB milliunits (1000 = 1.00) to a currency amount. */
export function fromMilliunits(value: number | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  return Math.round(value) / 1000;
}
