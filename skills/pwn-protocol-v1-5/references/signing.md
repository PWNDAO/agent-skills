# Publishing, hashing and signing v1.5 proposals

A proposal can be accepted if, for `(proposer, hash)`, **one** of these holds (`PWNProposalManager._checkProposalSignature`):

| `proposalInclusionProof` | Accepted when |
|---|---|
| empty | `isProposalAcceptable[proposer][proposalHash]` (made on-chain), **or** `signature` is valid for `proposalHash` |
| non-empty | `isMultiproposalAcceptable[proposer][multiproposalHash]` (made on-chain), **or** `signature` is valid for `multiproposalHash`, where `multiproposalHash` is computed from the root the proof gives for `proposalHash` |

Otherwise `InvalidSignature(signer, digest)`.

## Proposal hash: not standard EIP-712

```
domainSeparator = keccak256(abi.encode(
    keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract,bytes32 salt)"),
    keccak256("PWN Installments Product"), keccak256("1.5"), chainId, productAddress))    // no salt value encoded
proposalHash = keccak256(0x1901 ‖ domainSeparator ‖ hashStruct(Proposal))
```

The type hash names a `bytes32 salt` but the encoding has no salt value. **No wallet can produce this digest through `eth_signTypedData_v4`:** with the salt field declared it encodes a salt value; without it the type hash differs. Either way the signature recovers to another address and `create` reverts `InvalidSignature`. The rehearsal asserts both mismatches.

Get the hash from:
- `proposalHash(chainId, proposal)` in the helper, or
- `PWNLoan.hashProposal(product, abi.encode(proposal))` on-chain (`cast call 0xc587…4217 "hashProposal(address,bytes)(bytes32)" <product> <abi.encode(proposal)>`). It decodes only the proposal, so acceptor values appended to `proposalData` do not change it.

**Do not use `product.DOMAIN_SEPARATOR()`.** It is the standard separator without a salt, the one `eth_signTypedData_v4` builds when the domain has no salt, so it gives the same wrong digest. `PWNLoan` never uses it.

`hashStruct(Proposal)` is standard EIP-712 (`proposalStructHash` = viem `hashStruct` with `PROPOSAL_TYPES`); only the domain separator is unusual.

## Three ways to publish

### 1. On-chain (recommended)

`PWNLoan.makeProposalAcceptable(product, abi.encode(proposal))` from the proposer (`makeProposalAcceptableTx`). It stores the flag and emits `ProposalAcceptable(hash, proposer, product, proposal)`, so acceptors find it with `findProposals` / `pwn-cli.ts find` and accept with an empty signature. Works for EOAs, Safes and EIP-7702 accounts, costs gas, and needs no signing quirk. Withdraw with `makeProposalUnacceptable(hash)` (event `ProposalUnacceptable`) or by revoking the nonce.

### 2. Raw-digest signature (EOAs)

Sign the 32-byte `proposalHash` itself, with no prefix:
- viem: `await account.sign({ hash })` (a local account) — not `signMessage`, which adds the EIP-191 prefix;
- Foundry: `cast wallet sign --no-hash <hash>` (with `--account`/`--ledger` on real chains);
- ethers v6: `signingKey.sign(hash).serialized`.

Most browser wallets refuse to sign raw digests (`eth_sign` is disabled). Hand the acceptor `{ chainId, product, proposer, proposal, signature }`.

### 3. Multiproposal (wallet-friendly, standard EIP-712)

```
domain = { name: "PWNMultiproposal" }                      // only the name: no version, chainId or contract
types  = { Multiproposal: [{ name: "multiproposalMerkleRoot", type: "bytes32" }] }
```

The leaves are proposal hashes; the tree is OpenZeppelin `MerkleProof` style (sorted pairs, `keccak256(a ‖ b)`). Sign the typed data with `eth_signTypedData_v4` / `wallet.signTypedData` / `cast wallet sign --data`, and give each acceptor its proposal, the signature and its **inclusion proof**.

- **One proposal:** an empty proof means "single proposal", so pad the tree with a zero leaf: `multiproposal([hash])` returns `{ root, typedData, proofs: [[0x00…00]] }`. `pwn-cli.ts build` prints this as `sign.multiproposal` (typed data + inclusion proof).
- **Many proposals, one signature:** `multiproposal([h1, h2, …])`. They may differ in product, chain and terms: the domain has no chain id, so a signature covers proposals on every chain listed. Revoke with nonces.
- On-chain variant: `makeMultiproposalAcceptable({ multiproposalMerkleRoot })` publishes a whole tree in one transaction (event `MultiproposalAcceptable(hash, proposer, root)`); acceptors then send the proof and an empty signature.

## Signature checks (`PWNSignatureChecker`)

- Proposer **with code** (contracts, Safes, **EIP-7702-delegated EOAs**): EIP-1271 `isValidSignature(digest, signature)` must return `0x1626ba7e`. An ECDSA signature from the EOA key fails unless the delegate accepts it.
- Proposer without code: ECDSA, 65-byte `r‖s‖v` or 64-byte EIP-2098 compact.
- `InvalidSignatureLength` for other lengths.
- Check `getCode(proposer)` before signing off-chain (`isValidSignatureNow` mirrors the contract). Contract accounts should publish on-chain.
- Anvil's default accounts are EIP-7702-delegated on mainnet, so off-chain signatures from them fail on a mainnet fork. Use fresh keys.

## Nonces and credit limits

- `PWNRevokedNonce` (shared with v1.3): `currentNonceSpace(owner)`, `revokeNonce(nonceSpace, nonce)`, `revokeNonces(nonces[])` (in the caller's current nonce space), `revokeNonceSpace()` (kills every proposal in the current space), `isNonceUsable(owner, space, nonce)`. Revocations apply to every PWN version using the registry.
- A single-use acceptance revokes the nonce; proposals sharing it die with it ("one of these" groups).
- Multi-use acceptances add `creditAmount` to `PWNUtilizedCredit.utilizedCredit(proposer, utilizedCreditId)` and revert past `availableCreditLimit`. Repayments do not lower it. The id has no token key: share it only between proposals with the same credit token.
- Revoking the nonce is the only way to cancel a signed proposal. `makeProposalUnacceptable` only clears the on-chain flag.

## Finding proposals

- On-chain proposals: `ProposalAcceptable` events on `PWNLoan`, topic 3 = product. `findProposals(pub, { chainId, proposer?, fromBlock?, all? })` scans from the product's deployment block in chunks, decodes them, keeps the latest event per hash and reports whether each is still live (flag still set, not expired, nonce usable, credit left). Public RPCs limit log ranges; `fromBlock` speeds it up.
- Signed proposals exist only where the proposer put them. Ask for the JSON `{ chainId, product, proposer, proposal, signature, inclusionProof? }`.
- A crowdsource vault publishes its single offer in its constructor: `findVaultOffer` ([crowdsource-vault.md](crowdsource-vault.md)).
