# PWN app concepts and terms

The PWN app ([app.pwn.xyz](https://app.pwn.xyz)) and the user docs ([docs.pwn.xyz](https://docs.pwn.xyz)) use their own names for things. This file maps them to v1.3 contracts and fields, so you can explain what a user sees in the app. Strategies, curators, token verification and the app's offer list are **off-chain app features**: the contracts only ever see ordinary proposals.

## Terms

| App or docs term | v1.3 meaning |
|---|---|
| Lending offer | An offer: `isOffer = true`, and the proposer is the lender. |
| Borrowing offer, borrowing proposal | A request: `isOffer = false`, and the proposer is the borrower. The app calls both kinds "offers". |
| Make a Custom Offer, Post Offer | Build and sign a proposal. The app stores signed proposals in its backend ([sdk-api-docs.md](sdk-api-docs.md#pwn-backend-api)). |
| Fixed APR | `accruingInterestAPR` (2 decimals). The rate is fixed, but interest accrues every minute while the loan runs. It is not `fixedInterestAmount`. |
| Max Loan Duration | `durationOrDate`. The borrower can repay any time before the default date. |
| Proposal validity period, offer expiration | `expiration`. |
| Minimum Lend Amount, Minimum Borrow Amount | `minCreditAmount` on Elastic and Elastic Chainlink proposals. |
| Loan to Value (LTV) | See [LTV](#ltv). Only Elastic Chainlink stores it, as `loanToValue` (4 decimals). |
| Elastic proposal ("your personal pool") | An Elastic or Elastic Chainlink offer with `availableCreditLimit > 0`: many borrowers draw from it until the limit or the lender's balance or allowance runs out. |
| Persistent proposal (dev docs) | A multi-use proposal: `availableCreditLimit > 0`. |
| Multi-Asset Commitment | One offer per credit token (stablecoins at the moment) for the same collateral, where accepting one makes the others unacceptable. That matches sibling offers that share a nonce with `availableCreditLimit 0` ([proposal-types.md](proposal-types.md#picking-values), "Either this or that"). |
| Collection offer | A List proposal with `collateralIdsWhitelistMerkleRoot = 0x0`: any id of the collection. |
| Bundle | A TokenBundler token. See [Bundles](#bundles-tokenbundler). |
| Expired (loan) | Defaulted: status 4. The LOAN holder can claim the collateral. |
| Claim, Claim Collateral | `claimLOAN`. |
| Cancel offer | Only revoking its nonce (`revokeNonce`, or `revokeNonceSpace` for all) cancels a signed proposal on-chain. A signed proposal that is only removed from the app's list can still be accepted by anyone who kept the signature. |

## LTV

The app shows an LTV for every proposal. On-chain it exists only for Elastic Chainlink:
- **Elastic Chainlink:** `loanToValue`. The collateral amount is priced by Chainlink once, when the proposal is accepted.
- **Simple, List, Dutch auction:** the LTV becomes fixed `collateralAmount` and credit amounts when the proposal is made.
- **Elastic:** the LTV becomes a fixed `creditPerCollateralUnit`.

No proposal type re-prices a running loan. There are no margin calls or price liquidations: only the default date matters. For anything other than Elastic Chainlink, an LTV is the app's valuation at creation time, not an on-chain value.

## Strategies and curators

- A **strategy** is an app-side lending template made by an approved **curator**: credit assets, collateral assets, LTV, APR, loan duration, offer expiration, and an allocation across the collaterals. Strategies are not contracts.
- **Supply** to a strategy creates ordinary offers from the supplier. In the `pwn-sdks` (`createChainLinkProposals`), each credit asset gets one random `utilizedCreditId` and one Elastic Chainlink offer per collateral asset. Each offer has `availableCreditLimit` = the supplied amount, so together they share one budget.
- **Borrow** from a strategy accepts one of those offers.
- To explain or check a strategy offer, read it like any other Elastic Chainlink offer.

## Pool Hooks

"Pool Hooks" is the app's name for lending from a position in a lending pool. The offer's `LenderSpec.sourceOfFunds` is the pool, and the pool adapter in `PWNConfig` withdraws the credit only when the offer is accepted. See [protocol.md](protocol.md#pool-sourced-lending-lenderspecsourceoffunds--lender).
- In the app, the strategy's curator must enable Pool Hooks.
- The user docs list Aave, Morpho, Compound and Euler. What v1.3 supports on a chain is what `PWNConfig.getPoolAdapter(pool)` returns there.

## Bundles (TokenBundler)

- PWN's TokenBundler wraps ERC-20, ERC-721 and ERC-1155 tokens into one ERC-1155 **bundle token**. As collateral: category 2 (ERC1155), `assetAddress` = the bundler, `id` = the bundle id, amount 1.
- The bundler address differs per chain. Ethereum mainnet: `0x19e3293196aee99BB3080f28B9D3b4ea7F232b8d`. The full list is in the [PWNDAO/TokenBundler README](https://github.com/PWNDAO/TokenBundler).
- `tokensInBundle(bundleId)` returns the contents as MultiToken assets. They are fixed while the bundle exists. `unwrap(bundleId)` burns the bundle and sends the contents to its holder.
- A lender who claims a defaulted bundle receives the bundle token, and must `unwrap` it to get the tokens.
- **A List offer on the bundler with root `0x0` accepts any bundle,** including bundles of worthless tokens. Lend against specific bundle ids, and check their contents first.

## Token verification

The contracts accept any ERC-20 and any NFT. The app hides unverified assets by default, using token lists (Uniswap, Zapper, Polygon) and marketplace verification badges. That filter is off-chain. Identify tokens by address, never by symbol: a fake token can call itself USDC, and `describeProposal` and `checkProposal` print each token's own symbol.
