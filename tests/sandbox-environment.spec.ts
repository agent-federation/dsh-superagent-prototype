import { execFileSync } from 'node:child_process'
import { describe, expect, it } from 'vitest'
import { HOST_GIT_CONFIG_ARGS, hostCliEnvironment, hostGhConfigDir, hostGitEnvironment, NEVER_INHERITED_HOST_VARIABLES } from '../src/sandbox/environment.ts'

describe('host broker child environments', () => {
  it('builds a complete Git environment from scratch with no inherited GIT_*, credentials or Docker variables', () => {
    const env = hostGitEnvironment({ home: '/state/broker-fs/ops/home' })
    expect(Object.keys(env).sort()).toEqual(['GIT_ALLOW_PROTOCOL', 'GIT_ASKPASS', 'GIT_ATTR_NOSYSTEM', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM',
      'GIT_LFS_SKIP_SMUDGE', 'GIT_OPTIONAL_LOCKS', 'GIT_SSH', 'GIT_SSH_COMMAND', 'GIT_TERMINAL_PROMPT', 'HOME', 'LANG', 'LC_ALL', 'PATH', 'XDG_CONFIG_HOME'])
    expect(env).toMatchObject({
      HOME: '/state/broker-fs/ops/home',
      XDG_CONFIG_HOME: '/state/broker-fs/ops/home/.config',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_TERMINAL_PROMPT: '0',
      GIT_ASKPASS: '/bin/false',
      GIT_SSH_COMMAND: '/bin/false',
      GIT_ALLOW_PROTOCOL: 'https:file',
      GIT_LFS_SKIP_SMUDGE: '1',
      LANG: 'C',
      LC_ALL: 'C',
      PATH: '/usr/local/bin:/usr/bin:/bin',
    })
    expect(HOST_GIT_CONFIG_ARGS).toEqual(expect.arrayContaining([
      '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'protocol.ext.allow=never',
      '-c', 'fetch.unpackLimit=1', '-c', 'transfer.unpackLimit=1', '-c', 'receive.unpackLimit=1',
      '-c', 'pack.writeReverseIndex=false', '-c', 'credential.helper=',
    ]))
  })

  it('builds a complete CLI environment with an explicit repository and no inherited tokens or overrides', () => {
    const env = hostCliEnvironment({ home: '/home/agent', repository: 'owner/name', ghConfigDir: '/home/agent/.config/gh-agent' })
    for (const name of NEVER_INHERITED_HOST_VARIABLES) {
      if (name === 'GIT_CONFIG_GLOBAL' || name === 'GIT_CONFIG_NOSYSTEM' || name === 'GIT_SSH' || name === 'GIT_SSH_COMMAND' || name === 'GIT_ASKPASS' || name === 'GH_CONFIG_DIR') continue
      expect(env[name], name).toBeUndefined()
    }
    expect(env).toMatchObject({ HOME: '/home/agent', GH_REPO: 'owner/name', GH_CONFIG_DIR: '/home/agent/.config/gh-agent', GH_PROMPT_DISABLED: '1' })
    expect(env.GH_TOKEN).toBeUndefined()
    expect(env.GITHUB_TOKEN).toBeUndefined()
    expect(env.DOCKER_HOST).toBeUndefined()
  })

  it('gives a host Git child the deployment GitHub CLI config instead of its temp HOME', () => {
    // The temp HOME is broker-owned and empty; the helper must read the host config through GH_CONFIG_DIR.
    const env = hostGitEnvironment({ home: '/state/broker-fs/ops/home', hostHome: '/home/agent' })
    expect(env.HOME).toBe('/state/broker-fs/ops/home')
    expect(env.XDG_CONFIG_HOME).toBe('/state/broker-fs/ops/home/.config')
    expect(env.GH_CONFIG_DIR).toBe('/home/agent/.config/gh-agent')
    expect(env.GITHUB_TOKEN).toBeUndefined()
    expect(env.GH_TOKEN).toBeUndefined()
    // A configured GH_CONFIG_DIR wins over the host home's default, as it does for host gh children.
    expect(hostGitEnvironment({ home: '/state/broker-fs/ops/home', hostHome: '/home/agent', ghConfigDir: '/srv/gh-agent' }).GH_CONFIG_DIR).toBe('/srv/gh-agent')
    // Without a deployment host home the child names no config directory rather than the temp HOME's.
    expect(hostGitEnvironment({ home: '/state/broker-fs/ops/home' }).GH_CONFIG_DIR).toBeUndefined()
    expect(hostGhConfigDir({})).toBeUndefined()
    // Host git isolation is unchanged: the operator's git config is still never read.
    expect(env.GIT_CONFIG_GLOBAL).toBe('/dev/null')
    expect(env.GIT_CONFIG_NOSYSTEM).toBe('1')
  })

  it('ignores hostile variables of the parent process when a real git child reads its config', () => {
    const env = hostGitEnvironment({ home: '/tmp/dsh-env-test-home' })
    const output = execFileSync('git', ['config', '--show-origin', '--list'], {
      env: { ...env, GIT_DIR: '/nonexistent/evil', GIT_SSH_COMMAND: 'touch /tmp/evil', GH_TOKEN: 'secret-token' },
      encoding: 'utf8',
    })
    expect(output).not.toContain('/nonexistent/evil')
    expect(output).not.toContain('evil')
    expect(output).not.toContain('secret-token')
    // `--show-origin --list` with no repo only shows the global config, which is pinned to /dev/null.
    expect(output.split('\n').filter(line => line.trim() !== '')).toEqual([])
  })
})
