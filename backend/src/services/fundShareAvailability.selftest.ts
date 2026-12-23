import assert from "node:assert/strict";
import {
	computeOfferingRemainingShares,
	sharesFromDividendReinvestmentRow,
	sharesFromGainReinvestmentRow,
	sharesFromOfferingPurchaseRow,
	sharesReturnedFromLossFeeRow,
	sumOfferingSharesSold,
	sumUnfulfilledPendingPurchaseShares,
} from "./fundShareAvailability";

const history = [{ effective_date: "2026-01-01", share_price: "10.0000" }];

// Stored NUMERIC share counts must be read correctly.
assert.equal(
	sharesFromOfferingPurchaseRow(
		{ type: "Deposit", shares: "20.0000", amount: "200.00", status: "Completed" },
		10,
		history
	),
	20
);

// Amount inference uses purchase-time price, not a later higher price.
assert.equal(
	sharesFromOfferingPurchaseRow(
		{
			type: "Deposit",
			shares: null,
			amount: "200.00",
			status: "Completed",
			effective_date: "2026-01-01",
		},
		20,
		history
	),
	20
);

assert.equal(
	sumOfferingSharesSold(
		[
			{
				user_id: 1,
				type: "Deposit",
				shares: "20.0000",
				amount: "200.00",
				status: "Completed",
			},
		],
		10,
		history
	),
	20
);

// Increasing total shares after a full sell should free capacity.
assert.equal(computeOfferingRemainingShares(40, 20, 0), 20);

// Pending request already fulfilled by a completed purchase must not reserve capacity twice.
assert.equal(
	sumUnfulfilledPendingPurchaseShares(
		[
			{
				user_id: 1,
				shares: "20.0000",
				amount: "200.00",
				created_at: "2026-02-01T10:00:00.000Z",
			},
		],
		[
			{
				user_id: 1,
				type: "Deposit",
				shares: "20.0000",
				amount: "200.00",
				status: "Completed",
				created_at: "2026-02-02T10:00:00.000Z",
			},
		],
		10,
		history
	),
	0
);

assert.equal(
	computeOfferingRemainingShares(
		40,
		20,
		sumUnfulfilledPendingPurchaseShares(
			[
				{
					user_id: 1,
					shares: "20.0000",
					amount: "200.00",
					created_at: "2026-02-01T10:00:00.000Z",
				},
			],
			[
				{
					user_id: 1,
					type: "Deposit",
					shares: "20.0000",
					amount: "200.00",
					status: "Completed",
					created_at: "2026-02-02T10:00:00.000Z",
				},
			],
			10,
			history
		)
	),
	20
);

// Pending request fulfilled even when the ledger row only has a date (no created_at timestamp).
assert.equal(
	sumUnfulfilledPendingPurchaseShares(
		[
			{
				user_id: 1,
				shares: "20.0000",
				amount: "200.00",
				created_at: "2026-02-01T10:00:00.000Z",
			},
		],
		[
			{
				user_id: 1,
				type: "Deposit",
				shares: "20.0000",
				amount: "200.00",
				status: "Completed",
				effective_date: "2026-02-01",
			},
		],
		10,
		history
	),
	0
);

// Balance adjustments without explicit shares must not inflate sold count.
assert.equal(
	sumOfferingSharesSold(
		[
			{
				type: "Deposit",
				shares: "20.0000",
				amount: "200.00",
				status: "Completed",
			},
			{
				type: "Adjustment",
				shares: null,
				amount: "200.00",
				status: "Completed",
			},
		],
		10,
		history
	),
	20
);

assert.equal(
	computeOfferingRemainingShares(
		40,
		sumOfferingSharesSold(
			[
				{
					type: "Deposit",
					shares: "20.0000",
					amount: "200.00",
					status: "Completed",
				},
				{
					type: "Adjustment",
					shares: null,
					amount: "200.00",
					status: "Completed",
				},
			],
			10,
			history
		),
		0
	),
	20
);

// Dividend reinvestment mints shares and consumes offering cap.
assert.equal(
	sharesFromDividendReinvestmentRow({
		type: "Dividend",
		reinvested_shares: "0.37",
		status: "Completed",
	}),
	0.37
);

assert.equal(
	sumOfferingSharesSold(
		[
			{
				type: "Deposit",
				shares: "20.0000",
				amount: "200.00",
				status: "Completed",
			},
			{
				type: "Dividend",
				shares: "20.0000",
				reinvested_shares: "0.37",
				amount: "100.00",
				status: "Completed",
			},
		],
		10,
		history
	),
	20.37
);

assert.equal(computeOfferingRemainingShares(40, 20.37, 0), 19.63);

// Gain mints shares and consumes offering cap (same as dividend reinvestment).
assert.equal(
	sharesFromGainReinvestmentRow({
		type: "Gain",
		reinvested_shares: "0.50",
		status: "Completed",
	}),
	0.5
);

assert.equal(
	sumOfferingSharesSold(
		[
			{
				type: "Deposit",
				shares: "20.0000",
				amount: "200.00",
				status: "Completed",
			},
			{
				type: "Gain",
				shares: "20.0000",
				reinvested_shares: "0.50",
				amount: "5.00",
				status: "Completed",
			},
		],
		10,
		history
	),
	20.5
);

// Loss/fee return shares to offering inventory.
assert.equal(
	sharesReturnedFromLossFeeRow({
		type: "Loss",
		reinvested_shares: "0.25",
		status: "Completed",
	}),
	-0.25
);

assert.equal(
	sharesReturnedFromLossFeeRow({
		type: "Fee",
		reinvested_shares: "1.18",
		status: "Completed",
	}),
	-1.18
);

assert.equal(
	sumOfferingSharesSold(
		[
			{
				type: "Deposit",
				shares: "20.0000",
				amount: "200.00",
				status: "Completed",
			},
			{
				type: "Loss",
				shares: "20.0000",
				reinvested_shares: "0.25",
				amount: "2.50",
				status: "Completed",
			},
		],
		10,
		history
	),
	19.75
);

assert.equal(
	sumOfferingSharesSold(
		[
			{
				type: "Deposit",
				shares: "20.0000",
				amount: "200.00",
				status: "Completed",
			},
			{
				type: "Fee",
				shares: "20.0000",
				reinvested_shares: "1.18",
				amount: "11.80",
				status: "Completed",
			},
		],
		10,
		history
	),
	18.82
);

assert.equal(computeOfferingRemainingShares(40, 19.75, 0), 20.25);

console.log("fundShareAvailability.selftest: ok");
