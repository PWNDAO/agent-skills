# PWN v1.5 protocol

Source: `src/core/loan/` (`PWNLoan`, `PWNProposalManager`, `PWNVault`) and `src/core/product/IPWNProduct.sol` on the `v1.5` branch of `PWNDAO/pwn_protocol`.

## Architecture

```
            ┌──────────── PWNLoan (0xc587…4217) ─────────────┐
 proposer → │ PWNProposalManager: makeProposalAcceptable,      │
            │   hashProposal, multiproposals, signatures       │
 acceptor → │ create / repay / claimRepayment / liquidate      │──→ PWNLOAN ERC-721 (lender position)
            │ PWNVault: holds collateral and unclaimed repayment│
            └───────┬──────────────────────────┬───────────────┘
                    │ acceptProposal, interest, │ onLoanCreated / onLoanRepaid
                    │ isDefaulted, liquidate    │
            product (IPWNProduct)          hooks (lender / borrower)
            PWNInstallmentsProduct          PWNCrowdsourceLenderVault, …
```

- `PWNLoan` inherits the proposal manager and the vault, so the same address handles proposals, escrow and settlement. **Approve it** for everything a loan moves.
- A **product** is one contract that is at once the proposal module (`acceptProposal` decodes and validates the proposal and returns the loan `Terms`), the interest module (`interest`), the default module (`isDefaulted`) and the liquidation module (`liquidate`). It must have the `PWN_LOAN_PROPOSAL` hub tag.
- Products store per-loan data under `(loanContract, loanId)`. `PWNLoan` stores the rest: see `LOAN` below.
- Shared with older versions: `PWNLOAN` (the token's `loanContract(id)` tells which loan contract minted an id), `PWNRevokedNonce`, `PWNUtilizedCredit`, `PWNConfig`, `PWNHub`, the category registry and Chainlink feed registry.

## `create(proposalSpec, lenderSpec, borrowerSpec, extra)`

```solidity
struct ProposalSpec { address proposer; IPWNProduct product; bytes proposalData; bytes32[] proposalInclusionProof; bytes signature; }
struct LenderSpec   { IPWNLenderCreateHook createHook; bytes createHookData; IPWNLenderRepaymentHook repaymentHook; bytes repaymentHookData; }
struct BorrowerSpec { IPWNBorrowerCreateHook createHook; bytes createHookData; }
```

`proposalData` for Installments is `abi.encode(proposal, AcceptorValues{creditAmount})` (`encodeProposalData`). The hash ignores the appended acceptor values.

In order:
1. `AcceptorIsProposer` if the caller is the proposer.
2. Mints the LOAN token to `PWNLoan` and locks the loan id against reentrancy.
3. `hashProposal(product, proposalData)`, then the proposal must be acceptable: made on-chain by the proposer, or signed (see [signing.md](signing.md)); else `InvalidSignature`.
4. `product.acceptProposal(loanId, acceptor, proposer, proposalData)` validates the proposal against the product's rules, uses the nonce or credit limit, and returns the `Terms`: lender/borrower roles, collateral, credit address, principal, `proposerSpecHash`.
5. Moves the LOAN token to the lender.
6. **Only the proposer's spec is checked:** `getLenderSpecHash(lenderSpec)` for offers, `getBorrowerSpecHash(borrowerSpec)` for requests, against `proposerSpecHash` (`InvalidProposerSpecHash`). An all-empty spec hashes to `0x0`. The acceptor's own spec is not committed to by anyone else.
7. `ZeroPrincipal`, and both assets must be valid ERC-20s for the category registry.
8. Stores the loan and emits `LOANCreated(loanId, proposalHash, product, terms, lenderSpec, borrowerSpec, extra)`.
9. Stores the lender repayment hook under `(lender, loanId)` if one is given.
10. `DefaultedOnCreation` if `product.isDefaulted` is already true.
11. Settles, in this order: calls the lender create hook (which may bring funds to the lender, for example from Aave); sends `fee` to the fee collector and `principal − fee` to the borrower, both from the lender; calls the borrower create hook; **then** pulls the collateral from the borrower into `PWNLoan`. So a borrower create hook can use the credit to obtain the collateral (refinancing, leverage).

`extra` is only emitted.

## The `LOAN` struct and statuses

```solidity
struct LOAN { IPWNProduct product; uint40 lastUpdateTimestamp; MultiToken.Asset collateral; address creditAddress;
              uint256 principal; uint256 pastAccruedInterest; uint256 unclaimedRepayment; address borrower; }
```

- `getLOANDebt(id) = principal + pastAccruedInterest + product.interest(...)` (interest since `lastUpdateTimestamp`).
- `getLOANStatus(id)`:

| Status | Value | When |
|---|---|---|
| DEAD | 0 | `principal == 0 && unclaimedRepayment == 0`: never existed, or settled (LOAN token burned) |
| RUNNING | 2 | `principal > 0` and not defaulted |
| REPAID | 3 | `principal == 0 && unclaimedRepayment > 0`: waiting for the LOAN holder's claim |
| DEFAULTED | 4 | `principal > 0` and `product.isDefaulted` |

There is no status 1. A non-v1.5 LOAN id reads as DEAD here.

## Repayment

`repay(loanId, amount)`: anyone, from `msg.sender`. `amount = 0` means the whole debt; more than the debt reverts `InvalidRepaymentAmount`. Only RUNNING loans (`LoanNotRunning`).

1. Interest is paid first: `pastAccruedInterest` becomes the interest left unpaid, then the rest reduces `principal`. `lastUpdateTimestamp = now`.
2. `LOANRepaid(loanId, repaymentAmount, newPrincipal)`.
3. If the principal reaches 0, the collateral goes back to the borrower.
4. Settlement: if the **current LOAN holder** registered a lender repayment hook for this loan, the funds go straight to the hook (`onLoanRepaid`). If there is none, or it reverts, they go into `PWNLoan` as `unclaimedRepayment`.
5. A loan with `principal == 0` and nothing unclaimed is deleted and its LOAN token burned.

`repayWithCollateral(loanId, hook, data)`: the borrower only. Repays everything by handing the collateral to a borrower collateral-repayment hook that must pay the debt (for example by swapping). No such hook is deployed.

`claimRepayment(loanId)`: LOAN holder only (`CallerNotLOANTokenHolder`); `NothingToClaim` if zero. Pays out `unclaimedRepayment`; deletes the loan if the principal is 0. Works while the loan is RUNNING or DEFAULTED too, for partial repayments.

`updateLenderRepaymentHook(loanId, hook, data)`: sets or clears (zero address) the caller's hook for a loan. The hook is looked up under the current LOAN holder, so a buyer of a LOAN token must set their own.

## Liquidation

`liquidate(loanId, liquidationData)`: only DEFAULTED loans (`LoanNotDefaulted`). Zeroes the debt, sends the collateral to the product and calls `product.liquidate`, which decides who may liquidate and what they pay. The returned amount is settled like a repayment. If nothing is left unclaimed, the loan is deleted.

- **Installments:** only the LOAN holder (`LiquidatorNotLoanOwner`); `liquidationData` must be empty (`LiquidationDataNotEmpty`); the liquidator gets all the collateral and pays 0. Partial repayments still unclaimed keep the loan at REPAID until claimed.
- Fixed and Stable (not deployed): anyone; the liquidator pays the debt plus the borrower's surplus. See [other-products.md](other-products.md).

## Fee

`PWNConfig.fee()` in bps (max 1000), **0 on both chains when last verified**. At `create` the lender pays `principal`: `fee = principal × fee / 1e4` goes to the fee collector and the borrower receives `principal − fee`, but owes the full principal. `feeAmount(principal, feeBps)` in the helper.

## Events

| Contract | Event |
|---|---|
| PWNLoan | `LOANCreated(uint256 indexed loanId, bytes32 indexed proposalHash, address indexed product, Terms terms, LenderSpec, BorrowerSpec, bytes extra)` |
| | `LOANRepaid(uint256 indexed loanId, uint256 repaymentAmount, uint256 indexed newPrincipal)` |
| | `LOANRepaymentClaimed(uint256 indexed loanId, uint256 claimedAmount)` |
| | `LOANLiquidated(uint256 indexed loanId, address indexed liquidator, uint256 liquidationAmount)` |
| | `ProposalAcceptable(bytes32 indexed proposalHash, address indexed proposer, address indexed proposalModule, bytes proposal)` |
| | `ProposalUnacceptable(bytes32 indexed proposalHash)` |
| | `MultiproposalAcceptable(bytes32 indexed multiproposalHash, address indexed proposer, bytes32 multiproposalMerkleRoot)`, `MultiproposalUnacceptable(bytes32 indexed)` |
| PWNLOAN | `LOANMinted(uint256 indexed loanId, address indexed loanContract, address indexed owner)`, `LOANBurned(uint256 indexed loanId)` |
| PWNRevokedNonce | `NonceRevoked(address indexed owner, uint256 indexed nonceSpace, uint256 indexed nonce)`, `NonceSpaceRevoked(address indexed owner, uint256 indexed nonceSpace)` |

## Hooks

| Interface | Called | Return value |
|---|---|---|
| `IPWNLenderCreateHook.onLoanCreated(loanId, lender, creditAddress, principal, data)` | in `create`, before credit moves; may bring funds to the lender | `keccak256("PWNLenderCreateHook.onLoanCreated")` |
| `IPWNLenderRepaymentHook.onLoanRepaid(lender, creditAddress, repayment, data)` | on each repayment, after the funds were sent to the hook | `keccak256("PWNLenderRepaymentHook.onLoanRepaid")`, else the repayment falls back to `unclaimedRepayment` |
| `IPWNBorrowerCreateHook.onLoanCreated(...)` | in `create`, after the borrower got the credit, before the collateral is pulled | `keccak256("PWNBorrowerCreateHook.onLoanCreated")` |
| `IPWNBorrowerCollateralRepaymentHook.onLoanRepaid(...)` | `repayWithCollateral`, after receiving the collateral; it must provide the repayment | `keccak256("PWNBorrowerCollateralRepaymentHook.onLoanRepaid")` |

A hook that returns the wrong value reverts `InvalidHookReturnValue` (except the lender repayment hook, which is wrapped in try/catch). The periphery hooks in the source (Aave, Compound, ERC-4626 vault, direct repayment, refinance) are not deployed: [other-products.md](other-products.md#hooks). `PWNCrowdsourceLenderVault` implements both lender hooks for itself.
