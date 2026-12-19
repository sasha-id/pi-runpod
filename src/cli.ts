#!/usr/bin/env node
// pi-runpod start | stop | status [--json] | renew [minutes]
import { run } from "./pod.js";

const r = await run(process.argv.slice(2));
process.stdout.write(r.stdout);
process.stderr.write(r.stderr);
process.exitCode = r.code;
