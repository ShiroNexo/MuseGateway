import { randomBytes } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";

let config = await readFile(".env.example", "utf8");
for (const name of ["API", "ADMIN"]) {
    const placeholder = `MUSE_${name}_KEY=replace-with-${name.toLowerCase()}-key`;
    if (!config.split(/\r?\n/).includes(placeholder)) {
        throw new Error(`Missing ${placeholder} in .env.example`);
    }
    config = config.replace(placeholder, `MUSE_${name}_KEY=${randomBytes(32).toString("hex")}`);
}

try {
    await writeFile(".env", config, { flag: "wx", mode: 0o600 });
    console.log("Created .env with separate MUSE_API_KEY and MUSE_ADMIN_KEY values.");
} catch (error) {
    if (error.code !== "EEXIST") throw error;
    console.log("Keeping your existing .env unchanged.");
}
