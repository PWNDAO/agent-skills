// Checks that every hard-coded PWN address agrees with assets/deployments.json, for each skill: the viem helpers
// (v1.3: PWN, V1_3_CHAINS, ELASTIC_CHAINLINK_PROPOSAL; v1.5: PWN, V1_5_CHAINS, INSTALLMENTS_PRODUCT, CROWDSOURCE_LENDER_VAULT)
// and the contract tables in SKILL.md. No network needed.
//   npm run check-addresses
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { zeroAddress } from 'viem'
import * as v13 from '../skills/pwn-protocol-v1-3/scripts/pwn-v1.3.ts'
import * as v15 from '../skills/pwn-protocol-v1-5/scripts/pwn-v1.5.ts'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const errors: string[] = []
const same = (a: string | undefined, b: string | undefined) => !!a && !!b && a.toLowerCase() === b.toLowerCase()
const deployed = (a: string | undefined) => !!a && !same(a, zeroAddress)
const shows = (row: string, address: string) => row.toLowerCase().includes(address.toLowerCase())

type Deployments = Record<string, Record<string, any>>

/** A skill's deployments.json, and its SKILL.md contracts-table row lookup. */
function loadSkill(folder: string) {
  const dir = join(ROOT, 'skills', folder)
  const deployments: Deployments = JSON.parse(readFileSync(join(dir, 'assets/deployments.json'), 'utf8'))
  const lines = readFileSync(join(dir, 'SKILL.md'), 'utf8').split('\n')
  /** The SKILL.md row for `contract`, or '' when there is none. */
  const tableRow = (contract: string) => lines.find((l) => l.startsWith(`| \`${contract}\``)) ?? ''
  return { deployments, tableRow }
}

/** The chains on which deployments.json has the loan contract; reports it when the helper's chain list differs. */
function chainsWithLoan(label: string, deployments: Deployments, loanKey: string, chains: readonly number[], chainsName: string): number[] {
  const byId = (a: number, b: number) => a - b
  const withLoan = Object.keys(deployments).map(Number).filter((id) => deployed(deployments[id][loanKey])).sort(byId)
  if (withLoan.join() !== [...chains].sort(byId).join()) errors.push(`${label}: ${chainsName} is [${chains}], deployments.json has a loan contract on [${withLoan}]`)
  return withLoan
}

function checkV1_3(): number {
  const { deployments, tableRow } = loadSkill('pwn-protocol-v1-3')
  const { PWN, ELASTIC_CHAINLINK_PROPOSAL, MAX_INTERMEDIARY_DENOMINATIONS } = v13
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

  const withLoan = chainsWithLoan('v1.3', deployments, 'simpleLoan', v13.V1_3_CHAINS, 'V1_3_CHAINS')
  for (const id of withLoan) {
    const d = deployments[id]
    for (const [key, name] of Object.entries(KEYS) as [keyof typeof PWN, string][])
      if (!same(PWN[key], d[name])) errors.push(`v1.3 chain ${id}: PWN.${key} is ${PWN[key]}, deployments.json ${name} is ${d[name]}`)
    const ec = d.simpleLoanElasticChainlinkProposal
    if (deployed(ec) ? !same(ELASTIC_CHAINLINK_PROPOSAL[id], ec) : ELASTIC_CHAINLINK_PROPOSAL[id] !== undefined)
      errors.push(`v1.3 chain ${id}: ELASTIC_CHAINLINK_PROPOSAL is ${ELASTIC_CHAINLINK_PROPOSAL[id]}, deployments.json has ${ec}`)
  }
  const ecChains = Object.keys(ELASTIC_CHAINLINK_PROPOSAL).sort().join(',')
  if (Object.keys(MAX_INTERMEDIARY_DENOMINATIONS).sort().join(',') !== ecChains)
    errors.push(`v1.3: MAX_INTERMEDIARY_DENOMINATIONS covers chains ${Object.keys(MAX_INTERMEDIARY_DENOMINATIONS)}, ELASTIC_CHAINLINK_PROPOSAL ${ecChains}`)
  for (const id of Object.keys(ELASTIC_CHAINLINK_PROPOSAL).map(Number))
    if (!withLoan.includes(id)) errors.push(`v1.3: ELASTIC_CHAINLINK_PROPOSAL lists chain ${id}, which has no loan contract`)

  for (const [contract, key] of Object.entries(TABLE)) {
    const address = tableRow(contract).match(/0x[0-9a-fA-F]{40}/)?.[0] // the row's first address is the one for every chain
    if (!same(address, PWN[key])) errors.push(`v1.3 SKILL.md row ${contract}: ${address ?? 'no address'}, expected ${PWN[key]}`)
  }
  if (!shows(tableRow('PWNSimpleLoanElasticChainlinkProposal'), ELASTIC_CHAINLINK_PROPOSAL[1]))
    errors.push(`v1.3 SKILL.md row PWNSimpleLoanElasticChainlinkProposal does not show the mainnet address ${ELASTIC_CHAINLINK_PROPOSAL[1]}`)
  return withLoan.length
}

function checkV1_5(): number {
  const { deployments, tableRow } = loadSkill('pwn-protocol-v1-5')
  const { PWN, INSTALLMENTS_PRODUCT, CROWDSOURCE_LENDER_VAULT } = v15
  // Contract name in the SKILL.md table -> PWN key (the PWN keys are the deployments.json keys).
  const TABLE: Record<string, keyof typeof PWN> = {
    PWNLoan: 'loan', PWNLOAN: 'loanToken', PWNRevokedNonce: 'revokedNonce', PWNUtilizedCredit: 'utilizedCredit',
    PWNConfig: 'config', PWNHub: 'hub', ChainlinkFeedRegistry: 'chainlinkFeedRegistry',
  }

  const withLoan = chainsWithLoan('v1.5', deployments, 'loan', v15.V1_5_CHAINS, 'V1_5_CHAINS')
  for (const id of withLoan) {
    const d = deployments[id]
    for (const key of Object.keys(PWN) as (keyof typeof PWN)[])
      if (!same(PWN[key], d[key])) errors.push(`v1.5 chain ${id}: PWN.${key} is ${PWN[key]}, deployments.json has ${d[key]}`)
    if (!same(INSTALLMENTS_PRODUCT[id], d.products?.installments)) errors.push(`v1.5 chain ${id}: INSTALLMENTS_PRODUCT is ${INSTALLMENTS_PRODUCT[id]}, deployments.json ${d.products?.installments}`)
    if (!same(CROWDSOURCE_LENDER_VAULT[id], d.crowdsourceLenderVault)) errors.push(`v1.5 chain ${id}: CROWDSOURCE_LENDER_VAULT is ${CROWDSOURCE_LENDER_VAULT[id]}, deployments.json ${d.crowdsourceLenderVault}`)
    // Products and hooks the skill documents as not deployed must still be empty, or the skill is out of date.
    for (const [group, entries] of [['products', d.products], ['hooks', d.hooks]] as const)
      for (const [name, address] of Object.entries(entries ?? {}))
        if (name !== 'installments' && deployed(address as string)) errors.push(`v1.5 chain ${id}: ${group}.${name} is now deployed (${address}): document it in the v1.5 skill`)
  }

  for (const [contract, key] of Object.entries(TABLE))
    if (!shows(tableRow(contract), PWN[key])) errors.push(`v1.5 SKILL.md row ${contract} does not show ${PWN[key]}`)
  for (const id of withLoan) {
    if (!shows(tableRow('PWNInstallmentsProduct'), INSTALLMENTS_PRODUCT[id])) errors.push(`v1.5 SKILL.md row PWNInstallmentsProduct does not show ${INSTALLMENTS_PRODUCT[id]}`)
    if (!shows(tableRow('PWNCrowdsourceLenderVault'), CROWDSOURCE_LENDER_VAULT[id])) errors.push(`v1.5 SKILL.md row PWNCrowdsourceLenderVault does not show ${CROWDSOURCE_LENDER_VAULT[id]}`)
  }
  return withLoan.length
}

const chains13 = checkV1_3()
const chains15 = checkV1_5()
if (errors.length) {
  console.error(`Address mismatches:\n- ${errors.join('\n- ')}`)
  process.exit(1)
}
console.log(`Addresses OK: the helpers and SKILL.md files match deployments.json (v1.3 on ${chains13} chains, v1.5 on ${chains15}).`)
