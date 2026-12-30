// Runs indexeddb-storage.html in a headless Chromium and prints its results:
//
//     node smerp/tests/browser/run.js [path to chromium]
//
// Not part of `node --test`, since it needs a browser.
import http from "node:http";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(fileURLToPath(new URL("../../../", import.meta.url)));
const PAGE = "/smerp/tests/browser/indexeddb-storage.html?report";
const TYPES = { ".html": "text/html", ".js": "text/javascript" };
const TIMEOUT_MS = 30 * 1000;

let report;
let fail;

const reported = new Promise((resolve, reject) => {
    report = resolve;
    fail = reject;
});

const server = http.createServer(async (request, response) => {

    const { pathname } = new URL(request.url, "http://localhost");

    if (request.method === "POST" && pathname === "/results") {
        const chunks = await request.toArray();
        response.end();
        report(JSON.parse(Buffer.concat(chunks).toString()));
        return;
    }

    const path = resolve(join(ROOT, pathname));
    const type = TYPES[extname(path)];

    if (!type || !path.startsWith(ROOT + sep)) {
        response.writeHead(404).end();
        return;
    }

    try {
        const body = await readFile(path);
        response.writeHead(200, { "content-type": type }).end(body);
    }
    catch {
        response.writeHead(404).end();
    }
});

await new Promise(done => server.listen(0, "127.0.0.1", done));

const profile = await mkdtemp(join(tmpdir(), "raven-browser-"));

const browser = spawn(process.argv[2] ?? "chromium", [
    "--headless=new",
    "--no-first-run",
    "--remote-debugging-port=0",
    `--user-data-dir=${profile}`,
    `http://127.0.0.1:${server.address().port}${PAGE}`,
], { stdio: "ignore" });

const exited = new Promise(done => browser.once("close", done));

browser.once("error", fail);
browser.once("exit", code => fail(new Error(`the browser exited with ${code}`)));

const timer = setTimeout(() => fail(new Error("no results in time")), TIMEOUT_MS);

try {

    const results = await reported;

    for (const { name, error } of results) {
        console.log(`${error ? "FAIL" : "ok  "} ${name}${error ? `: ${error}` : ""}`);
    }

    const failed = results.filter(result => result.error).length;

    console.log(`${results.length} tests, ${failed} failed`);
    process.exitCode = failed ? 1 : 0;
}
finally {
    clearTimeout(timer);
    browser.kill();
    await exited;
    server.closeAllConnections();
    server.close();
    await rm(profile, { recursive: true, force: true, maxRetries: 5 });
}
