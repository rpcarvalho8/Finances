/**
 * Cria a chave-mestra do cofre de segredos (D0), fora do repositório.
 *
 *   npm run secrets:init               cria ~/.config/finance-os/master.key (permissões 600)
 *   npm run secrets:init -- <caminho>  cria noutro sítio
 *
 * Nunca imprime a chave. Depois põe em .env.local:
 *   FINANCE_OS_MASTER_KEY_FILE=<caminho mostrado>
 * Guarda uma cópia da chave fora do PC (ex.: gestor de passwords): sem ela,
 * as ligações têm de ser refeitas; os movimentos já importados não se perdem.
 */
import crypto from 'crypto'
import fs from 'fs'
import os from 'os'
import path from 'path'

const target = path.resolve(process.argv[2] || path.join(os.homedir(), '.config', 'finance-os', 'master.key'))
const repo = path.resolve(__dirname, '..')

if (target.startsWith(repo + path.sep)) {
  console.error('Recusado: a chave-mestra não pode ficar dentro do repositório.')
  process.exit(1)
}
if (fs.existsSync(target)) {
  console.error(`Já existe uma chave em ${target}. Não a substituo (os segredos guardados deixariam de abrir).`)
  process.exit(1)
}
fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 })
fs.writeFileSync(target, crypto.randomBytes(32).toString('hex') + '\n', { mode: 0o600, flag: 'wx' })
console.log(`Chave-mestra criada em ${target} (permissões 600).`)
console.log(`Acrescenta a .env.local:  FINANCE_OS_MASTER_KEY_FILE=${target}`)
