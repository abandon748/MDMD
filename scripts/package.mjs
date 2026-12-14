import {
  mkdir,
  copyFile,
  readFile,
  writeFile,
  readdir,
} from "node:fs/promises";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";
const release = process.env.MDMD_RELEASE_DIR
  ? path.resolve(process.env.MDMD_RELEASE_DIR)
  : fileURLToPath(new URL("../../../release/", import.meta.url));
const output = (name) => path.join(release, name);
const psQuote = (value) => "'" + value.replaceAll("'", "''") + "'";
await mkdir(release, { recursive: true });
await copyFile("src-tauri/target/release/mdmd.exe", output("MDMD.exe"));
// Both installers and portable builds use the same explicit, flat file list.
const { resources } = JSON.parse(
  await readFile("src-tauri/tauri.conf.json", "utf8"),
).bundle;
const files = [output("MDMD.exe")];
for (const [source, name] of Object.entries(resources)) {
  if (
    name !== path.basename(name) ||
    files.some((p) => path.basename(p) === name)
  )
    throw new Error(`Unexpected release resource: ${name}`);
  const original = path.resolve("src-tauri", source);
  if (name === "欢迎使用MDMD.md") {
    // Keep local edits on disk but always distribute the original example.
    await copyFile(original, output(name), constants.COPYFILE_EXCL).catch(
      (error) => {
        if (error.code !== "EEXIST") throw error;
      },
    );
    files.push(original);
  } else {
    await copyFile(original, output(name));
    files.push(output(name));
  }
}
const bytes = await readFile(output("MDMD.exe"));
if (process.argv.includes("--installer")) {
  const { version } = JSON.parse(await readFile("package.json", "utf8"));
  const directory = "src-tauri/target/release/bundle/nsis";
  const expected = `MDMD_${version}_x64-setup.exe`;
  if (!(await readdir(directory)).includes(expected))
    throw new Error(`Missing ${expected}`);
  const installer = `MDMD-${version}-x64-setup.exe`;
  await copyFile(`${directory}/${expected}`, output(installer));
  const zip = `MDMD-${version}-x64-portable.zip`;
  execFileSync(
    "powershell.exe",
    [
      "-NoProfile",
      "-Command",
      `Compress-Archive -LiteralPath ${files.map(psQuote).join(",")} -DestinationPath ${psQuote(output(zip))} -Force -ErrorAction Stop`,
    ],
    { windowsHide: true, stdio: "inherit" },
  );
  files.push(output(installer), output(zip));
}
const hashes = await Promise.all(
  files.map(
    async (file) =>
      `${createHash("sha256")
        .update(await readFile(file))
        .digest("hex")}  ${path.basename(file)}\n`,
  ),
);
await writeFile(output("SHA256.txt"), hashes.join(""));
console.log(
  `Ready: ${output("MDMD.exe")} (${(bytes.length / 1024 / 1024).toFixed(1)} MiB)`,
);
