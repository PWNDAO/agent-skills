# The Installments product

`PWNInstallmentsProduct` (`src/periphery/product/PWNInstallmentsProduct.sol`): mainnet `0xE24D470DfDA38Ace1E154f55997DF34859892970`, Sepolia `0x366a95aDB86282d53c905F9b7d62746b02C4F679`. ERC-20 collateral, ERC-20 credit, collateral priced by Chainlink at acceptance, simple interest, repay any amount any time, and a **debt limit** that falls to zero over the loan: the borrower must repay in instalments or lose the collateral.

## Proposal

EIP-712 type (field order matters for hashing and `abi.encode`):

```
Proposal(address collateralAddress,address creditAddress,address[] feedIntermediaryDenominations,bool[] feedInvertFlags,
         uint256 loanToValue,uint256 interestAPR,uint256 postponement,uint256 duration,uint256 minCreditAmount,
         uint256 availableCreditLimit,bytes32 utilizedCreditId,uint256 nonceSpace,uint256 nonce,uint256 expiration,
         bytes32 proposerSpecHash,bool isProposerLender,address allowedAcceptor,address loanContract)
```

| Field | Meaning |
|---|---|
| `collateralAddress`, `creditAddress` | ERC-20s. Identify them by address. |
| `feedIntermediaryDenominations`, `feedInvertFlags` | Chainlink path from credit to collateral: [chainlink.md](chainlink.md). |
| `loanToValue` | 4 decimals, `1..10000`. Collateral = value of the principal in collateral ÷ LTV. 5000 ⇒ collateral worth 2× the principal at acceptance. |
| `interestAPR` | 4 decimals: `1000` = 10%. Simple interest on the outstanding principal. |
| `postponement` | Seconds after acceptance at which the debt limit equals the principal. `< duration`. |
| `duration` | Seconds from acceptance to the default date, where the debt limit hits 0. `≥ 600`. |
| `minCreditAmount` | Smallest principal an acceptor may choose. `> 0`. |
| `availableCreditLimit` | `0`: single use (the nonce is revoked on acceptance). `> 0`: total principal across acceptances, tracked in `PWNUtilizedCredit` under `(proposer, utilizedCreditId)`. |
| `utilizedCreditId` | Multi-use only. The builder picks a random id so the limit is private to this proposal. Reuse an id to share one limit across proposals with the same credit token. |
| `nonceSpace`, `nonce` | `PWNRevokedNonce.currentNonceSpace(proposer)`, any nonce. Proposals sharing a nonce are mutually exclusive for single use. |
| `expiration` | Acceptable while `block.timestamp < expiration`. |
| `proposerSpecHash` | `0x0` = no hooks. Otherwise the hash of the proposer's `LenderSpec` (offers) or `BorrowerSpec` (requests). |
| `isProposerLender` | `true` offer, `false` request. |
| `allowedAcceptor` | `0x0` = anyone (but the proposer). |
| `loanContract` | `PWNLoan`. |

**Acceptor values:** `AcceptorValues { uint256 creditAmount }`, the principal. The acceptor picks it, `≥ minCreditAmount` (and within the credit limit if multi-use). `proposalData = abi.encode(proposal, acceptorValues)`.

The acceptor picking the amount means **the proposer's allowance is the cap** on single-use offers (credit) and on requests (collateral).

## `acceptProposal` checks, in order

| Check | Error |
|---|---|
| caller is `proposal.loanContract` and it has `PWN_ACTIVE_LOAN` | `CallerNotLoanContract`, `AddressMissingHubTag` |
| `allowedAcceptor` | `CallerNotAllowedAcceptor` |
| `block.timestamp < expiration` | `Expired` |
| `0 < loanToValue ≤ 10000` | `InvalidLoanToValue` |
| `duration ≥ 600` | `DurationTooShort` |
| `postponement < duration` | `PostponementBiggerThanDuration` |
| `minCreditAmount > 0`, `creditAmount ≥ minCreditAmount` | `MinCreditAmountNotSet`, `InsufficientCreditAmount` |
| nonce usable | `NonceNotUsable` |
| Chainlink quote | `ChainlinkFeedPriceTooOld`, `IntermediaryDenominationsOutOfBounds`, … |
| single use: revoke nonce; multi-use: utilize credit | `AvailableCreditLimitExceeded` |

Then `PWNLoan` checks the spec hash, the principal, and `DefaultedOnCreation` ([protocol.md](protocol.md#createproposalspec-lenderspec-borrowerspec-extra)).

Stored per loan: `apr`, `defaultTimestamp = acceptance + duration`, `debtLimitTangent = creditAmount × 1e8 / (duration − postponement)` (rounded down).

## Interest

```
interest(t) = principal × floor(apr × (t − lastUpdate) / 365 days) / 1e4          (integer division)
debt(t)     = principal + pastAccruedInterest + interest(t)
```

- Interest grows in **steps of one basis point of the principal**: every `365 days / apr` seconds (≈ 8.76 h at 10%).
- `lastUpdate` resets at every repayment. Interest not covered by a repayment moves into `pastAccruedInterest` (no compounding).
- Helper: `installmentsInterest(principal, apr, seconds)`, `debtAt(state, t)`.

## Debt limit and default

```
limit(t) = debtLimitTangent × (defaultTimestamp − t) / 1e8     for t < defaultTimestamp, else 0
defaulted ⇔ debt(t) > limit(t)
```

- The limit falls **linearly from the moment of acceptance**: it starts at `principal × duration / (duration − postponement)`, equals the principal when `postponement` has passed and reaches 0 at `duration`. (The Solidity comment calls `postponement` "the period before the debt limit starts decreasing"; the code does not work that way.)
- With no repayment the loan defaults **by the end of the postponement** as soon as any interest has accrued, and usually a little before.
- After that the borrower must keep `debt ≤ limit`: in effect, amortize the principal linearly over `duration − postponement` and pay the interest as it accrues.
- `DEFAULTED` is final: `repay` reverts `LoanNotRunning`, and the LOAN holder may `liquidate` at once.
- Helpers: `debtLimitAt`, `isDefaultedAt`, `safeUntil(state, from)` (the last second it is not defaulted without repayment), `minimumRepayment(state, now, until, landWithin)` (the least to repay so it is not defaulted at `until`, wherever the transaction lands in `[now, now + landWithin]`). They match `getDefaultDebtLimit(loanContract, loanId, timestamp)` exactly; the rehearsal asserts it.

### Example

1,000 USDC at 10% APR, `postponement` 7 days, `duration` 30 days:

| Time | Limit | Debt with no repayment |
|---|---|---|
| acceptance | 1,304.35 | 1,000.00 |
| +3 days | 1,173.91 | 1,000.80 |
| +7 days | 1,000.00 | 1,001.90 → **defaulted a little before day 7** |
| +20 days | 434.78 | |
| +30 days | 0 | |

To stay safe until day 20 the borrower must have reduced the debt to ≤ 434.78 by then: `minimumRepayment` computes the exact amount for a target date, `pwn-cli.ts loan <id> --safe-for 14d` prints the transaction.

## Liquidation

Only the LOAN holder (`LiquidatorNotLoanOwner`), `liquidationData` empty. **The LOAN holder receives all the collateral and pays nothing**; the borrower gets nothing back, however much the collateral is worth. Repayments made before the default stay claimable by the LOAN holder.

## Choosing terms

- **Lender:** a low LTV protects you only at acceptance; there is no price-based liquidation, only the schedule. The protection is that the borrower must keep repaying.
- **Borrower:** plan the repayments before you accept. The principal due by each date is roughly `principal × (t − acceptance − postponement) / (duration − postponement)` after the postponement, plus all interest so far. Missing the schedule by one second forfeits **all** collateral.
- `postponement` is the grace before repayments are required; `duration − postponement` is the amortization period. A `postponement` of 0 can revert `DefaultedOnCreation` through rounding.
- Keep `postponement` well above `365 days / apr` if you want at least one interest step of slack, and give the borrower time to react: at least days, not minutes.
- `describeProposal` and `pwn-cli.ts build` print the schedule ("defaults the moment the debt exceeds the limit", the date the limit reaches the principal, the date it hits 0) for the human.

## Quoting collateral

`getCollateralAmount(creditAddress, creditAmount, collateralAddress, intermediaries, invertFlags, loanToValue)` on the product (`quoteCollateral` in the helper). The price is read again at acceptance, so a borrower approves a little more (`checkProposal` adds 1%).
