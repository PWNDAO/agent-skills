#!/usr/bin/env bash
# Pure-Foundry rehearsal on an anvil MAINNET fork (needs cast, jq, openssl): the lender publishes an Installments offer
# on-chain with `cast send makeProposalAcceptable`, the borrower quotes, approves and accepts with `cast send create`,
# repays in full and the lender claims. Then a borrower request signed over the raw digest (`cast wallet sign --no-hash`).
#   anvil --fork-url <ethereum RPC> &   RPC=http://127.0.0.1:8545 scripts/cast-flow.sh
# Fresh keys and anvil_set* cheats are fork-only. On a real chain use --account/--ledger, never raw keys.
set -euo pipefail
R=${RPC:-http://127.0.0.1:8545}
DEPLOYMENTS="$(cd "$(dirname "$0")/.." && pwd)/assets/deployments.json"
CHAIN=$(cast chain-id --rpc-url $R)
LOAN=$(jq -er --arg c "$CHAIN" '.[$c].loan' "$DEPLOYMENTS")                    # PWNLoan: entry point and vault
PRODUCT=$(jq -er --arg c "$CHAIN" '.[$c].products.installments' "$DEPLOYMENTS") # PWNInstallmentsProduct
NONCES=$(jq -er --arg c "$CHAIN" '.[$c].revokedNonce' "$DEPLOYMENTS")           # PWNRevokedNonce
WETH=0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2; USDC=0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48
USD=0x0000000000000000000000000000000000000348
Z32=0x0000000000000000000000000000000000000000000000000000000000000000
Z20=0x0000000000000000000000000000000000000000
die() { echo "FAIL: $1" >&2; exit 1; }
ok() { echo "  ✓ $1"; }

LK=$(cast wallet new --json | jq -r '.[0].private_key'); LENDER=$(cast wallet address $LK)
BK=$(cast wallet new --json | jq -r '.[0].private_key'); BORROWER=$(cast wallet address $BK)
for a in $LENDER $BORROWER; do cast rpc anvil_setBalance $a 0x56BC75E2D63100000 --rpc-url $R >/dev/null; done
for a in $LENDER $BORROWER; do cast rpc anvil_setStorageAt $USDC $(cast index address $a 9) $(cast to-uint256 10000000000) --rpc-url $R >/dev/null; done # 10,000 USDC

# Proposal tuple, in Solidity field order:
#  collateral credit  path   invert  ltv  apr  postponement duration minCredit limit utilizedCreditId nonceSpace nonce expiration specHash isProposerLender allowedAcceptor loanContract
PT='(address,address,address[],bool[],uint256,uint256,uint256,uint256,uint256,uint256,bytes32,uint256,uint256,uint256,bytes32,bool,address,address)'
CREATE='create((address,address,bytes,bytes32[],bytes),(address,bytes,address,bytes),(address,bytes),bytes)'

# --- lender publishes a single-use offer on-chain --------------------------------------------------------------
NS=$(cast call $NONCES "currentNonceSpace(address)(uint256)" $LENDER --rpc-url $R)
NONCE=$(cast to-dec 0x$(openssl rand -hex 32))
EXP=$(( $(cast block latest -f timestamp --rpc-url $R) + 86400 ))
# 50% LTV, 10% APR (4 decimals), 30-day duration, 7-day postponement, min 100 USDC, single use; USDC→USD→ETH (inverted ETH/USD)
P="($WETH,$USDC,[$USD],[false,true],5000,1000,604800,2592000,100000000,0,$Z32,$NS,$NONCE,$EXP,$Z32,true,$Z20,$LOAN)"
PD=$(cast abi-encode "f($PT)" "$P")                                        # abi.encode(proposal)
HASH=$(cast call $LOAN "hashProposal(address,bytes)(bytes32)" $PRODUCT $PD --rpc-url $R)
cast send $LOAN "makeProposalAcceptable(address,bytes)" $PRODUCT $PD --private-key $LK --rpc-url $R >/dev/null
[ "$(cast call $LOAN "isProposalAcceptable(address,bytes32)(bool)" $LENDER $HASH --rpc-url $R)" = true ] || die "not acceptable"
cast send $USDC "approve(address,uint256)" $LOAN 1000000000 --private-key $LK --rpc-url $R >/dev/null   # the cap of this single-use offer
ok "lender published offer $HASH and approved 1,000 USDC"

# --- borrower quotes, approves and accepts 1,000 USDC ----------------------------------------------------------
CREDIT=1000000000
Q=$(cast call $PRODUCT "getCollateralAmount(address,uint256,address,address[],bool[],uint256)(uint256)" $USDC $CREDIT $WETH "[$USD]" "[false,true]" 5000 --rpc-url $R | cut -d' ' -f1)
APPROVE=$(( Q / 100 * 101 ))                                               # 1% headroom: the price is read again at execution
cast send $WETH "deposit()" --value 2ether --private-key $BK --rpc-url $R >/dev/null
cast send $WETH "approve(address,uint256)" $LOAN $APPROVE --private-key $BK --rpc-url $R >/dev/null
PDV=$(cast abi-encode "f($PT,(uint256))" "$P" "($CREDIT)")                  # abi.encode(proposal, AcceptorValues{creditAmount})
RECEIPT=$(cast send $LOAN "$CREATE" "($LENDER,$PRODUCT,$PDV,[],0x)" "($Z20,0x,$Z20,0x)" "($Z20,0x)" 0x --private-key $BK --rpc-url $R --json)
[ "$(echo "$RECEIPT" | jq -r .status)" = "0x1" ] || die "create failed"
ID=$(cast to-dec $(echo "$RECEIPT" | jq -r --arg t "$(cast keccak 'LOANMinted(uint256,address,address)')" '.logs[] | select(.topics[0]==$t) | .topics[1]'))
ok "borrower accepted: loan $ID, collateral quote $Q wei WETH"
[ "$(cast call $LOAN "getLOANStatus(uint256)(uint8)" $ID --rpc-url $R)" = 2 ] || die "not RUNNING"

# --- borrower repays in full; lender claims ---------------------------------------------------------------------
DEBT=$(cast call $LOAN "getLOANDebt(uint256)(uint256)" $ID --rpc-url $R | cut -d' ' -f1)
cast send $USDC "approve(address,uint256)" $LOAN $(( DEBT + DEBT / 1000 )) --private-key $BK --rpc-url $R >/dev/null
cast send $LOAN "repay(uint256,uint256)" $ID 0 --private-key $BK --rpc-url $R >/dev/null      # 0 = the whole debt
[ "$(cast call $LOAN "getLOANStatus(uint256)(uint8)" $ID --rpc-url $R)" = 3 ] || die "not REPAID: status $(cast call $LOAN "getLOANStatus(uint256)(uint8)" $ID --rpc-url $R)"
cast send $LOAN "claimRepayment(uint256)" $ID --private-key $LK --rpc-url $R >/dev/null
[ "$(cast call $LOAN "getLOANStatus(uint256)(uint8)" $ID --rpc-url $R)" = 0 ] || die "not DEAD: status $(cast call $LOAN "getLOANStatus(uint256)(uint8)" $ID --rpc-url $R)"
ok "repaid $DEBT and claimed; the loan is DEAD"

# --- borrower request signed off-chain over the RAW digest; the lender accepts ----------------------------------
NS=$(cast call $NONCES "currentNonceSpace(address)(uint256)" $BORROWER --rpc-url $R)
NONCE=$(cast to-dec 0x$(openssl rand -hex 32))
P="($WETH,$USDC,[$USD],[false,true],4000,1200,3600,86400,500000000,0,$Z32,$NS,$NONCE,$EXP,$Z32,false,$Z20,$LOAN)"
HASH=$(cast call $LOAN "hashProposal(address,bytes)(bytes32)" $PRODUCT $(cast abi-encode "f($PT)" "$P") --rpc-url $R)
SIG=$(cast wallet sign --private-key $BK --no-hash $HASH)                   # NOT --data: the v1.5 digest is not standard EIP-712
cast send $WETH "approve(address,uint256)" $LOAN 2000000000000000000 --private-key $BK --rpc-url $R >/dev/null   # the borrower's cap
PDV=$(cast abi-encode "f($PT,(uint256))" "$P" "(600000000)")
cast send $USDC "approve(address,uint256)" $LOAN 600000000 --private-key $LK --rpc-url $R >/dev/null       # the lender approves the principal
cast send $LOAN "$CREATE" "($BORROWER,$PRODUCT,$PDV,[],$SIG)" "($Z20,0x,$Z20,0x)" "($Z20,0x)" 0x --private-key $LK --rpc-url $R >/dev/null
ok "lender accepted the raw-signed request for 600 USDC"
echo "CAST FLOW OK"
