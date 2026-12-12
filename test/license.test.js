import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const read = (p) => fs.readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

test("the image ships the license and the original MIT notice, and every license file agrees", () => {
    for (const file of ["LICENSE", "NOTICE"]) {
        assert.match(read("Dockerfile"), new RegExp(`COPY [^\\n]*\\b${file}\\b`), `Dockerfile copies ${file}`);
        assert.match(read(".dockerignore"), new RegExp(`^!${file}$`, "m"), `.dockerignore allows ${file}`);
        assert.ok(read(file).length > 500, `${file} isn't empty`);
    }
    const pkg = JSON.parse(read("package.json"));
    assert.equal(pkg.license, "GPL-3.0-only");
    assert.equal(JSON.parse(read("package-lock.json")).packages[""].license, pkg.license);
    assert.match(read("NOTICE"), /MIT License/);
    assert.match(read("NOTICE"), /version 3 only/);
});
