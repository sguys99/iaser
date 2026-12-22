#!/usr/bin/env node
import { run } from './run.ts';

const { stdout, stderr, exitCode } = run(
  process.argv.slice(2),
  process.env,
  Boolean(process.stdout.isTTY && process.stderr.isTTY),
);
process.stderr.write(stderr);
process.stdout.write(stdout);
process.exitCode = exitCode;
