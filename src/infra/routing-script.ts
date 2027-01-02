/**
 * The shell a Worker's `gh` shim runs: `gh` answers for the repositories of the Ticket whose directory the call runs in, and refuses any
 * call that names, or would reach, another (`docs/design/per-ticket-capabilities.md` §3.1). The call is attributed from its own words,
 * and a word the script cannot attribute to the set is refused — never allowed — so a form nobody anticipated fails closed. The refusal
 * is the one `blockedCommands` writes: one sentence on stderr, exit 1, the command not run, naming the repositories of the Ticket.
 *
 * Three forms, each held to the same rule:
 * - a command group (`gh pr`, `gh issue`, …), whose `--repo`/`-R` or first word naming a repository decides it;
 * - `api`, whose first word that is not a flag or a flag's value is the endpoint;
 * - `auth git-credential`, which git calls as the helper: the attributes come on **stdin**, so the request is read once, decided, and
 *   the same text re-fed to the CLI. A refusal prints nothing, so no `username=`/`password=` line can reach git.
 *
 * A value a flag takes is skipped, so `--title owner/x` names no repository; `--` and a shell operator reaching the words end the scan.
 * The script is POSIX `sh`.
 * @param withoutShims - shell code that removes the shim directories from `PATH`, so the real CLI is reached without a loop.
 */
export function ghRoutingScript(cli: string, repositories: readonly string[], withoutShims: string, platform: NodeJS.Platform = process.platform): string {
  // The script is POSIX `sh`. A platform that cannot run it must say so: answering nothing and exiting 0 would tell a Worker its
  // `gh` call succeeded when nothing ran at all.
  if (platform === 'win32') return ['echo "gh: this capability shim is POSIX sh and cannot run on Windows; use the deployment\'s gh" >&2', 'exit 1'].join('\n')
  const set = repositories.map(repository => repository.toLowerCase())
  const only = set.length ? set.join(' ') : '(no repository)'
  // A refusal is the shell's own Message: `$named`, `$endpoint` and `$target` are filled in by the script that prints it.
  const refuse = (message: string): string[] => [`echo "gh: ${message}; this Ticket may act only in: ${only}" >&2`, 'exit 1']
  /** `allowed` is 1 exactly when `variable`, lower-cased, is a set member or its `.git` spelling. */
  const match = (variable: string, indent: string): string[] => ['allowed=',
    `case $(printf %s "$${variable}" | tr A-Z a-z) in`, ...arms(set, `${indent}  `), 'esac']
  const head = [`cli=${quote(cli)}`, ...withoutShims.split('\n')]
  // A Ticket that carries no repository reaches nothing, so its shim refuses before it reads anything.
  if (!set.length) return [...head, ...refuse('this Ticket carries no repository')].join('\n')
  // Every flag that can take a value: a value is never read as a repository.
  const valued = '--method|-X|--raw-field|-f|--field|-F|--input|--header|-H|--hostname|-q|--jq|-t|--template|--limit|-L|--state|-s|--label|-l|--assignee|-a|--author|--search|--branch|-b|--base|--title|-T|--body|-b|--body-file|--notes|--notes-file|--target|--head|-B|--reviewer|--cache|--preview|--draft'
  const scan = [
    'form=start named= subword= endpoint=',
    'for word in "$@"; do',
    '  case $form in',
    '    start) case $word in',
    '             auth) form=auth ;;',
    '             api) form=api ;;',
    '             -*) ;;',
    '             *) form=group ;;',
    '           esac ;;',
    '    group) case $word in',
    '             --) break ;;',
    '             --repo|--hostname|-H) form=value ;;',
    '             -R) form=value ;;',
    '             --repo=*) named=${word#--repo=} ;;',
    '             -R=*) named=${word#-R=} ;;',
    '             -*) ;;',
    '             */?*) case $word in -*|*) named=$word ;; esac ;;',
    '           esac ;;',
    '    value) case $word in',
    '             --repo|--hostname|-H|-R) ;;',
    '             *) named=$word ;;',
    '           esac',
    '           form=group ;;',
    '    api) case $word in',
    '           --) break ;;',
    '           --*=*) ;;',
    '           *) case $word in',
    `                ${valued}) form=api-value ;;`,
    '                -*) ;;',
    '                *) endpoint=$word; form=api-done ;;',
    '              esac ;;',
    '         esac ;;',
    // The word after a value flag is that flag\'s value, whatever it looks like: it is never the endpoint.
    '    api-value) form=api ;;',
    '    api-done) ;;',
    '    auth) case $word in',
    '            setup-git|git-credential) subword=$word; form=auth-done ;;',
    '          esac ;;',
    '  esac',
    'done',
  ]
  const decisions = [
    'case $form in',
    '  group) target=$named',
    "         case $target in '') ;;",
    '           *)', ...match('target', '              ').map(line => `              ${line}`),
    `              [ "$allowed" = 1 ] || { ${refuse('${target} is outside this Ticket').join('; ')}; } ;;`,
    '         esac ;;',
    // `$endpoint` is copied first: the `case` that reads it runs before its body assigns anything. A leading slash names the same
    // endpoint, and an endpoint that is not a `repos/<owner>/<name>/…` path names no repository of any Ticket: `users/<login>`,
    // `notifications` and `graphql` are the same case as a call that names nothing.
    '  api-done) target=$endpoint',
    '            case $target in /*) target=${target#/} ;; esac',
    '            target=${target%%\\?*}',
    '            ' + 'case $target in repos/?*/?*) ;; *) ' + refuse('this call names no repository, so no Ticket covers it').join('; ') + ' ;; esac',
    '            case $target in repos/*) target=${target#repos/} ;; esac',
    // `owner/name` is the repository named: everything after the name goes, and the name is what is left after the owner.
    '            case $target in */*/*) target=$(printf %s "$target" | cut -d/ -f1-2) ;; esac',
    '            target=${target%.git}',
    '            case $target in',
    '              */*)', ...match('target', '                   ').map(line => `                   ${line}`),
    `                   [ "$allowed" = 1 ] || { ${refuse('${target} is outside this Ticket').join('; ')}; } ;;`,
    "              *) " + refuse('this call names no repository, so no Ticket covers it').join('; ') + ' ;;',
    '            esac ;;',
    '  auth-done) case $subword in',
    '               setup-git) exec "$cli" auth setup-git ;;',
    '             esac',
    '             case $subword in',
    '               git-credential)',
    // The attributes arrive on stdin: read them once, decide, then hand the same text to the CLI.
    '                 request=$(cat)',
    '                 target=$(printf %s "$request" | sed -n "s/^path=//p" | head -n 1)',
    '                 case $target in',
    "                   '') " + refuse('the git credential request named no repository').join('; ') + ' ;;',
    '                   *)', ...match('target', '                     ').map(line => `                     ${line}`),
    `                      [ "$allowed" = 1 ] || { ${refuse('the git credential request for ${target} is outside this Ticket').join('; ')}; } ;;`,
    '                 esac',
    '                 printf %s "$request" | exec "$cli" auth git-credential ;;',
    '             esac ;;',
    '  auth) ' + refuse('gh auth is available here only for setup-git and git-credential').join('; ') + ' ;;',
    'esac',
  ]
  return [...head, ...scan, ...decisions, 'exec "$cli" "$@"'].join('\n')
}
/** The `case` arms that admit a repository of the set and its `.git` spelling. */
function arms(repositories: readonly string[], indent: string): string[] {
  return [...repositories].sort(byCodepoint).flatMap(repository => [repository, `${repository}.git`]).map(repository => `${indent}${repository}) allowed=1 ;;`)
}
/**
 * Sorted by codepoint, never by locale: the order reaches a shell `case` arm list and a set's directory name, and neither may move
 * with the host's locale. (`Array.prototype.sort` without a comparator is not a stable string order, which is why Sonar flags it.)
 */
const byCodepoint = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0)
/** A value as one shell word, safe in single quotes. */
const quote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`
