import type { PoolClient } from "pg";

export interface UserDataPurgeCounts {
  user: number;
  investor: number;
  account: number;
  transactions: number;
  sessions: number;
  fundCashflowRequests: number;
  fundTransactions: number;
  statements: number;
  documentSignatures: number;
  sharePriceUserImpacts: number;
  allocations: number;
  supportTicketReplies: number;
  supportTickets: number;
  mfaVerificationCodes: number;
  passwordResetTokens: number;
  accountBalanceHistory: number;
  dailyAccountBalance: number;
  dailyInterestAccrual: number;
  accountsReset: number;
}

export interface PurgeUserScopedDataOptions {
  /** When true, also deletes users, accounts, and investors rows. */
  deleteCoreRecords: boolean;
}

export interface PurgeUserScopedDataResult {
  userId: number;
  investorId: number | null;
  counts: UserDataPurgeCounts;
}

function emptyCounts(): UserDataPurgeCounts {
  return {
    user: 0,
    investor: 0,
    account: 0,
    transactions: 0,
    sessions: 0,
    fundCashflowRequests: 0,
    fundTransactions: 0,
    statements: 0,
    documentSignatures: 0,
    sharePriceUserImpacts: 0,
    allocations: 0,
    supportTicketReplies: 0,
    supportTickets: 0,
    mfaVerificationCodes: 0,
    passwordResetTokens: 0,
    accountBalanceHistory: 0,
    dailyAccountBalance: 0,
    dailyInterestAccrual: 0,
    accountsReset: 0,
  };
}

/**
 * Removes user-linked operational data. Optionally deletes core identity rows
 * (users, accounts, investors) when deleteCoreRecords is true.
 */
export async function purgeUserScopedData(
  client: PoolClient,
  userId: number,
  options: PurgeUserScopedDataOptions
): Promise<PurgeUserScopedDataResult> {
  const userResult = await client.query<{ id: string; investor_id: string | null }>(
    "SELECT id::text AS id, investor_id::text AS investor_id FROM users WHERE id = $1 LIMIT 1",
    [userId]
  );

  if (userResult.rows.length === 0) {
    throw new Error("USER_NOT_FOUND");
  }

  const investorId =
    userResult.rows[0]?.investor_id == null ? null : Number(userResult.rows[0].investor_id);

  const accountResult = await client.query<{ account_id: string }>(
    "SELECT account_id::text AS account_id FROM accounts WHERE investor_id = $1 ORDER BY created_at DESC",
    [investorId ?? userId]
  );
  const accountIds = accountResult.rows
    .map((row) => Number(row.account_id))
    .filter((id) => Number.isFinite(id));

  const counts = emptyCounts();

  const idsForUserScopedData = [userId];
  if (investorId !== null && Number.isFinite(investorId) && investorId !== userId) {
    idsForUserScopedData.push(investorId);
  }

  if (accountIds.length > 0) {
    const balanceHistory = await client.query(
      "DELETE FROM account_balance_history WHERE account_id = ANY($1::bigint[])",
      [accountIds]
    );
    counts.accountBalanceHistory += balanceHistory.rowCount ?? 0;

    const dailyBalances = await client.query(
      "DELETE FROM daily_account_balance WHERE account_id = ANY($1::bigint[])",
      [accountIds]
    );
    counts.dailyAccountBalance += dailyBalances.rowCount ?? 0;

    const dailyAccrual = await client.query(
      "DELETE FROM daily_interest_accrual WHERE account_id = ANY($1::bigint[])",
      [accountIds]
    );
    counts.dailyInterestAccrual += dailyAccrual.rowCount ?? 0;
  }

  const userTx = await client.query("DELETE FROM transactions WHERE user_id = ANY($1::bigint[])", [
    idsForUserScopedData,
  ]);
  counts.transactions += userTx.rowCount ?? 0;

  const userCashflow = await client.query(
    "DELETE FROM fund_cashflow_requests WHERE user_id = ANY($1::bigint[])",
    [idsForUserScopedData]
  );
  counts.fundCashflowRequests += userCashflow.rowCount ?? 0;

  const userFundTx = await client.query(
    "DELETE FROM fund_transactions WHERE user_id = ANY($1::bigint[])",
    [idsForUserScopedData]
  );
  counts.fundTransactions += userFundTx.rowCount ?? 0;

  const userStatements = await client.query("DELETE FROM statements WHERE user_id = ANY($1::bigint[])", [
    idsForUserScopedData,
  ]);
  counts.statements += userStatements.rowCount ?? 0;

  const userSessions = await client.query("DELETE FROM user_sessions WHERE user_id = ANY($1::bigint[])", [
    idsForUserScopedData,
  ]);
  counts.sessions += userSessions.rowCount ?? 0;

  const userDocs = await client.query(
    "DELETE FROM document_signatures WHERE user_id = ANY($1::bigint[])",
    [idsForUserScopedData]
  );
  counts.documentSignatures += userDocs.rowCount ?? 0;

  const sharePriceImpacts = await client.query(
    "DELETE FROM fund_share_price_user_impacts WHERE user_id = ANY($1::bigint[])",
    [idsForUserScopedData]
  );
  counts.sharePriceUserImpacts += sharePriceImpacts.rowCount ?? 0;

  const allocationDelete = await client.query("DELETE FROM allocations WHERE user_id = ANY($1::bigint[])", [
    idsForUserScopedData,
  ]);
  counts.allocations += allocationDelete.rowCount ?? 0;

  const ticketRepliesByTicket = await client.query(
    `DELETE FROM support_ticket_replies
       WHERE ticket_id IN (
         SELECT id FROM support_tickets WHERE user_id = ANY($1::bigint[])
       )`,
    [idsForUserScopedData]
  );
  counts.supportTicketReplies += ticketRepliesByTicket.rowCount ?? 0;

  const ticketRepliesBySender = await client.query(
    "DELETE FROM support_ticket_replies WHERE sender_user_id = ANY($1::bigint[])",
    [idsForUserScopedData]
  );
  counts.supportTicketReplies += ticketRepliesBySender.rowCount ?? 0;

  const supportTickets = await client.query(
    "DELETE FROM support_tickets WHERE user_id = ANY($1::bigint[])",
    [idsForUserScopedData]
  );
  counts.supportTickets += supportTickets.rowCount ?? 0;

  const mfaCodes = await client.query(
    "DELETE FROM mfa_verification_codes WHERE user_id = ANY($1::bigint[])",
    [idsForUserScopedData]
  );
  counts.mfaVerificationCodes += mfaCodes.rowCount ?? 0;

  const passwordResetTokens = await client.query(
    "DELETE FROM password_reset_tokens WHERE user_id = ANY($1::bigint[])",
    [idsForUserScopedData]
  );
  counts.passwordResetTokens += passwordResetTokens.rowCount ?? 0;

  if (options.deleteCoreRecords) {
    const accountDelete = await client.query("DELETE FROM accounts WHERE investor_id = $1", [
      investorId ?? userId,
    ]);
    counts.account = accountDelete.rowCount ?? 0;

    const userDelete = await client.query("DELETE FROM users WHERE id = $1", [userId]);
    counts.user = userDelete.rowCount ?? 0;

    if (investorId !== null && Number.isFinite(investorId)) {
      const investorDelete = await client.query("DELETE FROM investors WHERE investor_id = $1", [investorId]);
      counts.investor = investorDelete.rowCount ?? 0;
    }
  } else {
    const accountsReset = await client.query(
      `UPDATE accounts
       SET balance = 0,
           available_balance = 0,
           available_for_loan = 0,
           updated_at = NOW()
       WHERE investor_id = $1`,
      [investorId ?? userId]
    );
    counts.accountsReset = accountsReset.rowCount ?? 0;
  }

  return { userId, investorId, counts };
}
