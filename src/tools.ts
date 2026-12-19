// Read-only YNAB tools. Nothing here changes data in YNAB.

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { YnabClient, fromMilliunits as m } from "./ynab.js";

const ID = /^[0-9a-fA-F-]{36}$/;
const budgetId = z
  .string()
  .regex(/^([0-9a-fA-F-]{36}|last-used)$/, "Use a budget id from list_budgets, or 'last-used'")
  .default("last-used")
  .describe("Budget id from list_budgets, or 'last-used' (default) for the budget you used most recently");
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD");
const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true };

function result(data: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
}

function path(budget: string, ...rest: string[]) {
  return "/plans/" + [budget, ...rest].map(encodeURIComponent).join("/");
}

/* ---- YNAB response shapes (only the fields used here) ---- */

interface Plan {
  id: string;
  name: string;
  last_modified_on?: string;
  first_month?: string;
  last_month?: string;
  currency_format?: { iso_code?: string };
}
interface Account {
  id: string;
  name: string;
  type: string;
  on_budget: boolean;
  closed: boolean;
  deleted: boolean;
  balance: number;
  cleared_balance: number;
  uncleared_balance: number;
  note?: string | null;
  last_reconciled_at?: string | null;
}
interface Category {
  id: string;
  name: string;
  category_group_name?: string;
  hidden: boolean;
  deleted: boolean;
  budgeted: number;
  activity: number;
  balance: number;
  note?: string | null;
  goal_type?: string | null;
  goal_target?: number | null;
  goal_percentage_complete?: number | null;
  goal_under_funded?: number | null;
}
interface CategoryGroup {
  id: string;
  name: string;
  hidden: boolean;
  deleted: boolean;
  categories: Category[];
}
interface SubTransaction {
  id: string;
  amount: number;
  memo?: string | null;
  payee_name?: string | null;
  category_id?: string | null;
  category_name?: string | null;
  deleted?: boolean;
}
interface Transaction {
  id: string;
  date: string;
  amount: number;
  memo?: string | null;
  cleared: string;
  approved: boolean;
  flag_color?: string | null;
  account_id: string;
  account_name: string;
  payee_id?: string | null;
  payee_name?: string | null;
  category_id?: string | null;
  category_name?: string | null;
  transfer_account_id?: string | null;
  deleted: boolean;
  type?: string; // present on "hybrid" transactions from the category endpoint
  parent_transaction_id?: string | null;
  subtransactions?: SubTransaction[];
}
interface Payee {
  id: string;
  name: string;
  transfer_account_id?: string | null;
  deleted: boolean;
}

function slimCategory(c: Category) {
  return {
    id: c.id,
    name: c.name,
    assigned: m(c.budgeted),
    activity: m(c.activity),
    available: m(c.balance),
    ...(c.goal_type
      ? {
          goal: {
            type: c.goal_type,
            target: m(c.goal_target),
            percent_complete: c.goal_percentage_complete ?? null,
            underfunded: m(c.goal_under_funded),
          },
        }
      : {}),
    ...(c.hidden ? { hidden: true } : {}),
    ...(c.note ? { note: c.note } : {}),
  };
}

function slimTransaction(t: Transaction) {
  return {
    id: t.id,
    date: t.date,
    amount: m(t.amount),
    payee: t.payee_name ?? null,
    category: t.category_name ?? null,
    account: t.account_name,
    memo: t.memo ?? null,
    cleared: t.cleared,
    approved: t.approved,
    ...(t.flag_color ? { flag: t.flag_color } : {}),
    ...(t.transfer_account_id ? { transfer: true } : {}),
    ...(t.parent_transaction_id ? { split_of: t.parent_transaction_id } : {}),
    ...(t.subtransactions && t.subtransactions.length
      ? {
          splits: t.subtransactions
            .filter((s) => !s.deleted)
            .map((s) => ({ amount: m(s.amount), category: s.category_name ?? null, payee: s.payee_name ?? null, memo: s.memo ?? null })),
        }
      : {}),
  };
}

export function registerTools(server: McpServer, ynab: YnabClient) {
  server.registerTool(
    "list_budgets",
    {
      title: "List budgets",
      description: "List your YNAB budgets with their ids, currency and date range. Start here to get a budget id.",
      inputSchema: {},
      annotations: readOnly,
    },
    async () => {
      const data = await ynab.get<{ plans: Plan[]; default_plan?: Plan | null }>("/plans");
      return result({
        budgets: data.plans.map((p) => ({
          id: p.id,
          name: p.name,
          currency: p.currency_format?.iso_code ?? null,
          first_month: p.first_month ?? null,
          last_month: p.last_month ?? null,
          last_modified_on: p.last_modified_on ?? null,
        })),
        default_budget_id: data.default_plan?.id ?? null,
      });
    },
  );

  server.registerTool(
    "list_accounts",
    {
      title: "List accounts",
      description: "List accounts in a budget with current, cleared and uncleared balances (in the budget's currency).",
      inputSchema: {
        budget_id: budgetId,
        include_closed: z.boolean().default(false).describe("Include closed accounts"),
      },
      annotations: readOnly,
    },
    async ({ budget_id, include_closed }) => {
      const data = await ynab.get<{ accounts: Account[] }>(path(budget_id, "accounts"));
      const accounts = data.accounts
        .filter((a) => !a.deleted && (include_closed || !a.closed))
        .map((a) => ({
          id: a.id,
          name: a.name,
          type: a.type,
          on_budget: a.on_budget,
          balance: m(a.balance),
          cleared_balance: m(a.cleared_balance),
          uncleared_balance: m(a.uncleared_balance),
          ...(a.closed ? { closed: true } : {}),
          ...(a.note ? { note: a.note } : {}),
          last_reconciled_at: a.last_reconciled_at ?? null,
        }));
      return result({ accounts });
    },
  );

  server.registerTool(
    "list_categories",
    {
      title: "List categories",
      description:
        "List category groups and categories for the current month: assigned, activity, available, and goal progress. Use get_month for another month.",
      inputSchema: {
        budget_id: budgetId,
        include_hidden: z.boolean().default(false).describe("Include hidden categories"),
      },
      annotations: readOnly,
    },
    async ({ budget_id, include_hidden }) => {
      const data = await ynab.get<{ category_groups: CategoryGroup[] }>(path(budget_id, "categories"));
      const groups = data.category_groups
        .filter((g) => !g.deleted && (include_hidden || !g.hidden))
        .map((g) => ({
          id: g.id,
          name: g.name,
          categories: g.categories.filter((c) => !c.deleted && (include_hidden || !c.hidden)).map(slimCategory),
        }));
      return result({ category_groups: groups });
    },
  );

  server.registerTool(
    "get_month",
    {
      title: "Get budget month",
      description:
        "Get a month's summary (income, assigned, activity, Ready to Assign, age of money) and every category's assigned, activity and available amounts for that month.",
      inputSchema: {
        budget_id: budgetId,
        month: z
          .string()
          .regex(/^(current|\d{4}-\d{2}-01)$/, "Use 'current' or the first day of a month, e.g. 2026-11-01")
          .default("current")
          .describe("'current' (default) or the first day of the month, e.g. 2026-11-01"),
        include_hidden: z.boolean().default(false).describe("Include hidden categories"),
      },
      annotations: readOnly,
    },
    async ({ budget_id, month, include_hidden }) => {
      const data = await ynab.get<{
        month: {
          month: string;
          note?: string | null;
          income: number;
          budgeted: number;
          activity: number;
          to_be_budgeted: number;
          age_of_money?: number | null;
          categories: Category[];
        };
      }>(path(budget_id, "months", month));
      const mo = data.month;
      return result({
        month: mo.month,
        income: m(mo.income),
        assigned: m(mo.budgeted),
        activity: m(mo.activity),
        ready_to_assign: m(mo.to_be_budgeted),
        age_of_money_days: mo.age_of_money ?? null,
        ...(mo.note ? { note: mo.note } : {}),
        categories: mo.categories
          .filter((c) => !c.deleted && (include_hidden || !c.hidden))
          .map((c) => ({ group: c.category_group_name ?? null, ...slimCategory(c) })),
      });
    },
  );

  server.registerTool(
    "list_transactions",
    {
      title: "List transactions",
      description:
        "List transactions, newest first. Filter by date range, by one account, category or payee, by type (unapproved or uncategorized), or by text in payee, memo or category. Amounts are negative for outflows. Returns at most `limit` rows and says if more matched.",
      inputSchema: {
        budget_id: budgetId,
        since_date: isoDate.optional().describe("Earliest date, YYYY-MM-DD. Defaults to 30 days ago."),
        until_date: isoDate.optional().describe("Latest date, YYYY-MM-DD"),
        account_id: z.string().regex(ID).optional().describe("Only this account (id from list_accounts)"),
        category_id: z.string().regex(ID).optional().describe("Only this category (id from list_categories); split lines are included"),
        payee_id: z.string().regex(ID).optional().describe("Only this payee (id from list_payees)"),
        type: z.enum(["unapproved", "uncategorized"]).optional().describe("Only unapproved or uncategorized transactions"),
        search: z.string().max(100).optional().describe("Case-insensitive text to match in payee, memo or category"),
        limit: z.number().int().min(1).max(500).default(100).describe("Maximum rows to return (1-500, default 100)"),
      },
      annotations: readOnly,
    },
    async ({ budget_id, since_date, until_date, account_id, category_id, payee_id, type, search, limit }) => {
      const filters = [account_id, category_id, payee_id].filter(Boolean).length;
      if (filters > 1) {
        return { isError: true, content: [{ type: "text" as const, text: "Use only one of account_id, category_id or payee_id." }] };
      }
      const since = since_date ?? new Date(Date.now() - 30 * 86_400_000).toISOString().slice(0, 10);
      const endpoint = account_id
        ? path(budget_id, "accounts", account_id, "transactions")
        : category_id
          ? path(budget_id, "categories", category_id, "transactions")
          : payee_id
            ? path(budget_id, "payees", payee_id, "transactions")
            : path(budget_id, "transactions");

      const data = await ynab.get<{ transactions: Transaction[] }>(endpoint, { since_date: since, until_date, type });
      const needle = search?.toLowerCase();
      const matched = data.transactions
        .filter((t) => !t.deleted)
        .filter((t) => !until_date || t.date <= until_date)
        .filter(
          (t) =>
            !needle ||
            [t.payee_name, t.memo, t.category_name].some((v) => v?.toLowerCase().includes(needle)) ||
            (t.subtransactions ?? []).some((s) => [s.payee_name, s.memo, s.category_name].some((v) => v?.toLowerCase().includes(needle))),
        )
        .sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));

      const rows = matched.slice(0, limit).map(slimTransaction);
      const total = matched.reduce((sum, t) => sum + t.amount, 0);
      return result({
        since_date: since,
        until_date: until_date ?? null,
        matched: matched.length,
        returned: rows.length,
        truncated: matched.length > rows.length,
        total_of_matched: m(total),
        transactions: rows,
      });
    },
  );

  server.registerTool(
    "get_transaction",
    {
      title: "Get transaction",
      description: "Get one transaction by id, including its split lines.",
      inputSchema: {
        budget_id: budgetId,
        transaction_id: z.string().min(1).max(100).regex(/^[\w-]+$/).describe("Transaction id from list_transactions"),
      },
      annotations: readOnly,
    },
    async ({ budget_id, transaction_id }) => {
      const data = await ynab.get<{ transaction: Transaction }>(path(budget_id, "transactions", transaction_id));
      return result(slimTransaction(data.transaction));
    },
  );

  server.registerTool(
    "list_payees",
    {
      title: "List payees",
      description: "List payees in a budget with their ids, for filtering transactions by payee.",
      inputSchema: {
        budget_id: budgetId,
        search: z.string().max(100).optional().describe("Case-insensitive text to match in the payee name"),
      },
      annotations: readOnly,
    },
    async ({ budget_id, search }) => {
      const data = await ynab.get<{ payees: Payee[] }>(path(budget_id, "payees"));
      const needle = search?.toLowerCase();
      const payees = data.payees
        .filter((p) => !p.deleted && (!needle || p.name.toLowerCase().includes(needle)))
        .map((p) => ({ id: p.id, name: p.name, ...(p.transfer_account_id ? { transfer: true } : {}) }));
      return result({ payees });
    },
  );
}
