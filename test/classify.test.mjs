// Regression test for the classifier. Run: node test/classify.test.mjs
// Plain Node, no framework, no dependencies.
import { classify } from '../index.js'

const live = { profile: 'desktop', port: '5010' }

const EXE = '"C:\\...\\DeepSeek Harness.exe"'
const CLI = '"C:\\...\\app.asar\\dsh\\node_modules\\@deepseek-ai\\dsh-desktop-host\\lib\\cli.js"'
const HOST = '"C:\\...\\app.asar\\dsh\\node_modules\\@deepseek-ai\\dsh-desktop-host\\lib\\index.js"'
const RUNNER = '"C:\\...\\node_modules\\@deepseek-ai\\dsh-subprocess-local\\lib\\runner.js"'

const cases = [
  // --- must be left alone ---
  ['live desktop host', `${EXE} --expose-internals ${HOST} C:\\Users\\x\\.dsh\\profiles\\desktop ...`, 'skip'],
  ['live host, no --profile flag (positional path)', `${EXE} ${HOST}`, 'skip'],
  ['renderer child', `${EXE} --type=renderer --app-path=...`, 'skip'],
  ['gpu child', `${EXE} --type=gpu-process --gpu-preferences=...`, 'skip'],
  ['utility child', `${EXE} --type=utility --utility-sub-type=network.mojom.NetworkService`, 'skip'],
  ['shell/tool runner', `${EXE} ${RUNNER} -- pwsh -Command echo hi`, 'skip'],
  ['live host on the live port', `${EXE} ${HOST} --profile desktop --port 5010`, 'skip'],
  ['unrelated process', '"C:\\Windows\\notepad.exe" foo.txt', 'skip'],
  ['plain node', '"C:\\Program Files\\nodejs\\node.exe" server.js', 'skip'],

  // --- the leak this plugin exists for ---
  ['probe profile', `${EXE} --expose-internals ${CLI} --profile probe --port 3311 --no-open`, 'probe'],
  ['web profile', `${EXE} ${CLI} --profile web --port 3080`, 'probe'],
  ['same profile, different port', `${EXE} ${CLI} --profile desktop --port 9999`, 'probe'],
  ['quoted profile value', `${EXE} ${CLI} --profile "my probe" --port 3311`, 'probe'],

  // --- host launched without any marker ---
  ['bare cli launch', `${EXE} --expose-internals ${CLI}`, 'legacy'],
]

let failed = 0
for (const [label, commandLine, expected] of cases) {
  const actual = classify({ name: 'DeepSeek Harness.exe', commandLine }, live)
  const ok = actual === expected
  if (!ok) failed += 1
  console.log(`${ok ? 'ok  ' : 'FAIL'}  ${label.padEnd(42)} expected=${expected.padEnd(7)} actual=${actual}`)
}

console.log(`\n${cases.length - failed}/${cases.length} passed`)
if (failed > 0) process.exitCode = 1
