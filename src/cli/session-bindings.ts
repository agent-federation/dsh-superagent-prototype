#!/usr/bin/env node
/**
 * The `session-bindings` operator CLI (design §8.1 row 4, as the owner decided): a thin `process` shell over
 * `runOperator`, which validates the configuration with the writer's own loader and reports what a bind would do — with
 * `--dry-run` (the default) it writes nothing. It registers no tool and no route; like `dsh-review`, it is a `bin` for the
 * host's owner. Exit status: 0 would succeed, 1 invalid configuration or a refusal, 2 a usage error.
 */
import { operatorIo, runOperator } from '../session-bindings/operator.ts'

process.exitCode = runOperator(operatorIo(process.argv.slice(2)))
