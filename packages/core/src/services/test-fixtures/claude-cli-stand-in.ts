import { writeFile } from "node:fs/promises";
import path from "node:path";

/**
 * Writes a stand-in for the Claude CLI's `auth` commands into `root` and returns its path. A folder is signed in while
 * it holds a `connected` file. Each sign-out is noted in `$HOME/logouts`. The environment steers it:
 * FIXTURE_LOGOUT_FAILS refuses every sign-out, FIXTURE_LOGOUT_MS makes one take that long, FIXTURE_HOLD keeps a sign-in
 * open, and FIXTURE_NO_LOGIN_IS_AN_ERROR makes sign-out and status exit with an error for a folder that holds no login.
 */
export async function claudeCliStandIn(root: string): Promise<string> {
  const binary = path.join(root, "fixture-claude");
  await writeFile(
    binary,
    `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const dir = process.env.CLAUDE_CONFIG_DIR;
const loggedIn = fs.existsSync(path.join(dir, 'connected'));
const strict = Boolean(process.env.FIXTURE_NO_LOGIN_IS_AN_ERROR);
if (process.argv.includes('logout')) {
  if (process.env.FIXTURE_LOGOUT_FAILS || (strict && !loggedIn)) {
    console.error(process.env.FIXTURE_LOGOUT_FAILS ? 'The keychain is locked.' : 'Not logged in.');
    process.exit(1);
  }
  setTimeout(() => fs.appendFileSync(path.join(process.env.HOME, 'logouts'), dir + '\\n'), Number(process.env.FIXTURE_LOGOUT_MS || 0));
} else if (process.argv.includes('login')) {
  fs.writeFileSync(path.join(dir, 'launch.json'), JSON.stringify({ dir, home: process.env.HOME, apiKey: process.env.ANTHROPIC_API_KEY, browser: process.env.BROWSER, args: process.argv.slice(2) }));
  if (process.env.BROWSER) require('node:child_process').execFileSync(process.env.BROWSER, ['http://localhost:1/callback?code=a&state=$(nope)']);
  if (process.env.FIXTURE_HOLD) setInterval(() => {}, 1000);
  else setTimeout(() => { fs.writeFileSync(path.join(dir, 'connected'), 'fixture'); }, 100);
} else {
  console.log(JSON.stringify({ loggedIn, email: path.basename(dir) + '@example.test', orgName: 'Fixture' }));
  if (strict && !loggedIn) process.exitCode = 1;
}
`,
    { mode: 0o700 },
  );
  return binary;
}
