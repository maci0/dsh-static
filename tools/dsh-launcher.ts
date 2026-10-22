/**
 * Native scriptc entry for the dsh launcher: parse argv with the real
 * commander adapter, then either exit (help/version/error) or print the
 * resolved invocation. Profile boot is a later compile step.
 */
import { parseDshArgs } from "../deepseek-harness/apps/cli/src/args.ts";

const version = process.argv.length > 1 ? "0.1.0-rc.8+scriptc" : "0.0.0";
const invocation = parseDshArgs(process.argv.slice(2), version);
console.log(JSON.stringify(invocation));
