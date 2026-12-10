// Checks that every hard-coded PWN address agrees with assets/deployments.json: the viem helper (PWN, V1_3_CHAINS,
// ELASTIC_CHAINLINK_PROPOSAL) and the contract table in SKILL.md. No network needed.
//   npm run check-addresses
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { zeroAddress } from 'viem'
import { ELASTIC_CHAINLINK_PROPOSAL, MAX_INTERMEDIARY_DENOMINATIONS, PWN, V1_3_CHAINS } from '../skills/pwn-protocol-v1-3/scripts/pwn-v1.3.ts'

const SKILL = join(resolve(dirname(fileURLToPath(import.meta.url)), '..'), 'skills/pwn-protocol-v1-3')
const deployments: Record<string, Record<string, string>> = JSON.parse(readFileSync(join(SKILL, 'assets/deployments.json'), 'utf8'))
const skillMd = readFileSync(join(SKILL, 'SKILL.md'), 'utf8')

// PWN key -> deployments.json key.
const KEYS: Record<keyof typeof PWN, string> = {
  hub: 'hub', config: 'config', loanToken: 'loanToken', revokedNonce: 'revokedNonce', utilizedCredit: 'utilizedCredit',
  categoryRegistry: 'categoryRegistry', simpleLoan: 'simpleLoan', simpleProposal: 'simpleLoanSimpleProposal',
  listProposal: 'simpleLoanListProposal', elasticProposal: 'simpleLoanElasticProposal', dutchAuctionProposal: 'simpleLoanDutchAuctionProposal',
}
// Contract name in the SKILL.md table -> PWN key.
const TABLE: Record<string, keyof typeof PWN> = {
  PWNSimpleLoan: 'simpleLoan', PWNSimpleLoanSimpleProposal: 'simpleProposal', PWNSimpleLoanListProposal: 'listProposal',
  PWNSimpleLoanElasticProposal: 'elasticProposal', PWNSimpleLoanDutchAuctionProposal: 'dutchAuctionProposal', PWNLOAN: 'loanToken',
  PWNRevokedNonce: 'revokedNonce', PWNUtilizedCredit: 'utilizedCredit', PWNConfig: 'config', PWNHub: 'hub',
}

const errors: string[] = []
const same = (a: string | undefined, b: string | undefined) => !!a && !!b && a.toLowerCase() === b.toLowerCase()
const deployed = (a: string | undefined) => !!a && !same(a, zeroAddress)

const withLoan = Object.keys(deployments).map(Number).filter((id) => deployed(deployments[id].simpleLoan)).sort((a, b) => a - b)
if (withLoan.join() !== [...V1_3_CHAINS].sort((a, b) => a - b).join())
  errors.push(`V1_3_CHAINS is [${V1_3_CHAINS}], deployments.json has a loan contract on [${withLoan}]`)

for (const id of withLoan) {
  const d = deployments[id]
  for (const [key, name] of Object.entries(KEYS) as [keyof typeof PWN, string][])
    if (!same(PWN[key], d[name])) errors.push(`chain ${id}: PWN.${key} is ${PWN[key]}, deployments.json ${name} is ${d[name]}`)
  const ec = d.simpleLoanElasticChainlinkProposal
  if (deployed(ec) ? !same(ELASTIC_CHAINLINK_PROPOSAL[id], ec) : ELASTIC_CHAINLINK_PROPOSAL[id] !== undefined)
    errors.push(`chain ${id}: ELASTIC_CHAINLINK_PROPOSAL is ${ELASTIC_CHAINLINK_PROPOSAL[id]}, deployments.json has ${ec}`)
}
const ecChains = Object.keys(ELASTIC_CHAINLINK_PROPOSAL).sort().join(',')
if (Object.keys(MAX_INTERMEDIARY_DENOMINATIONS).sort().join(',') !== ecChains)
  errors.push(`MAX_INTERMEDIARY_DENOMINATIONS covers chains ${Object.keys(MAX_INTERMEDIARY_DENOMINATIONS)}, ELASTIC_CHAINLINK_PROPOSAL ${ecChains}`)
for (const id of Object.keys(ELASTIC_CHAINLINK_PROPOSAL).map(Number))
  if (!withLoan.includes(id)) errors.push(`ELASTIC_CHAINLINK_PROPOSAL lists chain ${id}, which has no loan contract`)

for (const [contract, key] of Object.entries(TABLE)) {
  const row = skillMd.split('\n').find((l) => l.startsWith(`| \`${contract}\``))
  const address = row?.match(/0x[0-9a-fA-F]{40}/)?.[0]
  if (!same(address, PWN[key])) errors.push(`SKILL.md row ${contract}: ${address ?? 'no address'}, expected ${PWN[key]}`)
}
const ecRow = skillMd.split('\n').find((l) => l.startsWith('| `PWNSimpleLoanElasticChainlinkProposal`'))
if (!ecRow?.includes(ELASTIC_CHAINLINK_PROPOSAL[1])) errors.push(`SKILL.md row PWNSimpleLoanElasticChainlinkProposal does not show the mainnet address ${ELASTIC_CHAINLINK_PROPOSAL[1]}`)

if (errors.length) {
  console.error(`Address mismatches:\n- ${errors.join('\n- ')}`)
  process.exit(1)
}
console.log(`Addresses OK: the helper and SKILL.md match deployments.json on ${withLoan.length} chains.`)
