# Chainlink pricing in v1.5

The Installments product prices collateral with `src/periphery/lib/Chainlink.sol` at **acceptance**, never afterwards: there is no price-based default or liquidation in Installments.

## Formula

`getCollateralAmount(creditAddress, creditAmount, collateralAddress, intermediaries, invertFlags, loanToValue)` on the product:

```
value  = creditAmount converted credit → intermediaries → collateral (decimals adjusted)
collateral = value × 1e4 / loanToValue
```

- `loanToValue == 0` reverts `LoanToValueZero`.
- **WETH is mapped to ETH** (`0xEeee…EEeE`) when looking up feeds.
- Decimals come from `decimals()`.
- The path changes the result: on mainnet when last verified, 1,000 USDC was 0.6785 WETH through the direct USDC/ETH feed and 0.6831 WETH through USD. Quote each candidate (`quoteCollateral`, `pwn-cli.ts build --quote`) and choose deliberately.

## Feed path

- `feedIntermediaryDenominations`: the hops between credit and collateral, `credit → d[0] → … → collateral`. **At most 4** (`MAX_INTERMEDIARY_DENOMINATIONS() = 4` on the product; `IntermediaryDenominationsOutOfBounds`).
- `feedInvertFlags`: length = intermediaries + 1 (`ChainlinkInvalidInputLenghts`). For hop `a → b`: `false` reads `getFeed(a, b)` (price of a in b); `true` reads `getFeed(b, a)` and inverts it.

| Denomination | Address (`DENOMINATION` in the helper) |
|---|---|
| ETH | `0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE` |
| BTC | `0xbBbBBBBbbBBBbbbBbbBbbbbBBbBbbbbBbBbbBBbB` |
| USD | `0x0000000000000000000000000000000000000348` |

Paths that quoted on mainnet when last verified:

| Credit → collateral | intermediaries | invert flags | feeds |
|---|---|---|---|
| USDC → WETH | `[]` | `[false]` | USDC/ETH |
| USDC → WETH | `[USD]` | `[false, true]` | USDC/USD, ETH/USD inverted |
| WETH → USDC | `[USD]` | `[false, true]` | ETH/USD, USDC/USD inverted |
| USDC → weETH | `[ETH]` | `[false, true]` | USDC/ETH, weETH/ETH inverted |
| USDC → wstETH | `[USD]` | `[false, true]` | USDC/USD, wstETH/USD inverted |

## Registry

Feeds come from **PWN's own registry** `0x8D5e90706E52a52853dA9A14fA1c63889a412851`, not Chainlink's. Only registered pairs work; check with `cast call 0x8D5e…2851 "getFeed(address,address)(address)" <base> <quote>` (reverts if missing).

Mainnet pairs present when last verified: ETH/USD, USDC/USD, USDT/USD, DAI/USD, USDC/ETH, BTC/USD, BTC/ETH, weETH/ETH, wstETH/USD, cbBTC/USD. **Missing:** weETH/USD, wstETH/ETH: route through the pair that exists.

Sepolia uses the same registry address; its feeds are test deployments. Quote before relying on a path there.

## Failures at acceptance

| Error | Cause |
|---|---|
| `ChainlinkFeedPriceTooOld(feed, updatedAt)` | A feed on the path is more than 1 day old. On a fork, do not warp past a day before accepting. |
| `ChainlinkFeedReturnedNegativePrice` | Negative answer |
| registry revert | Pair not registered |
| `ChainlinkInvalidInputLenghts`, `IntermediaryDenominationsOutOfBounds` | Bad path shape |
| `L2SequencerDown`, `GracePeriodNotOver` | L2 only; v1.5 is not on L2s yet |

## Who carries the price risk

- **Borrower accepting an offer:** the collateral is computed in the acceptance transaction; approve the quote plus headroom (`checkProposal` uses 1%). A larger approval lets a price move take more.
- **Borrower publishing a request:** the lender picks the principal and the price moves; **the allowance caps the collateral**. Approve only what you are willing to lock.
- **Lender:** the LTV protects you at acceptance only. Afterwards the repayment schedule is your protection, and on default you get the collateral whatever it is then worth.
