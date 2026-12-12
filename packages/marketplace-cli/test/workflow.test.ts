import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'

const workflows = join(import.meta.dirname, '../../../.github/workflows')
const workflow = readFileSync(join(workflows, 'or3-marketplace.yml'), 'utf8')
const build = readFileSync(join(workflows, 'or3-marketplace-check.yml'), 'utf8')
const [nested, upload] = workflow.split('\n  upload:\n') as [string, string]
function script(section: string, marker: 'NODE' | 'PY') {
  const block = section.split("<<'" + marker + "'\n")[1]!.split('\n          ' + marker)[0]!
  return block.replace(/^ {10}/gm, '')
}
const gate = script(build, 'NODE')
const unpack = script(upload, 'PY')
const transfer = script(upload.slice(upload.indexOf('Create or resume a private draft')), 'NODE')
const origin = 'https://marketplace.or3.chat'
const project = 'eae0ef2a-46c1-4ae7-9b0f-75be7af15c1e'
let temp: string
beforeEach(() => { temp = mkdtempSync(join(tmpdir(), 'or3-actions-')) })
afterEach(() => rmSync(temp, { recursive: true, force: true }))

function run(input: string, overrides: NodeJS.ProcessEnv = {}, python = false) {
  return spawnSync(python ? 'python3' : 'node', python ? ['-I', '-'] : ['--input-type=module'], {
    input, encoding: 'utf8', timeout: 5000, cwd: temp,
    env: {
      PATH: process.env.PATH, RUNNER_TEMP: temp, OR3_ORIGIN: origin, OR3_PROJECT: project,
      OR3_DIGEST: 'a'.repeat(64), OR3_ROOT: 'packages/test', OR3_DEFAULT: 'main', OR3_TAGS: 'false',
      GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_REF: 'refs/heads/main', GITHUB_OUTPUT: join(temp, 'output'),
      GITHUB_STEP_SUMMARY: join(temp, 'summary'), ACTIONS_ID_TOKEN_REQUEST_URL: 'https://oidc.test/token?job=1',
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'fake-request-token', ...overrides,
    },
  })
}

describe('pinned reusable OR3 workflow', () => {
  it('keeps repository code and upload credentials on separate runners', () => {
    const actions = (build + upload).match(/uses: .+/g)!
    expect(actions).toHaveLength(6)
    for (const action of actions) expect(action).toMatch(/@[a-f0-9]{40} # v/)
    expect(nested).toContain('uses: ./.github/workflows/or3-marketplace-check.yml\n    permissions:\n      contents: read')
    expect(nested).toContain('save-artifact: true')
    expect(nested).not.toMatch(/id-token|secrets:/)
    expect(build).toContain('save-artifact:\n        type: boolean\n        default: false')
    expect(build).toContain('value: ${{ jobs.build.outputs.artifact }}')
    expect(build).toContain('artifact: ${{ steps.candidate.outputs.artifact-id }}')
    expect(build).toContain('permissions:\n      contents: read')
    expect(build).not.toMatch(/id-token|ACTIONS_ID_TOKEN/)
    expect(build).toContain('persist-credentials: false')
    expect(build).toContain('bun install --frozen-lockfile --ignore-scripts')
    expect(build).toContain('$OR3_ORIGIN/downloads/or3-marketplace-$OR3_DIGEST.tgz')
    expect(build.indexOf('sha256sum --check')).toBeLessThan(build.indexOf('npm install --ignore-scripts'))
    expect(build).toContain('check . --github --prepare --out "$out" --non-interactive')
    expect(build).toContain("if: inputs.save-artifact && steps.gate.outputs.eligible == 'true'")
    expect(upload).toContain('permissions:\n      id-token: write')
    expect(upload).toContain('github.ref_protected')
    expect(script(upload, 'NODE')).toBe(gate)
    expect(upload).toContain('"$ARTIFACT_ID" =~ ^[1-9][0-9]{0,19}$')
    expect(upload).toContain('artifact-ids: ${{ needs.build.outputs.artifact }}')
    expect(upload).toContain('skip-decompress: true')
    expect(upload).toContain('digest-mismatch: error')
    expect(upload).not.toMatch(/checkout@|npm |bun |eval\(|secrets\./)
    expect(gate + unpack + transfer).not.toContain('${{')
  })

  it('ignores only installed dependencies in a clean runner checkout without changing tracked files', () => {
    const beforeInstall = build.split('bun install --frozen-lockfile')[0]!
    const exclude = beforeInstall.split('cd "$project"\n')[1]
    expect(exclude).toContain('git rev-parse --git-path info/exclude')
    const check = spawnSync('bash', ['-eu'], {
      cwd: temp, encoding: 'utf8', timeout: 5000,
      env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
      input: [
        'git init -q',
        'mkdir -p .git/info packages/plugin/node_modules/dep',
        'printf prior-ignore > .git/info/exclude',
        'cd packages/plugin',
        exclude,
        'touch node_modules/dep/index.js source.ts prior-ignore',
        'git status --porcelain=v1 --untracked-files=all',
      ].join('\n'),
    })
    expect(check.status, check.stderr).toBe(0)
    expect(check.stdout).toBe('?? packages/plugin/source.ts\n')
    expect(existsSync(join(temp, '.gitignore'))).toBe(false)
  })

  const tag = { GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/tags/v1.2.3-beta.1', OR3_TAGS: 'true', OR3_PROTECTED: 'true' }
  it.each([
    [{}, true], [{ GITHUB_EVENT_NAME: 'pull_request' }, false], [{ GITHUB_EVENT_NAME: 'push' }, false],
    [{ GITHUB_REF: 'refs/heads/dev' }, false], [tag, true], [{ ...tag, OR3_PROTECTED: 'false' }, false],
    [{ ...tag, OR3_TAGS: 'false' }, false], [{ ...tag, GITHUB_REF: 'refs/tags/v01.0.0' }, false],
    [{ ...tag, GITHUB_EVENT_NAME: 'workflow_dispatch' }, false],
  ] as [Record<string, string>, boolean][])('checks event eligibility %j', (env, eligible) => {
    expect(run(gate, env).status).toBe(0)
    expect(readFileSync(join(temp, 'output'), 'utf8')).toBe('eligible=' + eligible + '\n')
  })

  it.each([
    { OR3_ORIGIN: origin + '.evil' }, { OR3_DIGEST: 'A'.repeat(64) }, { OR3_PROJECT: 'bad' },
    { OR3_ROOT: '/absolute' }, { OR3_ROOT: '../elsewhere' }, { OR3_ROOT: 'src/.git/config' },
    { OR3_ROOT: 'dir/-exec' }, { OR3_ROOT: 'test\nfile' }, { OR3_ROOT: 'a'.repeat(241) },
  ])('rejects unsafe caller input %j', env => {
    expect(run(gate, env).status).toBe(1)
    expect(existsSync(join(temp, 'output'))).toBe(false)
  })

  it.each(['ok', 'symlink', 'oversize', 'extra', 'traversal', 'duplicate', 'empty'])('checks the outer ZIP before trusting files (%s)', scenario => {
    const prepare = `
import os, stat, zipfile
os.mkdir('or3-download')
case = os.environ['SCENARIO']
with zipfile.ZipFile('or3-download/input.zip', 'w') as z:
    info = zipfile.ZipInfo('package.zip')
    if case == 'symlink':
        info.external_attr = (stat.S_IFLNK | 0o777) << 16
    z.writestr(info, 'package')
    z.writestr('source.zip', '' if case == 'empty' else 'source')
    z.writestr('receipt.json', ' ' * 65537 if case == 'oversize' else '{}')
    if case in ('extra', 'traversal', 'duplicate'):
        z.writestr({'extra':'other', 'traversal':'../outside', 'duplicate':'package.zip'}[case], 'bad')
`
    const result = run(prepare + unpack, { SCENARIO: scenario }, true)
    expect(result.status, result.stderr).toBe(scenario === 'ok' ? 0 : 1)
    if (scenario === 'ok') expect(readFileSync(join(temp, 'or3-data/package.zip'), 'utf8')).toBe('package')
    else expect(result.stderr).toContain('Invalid candidate')
    expect(existsSync(join(temp, 'outside'))).toBe(false)
  })

  function candidate(receipt = '{"test":true}') {
    mkdirSync(join(temp, 'or3-data'))
    writeFileSync(join(temp, 'or3-data/package.zip'), 'pkg')
    writeFileSync(join(temp, 'or3-data/source.zip'), 'source')
    writeFileSync(join(temp, 'or3-data/receipt.json'), receipt)
  }

  it.each([
    ['version-published', 'data', 'Bump the manifest version'],
    ['github-workflow-update', 'error', 'Copy the latest workflow'],
    ['github-ref-changed', 'statusMessage', 'latest default branch'],
    ['github-repository-changed', 'data', 'GitHub App access'],
    ['github-tag-moved', 'data', 'new protected tag'],
    ['github-project-inactive', 'data', 'paused connection'],
    ['github-tag-mismatch', 'data', 'matching the manifest version'],
    ['github-build-conflict', 'error', 'make a new commit'],
    ['github-files-mismatch', 'transfer', 'Rebuild both archives'],
    ['github-files-mismatch', 'data', 'line-ending conversion'],
    ['github-package-mismatch', 'data', 'linked plugin ID'],
    ['github-root-ineligible', 'data', 'check . --github'],
    ['github-tree-incomplete', 'error', 'upload the package directly'],
    ['source-credentials', 'transfer', 'rotate any exposed keys'],
    ['package-credentials', 'transfer', 'build output'],
    ['source-invalid', 'data', 'expanded source within 32 MiB'],
    ['package-unreadable', 'transfer', 'Rebuild package.zip'],
    ['upload-quota-bytes', 'transfer', 'storage limit'],
    ['upload-quota-open', 'transfer', 'other uploads to finish'],
    ['github-grant-changed', 'data', 'version and tag'],
    ['github-upload-incomplete', 'data', 'upload both files'],
    ['github-unavailable', 'data', 'Retry in a few minutes'],
    ['github-keys-unavailable', 'error', 'signing keys'],
    ['github-response-invalid', 'statusMessage', 'incomplete data'],
    ['github-receipt-mismatch', 'data', 'commit the lockfile'],
    ['github-ref-changed', 'oversize', 'Check the project connection'],
    ['github-tag-moved', 'identity', 'Check the project connection'],
    ['constructor', 'error', 'Check the project connection'],
    ['unknown::secret', 'data', 'Check the project connection'],
  ] as [string, string, string][])('reports only allowlisted marketplace advice for %s (%s)', (code, shape, advice) => {
    candidate()
    const mock = `
      const { CODE, SHAPE } = process.env
      globalThis.fetch = async (url, init) => {
        if (init.method === 'GET' && SHAPE !== 'identity') return Response.json({value:'fake.jwt.secret'})
        if (SHAPE === 'transfer' && init.method === 'POST') return Response.json({grant:'grant-secret'})
        const error = {code:CODE, message:'secret-response'}
        const payload = SHAPE === 'statusMessage' ? {statusMessage:CODE} :
          SHAPE === 'error' ? {error} : {data:{error}}
        return Response.json({...payload, message:'::warning::secret', extra: SHAPE === 'oversize' ? 'x'.repeat(65536) : ''}, {status:409})
      }
    `
    const result = run(mock + transfer, { CODE: code, SHAPE: shape })
    expect(result.status).toBe(1)
    const summary = readFileSync(join(temp, 'summary'), 'utf8')
    expect(result.stderr).toBe('::error::' + summary)
    expect(summary).toMatch(/^[^\r\n]{1,300}\n$/)
    expect(summary).toContain(advice)
    if (advice.startsWith('Check the project connection')) expect(summary).not.toContain(code)
    else expect(summary).toContain('[' + code + ']')
    expect(result.stdout + result.stderr).not.toMatch(/secret|fake-request-token|::warning::/)
  })

  it.each(['new', 'retry', 'error', 'redirect', 'invalid-link', 'oversize', 'invalid-receipt'])('sends credentials only to the intended API (%s)', scenario => {
    candidate(scenario === 'invalid-receipt' ? '[]' : '{"test":true}')
    const mock = `
      import assert from 'node:assert/strict'
      const mode = process.env.SCENARIO
      const calls = []
      globalThis.fetch = async (url, init) => {
        assert.equal(init.redirect, 'error')
        assert.ok(init.signal instanceof AbortSignal)
        calls.push(init.method)
        if (calls.length === 1) {
          assert.equal(url.origin, 'https://oidc.test')
          assert.equal(url.searchParams.get('audience'), base + projectId)
          assert.deepEqual(init.headers, {authorization: 'Bearer fake-request-token'})
          return Response.json({value: 'fake.jwt.secret'})
        }
        if (calls.length === 2) {
          assert.equal(url, base + 'exchange')
          assert.deepEqual(init.headers, {'X-OR3-GitHub-Identity': 'fake.jwt.secret', 'content-type': 'application/json'})
          assert.deepEqual(JSON.parse(init.body), {projectId, root:'packages/test', receipt:{test:true}, cliSha256:'a'.repeat(64), packageBytes:3, sourceBytes:6})
          if (mode === 'retry') return Response.json({draftId:'sub_123'})
          if (mode === 'error') throw Error('secret-response')
          if (mode === 'redirect') return Response.redirect('https://invalid.test/')
          if (mode === 'invalid-link') return Response.json({draftId:'sub_123)\\nsecret-link'})
          if (mode === 'oversize') return Response.json({grant:'grant-secret', data:'X'.repeat(65536)})
          return Response.json({grant:'grant-secret'})
        }
        if (calls.length <= 4) {
          const pkg = calls.length === 3
          assert.equal(url, base + 'transfer?kind=' + (pkg ? 'package' : 'source'))
          assert.deepEqual(init.headers, {'X-OR3-Build-Grant':'grant-secret', 'content-type':'application/octet-stream'})
          assert.equal(init.body.toString(), pkg ? 'pkg' : 'source')
          return new Response(null, {status:204})
        }
        assert.equal(url, base + 'complete')
        assert.deepEqual(init.headers, {'X-OR3-Build-Grant':'grant-secret'})
        assert.equal(init.body, undefined)
        return Response.json({draftId:'sub_123'})
      }
`
    const result = run(mock + transfer + '\nconsole.log(calls.join(","))', { SCENARIO: scenario })
    const success = scenario === 'new' || scenario === 'retry'
    expect(result.status, result.stderr).toBe(success ? 0 : 1)
    expect(result.stdout.trim()).toBe(scenario === 'new' ? 'GET,POST,PUT,PUT,POST' : scenario === 'invalid-receipt' ? '' : 'GET,POST')
    expect(result.stdout + result.stderr).not.toMatch(/secret|fake-request-token/)
    const summary = join(temp, 'summary')
    if (success) expect(readFileSync(summary, 'utf8')).toBe('[Review your private OR3 draft](' + origin + '/developer/submissions/sub_123)\n')
    else expect(readFileSync(summary, 'utf8')).toMatch(/^OR3 failed while [a-z ]+\. Check the project connection and retry this run\.\n$/)
  })
})
