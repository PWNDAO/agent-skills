# PWN v1.5 custom errors

Generated from the compiled v1.5 ABIs (`PWNLoan`, `PWNInstallmentsProduct`, `PWNRevokedNonce`, `PWNUtilizedCredit`, `PWNConfig`, `PWNLOAN`, the Chainlink library and MultiToken).
- `pwnErrorsAbi` in `scripts/pwn-v1.5.ts` holds all of them, and every ABI there includes it, so viem decodes reverts by name. `checkProposal` problems start with the error name.
- `node <skill dir>/scripts/pwn-cli.ts decode-error <revert data>`, or `cast decode-error <data> --sig "<Error(types)>"`, or look the selector up below.
- Reverts inside the product, the Chainlink library or a hook bubble up unchanged through `create`.
- String reverts: the Chainlink feed registry (pair not registered); `SafeERC20: ...` / `ERC20: ...` (missing approval or balance); `PWNCrowdsourceLenderVault: deposit disabled`, `... withdraw disabled, use redeem`, `... collateral redeem disabled`, `ERC4626: ... more than max` (vault stage rules, see crowdsource-vault.md).
- A transaction that runs out of gas in `create` with a hook (crowdsource vault) has no error data: send it with the estimate + 20%.

| Selector | Error | Typical cause / fix |
|---|---|---|
| `0x4d56343a` | `AcceptorIsProposer(address addr)` | You tried to accept your own proposal. Use another account. |
| `0x1725d64a` | `AddressMissingHubTag(address addr, bytes32 tag)` | The product or the proposal's `loanContract` is not an active PWN v1.5 contract (wrong address or a test deployment). |
| `0x366bb281` | `AvailableCreditLimitExceeded(address owner, bytes32 id, uint256 utilized, uint256 limit)` | Multi-use: `utilized + creditAmount > availableCreditLimit`. Take less, or the proposal is used up. |
| `0xf8932b2d` | `CallerMissingHubTag(bytes32 tag)` | Internal access control (LOAN token, nonce and credit registries). End users should never hit it. |
| `0xc0eb92aa` | `CallerNotAllowedAcceptor(address current, address allowed)` | `allowedAcceptor` names someone else (crowdsource vaults name their borrower). |
| `0x3c698d79` | `CallerNotBorrower()` | `repayWithCollateral` from someone other than the borrower. |
| `0xa4ce7f29` | `CallerNotLoanContract(address caller, address loanContract)` | `acceptProposal` called directly, or `proposal.loanContract` is not the `PWNLoan` you called. |
| `0x54147b02` | `CallerNotLOANTokenHolder()` | `claimRepayment` from an address that does not hold the LOAN token. |
| `0xedd7338f` | `CallerNotVault()` | Internal (`tryCallLenderRepaymentHook`). |
| `0xf6b4f42e` | `ChainlinkFeedPriceTooOld(address feed, uint256 updatedAt)` | A feed on the path is more than 1 day old (also after warping a fork). |
| `0xdb2ca651` | `ChainlinkFeedReturnedNegativePrice(address feed, int256 price, uint256 updatedAt)` | A feed answered < 0. |
| `0x36cb02c7` | `ChainlinkInvalidInputLenghts()` | `feedInvertFlags.length != intermediaries + 1`. |
| `0x796f2494` | `DefaultedOnCreation()` | The new loan is already in default: usually `postponement` 0 (rounding puts the limit below the principal). Use a real postponement. |
| `0x25c36367` | `DurationTooShort()` | `duration < 600` seconds. |
| `0xaa2fd925` | `Expired(uint256 current, uint256 expiration)` | `block.timestamp >= expiration`. |
| `0xf52960e8` | `GracePeriodNotOver(uint256 timeSinceUp, uint256 gracePeriod)` | L2 sequencer recently restarted (L2 only). |
| `0x9c99add5` | `HookZeroAddress()` | `repayWithCollateral` with a zero hook. Internally also when no lender repayment hook is set (caught: the repayment becomes claimable). |
| `0x8bff8a7a` | `IncompleteTransfer()` | Balance change did not match: fee-on-transfer or rebasing token. |
| `0xd0b75397` | `InsufficientCreditAmount(uint256 current, uint256 limit)` | `creditAmount < minCreditAmount`. |
| `0x4aa6900e` | `IntermediaryDenominationsOutOfBounds(uint256 current, uint256 limit)` | More than 4 intermediaries. |
| `0xe12aeae7` | `InvalidComputerContract(address computer, address asset)` | State-fingerprint computer misconfigured in `PWNConfig` (not used by Installments). |
| `0xf6696bd5` | `InvalidFeeValue(uint256 fee, uint256 limit)` | Admin: fee above 1000 bps. |
| `0xe114b9ef` | `InvalidHookReturnValue(bytes32 expected, bytes32 current)` | A create hook (or the borrower collateral-repayment hook) returned the wrong magic value. Wrong hook address in the spec. |
| `0x7016bd9b` | `InvalidInputData()` | Admin: `PWNHub.setTags` with arrays of different lengths. |
| `0xe8ed1892` | `InvalidLoanContractCaller()` | `PWNLOAN.burn` from a contract that did not mint that id. Internal. |
| `0x43e47d75` | `InvalidLoanToValue()` | `loanToValue` is 0 or above 10000. |
| `0x0642c7c2` | `InvalidMultiTokenAsset(uint8 category, address addr, uint256 id, uint256 amount)` | Collateral or credit is not a valid ERC-20 for the category registry (for example an NFT address, or an EOA). |
| `0x83e171e6` | `InvalidProposerSpecHash(bytes32 current, bytes32 expected)` | The spec you passed for the proposer does not hash to `proposerSpecHash`. Empty spec ⇒ `0x0`. For a crowdsource vault use `selfHookLenderSpec(vault)`. |
| `0xf36c015e` | `InvalidRepaymentAmount(uint256 current, uint256 limit)` | `repay` with more than the debt. Use 0 for "everything". |
| `0x0e96aab8` | `InvalidSignature(address signer, bytes32 digest)` | No on-chain acceptance and the signature does not match. Usually the proposal was signed with `eth_signTypedData_v4` instead of the raw digest (see signing.md), the struct differs from what was signed, the wrong proof, or the proposer is a contract/7702 account. |
| `0x2c33b568` | `InvalidSignatureLength(uint256 length)` | Signature not 64 or 65 bytes (EOA proposer). |
| `0xfe6001e8` | `L2SequencerDown()` | L2 sequencer down (L2 only). |
| `0x51f961c2` | `LiquidationDataNotEmpty()` | `liquidate(id, data)` with non-empty data. Pass `0x`. |
| `0xfaa7c3dc` | `LiquidatorNotLoanOwner(address owner, address liquidator, address loanContract, uint256 loanId)` | Installments: only the LOAN holder may liquidate. |
| `0x1792c4a5` | `LoanContextLocked(uint256 loanId)` | Reentrancy into the same loan (a hook calling back). |
| `0xeba87568` | `LoanNotDefaulted()` | `liquidate` on a loan that is not DEFAULTED. Check `getLOANStatus`. |
| `0xa6f5a38b` | `LoanNotInitialized()` | The product has no data for this loan id (not an Installments loan, or already liquidated). |
| `0x31fe4d5d` | `LoanNotRunning()` | `repay` on a loan that is DEFAULTED, REPAID or DEAD. A defaulted Installments loan can no longer be repaid. |
| `0xb07c23c6` | `LoanToValueZero()` | `getCollateralAmount` with LTV 0. |
| `0xde191c82` | `MinCreditAmountNotSet()` | `minCreditAmount == 0`. |
| `0xea3651f8` | `NonceAlreadyRevoked(address addr, uint256 nonceSpace, uint256 nonce)` | Revoking a nonce twice. |
| `0x4211860a` | `NonceNotUsable(address addr, uint256 nonceSpace, uint256 nonce)` | The nonce was revoked (by the proposer, or by a single-use acceptance of a sibling), or the proposer moved to a new nonce space. |
| `0x969bf728` | `NothingToClaim()` | `claimRepayment` with nothing waiting (repayments went to a hook, or were claimed). |
| `0x96749c83` | `PostponementBiggerThanDuration()` | `postponement >= duration`. |
| `0xb251f346` | `UnsupportedCategory(uint8 categoryValue)` | Asset category not supported by the category registry. |
| `0x82a1dea1` | `UnsupportedTransferFunction()` | Someone sent an NFT to `PWNLoan` directly (only the loan's own transfers are accepted). |
| `0xbb773373` | `VaultTransferSameSourceAndDestination(address addr)` | A transfer where both sides are the same address: for example the borrower's collateral would come from `PWNLoan` itself, or a hook passes the vault as source. |
| `0xbf67d0ce` | `ZeroFeeCollector()` | Admin configuration. |
| `0xa9fcf0f5` | `ZeroLoanContract()` | Admin: `PWNConfig.setLOANMetadataUri` with the zero address. |
| `0x2cfac27c` | `ZeroPrincipal()` | Principal 0 (credit amount 0). |
