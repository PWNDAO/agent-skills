# Products and hooks in the source but not deployed

The `v1.5` branch of `PWNDAO/pwn_protocol` contains more products and hooks than are deployed. **When last verified, every address below was empty in `assets/deployments.json` on both chains.** Before using any of them, check `deployments.json` (refresh it from the repo) and the hub tag `PWN_LOAN_PROPOSAL` for products. If one gets deployed, the helper's Installments-only functions do not apply: build its proposal from the source and use `PWNLoan.hashProposal(product, data)` for the hash. The rest of v1.5 (create, specs, signing, multiproposals, repay, claim, statuses) works the same for every product.

All products use 4-decimal LTV and APR, `MIN_DURATION` 10 minutes, at most 4 Chainlink intermediaries, and the domain quirk in [signing.md](signing.md).

## Products

### PWNFixedProduct (`src/periphery/product/PWNFixedProduct.sol`)

- ERC-20 collateral and credit, Chainlink-priced.
- Proposal: like Installments but `acceptableLoanToValue` and `liquidationLoanToValue` (LLTV) instead of `loanToValue`/`postponement`. `AcceptorValues { creditAmount, loanToValue }`: against an offer the acceptor picks an LTV up to `acceptableLoanToValue`; against a request it must equal it. `acceptableLoanToValue ≤ LLTV ≤ 10000`.
- **Interest is fixed:** the full-term interest `principal × apr × duration / 365 days` is owed from the start, charged once (any repayment stops further interest).
- **Default:** at `acceptance + duration`, **or** when the collateral is worth too little: `collateral ≤ getCollateralAmount(debt, …, LLTV)`.
- **Liquidation: anyone.** The liquidator pays the whole debt (to the LOAN holder) plus the surplus `collateral value × LLTV − debt` (to the borrower) and receives the collateral.

### PWNStableProduct (`src/periphery/product/PWNStableProduct.sol`)

Same proposal, acceptor values, default and liquidation as Fixed, but interest **accrues** like Installments: `principal × apr × elapsed / 365 days` since the last update.

### PWNUniswapV3IndividualProduct

- Collateral: **one specific Uniswap V3 LP NFT** (`collateralId`), valued from its token amounts through Chainlink (`token0Denominator` picks which token's price path is used).
- Proposal: `collateralId, token0Denominator, creditAddress, creditAmount (fixed), feedIntermediaryDenominations, feedInvertFlags, acceptableLoanToValue, interestAPR, duration, liquidationLoanToValue, nonceSpace, nonce, expiration, proposerSpecHash, allowedAcceptor, loanContract`. Single use, no acceptor values beyond the proposal.
- Accruing interest, default on time or when `debt ≥ LP value × LLTV`, liquidation by anyone paying the debt and the surplus to the borrower.

### PWNUniswapV3SetProduct

- Collateral: **any** Uniswap V3 LP NFT whose pair is in `tokenAAllowlist × tokenBAllowlist`.
- `AcceptorValues { collateralId, tokenAIndex, tokenBIndex, creditAmount }`; `minCreditAmount`, `availableCreditLimit` and `utilizedCreditId` as in Installments.
- Same interest, default and liquidation model as the Individual product.

## Hooks

Specs hash to `keccak256(abi.encode(spec))` unless empty (then `0x0`). A proposer that wants a hook puts the spec's hash in `proposerSpecHash` and gives acceptors the spec; an acceptor can use a hook freely on their own side.

| Hook | Side | What it does |
|---|---|---|
| `PWNAaveLenderHook` | lender create + repayment | On create, takes `principal` of the lender's aTokens (the lender approves the hook for them), checks the lender's health factor stays above the minimum (`HealthFactorBelowMin`) and withdraws the underlying to the lender; on repayment, supplies the funds back to Aave for the lender. Lend straight from an Aave deposit. |
| `PWNCompoundLenderHook` | lender create + repayment | The same for Compound. |
| `PWN4626VaultLenderHook` | lender create + repayment | The same for an ERC-4626 vault position. |
| `PWNDirectLenderRepaymentHook` | lender repayment | Forwards each repayment straight to the lender, so nothing waits for `claimRepayment`. |
| `PWNRefinanceBorrowerCreateHook` | borrower create | Refinancing (`borrowerData = abi.encode(refinanceLoanId)`): after the borrower receives the new principal, the hook pulls the old loan's full debt from the borrower (approve the hook) and repays it; the old collateral returns to the borrower and is then pulled into the new loan. Same borrower, credit token and identical collateral (`BorrowerMismatch`, `CreditMismatch`, `CollateralMismatch`). |
| `PWNCrowdsourceLenderVault` | lender create + repayment for itself | Deployed: see [crowdsource-vault.md](crowdsource-vault.md). |

Hook return values and call order: [protocol.md](protocol.md#hooks).
