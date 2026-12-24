// Prints a hash for ASTROLINKS_PASSWORD_HASH.
//
//   bun run hash-password
//   node scripts/hash-password.ts            (Node 22.18 or newer)
//   echo -n 'secret' | node scripts/hash-password.ts
import { hashPassword } from "../src/lib/password.ts";

async function readHidden(prompt: string): Promise<string> {
  const stdin = process.stdin;
  if (!stdin.isTTY) {
    let input = "";
    for await (const chunk of stdin) input += chunk;
    return input.replace(/\r?\n$/, "");
  }
  process.stderr.write(prompt);
  stdin.setRawMode(true);
  stdin.setEncoding("utf8");
  return new Promise((resolve) => {
    let value = "";
    const onData = (key: string) => {
      for (const char of key) {
        if (char === "\r" || char === "\n") {
          stdin.setRawMode(false);
          stdin.off("data", onData);
          stdin.pause();
          process.stderr.write("\n");
          return resolve(value);
        }
        if (char === "\u0003") process.exit(130); // Ctrl+C
        if (char === "\u007f" || char === "\b") value = value.slice(0, -1);
        else value += char;
      }
    };
    stdin.on("data", onData);
    stdin.resume();
  });
}

const password = await readHidden("Password: ");
if (password.length < 8) {
  console.error("Use a password of at least 8 characters.");
  process.exit(1);
}
if (process.stdin.isTTY && (await readHidden("Again: ")) !== password) {
  console.error("The passwords don't match.");
  process.exit(1);
}
console.log(hashPassword(password));
