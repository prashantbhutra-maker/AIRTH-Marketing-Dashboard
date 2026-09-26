#!/usr/bin/env node
/**
 * Generates a DASHBOARD_PASSWORD_HASH value.
 *
 * Reads the password from a prompt with echo disabled, rather than from an
 * argument — an argument would land in shell history and in the process list,
 * where any other user on the machine could read it.
 *
 *   npm run hash-password
 */

import { scryptSync, randomBytes } from "node:crypto";

function hashPassword(password) {
  const N = 65_536;
  const r = 8;
  const p = 1;
  const salt = randomBytes(16);
  // N=65536 costs ~85ms and ~64MB per verification: slow enough that offline
  // brute force is expensive, fast enough that login feels instant. Node's
  // default maxmem is far below what this needs, so it is raised explicitly.
  const derived = scryptSync(password, salt, 64, { N, r, p, maxmem: 128 * 1024 * 1024 });
  return `scrypt$${N}$${r}$${p}$${salt.toString("base64")}$${derived.toString("base64")}`;
}

/** Prompts for a line of input without echoing the characters. */
/**
 * Prompts go to stderr, not stdout.
 *
 * So that `npm run hash-password | pbcopy` still shows the prompts while only
 * the hash travels down the pipe. Writing them to stdout meant the one command
 * worth giving someone — generate it and put it straight on the clipboard —
 * left them typing a password at an invisible prompt.
 */
function askHidden(question) {
  return new Promise((resolve, reject) => {
    const { stdin, stderr } = process;
    if (!stdin.isTTY) {
      reject(new Error("This script needs an interactive terminal."));
      return;
    }

    stderr.write(question);
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding("utf8");

    let value = "";
    const onData = (chunk) => {
      for (const char of chunk) {
        switch (char) {
          case "\n":
          case "\r":
            stdin.setRawMode(false);
            stdin.pause();
            stdin.removeListener("data", onData);
            stderr.write("\n");
            resolve(value);
            return;
          case "\u0003": // Ctrl-C
            stdin.setRawMode(false);
            stderr.write("\n");
            process.exit(130);
            return;
          case "\u007f": // Backspace
          case "\b":
            value = value.slice(0, -1);
            break;
          default:
            // Ignore other control characters rather than storing them.
            if (char >= " ") value += char;
        }
      }
    };

    stdin.on("data", onData);
  });
}

const password = (await askHidden("New dashboard password: ")).trim();

if (password.length < 12) {
  console.error(
    "\nToo short. Use at least 12 characters — this is the only thing between the internet and your revenue data.",
  );
  process.exit(1);
}

const confirmation = (await askHidden("Confirm password: ")).trim();
if (password !== confirmation) {
  console.error("\nPasswords do not match.");
  process.exit(1);
}

// Guidance on stderr, the value alone on stdout — so piping to the clipboard
// copies exactly what belongs in Vercel's Value box and nothing else.
console.error("\nPaste this into Vercel -> Settings -> Environment Variables");
console.error("Key:   DASHBOARD_PASSWORD_HASH");
console.error("Value: the line below\n");
console.log(hashPassword(password));
console.error("\nRedeploy, confirm you can sign in, then delete DASHBOARD_PASSWORD.");
console.error("The hash takes precedence while both are set.\n");
