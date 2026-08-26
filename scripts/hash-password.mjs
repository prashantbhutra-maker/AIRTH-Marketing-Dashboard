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
function askHidden(question) {
  return new Promise((resolve, reject) => {
    const { stdin, stdout } = process;
    if (!stdin.isTTY) {
      reject(new Error("This script needs an interactive terminal."));
      return;
    }

    stdout.write(question);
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
            stdout.write("\n");
            resolve(value);
            return;
          case "\u0003": // Ctrl-C
            stdin.setRawMode(false);
            stdout.write("\n");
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

console.log("\nAdd this to Vercel -> Settings -> Environment Variables:\n");
console.log(`DASHBOARD_PASSWORD_HASH=${hashPassword(password)}\n`);
console.log("Then delete the old DASHBOARD_PASSWORD variable. The hash wins while both are set.\n");
