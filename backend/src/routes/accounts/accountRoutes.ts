import { Router } from "express";
import { getReactiveClient } from "../../reactive";

type AccountData = {
  accountId: number;
  investorId: number;
  accountNumber: string;
  balance: string;
  availableBalance: string;
  availableForLoan: string;
  interestRate: string;
  loanToValueRatio: string;
  currency: string;
  openedDate: string | null;
  status: string;
  bankAccountId: string | null;
  bankAccountStatus: string | null;
  createdAt: string | null;
  updatedAt: string | null;
  totalOutstandingLoans: string;
  earningsYtd: string;
  loanInterestRate: string;
};

function mapAccountRowToData(data: any): AccountData {
  return {
    accountId: Number(data.account_id),
    investorId: Number(data.investor_id),
    accountNumber: String(data.account_number ?? ""),
    balance: String(data.balance ?? "0"),
    availableBalance: String(data.available_balance ?? "0"),
    availableForLoan: String(data.available_for_loan ?? "0"),
    interestRate: String(data.interest_rate ?? "0"),
    loanToValueRatio: String(data.loan_to_value_ratio ?? "0"),
    currency: String(data.currency ?? "USD"),
    openedDate: data.opened_date ?? null,
    status: String(data.status ?? "active"),
    bankAccountId: data.bank_account_id == null ? null : String(data.bank_account_id),
    bankAccountStatus: data.bank_account_status ?? null,
    createdAt: data.created_at ?? null,
    updatedAt: data.updated_at ?? null,
    totalOutstandingLoans: String(data.total_outstanding_loans ?? "0"),
    earningsYtd: String(data.earnings_ytd ?? "0"),
    loanInterestRate: String(data.loan_interest_rate ?? "0"),
  };
}

async function findAccountById(accountId: number): Promise<AccountData | null> {
  const db = getReactiveClient() as any;
  const { data, error } = await db
    .from("accounts")
    .select(
      "account_id,investor_id,account_number,balance,available_balance,available_for_loan,interest_rate,loan_to_value_ratio,currency,opened_date,status,bank_account_id,bank_account_status,created_at,updated_at"
    )
    .eq("account_id", accountId)
    .limit(1)
    .maybeSingle();
  if (error) throw new Error(error.message || "Failed to load account");
  return data ? mapAccountRowToData(data) : null;
}

async function findAccountByInvestorId(investorId: number): Promise<AccountData | null> {
  const db = getReactiveClient() as any;
  const { data, error } = await db
    .from("accounts")
    .select(
      "account_id,investor_id,account_number,balance,available_balance,available_for_loan,interest_rate,loan_to_value_ratio,currency,opened_date,status,bank_account_id,bank_account_status,created_at,updated_at"
    )
    .eq("investor_id", investorId)
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) throw new Error(error.message || "Failed to load account");
  return data ? mapAccountRowToData(data) : null;
}

async function findAccountByAccountNumber(accountNumber: string): Promise<AccountData | null> {
  const db = getReactiveClient() as any;
  const { data, error } = await db
    .from("accounts")
    .select(
      "account_id,investor_id,account_number,balance,available_balance,available_for_loan,interest_rate,loan_to_value_ratio,currency,opened_date,status,bank_account_id,bank_account_status,created_at,updated_at"
    )
    .eq("account_number", accountNumber)
    .limit(1)
    .maybeSingle();
  if (error) throw new Error(error.message || "Failed to load account");
  return data ? mapAccountRowToData(data) : null;
}

export const accountRoutes = Router();

accountRoutes.get("/api/accounts/investor/:investorId", async (req, res) => {
  try {
    const account = await findAccountByInvestorId(Number(req.params.investorId));
    if (!account) return res.status(404).json({ success: false, message: "Account not found" });

    return res.json({
      success: true,
      data: {
        accountId: Number(account.accountId),
        investorId: Number(account.investorId),
        accountNumber: account.accountNumber || `ACCT-${account.accountId}`,
        balance: Number(account.balance ?? 0),
        availableBalance: Number(account.availableBalance ?? account.balance ?? 0),
        availableForLoan: Number(account.availableForLoan ?? 0),
        interestRate: Number(account.interestRate ?? 0),
        loanToValueRatio: Number(account.loanToValueRatio ?? 0),
        currency: account.currency ?? "USD",
        status: account.status ?? "active",
        bankAccountId: account.bankAccountId ?? null,
        bankAccountStatus: account.bankAccountStatus ?? "unlinked",
        openedDate: account.openedDate ?? account.createdAt,
        createdAt: account.createdAt ?? null,
        updatedAt: account.updatedAt ?? null,
      },
    });
  } catch {
    return res.status(500).json({ success: false, message: "Failed to load account" });
  }
});

accountRoutes.get("/api/accounts/number/:accountNumber", async (req, res) => {
  try {
    const account = await findAccountByAccountNumber(String(req.params.accountNumber || "").trim());
    if (!account) return res.status(404).json({ success: false, message: "Account not found" });
    return res.json({ success: true, data: account });
  } catch {
    return res.status(500).json({ success: false, message: "Failed to load account" });
  }
});

accountRoutes.get("/api/accounts/:accountId/summary", async (req, res) => {
  try {
    const account = await findAccountById(Number(req.params.accountId));
    if (!account) return res.status(404).json({ success: false, message: "Account summary not found" });

    const balance = Number(account.balance ?? 0);
    const loanToValueRatio = Number(account.loanToValueRatio ?? 0.6);
    const maxLoanAmount = balance * loanToValueRatio;
    const totalOutstandingLoans = Number(account.totalOutstandingLoans ?? 0);
    const availableForLoan = Math.max(0, maxLoanAmount - totalOutstandingLoans);

    return res.json({
      success: true,
      data: {
        accountId: Number(account.accountId),
        investorId: Number(account.investorId ?? 0),
        accountNumber: account.accountNumber || `ACCT-${account.accountId}`,
        balance: balance.toFixed(2),
        availableBalance: Number(account.availableBalance ?? balance).toFixed(2),
        maxLoanAmount: maxLoanAmount.toFixed(2),
        availableForLoan: availableForLoan.toFixed(2),
        totalOutstandingLoans: totalOutstandingLoans.toFixed(2),
        earningsYtd: Number(account.earningsYtd ?? 0).toFixed(2),
        interestRate: Number(account.interestRate ?? 0),
        loanToValueRatio,
        loanInterestRate: Number(account.loanInterestRate ?? 0),
        status: account.status ?? "active",
        hasAvailableCredit: availableForLoan > 0,
        hasActiveLoans: totalOutstandingLoans > 0,
      },
    });
  } catch {
    return res.status(500).json({ success: false, message: "Failed to load account summary" });
  }
});

accountRoutes.get("/api/accounts/:accountId/balance-history", async (req, res) => {
  try {
    const accountId = Number(req.params.accountId);
    const db = getReactiveClient() as any;

    let history: any[] = [];
    const byDaily = await db
      .from("account_balance_history")
      .select("*")
      .or(`account_id.eq.${accountId},id.eq.${accountId}`)
      .order("date", { ascending: true });

    if (!byDaily.error && byDaily.data && byDaily.data.length > 0) {
      history = byDaily.data;
    } else {
      const accountResult = await db
        .from("accounts")
        .select("investor_id")
        .eq("account_id", accountId)
        .limit(1)
        .maybeSingle();
      const investorId = Number(accountResult.data?.investor_id);
      const tx = await db
        .from("transactions")
        .select("type,amount,created_at,user_id")
        .eq("user_id", investorId)
        .order("created_at", { ascending: true });
      if (!tx.error && tx.data) {
        let runningValue = 0;
        history = tx.data.map((row: any) => ({
          /* date: String(row.created_at).slice(0, 10), */
          date: row.created_at,
          value: (() => {
            const amount = Number(row.amount ?? 0);
            const type = String(row.type ?? "").toLowerCase();
            const signedAmount = ["withdrawal", "transfer_out", "loan_payment", "loss", "fee"].includes(type) ? -amount : amount;
            runningValue += Number.isFinite(signedAmount) ? signedAmount : 0;
            return runningValue;
          })(),
        }));
      }
    }

    return res.json({
      success: true,
      data: history.map((row: any) => ({
        /* date: row.date ?? String(row.created_at).slice(0, 10), */
        date: row.date ?? row.created_at,
        value: Number(row.value ?? 0),
      })),
    });
  } catch {
    return res.status(500).json({ success: false, message: "Failed to load balance history" });
  }
});
