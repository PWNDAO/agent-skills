// Checks that every hard-coded PWN address agrees with assets/deployments.json, for each skill: the viem helpers
// (v1.3: PWN, V1_3_CHAINS, ELASTIC_CHAINLINK_PROPOSAL; v1.5: PWN, V1_5_CHAINS, INSTALLMENTS_PRODUCT, CROWDSOURCE_LENDER_VAULT)
// and the contract tables in SKILL.md. No network needed.
//   npm run check-addresses
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { zeroAddress } from 'viem'
import { ELASTIC_CHAINLINK_PROPOSAL, MAX_INTERMEDIARY_DENOMINATIONS, PWN, V1_3_CHAINS } from '../skills/pwn-protocol-v1-3/scripts/pwn-v1.3.ts'
import * as v15 from '../skills/pwn-protocol-v1-5/scripts/pwn-v1.5.ts'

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

// ---- v1.5 ----
const SKILL15 = join(resolve(dirname(fileURLToPath(import.meta.url)), '..'), 'skills/pwn-protocol-v1-5')
const d15: Record<string, any> = JSON.parse(readFileSync(join(SKILL15, 'assets/deployments.json'), 'utf8'))
const md15 = readFileSync(join(SKILL15, 'SKILL.md'), 'utf8')
const KEYS15: Record<keyof typeof v15.PWN, string> = {
  loan: 'loan', loanToken: 'loanToken', revokedNonce: 'revokedNonce', utilizedCredit: 'utilizedCredit', config: 'config', hub: 'hub',
  categoryRegistry: 'categoryRegistry', chainlinkFeedRegistry: 'chainlinkFeedRegistry',
}
const withLoan15 = Object.keys(d15).map(Number).filter((id) => deployed(d15[id].loan)).sort((a, b) => a - b)
if (withLoan15.join() !== [...v15.V1_5_CHAINS].sort((a, b) => a - b).join())
  errors.push(`v1.5: V1_5_CHAINS is [${v15.V1_5_CHAINS}], deployments.json has a loan on [${withLoan15}]`)
for (const id of withLoan15) {
  const d = d15[id]
  for (const [key, name] of Object.entries(KEYS15) as [keyof typeof v15.PWN, string][])
    if (!same(v15.PWN[key], d[name])) errors.push(`v1.5 chain ${id}: PWN.${key} is ${v15.PWN[key]}, deployments.json ${name} is ${d[name]}`)
  if (!same(v15.INSTALLMENTS_PRODUCT[id], d.products?.installments)) errors.push(`v1.5 chain ${id}: INSTALLMENTS_PRODUCT is ${v15.INSTALLMENTS_PRODUCT[id]}, deployments.json ${d.products?.installments}`)
  if (!same(v15.CROWDSOURCE_LENDER_VAULT[id], d.crowdsourceLenderVault)) errors.push(`v1.5 chain ${id}: CROWDSOURCE_LENDER_VAULT is ${v15.CROWDSOURCE_LENDER_VAULT[id]}, deployments.json ${d.crowdsourceLenderVault}`)
  // Products and hooks the skill documents as not deployed must still be empty, or the skill is out of date.
  for (const [group, entries] of [['products', d.products], ['hooks', d.hooks]] as const)
    for (const [name, address] of Object.entries(entries ?? {}))
      if (name !== 'installments' && deployed(address as string)) errors.push(`v1.5 chain ${id}: ${group}.${name} is now deployed (${address}): document it in the v1.5 skill`)
}
const row15 = (name: string) => md15.split('\n').find((l) => l.startsWith(`| \`${name}\``)) ?? ''
const has = (row: string, a: string) => row.toLowerCase().includes(a.toLowerCase())
for (const [contract, key] of [['PWNLoan', 'loan'], ['PWNLOAN', 'loanToken'], ['PWNRevokedNonce', 'revokedNonce'], ['PWNUtilizedCredit', 'utilizedCredit'],
  ['PWNConfig', 'config'], ['PWNHub', 'hub'], ['ChainlinkFeedRegistry', 'chainlinkFeedRegistry']] as const)
  if (!has(row15(contract), v15.PWN[key])) errors.push(`v1.5 SKILL.md row ${contract} does not show ${v15.PWN[key]}`)
for (const id of withLoan15) {
  if (!has(row15('PWNInstallmentsProduct'), v15.INSTALLMENTS_PRODUCT[id])) errors.push(`v1.5 SKILL.md row PWNInstallmentsProduct does not show ${v15.INSTALLMENTS_PRODUCT[id]}`)
  if (!has(row15('PWNCrowdsourceLenderVault'), v15.CROWDSOURCE_LENDER_VAULT[id])) errors.push(`v1.5 SKILL.md row PWNCrowdsourceLenderVault does not show ${v15.CROWDSOURCE_LENDER_VAULT[id]}`)
}

if (errors.length) {
  console.error(`Address mismatches:\n- ${errors.join('\n- ')}`)
  process.exit(1)
}
console.log(`Addresses OK: the helpers and SKILL.md files match deployments.json (v1.3 on ${withLoan.length} chains, v1.5 on ${withLoan15.length}).`)
